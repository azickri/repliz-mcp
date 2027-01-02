# Repliz for Claude

[Repliz](https://repliz.com) manages comments, DMs, scheduled posts and automations
for Instagram, Facebook, Threads, TikTok, YouTube, LinkedIn, X (Twitter), Pinterest,
WhatsApp and Telegram from one inbox. This plugin connects Claude to your Repliz
workspace, so you can work in it in plain language:

- "Show me the pending comments on Instagram from today and draft replies."
- "Schedule this image to my TikTok and Threads accounts tomorrow at 9am."
- "Which of my posts last week got the most views?"
- "Pause the DM automation for this chat and answer it myself."

## What's inside

| Component | What it does |
| --- | --- |
| **Repliz MCP server** (`.mcp.json`) | Connects to the hosted server at `https://mcp.repliz.com/mcp`, which gives Claude 201 tools over the Repliz Public API: accounts, comments, chats, broadcasts, contacts, scheduled posts, content and statistics, automations, templates, knowledge, storage, reports, webhooks, research and add-ons. |
| **`manage-workspace` skill** | Tells Claude how to use those tools well: find account ids first, convert times to UTC, upload media before scheduling it, and confirm before anything that publishes, changes or deletes. |

The plugin contains no code that runs on your computer, and no hooks.

## Requirements

- A [Repliz](https://repliz.com) account on the Standard
  [plan](https://repliz.com/pricing) or higher; the Free plan has no Public API.
  Standard covers accounts, comments, contacts, knowledge and webhooks, Premium adds
  scheduling and add-ons, and Gold unlocks every tool. A tool above your plan
  returns an error that says so.
- A way to sign in: your Repliz account, or your Repliz **Access Key** and
  **Secret Key** from [Settings → Public API](https://repliz.com/user/setting/api).

## Installing

In Claude.ai and Claude Desktop, add **Repliz** from the plugin directory. In
Claude Code (2.1.275 or later), run:

```
/plugin install repliz-social --marketplace azickri/repliz-mcp
```

## Connecting

After installing the plugin, connect the Repliz server once. In Claude Code, run
`/mcp`, choose the Repliz server and sign in; in Claude.ai and Claude Desktop, click
**Connect**. A Repliz sign-in page opens with two ways in:

- **Continue with Repliz**: sign in to Repliz if asked, review what Claude will be
  able to do, and click **Allow**. No keys to copy.
- **Use an Access Key and Secret Key**: paste both and click **Connect with keys**.

Either way you're sent back to Claude. The sign-in page names the app that is
asking and the address you'll be sent back to. Only continue if you started
connecting yourself.

## Where your data goes

- Claude sends each tool call to `https://mcp.repliz.com/mcp`, a server run by
  Repliz. It forwards the call to the Repliz API at `https://api.repliz.com` and
  returns the answer.
- To upload a file you attached in the chat, Claude sends it from its code
  sandbox straight to Repliz storage on Cloudflare R2
  (`repliz.2ca853e78c4cd1a89797e3d770c7ca9f.r2.cloudflarestorage.com`), using a
  one-time upload URL that Repliz issues for that file. The `manage-workspace`
  skill describes this step. Your data goes nowhere else.
- With Continue with Repliz, Repliz gives the server a token for your workspace,
  limited to what you allowed; with keys, your keys are checked against the
  Repliz API when you sign in. Either way the server keeps no database of users
  or tokens: your sign-in is an encrypted token that only the server can open,
  and it expires after 30 days without use.
- Actions that reply, send or publish do so on the social accounts you connected
  to Repliz, under your name. Claude asks before running them unless you told it
  to go ahead.
- When you ask Claude to upload a file from a URL, the server fetches that URL and
  passes the bytes straight to your Repliz storage, without saving them.
- What Claude creates or changes through these tools (replies, scheduled posts,
  contacts, tags, templates, automations, knowledge and files) is saved in your
  Repliz workspace like anything made in the dashboard, until you delete it.
  Comments and messages Claude reads may include names, usernames, emails and
  phone numbers of the people who wrote them.

To disconnect, remove the connection in Claude. From Repliz, remove it under
[Settings → Connected Apps](https://repliz.com/user/setting/connected-app) if you
used Continue with Repliz, or refresh your Secret Key if you used keys; either
stops the connection within five minutes.

## Links

- Documentation: <https://docs.repliz.com/tutorial/mcp>
- Privacy policy: <https://repliz.com/privacy-policy>
- Terms of service: <https://repliz.com/term-of-service>
- Support: email [cs.repliz@gmail.com](mailto:cs.repliz@gmail.com) or
  [WhatsApp](https://wa.me/6281292713426)
- Server source: <https://github.com/azickri/repliz-mcp>

## License

MIT. See [LICENSE](LICENSE).
