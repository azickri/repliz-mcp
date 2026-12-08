/**
 * The pages shown during OAuth: the sign-in page, where a user picks "Continue
 * with Repliz" or types their Repliz keys, and the short message pages around
 * it. They follow the look of repliz.com — its monochrome theme, Inter, the
 * speech-bubble corners of the logo — and run no script at all.
 *
 * Everything shown here that a client chose — its name, its redirect URI — is
 * attacker-controlled, because any client can register itself. So every value
 * is escaped, and the page names where the user will be sent next: a client
 * that calls itself "Claude" still cannot hide that it redirects to its own
 * host.
 */

import type { Response } from "express";

/** Where the sign-in forms post. */
export const SIGN_IN_PATH = "/oauth/login";
/** Where Repliz sends the user back after "Continue with Repliz". */
export const LOGIN_CALLBACK_PATH = "/oauth/repliz/callback";

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Plain-language name for where a redirect URI leads. */
export function describeDestination(redirectUri: string): string {
  const url = new URL(redirectUri);
  if (url.protocol === "https:") return url.host;
  if (url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname)) {
    return `${url.host} (an app on this computer)`;
  }
  return `${url.protocol}// (an app on this computer)`;
}

// ─── Look ───────────────────────────────────────────────────────────────────
// The light and dark daisyUI themes of repliz.com, in hex so that a browser
// without oklch() still gets a readable page.

const FONT_URL = "https://fonts.googleapis.com/css2?family=Inter:opsz,wght@14..32,400..700&display=swap";

