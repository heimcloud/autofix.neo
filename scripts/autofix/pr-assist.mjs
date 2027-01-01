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
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { loadDynamicRepos, findTarget, forkOwner, LOGIN_RE } from "../../app/lib/targets.js";
import { redactIdentifyingDetails, findIdentifierHits, getExtraRedactSlugs } from "../../app/lib/redact.js";
import { atomicWriteJson } from "../../app/lib/queue-control.js";
import { runHermesSandboxed } from "./sandbox.mjs";

const TRUE = ["1", "true", "yes", "on"];
const FALSE = ["0", "false", "no", "off"];

export const REVIEW_MARKER = "<!-- neo-ai-review -->";
export const AUTOFIX_MARKER = "<!-- neo-pr-autofix -->";
export const WATCHER_MARKER = "<!-- neo-watcher -->";
export const ISSUE_FIX_MARKER = "<!-- neo-issue-fix -->";
export const AUTO_MERGE_MARKER = "<!-- neo-auto-merge -->";

export function prAssistConfig(env = process.env) {
  const dataDir = env.OPS_DATA_DIR || "/var/neo/DATA/AppData/autofix";
  const targets = loadDynamicRepos(env);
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
    watchersFile: env.OPS_WATCHERS_FILE || path.join(dataDir, "state", "watchers.json"),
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

/** Make read-only Nix-store copies (e.g. bundled skills) writable before rmSync. */
function safeRmSync(dir) {
  if (!dir) return;
  try {
    spawnSync("chmod", ["-R", "u+w", dir], { stdio: "ignore", timeout: 15_000 });
  } catch {
    /* ignore */
  }
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

/** Call neo-autofix-pr with one REST request JSON on stdin. */
export function callPrApi(cfg, req) {
  const env = {
    ...process.env,
    OPS_PR_ASSIST: "1",
    OPS_DATA_DIR: cfg.dataDir,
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
  const r = spawnSync("bash", [script, `origin/${baseRef}..HEAD`], {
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

/**
 * Mandatory fail-closed personal-data censorship pass for EVERY text posted to
 * a public GitHub issue, pull request, or comment.
 *
 * Pipeline:
 *  1. Deterministic pre-redaction (`redactIdentifyingDetails`) strips known
 *     slugs, configured hostnames/names/patterns, emails, IPs, phones, URLs,
 *     home paths, SSH user@host strings, and board metadata before Hermes sees
 *     the text.
 *  2. Sandboxed Hermes (`autofix-censor` skill in an empty workspace with zero
 *     tokens and zero repo access) strips arbitrary personal names, unknown
 *     hostnames, company/customer names, private app names, and internal card
 *     metadata while preserving technical content.
 *  3. Deterministic post-redaction + fail-closed `findIdentifierHits` gate.
 *
 * Fails closed: if Hermes errors, times out, returns invalid JSON, or any
 * identifier hit remains, returns `{ ok: false, reason }` and NEVER falls back
 * to posting uncensored text.
 */
export function censorForPublicGithub(cfg, { kind = "issue", repo = "", title = "", body = "" } = {}) {
  const slugs = getExtraRedactSlugs();
  const preTitle = title ? redactIdentifyingDetails(String(title), { knownSlugs: slugs }).trim() : "";
  const preBody = redactIdentifyingDetails(String(body || ""), { knownSlugs: slugs }).trim();
  const needsTitle = kind === "issue" || kind === "pr";

  fs.mkdirSync(cfg.scratchRoot, { recursive: true });
  const scratchDir = fs.mkdtempSync(path.join(cfg.scratchRoot, `censor-${kind}-`));
  try {
    const emptyRepoDir = path.join(scratchDir, "empty");
    fs.mkdirSync(emptyRepoDir, { recursive: true, mode: 0o700 });
    const prompt = [
      `Use the autofix-censor skill to strictly censor all personal, customer, and private infrastructure data before posting this ${kind} to the public GitHub repository ${repo || "(public repo)"}.`,
      `Content kind: ${kind}`,
      "Rules reminder: remove ALL person names (first, last, full, nicknames), ALL private hostnames/server names, ALL company/customer names, ALL internal board/card headers and ticket numbers, ALL private/internal app names, emails, phone numbers, addresses, private IPs, private domains/URLs, home paths, and secrets. Keep all technical details intact. Do NOT run any shell commands or tools.",
      needsTitle ? `Title:\n${preTitle}` : "",
      `Body:\n${preBody}`,
      'Respond ONLY with one fenced ```json block: {"status":"clean","title":"...","body":"...","redacted_categories":["..."]}',
    ]
      .filter(Boolean)
      .join("\n\n");

    const hr = runHermesSandboxed({
      hermesBin: cfg.hermesBin,
      bwrapBin: cfg.bwrapBin,
      sandbox: cfg.sandbox,
      sourceHermesHome: cfg.hermesHome,
      scratchDir: path.join(scratchDir, "censor"),
      repoDir: emptyRepoDir,
      cargoTargetDir: "",
      prompt,
      skill: "autofix-censor",
      maxIterations: 4,
      timeoutMs: Math.min(cfg.timeoutMs || 180_000, 180_000),
      gitAuthorName: cfg.botLogin || "autofix-bot",
      gitAuthorEmail: `${cfg.botLogin || "autofix-bot"}@users.noreply.github.com`,
      skillNames: ["autofix-censor"],
    });

    const parsed = parseHermesJson(hr.stdout);
    if (hr.error || (hr.status != null && hr.status !== 0)) {
      const detail = String(hr.error || hr.stderr || `exit ${hr.status}`).slice(0, 200);
      return { ok: false, reason: `pii_censor_hermes_failed: ${detail}` };
    }
    if (!parsed || String(parsed.status || "").toLowerCase() !== "clean") {
      return { ok: false, reason: `pii_censor_refused: status=${String(parsed?.status || "missing")}` };
    }

    const rawOutTitle = needsTitle ? String(parsed.title || "").replace(/\s+/g, " ").trim() : "";
    const rawOutBody = String(parsed.body || "").trim();
    if (needsTitle && !rawOutTitle) {
      return { ok: false, reason: "pii_censor_empty_title" };
    }
    if (!rawOutBody) {
      return { ok: false, reason: "pii_censor_empty_body" };
    }

    const cleanTitle = needsTitle
      ? redactIdentifyingDetails(rawOutTitle, { knownSlugs: slugs }).replace(/\s+/g, " ").trim().slice(0, 240)
      : "";
    const cleanBody = redactIdentifyingDetails(rawOutBody, { knownSlugs: slugs }).trim();
    const hits = findIdentifierHits(`${cleanTitle}\n${cleanBody}`, { knownSlugs: slugs });
    if (hits.length) {
      return { ok: false, reason: `pii_censor_gate_blocked: ${hits.join(",")}` };
    }

    return {
      ok: true,
      title: cleanTitle,
      body: cleanBody,
      redacted_categories: Array.isArray(parsed.redacted_categories)
        ? parsed.redacted_categories.map((x) => String(x).slice(0, 40)).slice(0, 20)
        : [],
    };
  } finally {
    safeRmSync(scratchDir);
  }
}

function postOrUpdateComment(cfg, repo, number, marker, bodyText, knownCommentId = null) {
  const censored = censorForPublicGithub(cfg, { kind: "comment", repo, body: bodyText });
  if (!censored.ok) {
    log(`comment blocked by PII censor on ${repo}#${number}: ${censored.reason}`);
    return { ok: false, reason: `comment blocked by PII censor (${censored.reason})` };
  }
  const fullBody = censored.body.includes(marker) ? censored.body : `${marker}\n${censored.body}`;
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
  const reason = created.reason || created.error || created.data?.message || `HTTP ${created.status}`;
  log(`comment post failed on ${repo}#${number}: ${reason}`);
  return { ok: false, reason };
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
        skill: "autofix-pr-fix",
        maxIterations: 35,
        timeoutMs: cfg.timeoutMs,
        gitAuthorName,
        gitAuthorEmail,
      });
      const parsed = parseHermesJson(hr.stdout);
      const hermesFailed = Boolean(hr.error || (hr.status != null && hr.status !== 0));
      const outcome = String(parsed?.outcome || (hermesFailed ? "error" : "comment_only"));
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
        skill: "autofix-pr-review",
        maxIterations: 20,
        timeoutMs: cfg.timeoutMs,
        gitAuthorName,
        gitAuthorEmail,
      });
      const parsed = parseHermesJson(hr.stdout);
      const hermesFailed = Boolean(hr.error || (hr.status != null && hr.status !== 0));
      const verdict = String(parsed?.verdict || (hermesFailed ? "error" : "comment"));
      const summary = String(parsed?.summary || (hermesFailed ? `Review error: ${hr.stderr || hr.error || `exit ${hr.status}`}` : "AI review completed")).slice(0, 500);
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
    safeRmSync(scratchDir);
  }
}

function cloneRepoAtBase(cfg, target, branchName, scratchDir) {
  const repoDir = path.join(scratchDir, "repo");
  const upstreamUrl = cfg.githubBase
    ? `${cfg.githubBase.replace(/\/+$/, "")}/${target.upstream}.git`
    : `https://github.com/${target.upstream}.git`;
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
  const c1 = spawnSync("git", ["clone", "--no-tags", upstreamUrl, repoDir], { encoding: "utf8", timeout: 180_000, env });
  if (c1.status !== 0) throw new Error(`git clone upstream failed: ${(c1.stderr || c1.error?.message || "").slice(0, 300)}`);
  let baseRef = target.baseRef;
  if (!baseRef) {
    const sym = spawnSync("git", ["symbolic-ref", "--short", "HEAD"], { cwd: repoDir, encoding: "utf8", env });
    baseRef = (sym.stdout || "").trim() || "main";
  } else {
    spawnSync("git", ["checkout", baseRef], { cwd: repoDir, encoding: "utf8", env });
  }
  const baseSha = spawnSync("git", ["rev-parse", "HEAD"], { cwd: repoDir, encoding: "utf8", env }).stdout.trim();
  const co = spawnSync("git", ["checkout", "-b", branchName], { cwd: repoDir, encoding: "utf8", env });
  if (co.status !== 0) throw new Error(`git checkout -b ${branchName} failed: ${(co.stderr || "").slice(0, 200)}`);
  return { repoDir, baseRef, baseSha };
}

function openBotPr(cfg, target, { branch, baseRef, title, body, marker }) {
  const censored = censorForPublicGithub(cfg, {
    kind: "pr",
    repo: target.upstream,
    title: String(title || "Automated update"),
    body: String(body || ""),
  });
  if (!censored.ok) {
    log(`PR creation blocked by PII censor on ${target.upstream}: ${censored.reason}`);
    return { ok: false, reason: `PR blocked by PII censor (${censored.reason})` };
  }
  const safeTitle = censored.title.slice(0, 240);
  const fullBody = censored.body.includes(marker) ? censored.body : `${marker}\n${censored.body}`;
  const head = target.fork ? `${target.fork.split("/")[0]}:${branch}` : branch;
  const payload = { title: safeTitle, body: fullBody, head, base: baseRef };
  if (target.fork && target.fork.split("/")[1] !== target.upstream.split("/")[1]) {
    payload.head_repo = target.fork;
  }
  const res = callPrApi(cfg, { method: "POST", path: `/repos/${target.upstream}/pulls`, body: payload });
  if (!res.ok || res.status < 200 || res.status >= 300) {
    return { ok: false, reason: res.reason || res.error || res.data?.message || `HTTP ${res.status}` };
  }
  return { ok: true, number: Number(res.data?.number || 0), url: res.data?.html_url || "" };
}

/** Strip Hermes CLI session footer noise from fallback error/summary strings. */
export function cleanHermesText(text, fallback = "") {
  const cleaned = String(text || "")
    .replace(/^\s*session_id:\s*local-[0-9a-f]+\s*$/gim, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return cleaned || fallback;
}

/** Pick the best configured target for a report or feature request. */
export function pickTargetForReport(targets, preferredSlug, hintText = "") {
  const active = (targets || []).filter((t) => t && t.enabled !== false);
  const pool = active.length ? active : (targets || []).filter(Boolean);
  if (!pool.length) return null;
  if (preferredSlug) {
    const exact = findTarget(pool, preferredSlug);
    if (exact) return exact;
  }
  const lower = String(hintText || "").toLowerCase();
  if (lower) {
    const named = pool
      .map((t) => ({ target: t, name: String(t.upstream || "").split("/")[1]?.toLowerCase().replace(/\.neo$/, "") || "" }))
      .filter((x) => x.name && x.name !== "neo" && x.name.length >= 3)
      .sort((a, b) => b.name.length - a.name.length);
    for (const item of named) {
      if (lower.includes(item.name)) return item.target;
    }
  }
  return pool.find((t) => String(t.upstream || "").toLowerCase().endsWith("/neo")) || pool[0];
}

/** Normalize 1-4 deep-analysis repair/feature options into a strict schema. */
export function normalizeAnalysisOptions(rawOptions) {
  if (!Array.isArray(rawOptions)) return [];
  const out = [];
  const seenIds = new Set();
  for (let i = 0; i < rawOptions.length && out.length < 4; i += 1) {
    const o = rawOptions[i];
    if (!o || typeof o !== "object") continue;
    const rawId = String(o.id || `opt_${out.length + 1}`)
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, "_");
    const id = rawId && rawId !== "ignore" && rawId !== "dismiss" && !seenIds.has(rawId) ? rawId : `opt_${out.length + 1}`;
    const label = String(o.label || o.title || "").replace(/\s+/g, " ").trim().slice(0, 72);
    const description = String(o.description || o.tradeoff || "").replace(/\s+/g, " ").trim().slice(0, 400);
    const plan = String(o.plan || description || label).trim().slice(0, 2000);
    if (!label) continue;
    seenIds.add(id);
    out.push({
      id,
      label,
      recommended: Boolean(o.recommended) || out.length === 0,
      description,
      plan,
    });
  }
  // Ensure exactly one option is marked recommended (first recommended, else first)
  let hasRec = false;
  for (const o of out) {
    if (o.recommended && !hasRec) hasRec = true;
    else o.recommended = false;
  }
  if (out.length && !hasRec) out[0].recommended = true;
  return out;
}

function tryPrAssistLock(cfg) {
  const lockPath = path.join(cfg.stateDir, "pr-assist.lock");
  fs.mkdirSync(cfg.stateDir, { recursive: true });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = fs.openSync(lockPath, "wx", 0o600);
      fs.writeFileSync(fd, String(process.pid));
      return { fd, lockPath };
    } catch (err) {
      if (err.code !== "EEXIST") return null;
      let pid = 0;
      try {
        pid = Number(fs.readFileSync(lockPath, "utf8").trim());
      } catch {
        /* ignore */
      }
      let alive = false;
      if (pid > 0 && pid !== process.pid) {
        try {
          process.kill(pid, 0);
          alive = true;
        } catch (e) {
          alive = e.code === "EPERM";
        }
      }
      if (alive) return null;
      try {
        fs.unlinkSync(lockPath);
      } catch {
        /* ignore */
      }
    }
  }
  return null;
}

