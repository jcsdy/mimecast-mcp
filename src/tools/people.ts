import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { legacyList, pageFrom, restList } from "../mimecast/lists.js";
import { defineReadTool, listResult, pagingArgs, text } from "./common.js";

const TRAINING = {
  performance_summary: "company/get-performance-summary",
  performance_details: "company/get-performance-details",
  safe_score_summary: "company/get-safe-score-summary",
  safe_score_details: "company/get-safe-score-details",
  watchlist_summary: "company/get-watchlist-summary",
  watchlist_details: "company/get-watchlist-details",
  training_queue: "queue/get-queue",
  phishing_campaigns: "phishing/campaign/get-campaign",
  phishing_campaign_users: "phishing/campaign/get-user-data"
} as const;

const score = (what: string) => z.number().int().min(0).max(100).optional().describe(what);

export function registerPeopleTools(server: McpServer): void {
  defineReadTool(
    server,
    "mimecast_get_awareness_training",
    {
      title: "Get Awareness Training Report",
      description:
        "Get one Awareness Training report: training performance, SAFE scores, the watchlist of users who need help, the training queue, or phishing simulations. The _details reports are per user. Needs the Awareness Training product.",
      args: {
        report: z.enum(Object.keys(TRAINING) as [keyof typeof TRAINING, ...(keyof typeof TRAINING)[]]),
        campaign_id: text("Campaign ID, from the phishing_campaigns report. Needed for phishing_campaign_users.").optional(),
        ...pagingArgs
      }
    },
    async (account, a) => {
      const isCampaign = a.report.startsWith("phishing_");
      if (a.campaign_id && !isCampaign) throw new Error("campaign_id is only for the phishing reports.");
      if (a.report === "phishing_campaign_users" && !a.campaign_id) throw new Error("phishing_campaign_users needs campaign_id.");
      const key = a.report === "phishing_campaign_users" ? "items" : undefined;
      const data = a.campaign_id ? { id: a.campaign_id } : undefined;
      return { report: a.report, ...listResult("results", await legacyList(account, `/api/awareness-training/${TRAINING[a.report]}`, data, key, a)) };
    }
  );

  defineReadTool(
    server,
    "mimecast_get_human_risk",
    {
      title: "Get Human Risk",
      description:
        "Get human risk scores (0 to 100) for the whole organization by month, or by department or location. For people, use mimecast_search_risky_users. Needs the Human Risk product.",
      args: {
        level: z.enum(["organization", "departments", "locations"]).default("organization"),
        ...pagingArgs
      }
    },
    async (account, a) =>
      a.level === "organization"
        ? { risk: await account.request({ path: "/human-risk/v1/organization" }) }
        : listResult(a.level, await restList(account, `/human-risk/v1/${a.level}`, a.level, {}, a))
  );

  defineReadTool(
    server,
    "mimecast_search_risky_users",
    {
      title: "Search Risky Users",
      description:
        "List people by human risk score, highest first, with their behaviour and how much they are attacked. Needs the Human Risk product. Returns { returned, nextPageToken, users }.",
      args: {
        name: text("Only people whose name contains this").optional(),
        email: text("Only email addresses containing this").optional(),
        department: text("Only departments containing this").optional(),
        min_risk_score: score("Lowest human risk score to include"),
        min_attack_score: score("Lowest attack score to include"),
        ...pagingArgs
      }
    },
    async (account, a) => {
      const contains = (value?: string) => (value ? { partial: value } : undefined);
      const atLeast = (value?: number) => (value === undefined ? undefined : { gte: value });
      const result = await account.request<Record<string, unknown>>({
        method: "POST",
        path: "/human-risk/v1/individuals/search",
        query: { pageSize: a.page_size, pageToken: a.page_token },
        body: {
          // Undefined filters are left out when this becomes JSON
          filters: {
            displayName: contains(a.name),
            emailAddress: contains(a.email),
            department: contains(a.department),
            humanRiskScore: atLeast(a.min_risk_score),
            attackScore: atLeast(a.min_attack_score)
          },
          orderBy: "humanRiskScore:desc"
        }
      });
      return listResult("users", pageFrom(result, "individuals"));
    }
  );
}
