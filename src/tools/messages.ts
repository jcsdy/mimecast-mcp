import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import type { Account } from "../mimecast/accounts.js";
import { MimecastApiError, MimecastRateLimitError } from "../mimecast/client.js";
import { defined, legacyCall, legacyList } from "../mimecast/lists.js";
import { daysAgo, defineChangeTool, defineReadTool, legacyTime, listResult, pagingArgs, ROUTES, text, timeArg } from "./common.js";

const REJECT_REASONS = [
  "MESSAGE CONTAINS UNDESIRABLE CONTENT",
  "MESSAGE CONTAINS CONFIDENTIAL INFORMATION",
  "REVIEWER DISAPPROVES OF CONTENT",
  "INAPPROPRIATE COMMUNICATION",
  "MESSAGE GOES AGAINST EMAIL POLICIES"
] as const;
const MAIL_ROUTES = [...ROUTES, "external"] as const;

/** Drops the text of the email itself, at any depth. */
function withoutBodies(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutBodies);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).flatMap(([key, child]) => (/^(html|text)Body$/i.test(key) ? [] : [[key, withoutBodies(child)]]))
  );
}

/** { fieldName, value } as the older endpoints take it. */
const field = (fieldName: string, value: unknown) => (value === undefined ? undefined : { fieldName, value });
const fields = (...all: (object | undefined)[]) => all.filter(f => f !== undefined);

function requireBoth(a: unknown, b: unknown, names: string): void {
  if ((a === undefined) !== (b === undefined)) throw new Error(`Pass ${names} together.`);
}

// ---- The other held mail list ----

/** Marks page tokens that belong to the other list. */
const OTHER_LIST = "hold-list:";
/** Search fields the other list has too, under its own names. */
const OTHER_LIST_FIELDS: Record<string, string> = { all: "all", from: "sender", to: "recipient", subject: "subject", senderIP: "senderIP" };

interface HeldQuery {
  search_field?: string;
  search?: string;
  start?: string;
  end?: string;
  page_size: number;
  page_token?: string;
}

/**
 * Held mail from get-hold-message-list, for when find-held-messages has a server error. It has no
 * filters. Items get the field names of find-held-messages.
 */
async function otherHeldList(account: Account, a: HeldQuery) {
  const data = {
    admin: true,
    searchBy: a.search_field && field(OTHER_LIST_FIELDS[a.search_field], a.search),
    // Its default period isn't documented, so ask for the month the main list covers. Whole days,
    // so that the next page asks for the same period.
    start: legacyTime(a.start ?? `${daysAgo(31).slice(0, 10)}T00:00:00Z`),
    end: legacyTime(a.end)
  };
  const paging = { page_size: a.page_size, page_token: a.page_token?.slice(OTHER_LIST.length) };
  const page = await legacyList(account, "/api/gateway/get-hold-message-list", data, undefined, paging);
  const items = (page.items as Record<string, unknown>[]).map(
    ({ from, fromHeader, to, reason, dateReceived, hasAttachments, ...rest }) => ({
      ...rest,
      fromEnv: from,
      fromHdr: fromHeader,
      to: to === undefined || Array.isArray(to) ? to : [to],
      heldReason: reason,
      received: dateReceived,
      attachments: hasAttachments
    })
  );
  return {
    note: "Mimecast's main held mail search had a server error, so this comes from its other held mail list.",
    ...listResult("messages", { ...page, items, nextPageToken: page.nextPageToken && OTHER_LIST + page.nextPageToken })
  };
}

