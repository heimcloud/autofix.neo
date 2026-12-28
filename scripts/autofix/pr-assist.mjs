/**
 * PR Assist worker: trusted-author PR sync, commit-rule check, sandboxed
 * Hermes AI review, sandboxed Hermes PR autofix (push or comment), and
 * background human decisions with PWA push notifications.
 *
 * Security invariants:
 *  - NEVER clones or executes code from a PR whose author is not on the
 *    trusted-author whitelist (Nix static list + target list + dashboard
 *    runtime list), UNLESS the admin explicitly approved that exact PR/SHA
 *    in the Inbox (job.approved === true).
 *  - Numeric GitHub user IDs are pinned on first sight in
 *    <stateDir>/pr-assist-authors.json; an ID mismatch fails closed and
 *    creates a decision card instead of running code.
 *  - Hermes runs inside bubblewrap (`sandbox.mjs`) with NO tokens, NO
 *    /var/neo, NO /run/neo-autofix, and full Neo dev tools in PATH.
 *  - Pushes happen outside the sandbox via `neo-autofix-pr-push`
 *    (`pr-push.mjs`), which re-verifies PR state + redaction gate.
 *  - NEVER merges PRs.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { loadTargets, findTarget, forkOwner, LOGIN_RE } from "../../app/lib/targets.js";
import { redactIdentifyingDetails, findIdentifierHits, getExtraRedactSlugs } from "../../app/lib/redact.js";
import { atomicWriteJson } from "../../app/lib/queue-control.js";
import { runHermesSandboxed } from "./sandbox.mjs";

const TRUE = ["1", "true", "yes", "on"];
const FALSE = ["0", "false", "no", "off"];

export const REVIEW_MARKER = "<!-- neo-ai-review -->";
export const AUTOFIX_MARKER = "<!-- neo-pr-autofix -->";

export function prAssistConfig(env = process.env) {
  const dataDir = env.OPS_DATA_DIR || "/var/neo/DATA/AppData/autofix";
  const targets = loadTargets(env);
  const botLogin = String(env.OPS_PR_BOT_LOGIN || forkOwner(targets) || "").trim();
  const staticTrusted = String(env.OPS_PR_ASSIST_TRUSTED_AUTHORS || "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s && LOGIN_RE.test(s));
  const pinnedIds = {};
  for (const part of String(env.OPS_PR_ASSIST_PINNED_IDS || "").split(",")) {
    const [l, id] = part.split(":").map((x) => (x || "").trim());
    if (l && /^\d+$/.test(id)) pinnedIds[l.toLowerCase()] = Number(id);
  }
  return {
    dataDir,
    queueDir: path.join(dataDir, "queue", "pr-assist"),
    resultsDir: path.join(dataDir, "results"),
    stateDir: env.OPS_PR_ASSIST_STATE_DIR || path.join(dataDir, "state", "pr-assist"),
    trustedAuthorsFile: env.OPS_TRUSTED_AUTHORS_FILE || path.join(dataDir, "state", "trusted-authors.json"),
    scratchRoot: env.OPS_PR_ASSIST_SCRATCH || path.join(os.homedir(), "workspace", "autofix-pr-assist"),
    targets,
    botLogin,
    enabled: TRUE.includes(String(env.OPS_PR_ASSIST || "").toLowerCase()),
    reviewOn: !FALSE.includes(String(env.OPS_PR_ASSIST_REVIEW || "true").toLowerCase()),
    autofixOn: !FALSE.includes(String(env.OPS_PR_ASSIST_AUTOFIX || "true").toLowerCase()),
    sandbox: !FALSE.includes(String(env.OPS_PR_ASSIST_SANDBOX || "true").toLowerCase()),
    maxAttempts: Math.max(1, Number(env.OPS_PR_ASSIST_MAX_ATTEMPTS || 2)),
    timeoutMs: Math.max(60, Number(env.OPS_PR_ASSIST_TIMEOUT_SEC || 1200)) * 1000,
    noReviewLabel: String(env.OPS_PR_ASSIST_NO_REVIEW_LABEL || "no-ai-review").trim(),
    noAutofixLabel: String(env.OPS_PR_ASSIST_NO_AUTOFIX_LABEL || "no-autofix").trim(),
    staticTrusted,
    pinnedIds,
    prBin: env.OPS_AUTOFIX_PR_BIN || "neo-autofix-pr",
    prPushBin: env.OPS_AUTOFIX_PR_PUSH_BIN || "neo-autofix-pr-push",
    hermesBin: env.HERMES_BIN || "hermes",
    bwrapBin: env.OPS_BWRAP_BIN || "bwrap",
    hermesHome: env.HERMES_HOME || path.join(os.homedir(), ".hermes"),
    cargoTargetDir: env.CARGO_TARGET_DIR || "",
    githubBase: env.OPS_AUTOFIX_GITHUB_BASE || "",
    prApiBase: env.OPS_PR_API_BASE || "",
    prTokenFile: env.OPS_PR_TOKEN_FILE || "",
  };
}

function log(...args) {
  console.log("neo-autofix-pr-assist:", ...args);
}

/** Call neo-autofix-pr with one REST request JSON on stdin. */
export function callPrApi(cfg, req) {
  const env = {
    ...process.env,
    OPS_PR_ASSIST: "1",
    OPS_TARGETS: JSON.stringify(cfg.targets),
  };
  if (cfg.botLogin) env.OPS_PR_BOT_LOGIN = cfg.botLogin;
  if (cfg.prApiBase) env.OPS_PR_API_BASE = cfg.prApiBase;
  if (cfg.prTokenFile) env.OPS_PR_TOKEN_FILE = cfg.prTokenFile;
  const isScript = cfg.prBin.endsWith(".mjs") || cfg.prBin.endsWith(".js");
  const cmd = isScript ? process.execPath : cfg.prBin;
  const args = isScript ? [cfg.prBin] : [];
  const r = spawnSync(cmd, args, {
    input: JSON.stringify(req),
    encoding: "utf8",
    timeout: 45_000,
    maxBuffer: 16 * 1024 * 1024,
    env,
  });
  let parsed = null;
  try {
    parsed = JSON.parse((r.stdout || "").trim().split("\n").pop() || "{}");
  } catch {
    parsed = { ok: false, error: (r.stderr || r.stdout || r.error?.message || "bad pr-wrapper output").slice(0, 300) };
  }
  return { code: r.status, ...parsed };
}

