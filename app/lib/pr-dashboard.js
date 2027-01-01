/**
 * Generic GitHub Automation PWA Dashboard:
 *  - GET  /inbox                      Decisions & approvals (first-time authors, anonymized reports, Hermes questions)
 *  - POST /decisions/:id/resolve      One-tap decision resolution (trust & run, create GH issue & fix, merge, dismiss)
 *  - GET  /prs                        Activity (segmented Pull Requests & GitHub Issues across all repos)
 *  - POST /prs/action                 Sync, AI review, autofix, issue fix, or merge PR
 *  - GET  /repos                      Manage ANY GitHub repo (zero Nix rebuilds) + Scheduled Update Watchers
 *  - POST /repos/add                  Add or update a repository + mirror state/repos.json
 *  - POST /repos/delete               Remove a repository
 *  - POST /watchers/add               Add a scheduled changelog/update watcher to a repo
 *  - POST /watchers/run               Trigger a watcher immediately
 *  - POST /watchers/delete            Remove a watcher
 *  - GET  /notifications              Phone PWA Web Push setup + GitHub token status + Trusted Authors
 *  - POST /trusted-authors/add|remove Manage runtime trusted authors + mirror state/trusted-authors.json
 *  - GET/POST /api/push/*             Web Push VAPID & subscription endpoints
 */
import fs from "node:fs";
import path from "node:path";
import { pwaLayout, escapeHtml } from "./layout.js";
import { icons } from "./icons.js";
import {
  listDecisions,
  getDecision,
  resolveDecision,
  countPendingDecisions,
  listPullRequests,
  getPullRequest,
  listGithubIssues,
  listRepositories,
  upsertRepository,
  deleteRepository,
  seedRepositoriesIfEmpty,
  listWatchers,
  createWatcher,
  deleteWatcher,
  listPushSubscriptions,
  upsertPushSubscription,
  deletePushSubscription,
  deletePushSubscriptionByEndpoint,
  listTrustedAuthors,
  addTrustedAuthor,
  removeTrustedAuthor,
  createRequestIncident,
  addIncidentEvent,
} from "./db.js";
import {
  enqueuePrAssistJob,
  syncTrustedAuthorsFile,
  syncReposFile,
  syncWatchersFile,
  getDataDir,
} from "./queue.js";
import { ingestResultsDir } from "./results.js";
import { getOrCreateVapidKeys, notifyAll } from "./web-push.js";
import { loadTargets, LOGIN_RE } from "./targets.js";

function parseJson(raw, fallback) {
  try {
    const v = JSON.parse(raw || "");
    return v == null ? fallback : v;
  } catch {
    return fallback;
  }
}

export function configuredTrustedAuthors(env = process.env) {
  const fromEnv = String(env.OPS_PR_ASSIST_TRUSTED_AUTHORS || "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s && LOGIN_RE.test(s));
  const fromTargets = [];
  for (const t of loadTargets(env)) {
    for (const login of t.trustedAuthors || []) {
      const clean = String(login).trim().toLowerCase();
      if (clean && LOGIN_RE.test(clean)) fromTargets.push(clean);
    }
  }
  return [...new Set([...fromEnv, ...fromTargets])].sort();
}

export function effectiveTrustedAuthorSet(env = process.env) {
  const set = new Set(configuredTrustedAuthors(env));
  for (const row of listTrustedAuthors()) set.add(String(row.login || "").toLowerCase());
  return set;
}

function safeIngest() {
  try {
    ingestResultsDir();
  } catch (err) {
    console.error("[dashboard] ingestResultsDir", err);
  }
}

function ensureReposSeeded() {
  try {
    const cur = listRepositories();
    if (!cur.length) {
      const seeded = seedRepositoriesIfEmpty(loadTargets());
      if (seeded.length) syncReposFile(seeded);
      return seeded;
    }
    return cur;
  } catch {
    return [];
  }
}

function readSyncStatus() {
  try {
    return JSON.parse(fs.readFileSync(path.join(getDataDir(), "state", "pr-assist-status.json"), "utf8"));
  } catch {
    return null;
  }
}

function flashBanner(q) {
  if (q?.err) return `<div class="banner err">${icons.alert(16)}<div>${escapeHtml(q.err)}</div></div>`;
  if (q?.msg) return `<div class="banner ok">${icons.check(16)}<div>${escapeHtml(q.msg)}</div></div>`;
  return "";
}

function readOnlyAlert(readOnly) {
  if (!readOnly) return "";
  return `<div class="banner warn">${icons.alert(16)}<div><strong>Read-only mode.</strong> Changes are disabled.</div></div>`;
}

function syncStatusBanner() {
  const st = readSyncStatus();
  if (!st) return "";
  const out = [];
  if (st.token_error) {
    out.push(
      `<div class="banner warn">${icons.alert(16)}<div><strong>GitHub token rejected (${escapeHtml(st.token_error)}).</strong> Public repos still sync read-only, but creating issues, commenting, pushing fixes, and merging need a valid classic PAT (<code>public_repo</code>).</div></div>`,
    );
  }
  if (Array.isArray(st.errors) && st.errors.length) {
    out.push(`<div class="banner err">${icons.alert(16)}<div><strong>Sync error:</strong> ${escapeHtml(st.errors.join("; "))}</div></div>`);
  }
  return out.join("");
}

function badge(label, tone = "muted") {
  return `<span class="badge ${tone}">${escapeHtml(label)}</span>`;
}

function checksTone(st) {
  if (st === "success") return "ok";
  if (st === "failure" || st === "error") return "err";
  if (st === "pending" || st === "in_progress") return "warn";
  return "muted";
}

function shortSha(sha) {
  return String(sha || "").slice(0, 7) || "—";
}

function shortDate(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso).slice(0, 16);
  const diffMin = Math.round((Date.now() - d.getTime()) / 60_000);
  if (diffMin < 1) return "just now";
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffH = Math.round(diffMin / 60);
  if (diffH < 24) return `${diffH}h ago`;
  return `${Math.round(diffH / 24)}d ago`;
}

// ------------------------------------------------------------------ Inbox