const STYLE = `
:root {
  color-scheme: light dark;
  --base-100: #ffffff; --base-200: #f5f5f5; --base-300: #ebebeb;
  --content: #000000; --muted: rgba(0, 0, 0, 0.7); --subtle: rgba(0, 0, 0, 0.6); --faint: rgba(0, 0, 0, 0.4);
  --line: rgba(0, 0, 0, 0.1); --field: rgba(0, 0, 0, 0.2);
  --primary: #0d0d0d; --primary-hover: #262626; --on-primary: #ffffff;
  --error: #e50006; --error-text: #b80005; --error-bg: rgba(229, 0, 6, 0.08);
}
@media (prefers-color-scheme: dark) {
  :root {
    --base-100: #000000; --base-200: #141414; --base-300: #1b1b1b;
    --content: #ffffff; --muted: rgba(255, 255, 255, 0.7); --subtle: rgba(255, 255, 255, 0.6); --faint: rgba(255, 255, 255, 0.4);
    --line: rgba(255, 255, 255, 0.12); --field: rgba(255, 255, 255, 0.2);
    --primary: #3a3a3a; --primary-hover: #474747; --on-primary: #ffffff;
    --error: #ff0301; --error-text: #ff6b66; --error-bg: rgba(255, 3, 1, 0.12);
  }
}
* { box-sizing: border-box; }
html { -webkit-text-size-adjust: 100%; }
body {
  margin: 0; min-height: 100vh; min-height: 100dvh; display: flex; flex-direction: column;
  padding: 20px 16px; background: var(--base-100); color: var(--content);
  font: 400 16px/1.5 Inter, ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
  font-optical-sizing: auto; -webkit-font-smoothing: antialiased;
}
@media (min-width: 1024px) { body { padding: 32px 40px; } }
.top { display: flex; align-items: center; }
.brand { display: flex; align-items: center; gap: 8px; font-size: 18px; line-height: 28px; font-weight: 600; letter-spacing: -0.025em; }
.brand .logo { width: 28px; height: 28px; }
main { flex: 1; display: flex; align-items: center; justify-content: center; padding: 40px 0; }
.column { width: 100%; max-width: 384px; display: flex; flex-direction: column; gap: 24px; }
.stack { display: flex; flex-direction: column; gap: 8px; }
h1 { margin: 0; font-size: 24px; line-height: 32px; font-weight: 600; letter-spacing: -0.025em; overflow-wrap: anywhere; }
p { margin: 0; }
.lead { font-size: 14px; line-height: 20px; color: var(--muted); overflow-wrap: anywhere; }
.hint { font-size: 12px; line-height: 16px; color: var(--subtle); }
.center { text-align: center; }
strong { color: var(--content); font-weight: 600; overflow-wrap: anywhere; }

/* The logo is a speech bubble: three round corners and a sharp bottom-left tail. */
.bubble { border-radius: var(--r) var(--r) var(--r) calc(var(--r) / 6); }
.pair { display: flex; align-items: center; gap: 12px; }
.tile {
  --r: 12px; flex-shrink: 0; width: 48px; height: 48px; display: flex; align-items: center; justify-content: center;
  background: var(--base-200); font-size: 18px; font-weight: 600; text-transform: uppercase;
}
.tile .logo { width: 28px; height: 28px; }
.tile.alert { background: var(--error-bg); color: var(--error); }
.icon { width: 16px; height: 16px; flex-shrink: 0; fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; }
.tile.alert .icon { width: 24px; height: 24px; }
.pair > .icon { color: var(--faint); }

.error {
  --r: 8px; display: flex; align-items: flex-start; gap: 8px; padding: 8px 12px;
  background: var(--error-bg); color: var(--error-text); font-size: 14px; line-height: 20px; overflow-wrap: anywhere;
}
.error .icon { margin-top: 2px; }

form { margin: 0; }
.btn {
  --r: 8px; width: 100%; min-height: 40px; padding: 0 16px; display: inline-flex; align-items: center; justify-content: center; gap: 8px;
  border: 1px solid var(--base-300); background: var(--base-100); color: var(--content);
  font: inherit; font-size: 14px; line-height: 20px; font-weight: 600; cursor: pointer; text-decoration: none;
  transition: background-color 0.15s, border-color 0.15s;
}
.btn:hover { background: var(--base-200); }
.btn .logo { width: 20px; height: 20px; }
.btn.primary { background: var(--primary); border-color: var(--primary); color: var(--on-primary); }
.btn.primary:hover { background: var(--primary-hover); border-color: var(--primary-hover); }
.btn.ghost { border-color: transparent; background: transparent; color: var(--subtle); font-weight: 500; }
.btn.ghost:hover { background: var(--base-200); color: var(--content); }
.btn:focus-visible, summary:focus-visible { outline: 2px solid var(--content); outline-offset: 2px; }

.divider { display: flex; align-items: center; gap: 16px; font-size: 14px; line-height: 20px; color: var(--faint); }
.divider::before, .divider::after { content: ""; flex: 1; height: 1px; background: var(--line); }

.fields { display: flex; flex-direction: column; gap: 16px; }
.field { display: flex; flex-direction: column; gap: 6px; }
label { font-size: 14px; line-height: 20px; font-weight: 500; }
input.input {
  width: 100%; height: 40px; padding: 0 12px; border: 1px solid var(--field); border-radius: 8px;
  background: var(--base-100); color: var(--content); font: inherit; font-size: 14px; outline: none;
}
input.input:focus { border-color: var(--content); }
.actions { display: flex; flex-direction: row-reverse; gap: 12px; } /* Connect first in the markup, so Enter submits it */

details.keys { --r: 10px; border: 1px solid var(--base-300); overflow: hidden; }
details.keys > summary {
  list-style: none; display: flex; align-items: center; gap: 8px; min-height: 40px; padding: 0 12px;
  font-size: 14px; line-height: 20px; font-weight: 600; cursor: pointer; user-select: none;
}
details.keys > summary::-webkit-details-marker { display: none; }
details.keys > summary:hover { background: var(--base-200); }
details.keys > summary .grow { flex: 1; }
details.keys > summary .chevron { color: var(--subtle); transition: transform 0.15s; }
details.keys[open] > summary .chevron { transform: rotate(180deg); }
details.keys > form { display: flex; flex-direction: column; gap: 16px; padding: 12px; border-top: 1px solid var(--base-300); }

.logo-eye { transform-box: fill-box; transform-origin: center; }
.blink .logo-eye { animation: blink 5.2s infinite; }
@keyframes blink { 0%, 93%, 100% { transform: scaleY(1); } 96% { transform: scaleY(0.12); } }
@media (prefers-reduced-motion: reduce) { .blink .logo-eye { animation: none; } .btn, details.keys > summary .chevron { transition: none; } }
`;

