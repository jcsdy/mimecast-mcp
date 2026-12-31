import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { defined, legacyCall, legacyList, pageFrom, restList } from "../mimecast/lists.js";
import {
  daysAgo,
  defineChangeTool,
  defineReadTool,
  isoTime,
  legacyTime,
  listResult,
  pagingArgs,
  pathIdArg,
  ROUTES,
  text,
  timeArg
} from "./common.js";

const logTimes = {
  from: timeArg("Logs at or after this time. Mimecast's default is the start of today"),
  to: timeArg("Logs at or before this time. Default is now"),
  oldest_first: z.boolean().default(false)
};
const statTimes = {
  start: timeArg("Start, up to 90 days ago. Default is 7 days ago"),
  end: timeArg("End. Default is now")
};
const range = (a: { start?: string; end?: string }) => ({
  timestampRangeStartsAt: isoTime(a.start) ?? daysAgo(7),
  timestampRangeEndsAt: isoTime(a.end)
});
/** Most records Mimecast will return over all pages. Its own default is only 5. */
const MAX_RECORDS = 1000;
const HASH = /^([a-f0-9]{32}|[a-f0-9]{40}|[a-f0-9]{64})$/i;

const STATS = {
  malware: ["gateway-detections", "malware"],
  spam: ["gateway-detections", "spam"],
  url_clicks: ["url-clicks"],
  attachments: ["attachment-scans"],
  impersonation: ["impersonations"],
  phishing: ["phishing"],
  suspicious: ["suspicious"],
  unwanted: ["unwanted"]
} as const;

