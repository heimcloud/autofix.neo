/**
 * PWA Dashboard routes:
 *  - GET  /inbox                      Pending Decisions (untrusted PR runs, Hermes questions, failures)
 *  - POST /decisions/:id/resolve      Apply a decision choice (optionally trust author + enqueue PR assist)
 *  - GET  /prs                        Pull Requests overview + manual Sync / Review / Autofix triggers
 *  - POST /prs/action                 Enqueue pr-assist job (sync, review, autofix)
 *  - POST /trusted-authors/add        Add a GitHub login to runtime whitelist + mirror to state/trusted-authors.json
 *  - POST /trusted-authors/remove     Remove a GitHub login from runtime whitelist
 *  - GET  /notifications              PWA install / Web Push setup + connected devices + Trusted Authors editor
 *  - GET  /api/push/vapid-key         Return VAPID public key (auto-generates pair if needed)
 *  - POST /api/push/subscribe         Save browser PushSubscription
 *  - POST /api/push/unsubscribe       Remove browser PushSubscription
 *  - POST /api/push/test              Send a test Web Push to all subscribed devices
 */
import fs from "node:fs";
import path from "node:path";
import { adminLayout, escapeHtml } from "./layout.js";
import {
  listDecisions,
  getDecision,
  resolveDecision,
  countPendingDecisions,
  listPullRequests,
  getPullRequest,
  listPushSubscriptions,
  upsertPushSubscription,
  deletePushSubscription,
  deletePushSubscriptionByEndpoint,
  listTrustedAuthors,
  addTrustedAuthor,
  removeTrustedAuthor,
} from "./db.js";
import { enqueuePrAssistJob, syncTrustedAuthorsFile, getDataDir } from "./queue.js";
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
  const targets = loadTargets(env);
  const fromTargets = [];
  for (const t of targets) {
    for (const login of t.trustedAuthors || []) {
      const clean = String(login).trim().toLowerCase();
      if (clean && LOGIN_RE.test(clean)) fromTargets.push(clean);
    }
  }
  return [...new Set([...fromEnv, ...fromTargets])].sort();
}

export function effectiveTrustedAuthorSet(env = process.env) {
  const set = new Set(configuredTrustedAuthors(env));
  for (const row of listTrustedAuthors()) {
    set.add(String(row.login || "").toLowerCase());
  }
  return set;
}

function statusBadge(label, tone = "muted") {
  return `<span class="badge ${tone}">${escapeHtml(label)}</span>`;
}

function checksTone(st) {
  if (st === "success") return "ok";
  if (st === "failure" || st === "error") return "err";
  if (st === "pending" || st === "in_progress") return "warn";
  return "muted";
}

function reviewTone(st) {
  if (st === "approved" || st === "reviewed") return "ok";
  if (st === "changes_requested" || st === "needs_decision") return "warn";
  if (st === "error") return "err";
  return "muted";
}

function autofixTone(st) {
  if (st === "pushed" || st === "fixed") return "ok";
  if (st === "commented" || st === "needs_decision") return "warn";
  if (st === "failed" || st === "error") return "err";
  return "muted";
}

function shortSha(sha) {
  return String(sha || "").slice(0, 7) || "—";
}

function safeIngest() {
  try {
    ingestResultsDir();
  } catch (err) {
    console.error("[pr-dashboard] ingestResultsDir", err);
  }
}

function renderSyncStatusBanner() {
  try {
    const file = path.join(getDataDir(), "state", "pr-assist-status.json");
    const st = JSON.parse(fs.readFileSync(file, "utf8"));
    const msgs = [];
    if (st?.token_error) {
      msgs.push(
        `<strong>GitHub token issue:</strong> ${escapeHtml(st.token_error)}. Public PRs still sync read-only, but commenting and pushing fixes need a valid classic PAT (<code>public_repo</code>) for the bot account in Neo → Services → Autofix → GitHub → Token.`,
      );
    }
    if (Array.isArray(st?.errors) && st.errors.length) {
      msgs.push(`<strong>PR sync errors:</strong> ${escapeHtml(st.errors.join("; "))}`);
    }
    return msgs.map((m) => `<div class="alert warn">${m}</div>`).join("");
  } catch {
    return "";
  }
}

