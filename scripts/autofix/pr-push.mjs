#!/usr/bin/env node
/**
 * neo-autofix-pr-push — host-side push helper for PR autofix, run OUTSIDE
 * the Hermes sandbox so Hermes never sees the GitHub token.
 *
 * Input JSON on stdin:
 *   {
 *     "repo": "madebydamo/neo",
 *     "pr_number": 40,
 *     "expected_head_sha": "<40-hex>",
 *     "repo_dir": "/path/to/scratch/repo",
 *     "approved": false
 *   }
 *
 * Policy checks (fail-closed):
 *  1. `repo` is in OPS_TARGETS.
 *  2. Re-fetches GET /repos/<repo>/pulls/<pr_number> from GitHub API.
 *  3. PR is open, maintainer_can_modify === true, head.sha === expected_head_sha.
 *  4. head.ref is NOT a protected branch (master/main/dev/stable).
 *  5. Author is in effective trusted authors OR `approved === true`.
 *  6. Local HEAD != expected_head_sha and passes the redaction gate
 *     (diff + commit messages scanned by findIdentifierHits).
 *  7. Pushes via `git push --force-with-lease=refs/heads/<head_ref>:<expected_head_sha>`
 *     using an ephemeral GIT_ASKPASS script deleted immediately after.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { loadDynamicRepos, findTarget, forkOwner, validRef } from "../../app/lib/targets.js";
import { findIdentifierHits, getExtraRedactSlugs } from "../../app/lib/redact.js";
import { apiBase, readToken } from "./pr-wrapper.mjs";

const PROTECTED_REFS = new Set(["master", "main", "dev", "stable", "production", "release"]);

export function readRuntimeTrustedLogins(env = process.env) {
  const dataDir = env.OPS_DATA_DIR || "";
  const file = env.OPS_TRUSTED_AUTHORS_FILE || (dataDir ? path.join(dataDir, "state", "trusted-authors.json") : "");
  const out = new Set();
  for (const s of String(env.OPS_PR_ASSIST_TRUSTED_AUTHORS || "").split(",")) {
    const clean = s.trim().toLowerCase();
    if (clean) out.add(clean);
  }
  if (file) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      for (const a of parsed?.authors || []) {
        const clean = String(a?.login || "").trim().toLowerCase();
        if (clean) out.add(clean);
      }
    } catch {
      /* ignore missing file */
    }
  }
  return out;
}

function runGit(cwd, args, extraEnv = {}) {
  const r = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    timeout: 120_000,
    maxBuffer: 32 * 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...extraEnv },
  });
  return {
    status: r.status,
    stdout: r.stdout || "",
    stderr: r.stderr || "",
    error: r.error ? r.error.code || r.error.message : null,
  };
}

async function fetchPr(base, token, repo, prNumber) {
  const res = await fetch(`${base}/repos/${repo}/pulls/${prNumber}`, {
    method: "GET",
    redirect: "error",
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      "user-agent": "neo-autofix",
    },
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { message: text.slice(0, 300) };
  }
  return { status: res.status, data };
}