export function registerMessageTools(server: McpServer): void {
  defineReadTool(
    server,
    "mimecast_search_messages",
    {
      title: "Track Messages",
      description:
        "Message tracking: find emails by sender, recipient, subject, sender IP, URL or message ID, and see whether they were delivered, held, rejected or bounced. Use it for \"where is this email?\". Returns { returned, nextPageToken, messages }. Email Security Cloud Gateway only.",
      args: {
        from: text("Sender's email address or domain").optional(),
        to: text("Recipient's email address or domain").optional(),
        subject: text("Subject").optional(),
        sender_ip: text("Sending server's IP address").optional(),
        url: text("URL in the email").optional(),
        message_id: text("Internet Message-ID. Use this or the other search fields, not both.").optional(),
        status: z
          .array(
            z.enum(["accepted", "processing", "bulk_processing", "delivery", "bulk_delivery", "held", "bounced", "deferred", "rejected", "archived"])
          )
          .optional(),
        route: z.array(z.enum(MAIL_ROUTES)).optional(),
        has_attachments: z.literal(true).optional().describe("Only emails with attachments"),
        start: timeArg("Received at or after this time"),
        end: timeArg("Received at or before this time"),
        reason: text("Why the search is being done. Some accounts require it, and it goes in the customer's audit log.").optional(),
        ...pagingArgs
      }
    },
    async (account, a) => {
      const advanced = defined({ from: a.from, to: a.to, subject: a.subject, senderIP: a.sender_ip, url: a.url });
      const hasAdvanced = Object.keys(advanced).length > 0;
      if (a.message_id && hasAdvanced) throw new Error("Search by message_id on its own, without from, to, subject, sender_ip or url.");
      if (!a.message_id && !hasAdvanced) throw new Error("Pass at least one of from, to, subject, sender_ip, url or message_id.");
      const data = {
        messageId: a.message_id,
        advancedTrackAndTraceOptions: hasAdvanced ? advanced : undefined,
        status: a.status,
        route: a.route,
        attachments: a.has_attachments,
        start: legacyTime(a.start),
        end: legacyTime(a.end),
        searchReason: a.reason
      };
      return listResult("messages", await legacyList(account, "/api/message-finder/search", data, "trackedEmails", a));
    }
  );

  defineReadTool(
    server,
    "mimecast_get_message_info",
    {
      title: "Get Message Details",
      description:
        "Get the delivery, spam, policy and attachment details of one tracked message. The text of the email is left out.",
      args: { id: text("Mimecast ID of the message, from mimecast_search_messages") }
    },
    async (account, { id }) => ({ message: withoutBodies((await legacyCall(account, "/api/message-finder/get-message-info", { id })).data[0]) })
  );

  defineReadTool(
    server,
    "mimecast_list_held_messages",
    {
      title: "List Held Messages",
      description:
        "List emails held for review across the customer's account, with the reason. Mimecast looks back one month by default. Returns { returned, nextPageToken, messages }.",
      args: {
        search_field: z.enum(["all", "from", "to", "subject", "senderIP", "heldReason", "policyInfo"]).optional().describe("Field to search in"),
        search: text("Text to search for, with search_field").optional(),
        held_group: z.enum(["administrator", "user", "moderator", "cluster"]).optional().describe("Who can release it"),
        route: z.enum(MAIL_ROUTES).optional(),
        has_attachments: z.boolean().optional(),
        start: timeArg("Held at or after this time"),
        end: timeArg("Held at or before this time"),
        ...pagingArgs
      }
    },
    async (account, a) => {
      requireBoth(a.search_field, a.search, "search_field and search");
      const filtered = a.held_group !== undefined || a.route !== undefined || a.has_attachments !== undefined;
      const otherListFits = !filtered && (!a.search_field || a.search_field in OTHER_LIST_FIELDS);
      if (a.page_token?.startsWith(OTHER_LIST)) {
        if (!otherListFits) throw new Error("Keep the other arguments the same when using page_token.");
        return otherHeldList(account, a);
      }
      const data = {
        // Without this, Mimecast returns only the API user's own mail
        admin: true,
        searchBy: fields(a.search_field && field(a.search_field, a.search)) as unknown[],
        filterBy: fields(field("heldGroup", a.held_group), field("route", a.route), field("attachments", a.has_attachments)),
        start: legacyTime(a.start),
        end: legacyTime(a.end)
      };
      try {
        return listResult("messages", await legacyList(account, "/api/gateway/find-held-messages", data, "heldEmails", a));
      } catch (error) {
        if (!(error instanceof MimecastApiError) || error.status < 500) throw error;
        // Page tokens only work on the list they came from
        if (a.page_token) throw error;
        if (!otherListFits) {
          throw new Error(
            `${error.message} Try again without held_group, route, has_attachments, or a search in heldReason or policyInfo: Mimecast's other held mail list can then be used.`
          );
        }
        return await otherHeldList(account, a).catch((other: Error) => {
          if (other instanceof MimecastRateLimitError) throw other;
          throw new Error(`${error.message} Its other held mail list failed too: ${other.message}`);
        });
      }
    }
  );

  defineReadTool(
    server,
    "mimecast_get_held_summary",
    { title: "Get Held Summary", description: "Count the emails held now, by the policy that held them.", args: {} },
    async account => ({ held: (await legacyCall(account, "/api/gateway/get-hold-summary-list")).data })
  );

  defineReadTool(
    server,
    "mimecast_list_rejected_messages",
    {
      title: "List Rejected Messages",
      description:
        "List emails Mimecast refused at the gateway, and why. Mimecast shows only today unless start is set. Returns { returned, nextPageToken, rejections }.",
      args: {
        search_field: z.enum(["all", "from", "to", "type", "info", "remoteIp"]).optional().describe("Field to search in"),
        search: text("Text to search for, with search_field").optional(),
        mailbox: text("Only this user's email address").optional(),
        start: timeArg("Rejected at or after this time"),
        end: timeArg("Rejected at or before this time"),
        ...pagingArgs
      }
    },
    async (account, a) => {
      requireBoth(a.search_field, a.search, "search_field and search");
      const data = {
        admin: true,
        mailbox: a.mailbox,
        searchBy: a.search_field && field(a.search_field, a.search),
        start: legacyTime(a.start),
        end: legacyTime(a.end)
      };
      return listResult("rejections", await legacyList(account, "/api/gateway/get-rejections", data, "rejections", a));
    }
  );

  defineReadTool(
    server,
    "mimecast_list_held_release_logs",
    {
      title: "List Release Log",
      description:
        "List held emails that were released, rejected or expired, and who did it. Mimecast looks back one month by default. Returns { returned, nextPageToken, releases }.",
      args: {
        search_field: z.enum(["all", "operator", "from", "to", "subject", "info", "heldReason"]).optional().describe("Field to search in"),
        search: text("Text to search for, with search_field").optional(),
        status: z.enum(["released", "rejected"]).optional(),
        route: z.enum(MAIL_ROUTES).optional(),
        start: timeArg("At or after this time"),
        end: timeArg("At or before this time"),
        ...pagingArgs
      }
    },
    async (account, a) => {
      requireBoth(a.search_field, a.search, "search_field and search");
      const data = {
        searchBy: a.search_field && field(a.search_field, a.search),
        filterBy: fields(field("status", a.status), field("route", a.route)),
        start: legacyTime(a.start),
        end: legacyTime(a.end)
      };
      return listResult("releases", await legacyList(account, "/api/gateway/get-held-release-logs", data, "heldReleaseLogs", a));
    }
  );

  defineReadTool(
    server,
    "mimecast_list_processing_messages",
    {
      title: "List Messages in Processing",
      description: "List emails Mimecast is processing or retrying right now, with the number of attempts. Often empty. Returns { returned, nextPageToken, messages }.",
      args: { queue: z.enum(["processing", "bulk_processing"]).default("processing"), ...pagingArgs }
    },
    async (account, a) =>
      listResult("messages", await legacyList(account, "/api/gateway/find-processing-messages", { type: a.queue }, "messages", a))
  );

  defineReadTool(
    server,
    "mimecast_get_email_queues",
    {
      title: "Get Email Queues",
      description: "Get the size of the inbound and outbound email queues over a period, to spot delivery delays.",
      args: { start: timeArg("Start. Default is 24 hours ago"), end: timeArg("End. Default is now") }
    },
    async (account, { start, end }) => {
      const data = {
        start: legacyTime(start ?? new Date(Date.parse(end ?? new Date().toISOString()) - 86_400_000).toISOString()),
        end: legacyTime(end ?? new Date().toISOString())
      };
      return { queues: (await legacyCall(account, "/api/email/get-email-queues", data)).data };
    }
  );

  // ---- Changes ----

  defineChangeTool(
    server,
    "mimecast_release_held_message",
    {
      title: "Release Held Message",
      description: "Release one held email, so it is delivered to its recipient.",
      args: {
        id: text("ID of the held message, from mimecast_list_held_messages"),
        summary: text("Sender and subject of the message, so the user can see in the preview what they are releasing")
      }
    },
    a => `Release the held message "${a.summary}" (ID ${a.id}) to its recipient.`,
    async (account, { id }) => {
      const { data } = await legacyCall(account, "/api/gateway/hold-release", { id }, { write: true });
      if ((data[0] as { release?: boolean } | undefined)?.release !== true) throw new Error("Mimecast didn't confirm the release. Check mimecast_list_held_messages.");
      return { result: data[0] };
    }
  );

  defineChangeTool(
    server,
    "mimecast_reject_held_messages",
    {
      title: "Reject Held Messages",
      description: "Reject held emails, so they are never delivered. This can't be undone.",
      args: {
        ids: z.array(text("Held message ID")).min(1).max(50).describe("IDs from mimecast_list_held_messages"),
        reason: z.enum(REJECT_REASONS),
        message: text("Rejection message for the sender").optional(),
        notify_sender: z.boolean().default(false).describe("Email the sender a rejection notice")
      }
    },
    a =>
      `Reject ${a.ids.length} held message(s) for "${a.reason}", ${a.notify_sender ? "and notify the sender" : "without telling the sender"}. This can't be undone. IDs: ${a.ids.join(", ")}.`,
    async (account, a) => ({
      results: (
        await legacyCall(
          account,
          "/api/gateway/hold-reject",
          { ids: a.ids, reasonType: a.reason, message: a.message, notify: a.notify_sender },
          { write: true }
        )
      ).data
    })
  );

  defineChangeTool(
    server,
    "mimecast_permit_or_block_sender",
    {
      title: "Permit or Block Sender",
      description: "Permit a sender for one recipient (skips spam checks) or block them (rejects their email).",
      args: {
        action: z.enum(["permit", "block"]),
        sender: z.email().describe("Sender's email address"),
        recipient: z.email().describe("Email address of the customer's user this applies to")
      }
    },
    a =>
      a.action === "permit"
        ? `Permit ${a.sender} for ${a.recipient}. Their email will skip spam checks.`
        : `Block ${a.sender} for ${a.recipient}. Their email will be rejected.`,
    async (account, a) => ({
      result: (
        await legacyCall(
          account,
          "/api/managedsender/permit-or-block-sender",
          { action: a.action, sender: a.sender, to: a.recipient },
          { write: true }
        )
      ).data[0]
    })
  );
}
