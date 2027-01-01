/**
 * Ingest worker results from OPS_DATA_DIR/results/*.json into incident_events.
 */
import fs from "node:fs";
import path from "node:path";
import {
  getIncident,
  updateIncident,
  addIncidentEvent,
  addFixAttempt,
  nextFixAttemptNumber,
  updateLatestFixAttempt,
  getLatestIncidentEvent,
  upsertPullRequest,
  markMissingOpenPrsClosed,
  upsertDecision,
  upsertGithubIssue,
  markMissingOpenIssuesClosed,
  updateWatcherRun,
  listWatchers,
} from "./db.js";
import { resultsDir, syncWatchersFile } from "./queue.js";
import { isRepoAllowed } from "./github.js";
import { labApprovalSource, stickyApproval, approveProtectedLab } from "./lab-approval.js";
import { notifyAll } from "./web-push.js";

let lastDirWarning = "";

function warnOnce(msg) {
  if (msg === lastDirWarning) return;
  lastDirWarning = msg;
  console.warn(`[results] ${msg}`);
}

/**
 * Never throws for a missing/unreadable results dir (it is polled on every
 * admin page load and ingest); logs once per distinct problem instead.
 * @returns {{ ingested: number, errors: string[], skipped?: string }}
 */
export function ingestResultsDir() {
  const dir = resultsDir();
  const errors = [];
  let ingested = 0;
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (err) {
    if (err.code === "ENOENT") return { ingested, errors, skipped: "no_results_dir" };
    const msg = `results dir ${dir} unreadable (${err.code || err.message}); host must create it owned by the Neo core user, mode 2770`;
    warnOnce(msg);
    return { ingested, errors: [msg], skipped: "unreadable" };
  }
  lastDirWarning = "";
  const files = names
    .filter(
      (f) =>
        f.endsWith(".json") &&
        !f.endsWith(".ingested.json") &&
        !f.endsWith(".rejected.json"),
    )
    .sort();

  for (const file of files) {
    const full = path.join(dir, file);
    const claimed = full.replace(/\.json$/, ".ingested.json");
    // Claim first (atomic rename), then apply: a result is applied at most once
    // even if the page-load path and the background loop overlap, and a failed
    // rename can never lead to a second apply on the next tick.
    try {
      fs.renameSync(full, claimed);
    } catch (err) {
      if (err.code !== "ENOENT") {
        const msg = `cannot claim ${file} (${err.code || err.message}); results dir must be writable by the container`;
        warnOnce(msg);
        errors.push(msg);
      }
      continue;
    }
    try {
      const result = JSON.parse(fs.readFileSync(claimed, "utf8"));
      applyResult(result);
      ingested += 1;
    } catch (err) {
      errors.push(`${file}: ${err.message || err}`);
      // Park bad results so they are not retried forever.
      try {
        fs.renameSync(claimed, full.replace(/\.json$/, ".rejected.json"));
      } catch {
        /* ignore */
      }
      console.error(`[results] ${file}: ${err.message || err}`);
    }
  }
  pruneIngestedResults(dir);
  return { ingested, errors };
}

const MAX_RETAINED_INGESTED = 200;
const MAX_INGESTED_AGE_MS = 24 * 60 * 60_000;

/** Keep results/ bounded by pruning old .ingested.json files (>24h or >200 files). */
export function pruneIngestedResults(dir) {
  try {
    const entries = fs
      .readdirSync(dir)
      .filter((f) => f.endsWith(".ingested.json"))
      .map((f) => {
        const full = path.join(dir, f);
        try {
          const st = fs.statSync(full);
          return { full, mtimeMs: st.mtimeMs };
        } catch {
          return null;
        }
      })
      .filter(Boolean)
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    const cutoff = Date.now() - MAX_INGESTED_AGE_MS;
    for (let i = 0; i < entries.length; i += 1) {
      if (i >= MAX_RETAINED_INGESTED || entries[i].mtimeMs < cutoff) {
        try {
          fs.unlinkSync(entries[i].full);
        } catch {
          /* ignore */
        }
      }
    }
  } catch {
    /* best effort */
  }
}

/**
 * Background ingest: poll every intervalMs (authoritative) plus a best-effort
 * fs.watch on the results dir (inotify works on a bind mount; it is re-armed
 * by the poll if it dies or the dir appears later). Never throws; errors are
 * warned once per distinct message.
 * @returns {{ stop: () => void, tick: () => void }}
 */
