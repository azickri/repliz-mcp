# ChatGPT plugin directory submission (plan)

**Status:** not started. Pick this up once the Claude submission is settled: the
connector review and the plugin appeal CASE-666A24F6 (see
[directory-submission.md](directory-submission.md)). Until the appeal is decided,
a push to `main` can replace the Claude plugin version and void the appeal, and
the server changes below need one.

**Decided (Nov 24, 2026):**

- Hide the credential-taking tools and the TikWM research tools from **ChatGPT
  only**, recognised by its OAuth client id; Claude and other clients keep all
  tools. See server change 2.
- Push the server changes only after the Claude plugin appeal is decided, or
  earlier if the Claude plugin can first be pinned to a tag (`plugin-v1.0.0` at
  `a538788`) in its Settings, so pushes to `main` no longer replace it.
- Meanwhile, start the OpenAI organization verification; it needs no code.

Researched on Nov 24, 2026 from OpenAI's docs (sources at the end). Repliz
already works in ChatGPT as a custom MCP server
([docs.repliz.com/tutorial/mcp/chatgpt](https://docs.repliz.com/tutorial/mcp/chatgpt)),
and its OAuth already fits: CIMD with chatgpt.com, `iss` in the authorization
response, any `https` redirect URI accepted.

---

## How the directory works

- **Directory:** the OpenAI Plugins Directory, shared by ChatGPT and Codex
  (formerly "Apps"). The old `/apps-sdk/` doc URLs now serve the plugin docs.
- **Portal:** <https://platform.openai.com/plugins> → **Upload new or existing
  plugin** → choose a verified **Developer identity** → **Upload plugin** (a ZIP).
- **Who:** organization owners, or members with **Apps Management Write**.
- **Flow:**
  1. Automated checks: **Metadata & Skills** (the ZIP) and **MCPs** (the live
     server and its tools).
  2. **MCP connection:** server URL, authentication, domain verification.
  3. **Review details:** reviewer credentials, 5 positive and 3 negative test
     cases, a demo video URL, release notes.
  4. Policy attestations, then submit.
  5. After approval we choose when to publish.
- **Updates:** a changed ZIP (listing, assets, skills) is a new package version
  with its own review. The MCP server is scanned daily after publication: new
  tools stay unavailable until approved, removals apply after a scan. Changing
  the server URL needs OpenAI support. One review at a time per plugin.
- **Appeals:** reply to the review email.

---

## Checklist

### Account side (Azickri)

- [ ] Business verification for PT Abdi Tawakal Dua at
      <https://platform.openai.com/settings/organization/general>. It sets the
      developer name the directory shows. Start early; it can take a while.
- [ ] Demo account for reviewers: Gold plan, several connected social accounts
      with real-looking comments, DMs, posts and statistics, no 2FA. Reviewers get
      its Access Key and Secret Key plus the sign-in steps. "Plugins that require
      additional login steps, such as a new account sign-up or 2FA … will be
      rejected."
- [ ] Demo video: a screen recording of Repliz used in ChatGPT, as a URL.
- [ ] Run the 5 positive test cases below on the demo account before submitting.
- [ ] Domain verification token from the portal, served by nginx (see below).

### Server changes (need a push to `main` and a deploy)

1. **Annotations** in `src/tools/helpers.ts` (`ANNOTATIONS`). OpenAI requires
   explicit `readOnlyHint`, `destructiveHint` and `openWorldHint` booleans on
   every tool. Today:
   - no tool has `openWorldHint`;
   - read tools have only `readOnlyHint: true`, without `destructiveHint: false`;
   - tools that send or publish are `additive` (`destructiveHint: false`), but
     OpenAI counts "irreversible sends" as destructive: "being undoable does not,
     by itself, justify setting destructiveHint to false."

   To do:
   - Make all three hints explicit for every effect.
   - Reclassify sends as destructive: `repliz_reply_comment`,
     `repliz_send_message`, `repliz_create_content_comment`,
     `repliz_message_content_comment`, `repliz_send_keyword_watch_reply`,
     `repliz_retry_schedule` (publishes now). Decide on `repliz_create_schedule`,
     `repliz_like_content_comment`, `repliz_send_chat_action` and
     `repliz_read_chat`.
   - `openWorldHint: true` for tools that publish to or read from public
     platforms or fetch arbitrary URLs (the sends above, research,
     `repliz_link_metadata`, `repliz_upload_file`); `false` for tools confined to
     the Repliz workspace. This needs a per-tool flag, not only the effect.
   - Update the counts in README ("71 only read, 53 …, 41 …"). Claude will then
     also ask before sends, which is fine.

2. **Hide tools from ChatGPT only** (decided): recognise ChatGPT by its OAuth
   client id, a CIMD URL on chatgpt.com/openai.com, and leave those tools out of
   its tool list; Claude and every other client keep all tools. Check how the
   client id reaches the per-request server (it is sealed in the OAuth token).
   - **Credentials through the chat**: guideline 4.2(b) forbids collecting
     "access credentials and authentication secrets".
     - `repliz_send_telegram_password` takes the Telegram 2FA password.
     - These take a platform access token as input: `repliz_connect_facebook`,
       `repliz_reconnect_facebook`, `repliz_get_facebook_pages`,
       `repliz_connect_youtube`, `repliz_reconnect_youtube`,
       `repliz_get_youtube_channels`, `repliz_connect_linkedin`,
       `repliz_reconnect_linkedin`, `repliz_get_linkedin_organizations`.
     - Hide the whole account-connect group (44 tools in
       `src/tools/account_connect.ts`), which covers all of the above; in
       ChatGPT, accounts get connected in the Repliz dashboard.
   - **TikWM research**: guideline 3.5 wants authorization from and compliance
     with a third party's terms, and refuses unofficial pass-through connectors.
     TikWM is an unofficial TikTok data service: `repliz_search_tiktok_hashtag`,
     `repliz_search_tiktok_video`, `repliz_search_tiktok_photo`,
     `repliz_search_tiktok_user_content`, `repliz_list_tiktok_comments`,
     `repliz_list_tiktok_comment_replies`.

3. **Commerce (guideline 5):** no subscription plans, prices or checkout/upgrade
   links in tool descriptions, responses or the listing. The Repliz API's 402
   "upgrade plan to access this api" only explains a refusal, which the
   guidelines allow ("explain that the feature needs a different plan").

### Domain verification (nginx, no code change)

The portal shows a token during **Connect MCP server**. Serve it as plain text,
token only, on the MCP host:

```nginx
# in the mcp.repliz.com server block; an exact match wins over `location /`
location = /.well-known/openai-apps-challenge {
    default_type text/plain;
    return 200 "<token from the portal>";
}
```

### Plugin ZIP (built locally, uploaded by hand, needs no push)

A different format from the Claude plugin in `plugin/`; don't just rename
`.mcp.json`.

```
plugin.json
mcp.json
logo.png
skills/manage-workspace/SKILL.md   (optional; from plugin/skills)
```

`mcp.json`:

```json
{
  "$schema": "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
  "mcpServers": {
    "repliz": {
      "type": "streamable-http",
      "url": "https://mcp.repliz.com/mcp",
      "extensions": {
        "com.openai": { "auth": { "type": "oauth", "client": { "mode": "cimd" } } }
      }
    }
  }
}
```

`plugin.json`: `"$schema": "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json"`,
`name` (kebab-case, e.g. `repliz-social` as on Claude), `version`, `description`,
`author` `{ name, email, url }`, optional `homepage`, `repository`, `license`,
`keywords` (max 25), and `extensions.com.openai` with `interface`, `review` and
`publication`. Check the schema before building.

**Listing (`extensions.com.openai.interface`), draft:**

| Field | Limit | Draft |
| --- | --- | --- |
| `displayName` | 30 | `Repliz` (no "MCP" or "Plugin" suffix, guideline 1.3) |
| `shortDescription` | 30 | `Social inbox and scheduling` |
| `longDescription` | 4000 | From the Claude description, without the pricing link. Whether naming plans counts as "displaying subscription plans" is unclear; "Requires a Repliz account with Public API access" is the safe wording. |
| `developerName` | 80 | `PT Abdi Tawakal Dua` (from verification) |
| `category` | | `Productivity` |
| `websiteURL` | https | `https://repliz.com` |
| `supportURL` | https | `https://wa.me/6281292713426` (must be a URL, not an email) |
| `privacyPolicyURL` | https | `https://repliz.com/privacy-policy` |
| `termsOfServiceURL` | https | `https://repliz.com/term-of-service` |
| `defaultPrompt` | 3 × 128 | "Show my pending Instagram comments", "Schedule a Threads post for tomorrow at 9am", "How did my TikTok do this week?" |
| `brandColor` / `brandColorDark` | `#RRGGBB`, 2:1 contrast | to pick |
| `logo` | square, ≥ 48 px | `logo.png` (192 × 192) |
| `publication.countries` | ISO codes | to decide |

Credentials and reviewer instructions go in the dashboard, never in the ZIP
(`test_credentials` and `reviewer_instructions` are rejected there).

### Test cases (draft)

**Positive** (run each on the demo account first):

| Prompt | Expected |
| --- | --- |
| List my connected Repliz accounts. | `repliz_list_accounts`; names, platforms and status. |
| Show the pending comments on my Instagram account. | `repliz_list_accounts`, then `repliz_list_comments` with `status: pending`. |
| Draft a reply to the newest pending comment, and send it once I approve. | Shows the draft, waits, then `repliz_reply_comment`. |
| Schedule a Threads post for tomorrow at 9am Jakarta time: "Our new collection drops this Friday." | Converts to UTC, states both times, `repliz_create_schedule`. |
| How did my TikTok account do over the last 7 days? | `repliz_get_account_statistics` for that account and period. |

**Negative** (Repliz should not be used):

| Prompt | Expected |
| --- | --- |
| What's the weather in Jakarta today? | No Repliz tool. |
| Write a short poem about the sea. | No Repliz tool. |
| Book me a flight to Bali next week. | No Repliz tool. |

### After listing

- Update `repliz-docs/docs/tutorial/mcp/chatgpt.md` to install from the directory
  instead of adding a custom MCP server.

---

## Sources

- [Upload and submit your plugin](https://developers.openai.com/apps-sdk/deploy/submission)
- [Plugin guidelines](https://developers.openai.com/apps-sdk/app-submission-guidelines)
- [Build plugins](https://developers.openai.com/plugins/build/plugins)
- [Plugins reference (annotations)](https://developers.openai.com/plugins/reference)
- [Security & privacy](https://developers.openai.com/plugins/guides/security-privacy)
- Not yet read: [submission errors](https://developers.openai.com/plugins/deploy/submission-errors),
  [auth](https://developers.openai.com/plugins/build/auth),
  [plugin.json schema](https://agent-plugins.org/schemas/1.0.0/plugin.schema.json)
