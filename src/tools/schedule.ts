/** Scheduled-post tools: create, list, update, retry, and delete posts. */

import { z } from 'zod';
import { registerTool, type ToolContext } from './helpers.js';

const POST_TYPE = [
  'text',
  'image',
  'video',
  'reel',
  'album',
  'link',
  'story',
  'document',
] as const;
const REPLY_TYPE = [
  'text',
  'image',
  'video',
  'reel',
  'album',
  'link',
  'story',
] as const;
const SCHEDULE_STATUS = ['pending', 'process', 'error', 'success'] as const;

const mediaSchema = z
  .object({
    type: z
      .enum(['image', 'video', 'document'])
      .describe('Media type: image, video, or document (a PDF, for a LinkedIn document post).'),
    url: z.string().describe('Public URL of the media file.'),
    thumbnail: z
      .string()
      .optional()
      .describe('Public URL of the thumbnail image.'),
    alt: z
      .string()
      .optional()
      .describe('Alt text / accessibility description.'),
    customThumbnail: z
      .boolean()
      .optional()
      .describe('Whether a custom thumbnail is used.'),
  })
  .describe('A single media item attached to the post.');

const metaSchema = z
  .object({
    title: z.string().default(''),
    description: z.string().default(''),
    url: z.string().default(''),
  })
  .describe(
    "Link preview metadata. Used for 'link' posts; otherwise leave empty.",
  );

const musicVolumeSchema = z
  .object({
    video: z.number().default(50).describe('Video volume level (e.g. 50).'),
    music: z.number().default(100).describe('Music volume level (e.g. 100).'),
  })
  .describe('Volume settings for video and background music.');

const musicSchema = z
  .object({
    id: z
      .string()
      .describe(
        'Track ID: from repliz_tiktok_trending_music for TikTok, from repliz_tiktok_open_music for a video on a TikTok Open account (its volume is ignored there), or from repliz_instagram_audio for an Instagram video or reel of an account with Music & Research turned on.',
      ),
    artist: z.string().describe('Music artist name.'),
    name: z.string().describe('Music track name/title.'),
    thumbnail: z.string().describe('Music track thumbnail URL.'),
    volume: musicVolumeSchema
      .optional()
      .default({ video: 50, music: 100 })
      .describe('Volume settings for video and music.'),
  })
  .describe(
    'Background music attached to the post: TikTok, or an Instagram video or reel of an account with Music & Research turned on. Each account takes a track of its own platform; Instagram ignores it on other accounts.',
  );

const productSchema = z.object({
  id: z.string(),
  name: z.string(),
  thumbnail: z.string(),
  currency: z.string(),
  price: z.number(),
});

const playlistSchema = z.object({
  id: z
    .string()
    .min(1)
    .describe('Playlist ID from repliz_youtube_playlists, like PLJ3a7kQZr5lV0x8m9nqTbHc2wYdE4fGhK.'),
  name: z
    .string()
    .default('')
    .describe('Playlist name, shown in Repliz and in playlistErrorMessage.'),
});

const channelSchema = z
  .object({
    id: z
      .string()
      .describe(
        'Channel, group or board ID as listed: WhatsApp ends in @newsletter or @g.us, Telegram is a number like -1001234567890, a Pinterest board is a number like 1006921296753698211.',
      ),
    name: z.string().describe('Channel, group or board name.'),
    picture: z.string().default('').describe('Channel, group or board picture URL.'),
    type: z
      .enum(['channel', 'group', 'board'])
      .describe(
        "Whether it is a channel, a group or a Pinterest board ('board'). Telegram ids look alike, so this decides where it posts.",
      ),
    isStatus: z
      .boolean()
      .optional()
      .describe(
        'WhatsApp and Telegram: true posts it as the Status (WhatsApp) or Story (Telegram) of the channel or group for 24 hours, instead of a normal post or chat message. Only for an item listed with isStatusSupported true. Takes text, image and video, no poll. Default false.',
      ),
  })
  .describe(
    "WhatsApp and Telegram: the channel or group to post to, an item from repliz_whatsapp_channels or repliz_telegram_channels; omit to post to the account's WhatsApp Status or Telegram story. Pinterest (required): the board to pin to, an item from repliz_pinterest_boards.",
  );