export function startResultsIngestLoop({ intervalMs = 15_000, watch = true } = {}) {
  let watcher = null;
  let debounce = null;
  let lastLoopError = "";

  const tick = () => {
    try {
      const r = ingestResultsDir();
      if (r.ingested) console.log(`[results] background ingest: ${r.ingested} result(s)`);
      lastLoopError = "";
    } catch (err) {
      const msg = String(err && err.message ? err.message : err);
      if (msg !== lastLoopError) {
        lastLoopError = msg;
        console.warn(`[results] background ingest failed: ${msg}`);
      }
    }
    if (watch && !watcher) arm();
  };

  const arm = () => {
    try {
      watcher = fs.watch(resultsDir(), { persistent: false }, (_ev, name) => {
        if (name && !String(name).endsWith(".json")) return;
        if (String(name || "").endsWith(".ingested.json") || String(name || "").endsWith(".rejected.json")) return;
        clearTimeout(debounce);
        debounce = setTimeout(tick, 500);
        debounce.unref?.();
      });
      watcher.on("error", () => {
        try {
          watcher.close();
        } catch {
          /* ignore */
        }
        watcher = null; // re-armed on the next poll
      });
    } catch {
      watcher = null; // dir missing / unwatchable: polling still covers it
    }
  };

  tick();
  const timer = intervalMs > 0 ? setInterval(tick, intervalMs) : null;
  timer?.unref?.();
  return {
    tick,
    stop() {
      if (timer) clearInterval(timer);
      clearTimeout(debounce);
      if (watcher) watcher.close();
      watcher = null;
    },
  };
}

function fireNotify(notification) {
  Promise.resolve()
    .then(() => notifyAll(notification))
    .catch((err) => console.error("[push] notify error:", err?.message || err));
}

function applyPrSyncResult(result) {
  const repo = String(result.repo || "");
  if (!repo) throw new Error("pr_sync_repo_required");
  const prs = Array.isArray(result.pull_requests) ? result.pull_requests : [];
  const openNums = [];
  for (const pr of prs) {
    upsertPullRequest({ ...pr, repo });
    if ((pr.state || "open") === "open") openNums.push(Number(pr.number));
  }
  if (result.full_sync) {
    markMissingOpenPrsClosed(repo, openNums);
  }
  const decisions = Array.isArray(result.decisions) ? result.decisions : [];
  for (const d of decisions) {
    const { decision, created } = upsertDecision({
      kind: d.kind || "pr_untrusted_run",
      ref_key: d.ref_key,
      repo: d.repo || repo,
      pr_number: d.pr_number != null ? Number(d.pr_number) : null,
      title: d.title || "PR decision needed",
      summary: d.summary || "",
      options: Array.isArray(d.options) ? d.options : [],
      payload: d.payload && typeof d.payload === "object" ? d.payload : {},
    });
    if (created && decision) {
      fireNotify({
        title: decision.title,
        body: decision.summary || `${repo}#${d.pr_number || ""}`,
        url: "/admin/inbox",
        tag: `decision-${decision.id}`,
      });
    }
  }
}

function applyPrAssistResult(result) {
  const repo = String(result.repo || "");
  const number = Number(result.pr_number);
  if (!repo || !number) throw new Error("pr_assist_repo_and_number_required");
  const patch = { repo, number };
  if (result.title != null) patch.title = result.title;
  if (result.head_sha != null) patch.head_sha = result.head_sha;
  if (result.review_status != null) patch.review_status = result.review_status;
  if (result.review_sha != null) patch.review_sha = result.review_sha;
  if (result.review_summary != null) patch.review_summary = result.review_summary;
  if (result.review_comment_id != null) patch.review_comment_id = result.review_comment_id;
  if (result.autofix_status != null) patch.autofix_status = result.autofix_status;
  if (result.autofix_attempts != null) patch.autofix_attempts = result.autofix_attempts;
  if (result.last_autofix_sha != null) patch.last_autofix_sha = result.last_autofix_sha;
  if (result.autofix_summary != null) patch.autofix_summary = result.autofix_summary;
  if (/^(?:Auto-merged|Merged PR)\b/.test(String(result.autofix_summary || ""))) {
    patch.state = "closed";
  }
  upsertPullRequest(patch);

  if (result.decision && result.decision.ref_key) {
    const d = result.decision;
    const { decision, created } = upsertDecision({
      kind: d.kind || "pr_decision",
      ref_key: d.ref_key,
      repo,
      pr_number: number,
      title: d.title || `Decision needed on ${repo}#${number}`,
      summary: d.summary || "",
      options: Array.isArray(d.options) ? d.options : [],
      payload: d.payload && typeof d.payload === "object" ? d.payload : {},
    });
    if (created && decision) {
      fireNotify({
        title: decision.title,
        body: decision.summary,
        url: "/admin/inbox",
        tag: `decision-${decision.id}`,
      });
    }
  } else if (result.notify && result.notify.title) {
    fireNotify({
      title: result.notify.title,
      body: result.notify.body || "",
      url: result.notify.url || "/admin/prs",
      tag: result.notify.tag || `pr-${repo}-${number}`,
    });
  }
}

