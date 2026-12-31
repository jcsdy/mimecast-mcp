/**
 * Environment-driven configuration. Everything is read once at startup.
 */
import { readFileSync } from "node:fs";

function env(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value ? value : undefined;
}

function bool(name: string, fallback: boolean): boolean {
  const value = env(name);
  if (value === undefined) return fallback;
  return ["1", "true", "yes", "on"].includes(value.toLowerCase());
}

function int(name: string, fallback: number): number {
  const value = env(name);
  if (value === undefined) return fallback;
  const parsed = Number.parseInt(value, 10);
  if (Number.isNaN(parsed)) throw new Error(`${name} must be an integer, got "${value}"`);
  return parsed;
}

function list(name: string): string[] {
  return (env(name) ?? "")
    .split(",")
    .map(item => item.trim())
    .filter(Boolean);
}

function normaliseTeamDomain(value: string | undefined): string | undefined {
  if (!value) return undefined;
  return value.replace(/^https?:\/\//, "").replace(/\/+$/, "");
}

const LOOPBACK_HOSTS = ["localhost", "127.0.0.1", "[::1]"];

const REGION_URLS: Record<string, string> = {
  global: "https://api.services.mimecast.com",
  uk: "https://uk-api.services.mimecast.com",
  us: "https://us-api.services.mimecast.com",
  de: "https://de-api.services.mimecast.com"
};

/** API address for MIMECAST_REGION. MIMECAST_BASE_URL overrides it, for a mock on this machine only. */
function resolveBaseUrl(): string {
  const override = env("MIMECAST_BASE_URL");
  if (override) {
    const url = URL.canParse(override) ? new URL(override) : undefined;
    // The client secret is sent there, so nothing but this machine is accepted
    if (!url || !LOOPBACK_HOSTS.includes(url.hostname)) {
      throw new Error("MIMECAST_BASE_URL is only for a mock API on localhost. Use MIMECAST_REGION to choose the Mimecast region.");
    }
    return url.origin;
  }
  const region = (env("MIMECAST_REGION") ?? "global").toLowerCase();
  const url = REGION_URLS[region];
  if (!url) throw new Error(`MIMECAST_REGION must be one of ${Object.keys(REGION_URLS).join(", ")}, got "${region}"`);
  return url;
}

export interface CustomerCredential {
  name: string;
  accountCode: string;
  clientId: string;
  clientSecret: string;
}

/** Customers with an API key of their own, for those the partner credential can't reach. */
function readCustomersFile(): CustomerCredential[] {
  const path = env("MIMECAST_CUSTOMERS_FILE");
  if (!path) return [];
  const problem = (what: string) => new Error(`MIMECAST_CUSTOMERS_FILE (${path}) ${what}`);
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    throw problem(`can't be read: ${(error as NodeJS.ErrnoException).code ?? "unknown error"}`);
  }
  let entries: unknown;
  try {
    entries = JSON.parse(raw);
  } catch {
    // Not the parser's own message: it can quote the file, secrets included
    throw problem("is not valid JSON");
  }
  if (!Array.isArray(entries)) throw problem("must be a JSON list of customers");
  const seen = new Set<string>();
  return entries.map((entry: Record<string, unknown> | null, index) => {
    const field = (key: string) => {
      const value = entry?.[key];
      if (typeof value !== "string" || !value.trim()) throw problem(`entry ${index + 1} has no "${key}"`);
      return value.trim();
    };
    const customer = {
      name: field("name"),
      accountCode: field("accountCode"),
      clientId: field("clientId"),
      clientSecret: field("clientSecret")
    };
    const code = customer.accountCode.toLowerCase();
    if (seen.has(code)) throw problem(`lists account code ${customer.accountCode} twice`);
    seen.add(code);
    return customer;
  });
}

export const config = {
  // ---- Mimecast upstream ----
  baseUrl: resolveBaseUrl(),
  /** Partner (Tenant API Gateway) credential: reaches every managed customer. */
  clientId: env("MIMECAST_CLIENT_ID"),
  clientSecret: env("MIMECAST_CLIENT_SECRET"),
  customers: readCustomersFile(),
  requestTimeoutMs: int("MIMECAST_REQUEST_TIMEOUT_MS", 60_000),
  /** Label text from Mimecast as data, so the model doesn't follow instructions in it. */
  untrustedMarkers: bool("MIMECAST_UNTRUSTED_MARKERS", true),

  // ---- MCP server ----
  transport: (env("TRANSPORT") ?? "http").toLowerCase() as "http" | "stdio",
  host: env("HOST") ?? "0.0.0.0",
  port: int("PORT", 8080),
  mcpPath: env("MCP_PATH") ?? "/mcp",
  /** Hostnames accepted in the Host header (DNS-rebinding protection). Empty = accept any. */
  allowedHosts: list("ALLOWED_HOSTS"),
  /** Hide every tool that changes something in Mimecast. On by default: set READ_ONLY=false to enable them. */
  readOnly: bool("READ_ONLY", true),
  characterLimit: int("CHARACTER_LIMIT", 50_000),

  // ---- Inbound auth ----
  /** One or more static bearer tokens (comma-separated). */
  bearerTokens: list("MCP_BEARER_TOKEN"),
  /** Cloudflare Zero Trust team domain, e.g. "acme.cloudflareaccess.com". */
  cfAccessTeamDomain: normaliseTeamDomain(env("CF_ACCESS_TEAM_DOMAIN")),
  /** Application Audience (AUD) tag(s) of the Access application, comma-separated. */
  cfAccessAud: list("CF_ACCESS_AUD"),
  /** Explicitly allow running HTTP with no inbound auth (e.g. trusted private network only). */
  allowUnauthenticated: bool("ALLOW_UNAUTHENTICATED", false),
  logLevel: (env("LOG_LEVEL") ?? "info").toLowerCase()
};

export const partnerConfigured = Boolean(config.clientId && config.clientSecret);
export const mimecastConfigured = partnerConfigured || config.customers.length > 0;

export type Config = typeof config;
