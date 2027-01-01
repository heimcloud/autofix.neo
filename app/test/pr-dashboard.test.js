import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import express from "express";

const testTmp = fs.mkdtempSync(path.join(os.tmpdir(), "neo-pr-dash-db-"));
process.env.OPS_DATA_DIR = testTmp;
process.env.OPS_DB_PATH = path.join(testTmp, "ops.sqlite");

const { upsertPullRequest, upsertDecision, listTrustedAuthors, getDecision, removeTrustedAuthor, listPushSubscriptions, deletePushSubscription } = await import("../lib/db.js");
const { createAdminRouter } = await import("../lib/admin.js");

async function withApp(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "neo-pr-dash-"));
  const prev = {
    OPS_DATA_DIR: process.env.OPS_DATA_DIR,
    OPS_TARGETS: process.env.OPS_TARGETS,
    OPS_PR_ASSIST_TRUSTED_AUTHORS: process.env.OPS_PR_ASSIST_TRUSTED_AUTHORS,
  };
  process.env.OPS_DATA_DIR = dir;
  process.env.OPS_TARGETS = JSON.stringify([{ upstream: "madebydamo/neo", fork: "heimcloud/neo" }]);
  process.env.OPS_PR_ASSIST_TRUSTED_AUTHORS = "madebydamo";
  for (const a of listTrustedAuthors()) removeTrustedAuthor(a.login);
  for (const s of listPushSubscriptions()) deletePushSubscription(s.id);

  const app = express();
  const publicDir = new URL("../public", import.meta.url).pathname;
  app.use(
    express.static(publicDir, {
      setHeaders(res, filePath) {
        if (filePath.endsWith("/sw.js")) res.setHeader("Service-Worker-Allowed", "/");
        else if (filePath.endsWith("/manifest.webmanifest")) res.setHeader("Content-Type", "application/manifest+json; charset=utf-8");
      },
    }),
  );
  app.use("/admin", createAdminRouter());

  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    await fn({ baseUrl, dir });
  } finally {
    server.closeAllConnections?.();
    server.close();
    for (const a of listTrustedAuthors()) removeTrustedAuthor(a.login);
    for (const s of listPushSubscriptions()) deletePushSubscription(s.id);
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("PWA manifest, service worker, inbox, PRs, notifications, and decision flow work end-to-end", async () => {
  await withApp(async ({ baseUrl, dir }) => {
    // 1. PWA manifest & service worker headers
    const mf = await fetch(`${baseUrl}/manifest.webmanifest`);
    assert.equal(mf.status, 200);
    assert.match(mf.headers.get("content-type") || "", /manifest\+json/);
    const manifestJson = await mf.json();
    assert.equal(manifestJson.start_url, "/admin/inbox");
    assert.equal(manifestJson.display, "standalone");

    const sw = await fetch(`${baseUrl}/sw.js`);
    assert.equal(sw.status, 200);
    assert.equal(sw.headers.get("service-worker-allowed"), "/");

    const icon = await fetch(`${baseUrl}/icons/icon-192.png`);
    assert.equal(icon.status, 200);

    // 2. Seed an untrusted PR + pending decision
    upsertPullRequest({
      repo: "madebydamo/neo",
      number: 40,
      title: "fix(vpn): hold gluetun unit",
      author_login: "Juanuan25",
      author_id: 123456,
      state: "open",
      trusted: false,
      head_sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      head_ref: "fix/vpn",
      base_ref: "dev",
      maintainer_can_modify: true,
      html_url: "https://github.com/madebydamo/neo/pull/40",
      checks_status: "failure",
      checks: [{ name: "commits", status: "completed", conclusion: "failure" }],
    });
    const { decision } = upsertDecision({
      kind: "pr_untrusted_run",
      ref_key: "pr-untrusted:madebydamo/neo#40:aaaa",
      repo: "madebydamo/neo",
      pr_number: 40,
      title: "Approve AI review for madebydamo/neo#40?",
      summary: "Author @Juanuan25 is not whitelisted.",
      options: [
        { value: "run_once", label: "Run once", tone: "primary" },
        { value: "trust_and_run", label: "Trust @Juanuan25 & run", tone: "secondary" },
        { value: "ignore", label: "Ignore", tone: "secondary" },
      ],
      payload: { author_login: "Juanuan25", author_id: 123456, head_sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
    });

    // 3. Inbox and PRs pages render
    const inboxRes = await fetch(`${baseUrl}/admin/inbox`);
    assert.equal(inboxRes.status, 200);
    const inboxHtml = await inboxRes.text();
    assert.match(inboxHtml, /Approve AI review for madebydamo\/neo#40/);
    assert.match(inboxHtml, /manifest\.webmanifest/);
    assert.match(inboxHtml, /bottom-nav/);

    const prsRes = await fetch(`${baseUrl}/admin/prs`);
    assert.equal(prsRes.status, 200);
    const prsHtml = await prsRes.text();
    assert.match(prsHtml, /madebydamo\/neo#40/);
    assert.match(prsHtml, /Juanuan25/);
    assert.match(prsHtml, /untrusted/);

    // 4. Resolve decision with trust_and_run -> adds to DB, mirrors state/trusted-authors.json, enqueues pr-assist job
    const resPost = await fetch(`${baseUrl}/admin/decisions/${decision.id}/resolve`, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ choice: "trust_and_run", note: "Looks good" }),
    });
    assert.equal(resPost.status, 303);
    assert.equal(getDecision(decision.id).status, "resolved");

    const trusted = listTrustedAuthors();
    assert.equal(trusted.length, 1);
    assert.equal(trusted[0].login, "juanuan25");
    assert.equal(trusted[0].github_id, 123456);

    const mirror = JSON.parse(fs.readFileSync(path.join(dir, "state", "trusted-authors.json"), "utf8"));
    assert.equal(mirror.authors[0].login, "juanuan25");

    const queued = fs.readdirSync(path.join(dir, "queue", "pr-assist")).filter((f) => f.endsWith(".json"));
    assert.equal(queued.length, 1);
    const job = JSON.parse(fs.readFileSync(path.join(dir, "queue", "pr-assist", queued[0]), "utf8"));
    assert.equal(job.approved, true);
    assert.equal(job.pr_number, 40);
    assert.equal(job.note, "Looks good");

    // 5. Push VAPID key & subscribe/unsubscribe API
    const vapidRes = await fetch(`${baseUrl}/admin/api/push/vapid-key`);
    assert.equal(vapidRes.status, 200);
    const vapidJson = await vapidRes.json();
    assert.equal(vapidJson.ok, true);
    assert.ok(vapidJson.publicKey.length > 40);

    const subRes = await fetch(`${baseUrl}/admin/api/push/subscribe`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        label: "iPhone",
        subscription: {
          endpoint: "https://web.push.apple.com/test-sub-1",
          keys: { p256dh: "BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U", auth: "tBHItJI5svbpez7KI4CCXg" },
        },
      }),
    });
    assert.equal(subRes.status, 200);

    const notifRes = await fetch(`${baseUrl}/admin/notifications`);
    assert.equal(notifRes.status, 200);
    const notifHtml = await notifRes.text();
    assert.match(notifHtml, /iPhone/);
    assert.match(notifHtml, /@madebydamo/);
    assert.match(notifHtml, /@juanuan25/);

    // 6. Repos & Watchers UI management (zero Nix rebuilds)
    const addRepo = await fetch(`${baseUrl}/admin/repos/add`, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        slug: "NixOS/nixpkgs",
        fork_slug: "heimcloud/nixpkgs",
        enabled: "1",
        pr_review: "1",
        pr_autofix: "1",
        issue_autopilot: "1",
        auto_merge_bot: "1",
        auto_merge_method: "squash",
      }),
    });
    assert.equal(addRepo.status, 303);
    const reposFile = JSON.parse(fs.readFileSync(path.join(dir, "state", "repos.json"), "utf8"));
    assert.ok(reposFile.repositories.some((r) => r.slug === "NixOS/nixpkgs" && r.auto_merge_bot === true));

    const addWatcher = await fetch(`${baseUrl}/admin/watchers/add`, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        repo_slug: "NixOS/nixpkgs",
        name: "Track upstream release",
        schedule: "daily",
        prompt: "Check changelog and update package",
        auto_merge: "1",
      }),
    });
    assert.equal(addWatcher.status, 303);
    const watchersFile = JSON.parse(fs.readFileSync(path.join(dir, "state", "watchers.json"), "utf8"));
    assert.equal(watchersFile.watchers.length, 1);
    assert.equal(watchersFile.watchers[0].name, "Track upstream release");

    const reposRes = await fetch(`${baseUrl}/admin/repos`);
    assert.equal(reposRes.status, 200);
    const reposHtml = await reposRes.text();
    assert.match(reposHtml, /NixOS\/nixpkgs/);
    assert.match(reposHtml, /Track upstream release/);
  });
});