const textAttachmentSchema = z.object({
  text: z
    .string()
    .max(10000)
    .describe(
      'The attached text, up to 10,000 characters, posted as plain text. Empty for no attachment.',
    ),
  link: z
    .string()
    .default('')
    .describe('Optional link shown at the end of the attachment.'),
});

const quotePostSchema = z
  .object({
    id: z
      .string()
      .regex(/^\d+$/)
      .describe(
        'The id of a Threads post from repliz_search_threads_content, repliz_search_threads_user_content or repliz_get_threads_content_by_url. The only field needed: Repliz reads the post on Threads when the schedule is saved and fills url, username, text, picture and thumbnail.',
      ),
  })
  .passthrough();

const LOCAL_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;

const googleBusinessEventSchema = z.object({
  startAt: z
    .string()
    .regex(LOCAL_DATE_TIME)
    .describe(
      'When the event or offer starts, as YYYY-MM-DDTHH:mm in the local time of the business, with no time zone, e.g. 2026-12-20T08:00.',
    ),
  endAt: z
    .string()
    .regex(LOCAL_DATE_TIME)
    .describe('When it ends, in the same format. Must be after startAt.'),
});

const googleBusinessOfferSchema = z.object({
  couponCode: z.string().optional().describe('Coupon code shown with the offer.'),
  redeemUrl: z
    .string()
    .optional()
    .describe('Link where the offer can be redeemed online. Must be a valid URL when set.'),
  terms: z.string().optional().describe('Terms and conditions of the offer.'),
});

const googleBusinessButtonSchema = z.object({
  type: z
    .enum(['book', 'order', 'shop', 'learn_more', 'sign_up', 'call'])
    .describe(
      "The label of the button: 'book' (Book), 'order' (Order online), 'shop' (Buy), 'learn_more' (Learn more), 'sign_up' (Sign up) or 'call' (Call now).",
    ),
  url: z
    .string()
    .optional()
    .describe(
      "The page the button opens, required for every type except 'call', which calls the phone number of the Business Profile.",
    ),
});

