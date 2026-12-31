/** Comment inbox tools (the cross-platform comment management inbox). */

import { z } from "zod";
import { registerTool, type ToolContext } from "./helpers.js";

const COMMENT_STATUS = ["pending", "resolved", "ignored"] as const;
const COMMENT_TYPE = ["comment", "mention"] as const;

const imageObjectSchema = z
  .object({
    url: z.string().describe("Public URL of the image file."),
    thumbnail: z.string().optional(),
    mimetype: z.string().describe("e.g. image/jpeg"),
  })
  .describe(
    "Optional image sent along with the reply text. Supported on Facebook, Threads, TikTok, LinkedIn and X (Twitter), ignored on other platforms."
  );

const videoObjectSchema = z
  .object({
    url: z.string().describe("Public URL of the video file."),
    thumbnail: z.string().optional().describe("Cover image shown in Repliz, not sent to the platform."),
    duration: z.number().describe("Duration in seconds."),
    mimetype: z.string().describe("video/mp4, or video/quicktime (MOV) on Threads."),
  })
  .describe(
    "Optional video sent along with the reply text instead of an image. Supported on Threads (MP4 or MOV) and X (Twitter, MP4 only); other platforms answer 400. The request waits until the platform has processed the video, up to about 40 seconds."
  );

export function registerCommentTools(ctx: ToolContext): void {
  registerTool(
    ctx,
    "repliz_list_comments",
    {
      title: "List Comments",
      effect: "read",
      description:
        "List comments in your Repliz inbox across connected accounts. Supports pagination and filtering by status, type, account(s), and search term. " +
        "Threads posts that mention an account are in the inbox too, with type 'mention'; reply to them with repliz_reply_comment like a comment.",
      inputSchema: {
        page: z.number().int().min(1).default(1).describe("Page number (1-based)."),
        limit: z.number().int().min(1).max(100).default(20).describe("Items per page."),
        status: z
          .enum(COMMENT_STATUS)
          .optional()
          .describe("Filter by handling status."),
        type: z
          .enum(COMMENT_TYPE)
          .optional()
          .describe(
            "comment for comments on the account posts, mention for Threads posts that mention the account. Both when left out."
          ),
        accountIds: z
          .array(z.string())
          .optional()
          .describe("Filter to comments belonging to these account id(s)."),
        search: z.string().optional().describe("Search within comment text."),
      },
    },
    async (args) =>
      ctx.client.get("/public/comment", {
        page: args.page,
        limit: args.limit,
        status: args.status,
        type: args.type,
        accountIds: args.accountIds,
        search: args.search,
      })
  );

  registerTool(
    ctx,
    "repliz_get_comment",
    {
      title: "Get Comment",
      effect: "read",
      description:
        "Get the full details of a single comment by its id. skipReason is set when the AI filter of an automation left the comment out.",
      inputSchema: {
        commentId: z.string().describe("The comment id."),
      },
    },
    async (args) => ctx.client.get(`/public/comment/${encodeURIComponent(args.commentId)}`)
  );

  registerTool(
    ctx,
    "repliz_get_comment_thread",
    {
      title: "Get Comment Thread",
      effect: "read",
      description:
        "Get what a reply inside another comment answers, read live from the platform. A comment with comment.parentId is such a reply. " +
        "Returns docs oldest first: on Facebook, Instagram, TikTok and LinkedIn the parent comment and the replies under it posted before this comment; " +
        "on Threads the chain of replies above it (up to 10). Each item has isOwner (written by the connected account), and commentId and status when it is also in the inbox. " +
        "Empty docs for a comment on the post itself. Read it before replying to a follow-up so the reply fits the conversation.",
      inputSchema: {
        commentId: z.string().describe("The comment id (the inbox _id, not the platform comment id)."),
      },
    },
    async (args) =>
      ctx.client.get(`/public/comment/${encodeURIComponent(args.commentId)}/thread`)
  );

  registerTool(
    ctx,
    "repliz_reply_comment",
    {
      title: "Reply to Comment",
      effect: "additive",
      description:
        "Post a public reply to a comment. The reply is published to the original platform (Facebook, Instagram, etc.). " +
        "For a comment with comment.parentId (a reply inside another comment) the reply goes under the parent comment on Facebook, Instagram, TikTok and LinkedIn, and under the comment itself on Threads; on Instagram start the text with @username so the person is notified. " +
        "Add `image` { url, mimetype, thumbnail? } to send a picture with the text on Facebook, Threads, TikTok, LinkedIn and X (Twitter). " +
        "Or add `video` { url, duration, mimetype, thumbnail? } instead of `image` to send a video on Threads (MP4 or MOV) and X (Twitter, MP4 only); the call waits up to about 40 seconds while the platform processes it. " +
        "A Business Profile review (comment.rating) has one reply, so a new reply replaces the one before (at most 4,096 bytes).",
      inputSchema: {
        commentId: z.string().describe("The comment id to reply to."),
        text: z.string().describe("The reply text to publish."),
        image: imageObjectSchema.optional(),
        video: videoObjectSchema.optional(),
      },
    },
    async (args) =>
      ctx.client.post(`/public/comment/${encodeURIComponent(args.commentId)}`, {
        text: args.text,
        ...(args.image ? { image: args.image } : {}),
        ...(args.video ? { video: args.video } : {}),
      })
  );

  registerTool(
    ctx,
    "repliz_update_comment_status",
    {
      title: "Update Comment Status",
      effect: "destructive",
      description:
        "Update the handling status of a comment in your Repliz inbox (pending, resolved, or ignored).",
      inputSchema: {
        commentId: z.string().describe("The comment id."),
        status: z.enum(COMMENT_STATUS).describe("The new status."),
      },
    },
    async (args) =>
      ctx.client.put(`/public/comment/${encodeURIComponent(args.commentId)}/status`, {
        status: args.status,
      })
  );

  registerTool(
    ctx,
    "repliz_delete_comment",
    {
      title: "Delete Comment",
      effect: "destructive",
      description:
        "Delete a comment from the social media platform by its id. Irreversible — confirm with the user before calling. " +
        "A Threads mention (type 'mention') can't be deleted, the post belongs to another Threads user, so it fails with 400; mark it resolved or ignored instead. " +
        "A Business Profile review can't be deleted either (400); delete your reply to it with repliz_delete_content_comment.",
      inputSchema: {
        commentId: z.string().describe("The comment id to delete."),
      },
    },
    async (args) =>
      ctx.client.delete(`/public/comment/${encodeURIComponent(args.commentId)}`)
  );
}
