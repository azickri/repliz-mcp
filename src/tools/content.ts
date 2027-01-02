/** Content tools: published posts on connected accounts, their comments and stats. */

import { z } from "zod";
import { registerTool, type ToolContext } from "./helpers.js";
import { buttonObjectSchema, carouselObjectSchema, quickReplyObjectSchema } from "./message.js";

const imageObjectSchema = z
  .object({
    url: z.string().describe("Public URL of the image file."),
    thumbnail: z.string().optional(),
    mimetype: z.string().describe("e.g. image/jpeg"),
  })
  .describe(
    "Optional image sent along with the text. Supported on Facebook, Threads, TikTok, LinkedIn and X (Twitter), ignored on other platforms."
  );

const videoObjectSchema = z
  .object({
    url: z.string().describe("Public URL of the video file."),
    thumbnail: z.string().optional().describe("Cover image shown in Repliz, not sent to the platform."),
    duration: z.number().describe("Duration in seconds."),
    mimetype: z.string().describe("video/mp4, or video/quicktime (MOV) on Threads."),
  })
  .describe(
    "Optional video sent along with the text instead of an image. Supported on Threads (MP4 or MOV) and X (Twitter, MP4 only); other platforms answer 400. The request waits until the platform has processed the video, up to about 40 seconds."
  );

const quotePostSchema = z
  .object({
    id: z
      .string()
      .regex(/^\d+$/)
      .describe(
        "The id of the Threads post to quote, from repliz_get_threads_content_by_url, repliz_search_threads_content or repliz_search_threads_user_content, or from repliz_list_content for the account's own posts."
      ),
  })
  .describe(
    "Threads only: quote a Threads post in the comment, shown as a card under the text. Works together with `image`, `video` and `commentId`; other platforms answer 400."
  );