const additionalInfoSchema = z
  .object({
    isAiGenerated: z
      .boolean()
      .default(false)
      .describe(
        'Label the post as made or changed with AI, with each platform own label. Used by TikTok video, YouTube video, Facebook reel, Pinterest, Threads (the post and every reply of the thread) and Instagram (every type, on an album the whole carousel).',
      ),
    isDraft: z
      .boolean()
      .default(false)
      .describe(
        "TikTok and Facebook: keep the post as a draft instead of publishing it, and the user publishes it themselves. TikTok sends it to the TikTok app inbox (postId INBOX_TIKTOK). Facebook saves it in the Page drafts of Meta Business Suite, every type except story (a story is published as usual), and postId is the draft's id. Automation and firstComment don't run on a draft.",
      ),
    isAutoAddMusic: z.boolean().default(false),
    isCommentDisabled: z
      .boolean()
      .default(false)
      .describe('TikTok video, image, or album: turn off comments on the post. Ignored for a draft.'),
    isDuetDisabled: z
      .boolean()
      .default(false)
      .describe('TikTok video: turn off Duet. Ignored for a draft.'),
    isStitchDisabled: z
      .boolean()
      .default(false)
      .describe('TikTok video: turn off Stitch. Ignored for a draft.'),
    isBrandOrganic: z
      .boolean()
      .optional()
      .describe(
        'TikTok Open video, image, or album: declare that the post promotes the creator or their own business. TikTok labels it as Promotional content. Ignored for a draft and on other accounts.',
      ),
    isBrandedContent: z
      .boolean()
      .optional()
      .describe(
        "TikTok Open video, image, or album: declare that the post promotes another brand or a third party. TikTok labels it as Paid partnership. Fails with 400 when privacy is 'private'. Ignored for a draft and on other accounts.",
      ),
    firstComment: z
      .string()
      .max(10000)
      .default('')
      .describe(
        'A comment the account posts on its own post right after it is published: Facebook, Instagram, LinkedIn, YouTube, and TikTok, not on a story, a TikTok or Facebook draft, or a YouTube video made for kids. TikTok takes up to 150 characters, LinkedIn 1,250, Instagram 2,200. Empty posts no comment. The result shows on the schedule as firstCommentId or firstCommentErrorMessage.',
      ),
    isShareToFeed: z
      .boolean()
      .default(false)
      .describe(
        "Whether to share to Instagram main feed. Only applicable for Instagram scheduled posts with type 'video'.",
      ),
    privacy: z
      .enum(['public', 'unlisted', 'friends', 'followers', 'private'])
      .optional()
      .describe(
        "YouTube video, and TikTok video, image and album: who can see the post. 'unlisted' (YouTube only, public on TikTok) is watchable by link only, 'friends' (TikTok only, 400 on YouTube) by followers the account follows back, 'followers' (TikTok only, 400 on YouTube) by the followers of a private TikTok account, 'private' only by the account owner. A private YouTube video is not listed by repliz_list_content, so its automation and statistics don't run. A TikTok post that isn't public has postId PRIVATE_TIKTOK and no postUrl, and automation and firstComment don't run on it. Ignored for a TikTok draft. Public when omitted, except on a TikTok Open account, which has no default: there it has to be one of the privacies repliz_tiktok_open_creator returns, or the call fails with 400: ask the user who can see the post, don't pick it for them.",
      ),
    isMadeForKids: z
      .boolean()
      .default(false)
      .describe(
        'YouTube video only: declare the video as made for kids (COPPA). YouTube turns off its comments, so firstComment is not posted on it. false sends no audience, so the video follows the channel setting.',
      ),
    playlists: z
      .array(playlistSchema)
      .max(5)
      .optional()
      .describe(
        "YouTube video only: up to 5 playlists of the account's own channel, each once, from repliz_youtube_playlists. The video is added to them right after it is published. A playlist that can't take it leaves the schedule success with playlistErrorMessage naming the playlist and the reason. Omit or [] for none.",
      ),
    trialParams: z
      .object({
        graduationStrategy: z
          .enum(['', 'MANUAL', 'SS_PERFORMANCE'])
          .describe(
            "'MANUAL': the user shares the reel with their followers from the Instagram app. 'SS_PERFORMANCE': Instagram shares it with the followers automatically if it performs well. Empty for a regular reel.",
          ),
      })
      .default({ graduationStrategy: '' })
      .describe(
        "Instagram only, type 'video': post the reel as a trial reel, shown to non-followers first. Omit for a regular reel.",
      ),
    poll: z
      .object({
        options: z
          .array(z.string())
          .min(2)
          .max(12)
          .describe(
            'The answers people vote on, at least 2 and all different, counted after trimming (an emoji counts as one character). Threads, X (Twitter) and Instagram take up to 4 of 25 characters, LinkedIn up to 4 of 30, WhatsApp and Telegram up to 12 of 100.',
          ),
        isMultipleAnswer: z
          .boolean()
          .optional()
          .describe(
            'WhatsApp and Telegram only: true lets people pick more than one answer. Default false.',
          ),
        durationDays: z
          .union([z.literal(1), z.literal(3), z.literal(7)])
          .optional()
          .describe(
            'X (Twitter) and LinkedIn only: how many days voting stays open after the post is published. Default 3.',
          ),
        isDurationExtended: z
          .boolean()
          .optional()
          .describe(
            'Instagram only: true keeps voting open with no end date. false or omitted closes it after 3 days.',
          ),
      })
      .optional()
      .describe(
        "A poll on the post, and the description is its question, so description is required (400 without it). Type 'text' on WhatsApp, Telegram, Threads, X (Twitter) and LinkedIn; types 'image', 'video', 'reel' and 'album' on Instagram. Other types and platforms post without it. The question is at most 255 characters on WhatsApp, 300 on Telegram and 140 on LinkedIn. WhatsApp and Telegram take a poll in a channel or a group only, so `channel` is required there (400 without it). Threads takes a poll or textAttachment, not both. Instagram only takes a poll from an account with Music & Research turned on (additional.isUnified true in repliz_list_accounts); on any other Instagram account the schedule is saved but fails when it is published. An Instagram poll shows in the Instagram app only, not on instagram.com, its results are in repliz_get_content_statistic, and the schedule has pollErrorMessage if Instagram publishes the post without it. A poll cannot be changed after publishing. Omit for no poll.",
      ),
    collaborators: z.array(z.string()).default([]),
    music: musicSchema.optional(),
    products: z.array(productSchema).default([]),
    tags: z.array(z.string()).default([]),
    mentions: z.array(z.string()).default([]),
    targetCountries: z.array(z.string()).default([]),
    channel: channelSchema.optional(),
    link: z
      .string()
      .optional()
      .describe('Pinterest only: the destination URL the pin opens when tapped.'),
    textAttachment: textAttachmentSchema
      .optional()
      .describe(
        "Threads only, type 'text': a long text attached under the post that opens like an article. Each text reply can have its own in replies[].textAttachment. A post can have at most 5 links, counting the description and this link.",
      ),
    quotePost: quotePostSchema
      .optional()
      .describe(
        'Threads only, any type: quote another public Threads post, shown under this post. Only the main post of a thread quotes, not its replies. A post the account cannot read is refused with 400.',
      ),
    postType: z
      .enum(['standard', 'event', 'offer'])
      .optional()
      .describe(
        "Business Profile only: 'standard' (an update, the default, needs description), 'event' or 'offer'. An event or offer needs title as its name and event for its dates.",
      ),
    event: googleBusinessEventSchema
      .optional()
      .describe('Business Profile event or offer, required for both: when it starts and ends.'),
    offer: googleBusinessOfferSchema
      .optional()
      .describe('Business Profile offer: coupon code, redeem link and terms, all optional.'),
    button: googleBusinessButtonSchema
      .optional()
      .describe(
        'Business Profile update or event: a button under the post. An offer has no button. Omit for no button.',
      ),
  })
  .describe(
    'Optional extras: firstComment (Facebook, Instagram, LinkedIn, YouTube, TikTok), isCommentDisabled, isDuetDisabled and isStitchDisabled (TikTok), isBrandOrganic and isBrandedContent (TikTok Open), collaborators, music, tagged products, hashtags, mentions, isShareToFeed (Instagram video), privacy (YouTube and TikTok), isMadeForKids and playlists (YouTube), trialParams (Instagram video), poll (text on WhatsApp, Telegram, Threads, X and LinkedIn, or Instagram image, video, reel, album with Music & Research), target countries, channel (WhatsApp, Telegram, Pinterest board), link (Pinterest), textAttachment (Threads text), quotePost (Threads quote of a post from Threads research), postType, event, offer and button (Business Profile).',
  );

