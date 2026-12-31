/**
 * Shared helpers for tool registration: schemas, result formatting, customer lookup, read-only gating.
 */
import type { CallToolResult, McpServer, ToolAnnotations } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { config } from "../config.js";
import { log } from "../log.js";
import { openAccount, type Account } from "../mimecast/accounts.js";
import { MimecastRateLimitError } from "../mimecast/client.js";
import type { Page } from "../mimecast/lists.js";
import { hideSecrets } from "../secrets.js";
import { markUntrusted } from "../untrustedContent.js";

// ---- Shared argument schemas ----

export const customerArg = z
  .string()
  .trim()
  .min(1)
  .describe("Customer to look at: account code or name, from mimecast_list_customers. Ask the user if it isn't clear which one they mean.");
export const text = (what: string) => z.string().trim().min(1).describe(what);
/** For IDs that go into a request path, so nothing else can reach it. */
export const pathIdArg = (what: string) => z.string().trim().regex(/^[\w=~-]+$/, "must be a Mimecast ID").describe(what);
export const ROUTES = ["all", "internal", "outbound", "inbound"] as const;

export const pagingArgs = {
  page_size: z.number().int().min(1).max(100).default(50).describe("Results per page"),
  page_token: z.string().optional().describe("nextPageToken from the previous page. Keep the other arguments the same.")
};

export const timeArg = (what: string) =>
  z
    .string()
    .refine(value => !Number.isNaN(Date.parse(value)), "must be an ISO date or date and time")
    .optional()
    .describe(`${what}. ISO date or date and time, UTC unless it has an offset.`);

/** Newer endpoints: 2026-01-31T09:00:00.000Z */
export const isoTime = (value?: string) => (value ? new Date(value).toISOString() : undefined);
/** Older endpoints: 2026-01-31T09:00:00+0000 */
export const legacyTime = (value?: string) => isoTime(value)?.replace(/\.\d+Z$/, "+0000");
export const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();

// ---- Result formatting ----

type JsonValue = unknown;

/** Finds the largest array in the value (top level, or one level down), to trim when over the limit. */
function largestArray(value: JsonValue): { holder: Record<string, unknown> | null; key: string | null; array: unknown[] } | null {
  if (Array.isArray(value)) return { holder: null, key: null, array: value };
  if (!value || typeof value !== "object") return null;
  let best: { holder: Record<string, unknown>; key: string; array: unknown[] } | null = null;
  const visit = (obj: Record<string, unknown>) => {
    for (const [key, child] of Object.entries(obj)) {
      if (Array.isArray(child) && (!best || child.length > best.array.length)) best = { holder: obj, key, array: child };
    }
  };
  visit(value as Record<string, unknown>);
  if (!best) {
    for (const child of Object.values(value as Record<string, unknown>)) {
      if (child && typeof child === "object" && !Array.isArray(child)) visit(child as Record<string, unknown>);
    }
  }
  return best;
}

/**
 * Serialises API data as JSON text, staying under CHARACTER_LIMIT by returning fewer list
 * items (never by cutting JSON mid-way, unless a single item is itself too large).
 */
export function jsonText(data: JsonValue): string {
  const limit = config.characterLimit;
  let text = JSON.stringify(data ?? null);

  if (text.length > limit) {
    const copy = structuredClone(data);
    const target = largestArray(copy);
    if (target && target.array.length > 1) {
      const total = target.array.length;
      let keep = total;
      const render = (n: number) => {
        const sliced = target.array.slice(0, n);
        let shaped: JsonValue;
        if (target.holder && target.key) {
          target.holder[target.key] = sliced;
          shaped = copy;
        } else {
          shaped = sliced;
        }
        // The next page would skip the items left out here, so don't offer it
        if (target.holder && "returned" in target.holder) {
          Object.assign(target.holder, { returned: n });
          delete target.holder.nextPageToken;
        }
        return JSON.stringify({
          _truncated: `Response too large: showing the first ${n} of ${total} items in "${target.key ?? "result"}". Ask again with page_size ${n} or less, or narrower filters, to see the rest.`,
          data: shaped
        });
      };
      do {
        keep = Math.max(1, Math.floor(keep / 2));
        text = render(keep);
      } while (keep > 1 && text.length > limit);
    }
    if (text.length > limit) {
      text = `${text.slice(0, limit)}\n…[output cut at ${limit} characters; request less data]`;
    }
  }

  return text;
}