/** Call neo-autofix-pr-push outside the sandbox. */
export function callPrPush(cfg, req) {
  const env = {
    ...process.env,
    OPS_PR_ASSIST: "1",
    OPS_DATA_DIR: cfg.dataDir,
    OPS_TARGETS: JSON.stringify(cfg.targets),
    OPS_PR_ASSIST_TRUSTED_AUTHORS: cfg.staticTrusted.join(","),
    OPS_TRUSTED_AUTHORS_FILE: cfg.trustedAuthorsFile,
  };
  if (cfg.botLogin) env.OPS_PR_BOT_LOGIN = cfg.botLogin;
  if (cfg.prApiBase) env.OPS_PR_API_BASE = cfg.prApiBase;
  if (cfg.prTokenFile) env.OPS_PR_TOKEN_FILE = cfg.prTokenFile;
  if (cfg.githubBase) env.OPS_AUTOFIX_GITHUB_BASE = cfg.githubBase;
  const isScript = cfg.prPushBin.endsWith(".mjs") || cfg.prPushBin.endsWith(".js");
  const cmd = isScript ? process.execPath : cfg.prPushBin;
  const args = isScript ? [cfg.prPushBin] : [];
  const r = spawnSync(cmd, args, {
    input: JSON.stringify(req),
    encoding: "utf8",
    timeout: 120_000,
    maxBuffer: 16 * 1024 * 1024,
    env,
  });
  let parsed = null;
  try {
    parsed = JSON.parse((r.stdout || "").trim().split("\n").pop() || "{}");
  } catch {
    parsed = { ok: false, error: (r.stderr || r.stdout || r.error?.message || "bad pr-push output").slice(0, 300) };
  }
  return { code: r.status, ...parsed };
}