function applyIssueSyncResult(result) {
  const repo = String(result.repo || "");
  if (!repo) throw new Error("issue_sync_repo_required");
  const issues = Array.isArray(result.issues) ? result.issues : [];
  const openNums = [];
  for (const iss of issues) {
    upsertGithubIssue({ ...iss, repo });
    if ((iss.state || "open") === "open") openNums.push(Number(iss.number));
  }
  if (result.full_sync) markMissingOpenIssuesClosed(repo, openNums);
  const decisions = Array.isArray(result.decisions) ? result.decisions : [];
  for (const d of decisions) {
    const { decision, created } = upsertDecision({
      kind: d.kind || "issue_untrusted_run",
      ref_key: d.ref_key,
      repo: d.repo || repo,
      pr_number: d.issue_number != null ? Number(d.issue_number) : null,
      title: d.title || "Issue decision needed",
      summary: d.summary || "",
      options: Array.isArray(d.options) ? d.options : [],
      payload: d.payload && typeof d.payload === "object" ? d.payload : {},
    });
    if (created && decision) {
      fireNotify({
        title: decision.title,
        body: decision.summary || `${repo}#${d.issue_number || ""}`,
        url: "/admin/inbox",
        tag: `decision-${decision.id}`,
      });
    }
  }
}

function applyIssueFixResult(result) {
  const repo = String(result.repo || "");
  const number = Number(result.issue_number);
  if (repo && number) {
    upsertGithubIssue({
      repo,
      number,
      title: result.title,
      status: result.status || "pr_opened",
      linked_pr_number: result.pr_number || null,
      linked_pr_url: result.pr_url || null,
      summary: result.summary || "",
    });
  }
  const incId = Number(result.incident_id || 0);
  if (incId > 0) {
    const inc = getIncident(incId);
    if (inc && !["closed", "resolved"].includes(inc.status)) {
      const incPatch = {};
      if (result.pr_url) incPatch.draft_pr_url = result.pr_url;
      if (result.pr_number) incPatch.draft_pr_number = Number(result.pr_number);
      if (result.status === "pr_opened") incPatch.status = "pr_opened";
      if (Object.keys(incPatch).length) updateIncident(incId, incPatch);
      addIncidentEvent(incId, "issue_fix_result", result.summary || result.status || "Issue fix update", result);
    }
  }
  if (result.decision && result.decision.ref_key) {
    const d = result.decision;
    const { decision, created } = upsertDecision({
      kind: d.kind || "issue_decision",
      ref_key: d.ref_key,
      repo,
      pr_number: number || null,
      title: d.title || `Decision needed on ${repo}#${number}`,
      summary: d.summary || "",
      options: Array.isArray(d.options) ? d.options : [],
      payload: d.payload && typeof d.payload === "object" ? d.payload : {},
    });
    if (created && decision) {
      fireNotify({ title: decision.title, body: decision.summary, url: "/admin/inbox", tag: `decision-${decision.id}` });
    }
  } else if (result.notify && result.notify.title) {
    fireNotify({
      title: result.notify.title,
      body: result.notify.body || "",
      url: result.notify.url || "/admin/prs",
      tag: result.notify.tag || `issue-${repo}-${number}`,
    });
  }
}

