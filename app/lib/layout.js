export function adminLayout({
  title,
  body,
  basePath = "/admin",
  readOnly = false,
  lang = "en",
  wide = false,
  head = "",
  activeNav = "",
  pendingCount = 0,
}) {
  const base = String(basePath || "/admin").replace(/\/$/, "") || "/admin";
  const ro = readOnly
    ? `<span class="example-tag" title="Mutating forms disabled">read-only</span>`
    : "";
  const pill = pendingCount > 0 ? `<span class="nav-pill">${Number(pendingCount)}</span>` : "";
  const cls = (k) => (activeNav === k ? ` class="active"` : "");
  return `<!DOCTYPE html>
<html lang="${lang}">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
  <title>${title} · Autofix</title>
  <meta name="color-scheme" content="${wide ? "dark light" : "dark"}" />
  <meta name="theme-color" content="#0b1117" />
  <meta name="apple-mobile-web-app-capable" content="yes" />
  <meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />
  <link rel="manifest" href="/manifest.webmanifest" />
  <link rel="icon" type="image/svg+xml" href="/icons/icon.svg" />
  <link rel="apple-touch-icon" href="/icons/icon-192.png" />
  <link rel="stylesheet" href="/css/ops.css" />
  <link rel="stylesheet" href="/css/pwa.css" />
  <script defer src="/js/pwa.js"></script>
  ${head}
</head>
<body class="has-pwa-tabs${wide ? " wide" : ""}">
  <header class="site-header">
    <a class="logo" href="${base}/inbox">Autofix</a>
    <nav>
      <a href="${base}/inbox"${cls("inbox")}>Inbox${pill}</a>
      <a href="${base}/prs"${cls("prs")}>PRs</a>
      <a href="${base}/"${cls("incidents")}>Incidents</a>
      <a href="${base}/notifications"${cls("notifications")}>Alerts</a>
      <a href="${base}/request"${cls("request")}>New request</a>
      <a href="/health">Health</a>
      ${ro}
    </nav>
  </header>
  <main>${body}</main>
  <footer class="site-footer">
    <p>Neo Autofix · Tinyauth at edge · Sandboxed PR review &amp; autofix · No auto-merge</p>
  </footer>
  <nav class="bottom-tabs" aria-label="Primary navigation">
    <a href="${base}/inbox"${cls("inbox")}><span>Inbox${pill}</span></a>
    <a href="${base}/prs"${cls("prs")}><span>PRs</span></a>
    <a href="${base}/"${cls("incidents")}><span>Incidents</span></a>
    <a href="${base}/notifications"${cls("notifications")}><span>Alerts</span></a>
  </nav>
</body>
</html>`;
}

export function escapeHtml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** Public page: same look as the admin board (board.css on body.wide). */
export function publicLayout({ title, body, adminPath = "" }) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(title)}</title>
  <meta name="color-scheme" content="dark light" />
  <meta name="robots" content="noindex" />
  <link rel="icon" href="data:," />
  <link rel="stylesheet" href="/css/ops.css" />
  <link rel="stylesheet" href="/css/board.css" />
</head>
<body class="wide pub">
  <header class="site-header">
    <a class="logo" href="/">Autofix</a>
    <nav>${adminPath ? `<a href="${escapeHtml(adminPath)}/">Admin</a>` : ""}<a href="/health">Health</a></nav>
  </header>
  <main>${body}</main>
</body>
</html>`;
}