export async function handlePush(req, env = process.env) {
  const targets = loadDynamicRepos(env);
  const repo = String(req?.repo || "");
  const mode = String(req?.mode || "pr_head");
  const repoDir = String(req?.repo_dir || "");
  const target = findTarget(targets, repo);
  if (!target) return { code: 3, out: { ok: false, refused: true, reason: `repo ${repo} is not a configured repository` } };
  if (!repoDir || !fs.existsSync(path.join(repoDir, ".git"))) {
    return { code: 3, out: { ok: false, refused: true, reason: "repo_dir is not a git checkout" } };
  }

  const base = apiBase(env);
  const tokenFile = env.OPS_PR_TOKEN_FILE || "/run/neo-autofix/github-token";
  const token = readToken(tokenFile);
  if (!token) return { code: 4, out: { ok: false, no_token: true, reason: "GitHub token file missing or unreadable" } };

  // Mode 2: push a new bot branch (autofix/*) for an issue fix or update watcher.
  if (mode === "new_branch") {
    const branch = String(req?.branch || "");
    const baseSha = String(req?.base_sha || "");
    if (!/^autofix\/[A-Za-z0-9._/-]{2,120}$/.test(branch) || branch.includes("..")) {
      return { code: 3, out: { ok: false, refused: true, reason: `invalid bot branch name: ${branch}` } };
    }
    if (!/^[0-9a-f]{40}$/.test(baseSha)) return { code: 3, out: { ok: false, refused: true, reason: "bad base_sha" } };
    const headCheck = runGit(repoDir, ["rev-parse", "HEAD"]);
    const newSha = headCheck.stdout.trim();
    if (headCheck.status !== 0 || !/^[0-9a-f]{40}$/.test(newSha) || newSha === baseSha) {
      return { code: 3, out: { ok: false, refused: true, reason: "no new commits to push" } };
    }
    const logOut = runGit(repoDir, ["log", "--format=%s%n%b", `${baseSha}..HEAD`]);
    const diffOut = runGit(repoDir, ["diff", `${baseSha}..HEAD`]);
    const hits = findIdentifierHits(`${logOut.stdout}\n${diffOut.stdout}`, { knownSlugs: getExtraRedactSlugs() });
    if (hits.length) {
      return { code: 3, out: { ok: false, refused: true, hits, reason: `redaction gate blocked push (${hits.length} identifier hit(s): ${hits.join(", ")})` } };
    }
    const pushSlug = target.fork || target.upstream;
    const pushUrl = env.OPS_AUTOFIX_GITHUB_BASE
      ? `${env.OPS_AUTOFIX_GITHUB_BASE.replace(/\/+$/, "")}/${pushSlug}.git`
      : `https://github.com/${pushSlug}.git`;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "neo-pr-push-"));
    const askpass = path.join(tmpDir, "askpass.sh");
    const tokenCopy = path.join(tmpDir, "tok");
    try {
      fs.writeFileSync(tokenCopy, token + "\n", { mode: 0o600 });
      fs.writeFileSync(
        askpass,
        `#!/bin/sh\ncase "$1" in\n  *Username*|*username*) echo "x-access-token" ;;\n  *) cat "${tokenCopy}" ;;\nesac\n`,
        { mode: 0o700 },
      );
      const push = runGit(repoDir, ["push", "--force-with-lease", pushUrl, `HEAD:refs/heads/${branch}`], {
        GIT_ASKPASS: askpass,
        GIT_ASKPASS_REQUIRE: "force",
      });
      if (push.status !== 0) {
        const msg = (push.stderr || push.stdout || push.error || "git push failed").replaceAll(token, "[REDACTED]").slice(0, 400);
        return { code: 1, out: { ok: false, refused: false, reason: msg } };
      }
      return { code: 0, out: { ok: true, pushed_sha: newSha, head_ref: branch, push_repo: pushSlug } };
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  const prNumber = Number(req?.pr_number);
  const expectedSha = String(req?.expected_head_sha || "");
  const approved = Boolean(req?.approved);
  if (!Number.isInteger(prNumber) || prNumber < 1) return { code: 3, out: { ok: false, refused: true, reason: "bad pr_number" } };
  if (!/^[0-9a-f]{40}$/.test(expectedSha)) return { code: 3, out: { ok: false, refused: true, reason: "bad expected_head_sha" } };

  const prRes = await fetchPr(base, token, target.upstream, prNumber);
  if (prRes.status !== 200 || !prRes.data) {
    return { code: 3, out: { ok: false, refused: true, reason: `failed to fetch PR #${prNumber} (HTTP ${prRes.status})` } };
  }
  const pr = prRes.data;
  if (pr.state !== "open") return { code: 3, out: { ok: false, refused: true, reason: `PR #${prNumber} is ${pr.state}` } };
  const sameRepo =
    String(pr.head?.repo?.full_name || "").toLowerCase() ===
    String(pr.base?.repo?.full_name || "").toLowerCase();
  if (!sameRepo && pr.maintainer_can_modify !== true) {
    return { code: 3, out: { ok: false, refused: true, reason: "PR has maintainer_can_modify=false (cannot push to contributor branch)" } };
  }
  if (String(pr.head?.sha || "") !== expectedSha) {
    return { code: 3, out: { ok: false, refused: true, reason: `PR head moved (${pr.head?.sha || "?"} != ${expectedSha})` } };
  }
  const headRef = String(pr.head?.ref || "");
  if (!validRef(headRef) || PROTECTED_REFS.has(headRef.toLowerCase())) {
    return { code: 3, out: { ok: false, refused: true, reason: `refusing to push to protected/invalid branch ${headRef}` } };
  }
  const cloneUrl = String(pr.head?.repo?.clone_url || "");
  const allowLocal = Boolean(env.OPS_AUTOFIX_GITHUB_BASE);
  if (!/^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\.git$/.test(cloneUrl) && !(allowLocal && cloneUrl)) {
    return { code: 3, out: { ok: false, refused: true, reason: `unexpected head clone_url: ${cloneUrl}` } };
  }

  const author = String(pr.user?.login || "").toLowerCase();
  const trusted = readRuntimeTrustedLogins(env);
  for (const l of target.trustedAuthors || []) trusted.add(String(l).toLowerCase());
  const botLogin = String(env.OPS_PR_BOT_LOGIN || forkOwner(targets) || "").toLowerCase();
  if (botLogin) trusted.add(botLogin);
  if (!approved && !trusted.has(author)) {
    return { code: 3, out: { ok: false, refused: true, reason: `author @${author} is not trusted and push was not explicitly approved` } };
  }

  // Verify local HEAD differs and passes the redaction gate
  const headCheck = runGit(repoDir, ["rev-parse", "HEAD"]);
  const newSha = headCheck.stdout.trim();
  if (headCheck.status !== 0 || !/^[0-9a-f]{40}$/.test(newSha)) {
    return { code: 3, out: { ok: false, refused: true, reason: "cannot resolve local HEAD" } };
  }
  if (newSha === expectedSha) {
    return { code: 3, out: { ok: false, refused: true, reason: "no new commits to push (HEAD unchanged)" } };
  }

  const logOut = runGit(repoDir, ["log", "--format=%s%n%b", `${expectedSha}..HEAD`]);
  const diffOut = runGit(repoDir, ["diff", `${expectedSha}..HEAD`]);
  const scanText = `${logOut.stdout}\n${diffOut.stdout}`;
  const hits = findIdentifierHits(scanText, { knownSlugs: getExtraRedactSlugs() });
  if (hits.length) {
    return { code: 3, out: { ok: false, refused: true, hits, reason: `redaction gate blocked push (${hits.length} identifier hit(s): ${hits.join(", ")})` } };
  }

  // Push using an ephemeral GIT_ASKPASS script (deleted immediately in finally)
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "neo-pr-push-"));
  const askpass = path.join(tmpDir, "askpass.sh");
  const tokenCopy = path.join(tmpDir, "tok");
  try {
    fs.writeFileSync(tokenCopy, token + "\n", { mode: 0o600 });
    fs.writeFileSync(
      askpass,
      `#!/bin/sh\ncase "$1" in\n  *Username*|*username*) echo "x-access-token" ;;\n  *) cat "${tokenCopy}" ;;\nesac\n`,
      { mode: 0o700 },
    );
    const push = runGit(
      repoDir,
      ["push", `--force-with-lease=refs/heads/${headRef}:${expectedSha}`, cloneUrl, `HEAD:refs/heads/${headRef}`],
      { GIT_ASKPASS: askpass, GIT_ASKPASS_REQUIRE: "force" },
    );
    if (push.status !== 0) {
      const msg = (push.stderr || push.stdout || push.error || "git push failed").replaceAll(token, "[REDACTED]").slice(0, 400);
      return { code: 1, out: { ok: false, refused: false, reason: msg } };
    }
    return { code: 0, out: { ok: true, pushed_sha: newSha, head_ref: headRef } };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function main() {
  let raw = "";
  for await (const c of process.stdin) {
    raw += c;
    if (raw.length > 100_000) break;
  }
  let res;
  try {
    res = await handlePush(JSON.parse(raw));
  } catch (err) {
    res = { code: 5, out: { ok: false, error: String(err?.message || err).slice(0, 300) } };
  }
  process.stdout.write(JSON.stringify(res.out) + "\n");
  process.exitCode = res.code;
}

function isMainModule(metaUrl) {
  try {
    return Boolean(process.argv[1]) && fs.realpathSync(fileURLToPath(metaUrl)) === fs.realpathSync(path.resolve(process.argv[1]));
  } catch {
    return false;
  }
}

if (isMainModule(import.meta.url) || process.argv[1]?.endsWith("neo-autofix-pr-push")) {
  main();
}