function applyAnalysisResult(result) {
  const repo = String(result.repo || "");
  const incId = Number(result.incident_id || 0);
  const issNum = Number(result.issue_number || 0);
  const status = String(result.status || "");

  if (status === "no_problem") {
    if (incId > 0) {
      const inc = getIncident(incId);
      if (inc && inc.status !== "closed") {
        updateIncident(incId, { status: "resolved", target_repo: repo || inc.target_repo });
        addIncidentEvent(incId, "analysis_no_problem", result.summary || "Deep analysis found no problem to fix.", result);
      }
    }
    if (repo && issNum > 0) {
      upsertGithubIssue({
        repo,
        number: issNum,
        title: result.title || undefined,
        status: "no_problem",
        summary: result.summary || "Deep analysis found no problem to fix.",
      });
    }
    return;
  }

  if (incId > 0) {
    const inc = getIncident(incId);
    if (inc && inc.status === "open") {
      updateIncident(incId, { status: "triaged", target_repo: repo || inc.target_repo });
      addIncidentEvent(incId, "analysis_complete", result.summary || "Deep analysis prepared repair options.", {
        repo,
        status,
      });
    }
  }
  if (repo && issNum > 0) {
    upsertGithubIssue({
      repo,
      number: issNum,
      title: result.title || undefined,
      status: status === "needs_choice" ? "needs_choice" : status || "open",
      summary: result.summary || "",
    });
  }
  if (result.decision && result.decision.ref_key) {
    const d = result.decision;
    const { decision, created } = upsertDecision({
      kind: d.kind || (issNum ? "issue_options" : "report_options"),
      ref_key: d.ref_key,
      repo: d.repo || repo || null,
      pr_number: d.pr_number != null ? Number(d.pr_number) : issNum || null,
      incident_id: d.incident_id != null ? Number(d.incident_id) : incId || null,
      title: d.title || result.title || "Action needed",
      summary: d.summary || result.summary || "",
      options: Array.isArray(d.options) ? d.options : [],
      payload: d.payload && typeof d.payload === "object" ? d.payload : {},
    });
    if (created && decision) {
      fireNotify({
        title: decision.title,
        body: decision.summary || "Choose an option in Inbox.",
        url: "/admin/inbox",
        tag: `decision-${decision.id}`,
      });
    }
  }
}

function applyWatcherRunResult(result) {
  const id = Number(result.watcher_id);
  if (!id) throw new Error("watcher_id_required");
  updateWatcherRun(id, {
    last_run_at: result.finished_at || new Date().toISOString(),
    last_status: result.status || "up_to_date",
    last_summary: result.summary || "",
    last_pr_number: result.pr_number || null,
    last_pr_url: result.pr_url || null,
  });
  try {
    syncWatchersFile(listWatchers());
  } catch {
    /* best effort */
  }
  if (result.decision && result.decision.ref_key) {
    const d = result.decision;
    const { decision, created } = upsertDecision({
      kind: d.kind || "watcher_decision",
      ref_key: d.ref_key,
      repo: result.repo || null,
      pr_number: result.pr_number || null,
      title: d.title || "Watcher needs a decision",
      summary: d.summary || "",
      options: Array.isArray(d.options) ? d.options : [],
      payload: d.payload && typeof d.payload === "object" ? d.payload : {},
    });
    if (created && decision) {
      fireNotify({ title: decision.title, body: decision.summary, url: "/admin/inbox", tag: `decision-${decision.id}` });
    }
  } else if (result.notify && result.notify.title) {
    fireNotify({
      title: result.notify.title,
      body: result.notify.body || "",
      url: result.notify.url || "/admin/repos",
      tag: result.notify.tag || `watcher-${id}`,
    });
  }
}