function renderDecisionCard(d, base, { readOnly }) {
  const options = parseJson(d.options_json, []);
  const payload = parseJson(d.payload_json, {});
  const isPending = d.status === "pending";
  const prTag = d.repo && d.pr_number ? `${d.repo}#${d.pr_number}` : d.repo || (d.incident_id ? `Incident #${d.incident_id}` : d.kind);
  const prUrl = payload.html_url && /^https:\/\/github\.com\//.test(String(payload.html_url)) ? String(payload.html_url) : "";

  const defaultOptions = options.length
    ? options
    : [
        { value: "approve", label: "Approve & run", tone: "primary" },
        { value: "dismiss", label: "Dismiss", tone: "secondary" },
      ];

  const actionsHtml = !isPending
    ? `<div class="decision-resolved">
        ${statusBadge(d.status, d.status === "resolved" ? "ok" : "muted")}
        <span>Choice: <strong>${escapeHtml(d.choice || "—")}</strong></span>
        ${d.note ? `<span class="muted">· ${escapeHtml(d.note)}</span>` : ""}
        <span class="muted">· ${escapeHtml(d.resolved_at || "")}</span>
      </div>`
    : readOnly
      ? `<p class="muted">Read-only mode: decision actions disabled.</p>`
      : `<form method="post" action="${base}/decisions/${d.id}/resolve" class="decision-form">
          <div class="decision-actions">
            ${defaultOptions
              .map((opt) => {
                const cls = opt.tone === "primary" ? "btn" : opt.tone === "danger" ? "btn danger" : "btn secondary";
                return `<button class="${cls}" type="submit" name="choice" value="${escapeHtml(opt.value)}">${escapeHtml(opt.label)}</button>`;
              })
              .join("")}
          </div>
          ${
            d.kind === "pr_untrusted_run"
              ? ""
              : `<div class="decision-note-row">
                  <input type="text" name="note" placeholder="Optional instruction or note for Hermes…" maxlength="1000" />
                </div>`
          }
        </form>`;

  return `<article class="pwa-card decision-card ${isPending ? "is-pending" : "is-done"}">
    <div class="pwa-card-head">
      <div class="pwa-card-meta">
        ${statusBadge(d.kind.replace(/_/g, " "), isPending ? "warn" : "muted")}
        <span class="mono">${escapeHtml(prTag)}</span>
        ${payload.author_login ? `<span class="muted">by @${escapeHtml(payload.author_login)}</span>` : ""}
      </div>
      <span class="muted small">${escapeHtml(d.created_at || "")}</span>
    </div>
    <h2 class="pwa-card-title">${escapeHtml(d.title)}</h2>
    ${d.summary ? `<p class="pwa-card-body">${escapeHtml(d.summary)}</p>` : ""}
    ${prUrl ? `<p class="small"><a href="${escapeHtml(prUrl)}" target="_blank" rel="noopener">Open on GitHub ↗</a></p>` : ""}
    ${actionsHtml}
  </article>`;
}