const LOGO_PATH =
  "M17 3C18.3261 3 19.5979 3.52678 20.5355 4.46447C21.4732 5.40215 22 6.67392 22 8V16C22 17.3261 21.4732 18.5979 20.5355 19.5355C19.5979 20.4732 18.3261 21 17 21H3C2.73478 21 2.48043 20.8946 2.29289 20.7071C2.10536 20.5196 2 20.2652 2 20V8C2 6.67392 2.52678 5.40215 3.46447 4.46447C4.40215 3.52678 5.67392 3 7 3H17Z";

/** The Repliz logo: a speech bubble whose eyes are cut out of it, so they show whatever is behind. */
function logo(id: string, blink = false): string {
  return `<svg class="logo${blink ? " blink" : ""}" viewBox="0 0 24 24" aria-hidden="true"><defs><mask id="${id}"><rect width="24" height="24" fill="#fff"/><rect class="logo-eye" x="8" y="10" width="2" height="4" rx="1" fill="#000"/><rect class="logo-eye" x="14" y="10" width="2" height="4" rx="1" fill="#000"/></mask></defs><path mask="url(#${id})" fill="currentColor" d="${LOGO_PATH}"/></svg>`;
}

function icon(paths: string, className = "icon"): string {
  return `<svg class="${className}" viewBox="0 0 24 24" aria-hidden="true">${paths}</svg>`;
}

const SWAP_ICON = icon(`<path d="M4 8h15M15 4l4 4-4 4M20 16H5M9 12l-4 4 4 4"/>`);
const KEY_ICON = icon(`<circle cx="7.5" cy="15.5" r="4.5"/><path d="M10.7 12.3 20 3M16 7l3 3M14 9l2 2"/>`);
const CHEVRON_ICON = icon(`<path d="m6 9 6 6 6-6"/>`, "icon chevron");
const WARNING_ICON = icon(`<path d="M10.3 3.9 2.4 17.6A2 2 0 0 0 4.1 20.6h15.8a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/><path d="M12 9.5v4M12 17h.01"/>`);

