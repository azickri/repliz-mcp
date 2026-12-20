/** Broadcast tools: send one message to many chats of an account, e.g. to follow up the unanswered ones. */

import { z } from "zod";
import { registerTool, type ToolContext } from "./helpers.js";

const WINDOW_NOTE =
  "On Facebook and Instagram only chats whose last message from the person is under 24 hours old can get one, and on TikTok under 48 hours (the platform's messaging window); Telegram has no window.";

export function registerBroadcastTools(ctx: ToolContext): void {
  registerTool(
    ctx,
    "repliz_list_broadcasts",
    {
      title: "List Broadcasts",
      effect: "read",
      description:
        "List the broadcasts, newest first, with platform, accountId and account, audience (unreplied or all), delay (seconds between messages), text, media, " +
        "status (process while sending, done, canceled), total recipients with how many were sent, skipped and failed so far, createdAt and finishedAt.",
      inputSchema: {
        page: z.number().int().min(1).default(1).describe("Page number (1-based)."),
        limit: z.number().int().min(1).max(100).default(20).describe("Items per page."),
        accountIds: z.array(z.string()).optional().describe("Only broadcasts of these account ids."),
        status: z.enum(["", "process", "done", "canceled"]).optional().describe("Only broadcasts with this status. Empty for all."),
      },
    },
    async (args) =>
      ctx.client.get("/public/broadcast", {
        page: args.page,
        limit: args.limit,
        accountIds: args.accountIds,
        status: args.status,
      })
  );

  registerTool(
    ctx,
    "repliz_list_broadcast_audience",
    {
      title: "List Broadcast Audience",
      effect: "read",
      description:
        "List the chats of a Facebook, Instagram, TikTok or Telegram account that a broadcast can go to now, newest first, up to the 1,000 newest. " +
        "unreplied lists the chats whose last message came from the other person (nobody answered yet), all lists every chat. " +
        WINDOW_NOTE +
        " Returns docs (_id to send as chatIds, senderName, lastMessage with text and fromSenderAt), total (the whole audience, whatever the search) and paging.",
      inputSchema: {
        accountId: z.string().describe("The Facebook, Instagram, TikTok or Telegram account _id from repliz_list_accounts."),
        audience: z.enum(["unreplied", "all"]).default("unreplied").describe("unreplied (default) or all."),
        page: z.number().int().min(1).default(1).describe("Page number (1-based)."),
        limit: z.number().int().min(1).max(100).default(50).describe("Items per page."),
        search: z.string().optional().describe("Matches the person's name."),
      },
    },
    async (args) =>
      ctx.client.get("/public/broadcast/audience", {
        accountId: args.accountId,
        audience: args.audience,
        page: args.page,
        limit: args.limit,
        search: args.search,
      })
  );

  registerTool(
    ctx,
    "repliz_get_broadcast",
    {
      title: "Get Broadcast",
      effect: "read",
      description:
        "Get one broadcast, in the same shape as an item of repliz_list_broadcasts. Call it again while status is process to follow its counts.",
      inputSchema: {
        broadcastId: z.string().describe("The broadcast id (broadcastId, or _id from repliz_list_broadcasts)."),
      },
    },
    async (args) => ctx.client.get(`/public/broadcast/${encodeURIComponent(args.broadcastId)}`)
  );

  registerTool(
    ctx,
    "repliz_list_broadcast_recipients",
    {
      title: "List Broadcast Recipients",
      effect: "read",
      description:
        "List the recipients of a broadcast in sending order with status (pending/queued waiting for their turn at dueAt, sending, sent with sentAt and messageIds, " +
        "skipped with reason: replied, window_closed, disconnected, chat_not_found, account_not_found or canceled, failed with errorMessage).",
      inputSchema: {
        broadcastId: z.string().describe("The broadcast id."),
        page: z.number().int().min(1).default(1).describe("Page number (1-based)."),
        limit: z.number().int().min(1).max(100).default(50).describe("Items per page."),
        status: z
          .enum(["", "pending", "queued", "sending", "waiting", "sent", "skipped", "failed"])
          .optional()
          .describe("Only recipients with this status; waiting is pending, queued and sending together. Empty for all."),
      },
    },
    async (args) =>
      ctx.client.get(`/public/broadcast/${encodeURIComponent(args.broadcastId)}/recipient`, {
        page: args.page,
        limit: args.limit,
        status: args.status,
      })
  );

  registerTool(
    ctx,
    "repliz_create_broadcast",
    {
      title: "Create Broadcast",
      effect: "additive",
      description:
        "Send one message to many chats of a Facebook, Instagram, TikTok or Telegram account, e.g. to follow up the chats nobody answered. " +
        "Pick the chats from repliz_list_broadcast_audience: chatIds, or isAll true with excludedChatIds to send to the whole audience (its 1,000 newest chats) without listing it. " +
        "Repliz sends to one chat at a time, delay seconds apart, and checks each chat again just before: a chat whose window closed, or (with unreplied) that was answered before its turn, is skipped. " +
        WINDOW_NOTE +
        " Messages can't be taken back: confirm the account, the chats and the text with the user first. One broadcast runs per account at a time (409). Returns broadcastId and total.",
      inputSchema: {
        accountId: z.string().describe("The Facebook, Instagram, TikTok or Telegram account _id."),
        audience: z.enum(["unreplied", "all"]).describe("The audience the chats were picked from, as in repliz_list_broadcast_audience."),
        delay: z
          .union([
            z.literal(5),
            z.literal(10),
            z.literal(15),
            z.literal(30),
            z.literal(60),
            z.literal(120),
            z.literal(300),
            z.literal(600),
            z.literal(900),
            z.literal(1800),
            z.literal(3600),
          ])
          .default(5)
          .describe("Seconds between two messages: 5 (default), 10, 15, 30, 60, 120, 300, 600, 900, 1800 or 3600."),
        isAll: z.boolean().optional().describe("true sends to the whole audience except excludedChatIds. Otherwise chatIds is required."),
        chatIds: z.array(z.string()).max(1000).optional().describe("Chat _id values from repliz_list_broadcast_audience, up to 1,000."),
        excludedChatIds: z.array(z.string()).max(1000).optional().describe("With isAll, the chats to leave out."),
        text: z
          .string()
          .max(1000)
          .optional()
          .describe("Up to 1,000 characters. {name} becomes each person's name and {Hi|Hello} picks one at random. Required when there is no media."),
        media: z
          .object({
            type: z.enum(["image", "video"]),
            url: z.string().describe("Public URL of the file, e.g. from repliz_upload_file."),
            thumbnail: z.string().optional().describe("Preview URL, and the video cover on Telegram."),
            duration: z.number().min(0).optional().describe("Video length in seconds."),
            mimetype: z.string().describe("e.g. image/jpeg or video/mp4."),
          })
          .optional()
          .describe("One image or video sent right after the text. Facebook, Instagram and Telegram only."),
      },
    },
    async (args) => ctx.client.post("/public/broadcast", args)
  );

  registerTool(
    ctx,
    "repliz_cancel_broadcast",
    {
      title: "Cancel Broadcast",
      effect: "destructive",
      description:
        "Stop a broadcast that is still sending. The chats that haven't got it yet are skipped (reason canceled); messages already sent stay in the chats. 400 when it isn't sending.",
      inputSchema: {
        broadcastId: z.string().describe("The broadcast id."),
      },
    },
    async (args) => ctx.client.put(`/public/broadcast/${encodeURIComponent(args.broadcastId)}/cancel`, {})
  );

  registerTool(
    ctx,
    "repliz_delete_broadcast",
    {
      title: "Delete Broadcast",
      effect: "destructive",
      description:
        "Delete a broadcast that is done or canceled, with its recipients. Messages already sent stay in the chats. Cancel one that is still sending first (400).",
      inputSchema: {
        broadcastId: z.string().describe("The broadcast id."),
      },
    },
    async (args) => ctx.client.delete(`/public/broadcast/${encodeURIComponent(args.broadcastId)}`)
  );
}