export function registerContentTools(ctx: ToolContext): void {
  registerTool(
    ctx,
    "repliz_list_content",
    {
      title: "List Content",
      effect: "read",
      description:
        "List published content (posts/media or stories) for a connected account. Uses cursor pagination via `nextToken`. On X, each page is read live and costs 1 X credit of the account owner (nothing when it fails or returns no posts; 400 without enough credit). WhatsApp and Telegram accounts list the posts of one of their channels, so pass `channelId`. Pinterest accounts list all their pins, or the pins of one board with `channelId`. A Threads post with a text attachment includes `textAttachment` ({ text, link }). Threads: type `reply` lists the replies the account wrote (on its own posts and on other people's), and every Threads item has `additionalInfo` { isReply, parentId, rootId }; pass parentId to repliz_get_threads_content_by_id to read the post a reply answers. Business Profile accounts list the posts of the location, 25 per page, each with `googleBusiness` { postType: standard, event or offer; state: live, processing, rejected, scheduled or recurring } and the event or offer name in `title`; they have no comments and no statistic. With type `review` a Business Profile account lists the customer reviews of the location instead, 50 per page, most recently updated first: `owner` is the customer, `description` the review text (empty when only stars were given), and `review` { rating 1-5, reply { text, updatedAt } or null, updatedAt }; the response adds `summary` { averageRating, totalReviewCount }. Reply to a review with repliz_create_content_comment (contentId = the review id) and delete the reply with repliz_delete_content_comment.",
      inputSchema: {
        accountId: z.string().describe("The account id whose content to list."),
        type: z
          .enum(["media", "story", "reply", "review"])
          .optional()
          .describe(
            "Content type to list: `media` for posts (default). `story` (Instagram only) for the stories still live, `reply` (Threads only) for the replies the account wrote, `review` (Business Profile only) for the customer reviews of the location. Any other platform returns 400 for `story`, `reply` or `review`."
          ),
        channelId: z
          .string()
          .optional()
          .describe(
            "Required for WhatsApp and Telegram accounts: the id of a channel (type 'channel', not a group) from repliz_whatsapp_channels or repliz_telegram_channels. Optional for Pinterest: a board id from repliz_pinterest_boards."
          ),
        nextToken: z.string().optional().describe("Pagination cursor from a previous response."),
      },
    },
    async (args) =>
      ctx.client.get("/public/content", {
        accountId: args.accountId,
        type: args.type,
        channelId: args.channelId,
        nextToken: args.nextToken,
      })
  );

  registerTool(
    ctx,
    "repliz_get_content",
    {
      title: "Get Content",
      effect: "read",
      description: "Get the details of a single piece of content.",
      inputSchema: {
        contentId: z.string().describe("The content id."),
        accountId: z.string().describe("The account id that owns the content."),
      },
    },
    async (args) =>
      ctx.client.get(`/public/content/${encodeURIComponent(args.contentId)}`, {
        accountId: args.accountId,
      })
  );

  registerTool(
    ctx,
    "repliz_get_content_comments",
    {
      title: "Get Content Comments",
      effect: "read",
      description:
        "List comments on a piece of content. Pass `commentId` to fetch replies to a specific comment. Uses cursor pagination via `nextToken`. " +
        "Each comment has `likeCount`, its likes on Facebook, Instagram, TikTok, YouTube and X, or null on Threads and LinkedIn. " +
        "On X, each page is read live and costs 2 X credits of the account owner (nothing when it fails or returns no comments; 400 without enough credit).",
      inputSchema: {
        contentId: z.string().describe("The content id."),
        accountId: z.string().describe("The account id that owns the content."),
        commentId: z.string().optional().describe("Fetch replies under this comment id."),
        nextToken: z.string().optional().describe("Pagination cursor from a previous response."),
      },
    },
    async (args) =>
      ctx.client.get(`/public/content/${encodeURIComponent(args.contentId)}/comment`, {
        accountId: args.accountId,
        commentId: args.commentId,
        nextToken: args.nextToken,
      })
  );

  registerTool(
    ctx,
    "repliz_create_content_comment",
    {
      title: "Comment on Content",
      effect: "additive",
      description:
        "Post a comment on a piece of content, or reply to an existing comment by passing `commentId`. " +
        "Add `image` { url, mimetype, thumbnail? } to send a picture with the text on Facebook, Threads, TikTok, LinkedIn and X (Twitter). " +
        "Or add `video` { url, duration, mimetype, thumbnail? } instead of `image` to send a video on Threads (MP4 or MOV) and X (Twitter, MP4 only); the call waits up to about 40 seconds while the platform processes it. " +
        "To reply to a Threads post from its link, get its id with repliz_get_threads_content_by_url first. " +
        "On Threads, add `quotePost` { id } to quote another Threads post in the comment: contentId is the post to reply to, quotePost.id the post to quote. " +
        "Business Profile: contentId is a review id from repliz_list_content with type `review`, and the text becomes the review's one public reply, replacing the one before (at most 4,096 bytes). Confirm the reply text with the user first.",
      inputSchema: {
        contentId: z.string().describe("The content id to comment on."),
        accountId: z.string().describe("The account id posting the comment."),
        text: z.string().describe("The comment text."),
        commentId: z.string().optional().describe("Reply to this comment id instead of the post."),
        image: imageObjectSchema.optional(),
        video: videoObjectSchema.optional(),
        quotePost: quotePostSchema.optional(),
      },
    },
    async (args) =>
      ctx.client.post(`/public/content/${encodeURIComponent(args.contentId)}/comment`, {
        accountId: args.accountId,
        text: args.text,
        ...(args.commentId ? { commentId: args.commentId } : {}),
        ...(args.image ? { image: args.image } : {}),
        ...(args.video ? { video: args.video } : {}),
        ...(args.quotePost ? { quotePost: args.quotePost } : {}),
      })
  );

  registerTool(
    ctx,
    "repliz_get_content_statistic",
    {
      title: "Get Content Statistics",
      effect: "read",
      description:
        "Get engagement statistics/insights for a piece of content. The result is cached for 15 minutes, except on X: there every call is read live and costs 0.2 X credit of the account owner (nothing when it fails; 400 without enough credit), so don't poll it. For a Facebook post, `insight` adds the views, reach (unique viewers), clicks and reactions in total and per type; it is null when the Page hasn't granted read_insights (a Page connected before November 13, 2026 must be reconnected once). For a reel or video the Page uploaded itself, `insight.video` adds its type (reel or video), length, average and total watch time in seconds and retention (the fraction of plays still watching at each second); a reel adds plays, replays and follows, a video adds 3-second views and complete views (97%); it is null for other posts. For Instagram, `mediaProductType` tells the post type: FEED adds follows, profile visits and profile activity; REELS adds average and total watch time in seconds and skip rate (percent skipped in the first 3 seconds); STORY adds follows, profile visits, profile activity, replies and navigation (no likes, comments or saves). An Instagram post with a poll in its caption has `poll`: each option's text and percentage (a 0-1 fraction of the votes), totalVotes and expiresAt (empty for a poll with no end date); it is null for a post without a poll, for a story, and on an account without Music & Research. For a YouTube video, `insight` adds YouTube Analytics: watch time in minutes, average view duration in seconds, average percentage viewed, subscribers gained and lost and shares since upload, daily views and watch time of the last 28 days, and views per traffic source (e.g. YT_SEARCH, RELATED_VIDEO, SHORTS). New videos can show 0 there for 2-3 days, and the insight is cached for 6 hours.",
      inputSchema: {
        contentId: z.string().describe("The content id."),
        accountId: z.string().describe("The account id that owns the content."),
      },
    },
    async (args) =>
      ctx.client.get(`/public/content/${encodeURIComponent(args.contentId)}/statistic`, {
        accountId: args.accountId,
      })
  );

  registerTool(
    ctx,
    "repliz_message_content_comment",
    {
      title: "Send DM to Content Commenter",
      effect: "additive",
      description:
        "Send a private message (DM) to the author of a comment on your content (Facebook and Instagram). Provide `text`, or exactly one of `button`, `carousel` or `quickReply` instead, with the same shape as in repliz_send_message. A tapped postback button reaches the user's webhook as a `postback` event and a tapped quick reply as a `chat` event, both with `message.payload`.",
      inputSchema: {
        contentId: z.string().describe("The content id."),
        accountId: z.string().describe("The account id sending the message."),
        commentId: z.string().describe("The comment id whose author will be messaged."),
        text: z.string().optional().describe("The message text."),
        button: buttonObjectSchema.optional(),
        carousel: carouselObjectSchema.optional(),
        quickReply: quickReplyObjectSchema.optional(),
      },
    },
    async (args) =>
      ctx.client.post(`/public/content/${encodeURIComponent(args.contentId)}/message`, {
        accountId: args.accountId,
        commentId: args.commentId,
        ...(args.text !== undefined ? { text: args.text } : {}),
        ...(args.button !== undefined ? { button: args.button } : {}),
        ...(args.carousel !== undefined ? { carousel: args.carousel } : {}),
        ...(args.quickReply !== undefined ? { quickReply: args.quickReply } : {}),
      })
  );

  registerTool(
    ctx,
    "repliz_delete_content_comment",
    {
      title: "Delete Content Comment",
      effect: "destructive",
      description:
        "Delete a comment on a piece of content. Irreversible — confirm before calling. " +
        "Business Profile: deletes your reply to a review, with contentId and commentId both the review id; the review itself can't be deleted.",
      inputSchema: {
        contentId: z.string().describe("The content id."),
        commentId: z.string().describe("The comment id to delete."),
        accountId: z.string().describe("The account id that owns the content."),
      },
    },
    async (args) =>
      ctx.client.delete(
        `/public/content/${encodeURIComponent(args.contentId)}/comment/${encodeURIComponent(
          args.commentId
        )}`,
        { accountId: args.accountId }
      )
  );

  registerTool(
    ctx,
    "repliz_delete_content",
    {
      title: "Delete Content",
      effect: "destructive",
      description:
        "Remove/delete a published post/content from a connected account: Facebook, Threads, YouTube, LinkedIn, X, Pinterest or Business Profile. Irreversible — confirm before calling.",
      inputSchema: {
        contentId: z.string().describe("The content id to remove."),
        accountId: z.string().describe("The account id that owns the content."),
      },
    },
    async (args) =>
      ctx.client.delete(`/public/content/${encodeURIComponent(args.contentId)}`, {
        accountId: args.accountId,
      })
  );

  registerTool(
    ctx,
    "repliz_like_content_comment",
    {
      title: "Like Content Comment",
      effect: "additive",
      description:
        "Like or add a reaction to a specific comment on a piece of content using a connected account.",
      inputSchema: {
        contentId: z.string().describe("The content id containing the comment."),
        commentId: z.string().describe("The comment id to like."),
        accountId: z.string().describe("The account id used to perform the like action."),
      },
    },
    async (args) =>
      ctx.client.post(
        `/public/content/${encodeURIComponent(args.contentId)}/like/${encodeURIComponent(
          args.commentId
        )}`,
        undefined,
        { accountId: args.accountId }
      )
  );

  registerTool(
    ctx,
    "repliz_list_collaborations",
    {
      title: "List Collaboration Invites",
      effect: "read",
      description:
        "List the collaboration invites an Instagram account has not answered yet: posts of other accounts that want it as a collaborator. " +
        "Requires Music & Research turned on for the account (repliz_authorize_instagram_music, then repliz_connect_instagram_music, or Turn On on the account card in Repliz); otherwise it fails with 400, as does an account that isn't Instagram. " +
        "Each invite has `id` (pass it to repliz_answer_collaboration), `username` of the account that sent it, `description` (the caption) and `medias` with one picture or video, only the first slide of a carousel. " +
        "For the link, publish time and every slide, find the post with the same id in repliz_search_instagram_user_content with that username (Business and Creator accounts only). " +
        "Up to 50 per page with `nextToken`. Instagram allows 300 reads per account in 24 hours, so don't poll it.",
      inputSchema: {
        accountId: z
          .string()
          .describe("The id of a connected Instagram account with Music & Research turned on."),
        nextToken: z.string().optional().describe("Pagination cursor from a previous response."),
      },
    },
    async (args) =>
      ctx.client.get("/public/content/collaboration", {
        accountId: args.accountId,
        nextToken: args.nextToken,
      })
  );

  registerTool(
    ctx,
    "repliz_answer_collaboration",
    {
      title: "Answer Collaboration Invite",
      effect: "destructive",
      description:
        "Accept or decline a collaboration invite from repliz_list_collaborations. Accepting shows the post of the other account on this account's profile, publicly; declining removes the invite. " +
        "Tell the user which post and account it is and confirm the answer before calling. Instagram allows 50 answers per account in 24 hours.",
      inputSchema: {
        contentId: z.string().describe("The id of the invite, from repliz_list_collaborations."),
        accountId: z.string().describe("The invited Instagram account id."),
        isAccepted: z.boolean().describe("true to accept the invite, false to decline it."),
      },
    },
    async (args) =>
      ctx.client.post(`/public/content/collaboration/${encodeURIComponent(args.contentId)}`, {
        accountId: args.accountId,
        isAccepted: args.isAccepted,
      })
  );
}