const replySchema = z.object({
  title: z.string().default(''),
  description: z.string().default(''),
  topic: z.string().default(''),
  type: z.enum(REPLY_TYPE),
  medias: z.array(mediaSchema).default([]),
  textAttachment: textAttachmentSchema
    .optional()
    .describe(
      "Threads 'text' replies only: a long text attached under the reply that opens like an article, with the same rules as additionalInfo.textAttachment.",
    ),
  delay: z
    .number()
    .int()
    .min(0)
    .max(1440)
    .optional()
    .describe(
      'Minutes to wait after the post before it (the main post for the first reply) is published. 0 or omitted posts it right away. Not less than the delay of the reply before it, and all delays together at most 1440 (24 hours).',
    ),
});

// Default values matching the API's required (but often empty) sub-objects.
const DEFAULT_META = { title: '', description: '', url: '' };
const DEFAULT_ADDITIONAL_INFO = {
  isAiGenerated: false,
  isDraft: false,
  isAutoAddMusic: false,
  isCommentDisabled: false,
  isDuetDisabled: false,
  isStitchDisabled: false,
  firstComment: '',
  isShareToFeed: false,
  isMadeForKids: false,
  trialParams: { graduationStrategy: '' },
  collaborators: [] as string[],
  music: {
    id: '',
    artist: '',
    name: '',
    thumbnail: '',
    volume: { video: 50, music: 100 },
  },
  products: [] as unknown[],
  tags: [] as string[],
  mentions: [] as string[],
  targetCountries: [] as string[],
  channel: { id: '', name: '', picture: '', type: 'channel' },
  link: '',
};