export function applyResult(result0) {
  let result = result0;
  const kind = result.kind || "unknown";
  if (kind === "pr_sync") {
    applyPrSyncResult(result);
    return;
  }
  if (kind === "pr_assist") {
    applyPrAssistResult(result);
    return;
  }
  if (kind === "issue_sync") {
    applyIssueSyncResult(result);
    return;
  }
  if (kind === "issue_fix") {
    applyIssueFixResult(result);
    return;
  }
  if (kind === "report_analysis" || kind === "issue_analysis") {
    applyAnalysisResult(result);
    return;
  }
  if (kind === "watcher_run") {
    applyWatcherRunResult(result);
    return;
  }

  const id = Number(result.incident_id);
  if (!id) throw new Error("incident_id_required");
  const incident = getIncident(id);
  if (!incident) throw new Error(`incident_not_found:${id}`);

  if (kind === "pr") {
    applyPrResult(incident, result);
    return;
  }
  if (kind === "triage" || result.type === "triage") {
    const klass = result.class || incident.class;
    // Target must be allowlisted ([[services.autofix.targets]]); an unknown repo is
    // never stored and the incident waits for a human.
    const targetOk = result.target_repo && isRepoAllowed(result.target_repo);
    const unknownTarget = result.target_unknown || (result.target_repo && !targetOk) ? String(result.target_unknown || result.target_repo).slice(0, 120) : null;
    if (unknownTarget) result = { ...result, target_unknown: unknownTarget, target_repo: undefined };
    // Only promote open → triaged; never pull a fixing/testing incident back.
    const status =
      !["triage_failed", "triage_cancelled"].includes(result.status) && incident.status === "open"
        ? unknownTarget
          ? "needs_human"
          : "triaged"
        : incident.status;
    updateIncident(id, {
      class: ["software", "human_config", "unknown"].includes(klass)
        ? klass
        : incident.class,
      status,
      target_repo: (targetOk && result.target_repo) || incident.target_repo,
    });
    addIncidentEvent(id, "triage_result", result.summary || "Triage result", result);
    return;
  }

  // Automated lab result: attach it to the Hermes attempt it tested (no new
  // attempt row). A manual close/resolve while the lab ran is not undone.
  if (result.via === "lab") {
    updateLatestFixAttempt(id, {
      result: LAB_ATTEMPT_RESULT[result.status] || result.status || "lab",
      metaPatch: { lab: result.lab, lab_status: result.status, lab_report: result.lab_report || null, lab_job: result.lab_job },
    });
  }

  // fix result. Only Hermes fix attempts get a fix_attempts row; token /
  // push outcomes (and push-only retries) are events, not attempts.
  if (countsAsHermesAttempt(result)) {
    const attempt = nextFixAttemptNumber(id);
    addFixAttempt(id, {
      attempt,
      branch: result.branch,
      result: result.status || "unknown",
      evidence_path: result.evidence_path,
      compare_url: result.compare_url,
      meta: result,
    });
  }

  const patch = {};
  if (result.branch) patch.draft_branch = result.branch;
  if (result.compare_url) patch.compare_url = result.compare_url;
  if (result.pr_title) patch.prepared_pr_title = result.pr_title;
  if (result.pr_body) patch.prepared_pr_body = result.pr_body;
  if (result.pr_url) patch.draft_pr_url = result.pr_url;
  if (result.pr_number) patch.draft_pr_number = result.pr_number;

  patch.status =
    result.via === "lab" && ["resolved", "closed"].includes(incident.status) ? incident.status : fixStatusToIncidentStatus(result.status);
  if (Object.keys(patch).length) updateIncident(id, patch);
  addIncidentEvent(id, "fix_result", result.summary || result.status || "Fix result", result);

  // Protected again on a lab retry of an approved fix: the admin approval
  // sticks (same branch / revise round), so queue a freshly signed lab job.
  if (result.status === "lab_approval_needed" && patch.status === "needs_human") {
    let reused = false;
    try {
      const cur = getIncident(id);
      const src = labApprovalSource(cur, getLatestIncidentEvent(id, "fix_result"));
      const reuse = stickyApproval(cur, src);
      if (reuse) {
        approveProtectedLab(cur, src, { reuse });
        reused = true;
      }
    } catch (err) {
      console.error("[results] sticky lab approval", err.code || "", err.message);
    }
    if (!reused) {
      fireNotify({
        title: `Lab approval needed · Incident #${id}`,
        body: String(result.summary || "Protected-path fix waits for your approval.").slice(0, 180),
        url: `/admin/#incident-${id}`,
        tag: `incident-approval-${id}`,
      });
    }
  } else if (patch.status === "needs_human" && incident.status !== "needs_human") {
    fireNotify({
      title: `Incident #${id} needs your attention`,
      body: String(result.summary || result.status || "Autofix needs human input.").slice(0, 180),
      url: `/admin/#incident-${id}`,
      tag: `incident-human-${id}`,
    });
  }
}

const PR_URL_RE = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/(\d+)$/;

/**
 * kind "pr" results (worker PR loop): PR number/url on the incident, a
 * pr_state event (the card reads it) and the status the PR state implies:
 * opened/adopted/revised → PR open, feedback → Fixing (revise job queued),
 * merged → Resolved, closed / halted / blocked / error (open failed) → Needs
 * human. A manual close is never undone; "state", "stopped" and
 * "adopt_failed" change no status. opened / adopted without an allowlisted
 * PR URL + number never move the card to PR open.
 */