function renderPrCard(pr, base, { readOnly, trustedSet }) {
  const checks = parseJson(pr.checks_json, []);
  const labels = parseJson(pr.labels_json, []);
  const isTrusted = Boolean(pr.trusted) || trustedSet.has(String(pr.author_login || "").toLowerCase());
  const prUrl = pr.html_url && /^https:\/\/github\.com\//.test(String(pr.html_url)) ? pr.html_url : "";
  const failingChecks = checks.filter((c) => ["failure", "timed_out", "cancelled", "action_required"].includes(String(c.conclusion || "")));

  const checksHtml = checks.length
    ? `<div class="check-pills">${checks
        .slice(0, 12)
        .map((c) => {
          const conclusion = c.conclusion || c.status || "pending";
          const tone = conclusion === "success" ? "ok" : ["failure", "timed_out", "action_required"].includes(conclusion) ? "err" : "warn";
          return `<span class="check-pill ${tone}" title="${escapeHtml(c.name + ": " + conclusion)}">${escapeHtml(c.name)}</span>`;
        })
        .join("")}</div>`
    : `<span class="muted small">No check runs reported yet</span>`;

  const actionsHtml = readOnly
    ? ""
    : `<div class="pr-actions">
        <form method="post" action="${base}/prs/action" class="inline-form">
          <input type="hidden" name="repo" value="${escapeHtml(pr.repo)}" />
          <input type="hidden" name="pr_number" value="${pr.number}" />
          <input type="hidden" name="head_sha" value="${escapeHtml(pr.head_sha)}" />
          <button class="btn secondary small" type="submit" name="action" value="review">Run AI review</button>
          <button class="btn small" type="submit" name="action" value="autofix">Run autofix</button>
        </form>
        ${
          !isTrusted && pr.author_login
            ? `<form method="post" action="${base}/trusted-authors/add" class="inline-form">
                <input type="hidden" name="login" value="${escapeHtml(pr.author_login)}" />
                <input type="hidden" name="github_id" value="${pr.author_id || ""}" />
                <input type="hidden" name="return_to" value="${base}/prs" />
                <button class="btn secondary small" type="submit">Trust @${escapeHtml(pr.author_login)}</button>
              </form>`
            : ""
        }
      </div>`;

  return `<article class="pwa-card pr-card">
    <div class="pwa-card-head">
      <div class="pwa-card-meta">
        <span class="mono strong">${escapeHtml(pr.repo)}#${pr.number}</span>
        ${pr.draft ? statusBadge("draft", "muted") : statusBadge(pr.state, pr.state === "open" ? "ok" : "muted")}
        ${isTrusted ? statusBadge("trusted", "ok") : statusBadge("untrusted", "warn")}
        ${statusBadge(`checks: ${pr.checks_status}`, checksTone(pr.checks_status))}
        ${pr.review_status && pr.review_status !== "none" ? statusBadge(`review: ${pr.review_status}`, reviewTone(pr.review_status)) : ""}
        ${pr.autofix_status && pr.autofix_status !== "none" ? statusBadge(`autofix: ${pr.autofix_status} (${pr.autofix_attempts})`, autofixTone(pr.autofix_status)) : ""}
      </div>
      <span class="mono muted small">${escapeHtml(shortSha(pr.head_sha))}</span>
    </div>
    <h2 class="pwa-card-title">
      ${prUrl ? `<a href="${escapeHtml(prUrl)}" target="_blank" rel="noopener">${escapeHtml(pr.title || "(untitled)")}</a>` : escapeHtml(pr.title || "(untitled)")}
    </h2>
    <p class="small muted">
      Author: <strong>@${escapeHtml(pr.author_login || "unknown")}</strong>
      · <code>${escapeHtml(pr.head_ref || "?")}</code> → <code>${escapeHtml(pr.base_ref || "?")}</code>
      ${pr.maintainer_can_modify ? "· maintainer push allowed" : "· comment-only (push disabled)"}
      ${labels.length ? `· labels: ${labels.map((l) => escapeHtml(l)).join(", ")}` : ""}
    </p>
    ${checksHtml}
    ${failingChecks.length ? `<p class="small err-text">Failing: ${failingChecks.map((c) => escapeHtml(c.name)).join(", ")}</p>` : ""}
    ${
      pr.review_summary
        ? `<details class="pr-details"><summary>AI Review (${escapeHtml(shortSha(pr.review_sha || pr.head_sha))})</summary><pre class="pr-pre">${escapeHtml(pr.review_summary)}</pre></details>`
        : ""
    }
    ${
      pr.autofix_summary
        ? `<details class="pr-details"><summary>Autofix (${escapeHtml(pr.autofix_status)})</summary><pre class="pr-pre">${escapeHtml(pr.autofix_summary)}</pre></details>`
        : ""
    }
    ${actionsHtml}
  </article>`;
}