function buildSchedulePayload(args: {
  title?: string;
  description: string;
  topic?: string;
  type: (typeof POST_TYPE)[number];
  medias?: unknown[];
  meta?: Record<string, unknown>;
  additionalInfo?: Record<string, unknown>;
  replies?: unknown[];
  scheduleAt: string;
  templateId?: string;
  automation?: Record<string, unknown> | null; // null removes it on update
  accountId?: string; // required for create, not used for update
}) {
  const mergedAdditionalInfo = {
    ...DEFAULT_ADDITIONAL_INFO,
    ...(args.additionalInfo ?? {}),
  };
  if (args.additionalInfo?.music) {
    mergedAdditionalInfo.music = {
      ...DEFAULT_ADDITIONAL_INFO.music,
      ...(args.additionalInfo.music as Record<string, unknown>),
      volume: {
        ...DEFAULT_ADDITIONAL_INFO.music.volume,
        ...(((args.additionalInfo.music as Record<string, unknown>)
          .volume as Record<string, unknown>) ?? {}),
      },
    };
  }

  return {
    title: args.title ?? '',
    description: args.description,
    topic: args.topic ?? '',
    type: args.type,
    medias: args.medias ?? [],
    meta: { ...DEFAULT_META, ...(args.meta ?? {}) },
    additionalInfo: mergedAdditionalInfo,
    replies: args.replies ?? [],
    scheduleAt: args.scheduleAt,
    ...(args.accountId ? { accountId: args.accountId } : {}),
    ...(args.templateId ? { templateId: args.templateId } : {}),
    ...(args.automation !== undefined ? { automation: args.automation } : {}),
  };
}