function releasePrAssistLock(lock) {
  if (!lock) return;
  try {
    fs.closeSync(lock.fd);
  } catch {
    /* ignore */
  }
  try {
    fs.unlinkSync(lock.lockPath);
  } catch {
    /* ignore */
  }
}

/**
 * Deeply inspect a repository checkout for a bug report, incident, feature
 * request, or GitHub issue BEFORE bothering the owner.
 *
 * Outcomes:
 *  - no_problem: already fixed on base branch, duplicate, or not a real issue
 *                (suppressed from Inbox — no pending decision or push alert).
 *  - needs_choice: 2-sentence plain-English summary + 1-3 concrete repair or
 *                  implementation options for one-tap selection & auto-merge.
 */
export function runDeepAnalysis(
  cfg,
  target,
  {
    kind = "report",
    incidentId = null,
    issue = null,
    title = "",
    body = "",
    unit = "",
    requestType = "bug",
    recentDecisions = [],
    openPrs = [],
  } = {},
) {
  const repo = target.upstream;
  const tag = kind === "issue" && issue ? `analyze-issue-${issue.number}` : `analyze-report-${incidentId || Date.now()}`;
  fs.mkdirSync(cfg.scratchRoot, { recursive: true });
  const scratchDir = fs.mkdtempSync(path.join(cfg.scratchRoot, `${tag}-`));
  try {
    const { repoDir, baseRef } = cloneRepoAtBase(cfg, target, `autofix/analyze-tmp`, scratchDir);
    const gitAuthorName = cfg.botLogin || "autofix-bot";
    const gitAuthorEmail = `${gitAuthorName}@users.noreply.github.com`;

    const existingLines = [];
    if (Array.isArray(recentDecisions) && recentDecisions.length) {
      existingLines.push(
        "Recent/pending Inbox decisions (check for duplicates):",
        ...recentDecisions.slice(0, 12).map((d) => `- [${d.status}] ${d.repo || ""}: ${d.title} — ${d.summary}`),
      );
    }
    if (Array.isArray(openPrs) && openPrs.length) {
      existingLines.push(
        "Currently open pull requests on this repository:",
        ...openPrs.slice(0, 12).map((p) => `- PR #${p.number}: ${p.title}`),
      );
    }

    const prompt = [
      `Use the autofix-analyze skill to perform a deep, code-grounded analysis on repository ${repo} (base branch: ${baseRef}).`,
      `Input kind: ${kind === "issue" ? `GitHub issue #${issue?.number}` : requestType === "feature" ? "Feature request" : "Incident / bug report"}`,
      unit ? `Failing unit/component: ${unit}` : "",
      `Title: ${String(title || issue?.title || "(untitled)").slice(0, 240)}`,
      `Details:\n${String(body || issue?.body || "(empty)").slice(0, 6000)}`,
      target.custom_instructions ? `Repo instructions: ${target.custom_instructions}` : "",
      existingLines.length ? existingLines.join("\n") : "",
      "Inspect the actual codebase files and recent git history (`git log -n 25 --oneline`). Do NOT guess from the report alone. Do NOT edit files or commit.",
      "If this is already fixed on the current base branch, a duplicate of an open PR/decision, or not a real problem, return outcome='no_problem'.",
      "Otherwise return outcome='needs_choice' with a crisp 2-sentence summary and 1 to 3 concrete repair/implementation options (with trade-offs and technical plans).",
    ]
      .filter(Boolean)
      .join("\n\n");

    const hr = runHermesSandboxed({
      hermesBin: cfg.hermesBin,
      bwrapBin: cfg.bwrapBin,
      sandbox: cfg.sandbox,
      sourceHermesHome: cfg.hermesHome,
      scratchDir: path.join(scratchDir, "analyze"),
      repoDir,
      cargoTargetDir: cfg.cargoTargetDir,
      prompt,
      skill: "autofix-analyze",
      maxIterations: 25,
      timeoutMs: Math.min(cfg.timeoutMs || 900_000, 900_000),
      gitAuthorName,
      gitAuthorEmail,
      skillNames: ["autofix-analyze"],
    });

    const parsed = parseHermesJson(hr.stdout);
    const hermesFailed = Boolean(hr.error || (hr.status != null && hr.status !== 0));
    const outcome = String(parsed?.outcome || "").toLowerCase();

    if (outcome === "no_problem" || outcome === "already_fixed" || outcome === "duplicate") {
      const reason = cleanHermesText(
        parsed?.reason || parsed?.summary || "Verified against the codebase: no action needed.",
        "Verified against the codebase: no action needed.",
      ).slice(0, 400);
      writeResultFile(cfg, tag, {
        kind: kind === "issue" ? "issue_analysis" : "report_analysis",
        repo,
        incident_id: incidentId || null,
        issue_number: issue ? Number(issue.number) : null,
        status: "no_problem",
        title: String(parsed?.title || title || issue?.title || "").slice(0, 160),
        summary: reason,
        decision: null,
      });
      return { outcome: "no_problem", repo, incident_id: incidentId, issue_number: issue?.number || null, summary: reason };
    }

    const repairOptions = normalizeAnalysisOptions(parsed?.options);
    if (outcome === "needs_choice" && repairOptions.length > 0) {
      const cleanTitle = String(parsed?.title || title || issue?.title || "Analyzed issue").replace(/\s+/g, " ").trim().slice(0, 140);
      const cleanSummary = cleanHermesText(parsed?.summary || "", "Analyzed against the codebase. Choose an option below to implement and auto-merge.").slice(0, 500);
      const issueBody = String(parsed?.issue_body || cleanSummary).trim().slice(0, 12000);
      const reqKind = parsed?.kind === "feature" || requestType === "feature" ? "feature" : "bug";
      const buttonOptions = [
        ...repairOptions.map((o) => ({
          value: o.id,
          label: o.label,
          tone: o.recommended ? "primary" : "secondary",
        })),
        { value: "ignore", label: "Not a problem", tone: "secondary" },
      ];
      const refKey = kind === "issue" && issue ? `issue-options:${repo}#${issue.number}` : `report-options:${incidentId}`;
      writeResultFile(cfg, tag, {
        kind: kind === "issue" ? "issue_analysis" : "report_analysis",
        repo,
        incident_id: incidentId || null,
        issue_number: issue ? Number(issue.number) : null,
        status: "needs_choice",
        title: cleanTitle,
        summary: cleanSummary,
        decision: {
          kind: kind === "issue" ? "issue_options" : "report_options",
          ref_key: refKey,
          repo,
          pr_number: issue ? Number(issue.number) : null,
          incident_id: incidentId || null,
          title: cleanTitle,
          summary: cleanSummary,
          options: buttonOptions,
          payload: {
            incident_id: incidentId || null,
            issue_number: issue ? Number(issue.number) : null,
            repo,
            default_repo: repo,
            html_url: issue?.html_url || "",
            request_type: reqKind,
            issue_title: cleanTitle,
            issue_body: issueBody,
            analysis_summary: cleanSummary,
            repair_options: repairOptions,
          },
        },
      });
      return { outcome: "needs_choice", repo, incident_id: incidentId, issue_number: issue?.number || null, options: repairOptions.length };
    }

    // Fallback when Hermes errored or returned unparseable JSON: raise a clean fallback decision (no raw session_id).
    const errReason = cleanHermesText(
      parsed?.summary || hr.error || hr.stderr || hr.stdout,
      hermesFailed ? `Analysis failed (exit ${hr.status ?? "?"})` : "Deep analysis did not return structured options.",
    ).slice(0, 320);
    const fallbackTitle = String(title || issue?.title || "Incoming report").replace(/\s+/g, " ").trim().slice(0, 140);
    const refKey = kind === "issue" && issue ? `issue-options:${repo}#${issue.number}` : `report-options:${incidentId}`;
    const fallbackOpt = {
      id: "opt_1",
      label: "Investigate, fix & auto-merge",
      recommended: true,
      description: "Let Hermes investigate the repository, open a PR with the fix, and merge it automatically once CI passes.",
      plan: `Investigate and resolve: ${fallbackTitle}`,
    };
    writeResultFile(cfg, tag, {
      kind: kind === "issue" ? "issue_analysis" : "report_analysis",
      repo,
      incident_id: incidentId || null,
      issue_number: issue ? Number(issue.number) : null,
      status: "error",
      title: fallbackTitle,
      summary: errReason,
      decision: {
        kind: kind === "issue" ? "issue_options" : "report_options",
        ref_key: refKey,
        repo,
        pr_number: issue ? Number(issue.number) : null,
        incident_id: incidentId || null,
        title: fallbackTitle,
        summary: `Automatic analysis could not finish (${errReason}). You can still run a fix & auto-merge or dismiss.`,
        options: [
          { value: "opt_1", label: fallbackOpt.label, tone: "primary" },
          { value: "ignore", label: "Dismiss", tone: "secondary" },
        ],
        payload: {
          incident_id: incidentId || null,
          issue_number: issue ? Number(issue.number) : null,
          repo,
          default_repo: repo,
          html_url: issue?.html_url || "",
          request_type: requestType,
          issue_title: fallbackTitle,
          issue_body: String(body || issue?.body || "").slice(0, 6000),
          analysis_summary: errReason,
          repair_options: [fallbackOpt],
        },
      },
    });
    return { outcome: "error", repo, reason: errReason };
  } finally {
    safeRmSync(scratchDir);
  }
}

