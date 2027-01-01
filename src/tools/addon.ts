/** Add-on tools: TikTok trending music, TikTok Open music and creator, Instagram audio, Shopee products, WhatsApp and Telegram channels, Pinterest boards and YouTube playlists (list, create, update, delete), Instagram profile, and link metadata. */

import { z } from "zod";
import { registerTool, withoutInlinePicture, type ToolContext } from "./helpers.js";

const DATE_RANGE = ["1DAY", "7DAY", "30DAY", "90DAY"] as const;

type ChannelList = { docs?: { picture?: string }[] } & Record<string, unknown>;
type BoardList = { docs?: { id: string; name: string; description?: string }[] };
type PlaylistList = { docs?: { id: string; name: string; description?: string }[] };

export function registerAddonTools(ctx: ToolContext): void {
  registerTool(
    ctx,
    "repliz_tiktok_trending_music",
    {
      title: "TikTok Trending Music",
      effect: "read",
      description:
        "Get trending TikTok music for a given genre, country, and time window. Useful for picking a `music` track when scheduling a TikTok post. For a TikTok Open account (additional.isOpenAccount true) use repliz_tiktok_open_music.",
      inputSchema: {
        genre: z
          .string()
          .default("ALL")
          .describe(
            "Music genre. Use 'ALL' for everything, or a specific genre such as POP, ROCK, EDM, HIP_HOP/RAP, K-POP, LO-FI, etc."
          ),
        countryCode: z
          .string()
          .length(2)
          .describe("ISO 3166-1 alpha-2 country code, e.g. 'ID', 'US', 'GB'."),
        dateRange: z.enum(DATE_RANGE).default("7DAY").describe("Trending window."),
      },
    },
    async (args) =>
      ctx.client.get("/public/addon/tiktok/music", {
        genre: args.genre,
        countryCode: args.countryCode,
        dateRange: args.dateRange,
      })
  );

  registerTool(
    ctx,
    "repliz_tiktok_open_music",
    {
      title: "TikTok Open Music",
      effect: "read",
      description:
        "Get the trending tracks of TikTok's Commercial Music Library for a TikTok Open account (additional.isOpenAccount true). Put the `id` in `additionalInfo.music` when scheduling a video on it. Photo posts of these accounts can't take a chosen track: use `additionalInfo.isAutoAddMusic` there.",
      inputSchema: {
        genre: z
          .string()
          .default("ALL")
          .describe(
            "Music genre. Use 'ALL' for everything, or a specific genre such as POP, ROCK, EDM, HIP_HOP/RAP, K-POP, LO-FI, etc."
          ),
        countryCode: z
          .string()
          .length(2)
          .describe("ISO 3166-1 alpha-2 country code, e.g. 'ID', 'US', 'GB'."),
        dateRange: z.enum(DATE_RANGE).default("7DAY").describe("Trending window."),
      },
    },
    async (args) =>
      ctx.client.get("/public/addon/tiktok-open/music", {
        genre: args.genre,
        countryCode: args.countryCode,
        dateRange: args.dateRange,
      })
  );

  registerTool(
    ctx,
    "repliz_tiktok_open_creator",
    {
      title: "TikTok Open Creator",
      effect: "read",
      description:
        "Get what TikTok allows right now for a post to a TikTok Open account (additional.isOpenAccount true). Call it before scheduling a post to the account, unless the post is a draft: `additionalInfo.privacy` has to be one of the returned `privacies` (public, friends and private for a public TikTok account; friends, followers and private for a private one). isCommentDisabled, isDuetDisabled and isStitchDisabled are true when the account has turned them off in TikTok, and maxVideoDuration is the longest video it can post, in seconds. Fails with 403 and TikTok's reason when the account can't post right now.",
      inputSchema: {
        accountId: z.string().describe("The connected TikTok Open account id."),
      },
    },
    async (args) =>
      ctx.client.get("/public/addon/tiktok-open/creator", { accountId: args.accountId })
  );

  registerTool(
    ctx,
    "repliz_instagram_audio",
    {
      title: "Instagram Audio",
      effect: "read",
      description:
        "Search Instagram music or original sounds for a scheduled Instagram Reel. The account needs Music & Research turned on (repliz_authorize_instagram_music, then repliz_connect_instagram_music, or Turn On on the account card in Repliz); otherwise it fails with 400. Leave `search` out for trending audio, the only list with more pages. Put the `id` in `additionalInfo.music` when scheduling the Reel.",
      inputSchema: {
        accountId: z.string().describe("The connected Instagram account id."),
        type: z
          .enum(["music", "original_sound"])
          .default("music")
          .describe("'music' for licensed tracks, 'original_sound' for sounds made by Instagram accounts."),
        search: z.string().max(100).optional().describe("Title or artist. Leave out for trending audio."),
        nextToken: z.string().optional().describe("Pagination cursor from a previous response (trending only)."),
      },
    },
    async (args) =>
      ctx.client.get("/public/addon/instagram/audio", {
        accountId: args.accountId,
        type: args.type,
        search: args.search,
        nextToken: args.nextToken,
      })
  );

  registerTool(
    ctx,
    "repliz_shopee_products",
    {
      title: "List Shopee Products",
      effect: "read",
      description:
        "List Shopee products for a connected Shopee account. Useful for tagging products on posts. Uses cursor pagination via `nextToken`.",
      inputSchema: {
        accountId: z.string().describe("The connected Shopee account id."),
        nextToken: z.string().optional().describe("Pagination cursor from a previous response."),
      },
    },
    async (args) =>
      ctx.client.get("/public/addon/shopee/product", {
        accountId: args.accountId,
        nextToken: args.nextToken,
      })
  );

  registerTool(
    ctx,
    "repliz_whatsapp_channels",
    {
      title: "List WhatsApp Channels",
      effect: "read",
      description:
        "List the WhatsApp channels a connected WhatsApp account owns and the groups it belongs to. Pass the chosen item as `additionalInfo.channel` when scheduling a WhatsApp post to it. `isStatusSupported` true means it can also take the post as its Status, with `isStatus` true.",
      inputSchema: {
        accountId: z.string().describe("The connected WhatsApp account id."),
      },
    },
    async (args) => ctx.client.get("/public/addon/whatsapp/channel", { accountId: args.accountId })
  );

  registerTool(
    ctx,
    "repliz_telegram_channels",
    {
      title: "List Telegram Channels",
      effect: "read",
      description:
        "List the Telegram channels a connected Telegram account owns and the groups it belongs to. Pass the chosen item as `additionalInfo.channel` when scheduling a Telegram post to it. `isStatusSupported` true means it can also take the post as its Story, with `isStatus` true. Pictures come inline as base64, so they are left empty here.",
      inputSchema: {
        accountId: z.string().describe("The connected Telegram account id."),
      },
    },
    async (args) => {
      const list = await ctx.client.get<ChannelList>("/public/addon/telegram/channel", {
        accountId: args.accountId,
      });
      if (!Array.isArray(list?.docs)) return list;
      return { ...list, docs: list.docs.map(withoutInlinePicture) };
    }
  );

  registerTool(
    ctx,
    "repliz_pinterest_boards",
    {
      title: "List Pinterest Boards",
      effect: "read",
      description:
        "List the boards of a connected Pinterest account. A Pinterest post always goes to a board: pass the chosen item as `additionalInfo.channel` when scheduling (one schedule per board), or its id as `channelId` in repliz_list_content.",
      inputSchema: {
        accountId: z.string().describe("The connected Pinterest account id."),
      },
    },
    async (args) => ctx.client.get("/public/addon/pinterest/board", { accountId: args.accountId })
  );

  registerTool(
    ctx,
    "repliz_create_pinterest_board",
    {
      title: "Create Pinterest Board",
      effect: "additive",
      description:
        "Create a public board on a connected Pinterest account. The returned item can be passed right away as `additionalInfo.channel` when scheduling a Pinterest post.",
      inputSchema: {
        accountId: z.string().describe("The connected Pinterest account id."),
        name: z
          .string()
          .min(1)
          .max(100)
          .describe("Board name, up to 100 characters, not used by another board of the account."),
        description: z.string().max(800).optional().describe("Board description, up to 800 characters."),
      },
    },
    async (args) =>
      ctx.client.post("/public/addon/pinterest/board", {
        accountId: args.accountId,
        name: args.name,
        description: args.description,
      })
  );

  registerTool(
    ctx,
    "repliz_update_pinterest_board",
    {
      title: "Update Pinterest Board",
      effect: "destructive",
      description:
        "Rename a Pinterest board or change its description. Fields you leave out keep their current value; an empty `description` clears it. Its pins and schedules stay as they are.",
      inputSchema: {
        accountId: z.string().describe("The connected Pinterest account id."),
        boardId: z.string().describe("The board id from repliz_pinterest_boards."),
        name: z.string().min(1).max(100).optional().describe("New board name, up to 100 characters."),
        description: z.string().max(800).optional().describe("New description, up to 800 characters."),
      },
    },
    async (args) => {
      const isPartial = args.name === undefined || args.description === undefined;
      const list = isPartial
        ? await ctx.client.get<BoardList>("/public/addon/pinterest/board", { accountId: args.accountId })
        : undefined;
      const current = list?.docs?.find((item) => item.id == args.boardId);
      if (isPartial && !current) throw new Error(`Board ${args.boardId} not found on this account.`);

      return ctx.client.put(`/public/addon/pinterest/board/${encodeURIComponent(args.boardId)}`, {
        accountId: args.accountId,
        name: args.name ?? current?.name,
        description: args.description ?? current?.description ?? "",
      });
    }
  );

  registerTool(
    ctx,
    "repliz_delete_pinterest_board",
    {
      title: "Delete Pinterest Board",
      effect: "destructive",
      description:
        "Delete a Pinterest board. Pinterest deletes every pin in it too. Irreversible — confirm before calling. Schedules that still post to the board fail when they run.",
      inputSchema: {
        accountId: z.string().describe("The connected Pinterest account id."),
        boardId: z.string().describe("The board id from repliz_pinterest_boards."),
      },
    },
    async (args) =>
      ctx.client.delete(`/public/addon/pinterest/board/${encodeURIComponent(args.boardId)}`, {
        accountId: args.accountId,
      })
  );

  registerTool(
    ctx,
    "repliz_youtube_playlists",
    {
      title: "List YouTube Playlists",
      effect: "read",
      description:
        "List the playlists of a connected YouTube channel: id, name, description, picture, privacy (public, unlisted or private) and videoCount. Pass up to 5 items as `additionalInfo.playlists` when scheduling a YouTube video for that channel, and the video is added to them right after it is published. Each channel has its own playlists.",
      inputSchema: {
        accountId: z.string().describe("The connected YouTube account id."),
      },
    },
    async (args) => ctx.client.get("/public/addon/youtube/playlist", { accountId: args.accountId })
  );

  registerTool(
    ctx,
    "repliz_create_youtube_playlist",
    {
      title: "Create YouTube Playlist",
      effect: "additive",
      description:
        "Create a playlist on a connected YouTube channel, public unless `privacy` says otherwise. The returned item can be passed right away in `additionalInfo.playlists` when scheduling a YouTube video for that channel.",
      inputSchema: {
        accountId: z.string().describe("The connected YouTube account id."),
        name: z.string().min(1).max(150).describe("Playlist name, up to 150 characters, without HTML tags."),
        description: z.string().max(5000).optional().describe("Playlist description, up to 5,000 characters."),
        privacy: z
          .enum(["public", "unlisted", "private"])
          .optional()
          .describe("Who can see the playlist: public (default), unlisted (only people with the link) or private."),
      },
    },
    async (args) =>
      ctx.client.post("/public/addon/youtube/playlist", {
        accountId: args.accountId,
        name: args.name,
        description: args.description,
        privacy: args.privacy,
      })
  );

  registerTool(
    ctx,
    "repliz_update_youtube_playlist",
    {
      title: "Update YouTube Playlist",
      effect: "destructive",
      description:
        "Rename a YouTube playlist or change its description or privacy. Fields you leave out keep their current value; an empty `description` clears it. Its videos and schedules stay as they are.",
      inputSchema: {
        accountId: z.string().describe("The connected YouTube account id."),
        playlistId: z.string().describe("The playlist id from repliz_youtube_playlists."),
        name: z.string().min(1).max(150).optional().describe("New playlist name, up to 150 characters."),
        description: z.string().max(5000).optional().describe("New description, up to 5,000 characters."),
        privacy: z
          .enum(["public", "unlisted", "private"])
          .optional()
          .describe("New privacy: public, unlisted or private. Left out, it stays as it is."),
      },
    },
    async (args) => {
      const isPartial = args.name === undefined || args.description === undefined;
      const list = isPartial
        ? await ctx.client.get<PlaylistList>("/public/addon/youtube/playlist", { accountId: args.accountId })
        : undefined;
      const current = list?.docs?.find((item) => item.id == args.playlistId);
      if (isPartial && !current) throw new Error(`Playlist ${args.playlistId} not found on this channel.`);

      return ctx.client.put(`/public/addon/youtube/playlist/${encodeURIComponent(args.playlistId)}`, {
        accountId: args.accountId,
        name: args.name ?? current?.name,
        description: args.description ?? current?.description ?? "",
        privacy: args.privacy,
      });
    }
  );

  registerTool(
    ctx,
    "repliz_delete_youtube_playlist",
    {
      title: "Delete YouTube Playlist",
      effect: "destructive",
      description:
        "Delete a YouTube playlist. Irreversible — confirm before calling. Its videos stay on the channel. Schedules that still add videos to it publish the video without it.",
      inputSchema: {
        accountId: z.string().describe("The connected YouTube account id."),
        playlistId: z.string().describe("The playlist id from repliz_youtube_playlists."),
      },
    },
    async (args) =>
      ctx.client.delete(`/public/addon/youtube/playlist/${encodeURIComponent(args.playlistId)}`, {
        accountId: args.accountId,
      })
  );

  registerTool(
    ctx,
    "repliz_get_instagram_profile",
    {
      title: "Get Instagram Profile",
      effect: "read",
      description:
        "Get the profile of an Instagram user who has messaged a connected Instagram account: name, username, picture, follower count, `isFollower` (the user follows the account) and `isFollowing` (the account follows the user). Use it to check whether someone follows before replying. Pass the `senderId` of a chat from repliz_list_chats or repliz_get_chat. Instagram only returns users who have sent a message to the account; anyone else fails with Instagram's error.",
      inputSchema: {
        accountId: z.string().describe("The connected Instagram account id."),
        senderId: z
          .string()
          .regex(/^\d+$/)
          .describe("Instagram-scoped ID of the user, the `senderId` of a chat."),
      },
    },
    async (args) =>
      ctx.client.get("/public/addon/instagram/profile", {
        accountId: args.accountId,
        senderId: args.senderId,
      })
  );

  registerTool(
    ctx,
    "repliz_link_metadata",
    {
      title: "Get Link Metadata",
      effect: "read",
      description:
        "Fetch Open Graph / link-preview metadata (title, description, image) for a URL. Useful for building the `meta` field of a 'link' post.",
      inputSchema: {
        url: z.string().describe("The URL to fetch metadata for."),
      },
    },
    async (args) => ctx.client.get("/public/addon/link/metadata", { url: args.url })
  );

  registerTool(
    ctx,
    "repliz_get_me_addon",
    {
      title: "Get Account Addon Limits",
      effect: "read",
      description:
        "Retrieve addon information and resource allocations (accounts, operators, storage, Twitter/X addon, Media Credits) for your Repliz account.",
      inputSchema: {},
    },
    async () => ctx.client.get("/public/me/addon")
  );
}
