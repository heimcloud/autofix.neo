import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { spawn, spawnSync } from "node:child_process";

import {
  sanitizeHermesConfigYaml,
  sanitizeHermesDotEnv,
  buildBwrapArgs,
  runHermesSandboxed,
} from "../../scripts/autofix/sandbox.mjs";
import { checkRequest, isForkPull } from "../../scripts/autofix/pr-wrapper.mjs";
import { prAssistConfig, runPrAssist, REVIEW_MARKER, AUTOFIX_MARKER } from "../../scripts/autofix/pr-assist.mjs";

function git(cwd, args, env = {}) {
  const r = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test Author",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test Author",
      GIT_COMMITTER_EMAIL: "test@example.com",
      ...env,
    },
  });
  assert.equal(r.status, 0, `git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout.trim();
}

test("sandbox sanitization strips host/chat secrets and bwrap isolates sensitive paths", () => {
  const cfg = sanitizeHermesConfigYaml(
    `model:
  provider: xai-oauth
  name: grok-code
mcp_servers:
  neo-settings:
    url: http://127.0.0.1:9000
telegram:
  bot_token: secret-tg
terminal:
  backend: docker
`,
    { repoDir: "/tmp/pr-1/repo" },
  );
  assert.doesNotMatch(cfg, /neo-settings/);
  assert.doesNotMatch(cfg, /secret-tg/);
  assert.match(cfg, /provider: xai-oauth/);
  assert.match(cfg, /cwd: "\/tmp\/pr-1\/repo"/);
  assert.match(cfg, /mcp_servers: \{\}/);

  const envClean = sanitizeHermesDotEnv(`
OPENAI_API_KEY=sk-allowed
GH_TOKEN=ghp_must_strip
TELEGRAM_BOT_TOKEN=1234:strip
NEO_AGENT_TOKEN=strip-me
GEMINI_API_KEY=ok-key
`);
  assert.match(envClean, /OPENAI_API_KEY=sk-allowed/);
  assert.match(envClean, /GEMINI_API_KEY=ok-key/);
  assert.doesNotMatch(envClean, /GH_TOKEN/);
  assert.doesNotMatch(envClean, /TELEGRAM_BOT_TOKEN/);
  assert.doesNotMatch(envClean, /NEO_AGENT_TOKEN/);

  const bwrap = buildBwrapArgs({
    repoDir: "/scratch/repo",
    workHome: "/scratch/home",
    hermesHome: "/scratch/hermes",
    cargoTargetDir: "/cache/cargo",
    env: { PATH: "/nix/store/x/bin", HERMES_HOME: "/scratch/hermes" },
    cmd: "hermes",
    args: ["chat", "-Q", "-q", "hi"],
  });
  assert.ok(bwrap.includes("--unshare-pid"));
  assert.ok(bwrap.includes("--clearenv"));
  assert.ok(bwrap.includes("/etc/neo"));
  assert.ok(bwrap.includes("/nix/var/nix/daemon-socket"));
  assert.ok(bwrap.includes("/scratch/repo"));

  // Fail closed when sandbox=true and bwrap binary does not exist
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "neo-sb-missing-"));
  try {
    const res = runHermesSandboxed({
      sandbox: true,
      bwrapBin: "/nonexistent/bwrap",
      scratchDir: tmp,
      repoDir: tmp,
      prompt: "test",
    });
    assert.equal(res.error, "sandbox_unavailable");
    assert.equal(res.sandboxed, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("pr-wrapper allows check-runs, commits, files, and PR assist comments with marker", () => {
  const targets = [{ upstream: "madebydamo/neo", fork: "heimcloud/neo", baseRef: "dev" }];
  const ck1 = checkRequest({ method: "GET", path: `/repos/madebydamo/neo/commits/${"a".repeat(40)}/check-runs` }, { targets });
  assert.equal(ck1.kind, "list_check_runs");

  const ck2 = checkRequest({ method: "GET", path: "/repos/madebydamo/neo/pulls/40/files" }, { targets });
  assert.equal(ck2.kind, "list_pull_files");

  const ck3 = checkRequest(
    { method: "POST", path: "/repos/madebydamo/neo/issues/40/comments", body: { body: `${REVIEW_MARKER}\nLooks good` } },
    { targets },
  );
  assert.equal(ck3.needsOwnership, "fork_or_assist");

  const ck4 = checkRequest(
    { method: "PATCH", path: "/repos/madebydamo/neo/issues/comments/99", body: { body: `${REVIEW_MARKER}\nUpdated` } },
    { targets },
  );
  assert.equal(ck4.needsOwnership, "bot_comment");

  // PATCH without assist marker is refused
  assert.throws(
    () => checkRequest({ method: "PATCH", path: "/repos/madebydamo/neo/issues/comments/99", body: { body: "No marker" } }, { targets }),
    /marker/,
  );

  // Direct-push repo (fork: null) does not crash isForkPull
  const directTarget = { upstream: "madebydamo/neo", fork: null, baseRef: "dev" };
  assert.equal(
    isForkPull({ head: { ref: "autofix/issue-41", repo: { full_name: "madebydamo/neo" } }, base: { repo: { full_name: "madebydamo/neo" } } }, directTarget),
    false,
  );
});

test("pr-assist blocks untrusted PRs and autofixes + pushes + reviews trusted PRs", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "neo-pr-assist-e2e-"));
  const gitBase = path.join(root, "git");
  const dataDir = path.join(root, "data");
  const stateDir = path.join(root, "state");
  const scratchRoot = path.join(root, "scratch");
  const hermesHome = path.join(root, "hermes-home");
  fs.mkdirSync(path.join(gitBase, "madebydamo"), { recursive: true });
  fs.mkdirSync(path.join(gitBase, "contributor"), { recursive: true });
  fs.mkdirSync(path.join(hermesHome, "skills"), { recursive: true });

  // Create bare upstream repo with tools/ci/commits.sh
  const upstreamBare = path.join(gitBase, "madebydamo", "neo.git");
  git(root, ["init", "--bare", upstreamBare]);
  const work = path.join(root, "seed");
  git(root, ["clone", upstreamBare, work]);
  git(work, ["checkout", "-b", "dev"]);
  fs.mkdirSync(path.join(work, "tools", "ci"), { recursive: true });
  fs.writeFileSync(
    path.join(work, "tools", "ci", "commits.sh"),
    `#!/usr/bin/env bash
set -euo pipefail
msg="$(git log -1 --format=%s)"
if [[ "$msg" == BAD* ]]; then
  echo "commit message must not start with BAD" >&2
  exit 1
fi
`,
    { mode: 0o755 },
  );
  fs.writeFileSync(path.join(work, "README.md"), "hello\n");
  git(work, ["add", "."]);
  git(work, ["commit", "-m", "ci: initial commit"]);
  git(work, ["push", "-u", "origin", "dev"]);

  // Create contributor bare fork with a PR branch that fails commits.sh
  const forkBare = path.join(gitBase, "contributor", "neo.git");
  git(root, ["clone", "--bare", upstreamBare, forkBare]);
  const forkWork = path.join(root, "fork-work");
  git(root, ["clone", forkBare, forkWork]);
  git(forkWork, ["checkout", "-b", "fix/demo", "origin/dev"]);
  fs.writeFileSync(path.join(forkWork, "README.md"), "hello world\n");
  git(forkWork, ["add", "README.md"]);
  git(forkWork, ["commit", "-m", "BAD commit title"]);
  git(forkWork, ["push", "-u", "origin", "fix/demo"]);
  const prHeadSha = git(forkWork, ["rev-parse", "HEAD"]);

  // Fake Hermes script: handles autofix-censor, autofix-pr-fix, and autofix-pr-review
  const fakeHermes = path.join(root, "fake-hermes.sh");
  const hermesLog = path.join(root, "hermes-calls.log");
  fs.writeFileSync(
    fakeHermes,
    `#!/usr/bin/env bash
set -euo pipefail
prompt_file="\${@: -1}"
prompt="$(cat "$prompt_file")"
echo "$prompt" >> "${hermesLog}"
if echo "$prompt" | grep -q "autofix-censor"; then
  node -e '
    const fs = require("fs");
    const p = fs.readFileSync(process.argv[1], "utf8");
    const m = p.match(/Body:\\n([\\s\\S]*?)\\n\\nRespond ONLY/);
    const body = (m ? m[1] : "Sanitized comment").trim();
    const out = { status: "clean", title: "", body, redacted_categories: [] };
    console.log("\`\`\`json\\n" + JSON.stringify(out) + "\\n\`\`\`");
  ' "$prompt_file"
elif echo "$prompt" | grep -q "autofix-pr-fix"; then
  git commit --amend -m "docs: update readme greeting" >/dev/null
  cat <<'EOF'
\`\`\`json
{"outcome":"fixed","summary":"Reworded commit message to pass tools/ci/commits.sh","comment":"Fixed commit title to match repo rules and verified tools/ci/commits.sh passes."}
\`\`\`
EOF
else
  cat <<'EOF'
\`\`\`json
{"verdict":"approve","summary":"Clean single-line readme change.","markdown":"- Verified commit rules and diff in README.md."}
\`\`\`
EOF
fi
`,
    { mode: 0o755 },
  );

  const tokenFile = path.join(root, "github.token");
  fs.writeFileSync(tokenFile, "ghp_0123456789abcdef0123456789abcdef0123", { mode: 0o600 });

  // Mock GitHub REST API server
  const postedComments = [];
  const prs = [
    {
      number: 10,
      title: "Untrusted PR",
      body: "hi",
      state: "open",
      draft: false,
      user: { login: "stranger", id: 9999 },
      head: { sha: prHeadSha, ref: "fix/demo", repo: { full_name: "contributor/neo", clone_url: forkBare } },
      base: { ref: "dev", repo: { full_name: "madebydamo/neo" } },
      maintainer_can_modify: true,
      html_url: "https://github.com/madebydamo/neo/pull/10",
      labels: [],
    },
    {
      number: 11,
      title: "Trusted PR with bad commit message",
      body: "hi",
      state: "open",
      draft: false,
      user: { login: "madebydamo", id: 94169482 },
      head: { sha: prHeadSha, ref: "fix/demo", repo: { full_name: "contributor/neo", clone_url: forkBare } },
      base: { ref: "dev", repo: { full_name: "madebydamo/neo" } },
      maintainer_can_modify: true,
      html_url: "https://github.com/madebydamo/neo/pull/11",
      labels: [],
    },
  ];

  const apiServer = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const bodyStr = Buffer.concat(chunks).toString("utf8");
      const url = new URL(req.url, "http://127.0.0.1");
      res.setHeader("content-type", "application/json");
      if (req.method === "GET" && url.pathname === "/repos/madebydamo/neo/pulls") {
        res.end(JSON.stringify(prs));
        return;
      }
      const prMatch = /^\/repos\/madebydamo\/neo\/pulls\/(\d+)$/.exec(url.pathname);
      if (req.method === "GET" && prMatch) {
        const found = prs.find((p) => p.number === Number(prMatch[1]));
        res.statusCode = found ? 200 : 404;
        res.end(JSON.stringify(found || { message: "not found" }));
        return;
      }
      if (req.method === "GET" && url.pathname.endsWith("/check-runs")) {
        res.end(JSON.stringify({ check_runs: [{ name: "commits", status: "completed", conclusion: "failure" }] }));
        return;
      }
      if (req.method === "GET" && url.pathname.endsWith("/comments")) {
        res.end(JSON.stringify(postedComments));
        return;
      }
      if (req.method === "POST" && url.pathname.endsWith("/comments")) {
        const payload = JSON.parse(bodyStr);
        const created = { id: 500 + postedComments.length, user: { login: "heimcloud" }, body: payload.body };
        postedComments.push(created);
        res.statusCode = 201;
        res.end(JSON.stringify(created));
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ message: `unhandled ${req.method} ${url.pathname}` }));
    });
  });

  await new Promise((resolve) => apiServer.listen(0, "127.0.0.1", resolve));
  const apiBase = `http://127.0.0.1:${apiServer.address().port}`;

  try {
    const workerBin = new URL("../../scripts/autofix/worker.mjs", import.meta.url).pathname;
    const prWrapperBin = new URL("../../scripts/autofix/pr-wrapper.mjs", import.meta.url).pathname;
    const prPushBin = new URL("../../scripts/autofix/pr-push.mjs", import.meta.url).pathname;

    // Run worker --pr-assist asynchronously so our in-process mock GitHub API stays responsive
    const runRes = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [workerBin, "--pr-assist"], {
        env: {
          ...process.env,
          OPS_DATA_DIR: dataDir,
          OPS_PR_ASSIST: "1",
          OPS_PR_ASSIST_SANDBOX: "false",
          OPS_PR_ASSIST_TRUSTED_AUTHORS: "madebydamo",
          OPS_PR_ASSIST_STATE_DIR: stateDir,
          OPS_PR_ASSIST_SCRATCH: scratchRoot,
          OPS_TARGETS: JSON.stringify([{ upstream: "madebydamo/neo", fork: "heimcloud/neo", baseRef: "dev" }]),
          OPS_PR_BOT_LOGIN: "heimcloud",
          OPS_AUTOFIX_PR_BIN: prWrapperBin,
          OPS_AUTOFIX_PR_PUSH_BIN: prPushBin,
          OPS_PR_API_BASE: apiBase,
          OPS_PR_TOKEN_FILE: tokenFile,
          OPS_AUTOFIX_GITHUB_BASE: gitBase,
          HERMES_BIN: fakeHermes,
          HERMES_HOME: hermesHome,
        },
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => (stdout += d));
      child.stderr.on("data", (d) => (stderr += d));
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, stdout, stderr }));
    });
    assert.equal(runRes.code, 0, `worker --pr-assist failed:\n${runRes.stdout}\n${runRes.stderr}`);

    // Verify fork branch actually received the amended commit
    const newForkSha = git(forkBare, ["rev-parse", "refs/heads/fix/demo"]);
    assert.notEqual(newForkSha, prHeadSha);
    const newMsg = git(forkBare, ["log", "-1", "--format=%s", "refs/heads/fix/demo"]);
    assert.equal(newMsg, "docs: update readme greeting");

    // Verify autofix comment posted with marker
    assert.ok(postedComments.some((c) => c.body.includes(AUTOFIX_MARKER)));

    // Verify pr-sync result file includes decision card for untrusted PR #10
    const resultsDir = path.join(dataDir, "results");
    const syncFile = fs.readdirSync(resultsDir).find((f) => f.startsWith("pr-sync-"));
    assert.ok(syncFile);
    const syncData = JSON.parse(fs.readFileSync(path.join(resultsDir, syncFile), "utf8"));
    assert.equal(syncData.pull_requests.length, 2);
    assert.equal(syncData.decisions.length, 1);
    assert.equal(syncData.decisions[0].pr_number, 10);
    assert.equal(syncData.decisions[0].kind, "pr_untrusted_run");

    // Verify pr-assist result file recorded pushed autofix on PR #11
    const assistFile = fs.readdirSync(resultsDir).find((f) => f.startsWith("pr-assist-11-"));
    assert.ok(assistFile);
    const assistData = JSON.parse(fs.readFileSync(path.join(resultsDir, assistFile), "utf8"));
    assert.equal(assistData.autofix_status, "pushed");

    // Verify Hermes was NEVER called for untrusted PR #10
    const hermesPromptLog = fs.readFileSync(hermesLog, "utf8");
    assert.doesNotMatch(hermesPromptLog, /pull request #10/);
    assert.match(hermesPromptLog, /pull request #11/);
    assert.match(hermesPromptLog, /autofix-censor/);
  } finally {
    apiServer.closeAllConnections?.();
    apiServer.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("create_issue_and_fix always censors personal data via autofix-censor and fails closed when censor fails", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "neo-pr-censor-e2e-"));
  const gitBase = path.join(root, "git");
  const dataDir = path.join(root, "data");
  const stateDir = path.join(root, "state");
  const scratchRoot = path.join(root, "scratch");
  const hermesHome = path.join(root, "hermes-home");
  fs.mkdirSync(path.join(gitBase, "madebydamo"), { recursive: true });
  fs.mkdirSync(path.join(hermesHome, "skills"), { recursive: true });
  fs.mkdirSync(path.join(dataDir, "queue", "pr-assist"), { recursive: true });

  const upstreamBare = path.join(gitBase, "madebydamo", "neo.git");
  git(root, ["init", "--bare", upstreamBare]);
  const work = path.join(root, "seed");
  git(root, ["clone", upstreamBare, work]);
  git(work, ["checkout", "-b", "dev"]);
  fs.writeFileSync(path.join(work, "README.md"), "hello\n");
  git(work, ["add", "."]);
  git(work, ["commit", "-m", "ci: initial commit"]);
  git(work, ["push", "-u", "origin", "dev"]);

  const tokenFile = path.join(root, "github.token");
  fs.writeFileSync(tokenFile, "ghp_0123456789abcdef0123456789abcdef0123", { mode: 0o600 });

  const createdIssues = [];
  const apiServer = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const bodyStr = Buffer.concat(chunks).toString("utf8");
      const url = new URL(req.url, "http://127.0.0.1");
      res.setHeader("content-type", "application/json");
      if (req.method === "GET" && url.pathname === "/repos/madebydamo/neo/pulls") {
        res.end(JSON.stringify([]));
        return;
      }
      if (req.method === "GET" && url.pathname === "/repos/madebydamo/neo/issues") {
        res.end(JSON.stringify([]));
        return;
      }
      if (req.method === "POST" && url.pathname === "/repos/madebydamo/neo/issues") {
        const payload = JSON.parse(bodyStr);
        const created = { number: 44 + createdIssues.length, title: payload.title, body: payload.body, html_url: "https://github.com/madebydamo/neo/issues/44" };
        createdIssues.push(created);
        res.statusCode = 201;
        res.end(JSON.stringify(created));
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ message: `unhandled ${req.method} ${url.pathname}` }));
    });
  });
  await new Promise((resolve) => apiServer.listen(0, "127.0.0.1", resolve));
  const apiBase = `http://127.0.0.1:${apiServer.address().port}`;

  const workerBin = new URL("../../scripts/autofix/worker.mjs", import.meta.url).pathname;
  const prWrapperBin = new URL("../../scripts/autofix/pr-wrapper.mjs", import.meta.url).pathname;
  const prPushBin = new URL("../../scripts/autofix/pr-push.mjs", import.meta.url).pathname;

  const runWorker = (hermesBin) =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [workerBin, "--pr-assist"], {
        env: {
          ...process.env,
          OPS_DATA_DIR: dataDir,
          OPS_PR_ASSIST: "1",
          OPS_PR_ASSIST_SANDBOX: "false",
          OPS_PR_ASSIST_TRUSTED_AUTHORS: "madebydamo",
          OPS_PR_ASSIST_STATE_DIR: stateDir,
          OPS_PR_ASSIST_SCRATCH: scratchRoot,
          OPS_TARGETS: JSON.stringify([{ upstream: "madebydamo/neo", fork: "heimcloud/neo", baseRef: "dev" }]),
          OPS_PR_BOT_LOGIN: "heimcloud",
          OPS_AUTOFIX_PR_BIN: prWrapperBin,
          OPS_AUTOFIX_PR_PUSH_BIN: prPushBin,
          OPS_PR_API_BASE: apiBase,
          OPS_PR_TOKEN_FILE: tokenFile,
          OPS_AUTOFIX_GITHUB_BASE: gitBase,
          HERMES_BIN: hermesBin,
          HERMES_HOME: hermesHome,
        },
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => (stdout += d));
      child.stderr.on("data", (d) => (stderr += d));
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, stdout, stderr }));
    });

  try {
    // 1. Fail-closed: if Hermes censor fails, NO GitHub issue may be created.
    const failingHermes = path.join(root, "fail-hermes.sh");
    fs.writeFileSync(failingHermes, "#!/usr/bin/env bash\nexit 1\n", { mode: 0o755 });
    fs.writeFileSync(
      path.join(dataDir, "queue", "pr-assist", "001-blocked.json"),
      JSON.stringify({
        repo: "madebydamo/neo",
        action: "create_issue_and_fix",
        payload: {
          issue_title: "Start public apps on privatehost without waiting",
          issue_body: "- Created: 2026-12-29 16:21 UTC by Guy\nDamian asked for this on privatehost.",
        },
      }),
    );
    const r1 = await runWorker(failingHermes);
    assert.equal(r1.code, 0, r1.stderr);
    assert.equal(createdIssues.length, 0, "must fail closed and never create uncensored GitHub issue");
    const blockedRes = fs.readdirSync(path.join(dataDir, "results")).find((f) => f.startsWith("issue-censor-blocked-"));
    assert.ok(blockedRes, "must record blocked result");

    // 2. Success path: censor strips names, hostnames, board metadata before POST /issues.
    const censorHermes = path.join(root, "censor-hermes.sh");
    fs.writeFileSync(
      censorHermes,
      `#!/usr/bin/env bash
set -euo pipefail
prompt_file="\${@: -1}"
prompt="$(cat "$prompt_file")"
if echo "$prompt" | grep -q "autofix-censor"; then
  cat <<'EOF'
\`\`\`json
{"status":"clean","title":"neo: start public apps without waiting for NetBird","body":"## Goal\\n\\nPublic apps on the host should start without waiting for NetBird DNS.","redacted_categories":["person_name","hostname","board_metadata"]}
\`\`\`
EOF
else
  cat <<'EOF'
\`\`\`json
{"outcome":"cannot_fix","summary":"Investigation only"}
\`\`\`
EOF
fi
`,
      { mode: 0o755 },
    );
    fs.writeFileSync(
      path.join(dataDir, "queue", "pr-assist", "002-clean.json"),
      JSON.stringify({
        repo: "madebydamo/neo",
        action: "create_issue_and_fix",
        payload: {
          issue_title: "neo: start public apps on privatehost (kpi, viewer)",
          issue_body: "- Board: Company, Backlog\n- Created: 2026-12-29 16:21 UTC by Guy\nDamian asked for this on privatehost.",
        },
      }),
    );
    const r2 = await runWorker(censorHermes);
    assert.equal(r2.code, 0, r2.stderr);
    assert.equal(createdIssues.length, 1);
    assert.equal(createdIssues[0].title, "neo: start public apps without waiting for NetBird");
    for (const leak of ["Guy", "Damian", "privatehost", "Company", "kpi", "viewer"]) {
      assert.equal(`${createdIssues[0].title}\n${createdIssues[0].body}`.includes(leak), false, `leaked ${leak}`);
    }
  } finally {
    apiServer.closeAllConnections?.();
    apiServer.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("deep analysis filters no_problem, proposes multiple-choice options, and chosen option implements + auto-merges", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "neo-deep-analysis-"));
  const gitBase = path.join(root, "git");
  const dataDir = path.join(root, "data");
  const stateDir = path.join(root, "state");
  const scratchRoot = path.join(root, "scratch");
  const hermesHome = path.join(root, "hermes-home");
  fs.mkdirSync(path.join(gitBase, "madebydamo"), { recursive: true });
  fs.mkdirSync(path.join(dataDir, "queue", "pr-assist"), { recursive: true });
  fs.mkdirSync(path.join(dataDir, "state"), { recursive: true });
  fs.mkdirSync(path.join(hermesHome, "skills"), { recursive: true });

  const upstreamBare = path.join(gitBase, "madebydamo", "neo.git");
  git(root, ["init", "--bare", upstreamBare]);
  const work = path.join(root, "seed");
  git(root, ["clone", upstreamBare, work]);
  git(work, ["checkout", "-b", "dev"]);
  fs.writeFileSync(path.join(work, "README.md"), "neo base\n");
  git(work, ["add", "."]);
  git(work, ["commit", "-m", "core: initial"]);
  git(work, ["push", "-u", "origin", "dev"]);

  fs.writeFileSync(
    path.join(dataDir, "state", "repos.json"),
    JSON.stringify({
      repositories: [
        {
          slug: "madebydamo/neo",
          fork_slug: null,
          base_ref: "dev",
          enabled: true,
          pr_review: false,
          pr_autofix: false,
          issue_autopilot: true,
          auto_merge_bot: false,
          auto_merge_human: false,
          auto_merge_method: "rebase",
        },
      ],
    }),
  );

  const tokenFile = path.join(root, "github.token");
  fs.writeFileSync(tokenFile, "ghp_0123456789abcdef0123456789abcdef0123", { mode: 0o600 });

  const createdIssues = [];
  const closedIssues = [];
  const issueComments = [];
  const createdPrs = [];
  const mergedPrs = [];
  const apiServer = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const u = new URL(req.url, "http://127.0.0.1");
      res.setHeader("content-type", "application/json");
      if (req.method === "GET" && u.pathname === "/repos/madebydamo/neo/pulls") {
        return res.end(JSON.stringify(createdPrs.filter((p) => p.state === "open")));
      }
      if (req.method === "GET" && u.pathname === "/repos/madebydamo/neo/issues") {
        return res.end(JSON.stringify(createdIssues.filter((i) => i.state === "open")));
      }
      if (req.method === "GET" && /^\/repos\/madebydamo\/neo\/issues\/\d+$/.test(u.pathname)) {
        const n = Number(u.pathname.split("/").pop());
        const found = createdIssues.find((i) => i.number === n);
        if (!found) {
          res.statusCode = 404;
          return res.end(JSON.stringify({ message: "Not Found" }));
        }
        return res.end(JSON.stringify(found));
      }
      if (req.method === "PATCH" && /^\/repos\/madebydamo\/neo\/issues\/\d+$/.test(u.pathname)) {
        const n = Number(u.pathname.split("/").pop());
        const parsed = JSON.parse(body || "{}");
        const found = createdIssues.find((i) => i.number === n);
        if (found) found.state = parsed.state || "closed";
        closedIssues.push({ number: n, ...parsed });
        return res.end(JSON.stringify(found || { number: n, state: "closed" }));
      }
      if (req.method === "POST" && /^\/repos\/madebydamo\/neo\/issues\/\d+\/comments$/.test(u.pathname)) {
        const n = Number(u.pathname.split("/").at(-2));
        const parsed = JSON.parse(body || "{}");
        issueComments.push({ number: n, body: parsed.body });
        res.statusCode = 201;
        return res.end(JSON.stringify({ id: 900 + issueComments.length, body: parsed.body }));
      }
      if (req.method === "POST" && u.pathname === "/repos/madebydamo/neo/issues") {
        const parsed = JSON.parse(body || "{}");
        const num = 50 + createdIssues.length;
        const iss = { number: num, title: parsed.title, body: parsed.body, state: "open", user: { login: "heimcloud", id: 268024939 }, html_url: `https://github.com/madebydamo/neo/issues/${num}` };
        createdIssues.push(iss);
        res.statusCode = 201;
        return res.end(JSON.stringify(iss));
      }
      if (req.method === "POST" && u.pathname === "/repos/madebydamo/neo/pulls") {
        const parsed = JSON.parse(body || "{}");
        const num = 60 + createdPrs.length;
        const headSha = git(upstreamBare, ["rev-parse", `refs/heads/${parsed.head}`]);
        const pr = {
          number: num,
          title: parsed.title,
          body: parsed.body,
          state: "open",
          draft: false,
          user: { login: "heimcloud", id: 268024939 },
          head: { sha: headSha, ref: parsed.head, repo: { full_name: "madebydamo/neo", clone_url: upstreamBare } },
          base: { ref: parsed.base, repo: { full_name: "madebydamo/neo" } },
          maintainer_can_modify: true,
          html_url: `https://github.com/madebydamo/neo/pull/${num}`,
          labels: [],
        };
        createdPrs.push(pr);
        res.statusCode = 201;
        return res.end(JSON.stringify(pr));
      }
      if (req.method === "GET" && /^\/repos\/madebydamo\/neo\/commits\/[0-9a-f]{40}\/check-runs$/.test(u.pathname)) {
        return res.end(JSON.stringify({ check_runs: [{ name: "ok", status: "completed", conclusion: "success" }] }));
      }
      if (req.method === "PUT" && /^\/repos\/madebydamo\/neo\/pulls\/\d+\/merge$/.test(u.pathname)) {
        const n = Number(u.pathname.split("/").at(-2));
        const parsed = JSON.parse(body || "{}");
        mergedPrs.push({ number: n, ...parsed });
        const found = createdPrs.find((p) => p.number === n);
        if (found) found.state = "closed";
        return res.end(JSON.stringify({ merged: true, sha: parsed.sha }));
      }
      res.statusCode = 404;
      return res.end(JSON.stringify({ message: `not found: ${req.method} ${u.pathname}` }));
    });
  });
  await new Promise((resolve) => apiServer.listen(0, "127.0.0.1", resolve));
  const apiBase = `http://127.0.0.1:${apiServer.address().port}`;

  const fakeHermes = path.join(root, "fake-hermes.sh");
  const hermesPrompts = path.join(root, "prompts.log");
  fs.writeFileSync(
    fakeHermes,
    `#!/usr/bin/env bash
set -euo pipefail
prompt_file="\${@: -1}"
prompt="$(cat "$prompt_file")"
echo "=== PROMPT ===" >> "${hermesPrompts}"
echo "$prompt" >> "${hermesPrompts}"
if echo "$prompt" | grep -q "autofix-censor"; then
  node -e '
    const fs = require("fs");
    const p = fs.readFileSync(process.argv[1], "utf8");
    const tm = p.match(/Title:\\n([\\s\\S]*?)\\n\\nBody:/);
    const bm = p.match(/Body:\\n([\\s\\S]*?)\\n\\nRespond ONLY/);
    const out = { status: "clean", title: (tm ? tm[1] : "").trim(), body: (bm ? bm[1] : "clean body").trim(), redacted_categories: [] };
    console.log("\`\`\`json\\n" + JSON.stringify(out) + "\\n\`\`\`");
  ' "$prompt_file"
elif echo "$prompt" | grep -q "autofix-analyze"; then
  if echo "$prompt" | grep -q "ALREADY_FIXED_CASE"; then
    cat <<'EOF'
\`\`\`json
{"outcome":"no_problem","kind":"bug","title":"Already fixed","reason":"This issue was already fixed on dev in the latest commit. No action is needed."}
\`\`\`
EOF
  else
    cat <<'EOF'
\`\`\`json
{
  "outcome": "needs_choice",
  "kind": "feature",
  "title": "Add quick backup verify command",
  "summary": "The backup module currently has no read-only verify command. Adding one lets operators check snapshots without restoring.",
  "issue_body": "Add a read-only backup verification path.",
  "options": [
    {
      "id": "opt_1",
      "label": "Add CLI verify subcommand (Recommended)",
      "recommended": true,
      "description": "Adds neo backup verify with full exit codes. Slightly larger CLI change.",
      "plan": "Update README.md with opt_1 note and commit."
    },
    {
      "id": "opt_2",
      "label": "Add lightweight shell check only",
      "recommended": false,
      "description": "Smaller change in docs/scripts only, no Rust CLI subcommand.",
      "plan": "Update README.md with opt_2 note and commit."
    }
  ]
}
\`\`\`
EOF
  fi
elif echo "$prompt" | grep -q "autofix-issue-fix"; then
  echo "implemented opt_2" >> README.md
  git add README.md
  git commit -m "backup: add lightweight verify check" >/dev/null
  cat <<'EOF'
\`\`\`json
{"outcome":"fixed","pr_title":"backup: add lightweight verify check","pr_body":"Implemented the chosen opt_2 option.","summary":"Added lightweight verify check per opt_2."}
\`\`\`
EOF
fi
`,
    { mode: 0o755 },
  );

  const workerBin = path.resolve(import.meta.dirname, "../../scripts/autofix/worker.mjs");
  const prWrapperBin = path.resolve(import.meta.dirname, "../../scripts/autofix/pr-wrapper.mjs");
  const prPushBin = path.resolve(import.meta.dirname, "../../scripts/autofix/pr-push.mjs");
  const runWorker = () =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [workerBin, "--pr-assist"], {
        env: {
          ...process.env,
          OPS_DATA_DIR: dataDir,
          OPS_PR_ASSIST: "1",
          OPS_PR_ASSIST_SANDBOX: "false",
          OPS_PR_ASSIST_STATE_DIR: stateDir,
          OPS_PR_ASSIST_SCRATCH: scratchRoot,
          OPS_PR_ASSIST_TRUSTED_AUTHORS: "heimcloud,madebydamo",
          OPS_PR_BOT_LOGIN: "heimcloud",
          OPS_AUTOFIX_PR_BIN: prWrapperBin,
          OPS_AUTOFIX_PR_PUSH_BIN: prPushBin,
          OPS_PR_API_BASE: apiBase,
          OPS_PR_TOKEN_FILE: tokenFile,
          OPS_AUTOFIX_GITHUB_BASE: gitBase,
          HERMES_BIN: fakeHermes,
          HERMES_HOME: hermesHome,
        },
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => (stdout += d));
      child.stderr.on("data", (d) => (stderr += d));
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, stdout, stderr }));
    });

  try {
    // 1. Report that deep analysis finds is already fixed -> no_problem, NO decision card!
    fs.writeFileSync(
      path.join(dataDir, "queue", "pr-assist", "001-noprob.json"),
      JSON.stringify({
        repo: "madebydamo/neo",
        action: "analyze_report",
        payload: { incident_id: 901, title: "ALREADY_FIXED_CASE", report_body: "old error" },
      }),
    );
    // 2. Real feature request -> deep analysis proposes 2 options!
    fs.writeFileSync(
      path.join(dataDir, "queue", "pr-assist", "002-feature.json"),
      JSON.stringify({
        repo: "madebydamo/neo",
        action: "analyze_report",
        payload: { incident_id: 902, request_type: "feature", title: "Backup verify", report_body: "Want to verify backups easily" },
      }),
    );

    const r1 = await runWorker();
    assert.equal(r1.code, 0, r1.stderr);

    const resultsDir = path.join(dataDir, "results");
    const files1 = fs.readdirSync(resultsDir).filter((f) => f.startsWith("analyze-report-"));
    const parsed1 = files1.map((f) => JSON.parse(fs.readFileSync(path.join(resultsDir, f), "utf8")));
    const noProb = parsed1.find((x) => x.incident_id === 901);
    assert.equal(noProb.status, "no_problem");
    assert.equal(noProb.decision, null, "no_problem must not raise an Inbox decision");

    const choiceRes = parsed1.find((x) => x.incident_id === 902);
    assert.equal(choiceRes.status, "needs_choice");
    assert.equal(choiceRes.decision.kind, "report_options");
    assert.equal(choiceRes.decision.payload.repair_options.length, 2);
    assert.equal(choiceRes.decision.options.length, 3); // opt_1, opt_2, ignore

    // 3. Owner selects opt_2 -> implement_option creates censored issue, implements opt_2, opens PR with AUTO_MERGE_MARKER
    const chosenOpt = choiceRes.decision.payload.repair_options[1];
    fs.writeFileSync(
      path.join(dataDir, "queue", "pr-assist", "003-impl.json"),
      JSON.stringify({
        repo: "madebydamo/neo",
        action: "implement_option",
        choice: "opt_2",
        note: "Keep it tiny",
        approved: true,
        payload: {
          ...choiceRes.decision.payload,
          chosen_option: chosenOpt,
          auto_merge: true,
        },
      }),
    );

    const r2 = await runWorker();
    assert.equal(r2.code, 0, r2.stderr);
    assert.equal(createdIssues.length, 1);
    assert.equal(createdPrs.length, 1);
    assert.match(createdPrs[0].body, /<!-- neo-auto-merge -->/);
    assert.match(fs.readFileSync(hermesPrompts, "utf8"), /Approved option chosen by the owner: Add lightweight shell check only/);
    // Because the mock check-runs returned success immediately, the same pass auto-merged it!
    assert.equal(mergedPrs.length, 1, "chosen option PR should auto-merge once CI passes");
    assert.equal(mergedPrs[0].merge_method, "rebase");
    // Linked GitHub issue must close automatically even when merging into non-default branch `dev`.
    assert.equal(closedIssues.length, 1, "linked issue should auto-close after PR merges into dev");
    assert.equal(closedIssues[0].number, 50);
    assert.equal(closedIssues[0].state, "closed");
    assert.equal(closedIssues[0].state_reason, "completed");
    assert.equal(issueComments.length, 1);
    assert.match(issueComments[0].body, /Closed automatically after #60 merged into `dev`/);
  } finally {
    apiServer.closeAllConnections?.();
    apiServer.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
