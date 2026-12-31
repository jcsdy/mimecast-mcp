/**
 * Thin client for the Mimecast API 2.0. Every request goes through this file.
 *
 * A read that is told to wait 10 s or less is retried once; anything else fails with the wait
 * time. Writes are never repeated after they may have reached Mimecast.
 */
import { config } from "../config.js";
import { log } from "../log.js";

/** An API client ID and secret: the partner's, or one customer's own. */
export interface Credential {
  clientId: string;
  clientSecret: string;
}

export interface ApiRequest {
  method?: "GET" | "POST";
  path: string;
  query?: Record<string, unknown>;
  body?: unknown;
  /** Changes something in Mimecast, so it must not be sent twice. */
  write?: boolean;
  signal?: AbortSignal;
}

export class MimecastApiError extends Error {
  constructor(
    readonly status: number,
    detail: string
  ) {
    super(httpErrorMessage(status, detail));
  }
}

export class MimecastRateLimitError extends Error {
  constructor(
    readonly status: number,
    readonly retryAfterSeconds: number
  ) {
    super(`Mimecast is limiting requests (HTTP ${status}). Try again in ${retryAfterSeconds} s.`);
  }
}

function httpErrorMessage(status: number, detail: string): string {
  const suffix = detail ? ` Upstream said: ${detail}` : "";
  switch (status) {
    case 400:
    case 422:
      return `Mimecast rejected the request as invalid (HTTP ${status}). Check the arguments.${suffix}`;
    case 401:
      return `Mimecast rejected the API credential (HTTP 401). Check the client ID and secret, and that the credential hasn't expired or been disabled.${suffix}`;
    case 403:
      return `Permission denied (HTTP 403). Either the API credential's role lacks this permission, the customer doesn't have this Mimecast product, or the partner has no access to the customer's account.${suffix}`;
    case 404:
      return `Not found (HTTP 404). Check the ID. The endpoint may also not exist for this type of Mimecast account.${suffix}`;
    default:
      return status >= 500 ? `Mimecast had a server error (HTTP ${status}).${suffix}` : `Mimecast returned HTTP ${status}.${suffix}`;
  }
}

interface Failure {
  code?: string;
  message?: string;
  errors?: { code?: string; message?: string }[];
}

/** Turns a "fail" or "error" list into one line. */
export function failureText(failures: unknown): string {
  if (!Array.isArray(failures)) return "";
  return (failures as (Failure | null)[])
    .flatMap(f => (f?.errors?.length ? f.errors : f ? [f] : []))
    .map(e => [e.code, e.message].filter(Boolean).join(": "))
    .filter(Boolean)
    .join("; ");
}

function clean(detail: string, credential: Credential): string {
  return detail.replaceAll(credential.clientSecret, "[hidden]").replace(/\s+/g, " ").trim().slice(0, 500);
}

function errorDetail(text: string): string {
  try {
    const body = JSON.parse(text) as { fail?: unknown; error?: unknown; message?: unknown; detail?: unknown };
    const found = failureText(body.fail) || failureText(body.error);
    if (found) return found;
    for (const value of [body.message, body.detail, body.error]) if (typeof value === "string") return value;
  } catch {
    // Not JSON: use the text as it is
  }
  return text;
}

// ---- Rate limits ----

const DEFAULT_WAIT_S = 60;
const MAX_RETRY_WAIT_S = 10;

/** Whole seconds to wait. Mimecast sends X-RateLimit-Reset in milliseconds. */
function waitSeconds(headers: Headers): number | undefined {
  const reset = headers.get("x-ratelimit-reset");
  if (reset && /^\d+$/.test(reset.trim())) return Math.max(1, Math.ceil(Number(reset) / 1000));
  const after = headers.get("retry-after");
  return after && /^\d+$/.test(after.trim()) ? Math.max(1, Number(after)) : undefined;
}

// ---- HTTP ----

async function send(url: URL, init: RequestInit, credential: Credential, signal?: AbortSignal) {
  const signals = [AbortSignal.timeout(config.requestTimeoutMs)];
  if (signal) signals.push(signal);
  const sentAt = Date.now();
  try {
    // Never follow redirects: they would carry the token away from Mimecast
    const response = await fetch(url, { ...init, redirect: "error", signal: AbortSignal.any(signals) });
    const text = await response.text();
    log.debug("Mimecast API call", { method: init.method, path: url.pathname, status: response.status, ms: Date.now() - sentAt });
    return { status: response.status, ok: response.ok, headers: response.headers, text };
  } catch (error) {
    if (signal?.aborted) throw error;
    const reason =
      error instanceof Error && error.name === "TimeoutError"
        ? `timed out after ${config.requestTimeoutMs} ms`
        : `failed: ${clean(error instanceof Error ? ((error.cause as Error | undefined)?.message ?? error.message) : String(error), credential)}`;
    throw new Error(`Request to Mimecast ${reason}.`);
  }
}