/** Run sandboxed Hermes to fix a GitHub issue and open a PR referencing Fixes #N. */
export function runIssueFix(cfg, target, issue, { note = "", chosenOption = null, autoMerge = false, incidentId = null } = {}) {
  const repo = target.upstream;
  const num = Number(issue.number);
  const branch = `autofix/issue-${num}`;
  fs.mkdirSync(cfg.scratchRoot, { recursive: true });
  const scratchDir = fs.mkdtempSync(path.join(cfg.scratchRoot, `issue-${num}-`));
  try {
    const { repoDir, baseRef, baseSha } = cloneRepoAtBase(cfg, target, branch, scratchDir);
    const gitAuthorName = cfg.botLogin || "autofix-bot";
    const gitAuthorEmail = `${gitAuthorName}@users.noreply.github.com`;
    const optionBlock = chosenOption
      ? [
          `Approved option chosen by the owner: ${chosenOption.label || chosenOption.id}`,
          chosenOption.description ? `Summary: ${chosenOption.description}` : "",
          chosenOption.plan ? `Implementation plan:\n${chosenOption.plan}` : "",
        ]
          .filter(Boolean)
          .join("\n")
      : "";
    const prompt = [
      `Use the autofix-issue-fix skill to resolve GitHub issue #${num} in ${repo}.`,
      `Issue title: ${issue.title}`,
      `Issue body:\n${String(issue.body || "(empty)").slice(0, 5000)}`,
      optionBlock,
      target.custom_instructions ? `Repo instructions: ${target.custom_instructions}` : "",
      note ? `Owner instruction: ${note}` : "",
      `Base branch: ${baseRef}. Do NOT push; commit ALL changes cleanly on branch ${branch} before finishing (git status must be clean and HEAD must be ahead of ${baseSha.slice(0, 8)}).`,
      "Privacy rule: NEVER include personal names, private hostnames, company/customer names, internal ticket/board IDs, emails, phone numbers, private IPs (use RFC 5737 192.0.2.x / 198.51.100.x / 203.0.113.x or 127.0.0.1 in tests/examples), or secrets in code, comments, commit messages, PR title, or PR body.",
    ]
      .filter(Boolean)
      .join("\n\n");

    const runFixHermes = (promptText, maxIter = 35) =>
      runHermesSandboxed({
        hermesBin: cfg.hermesBin,
        bwrapBin: cfg.bwrapBin,
        sandbox: cfg.sandbox,
        sourceHermesHome: cfg.hermesHome,
        scratchDir: path.join(scratchDir, "fix"),
        repoDir,
        cargoTargetDir: cfg.cargoTargetDir,
        prompt: promptText,
        skill: "autofix-issue-fix",
        maxIterations: maxIter,
        timeoutMs: cfg.timeoutMs,
        gitAuthorName,
        gitAuthorEmail,
        skillNames: ["autofix-issue-fix", "autofix-pr-fix"],
      });

    let hr = runFixHermes(prompt, 35);
    let parsed = parseHermesJson(hr.stdout);
    let hermesFailed = Boolean(hr.error || (hr.status != null && hr.status !== 0));
    let outcome = String(parsed?.outcome || (hermesFailed ? "error" : "cannot_fix"));

    // Recovery 1: Hermes edited files and reported fixed, but forgot to git commit.
    if (outcome === "fixed") {
      const curSha = spawnSync("git", ["rev-parse", "HEAD"], { cwd: repoDir, encoding: "utf8" }).stdout.trim();
      const dirty = spawnSync("git", ["status", "--porcelain"], { cwd: repoDir, encoding: "utf8" }).stdout.trim();
      if (curSha === baseSha && dirty) {
        log(`issue #${num}: Hermes left uncommitted changes; running commit recovery turn`);
        const retryHr = runFixHermes(
          `You edited files for issue #${num} on branch ${branch} in ${repo} but did not commit them (git status is dirty and HEAD is still at base). Stage your verified changes, create a clean commit matching repo rules (AGENTS.md / tools/ci/commits.sh), do NOT push, and return the JSON result.`,
          10,
        );
        const retryParsed = parseHermesJson(retryHr.stdout);
        if (retryParsed) parsed = retryParsed;
        hr = retryHr;
        outcome = String(parsed?.outcome || outcome);
      }
    }

    if (outcome === "needs_decision" && parsed?.decision) {
      writeResultFile(cfg, `issue-fix-${num}`, {
        kind: "issue_fix",
        repo,
        issue_number: num,
        incident_id: incidentId || null,
        title: issue.title,
        status: "needs_decision",
        summary: cleanHermesText(parsed.summary, "Needs human decision"),
        decision: {
          kind: "issue_decision",
          ref_key: `issue-decision:${repo}#${num}`,
          title: String(parsed.decision.title || `Decision needed on ${repo}#${num}`),
          summary: String(parsed.decision.summary || parsed.summary || ""),
          options: Array.isArray(parsed.decision.options) ? parsed.decision.options : [],
          payload: { repo, issue_number: num, html_url: issue.html_url || "" },
        },
      });
      return { outcome: "needs_decision", repo, issue_number: num };
    }

    if (outcome === "fixed") {
      let push = callPrPush(cfg, { mode: "new_branch", repo, branch, base_sha: baseSha, repo_dir: repoDir });
      // Recovery 2: Redaction gate blocked push — give Hermes one chance to remove the masked hit category.
      if (!push.ok && Array.isArray(push.hits) && push.hits.length) {
        log(`issue #${num}: push blocked by redaction gate (${push.hits.join(", ")}); running cleanup turn`);
        const cleanHr = runFixHermes(
          `Your commit on branch ${branch} was blocked by the outbound redaction gate for: ${push.hits.join(", ")}. Remove any real/private/CGNAT IPv4 addresses (use 127.0.0.1 or RFC 5737 192.0.2.x / 198.51.100.x / 203.0.113.x instead), private hostnames, emails, or personal names from the diff and commit message, re-run verification checks, amend your commit, and return the JSON result.`,
          12,
        );
        const cleanParsed = parseHermesJson(cleanHr.stdout);
        if (cleanParsed) parsed = cleanParsed;
        push = callPrPush(cfg, { mode: "new_branch", repo, branch, base_sha: baseSha, repo_dir: repoDir });
      }
      if (!push.ok) {
        const msg = `Verified fix locally for #${num}, but push failed: ${push.reason || push.error || "refused"}`;
        writeResultFile(cfg, `issue-fix-${num}`, { kind: "issue_fix", repo, issue_number: num, incident_id: incidentId || null, title: issue.title, status: "error", summary: msg });
        return { outcome: "push_failed", reason: msg };
      }
      const autoLine = autoMerge ? `\n\n${AUTO_MERGE_MARKER}\n_Approved via Inbox: will auto-merge once all CI checks pass._` : "";
      const prBody = `${parsed?.pr_body || parsed?.summary || ""}\n\nFixes #${num}${autoLine}`.trim();
      const pr = openBotPr(cfg, target, {
        branch,
        baseRef,
        title: parsed?.pr_title || `fix: resolve #${num} (${issue.title})`,
        body: prBody,
        marker: ISSUE_FIX_MARKER,
      });
      if (!pr.ok) {
        writeResultFile(cfg, `issue-fix-${num}`, { kind: "issue_fix", repo, issue_number: num, incident_id: incidentId || null, title: issue.title, status: "error", summary: `Pushed ${branch}, but opening PR failed: ${pr.reason}` });
        return { outcome: "pr_failed", reason: pr.reason };
      }
      markIssueHandled(cfg, repo, num, { stage: "pr_opened", pr_number: pr.number });
      writeResultFile(cfg, `issue-fix-${num}`, {
        kind: "issue_fix",
        repo,
        issue_number: num,
        incident_id: incidentId || null,
        title: issue.title,
        status: "pr_opened",
        pr_number: pr.number,
        pr_url: pr.url,
        summary: `Opened PR #${pr.number} for issue #${num}${autoMerge ? " (auto-merge enabled)" : ""}.`,
        notify: {
          title: `PR #${pr.number} ready for ${repo}#${num}`,
          body: cleanHermesText(parsed?.summary, issue.title).slice(0, 180),
          url: "/admin/prs",
        },
      });
      return { outcome: "pr_opened", repo, issue_number: num, pr_number: pr.number };
    }

    writeResultFile(cfg, `issue-fix-${num}`, {
      kind: "issue_fix",
      repo,
      issue_number: num,
      incident_id: incidentId || null,
      title: issue.title,
      status: outcome === "error" ? "error" : "open",
      summary: cleanHermesText(parsed?.summary || hr.stderr || hr.error, "Could not automatically fix issue").slice(0, 400),
    });
    return { outcome, repo, issue_number: num };
  } finally {
    safeRmSync(scratchDir);
  }
}