function layout(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<meta name="color-scheme" content="light dark">
<title>${escapeHtml(title)}</title>
<link rel="stylesheet" href="${FONT_URL}">
<style>${STYLE}</style>
</head>
<body>
<header class="top"><span class="brand">${logo("logo-brand", true)}<span>Repliz</span></span></header>
<main>
<div class="column">
${body}
</div>
</main>
</body>
</html>`;
}

// ─── Sign-in page ───────────────────────────────────────────────────────────

export interface SignInPageInput {
  /** The sealed authorization request, posted back with every form. */
  request: string;
  clientName?: string;
  /** For a client identified by a metadata document URL: the host that published it. */
  clientHost?: string;
  redirectUri: string;
  /** Offer "Continue with Repliz", with the key form folded away below it. */
  login?: boolean;
  /** Unfold the key form — after a failed attempt with keys. It is always open without `login`. */
  keysOpen?: boolean;
  /** Re-filled after a failed attempt so the user only retypes the secret. */
  accessKey?: string;
  error?: string;
}

export function renderSignInPage(input: SignInPageInput): string {
  const rawName = input.clientName?.trim() || "An app";
  const name = escapeHtml(rawName);
  const initial = escapeHtml(Array.from(rawName)[0] ?? "A");
  const destination = escapeHtml(describeDestination(input.redirectUri));
  const request = `<input type="hidden" name="request" value="${escapeHtml(input.request)}">`;
  const accessKey = escapeHtml(input.accessKey ?? "");
  const keysOpen = !input.login || Boolean(input.keysOpen) || accessKey !== "";
  const focusSecret = accessKey !== "";
  const error = input.error
    ? `<div class="error bubble" role="alert">${WARNING_ICON}<span>${escapeHtml(input.error)}</span></div>`
    : "";
  const publisher = input.clientHost ? `App details come from <strong>${escapeHtml(input.clientHost)}</strong>. ` : "";

  const fields = `<div class="fields">
<div class="field">
<label for="access_key">Access Key</label>
<input class="input" id="access_key" name="access_key" autocomplete="username" spellcheck="false" required value="${accessKey}"${keysOpen && !focusSecret ? " autofocus" : ""}>
</div>
<div class="field">
<label for="secret_key">Secret Key</label>
<input class="input" id="secret_key" name="secret_key" type="password" autocomplete="current-password" required${keysOpen && focusSecret ? " autofocus" : ""}>
</div>
<p class="hint">Find both in your Repliz workspace under Settings &gt; Public API.</p>
</div>`;

  const choices = input.login
    ? `<form method="post" action="${SIGN_IN_PATH}" class="stack">
${request}
<button type="submit" name="action" value="repliz" class="btn primary bubble">${logo("logo-button")}Continue with Repliz</button>
<p class="hint center">Sign in to Repliz and approve access. No keys to copy.</p>
</form>
<div class="divider">or</div>
<details class="keys bubble"${keysOpen ? " open" : ""}>
<summary>${KEY_ICON}<span class="grow">Use an Access Key and Secret Key</span>${CHEVRON_ICON}</summary>
<form method="post" action="${SIGN_IN_PATH}">
${request}
${fields}
<button type="submit" name="action" value="connect" class="btn bubble">Connect with keys</button>
</form>
</details>
<form method="post" action="${SIGN_IN_PATH}">
${request}
<button type="submit" name="action" value="cancel" class="btn ghost bubble">Cancel</button>
</form>`
    : `<form method="post" action="${SIGN_IN_PATH}" class="fields">
${request}
${fields}
<div class="actions">
<button type="submit" name="action" value="connect" class="btn primary bubble">Connect</button>
<button type="submit" name="action" value="cancel" class="btn bubble" formnovalidate>Cancel</button>
</div>
</form>`;

  return layout(
    "Connect to Repliz",
    `<div class="pair" aria-hidden="true"><span class="tile bubble">${initial}</span>${SWAP_ICON}<span class="tile bubble">${logo("logo-tile")}</span></div>
<div class="stack">
<h1>Connect ${name} to Repliz</h1>
<p class="lead">${name} will be able to work in your Repliz workspace on your behalf — reading and replying to comments, scheduling posts, and sending messages.</p>
</div>
${error}
${choices}
<p class="hint center">${publisher}You'll be sent back to <strong>${destination}</strong>. Only continue if you started connecting from ${name} yourself.</p>`
  );
}

export function renderMessagePage(title: string, message: string): string {
  return layout(
    title,
    `<span class="tile alert bubble">${WARNING_ICON}</span>
<div class="stack">
<h1>${escapeHtml(title)}</h1>
<p class="lead">${escapeHtml(message)}</p>
</div>`
  );
}

// ─── Sending ────────────────────────────────────────────────────────────────

export interface SendPageOptions {
  /** A Set-Cookie value — the sign-in page's browser binding. */
  setCookie?: string;
}

/**
 * Send one of these pages with headers that keep it from being framed (a
 * clickjacking overlay could trick a user into submitting their keys), cached,
 * or leaked through the Referer header. The only thing it loads is the Inter
 * font, from Google Fonts as repliz.com does; without it the page falls back
 * to the system font.
 *
 * There is deliberately no `form-action` directive: browsers apply it to the
 * redirect that follows a form submission too, which would block the hop to
 * repliz.com or back to the client's redirect URI.
 */
export function sendPage(res: Response, status: number, html: string, options: SendPageOptions = {}): void {
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'none'; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; " +
      "frame-ancestors 'none'; base-uri 'none'"
  );
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Cache-Control", "no-store");
  if (options.setCookie) res.setHeader("Set-Cookie", options.setCookie);
  res.status(status).type("html").send(html);
}
