/** Research tools: search Threads, Instagram and TikTok content and users. */

import { z } from 'zod';
import { registerTool, type ToolContext } from './helpers.js';

export function registerResearchTools(ctx: ToolContext): void {
  registerTool(
    ctx,
    'repliz_search_threads_content',
    {
      title: 'Search Threads Content',
      effect: 'read',
      description:
        'Search public Threads posts by keyword. Requires a connected Threads account id (used to authorize the search). Supports filtering by sort, search mode, media type, date range (since/until timestamps in seconds), and author username. Each post has `additionalInfo`: `isReply`, `parentId` (the post it answers) and `rootId` (the first post of the thread); read those posts with repliz_get_threads_content_by_id. Uses cursor pagination via `nextToken`.',
      inputSchema: {
        accountId: z
          .string()
          .describe('A connected Threads account id to search with.'),
        search: z.string().describe('The keyword or phrase to search for.'),
        sort: z
          .enum(['TOP', 'RECENT'])
          .optional()
          .describe("Sort order for search results ('TOP' or 'RECENT')."),
        mode: z
          .enum(['KEYWORD', 'TAG'])
          .optional()
          .describe(
            "Search mode ('KEYWORD' for keyword search, 'TAG' for hashtag search).",
          ),
        type: z
          .enum(['TEXT', 'IMAGE', 'VIDEO'])
          .optional()
          .describe(
            "Filter results by post media type ('TEXT', 'IMAGE', or 'VIDEO').",
          ),
        since: z
          .number()
          .int()
          .optional()
          .describe('Start timestamp filter as Unix epoch in seconds.'),
        until: z
          .number()
          .int()
          .optional()
          .describe('End timestamp filter as Unix epoch in seconds.'),
        username: z
          .string()
          .optional()
          .describe('Filter posts authored by a specific Threads username.'),
        nextToken: z
          .string()
          .optional()
          .describe('Pagination cursor from a previous response.'),
      },
    },
    async (args) =>
      ctx.client.get('/public/research/threads/content/search', {
        accountId: args.accountId,
        search: args.search,
        sort: args.sort,
        mode: args.mode,
        type: args.type,
        since: args.since,
        until: args.until,
        username: args.username,
        nextToken: args.nextToken,
      }),
  );

  registerTool(
    ctx,
    'repliz_search_threads_user_content',
    {
      title: 'Get Threads User Content',
      effect: 'read',
      description:
        'Fetch public Threads posts authored by a specific username. Requires a connected Threads account id. Uses cursor pagination via `nextToken`.',
      inputSchema: {
        accountId: z
          .string()
          .describe('A connected Threads account id to search with.'),
        username: z
          .string()
          .describe('The Threads username whose posts to fetch.'),
        nextToken: z
          .string()
          .optional()
          .describe('Pagination cursor from a previous response.'),
      },
    },
    async (args) =>
      ctx.client.get('/public/research/threads/content/user', {
        accountId: args.accountId,
        username: args.username,
        nextToken: args.nextToken,
      }),
  );

  registerTool(
    ctx,
    'repliz_search_threads_mention_content',
    {
      title: 'Get Threads Mention Content',
      effect: 'read',
      description:
        "List the public Threads posts and replies where other people mention a connected Threads account, newest first, read from Threads at the time of the call. Supports a date range (since/until timestamps in seconds, used together). Each post has `additionalInfo`: `isReply`, `parentId` (the post it answers) and `rootId` (the first post of the thread). Posts from private profiles are not included. An account connected before 2026-11-11 must be reconnected once; until then this returns Threads' own error. For the mentions in the Repliz inbox, with their status, use repliz_list_comments with type 'mention'. Uses cursor pagination via `nextToken`.",
      inputSchema: {
        accountId: z
          .string()
          .describe('The connected Threads account id whose mentions to list.'),
        since: z
          .number()
          .int()
          .min(1688540400)
          .optional()
          .describe(
            'Start timestamp filter as Unix epoch in seconds, 1688540400 or later. Use it together with until.',
          ),
        until: z
          .number()
          .int()
          .min(1688540400)
          .optional()
          .describe(
            'End timestamp filter as Unix epoch in seconds, 1688540400 or later. Use it together with since.',
          ),
        nextToken: z
          .string()
          .optional()
          .describe(
            'Pagination cursor from a previous response. Keep the same since and until.',
          ),
      },
    },
    async (args) =>
      ctx.client.get('/public/research/threads/content/mention', {
        accountId: args.accountId,
        since: args.since,
        until: args.until,
        nextToken: args.nextToken,
      }),
  );

  registerTool(
    ctx,
    'repliz_get_threads_content_by_url',
    {
      title: 'Get Threads Content by URL',
      effect: 'read',
      description:
        "Find a public Threads post from its link (https://www.threads.com/@username/post/{shortcode}) and return it, with the `id` to use as `contentId`, for example to reply with repliz_create_content_comment. Repliz looks through the recent posts of the username in the link, so it works for main posts of public profiles with at least 100 followers. Replies, posts of private or smaller profiles and posts older than the latest 1,000 return 404: use repliz_search_threads_content with `username` for those. A short /t/{shortcode} link has no username and is not accepted. Requires a connected Threads account id.",
      inputSchema: {
        accountId: z
          .string()
          .describe('A connected Threads account id to look up with.'),
        url: z
          .string()
          .describe(
            'The Threads post link, for example https://www.threads.com/@meta/post/DYZ80_hDVCA. threads.net links and links with a query string work too.',
          ),
      },
    },
    async (args) =>
      ctx.client.get('/public/research/threads/content', {
        accountId: args.accountId,
        url: args.url,
      }),
  );

  registerTool(
    ctx,
    'repliz_get_threads_content_by_id',
    {
      title: 'Get Threads Content by ID',
      effect: 'read',
      description:
        "Get one Threads post from its id, for example the post a reply answers: when a post from the Threads research tools has `additionalInfo.isReply` true, pass its `additionalInfo.parentId` or `additionalInfo.rootId` as `contentId`. The result has `additionalInfo` too, so a thread can be followed up to its first post. A post Threads doesn't let the account read, such as a deleted one, returns Threads' own error. For a post link, use repliz_get_threads_content_by_url. Requires a connected Threads account id.",
      inputSchema: {
        contentId: z
          .string()
          .describe(
            'The Threads post id, numbers only, for example 18439214386190993. The code in a post link is not its id.',
          ),
        accountId: z
          .string()
          .describe('A connected Threads account id to look up with.'),
      },
    },
    async (args) =>
      ctx.client.get(
        `/public/research/threads/content/${encodeURIComponent(args.contentId)}`,
        { accountId: args.accountId },
      ),
  );

  registerTool(
    ctx,
    'repliz_search_threads_user',
    {
      title: 'Get Threads User Profile',
      effect: 'read',
      description:
        'Look up the public profile of a Threads user by username. Requires a connected Threads account id.',
      inputSchema: {
        accountId: z
          .string()
          .describe('A connected Threads account id to search with.'),
        username: z.string().describe('The Threads username to look up.'),
      },
    },
    async (args) =>
      ctx.client.get('/public/research/threads/user', {
        accountId: args.accountId,
        username: args.username,
      }),
  );

  const instagramAccess =
    'Requires a connected Instagram account id with Music & Research turned on (repliz_authorize_instagram_music, then repliz_connect_instagram_music, or Turn On on the account card in Repliz); otherwise it fails with 400.';
  const instagram = `${instagramAccess} Only Business and Creator accounts can be looked up: personal and private ones return Instagram's own error.`;

  registerTool(
    ctx,
    'repliz_search_instagram_hashtag_content',
    {
      title: 'Get Instagram Hashtag Content',
      effect: 'read',
      description: `List the public posts of an Instagram hashtag: the most popular ones, or the ones of the last 24 hours with sort 'recent'. Returns up to 30 per page with caption, type, media, url, like and comment counts, and publish time. Instagram does not say who posted them, so \`owner\` is empty. Each account can search 30 different hashtags in a rolling 7 days; searching the same one again does not use another. Check what is left with repliz_get_instagram_hashtags before trying several hashtags. Uses cursor pagination via \`nextToken\`. ${instagramAccess}`,
      inputSchema: {
        accountId: z
          .string()
          .describe(
            'A connected Instagram account id with Music & Research turned on to search with.',
          ),
        hashtag: z
          .string()
          .describe(
            'One hashtag, with or without #. Letters, numbers and underscores only, no spaces.',
          ),
        sort: z
          .enum(['top', 'recent'])
          .optional()
          .describe(
            "'top' for the most popular posts (default), or 'recent' for posts of the last 24 hours.",
          ),
        nextToken: z
          .string()
          .optional()
          .describe(
            'Pagination cursor from a previous response. Keep the same hashtag and sort.',
          ),
      },
    },
    async (args) =>
      ctx.client.get('/public/research/instagram/content/hashtag', {
        accountId: args.accountId,
        hashtag: args.hashtag,
        sort: args.sort,
        nextToken: args.nextToken,
      }),
  );

  registerTool(
    ctx,
    'repliz_get_instagram_hashtags',
    {
      title: 'Get Searched Instagram Hashtags',
      effect: 'read',
      description: `List the hashtags a connected Instagram account searched in the last 7 days, with \`used\` and \`limit\` (30, set by Instagram). Searching one of them again with repliz_search_instagram_hashtag_content does not use another. ${instagramAccess}`,
      inputSchema: {
        accountId: z
          .string()
          .describe(
            'The connected Instagram account id, with Music & Research turned on, whose searched hashtags to list.',
          ),
      },
    },
    async (args) =>
      ctx.client.get('/public/research/instagram/hashtag', {
        accountId: args.accountId,
      }),
  );

  registerTool(
    ctx,
    'repliz_search_instagram_user_content',
    {
      title: 'Get Instagram User Content',
      effect: 'read',
      description: `List the posts of an Instagram account by username, newest first. Returns up to 30 per page with caption, type, media, owner, url, like and comment counts, and publish time. Uses cursor pagination via \`nextToken\`. ${instagram}`,
      inputSchema: {
        accountId: z
          .string()
          .describe(
            'A connected Instagram account id with Music & Research turned on to search with.',
          ),
        username: z
          .string()
          .describe(
            'The Instagram username whose posts to fetch, with or without @.',
          ),
        nextToken: z
          .string()
          .optional()
          .describe('Pagination cursor from a previous response.'),
      },
    },
    async (args) =>
      ctx.client.get('/public/research/instagram/content/user', {
        accountId: args.accountId,
        username: args.username,
        nextToken: args.nextToken,
      }),
  );

  registerTool(
    ctx,
    'repliz_search_instagram_user',
    {
      title: 'Get Instagram User Profile',
      effect: 'read',
      description: `Look up the profile of an Instagram account by username: name, username, picture, biography, website, and follower, following and post counts. ${instagram}`,
      inputSchema: {
        accountId: z
          .string()
          .describe(
            'A connected Instagram account id with Music & Research turned on to search with.',
          ),
        username: z
          .string()
          .describe('The Instagram username to look up, with or without @.'),
      },
    },
    async (args) =>
      ctx.client.get('/public/research/instagram/user', {
        accountId: args.accountId,
        username: args.username,
      }),
  );

  const tikwm =
    'Runs through TikWM with the TikWM API key saved in Repliz (Setting → TikWM key); without one it fails with 400 `invalid tikwm key`, and a 403 carries TikWM\'s own error, for example when the key is out of quota.';

  registerTool(
    ctx,
    'repliz_search_tiktok_hashtag',
    {
      title: 'Search TikTok Hashtags',
      effect: 'read',
      description: `Search TikTok hashtags by keyword. Returns up to 30 per page with id, name, users, and views. Uses cursor pagination via \`nextToken\`. ${tikwm}`,
      inputSchema: {
        keywords: z.string().describe('Hashtag keyword to search for.'),
        nextToken: z
          .string()
          .optional()
          .describe('Pagination cursor from a previous response.'),
      },
    },
    async (args) =>
      ctx.client.get('/public/research/tiktok/hashtag/search', {
        keywords: args.keywords,
        nextToken: args.nextToken,
      }),
  );

  registerTool(
    ctx,
    'repliz_search_tiktok_video',
    {
      title: 'Search TikTok Videos',
      effect: 'read',
      description: `Search public TikTok videos by keyword, optionally only recent ones and sorted. Returns up to 30 per page with description, owner, media, url, publish time, and play/like/comment/share/download counts. Uses cursor pagination via \`nextToken\`. ${tikwm}`,
      inputSchema: {
        keywords: z.string().describe('Keyword to search videos for.'),
        publishTime: z
          .union([
            z.literal(0),
            z.literal(1),
            z.literal(7),
            z.literal(30),
            z.literal(90),
            z.literal(180),
          ])
          .optional()
          .describe(
            'Only videos published within this many days: 0 (any time), 1, 7, 30, 90, or 180.',
          ),
        sortType: z
          .union([z.literal(0), z.literal(1), z.literal(3)])
          .optional()
          .describe('0 relevance, 1 most liked, or 3 newest.'),
        nextToken: z
          .string()
          .optional()
          .describe('Pagination cursor from a previous response.'),
      },
    },
    async (args) =>
      ctx.client.get('/public/research/tiktok/content/video', {
        keywords: args.keywords,
        publishTime: args.publishTime,
        sortType: args.sortType,
        nextToken: args.nextToken,
      }),
  );

  registerTool(
    ctx,
    'repliz_search_tiktok_photo',
    {
      title: 'Search TikTok Photo Posts',
      effect: 'read',
      description: `Search public TikTok photo posts by keyword. Returns up to 30 per page with description, owner, images, url, publish time, and counts. Uses cursor pagination via \`nextToken\`. ${tikwm}`,
      inputSchema: {
        keywords: z.string().describe('Keyword to search photo posts for.'),
        nextToken: z
          .string()
          .optional()
          .describe('Pagination cursor from a previous response.'),
      },
    },
    async (args) =>
      ctx.client.get('/public/research/tiktok/content/photo', {
        keywords: args.keywords,
        nextToken: args.nextToken,
      }),
  );

  registerTool(
    ctx,
    'repliz_search_tiktok_user_content',
    {
      title: 'Get TikTok User Content',
      effect: 'read',
      description: `List the public posts (videos and photo posts) of a TikTok user by username. Returns up to 30 per page with description, media, url, publish time, and counts. Uses cursor pagination via \`nextToken\`. ${tikwm}`,
      inputSchema: {
        uniqueId: z
          .string()
          .describe('The TikTok username whose posts to list, without @.'),
        nextToken: z
          .string()
          .optional()
          .describe('Pagination cursor from a previous response.'),
      },
    },
    async (args) =>
      ctx.client.get('/public/research/tiktok/content/user', {
        uniqueId: args.uniqueId,
        nextToken: args.nextToken,
      }),
  );

  registerTool(
    ctx,
    'repliz_list_tiktok_comments',
    {
      title: 'List TikTok Post Comments',
      effect: 'read',
      description: `List the comments of any public TikTok post by its id (the \`id\` from the TikTok search tools). Returns up to 50 per page with text, images, owner, publish time, like and reply counts, \`hasReplies\`, and \`total\`. Uses cursor pagination via \`nextToken\`. ${tikwm}`,
      inputSchema: {
        videoId: z.string().describe('ID of the TikTok post.'),
        nextToken: z
          .string()
          .optional()
          .describe('Pagination cursor from a previous response.'),
      },
    },
    async (args) =>
      ctx.client.get('/public/research/tiktok/comment', {
        videoId: args.videoId,
        nextToken: args.nextToken,
      }),
  );

  registerTool(
    ctx,
    'repliz_list_tiktok_comment_replies',
    {
      title: 'List TikTok Comment Replies',
      effect: 'read',
      description: `List the replies to a comment on a public TikTok post. Returns up to 50 per page with text, images, owner, publish time, and like count. Uses cursor pagination via \`nextToken\`. ${tikwm}`,
      inputSchema: {
        videoId: z.string().describe('ID of the TikTok post.'),
        commentId: z
          .string()
          .describe('ID of the comment whose replies to list.'),
        nextToken: z
          .string()
          .optional()
          .describe('Pagination cursor from a previous response.'),
      },
    },
    async (args) =>
      ctx.client.get('/public/research/tiktok/comment/reply', {
        videoId: args.videoId,
        commentId: args.commentId,
        nextToken: args.nextToken,
      }),
  );
}
