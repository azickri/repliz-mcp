/** Report tools: list, get, and retry reports. */

import { z } from "zod";
import { registerTool, type ToolContext } from "./helpers.js";

export function registerReportTools(ctx: ToolContext): void {
  registerTool(
    ctx,
    "repliz_list_reports",
    {
      title: "List Reports",
      effect: "read",
      description:
        "List system and analytics reports. Supports pagination and filtering by type, status, account id(s), and search term.",
      inputSchema: {
        page: z.number().int().min(1).default(1).describe("Page number (1-based)."),
        limit: z.number().int().min(1).max(100).default(20).describe("Items per page."),
        type: z
          .string()
          .optional()
          .describe(
            "Automation module filter: delete, reply, like, message, chat, story, or mention (a DM to an Instagram story mention)."
          ),
        status: z.string().optional().describe("Report status filter."),
        accountIds: z
          .array(z.string())
          .optional()
          .describe("Filter reports to specific connected account id(s)."),
        search: z.string().optional().describe("Search query string."),
      },
    },
    async (args) =>
      ctx.client.get("/public/report", {
        page: args.page,
        limit: args.limit,
        type: args.type,
        status: args.status,
        accountIds: args.accountIds,
        search: args.search,
      })
  );

  registerTool(
    ctx,
    "repliz_get_report",
    {
      title: "Get Report",
      effect: "read",
      description: "Get full details of a single report by its report id.",
      inputSchema: {
        reportId: z.string().describe("The report id."),
      },
    },
    async (args) => ctx.client.get(`/public/report/${encodeURIComponent(args.reportId)}`)
  );

  registerTool(
    ctx,
    "repliz_retry_report",
    {
      title: "Retry Report",
      effect: "additive",
      description:
        "Retry a failed automation report on the same comment or message. Without text the automation runs again with its current settings: a text reply uses the text as it is now, a keyword reply is matched again, and an AI reply is written again (a chat report sends the text of the failed attempt again). With text that text is sent instead, exactly as written, for example a shorter reply after the platform turned one down for being too long; a delete or like report has no reply and returns 400. When the automation is gone, a retry without text returns 400 'automation not found'. A link reminder report (isFollowUp: true) and an email or phone question report (isInput: true) can't be retried and return 400.",
      inputSchema: {
        reportId: z.string().describe("The report id to retry."),
        text: z
          .string()
          .max(10000)
          .optional()
          .describe(
            "Reply to send instead of the reply of the automation, exactly as written (no AI, no spintax). Leave out to run the automation again with its current settings."
          ),
      },
    },
    async (args) =>
      ctx.client.put(
        `/public/report/${encodeURIComponent(args.reportId)}/retry`,
        args.text ? { text: args.text } : undefined
      )
  );
}
