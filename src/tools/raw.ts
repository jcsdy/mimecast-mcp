import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { legacyCall } from "../mimecast/lists.js";
import { defineReadTool, pagingArgs } from "./common.js";

/** Older-style endpoints are all POST, so the last part of the path is what shows that one only reads. */
const LEGACY_READ = /^api\/([\w-]+\/)+(get|find|search)(-[\w-]+)?$/;
/** Returns the text of emails, or files. */
const MESSAGE_CONTENT = /^api\/(archive\/(get-message|get-file|search$)|gateway\/message\/)|threat-intel\/get-feed$/;
/** Partner endpoints cover every customer at once, so they can't be tied to the one asked for. */
const NOT_ONE_CUSTOMER = /^(partner|oauth|identity)(\/|$)/;

const hasAccountCode = (value: unknown): boolean =>
  Boolean(value) &&
  typeof value === "object" &&
  Object.entries(value as object).some(([key, child]) => /^account_?code$/i.test(key) || hasAccountCode(child));

export function registerRawTool(server: McpServer): void {
  defineReadTool(
    server,
    "mimecast_raw_request",
    {
      title: "Raw Read Request",
      description:
        'Read any other Mimecast API 2.0 endpoint for one customer. Prefer the other tools where one fits. Paths starting with api/ are the older style: pass "data", and page_token for more. Other paths are read with GET: pass "query". Endpoints that return the text of emails are refused. Example: {"customer":"Contoso","path":"api/user/get-aliases","data":{"emailAddress":"a@contoso.com"}}.',
      args: {
        path: z
          .string()
          .trim()
          .transform(path => path.replace(/^\//, ""))
          .pipe(z.string().regex(/^[\w-]+(\/[\w=~-]+)*$/, "must be a path such as directory/v1/groups, without a query string"))
          .describe("Path after https://api.services.mimecast.com/"),
        query: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional().describe("Query parameters, for GET paths"),
        data: z.record(z.string(), z.unknown()).optional().describe('What goes inside "data": [ ], for api/ paths'),
        ...pagingArgs
      }
    },
    async (account, a) => {
      if (NOT_ONE_CUSTOMER.test(a.path)) throw new Error("This endpoint isn't about one customer, so it can't be used here.");
      if (MESSAGE_CONTENT.test(a.path)) throw new Error("This endpoint returns the content of emails or files, so it can't be used here.");
      if (hasAccountCode(a.data) || hasAccountCode(a.query)) throw new Error('Choose the account with "customer", not with an account code in the request.');
      if (!a.path.startsWith("api/")) {
        if (a.data) throw new Error('"data" is only for paths starting with api/. Use "query".');
        return { result: await account.request({ path: `/${a.path}`, query: a.query }) };
      }
      if (!LEGACY_READ.test(a.path)) throw new Error("Only endpoints that read (get-, find- or search) can be used here.");
      if (a.query) throw new Error('"query" is not for paths starting with api/. Use "data".');
      const result = await legacyCall(account, `/${a.path}`, a.data, { pageSize: a.page_size, pageToken: a.page_token });
      return { returned: result.data.length, nextPageToken: result.meta?.pagination?.next, result: result.data };
    }
  );
}