function readJsonFile(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

function writeResultFile(cfg, prefix, payload) {
  fs.mkdirSync(cfg.resultsDir, { recursive: true });
  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  const rand = Math.random().toString(36).slice(2, 7);
  const dest = path.join(cfg.resultsDir, `${prefix}-${ts}-${rand}.json`);
  atomicWriteJson(dest, { ...payload, finished_at: new Date().toISOString() }, 0o660);
  return dest;
}

function prStateFile(cfg, repo, number) {
  const slug = String(repo).replace(/[^A-Za-z0-9_-]/g, "_");
  return path.join(cfg.stateDir, `${slug}-${number}.json`);
}

function readPrState(cfg, repo, number) {
  return readJsonFile(prStateFile(cfg, repo, number), {
    repo,
    number,
    reviewed_shas: [],
    autofix_attempts: 0,
    autofixed_shas: [],
    review_comment_id: null,
  });
}

function writePrState(cfg, repo, number, state) {
  fs.mkdirSync(cfg.stateDir, { recursive: true });
  atomicWriteJson(prStateFile(cfg, repo, number), state, 0o640);
}

/**
 * Resolve whether a PR author is trusted (login allowlisted AND numeric ID matches pin).
 * Pins IDs on first sight in <stateDir>/pinned-authors.json.
 */
export function checkAuthorTrust(cfg, target, authorLogin, authorId) {
  const login = String(authorLogin || "").trim().toLowerCase();
  if (!login) return { trusted: false, reason: "missing_author" };

  const allowed = new Set(cfg.staticTrusted);
  for (const l of target?.trustedAuthors || []) allowed.add(String(l).trim().toLowerCase());
  const runtime = readJsonFile(cfg.trustedAuthorsFile, { authors: [] });
  const runtimePins = {};
  for (const a of runtime?.authors || []) {
    const l = String(a?.login || "").trim().toLowerCase();
    if (l && LOGIN_RE.test(l)) {
      allowed.add(l);
      if (a.github_id) runtimePins[l] = Number(a.github_id);
    }
  }
  if (!allowed.has(login)) {
    return { trusted: false, reason: "not_whitelisted" };
  }

  const numId = Number(authorId);
  if (!Number.isInteger(numId) || numId <= 0) {
    return { trusted: false, reason: "missing_author_id" };
  }

  const pinFile = path.join(cfg.stateDir, "pinned-authors.json");
  const pins = readJsonFile(pinFile, {});
  const expectedId = cfg.pinnedIds[login] || runtimePins[login] || pins[login];
  if (expectedId && Number(expectedId) !== numId) {
    return { trusted: false, reason: `id_mismatch (expected ${expectedId}, got ${numId})` };
  }
  if (!expectedId) {
    pins[login] = numId;
    try {
      fs.mkdirSync(cfg.stateDir, { recursive: true });
      atomicWriteJson(pinFile, pins, 0o640);
    } catch {
      /* best effort */
    }
  }
  return { trusted: true, reason: "whitelisted" };
}

/** Summarize GitHub check-runs into an overall status + compact array. */
export function summarizeChecks(checkRuns) {
  const runs = Array.isArray(checkRuns) ? checkRuns : [];
  const compact = runs.map((c) => ({
    name: String(c.name || ""),
    status: String(c.status || "queued"),
    conclusion: c.conclusion ? String(c.conclusion) : null,
    details_url: c.html_url || c.details_url || null,
  }));
  if (!compact.length) return { status: "pending", checks: compact, failing: [] };
  const failing = compact.filter((c) => ["failure", "timed_out", "action_required"].includes(String(c.conclusion || "")));
  if (failing.length) return { status: "failure", checks: compact, failing };
  const inProgress = compact.some((c) => c.status !== "completed");
  if (inProgress) return { status: "in_progress", checks: compact, failing: [] };
  const allSuccess = compact.every((c) => ["success", "neutral", "skipped"].includes(String(c.conclusion || "")));
  return { status: allSuccess ? "success" : "pending", checks: compact, failing: [] };
}

/** Run local repo commit rule script (tools/ci/commits.sh) if present. */
export function runLocalCommitCheck(repoDir, baseRef) {
  const script = path.join(repoDir, "tools", "ci", "commits.sh");
  if (!fs.existsSync(script)) return { present: false, ok: true, output: "" };
  const r = spawnSync("bash", [script, `origin/${baseRef}`], {
    cwd: repoDir,
    encoding: "utf8",
    timeout: 60_000,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  return {
    present: true,
    ok: r.status === 0,
    output: ((r.stdout || "") + "\n" + (r.stderr || "")).trim().slice(0, 4000),
  };
}

/** Extract the last fenced or bare JSON object from Hermes output. */
export function parseHermesJson(stdout) {
  const text = String(stdout || "").trim();
  if (!text) return null;
  const fenced = [...text.matchAll(/```(?:json)?\s*\n([\s\S]*?)\n```/g)];
  for (let i = fenced.length - 1; i >= 0; i -= 1) {
    try {
      const v = JSON.parse(fenced[i][1]);
      if (v && typeof v === "object") return v;
    } catch {
      /* continue */
    }
  }
  const lastBrace = text.lastIndexOf("}");
  if (lastBrace >= 0) {
    for (let start = text.indexOf("{"); start >= 0 && start < lastBrace; start = text.indexOf("{", start + 1)) {
      try {
        const v = JSON.parse(text.slice(start, lastBrace + 1));
        if (v && typeof v === "object") return v;
      } catch {
        /* continue */
      }
    }
  }
  return null;
}

function clonePrCheckout(cfg, target, pr, scratchDir) {
  const repoDir = path.join(scratchDir, "repo");
  const upstreamUrl = cfg.githubBase
    ? `${cfg.githubBase.replace(/\/+$/, "")}/${target.upstream}.git`
    : `https://github.com/${target.upstream}.git`;
  const headCloneUrl =
    cfg.githubBase && pr.head?.repo?.full_name
      ? `${cfg.githubBase.replace(/\/+$/, "")}/${pr.head.repo.full_name}.git`
      : String(pr.head?.repo?.clone_url || upstreamUrl);
  const baseRef = String(pr.base?.ref || target.baseRef || "master");
  const headRef = String(pr.head?.ref || "");
  const headSha = String(pr.head?.sha || "");

  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
  const c1 = spawnSync("git", ["clone", "--no-tags", upstreamUrl, repoDir], { encoding: "utf8", timeout: 180_000, env });
  if (c1.status !== 0) throw new Error(`git clone upstream failed: ${(c1.stderr || c1.error?.message || "").slice(0, 300)}`);

  // Fetch the PR head commit cleanly (works for both same-repo and fork PRs)
  const f1 = spawnSync("git", ["fetch", "--no-tags", headCloneUrl, `refs/heads/${headRef}:refs/heads/pr-head`], {
    cwd: repoDir,
    encoding: "utf8",
    timeout: 120_000,
    env,
  });
  if (f1.status !== 0) {
    // Fallback: GitHub pull/<n>/head ref on upstream
    const f2 = spawnSync("git", ["fetch", "--no-tags", "origin", `pull/${pr.number}/head:refs/heads/pr-head`], {
      cwd: repoDir,
      encoding: "utf8",
      timeout: 120_000,
      env,
    });
    if (f2.status !== 0) throw new Error(`git fetch PR head failed: ${(f2.stderr || f1.stderr || "").slice(0, 300)}`);
  }

  const co = spawnSync("git", ["checkout", "pr-head"], { cwd: repoDir, encoding: "utf8", timeout: 30_000, env });
  if (co.status !== 0) throw new Error(`git checkout pr-head failed: ${(co.stderr || "").slice(0, 200)}`);

  // Fetch base branch ref so origin/<baseRef> exists for commit check and diff
  spawnSync("git", ["fetch", "--no-tags", "origin", `refs/heads/${baseRef}:refs/remotes/origin/${baseRef}`], {
    cwd: repoDir,
    encoding: "utf8",
    timeout: 60_000,
    env,
  });

  const resolvedHead = spawnSync("git", ["rev-parse", "HEAD"], { cwd: repoDir, encoding: "utf8", env }).stdout.trim();
  if (headSha && resolvedHead !== headSha) {
    // Try resetting to exact SHA if it's in the fetched history
    const r = spawnSync("git", ["reset", "--hard", headSha], { cwd: repoDir, encoding: "utf8", env });
    if (r.status !== 0) throw new Error(`PR head SHA ${headSha} does not match cloned HEAD ${resolvedHead}`);
  }
  return { repoDir, baseRef, headRef, headSha: resolvedHead };
}

function findExistingAssistComment(cfg, repo, number, marker) {
  const res = callPrApi(cfg, { method: "GET", path: `/repos/${repo}/issues/${number}/comments?per_page=100` });
  if (!res.ok || !Array.isArray(res.data)) return null;
  const bot = cfg.botLogin.toLowerCase();
  const match = res.data.find(
    (c) => String(c.user?.login || "").toLowerCase() === bot && String(c.body || "").includes(marker),
  );
  return match ? Number(match.id) : null;
}

function postOrUpdateComment(cfg, repo, number, marker, bodyText, knownCommentId = null) {
  const safeBody = redactIdentifyingDetails(bodyText, { knownSlugs: getExtraRedactSlugs() });
  const fullBody = safeBody.includes(marker) ? safeBody : `${marker}\n${safeBody}`;
  const hits = findIdentifierHits(fullBody, { knownSlugs: getExtraRedactSlugs() });
  if (hits.length) {
    return { ok: false, reason: `comment blocked by redaction gate (${hits.length} hit(s))` };
  }
  const commentId = knownCommentId || findExistingAssistComment(cfg, repo, number, marker);
  if (commentId) {
    const upd = callPrApi(cfg, {
      method: "PATCH",
      path: `/repos/${repo}/issues/comments/${commentId}`,
      body: { body: fullBody },
    });
    if (upd.ok && upd.status >= 200 && upd.status < 300) {
      return { ok: true, comment_id: commentId, updated: true };
    }
  }
  const created = callPrApi(cfg, {
    method: "POST",
    path: `/repos/${repo}/issues/${number}/comments`,
    body: { body: fullBody },
  });
  if (created.ok && created.status >= 200 && created.status < 300) {
    return { ok: true, comment_id: Number(created.data?.id || 0) || null, updated: false };
  }
  return { ok: false, reason: created.reason || created.error || `HTTP ${created.status}` };
}

function buildReviewPrompt({ target, pr, baseRef, commitCheck, checksSummary, decisionContext }) {
  const lines = [
    `Use the autofix-pr-review skill to review pull request #${pr.number} on ${target.upstream}.`,
    `Title: ${pr.title}`,
    `Author: @${pr.user?.login || "unknown"}`,
    `Branches: ${pr.head?.ref || "?"} -> ${baseRef} (HEAD ${pr.head?.sha || "?"})`,
    `CI Checks status: ${checksSummary.status}`,
  ];
  if (checksSummary.failing.length) {
    lines.push(`Failing CI checks: ${checksSummary.failing.map((c) => `${c.name} (${c.conclusion})`).join(", ")}`);
  }
  if (commitCheck.present) {
    lines.push(`Local tools/ci/commits.sh: ${commitCheck.ok ? "PASS" : "FAIL"}`);
    if (!commitCheck.ok && commitCheck.output) {
      lines.push(`Commit check output:\n${commitCheck.output}`);
    }
  }
  if (decisionContext) {
    lines.push(`Human decision context: choice=${decisionContext.choice}${decisionContext.note ? `, note=${decisionContext.note}` : ""}`);
  }
  lines.push(
    "",
    "Inspect AGENTS.md (if present), git log origin/" + baseRef + "..HEAD, and git diff origin/" + baseRef + "...HEAD.",
    "You have the full Neo dev toolchain in this sandbox (nix, cargo, clippy, alejandra, shellcheck, node, just).",
    "Do NOT push or modify git history during review.",
    "Respond with a single JSON object inside a ```json code block:",
    '{"verdict":"approve|comment|request_changes|needs_decision","summary":"one-line summary","markdown":"concise markdown review body","decision":null | {"title":"short question","summary":"context","options":[{"value":"...","label":"...","tone":"primary|secondary"}]}}',
  );
  return lines.join("\n");
}

function buildAutofixPrompt({ target, pr, baseRef, commitCheck, checksSummary, decisionContext }) {
  const lines = [
    `Use the autofix-pr-fix skill to fix issues on pull request #${pr.number} in ${target.upstream}.`,
    `Title: ${pr.title}`,
    `Author: @${pr.user?.login || "unknown"}`,
    `Branches: ${pr.head?.ref || "?"} -> ${baseRef} (HEAD ${pr.head?.sha || "?"})`,
    `CI Checks status: ${checksSummary.status}`,
  ];
  if (checksSummary.failing.length) {
    lines.push(`Failing CI checks: ${checksSummary.failing.map((c) => `${c.name} (${c.conclusion})`).join(", ")}`);
  }
  if (commitCheck.present && !commitCheck.ok) {
    lines.push(`Local commit check (tools/ci/commits.sh) FAILED:\n${commitCheck.output}`);
  }
  if (decisionContext) {
    lines.push(`Admin decision instruction: choice=${decisionContext.choice}${decisionContext.note ? `, note=${decisionContext.note}` : ""}`);
  }
  lines.push(
    "",
    "You are running inside an isolated bubblewrap sandbox with full dev tools (alejandra, cargo, rustc, clippy, rustfmt, node, just, shellcheck, actionlint, lychee, nix).",
    "1. Read AGENTS.md and inspect git log / git diff against origin/" + baseRef + ".",
    "2. Reproduce the failing check(s) or commit rule issue.",
    "3. If you can fix it cleanly and deterministically (formatting, clippy/test failures, commit message rules, small bugs), edit files, run the verification checks, and create a clean commit (or amend/reword if commit-rule failed). Never push (the host pushes outside the sandbox).",
    "4. If the fix requires a design or product decision from the owner, do NOT guess — leave git clean and return outcome='needs_decision' with clear options.",
    "Respond with a single JSON object inside a ```json code block:",
    '{"outcome":"fixed|needs_decision|comment_only|clean","summary":"short summary","comment":"optional concise PR comment markdown","decision":null | {"title":"short question","summary":"context","options":[{"value":"...","label":"...","tone":"primary|secondary"}]}}',
  );
  return lines.join("\n");
}

/** Run review and/or autofix on a single PR (already verified trusted or approved). */
export function assistSinglePr(
  cfg,
  target,
  pr,
  checksSummary,
  { mode = "auto", approved = false, decisionContext = null } = {},
) {
  const repo = target.upstream;
  const number = Number(pr.number);
  const headSha = String(pr.head?.sha || "");
  const labels = (pr.labels || []).map((l) => String(l.name || "").toLowerCase());
  const state = readPrState(cfg, repo, number);

  const wantAutofix =
    (mode === "autofix" || mode === "review_and_fix" || mode === "decision_followup") ||
    (mode === "auto" &&
      cfg.autofixOn &&
      !pr.draft &&
      !labels.includes(cfg.noAutofixLabel.toLowerCase()) &&
      state.autofix_attempts < cfg.maxAttempts &&
      !state.autofixed_shas.includes(headSha));

  const wantReview =
    (mode === "review" || mode === "review_and_fix") ||
    (mode === "auto" &&
      cfg.reviewOn &&
      !labels.includes(cfg.noReviewLabel.toLowerCase()) &&
      !state.reviewed_shas.includes(headSha));

  if (!wantAutofix && !wantReview) {
    return { skipped: "up_to_date", repo, pr_number: number };
  }

  fs.mkdirSync(cfg.scratchRoot, { recursive: true });
  const scratchDir = fs.mkdtempSync(path.join(cfg.scratchRoot, `pr-${number}-`));
  try {
    const checkout = clonePrCheckout(cfg, target, pr, scratchDir);
    const commitCheck = runLocalCommitCheck(checkout.repoDir, checkout.baseRef);
    const hasProblems = !commitCheck.ok || checksSummary.status === "failure";

    const gitAuthorName = cfg.botLogin || "autofix-bot";
    const gitAuthorEmail = `${gitAuthorName}@users.noreply.github.com`;

    // ---- 1. Autofix stage (when checks or commit rules failed, or explicitly requested) ----
    const shouldRunAutofix =
      wantAutofix && (hasProblems || mode === "autofix" || mode === "decision_followup");

    if (shouldRunAutofix) {
      const prompt = buildAutofixPrompt({
        target,
        pr,
        baseRef: checkout.baseRef,
        commitCheck,
        checksSummary,
        decisionContext,
      });
      const hr = runHermesSandboxed({
        hermesBin: cfg.hermesBin,
        bwrapBin: cfg.bwrapBin,
        sandbox: cfg.sandbox,
        sourceHermesHome: cfg.hermesHome,
        scratchDir: path.join(scratchDir, "fix"),
        repoDir: checkout.repoDir,
        cargoTargetDir: cfg.cargoTargetDir,
        prompt,
        maxIterations: 35,
        timeoutMs: cfg.timeoutMs,
        gitAuthorName,
        gitAuthorEmail,
      });
      const parsed = parseHermesJson(hr.stdout);
      const outcome = String(parsed?.outcome || (hr.error === "sandbox_unavailable" ? "error" : "comment_only"));
      state.autofix_attempts += 1;
      if (!state.autofixed_shas.includes(headSha)) state.autofixed_shas.push(headSha);

      if (outcome === "needs_decision" && parsed?.decision) {
        writePrState(cfg, repo, number, state);
        writeResultFile(cfg, `pr-assist-${number}`, {
          kind: "pr_assist",
          repo,
          pr_number: number,
          head_sha: headSha,
          autofix_status: "needs_decision",
          autofix_attempts: state.autofix_attempts,
          last_autofix_sha: headSha,
          autofix_summary: String(parsed.summary || "Hermes needs a human decision"),
          decision: {
            kind: "pr_decision",
            ref_key: `pr-decision:${repo}#${number}:${headSha}:fix`,
            title: String(parsed.decision.title || `Decision needed on ${repo}#${number}`),
            summary: String(parsed.decision.summary || parsed.summary || ""),
            options: Array.isArray(parsed.decision.options) ? parsed.decision.options : [],
            payload: {
              repo,
              pr_number: number,
              head_sha: headSha,
              html_url: pr.html_url || "",
              author_login: pr.user?.login || "",
              author_id: pr.user?.id || null,
            },
          },
        });
        return { outcome: "needs_decision", repo, pr_number: number };
      }

      if (outcome === "fixed") {
        const newSha = spawnSync("git", ["rev-parse", "HEAD"], {
          cwd: checkout.repoDir,
          encoding: "utf8",
        }).stdout.trim();
        let pushed = false;
        let pushNote = "";
        if (newSha && newSha !== headSha) {
          const pushRes = callPrPush(cfg, {
            repo,
            pr_number: number,
            expected_head_sha: headSha,
            repo_dir: checkout.repoDir,
            approved,
          });
          if (pushRes.ok) {
            pushed = true;
            pushNote = `Pushed verified fix commit \`${pushRes.pushed_sha.slice(0, 7)}\` to \`${pushRes.head_ref}\`.`;
          } else {
            pushNote = `Verified a fix locally, but could not push to the PR branch (${pushRes.reason || pushRes.error || "push refused"}).`;
          }
        } else {
          pushNote = "Hermes reported fixed, but HEAD did not change.";
        }

        const commentBody = [
          AUTOFIX_MARKER,
          `### Neo PR Autofix`,
          "",
          pushNote,
          "",
          parsed?.comment || parsed?.summary || "",
        ]
          .filter(Boolean)
          .join("\n");
        const cm = postOrUpdateComment(cfg, repo, number, AUTOFIX_MARKER, commentBody);
        writePrState(cfg, repo, number, state);
        writeResultFile(cfg, `pr-assist-${number}`, {
          kind: "pr_assist",
          repo,
          pr_number: number,
          head_sha: pushed ? newSha : headSha,
          autofix_status: pushed ? "pushed" : "commented",
          autofix_attempts: state.autofix_attempts,
          last_autofix_sha: headSha,
          autofix_summary: `${pushNote}\n${parsed?.summary || ""}`.trim(),
          notify: {
            title: pushed ? `Autofix pushed to ${repo}#${number}` : `Autofix commented on ${repo}#${number}`,
            body: String(parsed?.summary || pushNote).slice(0, 180),
            url: "/admin/prs",
          },
        });
        return { outcome: pushed ? "pushed" : "commented", comment_ok: cm.ok, repo, pr_number: number };
      }

      // comment_only / clean / error
      const summary = String(parsed?.summary || hr.stderr || hr.error || "Autofix did not produce changes").slice(0, 400);
      if (outcome === "comment_only" && parsed?.comment) {
        postOrUpdateComment(cfg, repo, number, AUTOFIX_MARKER, `${AUTOFIX_MARKER}\n### Neo PR Autofix\n\n${parsed.comment}`);
      }
      writePrState(cfg, repo, number, state);
      writeResultFile(cfg, `pr-assist-${number}`, {
        kind: "pr_assist",
        repo,
        pr_number: number,
        head_sha: headSha,
        autofix_status: outcome === "clean" ? "clean" : outcome === "error" ? "error" : "commented",
        autofix_attempts: state.autofix_attempts,
        last_autofix_sha: headSha,
        autofix_summary: summary,
      });
      if (mode === "autofix") return { outcome, repo, pr_number: number };
    }

    // ---- 2. AI Review stage ----
    if (wantReview) {
      const prompt = buildReviewPrompt({
        target,
        pr,
        baseRef: checkout.baseRef,
        commitCheck,
        checksSummary,
        decisionContext,
      });
      const hr = runHermesSandboxed({
        hermesBin: cfg.hermesBin,
        bwrapBin: cfg.bwrapBin,
        sandbox: cfg.sandbox,
        sourceHermesHome: cfg.hermesHome,
        scratchDir: path.join(scratchDir, "review"),
        repoDir: checkout.repoDir,
        cargoTargetDir: cfg.cargoTargetDir,
        prompt,
        maxIterations: 20,
        timeoutMs: cfg.timeoutMs,
        gitAuthorName,
        gitAuthorEmail,
      });
      const parsed = parseHermesJson(hr.stdout);
      const verdict = String(parsed?.verdict || (hr.error ? "error" : "comment"));
      const summary = String(parsed?.summary || (hr.error ? `Review error: ${hr.stderr || hr.error}` : "AI review completed")).slice(0, 500);
      const markdown = String(parsed?.markdown || parsed?.summary || "").trim();

      let commentId = state.review_comment_id;
      if (markdown) {
        const header = `${REVIEW_MARKER}\n### Neo AI Review (\`${headSha.slice(0, 7)}\` · **${verdict}**)\n\n`;
        const cm = postOrUpdateComment(cfg, repo, number, REVIEW_MARKER, header + markdown, commentId);
        if (cm.ok && cm.comment_id) {
          commentId = cm.comment_id;
          state.review_comment_id = commentId;
        }
      }

      if (!state.reviewed_shas.includes(headSha)) state.reviewed_shas.push(headSha);
      writePrState(cfg, repo, number, state);

      const decision =
        parsed?.decision && parsed.decision.title
          ? {
              kind: "pr_decision",
              ref_key: `pr-decision:${repo}#${number}:${headSha}:review`,
              title: String(parsed.decision.title),
              summary: String(parsed.decision.summary || summary),
              options: Array.isArray(parsed.decision.options) ? parsed.decision.options : [],
              payload: {
                repo,
                pr_number: number,
                head_sha: headSha,
                html_url: pr.html_url || "",
                author_login: pr.user?.login || "",
                author_id: pr.user?.id || null,
              },
            }
          : null;

      writeResultFile(cfg, `pr-assist-${number}`, {
        kind: "pr_assist",
        repo,
        pr_number: number,
        head_sha: headSha,
        review_status: verdict === "approve" ? "approved" : verdict === "request_changes" ? "changes_requested" : verdict === "needs_decision" ? "needs_decision" : verdict === "error" ? "error" : "reviewed",
        review_sha: headSha,
        review_summary: markdown || summary,
        review_comment_id: commentId,
        decision,
        notify:
          !decision && verdict === "request_changes"
            ? {
                title: `AI review flagged issues on ${repo}#${number}`,
                body: summary.slice(0, 180),
                url: "/admin/prs",
              }
            : null,
      });
      return { outcome: "reviewed", verdict, repo, pr_number: number };
    }

    return { skipped: "nothing_to_do", repo, pr_number: number };
  } finally {
    fs.rmSync(scratchDir, { recursive: true, force: true });
  }
}

/** Drain manual/decision-triggered jobs from <dataDir>/queue/pr-assist/. */
function drainManualJobs(cfg) {
  let names = [];
  try {
    names = fs.readdirSync(cfg.queueDir).filter((f) => f.endsWith(".json") && !f.includes(".tmp-")).sort();
  } catch {
    return [];
  }
  const doneDir = path.join(cfg.dataDir, "queue", "done");
  const failedDir = path.join(cfg.dataDir, "queue", "failed");
  fs.mkdirSync(doneDir, { recursive: true });
  fs.mkdirSync(failedDir, { recursive: true });

  const results = [];
  for (const name of names) {
    const src = path.join(cfg.queueDir, name);
    let job;
    try {
      job = JSON.parse(fs.readFileSync(src, "utf8"));
    } catch {
      try {
        fs.renameSync(src, path.join(failedDir, `pr-assist-${name}`));
      } catch {
        /* ignore */
      }
      continue;
    }
    try {
      if (job.action === "sync") {
        results.push({ action: "sync", ok: true });
      } else {
        const target = findTarget(cfg.targets, job.repo);
        if (!target) throw new Error(`target ${job.repo} not configured`);
        const prRes = callPrApi(cfg, { method: "GET", path: `/repos/${target.upstream}/pulls/${job.pr_number}` });
        if (!prRes.ok || prRes.status !== 200 || !prRes.data) {
          throw new Error(`failed to fetch PR #${job.pr_number} (HTTP ${prRes.status})`);
        }
        const pr = prRes.data;
        const ckRes = callPrApi(cfg, {
          method: "GET",
          path: `/repos/${target.upstream}/commits/${pr.head?.sha}/check-runs?per_page=50`,
        });
        const checksSummary = summarizeChecks(ckRes.ok ? ckRes.data?.check_runs : []);
        const out = assistSinglePr(cfg, target, pr, checksSummary, {
          mode: job.action || "review_and_fix",
          approved: Boolean(job.approved),
          decisionContext: job.choice ? { choice: job.choice, note: job.note || "" } : null,
        });
        results.push({ action: job.action, ...out });
      }
      fs.renameSync(src, path.join(doneDir, `pr-assist-${name}`));
    } catch (err) {
      log(`manual job ${name} failed: ${err.message || err}`);
      try {
        fs.renameSync(src, path.join(failedDir, `pr-assist-${name}`));
      } catch {
        /* ignore */
      }
      results.push({ action: job.action, error: err.message || String(err) });
    }
  }
  return results;
}

/** Main entry point for `neo-autofix-worker --pr-assist`. */
export function runPrAssist(cfg = prAssistConfig()) {
  if (!cfg.enabled) return { skipped: "disabled" };
  if (!cfg.targets.length) return { skipped: "no_targets" };

  const manualResults = drainManualJobs(cfg);
  const summary = [];
  let lastTokenError = null;
  const syncErrors = [];

  for (const target of cfg.targets) {
    const listRes = callPrApi(cfg, {
      method: "GET",
      path: `/repos/${target.upstream}/pulls?state=open&per_page=30`,
    });
    if (listRes.token_error) lastTokenError = listRes.token_error;
    if (!listRes.ok || listRes.status !== 200 || !Array.isArray(listRes.data)) {
      const errMsg = listRes.reason || listRes.error || `HTTP ${listRes.status}`;
      log(`skip ${target.upstream}: failed to list open PRs (${errMsg})`);
      syncErrors.push(`${target.upstream}: ${errMsg}`);
      summary.push({ repo: target.upstream, error: errMsg });
      continue;
    }

    const syncedPrs = [];
    const decisions = [];

    for (const pr of listRes.data) {
      const headSha = String(pr.head?.sha || "");
      const authorLogin = String(pr.user?.login || "");
      const authorId = pr.user?.id != null ? Number(pr.user.id) : null;
      const trust = checkAuthorTrust(cfg, target, authorLogin, authorId);

      const ckRes = /^[0-9a-f]{40}$/.test(headSha)
        ? callPrApi(cfg, { method: "GET", path: `/repos/${target.upstream}/commits/${headSha}/check-runs?per_page=50` })
        : { ok: false };
      const checksSummary = summarizeChecks(ckRes.ok ? ckRes.data?.check_runs : []);

      syncedPrs.push({
        repo: target.upstream,
        number: Number(pr.number),
        title: String(pr.title || ""),
        body: String(pr.body || "").slice(0, 8000),
        author_login: authorLogin,
        author_id: authorId,
        state: String(pr.state || "open"),
        draft: Boolean(pr.draft),
        trusted: trust.trusted,
        head_sha: headSha,
        head_ref: String(pr.head?.ref || ""),
        head_repo: pr.head?.repo?.full_name || null,
        head_clone_url: pr.head?.repo?.clone_url || null,
        base_ref: String(pr.base?.ref || target.baseRef || ""),
        maintainer_can_modify: Boolean(pr.maintainer_can_modify),
        html_url: pr.html_url || null,
        labels: (pr.labels || []).map((l) => String(l.name || "")),
        checks_status: checksSummary.status,
        checks: checksSummary.checks,
        updated_at: pr.updated_at || new Date().toISOString(),
      });

      if (!trust.trusted) {
        const isMismatch = trust.reason.startsWith("id_mismatch");
        decisions.push({
          kind: isMismatch ? "pr_author_id_mismatch" : "pr_untrusted_run",
          ref_key: `pr-untrusted:${target.upstream}#${pr.number}:${headSha}`,
          repo: target.upstream,
          pr_number: Number(pr.number),
          title: isMismatch
            ? `Author ID mismatch on ${target.upstream}#${pr.number}`
            : `Approve AI review & autofix for ${target.upstream}#${pr.number}?`,
          summary: isMismatch
            ? `@${authorLogin} (${trust.reason}). Refused automatic execution.`
            : `PR "${pr.title}" by @${authorLogin} is not on your trusted authors whitelist. No code was executed.`,
          options: isMismatch
            ? [{ value: "ignore", label: "Ignore", tone: "secondary" }]
            : [
                { value: "trust_and_run", label: `Trust @${authorLogin} & run`, tone: "primary" },
                { value: "run_once", label: "Run once", tone: "secondary" },
                { value: "ignore", label: "Ignore", tone: "secondary" },
              ],
          payload: {
            repo: target.upstream,
            pr_number: Number(pr.number),
            head_sha: headSha,
            author_login: authorLogin,
            author_id: authorId,
            html_url: pr.html_url || "",
          },
        });
        summary.push({ repo: target.upstream, pr_number: pr.number, outcome: "untrusted_blocked", reason: trust.reason });
        continue;
      }

      // Trusted author: run checks + autofix + AI review inside sandbox
      try {
        const out = assistSinglePr(cfg, target, pr, checksSummary, { mode: "auto", approved: false });
        summary.push(out);
      } catch (err) {
        log(`assist failed on ${target.upstream}#${pr.number}: ${err.message || err}`);
        summary.push({ repo: target.upstream, pr_number: pr.number, error: err.message || String(err) });
      }
    }

    writeResultFile(cfg, `pr-sync-${target.upstream.replace(/[^A-Za-z0-9_-]/g, "_")}`, {
      kind: "pr_sync",
      repo: target.upstream,
      full_sync: true,
      pull_requests: syncedPrs,
      decisions,
    });
  }

  try {
    const statusFile = path.join(cfg.dataDir, "state", "pr-assist-status.json");
    fs.mkdirSync(path.dirname(statusFile), { recursive: true });
    atomicWriteJson(
      statusFile,
      {
        synced_at: new Date().toISOString(),
        token_error: lastTokenError,
        errors: syncErrors,
        pr_count: summary.length,
      },
      0o660,
    );
  } catch {
    /* best effort */
  }

  return { manual: manualResults, prs: summary };
}