export function applyPrResult(incident, result) {
  const id = incident.id;
  const patch = {};
  const m = PR_URL_RE.exec(String(result.pr_url || ""));
  if (m && isRepoAllowed(m[1]) && Number(m[2]) === Number(result.pr_number)) {
    patch.draft_pr_url = result.pr_url;
    patch.draft_pr_number = Number(result.pr_number);
  }
  const final = ["closed"].includes(incident.status) || (incident.status === "resolved" && result.pr_event !== "merged");
  const next = {
    opened: "pr_opened",
    adopted: "pr_opened",
    revised: "pr_opened",
    feedback: "fixing",
    merged: "resolved",
    closed: "needs_human",
    halted: "needs_human",
    blocked: "needs_human",
    // Opening failed (HTTP 403, network, …): never "PR open" without a PR.
    error: incident.draft_pr_number ? null : "needs_human",
  }[result.pr_event];
  // "PR open" only with a real PR (allowlisted URL + number).
  if (next === "pr_opened" && !patch.draft_pr_number && !incident.draft_pr_number) {
    addIncidentEvent(id, "pr_state", `${result.summary || "PR result"} (ignored: no PR number / URL)`, { ...result, pr_event: "error", pr_error: "result without a PR number" });
    if (!final) updateIncident(id, { status: "needs_human" });
    return;
  }
  if (next && !final && !(incident.status === "resolved" && next === "resolved")) patch.status = next;
  if (Object.keys(patch).length) updateIncident(id, patch);
  const kindOf = result.pr_event === "merged" ? "pr_merged" : "pr_state";
  addIncidentEvent(id, kindOf, result.summary || `PR ${result.pr_event}`, result);
}

const NON_ATTEMPT_STATUSES = new Set(["no_token", "ready_no_token", "push_failed", "cancelled"]);
const LAB_ATTEMPT_RESULT = {
  compare_ready: "lab_passed",
  pr_open_failed: "lab_passed",
  lab_retry: "lab_failed",
  needs_human: "lab_failed",
  lab_error: "lab_error",
  awaiting_lab_test: "lab_cancelled",
  lab_approval_needed: "lab_approval_needed",
};

/** Hermes fix attempt (vs. token wait / push failure / push-only retry). */
export function countsAsHermesAttempt(result) {
  if (!result) return false;
  if (result.via === "push-pending" || result.via === "lab") return false;
  return !NON_ATTEMPT_STATUSES.has(result.status);
}

/**
 * Saved-fix job name for the admin "Retry push" button, or null.
 * Latest fix_result must be ready_no_token / push_failed, or the legacy
 * "git push to fork failed" needs_human (job derived from the evidence path).
 */
export function pushRetryJob(incident, latestFixEvent) {
  if (!incident || !["needs_human", "triaged"].includes(incident.status)) return null;
  const meta = latestFixEvent?.meta;
  if (!meta) return null;
  const legacy = meta.status === "needs_human" && /^git push to fork failed/.test(String(meta.summary || ""));
  if (!["ready_no_token", "push_failed"].includes(meta.status) && !legacy) return null;
  let job = typeof meta.job === "string" ? meta.job : "";
  if (!job) {
    for (const p of [meta.pending_path, meta.patch_path, meta.evidence_path]) {
      const m = /\/autofix\/([^/]+)\//.exec(String(p || ""));
      if (m) {
        job = m[1];
        break;
      }
    }
  }
  const m = /^fix-(\d+)-[A-Za-z0-9-]+$/.exec(job);
  return m && Number(m[1]) === Number(incident.id) ? job : null;
}

/**
 * Worker fix-result status → incident status. Unknown / failure statuses land in
 * needs_human so an incident never sits in "fixing" forever.
 */
export function fixStatusToIncidentStatus(st) {
  switch (st) {
    case "fixing":
      return "fixing";
    case "awaiting_lab_test":
    case "testing":
    case "lab_queued":
    case "lab_error":
      return "testing";
    case "lab_retry":
      // Lab failed; the worker queued the next Hermes attempt itself.
      return "fixing";
    case "pr_opened":
    case "compare_ready":
      return "pr_opened";
    case "no_token":
    case "ready_no_token":
    case "push_failed":
    case "disabled":
    case "cancelled":
      // Nothing was pushed: back to triaged (fix is committed locally in the
      // job scratch dir and waits for the fork-push token, or the admin
      // cancelled the run).
      return "triaged";
    case "lab_approval_needed":
      // Protected path: pushed, lab test waits for the admin (badge).
      return "needs_human";
    default:
      // needs_human, redaction_blocked, denied, lab_failed, failed, error, …
      return "needs_human";
  }
}