// ---- Tokens (valid for 30 minutes) ----

interface Token {
  value: string;
  expiresAt: number;
}
const tokens = new Map<string, Promise<Token>>();

async function requestToken(credential: Credential): Promise<Token> {
  const response = await send(
    new URL("/oauth/token", config.baseUrl),
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({
        client_id: credential.clientId,
        client_secret: credential.clientSecret,
        grant_type: "client_credentials"
      })
    },
    credential
  );
  if (response.status === 429) throw new MimecastRateLimitError(429, waitSeconds(response.headers) ?? DEFAULT_WAIT_S);
  if (!response.ok) throw new MimecastApiError(response.status, clean(errorDetail(response.text), credential));
  let body: { access_token?: unknown; expires_in?: unknown };
  try {
    body = JSON.parse(response.text) as typeof body;
  } catch {
    body = {};
  }
  if (typeof body.access_token !== "string") throw new Error("Mimecast didn't return an access token.");
  const lifetime = Number(body.expires_in) > 0 ? Number(body.expires_in) : 1800;
  // Renew a minute early so a token never expires mid-request
  return { value: body.access_token, expiresAt: Date.now() + Math.max(lifetime - 60, 1) * 1000 };
}

/** Requests for the same credential share one token, including while it is being fetched. */
async function getToken(credential: Credential, rejected?: string): Promise<string> {
  const cached = await tokens.get(credential.clientId)?.catch(() => undefined);
  if (cached && cached.expiresAt > Date.now() && cached.value !== rejected) return cached.value;
  const pending = requestToken(credential);
  tokens.set(credential.clientId, pending);
  try {
    return (await pending).value;
  } catch (error) {
    if (tokens.get(credential.clientId) === pending) tokens.delete(credential.clientId);
    throw error;
  }
}

/**
 * Sends one request. `accountCode` makes it run on a managed customer's account; without it, the
 * request runs on the account the credential belongs to.
 */
export async function apiRequest<T = unknown>(credential: Credential, request: ApiRequest, accountCode?: string): Promise<T | null> {
  const url = new URL(request.path, config.baseUrl);
  for (const [key, value] of Object.entries(request.query ?? {})) {
    if (value === undefined || value === null || (Array.isArray(value) && value.length === 0)) continue;
    url.searchParams.set(key, Array.isArray(value) ? value.join(",") : String(value));
  }
  const method = request.method ?? "GET";
  let rejected: string | undefined;
  let waited = false;

  for (;;) {
    const token = await getToken(credential, rejected);
    request.signal?.throwIfAborted();
    let response: Awaited<ReturnType<typeof send>>;
    try {
      response = await send(
        url,
        {
          method,
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: "application/json",
            ...(request.body !== undefined ? { "Content-Type": "application/json" } : {}),
            // Mimecast's partner guide uses the first name for data and the second for whoami. A
            // request that lost its header would run on the partner's own account, so send both.
            ...(accountCode ? { "x-mc-account": accountCode, "x-mc-accountcode": accountCode } : {})
          },
          body: request.body !== undefined ? JSON.stringify(request.body) : undefined
        },
        credential,
        request.signal
      );
    } catch (error) {
      if (!request.write) throw error;
      throw new Error(`${(error as Error).message} The change may still have been made, so check before trying again.`);
    }

    // The token may have been revoked early. A 401 means nothing was done, so one more try is safe
    if (response.status === 401 && rejected === undefined) {
      rejected = token;
      continue;
    }
    const wait = waitSeconds(response.headers);
    if (response.status === 429 || (response.status === 503 && wait !== undefined)) {
      if (!request.write && !waited && wait !== undefined && wait <= MAX_RETRY_WAIT_S) {
        waited = true;
        await new Promise(resolve => setTimeout(resolve, wait * 1000));
        continue;
      }
      throw new MimecastRateLimitError(response.status, wait ?? DEFAULT_WAIT_S);
    }
    if (!response.ok) throw new MimecastApiError(response.status, clean(errorDetail(response.text), credential));
    if (!response.text.trim()) return null;
    try {
      return JSON.parse(response.text) as T;
    } catch {
      throw new Error(`Mimecast returned something other than JSON (HTTP ${response.status}).`);
    }
  }
}