function renderDecisionRow(d, base, { readOnly, repos }) {
  const options = parseJson(d.options_json, []);
  const payload = parseJson(d.payload_json, {});
  const isPending = d.status === "pending";
  const refLabel = d.repo && d.pr_number ? `${d.repo}#${d.pr_number}` : d.repo || (d.incident_id ? `Report #${d.incident_id}` : d.kind);
  const ghUrl = payload.html_url && /^https:\/\/github\.com\//.test(String(payload.html_url)) ? String(payload.html_url) : "";
  const kindLabels = {
    pr_untrusted_run: ["New PR author", "warn"],
    issue_untrusted_run: ["New issue author", "warn"],
    incident_to_issue: ["Anonymized report", "info"],
    report_options: [payload.request_type === "feature" ? "Feature request" : "Analyzed report", "info"],
    issue_options: ["Analyzed issue", "info"],
    pr_decision: ["Hermes question", "info"],
    issue_decision: ["Hermes question", "info"],
    watcher_decision: ["Update decision", "warn"],
    pr_author_id_mismatch: ["Author ID mismatch", "err"],
  };
  const [kindText, kindTone] = kindLabels[d.kind] || [d.kind.replace(/_/g, " "), "muted"];

  const repairOptions = Array.isArray(payload.repair_options) ? payload.repair_options : [];
  const defaultOptions = options.length
    ? options
    : [
        { value: "approve", label: "Approve", tone: "primary" },
        { value: "dismiss", label: "Dismiss", tone: "secondary" },
      ];

  const isSimpleOneTap = d.kind === "pr_untrusted_run" || d.kind === "issue_untrusted_run";
  const isIncidentReport = d.kind === "incident_to_issue";
  const isOptionDecision = (d.kind === "report_options" || d.kind === "issue_options") && repairOptions.length > 0;

  let optionsCardHtml = "";
  if (isOptionDecision) {
    optionsCardHtml = `<div class="options-list">
      ${repairOptions
        .map(
          (opt, idx) => `<div class="option-card${opt.recommended ? " recommended" : ""}">
            <div class="option-head">
              <strong>${idx + 1}. ${escapeHtml(opt.label || opt.id)}</strong>
              ${opt.recommended ? badge("Recommended", "ok") : ""}
            </div>
            ${opt.description ? `<p class="option-desc">${escapeHtml(opt.description)}</p>` : ""}
          </div>`,
        )
        .join("")}
    </div>`;
  }

  let controlsHtml = "";
  if (!isPending) {
    const chosenObj = repairOptions.find((o) => o.id === d.choice);
    controlsHtml = `<div class="row-meta">
      ${badge(d.status, d.status === "resolved" ? "ok" : "muted")}
      <span>Choice: <strong>${escapeHtml(chosenObj?.label || d.choice || "—")}</strong></span>
      ${d.note ? `<span>· ${escapeHtml(d.note)}</span>` : ""}
      <span>· ${escapeHtml(shortDate(d.resolved_at))}</span>
    </div>`;
  } else if (!readOnly) {
    const showRepoSelect = (isIncidentReport || d.kind === "report_options") && repos.length > 1;
    const repoSelect = showRepoSelect
      ? `<select name="target_repo" aria-label="Target repository">
          ${repos
            .map(
              (r) =>
                `<option value="${escapeHtml(r.slug)}"${r.slug === (d.repo || payload.default_repo) ? " selected" : ""}>${escapeHtml(r.slug)}</option>`,
            )
            .join("")}
        </select>`
      : "";

    const noteInput = isSimpleOneTap
      ? ""
      : `<input type="text" name="note" placeholder="${isOptionDecision ? "Optional extra note for the chosen option…" : "Optional instruction for Hermes…"}" maxlength="1000" />`;

    controlsHtml = `<form method="post" action="${base}/decisions/${d.id}/resolve" class="row-actions">
      ${repoSelect}
      ${noteInput}
      ${defaultOptions
        .map((opt) => {
          const cls = opt.tone === "primary" ? "btn primary" : opt.tone === "danger" ? "btn danger" : "btn";
          return `<button class="${cls}" type="submit" name="choice" value="${escapeHtml(opt.value)}">${escapeHtml(opt.label)}</button>`;
        })
        .join("")}
    </form>`;
  }

  return `<li class="list-row">
    <div class="row-top">
      <div>
        <h2 class="row-title">
          ${ghUrl ? `<a href="${escapeHtml(ghUrl)}" target="_blank" rel="noopener">${escapeHtml(d.title)}${icons.external(14)}</a>` : escapeHtml(d.title)}
        </h2>
        <div class="row-meta">
          ${badge(kindText, isPending ? kindTone : "muted")}
          <span class="mono">${escapeHtml(refLabel)}</span>
          ${payload.author_login ? `<span>by <strong>@${escapeHtml(payload.author_login)}</strong></span>` : ""}
          <span>${escapeHtml(shortDate(d.created_at))}</span>
        </div>
      </div>
    </div>
    ${d.summary ? `<p class="row-summary">${escapeHtml(d.summary)}</p>` : ""}
    ${optionsCardHtml}
    ${isOptionDecision && isPending ? `<p class="page-sub" style="margin:0.35rem 0 0">Picking an option opens the fix PR and merges it automatically once CI passes. Personal data is censored before posting to GitHub.</p>` : ""}
    ${isIncidentReport && isPending ? `<p class="page-sub" style="margin:0.25rem 0 0">Personal data (names, hostnames, emails, phone numbers, internal board metadata) is automatically censored before creating the GitHub issue.</p>` : ""}
    ${controlsHtml}
  </li>`;
}

// ------------------------------------------------------------------ Activity (PRs & Issues)

function renderPrRow(pr, base, { readOnly, trustedSet }) {
  const checks = parseJson(pr.checks_json, []);
  const isTrusted = Boolean(pr.trusted) || trustedSet.has(String(pr.author_login || "").toLowerCase());
  const ghUrl = pr.html_url && /^https:\/\/github\.com\//.test(String(pr.html_url)) ? pr.html_url : "";
  const canMerge = pr.state === "open" && !pr.draft && pr.checks_status === "success";

  const checksHtml = checks.length
    ? `<div class="checks-strip">${checks
        .slice(0, 10)
        .map((c) => {
          const st = c.conclusion || c.status || "pending";
          const dotCls = st === "success" ? "ok" : ["failure", "timed_out", "action_required"].includes(st) ? "err" : "warn";
          return `<span class="check-chip" title="${escapeHtml(c.name + ": " + st)}"><span class="dot ${dotCls}"></span>${escapeHtml(c.name)}</span>`;
        })
        .join("")}</div>`
    : "";

  const actionsHtml = readOnly
    ? ""
    : `<div class="row-actions">
        <form method="post" action="${base}/prs/action" class="inline-form">
          <input type="hidden" name="repo" value="${escapeHtml(pr.repo)}" />
          <input type="hidden" name="pr_number" value="${pr.number}" />
          <input type="hidden" name="head_sha" value="${escapeHtml(pr.head_sha)}" />
          <button class="btn sm" type="submit" name="action" value="review">AI Review</button>
          <button class="btn sm" type="submit" name="action" value="autofix">Autofix</button>
          ${canMerge ? `<button class="btn primary sm" type="submit" name="action" value="merge_pr">${icons.merge(14)}<span>Merge</span></button>` : ""}
        </form>
        ${
          !isTrusted && pr.author_login
            ? `<form method="post" action="${base}/trusted-authors/add" class="inline-form">
                <input type="hidden" name="login" value="${escapeHtml(pr.author_login)}" />
                <input type="hidden" name="github_id" value="${pr.author_id || ""}" />
                <input type="hidden" name="return_to" value="${base}/prs" />
                <button class="btn sm ghost" type="submit">${icons.shield(14)}<span>Trust @${escapeHtml(pr.author_login)}</span></button>
              </form>`
            : ""
        }
      </div>`;

  return `<li class="list-row">
    <div class="row-top">
      <div>
        <h2 class="row-title">
          ${ghUrl ? `<a href="${escapeHtml(ghUrl)}" target="_blank" rel="noopener">${escapeHtml(pr.title || "(untitled)")}${icons.external(14)}</a>` : escapeHtml(pr.title || "(untitled)")}
        </h2>
        <div class="row-meta">
          <span class="mono">${escapeHtml(pr.repo)}#${pr.number}</span>
          <span>@${escapeHtml(pr.author_login || "unknown")}</span>
          ${isTrusted ? badge("trusted", "ok") : badge("untrusted", "warn")}
          ${badge(`checks: ${pr.checks_status}`, checksTone(pr.checks_status))}
          ${pr.review_status && pr.review_status !== "none" ? badge(`review: ${pr.review_status}`, pr.review_status === "approved" ? "ok" : "info") : ""}
          ${pr.autofix_status && pr.autofix_status !== "none" ? badge(`autofix: ${pr.autofix_status}`, pr.autofix_status === "pushed" ? "ok" : "warn") : ""}
          <span class="mono">${escapeHtml(pr.head_ref || "?")} → ${escapeHtml(pr.base_ref || "?")} · ${escapeHtml(shortSha(pr.head_sha))}</span>
        </div>
      </div>
    </div>
    ${checksHtml}
    ${
      pr.review_summary
        ? `<details class="disclosure"><summary><span>AI Review (${escapeHtml(shortSha(pr.review_sha || pr.head_sha))})</span><span>Expand</span></summary><div class="disclosure-body"><pre class="code-block">${escapeHtml(pr.review_summary)}</pre></div></details>`
        : ""
    }
    ${
      pr.autofix_summary
        ? `<details class="disclosure"><summary><span>Autofix Log</span><span>Expand</span></summary><div class="disclosure-body"><pre class="code-block">${escapeHtml(pr.autofix_summary)}</pre></div></details>`
        : ""
    }
    ${actionsHtml}
  </li>`;
}

