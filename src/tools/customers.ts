import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { config, partnerConfigured } from "../config.js";
import { listCustomers, openAccount } from "../mimecast/accounts.js";
import { legacyCall } from "../mimecast/lists.js";
import { customerArg, defineReadTool, defineTool, READ, text } from "./common.js";

export function registerCustomerTools(server: McpServer): void {
  defineTool(
    server,
    "mimecast_check_connection",
    {
      title: "Check Mimecast Connection",
      description:
        "Check that the server can sign in to Mimecast and how many customers it can reach. Pass a customer to also check access to that customer's account. Use this first when other tools fail.",
      inputSchema: z.strictObject({ customer: customerArg.optional() }),
      annotations: READ
    },
    async ({ customer }, signal) => {
      const customers = await listCustomers(signal, true);
      const account = customer ? await openAccount(customer, { signal }) : undefined;
      return {
        ok: true,
        api: config.baseUrl,
        partnerCredential: partnerConfigured,
        managedCustomers: customers.filter(c => c.access === "partner").length,
        customersWithOwnKey: customers.filter(c => c.access === "own-key").length,
        readOnly: config.readOnly,
        ...(account ? { customer: { name: account.name, accountCode: account.accountCode, access: "confirmed" } } : {})
      };
    }
  );

  defineTool(
    server,
    "mimecast_list_customers",
    {
      title: "List Customers",
      description:
        "List the customers this server can look at, with the account code the other tools take. Returns { total, returned, skip, hasMore, customers }.",
      inputSchema: z.strictObject({
        search: text("Only customers whose name or account code contains this").optional(),
        limit: z.number().int().min(1).max(200).default(100).describe("Customers to return"),
        skip: z.number().int().min(0).default(0).describe("Customers to skip, for the next page")
      }),
      annotations: READ
    },
    async ({ search, limit, skip }, signal) => {
      const wanted = search?.toLowerCase();
      const all = (await listCustomers(signal)).filter(
        c => !wanted || c.name.toLowerCase().includes(wanted) || c.accountCode.toLowerCase().includes(wanted)
      );
      const customers = all.slice(skip, skip + limit);
      return {
        total: all.length,
        returned: customers.length,
        skip,
        hasMore: skip + customers.length < all.length,
        customers: customers.map(({ details, ...customer }) => ({ ...customer, ...details }))
      };
    }
  );

  defineReadTool(
    server,
    "mimecast_get_account",
    {
      title: "Get Account",
      description: "Get a customer's Mimecast account: packages, user count, region, mail platform, retention and contacts.",
      args: {}
    },
    async account => ({ account: (await legacyCall(account, "/api/account/get-account")).data[0] })
  );
}
