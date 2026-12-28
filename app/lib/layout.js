import { icons } from "./icons.js";

export function escapeHtml(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * Primary PWA shell (Operate mode) for Inbox, Activity, Repos, and Alerts.
 * Uses only /css/app.css — zero legacy ops.css / board.css interference.
 */
export function pwaLayout({
  title,
  body,
  basePath = "/admin",
  readOnly = false,
  lang = "en",
  activeNav = "inbox",
  pendingCount = 0,
}) {
  const base = String(basePath || "/admin").replace(/\/$/, "") || "/admin";
  const pill = pendingCount > 0 ? `<span class="count-pill">${Number(pendingCount)}</span>` : "";
  const ro = readOnly ? `<span class="ro-tag">Read-only</span>` : "";
  const cls = (k) => (activeNav === k ? ` class="active"` : "");
  const navItems = [
    { key: "inbox", href: `${base}/inbox`, icon: icons.inbox(18), label: "Inbox", badge: pill },
    { key: "prs", href: `${base}/prs`, icon: icons.pr(18), label: "Activity", badge: "" },
    { key: "repos", href: `${base}/repos`, icon: icons.repo(18), label: "Repos", badge: "" },
    { key: "notifications", href: `${base}/notifications`, icon: icons.bell(18), label: "Alerts", badge: "" },
  ];

  return `<!DOCTYPE html>
<html lang="${lang}">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
  <title>${escapeHtml(title)} · Autofix</title>
  <meta name="theme-color" content="#090c10" media="(prefers-color-scheme: dark)" />
  <meta name="theme-color" content="#f6f8fa" media="(prefers-color-scheme: light)" />
  <meta name="apple-mobile-web-app-capable" content="yes" />
  <meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />
  <link rel="manifest" href="/manifest.webmanifest" />
  <link rel="icon" type="image/svg+xml" href="/icons/icon.svg" />
  <link rel="apple-touch-icon" href="/icons/icon-192.png" />
  <link rel="stylesheet" href="/css/app.css" />
  <script defer src="/js/pwa.js"></script>
</head>
<body>
  <header class="topbar">
    <div class="topbar-inner">
      <a class="brand" href="${base}/inbox">${icons.brand(22)}<span>Autofix</span></a>
      <nav class="top-nav" aria-label="Main navigation">
        ${navItems.map((n) => `<a href="${n.href}"${cls(n.key)}>${n.icon}<span>${n.label}</span>${n.badge}</a>`).join("")}
        ${ro}
      </nav>
    </div>
  </header>
  <main class="app-main">${body}</main>
  <nav class="bottom-nav" aria-label="Mobile navigation">
    ${navItems.map((n) => `<a href="${n.href}"${cls(n.key)}>${n.icon}<span>${n.label}</span>${n.badge}</a>`).join("")}
  </nav>
</body>
</html>`;
}

/** Legacy board layout (kept only for /admin/ board & existing incident tests). */
export function adminLayout({ title, body, basePath = "/admin", readOnly = false, lang = "en", wide = false, head = "" }) {
  const base = String(basePath || "/admin").replace(/\/$/, "") || "/admin";
  const ro = readOnly ? `<span class="example-tag" title="Mutating forms disabled">read-only</span>` : "";
  return `<!DOCTYPE html>
<html lang="${lang}">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${title} · Autofix</title>
  <meta name="color-scheme" content="${wide ? "dark light" : "dark"}" />
  <link rel="manifest" href="/manifest.webmanifest" />
  <link rel="icon" type="image/svg+xml" href="/icons/icon.svg" />
  <link rel="stylesheet" href="/css/ops.css" />
  ${head}
</head>
<body${wide ? ` class="wide"` : ""}>
  <header class="site-header">
    <a class="logo" href="${base}/inbox">Autofix</a>
    <nav>
      <a href="${base}/inbox">Inbox</a>
      <a href="${base}/prs">Activity</a>
      <a href="${base}/repos">Repos</a>
      <a href="${base}/notifications">Alerts</a>
      ${ro}
    </nav>
  </header>
  <main>${body}</main>
</body>
</html>`;
}

/** Public landing & report submission page using the new app.css design system. */
export function publicLayout({ title, body, adminPath = "" }) {
  const inboxHref = adminPath ? `${escapeHtml(adminPath.replace(/\/$/, ""))}/inbox` : "";
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(title)}</title>
  <meta name="robots" content="noindex" />
  <link rel="manifest" href="/manifest.webmanifest" />
  <link rel="icon" type="image/svg+xml" href="/icons/icon.svg" />
  <link rel="apple-touch-icon" href="/icons/icon-192.png" />
  <link rel="stylesheet" href="/css/app.css" />
</head>
<body>
  <header class="topbar">
    <div class="topbar-inner">
      <a class="brand" href="/">${icons.brand(22)}<span>Autofix</span></a>
      <nav class="top-nav">
        ${inboxHref ? `<a href="${inboxHref}">${icons.inbox(17)}<span>Open Inbox</span></a>` : ""}
      </nav>
    </div>
  </header>
  <main class="app-main">${body}</main>
</body>
</html>`;
}
