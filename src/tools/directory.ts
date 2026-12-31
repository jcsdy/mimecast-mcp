import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { defined, legacyCall, legacyList, restList } from "../mimecast/lists.js";
import { daysAgo, defineChangeTool, defineReadTool, legacyTime, listResult, pagingArgs, pathIdArg, text, timeArg } from "./common.js";

const memberArgs = {
  group_id: pathIdArg("Group ID, from mimecast_list_groups"),
  group_name: text("Name of the group, so the user can see it in the preview"),
  emails: z.array(z.email()).max(100).optional().describe("Email addresses"),
  domains: z.array(z.string().trim().regex(/^[a-z0-9-]+(\.[a-z0-9-]+)+$/i, "must be a domain")).max(100).optional().describe("Whole domains")
};
interface Members {
  emails?: string[];
  domains?: string[];
}
function names({ emails = [], domains = [] }: Members): string {
  if (emails.length + domains.length === 0) throw new Error("Pass at least one of emails or domains.");
  return [...emails, ...domains].join(", ");
}
const members = ({ emails = [], domains = [] }: Members, note?: string) => [
  ...emails.map(emailAddress => defined({ emailAddress, note })),
  ...domains.map(domain => defined({ domain, note }))
];

export function registerDirectoryTools(server: McpServer): void {
  defineReadTool(
    server,
    "mimecast_list_users",
    {
      title: "List Users",
      description: "List the customer's users (internal addresses). Returns { returned, nextPageToken, users }.",
      args: {
        email: text("Only this email address").optional(),
        domain: text("Only this domain").optional(),
        include_aliases: z.boolean().default(false),
        ...pagingArgs
      }
    },
    async (account, a) =>
      listResult(
        "users",
        await restList(
          account,
          "/user/cloud-gateway/v1/users",
          "users",
          { emailAddress: a.email, domain: a.domain, includeAliases: a.include_aliases },
          a
        )
      )
  );

  defineReadTool(
    server,
    "mimecast_list_groups",
    {
      title: "List Groups",
      description: "List groups: cloud (profile groups made in Mimecast) and ldap (synced from the directory). Returns { returned, nextPageToken, groups }.",
      args: { search: text("Only groups whose name contains this").optional(), source: z.enum(["cloud", "ldap"]).optional(), ...pagingArgs }
    },
    async (account, a) =>
      listResult("groups", await restList(account, "/directory/cloud-gateway/v1/groups", "groups", { query: a.search, source: a.source }, a))
  );

  defineReadTool(
    server,
    "mimecast_list_group_members",
    {
      title: "List Group Members",
      description: "List the addresses and domains in a group. Returns { returned, nextPageToken, members }.",
      args: { group_id: pathIdArg("Group ID, from mimecast_list_groups"), ...pagingArgs }
    },
    async (account, a) =>
      listResult(
        "members",
        await restList(account, `/directory/cloud-gateway/v1/groups/${encodeURIComponent(a.group_id)}/members`, "groupMembers", {}, a)
      )
  );

  defineReadTool(
    server,
    "mimecast_list_directory_integrations",
    {
      title: "List Directory Integrations",
      description: "List directory sync connections (Microsoft 365, Google, Active Directory) with status and last sync time.",
      args: pagingArgs
    },
    async (account, a) =>
      listResult("integrations", await restList(account, "/directory/cloud-gateway/v1/integrations", "integrations", {}, a))
  );

  defineReadTool(
    server,
    "mimecast_list_administrators",
    {
      title: "List Administrators",
      description: "List who has an administrator role in the customer's Mimecast account. Returns { returned, nextPageToken, administrators }.",
      args: { email: text("Only email addresses containing this").optional(), active: z.boolean().optional(), ...pagingArgs }
    },
    async (account, a) =>
      listResult("administrators", await restList(account, "/authz/v1/principals", "principals", { email: a.email, active: a.active }, a))
  );

  defineReadTool(
    server,
    "mimecast_list_roles",
    { title: "List Roles", description: "List administrator roles and how many people have each.", args: pagingArgs },
    async (account, a) => listResult("roles", await restList(account, "/authz/v1/roles", "roles", {}, a))
  );

  // ---- Audit ----

  defineReadTool(
    server,
    "mimecast_list_audit_events",
    {
      title: "List Audit Events",
      description: "List what administrators and users did, such as logins and policy changes. Goes back 60 days. Returns { returned, nextPageToken, events }.",
      args: {
        start: timeArg("Start. Default is 7 days ago"),
        end: timeArg("End. Default is now"),
        search: text("Text to search for, such as an email address").optional(),
        categories: z.array(text("Category code")).optional().describe("Category codes, from mimecast_list_audit_categories"),
        ...pagingArgs
      }
    },
    async (account, a) => {
      const data = {
        startDateTime: legacyTime(a.start ?? daysAgo(7)),
        endDateTime: legacyTime(a.end ?? new Date().toISOString()),
        query: a.search,
        categories: a.categories
      };
      return listResult("events", await legacyList(account, "/api/audit/get-audit-events", data, undefined, a));
    }
  );

  defineReadTool(
    server,
    "mimecast_list_audit_categories",
    { title: "List Audit Categories", description: "List the category codes for mimecast_list_audit_events.", args: {} },
    async account => ({ categories: (await legacyCall(account, "/api/audit/get-categories")).data })
  );

  // ---- Changes ----

  defineChangeTool(
    server,
    "mimecast_add_group_members",
    {
      title: "Add Group Members",
      description: "Add addresses or domains to a Mimecast profile group. Policies often use these groups, so this can permit or block mail.",
      args: { ...memberArgs, note: text("Note to store with each member").optional() }
    },
    a => `Add ${names(a)} to the group "${a.group_name}" (ID ${a.group_id}). Any policy that uses this group will apply to them.`,
    async (account, a) => ({
      result: await account.request({
        method: "POST",
        path: `/directory/cloud-gateway/v1/groups/${encodeURIComponent(a.group_id)}/members`,
        body: { groupMembers: members(a, a.note) },
        write: true
      })
    })
  );

  defineChangeTool(
    server,
    "mimecast_remove_group_members",
    {
      title: "Remove Group Members",
      description: "Remove addresses or domains from a Mimecast profile group. Policies often use these groups, so this can change what mail is allowed.",
      args: memberArgs
    },
    a => `Remove ${names(a)} from the group "${a.group_name}" (ID ${a.group_id}). Any policy that uses this group will stop applying to them.`,
    async (account, a) => ({
      result: await account.request({
        method: "POST",
        path: `/directory/cloud-gateway/v1/groups/${encodeURIComponent(a.group_id)}/remove-members`,
        body: { groupMembers: members(a) },
        write: true
      })
    })
  );
}