function renderIssueRow(iss, base, { readOnly, trustedSet }) {
  const isTrusted = Boolean(iss.trusted) || trustedSet.has(String(iss.author_login || "").toLowerCase());
  const ghUrl = iss.html_url && /^https:\/\/github\.com\//.test(String(iss.html_url)) ? iss.html_url : "";
  const prUrl = iss.linked_pr_url && /^https:\/\/github\.com\//.test(String(iss.linked_pr_url)) ? iss.linked_pr_url : "";

  return `<li class="list-row">
    <div class="row-top">
      <div>
        <h2 class="row-title">
          ${ghUrl ? `<a href="${escapeHtml(ghUrl)}" target="_blank" rel="noopener">${escapeHtml(iss.title || "(untitled)")}${icons.external(14)}</a>` : escapeHtml(iss.title || "(untitled)")}
        </h2>
        <div class="row-meta">
          <span class="mono">${escapeHtml(iss.repo)}#${iss.number}</span>
          <span>@${escapeHtml(iss.author_login || "unknown")}</span>
          ${isTrusted ? badge("trusted", "ok") : badge("untrusted", "warn")}
          ${badge(iss.status || iss.state, iss.status === "pr_opened" ? "ok" : "muted")}
          ${prUrl ? `<a class="mono" href="${escapeHtml(prUrl)}" target="_blank" rel="noopener">PR #${iss.linked_pr_number}</a>` : ""}
        </div>
      </div>
    </div>
    ${iss.summary ? `<p class="row-summary">${escapeHtml(iss.summary)}</p>` : ""}
    ${
      readOnly || iss.state !== "open"
        ? ""
        : `<div class="row-actions">
            <form method="post" action="${base}/prs/action" class="inline-form">
              <input type="hidden" name="repo" value="${escapeHtml(iss.repo)}" />
              <input type="hidden" name="issue_number" value="${iss.number}" />
              <input type="hidden" name="return_to" value="${base}/prs?tab=issues" />
              <button class="btn primary sm" type="submit" name="action" value="analyze_issue">Analyze &amp; propose options</button>
              <button class="btn sm" type="submit" name="action" value="fix_issue">Fix directly</button>
            </form>
          </div>`
    }
  </li>`;
}

// ------------------------------------------------------------------ Repos & Watchers

function renderRepoRow(r, watchers, base, { readOnly }) {
  const watcherRows = watchers.length
    ? watchers
        .map((w) => {
          const prLink = w.last_pr_url && /^https:\/\/github\.com\//.test(String(w.last_pr_url)) ? w.last_pr_url : "";
          const stTone = w.last_status === "pr_opened" || w.last_status === "up_to_date" ? "ok" : w.last_status === "error" ? "err" : "muted";
          return `<div class="watcher-item">
            <div>
              <strong>${escapeHtml(w.name)}</strong>
              <div class="row-meta">
                ${badge(w.schedule, "info")}
                ${w.auto_merge ? badge("auto-merge", "ok") : badge("manual merge", "muted")}
                ${badge(w.last_status || "idle", stTone)}
                ${w.last_run_at ? `<span>Last run ${escapeHtml(shortDate(w.last_run_at))}</span>` : `<span>Never run</span>`}
                ${prLink ? `<a class="mono" href="${escapeHtml(prLink)}" target="_blank" rel="noopener">PR #${w.last_pr_number}</a>` : ""}
              </div>
              <p class="row-summary">${escapeHtml(w.last_summary || w.prompt)}</p>
            </div>
            ${
              readOnly
                ? ""
                : `<div class="inline-form">
                    <form method="post" action="${base}/watchers/run" class="inline-form">
                      <input type="hidden" name="watcher_id" value="${w.id}" />
                      <button class="btn sm" type="submit">${icons.play(13)}<span>Run now</span></button>
                    </form>
                    <form method="post" action="${base}/watchers/delete" class="inline-form">
                      <input type="hidden" name="watcher_id" value="${w.id}" />
                      <button class="btn sm ghost" type="submit" aria-label="Delete watcher">${icons.trash(14)}</button>
                    </form>
                  </div>`
            }
          </div>`;
        })
        .join("")
    : `<p class="page-sub">No update watchers yet. Add one to track upstream releases, read changelogs, open PRs, and auto-merge when CI passes.</p>`;

  return `<li class="list-row">
    <div class="row-top">
      <div>
        <h2 class="row-title">
          <a href="https://github.com/${escapeHtml(r.slug)}" target="_blank" rel="noopener"><span class="mono">${escapeHtml(r.slug)}</span>${icons.external(14)}</a>
        </h2>
        <div class="row-meta">
          ${r.enabled ? badge("active", "ok") : badge("paused", "muted")}
          ${r.fork_slug ? `<span>fork <span class="mono">${escapeHtml(r.fork_slug)}</span></span>` : `<span>direct push</span>`}
          ${r.base_ref ? `<span>base <span class="mono">${escapeHtml(r.base_ref)}</span></span>` : `<span>default branch</span>`}
          <span>merge: <span class="mono">${escapeHtml(r.auto_merge_method || "rebase")}</span></span>
        </div>
      </div>
      ${
        readOnly
          ? ""
          : `<form method="post" action="${base}/repos/delete" onsubmit="return confirm('Remove ${escapeHtml(r.slug)} from Autofix?');">
              <input type="hidden" name="slug" value="${escapeHtml(r.slug)}" />
              <button class="btn sm ghost" type="submit" aria-label="Remove repository">${icons.trash(15)}</button>
            </form>`
      }
    </div>

    ${
      readOnly
        ? ""
        : `<form method="post" action="${base}/repos/add">
            <input type="hidden" name="slug" value="${escapeHtml(r.slug)}" />
            <input type="hidden" name="fork_slug" value="${escapeHtml(r.fork_slug || "")}" />
            <input type="hidden" name="base_ref" value="${escapeHtml(r.base_ref || "")}" />
            <input type="hidden" name="custom_instructions" value="${escapeHtml(r.custom_instructions || "")}" />
            <div class="toggle-grid">
              <label class="toggle"><input type="checkbox" name="enabled" value="1"${r.enabled ? " checked" : ""} /> Active</label>
              <label class="toggle"><input type="checkbox" name="pr_review" value="1"${r.pr_review ? " checked" : ""} /> PR review</label>
              <label class="toggle"><input type="checkbox" name="pr_autofix" value="1"${r.pr_autofix ? " checked" : ""} /> PR autofix</label>
              <label class="toggle"><input type="checkbox" name="issue_autopilot" value="1"${r.issue_autopilot ? " checked" : ""} /> Issue autopilot</label>
              <label class="toggle"><input type="checkbox" name="auto_merge_bot" value="1"${r.auto_merge_bot ? " checked" : ""} /> Auto-merge bot PRs</label>
              <label class="toggle"><input type="checkbox" name="auto_merge_human" value="1"${r.auto_merge_human ? " checked" : ""} /> Auto-merge trusted PRs</label>
              <select name="auto_merge_method" aria-label="Merge method" style="width:auto;min-height:30px;padding:0.2rem 0.5rem">
                <option value="rebase"${r.auto_merge_method === "rebase" ? " selected" : ""}>rebase</option>
                <option value="squash"${r.auto_merge_method === "squash" ? " selected" : ""}>squash</option>
                <option value="merge"${r.auto_merge_method === "merge" ? " selected" : ""}>merge</option>
              </select>
              <button class="btn sm" type="submit">Save</button>
            </div>
          </form>`
    }

    <div class="watchers-box">
      <div class="watchers-head">
        <span>${icons.clock(14)} Update Watchers (${watchers.length})</span>
      </div>
      ${watcherRows}
      ${
        readOnly
          ? ""
          : `<details class="disclosure">
              <summary><span>${icons.plus(14)} Add update watcher for ${escapeHtml(r.slug)}</span><span>Expand</span></summary>
              <div class="disclosure-body">
                <form method="post" action="${base}/watchers/add" class="form-grid">
                  <input type="hidden" name="repo_slug" value="${escapeHtml(r.slug)}" />
                  <div class="field">
                    <label>Watcher name</label>
                    <input type="text" name="name" required placeholder="e.g. Track upstream releases" maxlength="120" />
                  </div>
                  <div class="field">
                    <label>Schedule</label>
                    <select name="schedule">
                      <option value="daily">Daily</option>
                      <option value="weekly">Weekly</option>
                      <option value="manual">Manual only</option>
                    </select>
                  </div>
                  <div class="field full">
                    <label>Maintainer instructions</label>
                    <textarea name="prompt" required placeholder="Check latest upstream release, read changelog for breaking changes, update package/hashes/configs, run tests, and open a PR."></textarea>
                  </div>
                  <div class="field full">
                    <label class="toggle"><input type="checkbox" name="auto_merge" value="1" checked /> Auto-merge update PR once CI passes (requires Auto-merge bot PRs on this repo)</label>
                  </div>
                  <div class="field actions">
                    <button class="btn primary sm" type="submit">Add watcher</button>
                  </div>
                </form>
              </div>
            </details>`
      }
    </div>
  </li>`;
}

// ------------------------------------------------------------------ Router

export function registerPrDashboardRoutes(router, { readOnly = false, refuseMutations, wantsJson }) {
  // ---- 1. Inbox ----
  router.get("/inbox", (req, res) => {
    safeIngest();
    const base = req.adminBase;
    const repos = ensureReposSeeded();
    const showAll = req.query.show === "all";
    const decisions = listDecisions({ status: showAll ? "all" : "pending", limit: 100 });
    const pendingCount = countPendingDecisions();

    const body = `
      ${readOnlyAlert(readOnly)}
      ${syncStatusBanner()}
      ${flashBanner(req.query)}
      <div class="page-header">
        <div>
          <h1>Inbox ${pendingCount ? `<span class="count-pill">${pendingCount}</span>` : ""}</h1>
          <p class="page-sub">Deep-analyzed issues and feature requests with repair options. Pick your favorite option to implement and auto-merge.</p>
        </div>
        <div class="header-actions">
          <a class="btn sm" href="${base}/inbox${showAll ? "" : "?show=all"}">${showAll ? "Pending only" : "History"}</a>
          ${
            readOnly
              ? ""
              : `<form method="post" action="${base}/prs/action" class="inline-form">
                  <input type="hidden" name="action" value="sync" />
                  <input type="hidden" name="return_to" value="${base}/inbox" />
                  <button class="btn primary sm" type="submit">${icons.refresh(14)}<span>Sync now</span></button>
                </form>`
          }
        </div>
      </div>

      ${
        readOnly || !repos.length
          ? ""
          : `<details class="disclosure" style="margin:0 0 1rem">
              <summary><span>${icons.plus(14)} New bug report or feature request</span><span>Expand</span></summary>
              <div class="disclosure-body">
                <form method="post" action="${base}/inbox/request" class="form-grid">
                  <div class="field">
                    <label>Repository</label>
                    <select name="repo">
                      ${repos.map((r) => `<option value="${escapeHtml(r.slug)}"${r.slug.toLowerCase().endsWith("/neo") ? " selected" : ""}>${escapeHtml(r.slug)}</option>`).join("")}
                    </select>
                  </div>
                  <div class="field">
                    <label>Type</label>
                    <select name="type">
                      <option value="feature">Feature request</option>
                      <option value="bug">Bug report</option>
                    </select>
                  </div>
                  <div class="field full">
                    <label>Title</label>
                    <input type="text" name="title" required maxlength="140" placeholder="Short summary of the bug or feature" />
                  </div>
                  <div class="field full">
                    <label>Details</label>
                    <textarea name="body" required maxlength="6000" placeholder="Describe what you want or what broke. Hermes will deeply inspect the codebase and bring back a 2-sentence summary plus concrete options."></textarea>
                  </div>
                  <div class="field actions">
                    <button class="btn primary sm" type="submit">Analyze &amp; propose options</button>
                  </div>
                </form>
              </div>
            </details>`
      }

      <section class="panel">
        ${
          decisions.length
            ? `<ul class="list">${decisions.map((d) => renderDecisionRow(d, base, { readOnly, repos })).join("")}</ul>`
            : `<div class="empty-state">
                <div class="empty-icon">${icons.check(22)}</div>
                <h2>Inbox clear</h2>
                <p>No approvals waiting. New PRs or issues from first-time authors, incoming reports, and Hermes questions will appear here and alert your phone.</p>
                <div class="row-actions">
                  <a class="btn sm" href="${base}/repos">Manage repos</a>
                  <a class="btn sm" href="${base}/notifications">Set up phone push</a>
                </div>
              </div>`
        }
      </section>
    `;

    res.type("html").send(
      pwaLayout({
        title: "Inbox",
        basePath: base,
        readOnly,
        activeNav: "inbox",
        pendingCount,
        body,
      }),
    );
  });

  router.post("/inbox/request", (req, res) => {
    const base = req.adminBase;
    if (refuseMutations(res, base)) return;
    const repos = ensureReposSeeded();
    const repo = String(req.body?.repo || "").trim() || repos[0]?.slug || "";
    const type = req.body?.type === "bug" ? "bug" : "feature";
    const title = String(req.body?.title || "").replace(/\s+/g, " ").trim().slice(0, 140);
    const body = String(req.body?.body || "").trim().slice(0, 6000);
    if (!repo || !title || !body) {
      return res.redirect(303, `${base}/inbox?err=${encodeURIComponent("Repository, title, and details are required")}`);
    }
    try {
      const inc = createRequestIncident({
        source: "admin",
        title,
        requestType: type,
        body,
        logsExcerpt: body,
        targetRepo: repo,
      });
      const recent = listDecisions({ status: "all", limit: 15 })
        .filter((d) => d.status === "pending" || d.status === "resolved")
        .slice(0, 12)
        .map((d) => ({
          id: d.id,
          status: d.status,
          repo: d.repo || "",
          title: String(d.title || "").slice(0, 120),
          summary: String(d.summary || "").slice(0, 220),
        }));
      enqueuePrAssistJob({
        repo,
        action: "analyze_report",
        approved: true,
        payload: {
          incident_id: inc.id,
          source: "admin",
          request_type: type,
          unit: "",
          severity: "info",
          title,
          report_body: body,
          available_repos: repos.map((r) => r.slug),
          recent_decisions: recent,
        },
      });
      addIncidentEvent(inc.id, "analysis_enqueued", `Deep analysis queued on ${repo} (admin ${type} request)`, { repo });
      return res.redirect(303, `${base}/inbox?msg=${encodeURIComponent(`Queued deep analysis on ${repo}. Options will appear here shortly.`)}`);
    } catch (err) {
      return res.redirect(303, `${base}/inbox?err=${encodeURIComponent(err.message)}`);
    }
  });

  router.post("/decisions/:id/resolve", (req, res) => {
    const base = req.adminBase;
    if (refuseMutations(res, base)) return;
    const id = Number(req.params.id);
    const decision = getDecision(id);
    if (!decision) return res.status(404).send("Decision not found");
    const choice = String(req.body?.choice || "").trim();
    const note = String(req.body?.note || "").trim();
    const targetRepo = String(req.body?.target_repo || decision.repo || "").trim();
    if (!choice) return res.redirect(303, `${base}/inbox?err=${encodeURIComponent("Pick an action")}`);

    const payload = parseJson(decision.payload_json, {});
    const isDismiss = choice === "ignore" || choice === "dismiss";
    resolveDecision(id, { choice, note, status: isDismiss ? "dismissed" : "resolved" });

    let msg = `Decision #${id} resolved (${choice}).`;
    try {
      if (choice === "trust_and_run" && payload.author_login) {
        addTrustedAuthor(payload.author_login, { github_id: payload.author_id || null, added_by: "inbox" });
        syncTrustedAuthorsFile(listTrustedAuthors());
        if (decision.repo && decision.pr_number) {
          enqueuePrAssistJob({
            repo: decision.repo,
            pr_number: decision.pr_number,
            action: "review_and_fix",
            head_sha: payload.head_sha || "",
            decision_id: id,
            choice,
            note,
            approved: true,
          });
        }
        msg = `Trusted @${payload.author_login} and queued PR checks for ${decision.repo}#${decision.pr_number}.`;
      } else if (choice === "run_once" && decision.repo && decision.pr_number) {
        enqueuePrAssistJob({
          repo: decision.repo,
          pr_number: decision.pr_number,
          action: "review_and_fix",
          head_sha: payload.head_sha || "",
          decision_id: id,
          choice,
          note,
          approved: true,
        });
        msg = `Queued one-time review & autofix for ${decision.repo}#${decision.pr_number}.`;
      } else if (choice === "trust_and_fix_issue" && payload.author_login) {
        addTrustedAuthor(payload.author_login, { github_id: payload.author_id || null, added_by: "inbox" });
        syncTrustedAuthorsFile(listTrustedAuthors());
        enqueuePrAssistJob({
          repo: decision.repo || payload.repo,
          issue_number: payload.issue_number || decision.pr_number,
          action: "analyze_issue",
          decision_id: id,
          choice,
          note,
          approved: true,
        });
        msg = `Trusted @${payload.author_login} and queued deep analysis for ${decision.repo}#${payload.issue_number || decision.pr_number}.`;
      } else if (choice === "fix_issue_once") {
        enqueuePrAssistJob({
          repo: decision.repo || payload.repo,
          issue_number: payload.issue_number || decision.pr_number,
          action: "analyze_issue",
          decision_id: id,
          choice,
          note,
          approved: true,
        });
        msg = `Queued deep analysis for ${decision.repo}#${payload.issue_number || decision.pr_number}.`;
      } else if (!isDismiss && (decision.kind === "report_options" || decision.kind === "issue_options")) {
        const chosenRepo = targetRepo || decision.repo || payload.repo || payload.default_repo;
        if (!chosenRepo) throw new Error("Add a repository under Repos first.");
        const repairOptions = Array.isArray(payload.repair_options) ? payload.repair_options : [];
        const chosenOpt = repairOptions.find((o) => o.id === choice) || { id: choice, label: choice, description: "", plan: "" };
        enqueuePrAssistJob({
          repo: chosenRepo,
          issue_number: payload.issue_number || (decision.kind === "issue_options" ? decision.pr_number : null),
          action: "implement_option",
          decision_id: id,
          choice,
          note,
          approved: true,
          payload: {
            incident_id: payload.incident_id || decision.incident_id || null,
            issue_number: payload.issue_number || (decision.kind === "issue_options" ? decision.pr_number : null),
            repo: chosenRepo,
            issue_title: payload.issue_title || decision.title,
            issue_body: payload.issue_body || decision.summary,
            analysis_summary: payload.analysis_summary || decision.summary,
            chosen_option: chosenOpt,
            auto_merge: true,
          },
        });
        msg = `Selected "${chosenOpt.label}" — implementing on ${chosenRepo} and auto-merging once CI passes.`;
      } else if (choice === "create_issue_and_fix") {
        if (!targetRepo) throw new Error("Add a repository under Repos first.");
        enqueuePrAssistJob({
          repo: targetRepo,
          action: "create_issue_and_fix",
          decision_id: id,
          choice,
          note,
          approved: true,
          payload: {
            incident_id: payload.incident_id || decision.incident_id || null,
            issue_title: payload.issue_title || decision.title,
            issue_body: payload.issue_body || decision.summary,
          },
        });
        msg = `Queued GitHub issue creation & fix PR on ${targetRepo}.`;
      } else if (!isDismiss && decision.repo && decision.pr_number) {
        enqueuePrAssistJob({
          repo: decision.repo,
          pr_number: decision.pr_number,
          action: "decision_followup",
          head_sha: payload.head_sha || "",
          decision_id: id,
          choice,
          note,
          approved: true,
        });
        msg = `Queued follow-up on ${decision.repo}#${decision.pr_number}.`;
      }
    } catch (err) {
      return res.redirect(303, `${base}/inbox?err=${encodeURIComponent(`Decision saved, but enqueue failed: ${err.message}`)}`);
    }

    if (wantsJson(req)) return res.json({ ok: true, message: msg });
    return res.redirect(303, `${base}/inbox?msg=${encodeURIComponent(msg)}`);
  });

  // ---- 2. Activity (PRs & Issues) ----
  router.get("/prs", (req, res) => {
    safeIngest();
    const base = req.adminBase;
    ensureReposSeeded();
    const tab = req.query.tab === "issues" ? "issues" : "prs";
    const showAll = req.query.state === "all";
    const prs = listPullRequests({ state: showAll ? "all" : "open", limit: 100 });
    const issues = listGithubIssues({ state: showAll ? "all" : "open", limit: 100 });
    const pendingCount = countPendingDecisions();
    const trustedSet = effectiveTrustedAuthorSet();

    const listHtml =
      tab === "issues"
        ? issues.length
          ? `<ul class="list">${issues.map((i) => renderIssueRow(i, base, { readOnly, trustedSet })).join("")}</ul>`
          : `<div class="empty-state">
              <div class="empty-icon">${icons.issue(22)}</div>
              <h2>No open issues synced</h2>
              <p>Open issues on repos with Issue autopilot enabled appear here.</p>
            </div>`
        : prs.length
          ? `<ul class="list">${prs.map((p) => renderPrRow(p, base, { readOnly, trustedSet })).join("")}</ul>`
          : `<div class="empty-state">
              <div class="empty-icon">${icons.pr(22)}</div>
              <h2>No open pull requests</h2>
              <p>Click <strong>Sync now</strong> or add repositories under <a href="${base}/repos">Repos</a>.</p>
            </div>`;

    const body = `
      ${readOnlyAlert(readOnly)}
      ${syncStatusBanner()}
      ${flashBanner(req.query)}
      <div class="page-header">
        <div>
          <h1>Activity</h1>
          <p class="page-sub">Pull requests, CI checks, AI reviews, and tracked issues across all configured repositories.</p>
        </div>
        <div class="header-actions">
          <div class="segmented" role="tablist">
            <a href="${base}/prs?tab=prs${showAll ? "&state=all" : ""}" class="${tab === "prs" ? "active" : ""}">Pull Requests <span class="num">${prs.length}</span></a>
            <a href="${base}/prs?tab=issues${showAll ? "&state=all" : ""}" class="${tab === "issues" ? "active" : ""}">Issues <span class="num">${issues.length}</span></a>
          </div>
          <a class="btn sm" href="${base}/prs?tab=${tab}${showAll ? "" : "&state=all"}">${showAll ? "Open only" : "Include closed"}</a>
          ${
            readOnly
              ? ""
              : `<form method="post" action="${base}/prs/action" class="inline-form">
                  <input type="hidden" name="action" value="sync" />
                  <input type="hidden" name="return_to" value="${base}/prs?tab=${tab}" />
                  <button class="btn primary sm" type="submit">${icons.refresh(14)}<span>Sync</span></button>
                </form>`
          }
        </div>
      </div>

      <section class="panel">${listHtml}</section>
    `;

    res.type("html").send(
      pwaLayout({
        title: "Activity",
        basePath: base,
        readOnly,
        activeNav: "prs",
        pendingCount,
        body,
      }),
    );
  });

  router.post("/prs/action", (req, res) => {
    const base = req.adminBase;
    if (refuseMutations(res, base)) return;
    const action = String(req.body?.action || "sync").trim();
    const repo = String(req.body?.repo || "").trim();
    const prNumber = req.body?.pr_number ? Number(req.body.pr_number) : null;
    const issueNumber = req.body?.issue_number ? Number(req.body.issue_number) : null;
    const headSha = String(req.body?.head_sha || "").trim();
    const returnTo = String(req.body?.return_to || `${base}/prs`);
    const safeReturn = returnTo.startsWith(base) ? returnTo : `${base}/prs`;
    if (!["sync", "review", "autofix", "review_and_fix", "merge_pr", "fix_issue", "analyze_issue"].includes(action)) {
      return res.redirect(303, `${safeReturn}?err=${encodeURIComponent("Unknown action")}`);
    }
    try {
      const pr = repo && prNumber ? getPullRequest(repo, prNumber) : null;
      enqueuePrAssistJob({
        repo,
        pr_number: prNumber,
        issue_number: issueNumber,
        action,
        head_sha: headSha || pr?.head_sha || "",
        approved: action !== "sync",
      });
      const label =
        action === "sync"
          ? "Sync queued"
          : action === "merge_pr"
            ? `Queued merge for ${repo}#${prNumber}`
            : action === "analyze_issue"
              ? `Queued deep analysis for ${repo}#${issueNumber}`
              : action === "fix_issue"
                ? `Queued fix PR for ${repo}#${issueNumber}`
                : `Queued ${action} for ${repo}#${prNumber}`;
      if (wantsJson(req)) return res.json({ ok: true, message: label });
      const sep = safeReturn.includes("?") ? "&" : "?";
      return res.redirect(303, `${safeReturn}${sep}msg=${encodeURIComponent(label)}`);
    } catch (err) {
      if (wantsJson(req)) return res.status(400).json({ ok: false, error: err.message });
      const sep = safeReturn.includes("?") ? "&" : "?";
      return res.redirect(303, `${safeReturn}${sep}err=${encodeURIComponent(err.message)}`);
    }
  });

  // ---- 3. Repositories & Update Watchers ----
  router.get("/repos", (req, res) => {
    safeIngest();
    const base = req.adminBase;
    const repos = ensureReposSeeded();
    const allWatchers = listWatchers();
    const watchersByRepo = new Map();
    for (const w of allWatchers) {
      const k = w.repo_slug.toLowerCase();
      if (!watchersByRepo.has(k)) watchersByRepo.set(k, []);
      watchersByRepo.get(k).push(w);
    }
    const pendingCount = countPendingDecisions();

    const addForm = readOnly
      ? ""
      : `<section class="panel">
          <div class="panel-head"><h2 class="panel-title">Add repository</h2></div>
          <div class="panel-body">
            <form method="post" action="${base}/repos/add" class="form-grid">
              <div class="field">
                <label>Repository (owner/repo)</label>
                <input type="text" name="slug" required placeholder="e.g. madebydamo/neo or NixOS/nixpkgs" pattern="[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+" />
              </div>
              <div class="field">
                <label>Fork (optional, for external repos)</label>
                <input type="text" name="fork_slug" placeholder="e.g. heimcloud/nixpkgs" />
              </div>
              <div class="field">
                <label>Base branch (optional)</label>
                <input type="text" name="base_ref" placeholder="auto-detect default branch" />
              </div>
              <div class="field">
                <label>Merge method</label>
                <select name="auto_merge_method">
                  <option value="rebase">Rebase</option>
                  <option value="squash">Squash</option>
                  <option value="merge">Merge commit</option>
                </select>
              </div>
              <div class="field full">
                <div class="toggle-grid">
                  <label class="toggle"><input type="checkbox" name="enabled" value="1" checked /> Active</label>
                  <label class="toggle"><input type="checkbox" name="pr_review" value="1" checked /> PR review</label>
                  <label class="toggle"><input type="checkbox" name="pr_autofix" value="1" checked /> PR autofix</label>
                  <label class="toggle"><input type="checkbox" name="issue_autopilot" value="1" checked /> Issue autopilot</label>
                  <label class="toggle"><input type="checkbox" name="auto_merge_bot" value="1" /> Auto-merge bot update PRs when CI passes</label>
                </div>
              </div>
              <div class="field actions">
                <button class="btn primary sm" type="submit">${icons.plus(14)}<span>Add repository</span></button>
              </div>
            </form>
          </div>
        </section>`;

    const body = `
      ${readOnlyAlert(readOnly)}
      ${syncStatusBanner()}
      ${flashBanner(req.query)}
      <div class="page-header">
        <div>
          <h1>Repositories</h1>
          <p class="page-sub">Connect any GitHub repository and schedule automated update watchers with zero Nix rebuilds.</p>
        </div>
      </div>

      ${addForm}

      <section class="panel">
        <div class="panel-head"><h2 class="panel-title">Connected Repositories (${repos.length})</h2></div>
        ${
          repos.length
            ? `<ul class="list">${repos
                .map((r) => renderRepoRow(r, watchersByRepo.get(r.slug.toLowerCase()) || [], base, { readOnly }))
                .join("")}</ul>`
            : `<div class="empty-state">
                <div class="empty-icon">${icons.repo(22)}</div>
                <h2>No repositories connected</h2>
                <p>Add any GitHub repository above to enable PR reviews, issue autopilot, and automated changelog update PRs.</p>
              </div>`
        }
      </section>
    `;

    res.type("html").send(
      pwaLayout({
        title: "Repositories",
        basePath: base,
        readOnly,
        activeNav: "repos",
        pendingCount,
        body,
      }),
    );
  });

  router.post("/repos/add", (req, res) => {
    const base = req.adminBase;
    if (refuseMutations(res, base)) return;
    try {
      const b = req.body || {};
      const saved = upsertRepository({
        slug: b.slug,
        fork_slug: b.fork_slug || null,
        base_ref: b.base_ref || null,
        enabled: b.enabled === "1" || b.enabled === "true" || b.enabled === true,
        pr_review: b.pr_review === "1" || b.pr_review === "true" || b.pr_review === true,
        pr_autofix: b.pr_autofix === "1" || b.pr_autofix === "true" || b.pr_autofix === true,
        issue_autopilot: b.issue_autopilot === "1" || b.issue_autopilot === "true" || b.issue_autopilot === true,
        auto_merge_bot: b.auto_merge_bot === "1" || b.auto_merge_bot === "true" || b.auto_merge_bot === true,
        auto_merge_human: b.auto_merge_human === "1" || b.auto_merge_human === "true" || b.auto_merge_human === true,
        auto_merge_method: b.auto_merge_method || "rebase",
        custom_instructions: b.custom_instructions || "",
      });
      syncReposFile(listRepositories());
      return res.redirect(303, `${base}/repos?msg=${encodeURIComponent(`Saved ${saved.slug}`)}`);
    } catch (err) {
      return res.redirect(303, `${base}/repos?err=${encodeURIComponent(err.message)}`);
    }
  });

  router.post("/repos/delete", (req, res) => {
    const base = req.adminBase;
    if (refuseMutations(res, base)) return;
    const slug = String(req.body?.slug || "").trim();
    if (slug) {
      deleteRepository(slug);
      syncReposFile(listRepositories());
      syncWatchersFile(listWatchers());
    }
    return res.redirect(303, `${base}/repos?msg=${encodeURIComponent(`Removed ${slug}`)}`);
  });

  router.post("/watchers/add", (req, res) => {
    const base = req.adminBase;
    if (refuseMutations(res, base)) return;
    try {
      const b = req.body || {};
      const w = createWatcher({
        repo_slug: b.repo_slug,
        name: b.name,
        schedule: b.schedule || "daily",
        prompt: b.prompt,
        auto_merge: b.auto_merge === "1" || b.auto_merge === "true" || b.auto_merge === true,
      });
      syncWatchersFile(listWatchers());
      return res.redirect(303, `${base}/repos?msg=${encodeURIComponent(`Added watcher "${w.name}"`)}`);
    } catch (err) {
      return res.redirect(303, `${base}/repos?err=${encodeURIComponent(err.message)}`);
    }
  });

  router.post("/watchers/run", (req, res) => {
    const base = req.adminBase;
    if (refuseMutations(res, base)) return;
    try {
      const wid = Number(req.body?.watcher_id);
      if (!Number.isInteger(wid) || wid < 1) throw new Error("Invalid watcher id");
      syncWatchersFile(listWatchers());
      enqueuePrAssistJob({ action: "run_watcher", watcher_id: wid, approved: true });
      return res.redirect(303, `${base}/repos?msg=${encodeURIComponent(`Queued watcher #${wid}`)}`);
    } catch (err) {
      return res.redirect(303, `${base}/repos?err=${encodeURIComponent(err.message)}`);
    }
  });

  router.post("/watchers/delete", (req, res) => {
    const base = req.adminBase;
    if (refuseMutations(res, base)) return;
    const wid = Number(req.body?.watcher_id);
    if (Number.isInteger(wid) && wid > 0) {
      deleteWatcher(wid);
      syncWatchersFile(listWatchers());
    }
    return res.redirect(303, `${base}/repos?msg=${encodeURIComponent("Watcher removed")}`);
  });

  // ---- 4. Phone Alerts & Trusted Authors ----
  router.post("/trusted-authors/add", (req, res) => {
    const base = req.adminBase;
    if (refuseMutations(res, base)) return;
    const login = String(req.body?.login || "").trim().replace(/^@/, "");
    const githubId = req.body?.github_id ? Number(req.body.github_id) : null;
    const returnTo = String(req.body?.return_to || `${base}/notifications`);
    const safeReturn = returnTo.startsWith(base) ? returnTo : `${base}/notifications`;
    if (!LOGIN_RE.test(login)) {
      return res.redirect(303, `${safeReturn}?err=${encodeURIComponent("Invalid GitHub login")}`);
    }
    addTrustedAuthor(login, { github_id: Number.isInteger(githubId) && githubId > 0 ? githubId : null, added_by: "admin" });
    syncTrustedAuthorsFile(listTrustedAuthors());
    return res.redirect(303, `${safeReturn}?msg=${encodeURIComponent(`Trusted @${login.toLowerCase()}`)}`);
  });

  router.post("/trusted-authors/remove", (req, res) => {
    const base = req.adminBase;
    if (refuseMutations(res, base)) return;
    const login = String(req.body?.login || "").trim().replace(/^@/, "");
    const returnTo = String(req.body?.return_to || `${base}/notifications`);
    const safeReturn = returnTo.startsWith(base) ? returnTo : `${base}/notifications`;
    if (login) {
      removeTrustedAuthor(login);
      syncTrustedAuthorsFile(listTrustedAuthors());
    }
    return res.redirect(303, `${safeReturn}?msg=${encodeURIComponent(`Removed @${login.toLowerCase()}`)}`);
  });

  router.get("/notifications", (req, res) => {
    safeIngest();
    const base = req.adminBase;
    const subs = listPushSubscriptions();
    const pendingCount = countPendingDecisions();
    const nixTrusted = configuredTrustedAuthors();
    const dbTrusted = listTrustedAuthors();

    const devicesHtml = subs.length
      ? `<ul class="list">${subs
          .map(
            (s) => `<li class="list-row">
              <div class="row-top">
                <div>
                  <strong>${escapeHtml(s.label || "Browser device")}</strong>
                  <div class="row-meta">
                    <span class="mono">${escapeHtml(s.endpoint.slice(0, 56))}…</span>
                    ${s.last_sent_at ? `<span>Last push ${escapeHtml(shortDate(s.last_sent_at))}</span>` : ""}
                    ${s.last_error ? badge(s.last_error, "err") : ""}
                  </div>
                </div>
                ${
                  readOnly
                    ? ""
                    : `<form method="post" action="${base}/notifications/subscriptions/${s.id}/delete">
                        <button class="btn sm ghost" type="submit" aria-label="Remove device">${icons.trash(15)}</button>
                      </form>`
                }
              </div>
            </li>`,
          )
          .join("")}</ul>`
      : `<div class="panel-body"><p class="page-sub">No devices subscribed yet. Tap <strong>Enable push on this device</strong> above after adding Autofix to your Home Screen.</p></div>`;

    const trustedRows = dbTrusted.length
      ? `<ul class="list">${dbTrusted
          .map(
            (a) => `<li class="list-row">
              <div class="row-top">
                <div class="row-meta" style="margin-top:0">
                  <strong>@${escapeHtml(a.login)}</strong>
                  ${a.github_id ? `<span class="mono">id:${a.github_id}</span>` : ""}
                  ${badge(a.added_by || "inbox", "muted")}
                </div>
                ${
                  readOnly
                    ? ""
                    : `<form method="post" action="${base}/trusted-authors/remove">
                        <input type="hidden" name="login" value="${escapeHtml(a.login)}" />
                        <button class="btn sm ghost" type="submit" aria-label="Remove @${escapeHtml(a.login)}">${icons.trash(14)}</button>
                      </form>`
                }
              </div>
            </li>`,
          )
          .join("")}</ul>`
      : `<div class="panel-body"><p class="page-sub">No trusted authors yet. When someone opens a PR or issue for the first time, tap <strong>Trust &amp; run</strong> in the Inbox.</p></div>`;

    const body = `
      ${readOnlyAlert(readOnly)}
      ${syncStatusBanner()}
      ${flashBanner(req.query)}
      <div class="page-header">
        <div>
          <h1>Alerts &amp; Trust</h1>
          <p class="page-sub">Mobile push notifications and GitHub authors allowed to run automated checks without waiting for approval.</p>
        </div>
      </div>

      <section class="panel" data-push-panel data-admin-base="${escapeHtml(base)}">
        <div class="panel-head">
          <h2 class="panel-title">Phone Push Notifications</h2>
          <span class="badge muted" data-push-status>Checking…</span>
        </div>
        <div class="panel-body">
          <p class="page-sub" style="margin-top:0">On iPhone: tap Share → Add to Home Screen, then open Autofix from your Home Screen and enable notifications. On Android or desktop, enable directly below.</p>
          <div class="row-actions">
            <button type="button" class="btn primary sm" data-push-enable ${readOnly ? "disabled" : ""}>${icons.bell(15)}<span>Enable push on this device</span></button>
            <button type="button" class="btn sm" data-push-disable hidden ${readOnly ? "disabled" : ""}>Disable on this device</button>
            <button type="button" class="btn sm" data-push-test ${readOnly || !subs.length ? "disabled" : ""}>Send test push</button>
          </div>
        </div>
        ${devicesHtml}
      </section>

      <section class="panel">
        <div class="panel-head">
          <h2 class="panel-title">Trusted GitHub Authors (${dbTrusted.length + nixTrusted.length})</h2>
        </div>
        ${
          nixTrusted.length
            ? `<div class="panel-body" style="border-bottom:1px solid var(--border)"><div class="row-meta" style="margin-top:0"><span>Static:</span>${nixTrusted.map((l) => badge(`@${l}`, "ok")).join(" ")}</div></div>`
            : ""
        }
        ${trustedRows}
        ${
          readOnly
            ? ""
            : `<div class="panel-body" style="border-top:1px solid var(--border)">
                <form method="post" action="${base}/trusted-authors/add" class="inline-form">
                  <input type="text" name="login" placeholder="GitHub username" required pattern="[A-Za-z0-9][A-Za-z0-9-]{0,38}" />
                  <button class="btn sm" type="submit">${icons.plus(14)}<span>Add author</span></button>
                </form>
              </div>`
        }
      </section>
    `;

    res.type("html").send(
      pwaLayout({
        title: "Alerts & Trust",
        basePath: base,
        readOnly,
        activeNav: "notifications",
        pendingCount,
        body,
      }),
    );
  });

  router.post("/notifications/subscriptions/:id/delete", (req, res) => {
    const base = req.adminBase;
    if (refuseMutations(res, base)) return;
    deletePushSubscription(Number(req.params.id));
    return res.redirect(303, `${base}/notifications?msg=${encodeURIComponent("Device removed")}`);
  });

  // ---- Web Push JSON API ----
  router.get("/api/push/vapid-key", (_req, res) => {
    try {
      const keys = getOrCreateVapidKeys();
      return res.json({ ok: true, publicKey: keys.publicKey });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  router.post("/api/push/subscribe", (req, res) => {
    if (readOnly) return res.status(403).json({ ok: false, error: "read_only" });
    const sub = req.body?.subscription || req.body;
    const endpoint = String(sub?.endpoint || "").trim();
    const p256dh = String(sub?.keys?.p256dh || "").trim();
    const auth = String(sub?.keys?.auth || "").trim();
    if (!/^https:\/\//.test(endpoint) || !p256dh || !auth) {
      return res.status(400).json({ ok: false, error: "invalid_subscription" });
    }
    const saved = upsertPushSubscription({
      endpoint,
      p256dh,
      auth,
      user_agent: String(req.get("user-agent") || ""),
      label: String(req.body?.label || ""),
    });
    return res.json({ ok: true, id: saved.id });
  });

  router.post("/api/push/unsubscribe", (req, res) => {
    if (readOnly) return res.status(403).json({ ok: false, error: "read_only" });
    const endpoint = String(req.body?.endpoint || "").trim();
    if (endpoint) deletePushSubscriptionByEndpoint(endpoint);
    return res.json({ ok: true });
  });

  router.post("/api/push/test", async (_req, res) => {
    if (readOnly) return res.status(403).json({ ok: false, error: "read_only" });
    try {
      const result = await notifyAll({
        title: "Autofix push connected",
        body: "Alerts and Inbox decisions will arrive on this device.",
        url: "/admin/inbox",
        tag: "autofix-test",
      });
      return res.json({ ok: true, ...result });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });
}