test("v2 to v3 migration preserves existing incident columns and creates PR assist tables", async () => {
  const Database = (await import("better-sqlite3")).default;
  const { execFileSync } = await import("node:child_process");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "neo-v2-v3-"));
  const dbFile = path.join(dir, "ops.sqlite");
  try {
    const seed = new Database(dbFile);
    seed.exec(`
      CREATE TABLE incidents (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        report_hash TEXT NOT NULL UNIQUE,
        status TEXT NOT NULL DEFAULT 'open',
        class TEXT NOT NULL DEFAULT 'unknown',
        compare_url TEXT,
        prepared_pr_title TEXT,
        source TEXT NOT NULL DEFAULT 'telemetry',
        title TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      INSERT INTO incidents (report_hash, status, compare_url, prepared_pr_title, source, title)
      VALUES ('abc123', 'pr_opened', 'https://github.com/a/b/compare/x', 'fix: test', 'admin', 'My Title');
      PRAGMA user_version = 2;
    `);
    seed.close();

    const out = execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { getDb, getIncident, listPullRequests } from "./lib/db.js";
         const db = getDb();
         const inc = getIncident(1);
         console.log(JSON.stringify({ ver: db.pragma("user_version", { simple: true }), inc, prs: listPullRequests().length }));`,
      ],
      { cwd: new URL("..", import.meta.url).pathname, env: { ...process.env, OPS_DB_PATH: dbFile }, encoding: "utf8" },
    );
    const parsed = JSON.parse(out.trim());
    assert.equal(parsed.ver, 4);
    assert.equal(parsed.inc.compare_url, "https://github.com/a/b/compare/x");
    assert.equal(parsed.inc.title, "My Title");
    assert.equal(parsed.inc.source, "admin");
    assert.equal(parsed.prs, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Inbox renders multi-choice analysis options, queues implement_option with auto_merge, and accepts new requests", async () => {
  await withApp(async ({ baseUrl, dir }) => {
    const { decision } = upsertDecision({
      kind: "report_options",
      ref_key: "report-options:777",
      repo: "madebydamo/neo",
      incident_id: 777,
      title: "Fix Python docs build break",
      summary: "Hermes installs python3 and NixOS pulls broken HTML docs. Choose how to guard the build.",
      options: [
        { value: "opt_1", label: "Disable HTML docs + overlay (Recommended)", tone: "primary" },
        { value: "opt_2", label: "Overlay only", tone: "secondary" },
        { value: "ignore", label: "Not a problem", tone: "secondary" },
      ],
      payload: {
        incident_id: 777,
        repo: "madebydamo/neo",
        issue_title: "Fix Python docs build break",
        issue_body: "Disable HTML docs or apply overlay.",
        analysis_summary: "Hermes installs python3 and NixOS pulls broken HTML docs.",
        repair_options: [
          { id: "opt_1", label: "Disable HTML docs + overlay (Recommended)", recommended: true, description: "Turns off unused HTML docs and adds overlay.", plan: "Edit base.nix" },
          { id: "opt_2", label: "Overlay only", recommended: false, description: "Keeps HTML docs enabled with Sphinx symlink.", plan: "Add overlay only" },
        ],
      },
    });

    const inboxHtml = await (await fetch(`${baseUrl}/admin/inbox`)).text();
    assert.match(inboxHtml, /Fix Python docs build break/);
    assert.match(inboxHtml, /Turns off unused HTML docs and adds overlay/);
    assert.match(inboxHtml, /Keeps HTML docs enabled with Sphinx symlink/);
    assert.match(inboxHtml, /Recommended/);

    // Pick opt_2 -> enqueues implement_option with chosen_option and auto_merge=true
    const pickRes = await fetch(`${baseUrl}/admin/decisions/${decision.id}/resolve`, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ choice: "opt_2", note: "Keep docs" }),
    });
    assert.equal(pickRes.status, 303);
    assert.equal(getDecision(decision.id).status, "resolved");

    const queued1 = fs.readdirSync(path.join(dir, "queue", "pr-assist")).filter((f) => f.endsWith(".json"));
    assert.equal(queued1.length, 1);
    const implJob = JSON.parse(fs.readFileSync(path.join(dir, "queue", "pr-assist", queued1[0]), "utf8"));
    assert.equal(implJob.action, "implement_option");
    assert.equal(implJob.choice, "opt_2");
    assert.equal(implJob.payload.auto_merge, true);
    assert.equal(implJob.payload.chosen_option.id, "opt_2");
    assert.equal(implJob.payload.chosen_option.plan, "Add overlay only");

    // Submit a new feature request directly from the Inbox -> enqueues analyze_report
    const reqRes = await fetch(`${baseUrl}/admin/inbox/request`, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ repo: "madebydamo/neo", type: "feature", title: "Add dark mode toggle", body: "Allow toggling dark mode in settings." }),
    });
    assert.equal(reqRes.status, 303);
    const queued2 = fs.readdirSync(path.join(dir, "queue", "pr-assist")).filter((f) => f.endsWith(".json")).sort();
    assert.equal(queued2.length, 2);
    const analyzeJob = JSON.parse(fs.readFileSync(path.join(dir, "queue", "pr-assist", queued2[1]), "utf8"));
    assert.equal(analyzeJob.action, "analyze_report");
    assert.equal(analyzeJob.repo, "madebydamo/neo");
    assert.equal(analyzeJob.payload.request_type, "feature");
    assert.equal(analyzeJob.payload.title, "Add dark mode toggle");
  });
});