export function registerScheduleTools(ctx: ToolContext): void {
  registerTool(
    ctx,
    'repliz_list_schedules',
    {
      title: 'List Scheduled Posts',
      effect: 'read',
      description:
        'List scheduled and published posts. Supports pagination and filtering by account(s), status, and date range. A published post has postUrl, the link to it on the platform (none for a story, a draft, WhatsApp and Telegram; on Instagram and Threads it is set a moment after publishing).',
      inputSchema: {
        page: z
          .number()
          .int()
          .min(1)
          .default(1)
          .describe('Page number (1-based).'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .default(20)
          .describe('Items per page.'),
        accountIds: z
          .array(z.string())
          .optional()
          .describe('Filter by account id(s).'),
        status: z
          .enum(SCHEDULE_STATUS)
          .optional()
          .describe('Filter by post status.'),
        fromDate: z
          .string()
          .optional()
          .describe('ISO 8601 start of date range filter.'),
        toDate: z
          .string()
          .optional()
          .describe('ISO 8601 end of date range filter.'),
      },
    },
    async (args) =>
      ctx.client.get('/public/schedule', {
        page: args.page,
        limit: args.limit,
        accountIds: args.accountIds,
        status: args.status,
        fromDate: args.fromDate,
        toDate: args.toDate,
      }),
  );

  registerTool(
    ctx,
    'repliz_get_schedule',
    {
      title: 'Get Scheduled Post',
      effect: 'read',
      description:
        'Get the full details of a single scheduled post by its id. A published post has postUrl, the link to it on the platform (none for a story, a draft, WhatsApp and Telegram; on Instagram and Threads it is set a moment after publishing), and pollErrorMessage when Instagram published it without its poll.',
      inputSchema: { scheduleId: z.string().describe('The schedule id.') },
    },
    async (args) =>
      ctx.client.get(`/public/schedule/${encodeURIComponent(args.scheduleId)}`),
  );

  registerTool(
    ctx,
    'repliz_create_schedule',
    {
      title: 'Create Scheduled Post',
      effect: 'additive',
      description:
        'Schedule a post to be published to a connected account at a specific time.\n\n' +
        'Post type support by platform:\n' +
        '- text: Facebook, Threads, LinkedIn, X (Twitter), WhatsApp, Telegram, Business Profile\n' +
        '- image: Facebook, Instagram, Threads, TikTok, LinkedIn, X (Twitter), WhatsApp, Telegram, Pinterest, Business Profile (one photo)\n' +
        '- video: Facebook, Instagram, Threads, TikTok, YouTube, LinkedIn, X (Twitter), WhatsApp, Telegram, Pinterest\n' +
        '- reel: Facebook\n' +
        '- album: Facebook, Instagram, Threads, TikTok, LinkedIn, X (Twitter), Pinterest (carousel of 2-5 images)\n' +
        '- link: Facebook (provide `meta` for the link preview)\n' +
        '- story: Facebook, Instagram\n' +
        '- document: LinkedIn (one PDF in `medias` with type document, up to 100 MB and 300 pages; `title` is required and shown on the document)\n\n' +
        'For media posts, attach `medias`. For threaded/multi-part posts, attach `replies`. ' +
        "A WhatsApp post goes to the account's Status, and a Telegram post to its story, unless `additionalInfo.channel` names a channel or group from repliz_whatsapp_channels or repliz_telegram_channels; create one schedule per target. A channel or group gets a normal post or chat message, or its own Status (WhatsApp) or Story (Telegram) with `additionalInfo.channel.isStatus` true, which needs `isStatusSupported` true in the list. " +
        'A Pinterest pin must name a board from repliz_pinterest_boards in `additionalInfo.channel` (one schedule per board); `title` (max 100) is the pin title, `description` max 800, `additionalInfo.link` the destination URL and medias[0].alt the alt text. ' +
        'A TikTok Open account (tiktok with additional.isOpenAccount true) takes the same image, video and album posts as TikTok. Unless `additionalInfo.isDraft` is true it needs `additionalInfo.privacy`, one of the privacies from repliz_tiktok_open_creator; isBrandOrganic or isBrandedContent declare a promotion, and customThumbnail, firstComment and automation are ignored. ' +
        'A Threads text post can carry a long article-like text (up to 10,000 characters) in `additionalInfo.textAttachment`, beyond the 500-character `description`, and each text reply in `replies[].textAttachment`. ' +
        'A Business Profile post (one location) is text, or image with exactly one photo, and `description` is at most 1,500 characters. `additionalInfo.postType` standard (an update, the default) needs `description`; event and offer need `title` as their name and `additionalInfo.event` { startAt, endAt } as local YYYY-MM-DDTHH:mm. An offer can add `additionalInfo.offer` { couponCode, redeemUrl, terms }; an update or event can add `additionalInfo.button` { type, url }. Automation templates and firstComment are not used there. ' +
        '`scheduleAt` must be a future ISO 8601 timestamp (UTC).',
      inputSchema: {
        accountId: z.string().describe('The target account id to publish to.'),
        type: z.enum(POST_TYPE).describe('The kind of post to create.'),
        description: z
          .string()
          .describe("The post caption/body text. Use '' if not needed."),
        scheduleAt: z
          .string()
          .describe(
            'When to publish, as an ISO 8601 UTC timestamp, e.g. 2026-06-20T09:00:00.000Z.',
          ),
        title: z
          .string()
          .optional()
          .describe(
            'Post title (used by some platforms, e.g. YouTube, Pinterest, a LinkedIn document and a Business Profile event or offer, where it is required as their name).',
          ),
        topic: z.string().optional().describe('Optional internal topic/label.'),
        medias: z
          .array(mediaSchema)
          .optional()
          .describe('Media items for image/video/reel/album/story/link/document posts.'),
        meta: metaSchema
          .optional()
          .describe("Link preview metadata (for 'link' posts)."),
        additionalInfo: additionalInfoSchema
          .optional()
          .describe(
            'Optional extras: firstComment (a comment posted on the post right after it goes out: Facebook, Instagram, LinkedIn, YouTube, TikTok), isCommentDisabled, isDuetDisabled and isStitchDisabled (TikTok), isBrandOrganic and isBrandedContent (TikTok Open: the post promotes your own business or another brand), collaborators, music, products, tags, mentions, isShareToFeed (Instagram video), privacy (YouTube: public, unlisted or private; TikTok: public, friends, followers or private), isMadeForKids (YouTube: made for kids, no comments), playlists (YouTube video: up to 5 { id, name } from repliz_youtube_playlists of the same channel, added right after it is published), trialParams (Instagram video: trial reel with graduationStrategy MANUAL or SS_PERFORMANCE), poll (text on WhatsApp and Telegram in a channel or group, Threads, X and LinkedIn: { options, isMultipleAnswer for WhatsApp and Telegram, durationDays for X and LinkedIn }, or Instagram image, video, reel or album of an account with Music & Research: { options, isDurationExtended }, the description is the question), targetCountries, channel (WhatsApp, Telegram, Pinterest board), link (Pinterest), textAttachment (Threads text: a long text up to 10,000 characters, like an article, with an optional link), quotePost (Threads: { id } of a post from repliz_search_threads_content, repliz_search_threads_user_content or repliz_get_threads_content_by_url to quote), postType (Business Profile: standard, event or offer), event (Business Profile event or offer: { startAt, endAt } as local YYYY-MM-DDTHH:mm), offer (Business Profile offer: { couponCode, redeemUrl, terms }), button (Business Profile update or event: { type book, order, shop, learn_more, sign_up or call, url } with no url for call).',
          ),
        replies: z
          .array(replySchema)
          .optional()
          .describe(
            'Follow-up posts in a thread/chain (Threads or X only), in order. Each can wait its own delay in minutes after the post before it.',
          ),
        templateId: z
          .string()
          .optional()
          .describe(
            'Optional automation template id to apply to this post. The schedule gets a copy of the template and follows it: repliz_update_template with isSyncSchedule true changes it too while it is not published. Used instead of `automation` when both are sent.',
          ),
        automation: z
          .record(z.unknown())
          .optional()
          .describe(
            'Optional automation for this post only, without a template, e.g. a DM with the link of this post. Same object as `config` of repliz_create_automation: delete, reply, like, message and story, each one sent, with isActive false for the ones not used. Runs on the platforms where templateId does.',
          ),
      },
    },
    async (args) =>
      ctx.client.post('/public/schedule', buildSchedulePayload(args)),
    // note: accountId is picked up by buildSchedulePayload from args and sent in the request body.
  );

  registerTool(
    ctx,
    'repliz_update_schedule',
    {
      title: 'Update Scheduled Post',
      effect: 'destructive',
      description:
        'Update an existing scheduled post. The account cannot be changed; provide the new content fields. `scheduleAt` must be a future ISO 8601 timestamp. ' +
        '`additionalInfo` is replaced as a whole, so repeat `additionalInfo.channel` (with its `isStatus`) when updating a WhatsApp or Telegram channel or group post, or it moves to Status or story, and always for a Pinterest pin (its board) together with `additionalInfo.link`. A YouTube video or TikTok post without `additionalInfo.privacy` goes back to public (on a TikTok Open account it fails with 400), a YouTube video without `additionalInfo.playlists` is added to no playlist, an Instagram trial reel without `additionalInfo.trialParams` becomes a regular reel, a post without `additionalInfo.poll` loses its poll, a Threads post without `additionalInfo.textAttachment` loses its text attachment, and one without `additionalInfo.quotePost` stops quoting. A Business Profile post without `additionalInfo.postType` becomes an update, which needs `description`. The automation is the exception: it stays when both `templateId` and `automation` are left out.',
      inputSchema: {
        scheduleId: z.string().describe('The schedule id to update.'),
        type: z.enum(POST_TYPE).describe('The kind of post.'),
        description: z.string().describe('The post caption/body text.'),
        scheduleAt: z
          .string()
          .describe('New publish time as ISO 8601 UTC timestamp.'),
        title: z.string().optional(),
        topic: z.string().optional(),
        medias: z.array(mediaSchema).optional(),
        meta: metaSchema.optional(),
        additionalInfo: additionalInfoSchema.optional(),
        replies: z.array(replySchema).optional(),
        templateId: z
          .string()
          .optional()
          .describe(
            'Automation template id to apply. The current configuration of the template is copied again. Used instead of `automation` when both are sent.',
          ),
        automation: z
          .record(z.unknown())
          .nullable()
          .optional()
          .describe(
            'Automation for this post only, the same object as in repliz_create_schedule. The schedule stops following its template. null removes the automation.',
          ),
      },
    },
    async (args) => {
      const { scheduleId, ...rest } = args;
      return ctx.client.put(
        `/public/schedule/${encodeURIComponent(scheduleId)}`,
        buildSchedulePayload(rest),
      );
    },
  );

  registerTool(
    ctx,
    'repliz_retry_schedule',
    {
      title: 'Retry Scheduled Post',
      effect: 'additive',
      description:
        "Retry publishing a scheduled post that previously failed (status 'error'). For a thread whose main post is published but a reply failed, only that reply and the ones after it are posted again. Fails while a reply is still waiting for its delay.",
      inputSchema: {
        scheduleId: z.string().describe('The schedule id to retry.'),
      },
    },
    async (args) =>
      ctx.client.put(
        `/public/schedule/${encodeURIComponent(args.scheduleId)}/retry`,
      ),
  );

  registerTool(
    ctx,
    'repliz_delete_schedule',
    {
      title: 'Delete Scheduled Post',
      effect: 'destructive',
      description:
        'Delete a single scheduled post by id. Irreversible — confirm before calling.',
      inputSchema: {
        scheduleId: z.string().describe('The schedule id to delete.'),
      },
    },
    async (args) =>
      ctx.client.delete(
        `/public/schedule/${encodeURIComponent(args.scheduleId)}`,
      ),
  );

  registerTool(
    ctx,
    'repliz_delete_schedules',
    {
      title: 'Delete Multiple Scheduled Posts',
      effect: 'destructive',
      description:
        'Delete several scheduled posts at once by their ids. Irreversible — confirm before calling.',
      inputSchema: {
        scheduleIds: z
          .array(z.string())
          .min(1)
          .describe('The schedule ids to delete.'),
      },
    },
    // scheduleIds is a query parameter (not body) per the API spec
    async (args) =>
      ctx.client.delete('/public/schedule/mass', {
        scheduleIds: args.scheduleIds,
      }),
  );
}