/** Drops null and empty-string fields. */
export function compact<T>(value: T): T {
  if (Array.isArray(value)) return value.map(compact) as T;
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, v]) => v !== null && v !== undefined && v !== "")
      .map(([k, v]) => [k, compact(v)])
  ) as T;
}

/** Standard shape for list tools. */
export const listResult = (key: string, page: Page) => ({
  returned: page.items.length,
  total: page.total,
  nextPageToken: page.nextPageToken,
  [key]: page.items
});

// ---- Registration ----

export const READ: ToolAnnotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };
/** Changes mail flow, protection or access for a customer. */
export const CHANGE: ToolAnnotations = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };

interface ToolSpec<S extends z.ZodObject> {
  title: string;
  description: string;
  inputSchema: S;
  annotations: ToolAnnotations;
}

/** Registers a tool whose handler returns API data. Failures become tool errors the model can read. */
export function defineTool<S extends z.ZodObject>(
  server: McpServer,
  name: string,
  spec: ToolSpec<S>,
  run: (args: z.infer<S>, signal: AbortSignal) => Promise<unknown>
): void {
  const register = server.registerTool.bind(server) as (
    name: string,
    config: Record<string, unknown>,
    cb: (args: z.infer<S>, ctx: { mcpReq: { signal: AbortSignal } }) => Promise<CallToolResult>
  ) => unknown;

  register(
    name,
    {
      title: spec.title,
      description: spec.description,
      inputSchema: spec.inputSchema,
      annotations: { title: spec.title, ...spec.annotations }
    },
    async (args, ctx) => {
      try {
        const result = await run(args, ctx.mcpReq.signal);
        return { content: [{ type: "text", text: markUntrusted(jsonText(compact(hideSecrets(result)))) }] };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        log.warn("Tool call failed", { tool: name, error: message });
        return {
          content: [{ type: "text", text: `Error: ${message}` }],
          isError: true,
          ...(error instanceof MimecastRateLimitError
            ? { structuredContent: { error_type: "rate_limited", retry_after_seconds: error.retryAfterSeconds } }
            : {})
        };
      }
    }
  );
}

const customerOf = ({ name, accountCode }: Account) => ({ name, accountCode });

/** Registers a read tool for one customer. Every result says which customer it is about. */
export function defineReadTool<S extends z.ZodRawShape>(
  server: McpServer,
  name: string,
  spec: { title: string; description: string; args: S },
  run: (account: Account, args: z.infer<z.ZodObject<S>>) => Promise<object>
): void {
  defineTool(
    server,
    name,
    {
      title: spec.title,
      description: spec.description,
      inputSchema: z.strictObject({ customer: customerArg, ...spec.args }),
      annotations: READ
    },
    async (args, signal) => {
      const { customer, ...rest } = args as { customer: string };
      const account = await openAccount(customer, { signal });
      return { customer: customerOf(account), ...(await run(account, rest as z.infer<z.ZodObject<S>>)) };
    }
  );
}

/**
 * Registers a tool that changes something for one customer. Hidden when READ_ONLY=true. Without
 * confirm: true it only says what it would do.
 */
export function defineChangeTool<S extends z.ZodRawShape>(
  server: McpServer,
  name: string,
  spec: { title: string; description: string; args: S },
  describeChange: (args: z.infer<z.ZodObject<S>>) => string,
  run: (account: Account, args: z.infer<z.ZodObject<S>>) => Promise<object>
): void {
  if (config.readOnly) return;
  defineTool(
    server,
    name,
    {
      title: spec.title,
      description: `${spec.description} Without confirm: true, only returns a preview.`,
      inputSchema: z.strictObject({
        customer: text("Customer to change: exact account code or exact name, from mimecast_list_customers"),
        ...spec.args,
        confirm: z
          .boolean()
          .default(false)
          .describe("Leave false to get a preview without doing anything. Set to true only after the user has agreed to the preview.")
      }),
      annotations: CHANGE
    },
    async (args, signal) => {
      const { customer, confirm, ...rest } = args as { customer: string; confirm: boolean };
      const change = rest as z.infer<z.ZodObject<S>>;
      const account = await openAccount(customer, { exact: true, signal });
      const what = describeChange(change);
      if (!confirm) {
        return {
          customer: customerOf(account),
          done: false,
          preview: `${what} Nothing has been done yet.`,
          next: "Show this and the customer's name to the user. If they agree, call again with confirm: true."
        };
      }
      const result = await run(account, change);
      log.info("Change made", { tool: name, customer: account.accountCode });
      return { customer: customerOf(account), done: true, change: what, ...result };
    }
  );
}