export function registerPrDashboardRoutes(router, { readOnly = false, flash, readOnlyBanner, refuseMutations, wantsJson }) {
  // ---- Inbox / Decisions ----
  router.get("/inbox", (req, res) => {
    safeIngest();
    const base = req.adminBase;
    const showAll = req.query.show === "all";
    const decisions = listDecisions({ status: showAll ? "all" : "pending", limit: 100 });
    const pendingCount = countPendingDecisions();

    const body = `
      <div class="pwa-page">
        ${readOnlyBanner()}
        ${renderSyncStatusBanner()}
        ${flash(req.query)}
        <div class="pwa-toolbar">
          <div>
            <h1>Decisions Inbox ${pendingCount ? `<span class="nav-pill">${pendingCount}</span>` : ""}</h1>
            <p class="muted small">Approvals for untrusted PRs and questions Hermes raised in the background.</p>
          </div>
          <div class="pwa-toolbar-actions">
            <a class="btn secondary small" href="${base}/inbox${showAll ? "" : "?show=all"}">${showAll ? "Pending only" : "Show history"}</a>
            ${
              readOnly
                ? ""
                : `<form method="post" action="${base}/prs/action" class="inline-form">
                    <input type="hidden" name="action" value="sync" />
                    <input type="hidden" name="return_to" value="${base}/inbox" />
                    <button class="btn small" type="submit">Sync PRs now</button>
                  </form>`
            }
          </div>
        </div>
        ${
          decisions.length
            ? `<div class="pwa-stack">${decisions.map((d) => renderDecisionCard(d, base, { readOnly })).join("")}</div>`
            : `<div class="pwa-empty">
                <h2>All clear</h2>
                <p class="muted">No pending decisions right now. When an untrusted PR opens or Hermes needs your call, it lands here and pings your phone.</p>
                <p><a class="btn secondary small" href="${base}/prs">View Pull Requests</a> <a class="btn secondary small" href="${base}/notifications">Phone Alerts</a></p>
              </div>`
        }
      </div>
    `;

    res.type("html").send(
      adminLayout({
        title: "Inbox",
        basePath: base,
        readOnly,
        wide: true,
        activeNav: "inbox",
        pendingCount,
        body,
      }),
    );
  });

  router.post("/decisions/:id/resolve", (req, res) => {
    const base = req.adminBase;
    if (refuseMutations(res, base)) return;
    const id = Number(req.params.id);
    const decision = getDecision(id);
    if (!decision) return res.status(404).send("Decision not found");
    const choice = String(req.body?.choice || "").trim();
    const note = String(req.body?.note || "").trim();
    if (!choice) return res.redirect(303, `${base}/inbox?err=${encodeURIComponent("Pick an action")}`);

    const payload = parseJson(decision.payload_json, {});
    const isDismiss = choice === "ignore" || choice === "dismiss";
    resolveDecision(id, { choice, note, status: isDismiss ? "dismissed" : "resolved" });

    let msg = `Decision #${id} recorded (${choice}).`;
    try {
      if (choice === "trust_and_run" && payload.author_login) {
        addTrustedAuthor(payload.author_login, {
          github_id: payload.author_id || null,
          added_by: "decision",
        });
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
        msg = `Trusted @${payload.author_login} and queued PR assist for ${decision.repo}#${decision.pr_number}.`;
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
        msg = `Queued Hermes follow-up on ${decision.repo}#${decision.pr_number} (${choice}).`;
      }
    } catch (err) {
      return res.redirect(303, `${base}/inbox?err=${encodeURIComponent(`Decision saved, but enqueue failed: ${err.message}`)}`);
    }

    if (wantsJson(req)) return res.json({ ok: true, message: msg });
    return res.redirect(303, `${base}/inbox?msg=${encodeURIComponent(msg)}`);
  });

  // ---- Pull Requests ----
  router.get("/prs", (req, res) => {
    safeIngest();
    const base = req.adminBase;
    const showAll = req.query.state === "all";
    const prs = listPullRequests({ state: showAll ? "all" : "open", limit: 100 });
    const pendingCount = countPendingDecisions();
    const trustedSet = effectiveTrustedAuthorSet();
    const targets = loadTargets();

    const body = `
      <div class="pwa-page">
        ${readOnlyBanner()}
        ${renderSyncStatusBanner()}
        ${flash(req.query)}
        <div class="pwa-toolbar">
          <div>
            <h1>Pull Requests</h1>
            <p class="muted small">
              Targets: ${targets.length ? targets.map((t) => `<code>${escapeHtml(t.upstream)}</code>`).join(", ") : "none configured"}
              · Whitelisted authors: ${trustedSet.size ? [...trustedSet].map((a) => `<code>@${escapeHtml(a)}</code>`).join(", ") : "none (manual approval required)"}
            </p>
          </div>
          <div class="pwa-toolbar-actions">
            <a class="btn secondary small" href="${base}/prs${showAll ? "" : "?state=all"}">${showAll ? "Open only" : "Show closed"}</a>
            ${
              readOnly
                ? ""
                : `<form method="post" action="${base}/prs/action" class="inline-form">
                    <input type="hidden" name="action" value="sync" />
                    <input type="hidden" name="return_to" value="${base}/prs" />
                    <button class="btn small" type="submit">Sync now</button>
                  </form>`
            }
          </div>
        </div>
        ${
          prs.length
            ? `<div class="pwa-stack">${prs.map((pr) => renderPrCard(pr, base, { readOnly, trustedSet })).join("")}</div>`
            : `<div class="pwa-empty">
                <h2>No pull requests tracked yet</h2>
                <p class="muted">Click <strong>Sync now</strong> or wait for the PR Assist timer to scan your configured repos.</p>
              </div>`
        }
      </div>
    `;

    res.type("html").send(
      adminLayout({
        title: "Pull Requests",
        basePath: base,
        readOnly,
        wide: true,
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
    const headSha = String(req.body?.head_sha || "").trim();
    const returnTo = String(req.body?.return_to || `${base}/prs`);
    const safeReturn = returnTo.startsWith(base) ? returnTo : `${base}/prs`;
    if (!["sync", "review", "autofix", "review_and_fix"].includes(action)) {
      return res.redirect(303, `${safeReturn}?err=${encodeURIComponent("Unknown PR action")}`);
    }
    try {
      const pr = repo && prNumber ? getPullRequest(repo, prNumber) : null;
      enqueuePrAssistJob({
        repo,
        pr_number: prNumber,
        action,
        head_sha: headSha || pr?.head_sha || "",
        approved: action !== "sync",
      });
      const label = action === "sync" ? "PR sync queued" : `Queued ${action} for ${repo}#${prNumber}`;
      if (wantsJson(req)) return res.json({ ok: true, message: label });
      return res.redirect(303, `${safeReturn}?msg=${encodeURIComponent(label)}`);
    } catch (err) {
      if (wantsJson(req)) return res.status(400).json({ ok: false, error: err.message });
      return res.redirect(303, `${safeReturn}?err=${encodeURIComponent(err.message)}`);
    }
  });

  // ---- Trusted Authors Whitelist ----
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
    return res.redirect(303, `${safeReturn}?msg=${encodeURIComponent(`Added @${login.toLowerCase()} to trusted authors`)}`);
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
    return res.redirect(303, `${safeReturn}?msg=${encodeURIComponent(`Removed @${login.toLowerCase()} from runtime whitelist`)}`);
  });

  // ---- Notifications & Trusted Authors Settings ----
  router.get("/notifications", (req, res) => {
    safeIngest();
    const base = req.adminBase;
    const subs = listPushSubscriptions();
    const pendingCount = countPendingDecisions();
    const nixTrusted = configuredTrustedAuthors();
    const dbTrusted = listTrustedAuthors();

    const devicesHtml = subs.length
      ? `<ul class="device-list">${subs
          .map(
            (s) => `<li class="device-row">
              <div>
                <strong>${escapeHtml(s.label || "Browser device")}</strong>
                <div class="muted small mono">${escapeHtml(s.endpoint.slice(0, 64))}…</div>
                <div class="muted small">Added ${escapeHtml(s.created_at || "")}${s.last_sent_at ? ` · Last push ${escapeHtml(s.last_sent_at)}` : ""}${s.last_error ? ` · <span class="err-text">${escapeHtml(s.last_error)}</span>` : ""}</div>
              </div>
              ${
                readOnly
                  ? ""
                  : `<form method="post" action="${base}/notifications/subscriptions/${s.id}/delete">
                      <button class="btn secondary small" type="submit">Remove</button>
                    </form>`
              }
            </li>`,
          )
          .join("")}</ul>`
      : `<p class="muted small">No devices registered yet. Tap <strong>Enable notifications on this device</strong> above.</p>`;

    const body = `
      <div class="pwa-page">
        ${readOnlyBanner()}
        ${renderSyncStatusBanner()}
        ${flash(req.query)}
        <h1>Phone &amp; Alerts</h1>

        <section class="pwa-card" data-push-panel data-admin-base="${escapeHtml(base)}">
          <div class="pwa-card-head">
            <h2 class="pwa-card-title">Mobile Push Notifications (PWA)</h2>
            <span class="badge muted" data-push-status>Checking browser…</span>
          </div>
          <p class="pwa-card-body">Install this app on your phone (Share → Add to Home Screen on iOS, or Install App on Android), then enable push notifications here. You will get an alert whenever an untrusted PR arrives, autofix updates a PR, or Hermes needs a decision.</p>
          <div class="decision-actions">
            <button type="button" class="btn" data-push-enable ${readOnly ? "disabled" : ""}>Enable notifications on this device</button>
            <button type="button" class="btn secondary" data-push-disable hidden ${readOnly ? "disabled" : ""}>Disable on this device</button>
            <button type="button" class="btn secondary" data-push-test ${readOnly || !subs.length ? "disabled" : ""}>Send test notification</button>
          </div>
        </section>

        <section class="pwa-card">
          <h2 class="pwa-card-title">Connected Devices (${subs.length})</h2>
          ${devicesHtml}
        </section>

        <section class="pwa-card">
          <h2 class="pwa-card-title">Trusted PR Authors Whitelist</h2>
          <p class="pwa-card-body">Only pull requests from these GitHub logins run CI checks, AI review, and autofix automatically. PRs from everyone else wait in the Inbox for your approval.</p>
          ${
            nixTrusted.length
              ? `<p class="small"><strong>Static overrides:</strong> ${nixTrusted.map((l) => `<span class="badge ok">@${escapeHtml(l)}</span>`).join(" ")}</p>`
              : ""
          }
          <div class="trusted-list">
            ${
              dbTrusted.length
                ? dbTrusted
                    .map(
                      (a) => `<div class="trusted-row">
                        <span><strong>@${escapeHtml(a.login)}</strong> ${a.github_id ? `<span class="muted small mono">id:${a.github_id}</span>` : ""} <span class="muted small">(${escapeHtml(a.added_by)})</span></span>
                        ${
                          readOnly
                            ? ""
                            : `<form method="post" action="${base}/trusted-authors/remove" class="inline-form">
                                <input type="hidden" name="login" value="${escapeHtml(a.login)}" />
                                <button class="btn secondary small" type="submit">Remove</button>
                              </form>`
                        }
                      </div>`,
                    )
                    .join("")
                : `<p class="muted small">No runtime trusted authors added from the dashboard yet.</p>`
            }
          </div>
          ${
            readOnly
              ? ""
              : `<form method="post" action="${base}/trusted-authors/add" class="trusted-add-form">
                  <input type="text" name="login" placeholder="GitHub username (e.g. madebydamo)" required pattern="[A-Za-z0-9][A-Za-z0-9-]{0,38}" />
                  <button class="btn small" type="submit">Add trusted author</button>
                </form>`
          }
        </section>
      </div>
    `;

    res.type("html").send(
      adminLayout({
        title: "Phone & Alerts",
        basePath: base,
        readOnly,
        wide: true,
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
        title: "Neo Autofix connected",
        body: "Push notifications are active on this device.",
        url: "/admin/inbox",
        tag: "autofix-test",
      });
      return res.json({ ok: true, ...result });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });
}