/** Run a Maintainer / Update Watcher inside the sandbox. */
export function runWatcher(cfg, target, watcher) {
  const repo = target.upstream;
  const slugName = String(watcher.name || "update")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 32) || "update";
  const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, "");
  const branch = `autofix/watch-${watcher.id}-${slugName}-${stamp}`;
  fs.mkdirSync(cfg.scratchRoot, { recursive: true });
  const scratchDir = fs.mkdtempSync(path.join(cfg.scratchRoot, `watch-${watcher.id}-`));
  try {
    const { repoDir, baseRef, baseSha } = cloneRepoAtBase(cfg, target, branch, scratchDir);
    const gitAuthorName = cfg.botLogin || "autofix-bot";
    const gitAuthorEmail = `${gitAuthorName}@users.noreply.github.com`;
    const prompt = [
      `Use the autofix-maintainer skill on repository ${repo} (branch ${branch}, base ${baseRef}).`,
      `Watcher name: ${watcher.name}`,
      `Instructions:\n${watcher.prompt}`,
      target.custom_instructions ? `Repo instructions: ${target.custom_instructions}` : "",
      "Check upstream for updates, read the changelog for breaking changes, apply updates, verify checks pass, and commit cleanly. Do NOT push.",
    ]
      .filter(Boolean)
      .join("\n\n");

    const hr = runHermesSandboxed({
      hermesBin: cfg.hermesBin,
      bwrapBin: cfg.bwrapBin,
      sandbox: cfg.sandbox,
      sourceHermesHome: cfg.hermesHome,
      scratchDir: path.join(scratchDir, "watch"),
      repoDir,
      cargoTargetDir: cfg.cargoTargetDir,
      prompt,
      skill: "autofix-maintainer",
      maxIterations: 40,
      timeoutMs: cfg.timeoutMs,
      gitAuthorName,
      gitAuthorEmail,
      skillNames: ["autofix-maintainer", "autofix-pr-fix"],
    });
    const parsed = parseHermesJson(hr.stdout);
    const hermesFailed = Boolean(hr.error || (hr.status != null && hr.status !== 0));
    const outcome = String(parsed?.outcome || (hermesFailed ? "error" : "up_to_date"));

    if (outcome === "needs_decision" && parsed?.decision) {
      writeResultFile(cfg, `watcher-${watcher.id}`, {
        kind: "watcher_run",
        watcher_id: watcher.id,
        repo,
        status: "needs_decision",
        summary: String(parsed.summary || "Update needs your call"),
        decision: {
          kind: "watcher_decision",
          ref_key: `watcher-decision:${watcher.id}:${stamp}`,
          title: String(parsed.decision.title || `Update decision: ${watcher.name}`),
          summary: String(parsed.decision.summary || parsed.summary || ""),
          options: Array.isArray(parsed.decision.options) ? parsed.decision.options : [],
          payload: { repo, watcher_id: watcher.id },
        },
      });
      return { outcome: "needs_decision", watcher_id: watcher.id };
    }

    if (outcome === "updated") {
      const push = callPrPush(cfg, { mode: "new_branch", repo, branch, base_sha: baseSha, repo_dir: repoDir });
      if (!push.ok) {
        const msg = `Update prepared locally, but push failed: ${push.reason || push.error || "refused"}`;
        writeResultFile(cfg, `watcher-${watcher.id}`, { kind: "watcher_run", watcher_id: watcher.id, repo, status: "error", summary: msg });
        return { outcome: "push_failed", reason: msg };
      }
      const autoNote = watcher.auto_merge && target.auto_merge_bot
        ? "\n\n_Auto-merge is enabled for this watcher once all CI checks pass._"
        : "";
      const pr = openBotPr(cfg, target, {
        branch,
        baseRef,
        title: parsed?.pr_title || `chore: ${watcher.name}`,
        body: `${parsed?.pr_body || parsed?.summary || ""}${autoNote}`.trim(),
        marker: WATCHER_MARKER,
      });
      if (!pr.ok) {
        writeResultFile(cfg, `watcher-${watcher.id}`, { kind: "watcher_run", watcher_id: watcher.id, repo, status: "error", summary: `Pushed ${branch}, but opening PR failed: ${pr.reason}` });
        return { outcome: "pr_failed", reason: pr.reason };
      }
      writeResultFile(cfg, `watcher-${watcher.id}`, {
        kind: "watcher_run",
        watcher_id: watcher.id,
        repo,
        status: "pr_opened",
        pr_number: pr.number,
        pr_url: pr.url,
        summary: String(parsed?.summary || `Opened update PR #${pr.number}`).slice(0, 400),
        notify: {
          title: `Update PR #${pr.number} opened on ${repo}`,
          body: String(parsed?.summary || watcher.name).slice(0, 180),
          url: "/admin/prs",
        },
      });
      return { outcome: "pr_opened", watcher_id: watcher.id, pr_number: pr.number };
    }

    writeResultFile(cfg, `watcher-${watcher.id}`, {
      kind: "watcher_run",
      watcher_id: watcher.id,
      repo,
      status: outcome === "error" ? "error" : "up_to_date",
      summary: String(parsed?.summary || hr.stderr || hr.error || "Already up to date").slice(0, 400),
    });
    return { outcome, watcher_id: watcher.id };
  } finally {
    safeRmSync(scratchDir);
  }
}

