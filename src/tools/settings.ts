import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import type { Account } from "../mimecast/accounts.js";
import { legacyCall, legacyList, restList, type Page } from "../mimecast/lists.js";
import { defineChangeTool, defineReadTool, listResult, pagingArgs, pathIdArg, text } from "./common.js";

const GATEWAY_SETTINGS = {
  details: "/email/cloud-gateway/v1/gateway-details",
  outbound_ips: "/email/cloud-gateway/v1/outbound-ip-addresses",
  statistics: "/email/cloud-gateway/v1/statistics",
  journaling: "/journaling/cloud-gateway/v1/services",
  emergency_contact: "/account/cloud-gateway/v1/emergency-contact"
} as const;

const POLICIES = {
  anti_spoofing: "anti-spoofing/policies",
  anti_spoofing_bypass: "anti-spoofing-bypass/policies",
  blocked_senders: "blocked-senders/policies",
  delivery_route: "delivery-route/policies",
  delivery_route_definitions: "delivery-route/definitions",
  dns_authentication_outbound: "dns-authentication-outbound/policies",
  dns_authentication_outbound_definitions: "dns-authentication-outbound/definitions",
  greylisting: "greylisting/policies"
} as const;

const keys = <T extends Record<string, unknown>>(value: T) => Object.keys(value) as [keyof T & string, ...(keyof T & string)[]];

/** Blocked senders policies come back under "definitions" according to Mimecast's docs, so accept either name. */
async function policies(account: Account, type: keyof typeof POLICIES, a: { page_size: number; page_token?: string }): Promise<Page> {
  const result = await account.request<Record<string, unknown>>({
    path: `/policy-management/cloud-gateway/v1/${POLICIES[type]}`,
    query: { pageSize: a.page_size, pageToken: a.page_token }
  });
  const items = result?.policies ?? result?.definitions;
  if (!Array.isArray(items)) throw new Error("Mimecast didn't return a policy list.");
  const meta = result?.meta as { pagination?: { next?: string }; nextPage?: string } | undefined;
  return { items, nextPageToken: meta?.pagination?.next || meta?.nextPage || undefined };
}

export function registerSettingsTools(server: McpServer): void {
  defineReadTool(
    server,
    "mimecast_list_domains",
    {
      title: "List Domains",
      description: "List the customer's domains: internal (their own), pending (waiting to be verified) or external.",
      args: { type: z.enum(["internal", "pending", "external"]).default("internal"), ...pagingArgs }
    },
    async (account, a) => {
      const page = await restList(account, `/domain/cloud-gateway/v1/${a.type}-domains`, "domains", {}, a);
      // The verification value is meant to be published in DNS, so it isn't a secret to hide
      const items = (page.items as Record<string, unknown>[]).map(({ token, ...domain }) => ({ ...domain, dnsVerificationValue: token }));
      return listResult("domains", { ...page, items });
    }
  );

  defineReadTool(
    server,
    "mimecast_get_domain_dns",
    {
      title: "Get Domain DNS Records",
      description: "Look up a customer domain's DNS records, for example to check that MX points at Mimecast.",
      args: {
        domain_id: pathIdArg("Domain ID, from mimecast_list_domains (internal)"),
        record_type: z.enum(["mx", "txt", "a", "aaaa", "cname", "ns"])
      }
    },
    async (account, a) => ({
      dns: await account.request({
        path: `/domain/cloud-gateway/v1/internal-domains/${encodeURIComponent(a.domain_id)}/dns-records/${a.record_type}`
      })
    })
  );

  defineReadTool(
    server,
    "mimecast_get_gateway_settings",
    {
      title: "Get Gateway Settings",
      description:
        "Get one part of the customer's gateway setup: details (MX, SPF, mail platform), outbound_ips, statistics (mail volumes), journaling or emergency_contact.",
      args: { section: z.enum(keys(GATEWAY_SETTINGS)) }
    },
    async (account, { section }) => ({ section, settings: await account.request({ path: GATEWAY_SETTINGS[section] }) })
  );

  defineReadTool(
    server,
    "mimecast_list_policies",
    {
      title: "List Policies",
      description: "List one type of gateway policy, with who it applies to and whether it's on. Returns { returned, nextPageToken, policies }.",
      args: { type: z.enum(keys(POLICIES)), ...pagingArgs }
    },
    async (account, a) => ({ type: a.type, ...listResult("policies", await policies(account, a.type, a)) })
  );

  defineReadTool(
    server,
    "mimecast_list_managed_urls",
    {
      title: "List Managed URLs",
      description: "List URLs the customer has blocked or permitted in URL Protect. Returns { returned, nextPageToken, urls }.",
      args: { search: text("Only entries whose domain or URL contains this").optional(), ...pagingArgs }
    },
    async (account, a) =>
      listResult("urls", await legacyList(account, "/api/ttp/url/get-all-managed-urls", { domainOrUrl: a.search }, undefined, a))
  );

  // ---- DMARC Analyzer ----

  defineReadTool(
    server,
    "mimecast_list_dmarc_domains",
    {
      title: "List DMARC Domains",
      description: "List domains in DMARC Analyzer with their DMARC, DKIM and SPF status. Needs the DMARC Analyzer product.",
      args: { domain: text("Only this domain").optional(), ...pagingArgs }
    },
    async (account, a) => listResult("domains", await restList(account, "/dmarc-analyzer/v1/domains", "items", { domain: a.domain }, a))
  );

  defineReadTool(
    server,
    "mimecast_list_dmarc_issues",
    {
      title: "List DMARC Issues",
      description: "List problems DMARC Analyzer found in the customer's DMARC, DKIM, SPF and BIMI records.",
      args: { domain: text("Only this domain").optional(), record_type: z.enum(["dmarc", "dkim", "spf", "bimi"]).optional(), ...pagingArgs }
    },
    async (account, a) =>
      listResult("issues", await restList(account, "/dmarc-analyzer/v1/issues", "items", { domain: a.domain, recordType: a.record_type }, a))
  );

  // ---- Changes ----

  defineChangeTool(
    server,
    "mimecast_create_managed_url",
    {
      title: "Block or Permit URL",
      description: "Block or permit a URL, or its whole domain, for everyone at the customer.",
      args: {
        action: z.enum(["block", "permit"]),
        url: z.url({ protocol: /^https?$/ }).refine(url => !url.includes("#"), "must not contain a # fragment"),
        match: z.enum(["explicit", "domain"]).describe("explicit: only this exact URL. domain: every URL on its domain."),
        comment: text("Why, for the customer's records").optional()
      }
    },
    a =>
      `${a.action === "block" ? "Block" : "Permit"} ${a.match === "domain" ? `every URL on ${new URL(a.url).hostname}` : a.url} for everyone at this customer.`,
    async (account, a) => ({
      managedUrl: (
        await legacyCall(
          account,
          "/api/ttp/url/create-managed-url",
          { action: a.action, url: a.url, matchType: a.match, comment: a.comment },
          { write: true }
        )
      ).data[0]
    })
  );

  defineChangeTool(
    server,
    "mimecast_delete_managed_url",
    {
      title: "Delete Managed URL",
      description: "Remove a URL from the customer's blocked and permitted list.",
      args: { id: text("Entry ID, from mimecast_list_managed_urls"), url: text("The entry's URL, so the user can see it in the preview") }
    },
    a => `Remove the managed URL entry for ${a.url} (ID ${a.id}). It will no longer be blocked or permitted by it.`,
    async (account, { id }) => {
      await legacyCall(account, "/api/ttp/url/delete-managed-url", { id }, { write: true });
      return {};
    }
  );
}