export function registerThreatTools(server: McpServer): void {
  // ---- Targeted Threat Protection and DLP logs ----

  defineReadTool(
    server,
    "mimecast_list_url_logs",
    {
      title: "List URL Protect Logs",
      description: "List links that users clicked and what URL Protect decided. Returns { returned, nextPageToken, clicks }.",
      args: { scan_result: z.enum(["all", "clean", "suspicious", "malicious"]).default("all"), route: z.enum(ROUTES).default("all"), ...logTimes, ...pagingArgs }
    },
    async (account, a) => {
      const data = { from: legacyTime(a.from), to: legacyTime(a.to), route: a.route, scanResult: a.scan_result, oldestFirst: a.oldest_first };
      return listResult("clicks", await legacyList(account, "/api/ttp/url/get-logs", data, "clickLogs", a));
    }
  );

  defineReadTool(
    server,
    "mimecast_list_attachment_logs",
    {
      title: "List Attachment Protect Logs",
      description: "List attachments that Attachment Protect scanned and the result. Returns { returned, nextPageToken, attachments }.",
      args: {
        result: z.enum(["all", "safe", "malicious", "timeout", "error", "unsafe"]).default("all"),
        route: z.enum(ROUTES).default("all"),
        ...logTimes,
        ...pagingArgs
      }
    },
    async (account, a) => {
      const data = { from: legacyTime(a.from), to: legacyTime(a.to), route: a.route, result: a.result, oldestFirst: a.oldest_first };
      return listResult("attachments", await legacyList(account, "/api/ttp/attachment/get-logs", data, "attachmentLogs", a));
    }
  );

  defineReadTool(
    server,
    "mimecast_list_impersonation_logs",
    {
      title: "List Impersonation Protect Logs",
      description: "List emails that Impersonation Protect flagged, such as fake senders and lookalike domains. Returns { returned, nextPageToken, impersonations }.",
      args: {
        search: text("Text to search for").optional(),
        search_field: z.enum(["all", "senderAddress", "recipientAddress", "subject", "definition"]).default("all").describe("Field to search in"),
        actions: z.array(z.enum(["hold", "bounce", "none"])).optional(),
        tagged_malicious: z.boolean().optional(),
        ...logTimes,
        ...pagingArgs
      }
    },
    async (account, a) => {
      const data = {
        from: legacyTime(a.from),
        to: legacyTime(a.to),
        oldestFirst: a.oldest_first,
        actions: a.actions,
        taggedMalicious: a.tagged_malicious,
        ...(a.search ? { query: a.search, searchField: a.search_field } : {})
      };
      return listResult("impersonations", await legacyList(account, "/api/ttp/impersonation/get-logs", data, "impersonationLogs", a));
    }
  );

  defineReadTool(
    server,
    "mimecast_list_dlp_logs",
    {
      title: "List DLP Logs",
      description: "List emails that triggered a data leak prevention or content examination policy. Returns { returned, nextPageToken, events }.",
      args: {
        search: text("Text to search for").optional(),
        search_field: z.enum(["all", "senderAddress", "recipientAddress", "subject", "policy"]).default("all").describe("Field to search in"),
        routes: z.array(z.enum(ROUTES)).optional(),
        ...logTimes,
        ...pagingArgs
      }
    },
    async (account, a) => {
      const data = {
        from: legacyTime(a.from),
        to: legacyTime(a.to),
        oldestFirst: a.oldest_first,
        routes: a.routes,
        ...(a.search ? { query: a.search, searchField: a.search_field } : {})
      };
      return listResult("events", await legacyList(account, "/api/dlp/get-logs", data, "dlpLogs", a));
    }
  );

  defineReadTool(
    server,
    "mimecast_decode_url",
    {
      title: "Decode URL",
      description: "Turn a link that Mimecast rewrote (https://protect-xx.mimecast.com/...) back into the original. Doesn't open it.",
      args: { url: text("The rewritten link") }
    },
    async (account, { url }) => ({ result: (await legacyCall(account, "/api/ttp/url/decode-url", { url })).data[0] })
  );

  // ---- Threat events and statistics ----

  defineReadTool(
    server,
    "mimecast_list_threat_events",
    {
      title: "List Threat Events",
      description:
        "List inbound threats that were blocked, held, rejected or delivered, by type. Covers up to 90 days, and at most 1000 events. Returns { returned, nextPageToken, events }.",
      args: {
        types: z.array(z.enum(["malware", "phishing", "spam", "suspicious", "unwanted"])).optional(),
        status: z.array(z.enum(["blocked", "rejected", "delivered", "held", "bounced", "unknown"])).optional(),
        source: z.array(z.enum(["email", "url"])).optional(),
        ...statTimes,
        ...pagingArgs
      }
    },
    async (account, a) =>
      listResult(
        "events",
        await restList(
          account,
          "/threats/v1/events",
          "value",
          { ...range(a), analysis: a.types, status: a.status, source: a.source, limit: MAX_RECORDS },
          a
        )
      )
  );

  defineReadTool(
    server,
    "mimecast_get_threat_event",
    {
      title: "Get Threat Event",
      description: "Get one threat in detail: sender checks (SPF, DKIM, DMARC), recipients, attachments and URLs.",
      args: { id: pathIdArg("Detection ID, from mimecast_list_threat_events") }
    },
    async (account, { id }) => ({
      event: await account.request({ path: `/threats/v1/events/${encodeURIComponent(id)}/details`, query: { source: "EMAIL", pageSize: 100 } })
    })
  );

  defineReadTool(
    server,
    "mimecast_get_threat_stats",
    {
      title: "Get Threat Statistics",
      description: "Count one type of threat over time. Good for reports and trends.",
      args: { type: z.enum(Object.keys(STATS) as [keyof typeof STATS, ...(keyof typeof STATS)[]]), ...statTimes }
    },
    async (account, a) => {
      const [path, type] = STATS[a.type];
      const result = await account.request<{ value?: unknown }>({ path: `/threats/v1/stats/${path}`, query: { ...range(a), type } });
      return { type: a.type, detections: result?.value };
    }
  );

  defineReadTool(
    server,
    "mimecast_list_top_threats",
    {
      title: "List Top Threat Senders or Targets",
      description:
        "Rank email addresses by number of threats: the senders of most threats, or the users who receive most. Returns { returned, nextPageToken, addresses }.",
      args: {
        by: z.enum(["sender", "recipient"]),
        email: text("Only this email address").optional(),
        order_by: z.enum(["totalCount", "spamCount", "malwareCount", "phishingCount", "suspiciousCount", "unwantedCount"]).default("totalCount"),
        ...statTimes,
        ...pagingArgs
      }
    },
    async (account, a) =>
      listResult(
        "addresses",
        await restList(
          account,
          `/threats/v1/stats/threats-by-${a.by}`,
          "value",
          { ...range(a), email: a.email, orderBy: `${a.order_by}:desc`, limit: MAX_RECORDS },
          a
        )
      )
  );

  defineReadTool(
    server,
    "mimecast_list_reported_emails",
    {
      title: "List Reported Emails",
      description: "List emails that users reported as suspicious, with Mimecast's verdict, newest first. Covers the last week by default.",
      args: {
        start: timeArg("Reported at or after this time"),
        end: timeArg("Reported at or before this time"),
        page_size: z.union([z.literal(25), z.literal(50), z.literal(100)]).default(50),
        page: z.number().int().min(0).default(0).describe("Page number, starting at 0")
      }
    },
    async (account, a) => {
      const result = await account.request<Record<string, unknown> & { meta?: { nextPage?: string } }>({
        path: "/threat-reporting/v1/reported-emails",
        query: { dateRangeStartsAt: legacyTime(a.start), dateRangeEndsAt: legacyTime(a.end), pageSize: a.page_size, offset: a.page }
      });
      const { meta, ...rest } = result ?? {};
      return { page: a.page, hasMore: Boolean(meta?.nextPage), reportedEmails: rest };
    }
  );

  defineReadTool(
    server,
    "mimecast_list_siem_events",
    {
      title: "List Security Event Log",
      description:
        "Read the raw security event log of the last 24 hours, the same feed a SIEM uses. Use it only when the other log tools don't have the detail. Returns { returned, nextPageToken, events }.",
      args: {
        product: z.enum(["cloud_gateway", "cloud_integrated"]).default("cloud_gateway"),
        type: text(
          'Event type. Cloud Gateway: av, delivery, internal email protect, impersonation protect, journal, process, receipt, attachment protect, spam, url protect. Cloud Integrated: entities, mailflow, urlclick. A subtype can follow, e.g. "process:Hld".'
        ),
        start: timeArg("Events at or after this time"),
        end: timeArg("Events at or before this time"),
        ...pagingArgs
      }
    },
    async (account, a) => {
      const result = await account.request<Record<string, unknown>>({
        path: `/siem/v1/events/${a.product === "cloud_gateway" ? "cg" : "ci"}`,
        query: {
          types: a.type,
          dateRangeStartsAt: isoTime(a.start),
          dateRangeEndsAt: isoTime(a.end),
          pageSize: a.page_size,
          nextPage: a.page_token
        }
      });
      const page = pageFrom(result, "value");
      // There is always a token; it only leads somewhere until the log is caught up
      return listResult("events", result?.isCaughtUp === true ? { ...page, nextPageToken: undefined } : page);
    }
  );

  // ---- Remediation ----

  defineReadTool(
    server,
    "mimecast_list_remediation_incidents",
    {
      title: "List Remediation Incidents",
      description: "List incidents where delivered emails were removed from mailboxes. Returns { returned, nextPageToken, incidents }.",
      args: {
        type: z.enum(["notify_only", "automatic", "manual", "restore"]).optional(),
        search_field: z.enum(["all", "code", "file_hash", "reason"]).default("all").describe("Field to search in"),
        search: text("Text to search for").optional(),
        start: timeArg("Created at or after this time. Default is 30 days ago"),
        end: timeArg("Created at or before this time"),
        ...pagingArgs
      }
    },
    async (account, a) => {
      const data = {
        start: legacyTime(a.start ?? daysAgo(30)),
        end: legacyTime(a.end),
        filterBy: a.type ? [{ fieldName: "type", value: a.type }] : undefined,
        searchBy: a.search ? { fieldName: a.search_field, value: a.search } : undefined
      };
      return listResult("incidents", await legacyList(account, "/api/ttp/remediation/find-incidents", data, "incidents", a));
    }
  );

  defineReadTool(
    server,
    "mimecast_get_remediation_incident",
    {
      title: "Get Remediation Incident",
      description: "Get one remediation incident, with how many emails were found, removed and failed.",
      args: { id: text("Incident ID, from mimecast_list_remediation_incidents") }
    },
    async (account, { id }) => ({ incident: (await legacyCall(account, "/api/ttp/remediation/get-incident", { id })).data[0] })
  );

  defineReadTool(
    server,
    "mimecast_search_file_hashes",
    {
      title: "Search File Hashes",
      description: "Check whether the customer received attachments with these file hashes in the last year.",
      args: { hashes: z.array(z.string().trim().regex(HASH, "must be an MD5, SHA-1 or SHA-256 hash")).min(1).max(20) }
    },
    async (account, { hashes }) => ({ result: (await legacyCall(account, "/api/ttp/remediation/search-hash", { hashes })).data })
  );

  defineChangeTool(
    server,
    "mimecast_create_remediation_incident",
    {
      title: "Remove Delivered Emails",
      description: "Create a remediation incident, which removes matching emails from users' mailboxes. Match by message ID, attachment hash or URL.",
      args: {
        search_by: z.enum(["message_ids", "hash", "url"]),
        message_ids: z.array(text("Internet Message-ID, with its < and >")).min(1).max(100).optional(),
        hash: z.string().trim().regex(HASH, "must be an MD5, SHA-1 or SHA-256 hash").optional().describe("Attachment's file hash"),
        url: text("Original URL in the emails, not the one Mimecast rewrote").optional(),
        reason: text("Why, for the customer's records"),
        start: timeArg("Only emails from this time on. Mimecast's default is the last calendar month"),
        end: timeArg("Only emails up to this time. Default is now")
      }
    },
    a => {
      const given = { message_ids: a.message_ids?.join(", "), hash: a.hash, url: a.url };
      const extra = Object.entries(given).filter(([key, value]) => value !== undefined && key !== a.search_by);
      if (!given[a.search_by] || extra.length > 0) throw new Error(`With search_by "${a.search_by}", pass ${a.search_by} and none of the other two.`);
      const period = `from ${isoTime(a.start) ?? "the last calendar month"} to ${isoTime(a.end) ?? "now"}`;
      return `Remove every email matching ${a.search_by} ${given[a.search_by]}, ${period}, from all of this customer's mailboxes. Reason: ${a.reason}.`;
    },
    async (account, a) => {
      const data = defined({
        searchBy: a.search_by,
        messageIds: a.message_ids?.map(id => (id.startsWith("<") ? id : `<${id}>`)),
        hash: a.hash,
        url: a.url,
        reason: a.reason,
        start: legacyTime(a.start),
        end: legacyTime(a.end)
      });
      return { incident: (await legacyCall(account, "/api/ttp/remediation/v2/create", data, { write: true })).data[0] };
    }
  );
}