function issueStatePath(cfg, repo, issueNumber) {
  const slug = String(repo).replace(/[^A-Za-z0-9_-]/g, "_");
  return path.join(cfg.stateDir, `issue-${slug}-${issueNumber}.json`);
}

function readIssueState(cfg, repo, issueNumber) {
  return readJsonFile(issueStatePath(cfg, repo, issueNumber), null);
}

function markIssueHandled(cfg, repo, issueNumber, meta = {}) {
  try {
    const file = issueStatePath(cfg, repo, issueNumber);
    const prev = readJsonFile(file, {});
    fs.mkdirSync(cfg.stateDir, { recursive: true });
    atomicWriteJson(file, { ...prev, handled_at: new Date().toISOString(), ...meta }, 0o640);
  } catch {
    /* best effort */
  }
}

/** Extract referenced GitHub issue numbers from a PR body (`Fixes #N`) or `autofix/issue-N` branch. */
export function extractLinkedIssueNumbers(pr) {
  const found = new Set();
  const body = String(pr?.body || "");
  for (const m of body.matchAll(/\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s+#([1-9]\d{0,8})\b/gi)) {
    found.add(Number(m[1]));
  }
  const ref = String(pr?.head?.ref || "");
  const bm = /^(?:autofix|fix)\/issue-([1-9]\d{0,8})(?:$|[^0-9])/.exec(ref);
  if (bm) found.add(Number(bm[1]));
  return [...found].sort((a, b) => a - b);
}

/**
 * Explicitly close GitHub issues referenced by a merged PR.
 * GitHub only auto-closes `Fixes #N` when merging into the repo's default branch
 * (for example `master`), so PRs merged into `dev` leave linked issues open unless
 * Autofix closes them explicitly.
 */
function closeLinkedIssues(cfg, target, pr, extraIssueNumbers = []) {
  const nums = [...new Set([...extractLinkedIssueNumbers(pr), ...extraIssueNumbers.map(Number).filter((n) => Number.isInteger(n) && n > 0)])];
  const baseRef = String(pr?.base?.ref || target.baseRef || "default");
  const prNum = Number(pr?.number || 0);
  const closed = [];
  for (const issueNum of nums) {
    const patchRes = callPrApi(cfg, {
      method: "PATCH",
      path: `/repos/${target.upstream}/issues/${issueNum}`,
      body: { state: "closed", state_reason: "completed" },
    });
    if (patchRes.ok && patchRes.status >= 200 && patchRes.status < 300) {
      closed.push(issueNum);
      markIssueHandled(cfg, target.upstream, issueNum, { stage: "closed", closed_by_pr: prNum || null });
      if (prNum > 0) {
        callPrApi(cfg, {
          method: "POST",
          path: `/repos/${target.upstream}/issues/${issueNum}/comments`,
          body: { body: `${ISSUE_FIX_MARKER}\nClosed automatically after #${prNum} merged into \`${baseRef}\`.` },
        });
      }
      log(`closed linked issue ${target.upstream}#${issueNum} (PR #${prNum} merged into ${baseRef})`);
    }
  }
  return closed;
}

function createCensoredGithubIssue(cfg, target, { rawTitle, rawBody }) {
  const censored = censorForPublicGithub(cfg, {
    kind: "issue",
    repo: target.upstream,
    title: rawTitle,
    body: rawBody,
  });
  if (!censored.ok) {
    const reason = `Refused to open GitHub issue on ${target.upstream}: personal data censorship failed (${censored.reason})`;
    log(reason);
    writeResultFile(cfg, "issue-censor-blocked", {
      kind: "issue_fix",
      repo: target.upstream,
      issue_number: 0,
      title: "Blocked by personal data censor",
      status: "error",
      summary: reason,
      notify: {
        title: `Blocked GitHub issue on ${target.upstream}`,
        body: `Personal data censor failed closed (${censored.reason}). Nothing was posted to GitHub.`,
        url: "/admin/inbox",
      },
    });
    throw new Error(reason);
  }
  const issueRes = callPrApi(cfg, {
    method: "POST",
    path: `/repos/${target.upstream}/issues`,
    body: {
      title: censored.title.slice(0, 240),
      body: censored.body,
    },
  });
  if (!issueRes.ok || issueRes.status < 200 || issueRes.status >= 300 || !issueRes.data?.number) {
    throw new Error(`failed to create GitHub issue (${issueRes.reason || issueRes.error || `HTTP ${issueRes.status}`})`);
  }
  return issueRes.data;
}

/** Attempt a clean git rebase of an out-of-date bot PR branch onto origin/<baseRef>. */
function tryRebaseBotPr(cfg, target, pr) {
  const headRef = String(pr.head?.ref || "");
  if (!/^(autofix|fix)\//.test(headRef)) return { ok: false, reason: "not_bot_branch" };
  fs.mkdirSync(cfg.scratchRoot, { recursive: true });
  const scratchDir = fs.mkdtempSync(path.join(cfg.scratchRoot, `rebase-${pr.number}-`));
  try {
    const checkout = clonePrCheckout(cfg, target, pr, scratchDir);
    const gitAuthorName = cfg.botLogin || "autofix-bot";
    const gitAuthorEmail = `${gitAuthorName}@users.noreply.github.com`;
    const env = {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_COMMITTER_NAME: gitAuthorName,
      GIT_COMMITTER_EMAIL: gitAuthorEmail,
    };
    const rb = spawnSync("git", ["-c", "commit.gpgsign=false", "rebase", `origin/${checkout.baseRef}`], {
      cwd: checkout.repoDir,
      encoding: "utf8",
      timeout: 60_000,
      env,
    });
    if (rb.status !== 0) {
      spawnSync("git", ["rebase", "--abort"], { cwd: checkout.repoDir, stdio: "ignore", env });
      return { ok: false, reason: "rebase_conflict" };
    }
    const newSha = spawnSync("git", ["rev-parse", "HEAD"], { cwd: checkout.repoDir, encoding: "utf8", env }).stdout.trim();
    if (!newSha || newSha === checkout.headSha) return { ok: false, reason: "unchanged" };
    const push = callPrPush(cfg, {
      repo: target.upstream,
      pr_number: Number(pr.number),
      expected_head_sha: checkout.headSha,
      repo_dir: checkout.repoDir,
      approved: true,
    });
    return push.ok ? { ok: true, pushed_sha: push.pushed_sha } : { ok: false, reason: push.reason || "push_failed" };
  } finally {
    safeRmSync(scratchDir);
  }
}

function shouldWriteSyncSnapshot(cfg, key, payload, force = false) {
  if (force) return true;
  const cacheFile = path.join(cfg.stateDir, "sync-cache.json");
  const cache = readJsonFile(cacheFile, {});
  const digest = crypto.createHash("sha256").update(JSON.stringify(payload)).digest("hex");
  const prev = cache[key];
  const ageMs = prev?.at ? Date.now() - Date.parse(prev.at) : Infinity;
  if (prev?.digest === digest && Number.isFinite(ageMs) && ageMs < 30 * 60_000) {
    return false;
  }
  cache[key] = { digest, at: new Date().toISOString() };
  try {
    fs.mkdirSync(cfg.stateDir, { recursive: true });
    atomicWriteJson(cacheFile, cache, 0o640);
  } catch {
    /* best effort */
  }
  return true;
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

  const watchersData = readJsonFile(cfg.watchersFile, { watchers: [] });
  const watchers = Array.isArray(watchersData?.watchers) ? watchersData.watchers : [];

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
        results.push({ action: "sync", ok: true, force_sync: true });
      } else if (job.action === "run_watcher") {
        const w = watchers.find((x) => Number(x.id) === Number(job.watcher_id));
        if (!w) throw new Error(`watcher #${job.watcher_id} not found`);
        const target = findTarget(cfg.targets, w.repo_slug);
        if (!target) throw new Error(`repo ${w.repo_slug} not configured`);
        results.push({ action: "run_watcher", ...runWatcher(cfg, target, w) });
      } else if (job.action === "analyze_report") {
        const p = job.payload || {};
        const target = pickTargetForReport(cfg.targets, job.repo || p.default_repo, `${p.unit || ""}\n${p.title || ""}\n${p.report_body || ""}`);
        if (!target) throw new Error(`no configured repository to analyze report #${p.incident_id || "?"}`);
        const prList = callPrApi(cfg, { method: "GET", path: `/repos/${target.upstream}/pulls?state=open&per_page=20` });
        const openPrs = prList.ok && Array.isArray(prList.data) ? prList.data.map((x) => ({ number: x.number, title: x.title })) : [];
        const out = runDeepAnalysis(cfg, target, {
          kind: "report",
          incidentId: p.incident_id || null,
          title: p.title || "",
          body: p.report_body || "",
          unit: p.unit || "",
          requestType: p.request_type || "bug",
          recentDecisions: Array.isArray(p.recent_decisions) ? p.recent_decisions : [],
          openPrs,
        });
        results.push({ action: "analyze_report", ...out });
      } else if (job.action === "analyze_issue") {
        const target = findTarget(cfg.targets, job.repo);
        if (!target) throw new Error(`repo ${job.repo} not configured`);
        const issRes = callPrApi(cfg, { method: "GET", path: `/repos/${target.upstream}/issues?state=open&per_page=50` });
        const found = Array.isArray(issRes.data) ? issRes.data.find((x) => Number(x.number) === Number(job.issue_number)) : null;
        if (!found) throw new Error(`issue #${job.issue_number} not found or closed`);
        markIssueHandled(cfg, target.upstream, found.number, { stage: "analyzed" });
        const prList = callPrApi(cfg, { method: "GET", path: `/repos/${target.upstream}/pulls?state=open&per_page=20` });
        const openPrs = prList.ok && Array.isArray(prList.data) ? prList.data.map((x) => ({ number: x.number, title: x.title })) : [];
        const out = runDeepAnalysis(cfg, target, {
          kind: "issue",
          issue: found,
          title: found.title || "",
          body: found.body || "",
          recentDecisions: Array.isArray(job.payload?.recent_decisions) ? job.payload.recent_decisions : [],
          openPrs,
        });
        results.push({ action: "analyze_issue", ...out });
      } else if (job.action === "implement_option") {
        const p = job.payload || {};
        const target = findTarget(cfg.targets, job.repo || p.repo);
        if (!target) throw new Error(`repo ${job.repo || p.repo} not configured`);
        const chosenOption = p.chosen_option || null;
        const autoMerge = p.auto_merge !== false;
        let issueObj = null;
        if (job.issue_number || p.issue_number) {
          const num = Number(job.issue_number || p.issue_number);
          const issRes = callPrApi(cfg, { method: "GET", path: `/repos/${target.upstream}/issues?state=open&per_page=50` });
          issueObj = Array.isArray(issRes.data) ? issRes.data.find((x) => Number(x.number) === num) : null;
          if (!issueObj) throw new Error(`issue #${num} not found or closed`);
        } else {
          const rawTitle = String(p.issue_title || "Analyzed issue").slice(0, 240);
          const rawBody = String(p.issue_body || p.analysis_summary || "Reported via Autofix.");
          issueObj = createCensoredGithubIssue(cfg, target, { rawTitle, rawBody });
        }
        markIssueHandled(cfg, target.upstream, issueObj.number, { stage: "implementing", choice: job.choice || chosenOption?.id || "" });
        const out = runIssueFix(cfg, target, issueObj, {
          note: job.note || "",
          chosenOption,
          autoMerge,
          incidentId: p.incident_id || null,
        });
        results.push({ action: "implement_option", ...out });
      } else if (job.action === "create_issue_and_fix") {
        const target = findTarget(cfg.targets, job.repo);
        if (!target) throw new Error(`repo ${job.repo} not configured`);
        const p = job.payload || {};
        const rawTitle = String(p.issue_title || "Anonymized incident report").slice(0, 240);
        const rawBody = String(p.issue_body || "Reported via Autofix.");
        const issueData = createCensoredGithubIssue(cfg, target, { rawTitle, rawBody });
        markIssueHandled(cfg, target.upstream, issueData.number, { stage: "implementing" });
        const out = runIssueFix(cfg, target, issueData, { note: job.note || "", autoMerge: true, incidentId: p.incident_id || null });
        results.push({ action: "create_issue_and_fix", ...out });
      } else if (job.action === "fix_issue") {
        const target = findTarget(cfg.targets, job.repo);
        if (!target) throw new Error(`repo ${job.repo} not configured`);
        const issRes = callPrApi(cfg, { method: "GET", path: `/repos/${target.upstream}/issues?state=open&per_page=50` });
        const found = Array.isArray(issRes.data) ? issRes.data.find((x) => Number(x.number) === Number(job.issue_number)) : null;
        if (!found) throw new Error(`issue #${job.issue_number} not found or closed`);
        markIssueHandled(cfg, target.upstream, found.number, { stage: "implementing" });
        const out = runIssueFix(cfg, target, found, { note: job.note || "", autoMerge: Boolean(job.payload?.auto_merge) });
        results.push({ action: "fix_issue", ...out });
      } else if (job.action === "merge_pr") {
        const target = findTarget(cfg.targets, job.repo);
        if (!target) throw new Error(`repo ${job.repo} not configured`);
        const prRes = callPrApi(cfg, { method: "GET", path: `/repos/${target.upstream}/pulls/${job.pr_number}` });
        if (!prRes.ok || prRes.status !== 200 || !prRes.data) throw new Error(`failed to fetch PR #${job.pr_number}`);
        const sha = String(job.head_sha || prRes.data.head?.sha || "");
        const mergeRes = callPrApi(cfg, {
          method: "PUT",
          path: `/repos/${target.upstream}/pulls/${job.pr_number}/merge`,
          body: { sha, merge_method: target.auto_merge_method || "rebase" },
        });
        if (!mergeRes.ok || mergeRes.status < 200 || mergeRes.status >= 300) {
          throw new Error(`merge failed: ${mergeRes.data?.message || mergeRes.reason || `HTTP ${mergeRes.status}`}`);
        }
        closeLinkedIssues(cfg, target, prRes.data);
        writeResultFile(cfg, `pr-merge-${job.pr_number}`, {
          kind: "pr_assist",
          repo: target.upstream,
          pr_number: job.pr_number,
          head_sha: sha,
          autofix_summary: `Merged PR #${job.pr_number} (${target.auto_merge_method || "rebase"}).`,
          notify: { title: `Merged ${target.upstream}#${job.pr_number}`, body: prRes.data.title || "", url: "/admin/prs" },
        });
        results.push({ action: "merge_pr", ok: true, pr_number: job.pr_number });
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

  const lock = tryPrAssistLock(cfg);
  if (!lock) return { skipped: "locked", manual: [], prs: [] };

  try {
    const manualResults = drainManualJobs(cfg);
    const forceSync = manualResults.some((r) => r.force_sync);
    const summary = [];
    let lastTokenError = null;
    const syncErrors = [];

    for (const target of cfg.targets) {
      if (target.enabled === false) continue;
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

        // Guarded auto-merge:
        //  1. PRs created from an Inbox option the owner explicitly chose (AUTO_MERGE_MARKER)
        //  2. Bot-created watcher/issue PRs when auto_merge_bot is enabled on the repo
        //  3. Trusted human PRs when auto_merge_human is enabled on the repo
        // Merges automatically once all CI checks pass (>0 checks) and PR is not draft.
        const prBodyStr = String(pr.body || "");
        const isAutoMergeApproved = prBodyStr.includes(AUTO_MERGE_MARKER);
        const isBotPr = prBodyStr.includes(WATCHER_MARKER) || prBodyStr.includes(ISSUE_FIX_MARKER);
        const canAutoMerge =
          !pr.draft &&
          checksSummary.status === "success" &&
          checksSummary.checks.length > 0 &&
          (isAutoMergeApproved || (isBotPr && target.auto_merge_bot) || (!isBotPr && target.auto_merge_human && trust.trusted));
        if (canAutoMerge) {
          const mRes = callPrApi(cfg, {
            method: "PUT",
            path: `/repos/${target.upstream}/pulls/${pr.number}/merge`,
            body: { sha: headSha, merge_method: target.auto_merge_method || "rebase" },
          });
          if (mRes.ok && mRes.status >= 200 && mRes.status < 300) {
            log(`auto-merged ${target.upstream}#${pr.number}`);
            closeLinkedIssues(cfg, target, pr);
            writeResultFile(cfg, `pr-automerge-${pr.number}`, {
              kind: "pr_assist",
              repo: target.upstream,
              pr_number: Number(pr.number),
              head_sha: headSha,
              autofix_status: "pushed",
              autofix_summary: `Auto-merged (${target.auto_merge_method || "rebase"}) after all ${checksSummary.checks.length} CI check(s) passed.`,
              notify: {
                title: `Auto-merged ${target.upstream}#${pr.number}`,
                body: `${pr.title} (all CI checks passed)`,
                url: "/admin/prs",
              },
            });
            summary.push({ repo: target.upstream, pr_number: pr.number, outcome: "auto_merged" });
            continue;
          }
          // If GitHub refuses rebase-merge because base moved (405/409), rebase bot branch cleanly once per headSha.
          if ((mRes.status === 405 || mRes.status === 409) && (isAutoMergeApproved || isBotPr)) {
            const st = readPrState(cfg, target.upstream, pr.number);
            if (st.last_rebase_attempt_sha !== headSha) {
              st.last_rebase_attempt_sha = headSha;
              writePrState(cfg, target.upstream, pr.number, st);
              const rb = tryRebaseBotPr(cfg, target, pr);
              if (rb.ok) {
                log(`rebased ${target.upstream}#${pr.number} onto ${pr.base?.ref || target.baseRef} (${rb.pushed_sha.slice(0, 7)})`);
                summary.push({ repo: target.upstream, pr_number: pr.number, outcome: "rebased_for_merge" });
                continue;
              }
              log(`auto-merge rebase skipped on ${target.upstream}#${pr.number}: ${rb.reason}`);
            }
          }
        }

        // Trusted author: run checks + autofix + AI review inside sandbox (respecting per-repo toggles)
        if (target.pr_review === false && target.pr_autofix === false) {
          summary.push({ repo: target.upstream, pr_number: pr.number, outcome: "repo_toggles_off" });
          continue;
        }
        try {
          const repoCfg = { ...cfg, reviewOn: cfg.reviewOn && target.pr_review !== false, autofixOn: cfg.autofixOn && target.pr_autofix !== false };
          const out = assistSinglePr(repoCfg, target, pr, checksSummary, { mode: "auto", approved: false });
          summary.push(out);
        } catch (err) {
          log(`assist failed on ${target.upstream}#${pr.number}: ${err.message || err}`);
          summary.push({ repo: target.upstream, pr_number: pr.number, error: err.message || String(err) });
        }
      }

      const prSyncPayload = {
        kind: "pr_sync",
        repo: target.upstream,
        full_sync: true,
        pull_requests: syncedPrs,
        decisions,
      };
      if (shouldWriteSyncSnapshot(cfg, `pr:${target.upstream}`, prSyncPayload, forceSync)) {
        writeResultFile(cfg, `pr-sync-${target.upstream.replace(/[^A-Za-z0-9_-]/g, "_")}`, prSyncPayload);
      }

      // ---- Sync open GitHub Issues (when issue_autopilot enabled) ----
      if (target.issue_autopilot !== false) {
        const issList = callPrApi(cfg, { method: "GET", path: `/repos/${target.upstream}/issues?state=open&per_page=30` });
        if (issList.token_error) lastTokenError = issList.token_error;
        if (issList.ok && issList.status === 200 && Array.isArray(issList.data)) {
          const syncedIssues = [];
          const issueDecisions = [];
          const openPrSummary = syncedPrs.map((p) => ({ number: p.number, title: p.title }));
          for (const iss of issList.data) {
            if (iss.pull_request) continue; // GitHub /issues returns PRs too
            const authorLogin = String(iss.user?.login || "");
            const authorId = iss.user?.id != null ? Number(iss.user.id) : null;
            const trust = checkAuthorTrust(cfg, target, authorLogin, authorId);
            syncedIssues.push({
              repo: target.upstream,
              number: Number(iss.number),
              title: String(iss.title || ""),
              body: String(iss.body || "").slice(0, 6000),
              author_login: authorLogin,
              author_id: authorId,
              state: String(iss.state || "open"),
              trusted: trust.trusted,
              html_url: iss.html_url || null,
              labels: (iss.labels || []).map((l) => String(l.name || "")),
              updated_at: iss.updated_at || new Date().toISOString(),
            });
            if (!trust.trusted) {
              issueDecisions.push({
                kind: "issue_untrusted_run",
                ref_key: `issue-untrusted:${target.upstream}#${iss.number}`,
                repo: target.upstream,
                issue_number: Number(iss.number),
                title: `Analyze ${target.upstream}#${iss.number}?`,
                summary: `Issue "${iss.title}" by @${authorLogin} is from a first-time author. Approve to run deep analysis and get repair options.`,
                options: [
                  { value: "trust_and_fix_issue", label: `Trust @${authorLogin} & analyze`, tone: "primary" },
                  { value: "fix_issue_once", label: "Analyze once", tone: "secondary" },
                  { value: "ignore", label: "Ignore", tone: "secondary" },
                ],
                payload: {
                  repo: target.upstream,
                  issue_number: Number(iss.number),
                  author_login: authorLogin,
                  author_id: authorId,
                  html_url: iss.html_url || "",
                },
              });
            } else {
              const issState = readIssueState(cfg, target.upstream, iss.number);
              if (issState?.pr_number && issState.stage !== "closed") {
                // Linked PR may have been merged manually into a non-default branch (e.g. dev); close the issue now.
                const linkedPr = callPrApi(cfg, { method: "GET", path: `/repos/${target.upstream}/pulls/${issState.pr_number}` });
                if (linkedPr.ok && linkedPr.status === 200 && linkedPr.data?.merged) {
                  const closed = closeLinkedIssues(cfg, target, linkedPr.data, [iss.number]);
                  if (closed.includes(Number(iss.number))) {
                    syncedIssues[syncedIssues.length - 1].state = "closed";
                    continue;
                  }
                }
              }
              if (!issState) {
                try {
                  markIssueHandled(cfg, target.upstream, iss.number, { stage: "analyzing" });
                  runDeepAnalysis(cfg, target, {
                    kind: "issue",
                    issue: iss,
                    title: iss.title || "",
                    body: iss.body || "",
                    openPrs: openPrSummary,
                  });
                } catch (err) {
                  log(`issue analysis failed on ${target.upstream}#${iss.number}: ${err.message || err}`);
                }
              }
            }
          }
          const issueSyncPayload = {
            kind: "issue_sync",
            repo: target.upstream,
            full_sync: true,
            issues: syncedIssues,
            decisions: issueDecisions,
          };
          if (shouldWriteSyncSnapshot(cfg, `issue:${target.upstream}`, issueSyncPayload, forceSync)) {
            writeResultFile(cfg, `issue-sync-${target.upstream.replace(/[^A-Za-z0-9_-]/g, "_")}`, issueSyncPayload);
          }
        }
      }
    }

    // ---- Scheduled Watchers (daily >= 24h, weekly >= 7d) ----
    const watchersData = readJsonFile(cfg.watchersFile, { watchers: [] });
    for (const w of Array.isArray(watchersData?.watchers) ? watchersData.watchers : []) {
      if (!w.enabled || w.schedule === "manual") continue;
      const target = findTarget(cfg.targets, w.repo_slug);
      if (!target || target.enabled === false) continue;
      const intervalMs = w.schedule === "weekly" ? 7 * 86400_000 : 86400_000;
      const lastMs = w.last_run_at ? Date.parse(w.last_run_at) : 0;
      if (Number.isFinite(lastMs) && Date.now() - lastMs < intervalMs) continue;
      try {
        runWatcher(cfg, target, w);
      } catch (err) {
        log(`watcher #${w.id} (${w.name}) failed: ${err.message || err}`);
      }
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
  } finally {
    releasePrAssistLock(lock);
  }
}
