/**
 * Ensure anonymous PR payloads never contain seeded customer identifiers.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "autofix-test-"));
const dbPath = path.join(tmpDir, "ops.sqlite");
process.env.OPS_DB_PATH = dbPath;

const { getDb, upsertIncident, listDistinctCustomerRepoSlugs } = await import(
  "../lib/db.js"
);
const { buildAnonymousPrPayload } = await import("../lib/github.js");
const { redactIdentifyingDetails, findIdentifierHits } = await import("../lib/redact.js");

const SEED_SLUG = "ZZTEST0000";
const SEED_HOST = "labhost-a";
const SEED_EMAIL = "ops-leak@example.com";
const SEED_IP = "203.0.113.77";
const SEED_IPV6 = "2001:db8::abcd";
const SEED_HOME = "/home/testuser";
const SEED_FQDN = "box.example.com";
const SEED_PLUGIN = "github:example-bot/customers/ZZTEST0000";

before(() => {
  getDb();
});

after(() => {
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

test("redactIdentifyingDetails strips seeded identifiers", () => {
  const dirty = [
    `slug=${SEED_SLUG}`,
    `host=${SEED_HOST}`,
    `email=${SEED_EMAIL}`,
    `ip=${SEED_IP}`,
    `ipv6=${SEED_IPV6}`,
    `home=${SEED_HOME}/src`,
    `fqdn=${SEED_FQDN}`,
    `plugin=${SEED_PLUGIN}`,
    `image=docker.io/searxng/searxng:latest`,
    `sha=c51ec63a3d9bfc36e48e49fa49883cc01b98d5bd`,
  ].join("\n");

  const clean = redactIdentifyingDetails(dirty, { knownSlugs: [SEED_SLUG] });
  for (const bad of [
    SEED_SLUG,
    SEED_HOST,
    SEED_EMAIL,
    SEED_IP,
    SEED_IPV6,
    SEED_HOME,
    SEED_FQDN,
    SEED_PLUGIN,
  ]) {
    assert.equal(clean.includes(bad), false, `still contains ${bad}: ${clean}`);
  }
  assert.match(clean, /docker\.io\/searxng\/searxng:latest/);
  assert.match(clean, /c51ec63a3d9bfc36e48e49fa49883cc01b98d5bd/);
});

test("buildAnonymousPrPayload never leaks seeded slug or identifiers", () => {
  const logs = [
    `Docker update on ${SEED_HOST} (${SEED_FQDN})`,
    `customer_repo_slug: ${SEED_SLUG}`,
    `contact ${SEED_EMAIL} from ${SEED_IP} / ${SEED_IPV6}`,
    `path ${SEED_HOME}/neo`,
    `plugin ${SEED_PLUGIN}`,
    `Image docker.io/searxng/searxng:latest`,
    `Missing engines: adobe_stock, reddit`,
  ].join("\n");

  const { incident } = upsertIncident({
    report_hash:
      "c51ec63a3d9bfc36e48e49fa49883cc01b98d5bd46cd05d9899914ed9530f771",
    neo_version: `neo 0.1.0 / nixos-system-${SEED_HOST}-26.05.20260922.1bc55b9`,
    unit: "neo-docker-updater / docker-searxng",
    logs_excerpt: logs,
    customer_repo_slug: SEED_SLUG,
    severity: "warning",
    target_hint: `${SEED_HOST} searxng stale engines`,
    plugin_urls: [SEED_PLUGIN],
  });

  assert.ok(incident.id);
  assert.deepEqual(listDistinctCustomerRepoSlugs(), [SEED_SLUG]);

  const payload = buildAnonymousPrPayload(incident);
  const blob = `${payload.title}\n${payload.body}`;

  const forbidden = [
    SEED_SLUG,
    SEED_HOST,
    SEED_EMAIL,
    SEED_IP,
    SEED_IPV6,
    SEED_HOME,
    SEED_FQDN,
    "damo4mf20.ch",
    SEED_PLUGIN,
    "github:example-bot/customers/",
  ];
  // Field names may appear in redacted logs; values must not.
  assert.equal(blob.includes("target_hint:"), false);
  for (const bad of forbidden) {
    assert.equal(
      blob.toLowerCase().includes(bad.toLowerCase()),
      false,
      `PR payload still contains ${bad}:\n${blob}`,
    );
  }

  assert.match(payload.title, /incident #/);
  assert.match(payload.body, /c51ec63a3d9b/);
  assert.match(payload.body, /warning/);
  assert.match(payload.body, /docker-searxng/);
  assert.match(payload.body, /docker\.io\/searxng\/searxng:latest/);
});

test("OPS_REDACT_EXTRA_SLUGS merges into PR payload redaction", () => {
  const burned = "YYBURNED01"; // synthetic stand-in for rotated/burned slugs
  process.env.OPS_REDACT_EXTRA_SLUGS = burned;
  const { incident } = upsertIncident({
    report_hash: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
    neo_version: "neo 0.1.0",
    unit: "docker-searxng",
    logs_excerpt: `customer touched ${burned} and docker.io/searxng/searxng:latest`,
    customer_repo_slug: "ZZTEST0001",
    severity: "warning",
  });
  const payload = buildAnonymousPrPayload(incident);
  const blob = `${payload.title}\n${payload.body}`;
  assert.equal(blob.includes(burned), false);
  assert.equal(blob.includes("ZZTEST0001"), false);
  assert.match(blob, /docker\.io\/searxng\/searxng:latest/);
  delete process.env.OPS_REDACT_EXTRA_SLUGS;
});

test("redactIdentifyingDetails preserves code filenames and flake attr paths while redacting real FQDNs", () => {
  const input = [
    "Edited docs/design/monitoring.md and tools/ci/commits.sh",
    "Checked nix/services/monitoring/app-down-check.nix and Cargo.toml and pr-assist.test.js",
    "Verified nix build .#checks.x86_64-linux.app-down-dedup",
    "Options: documentation.doc.enable = false, environment.extraOutputsToInstall, python3.doc, services.reporter.endpoint, nix.settings.sandbox",
    "Traceback: sphinx/search/init.py tools/static/search_scorer.js",
    "Secret hosts: ops.example.ch, ops.heimcloud.site, damo4mf20.ch, sub.private.sh, https://mybox.sh/api",
  ].join("\n");

  const clean = redactIdentifyingDetails(input);
  assert.match(clean, /docs\/design\/monitoring\.md/);
  assert.match(clean, /tools\/ci\/commits\.sh/);
  assert.match(clean, /nix\/services\/monitoring\/app-down-check\.nix/);
  assert.match(clean, /Cargo\.toml/);
  assert.match(clean, /pr-assist\.test\.js/);
  assert.match(clean, /checks\.x86_64-linux\.app-down-dedup/);
  assert.match(clean, /documentation\.doc\.enable = false/);
  assert.match(clean, /environment\.extraOutputsToInstall/);
  assert.match(clean, /python3\.doc/);
  assert.match(clean, /services\.reporter\.endpoint/);
  assert.match(clean, /nix\.settings\.sandbox/);
  assert.match(clean, /sphinx\/search\/init\.py/);
  assert.equal(clean.includes("ops.example.ch"), false, clean);
  assert.equal(clean.includes("ops.heimcloud.site"), false, clean);
  assert.equal(clean.includes("damo4mf20.ch"), false, clean);
  assert.equal(clean.includes("sub.private.sh"), false, clean);
  assert.equal(clean.includes("mybox.sh"), false, clean);
});

test("redactIdentifyingDetails strips personal names, phones, SSH/macOS/Windows paths, NixOS host strings, and board metadata", () => {
  process.env.OPS_REDACT_NAMES = "Alice Example,Bob";
  try {
    const dirty = [
      "- Board: Company, column Backlog",
      "- Link: https://board.private.example/card/545",
      "- Owner: Guy",
      "- Created: 2026-12-29 16:21 UTC by Guy",
      "Requested by Alice Example (tel +41 79 123 45 67) and Bob.",
      "SSH homeserver@privbox or root@localhost",
      "Paths /Users/alice/work and C:\\Users\\bob\\neo",
      "System nixos-system-unlistedbox-26.05.20261229.abc1234",
      "Reported by Autofix in nix/modules/core/container.nix",
      "+99 88 77 66",
    ].join("\n");

    const clean = redactIdentifyingDetails(dirty);
    for (const bad of [
      "Company, column Backlog",
      "board.private.example",
      "Guy",
      "Alice Example",
      "Bob",
      "+41 79 123 45 67",
      "privbox",
      "/Users/alice",
      "C:\\Users\\bob",
      "unlistedbox",
    ]) {
      assert.equal(clean.includes(bad), false, `still contains ${bad}:\n${clean}`);
    }
    assert.match(clean, /root@localhost/);
    assert.match(clean, /Reported by Autofix/);
    assert.match(clean, /nix\/modules\/core\/container\.nix/);
    assert.match(clean, /\(tel \[redacted-phone\]\)/);
    assert.match(clean, /^\+99 88 77 66$/m);
    assert.match(clean, /\[redacted-name\]/);
    assert.match(clean, /\[redacted-phone\]/);
    assert.match(clean, /\/Users\/\[redacted-user\]/);
    assert.match(clean, /C:\\Users\\\[redacted-user\]/);
    assert.match(clean, /homeserver@\[redacted-host\]/);
    assert.match(clean, /nixos-system-\[redacted-host\]-26\.05/);

    // Fail-closed gate catches configured names, phones, SSH hosts, and macOS/Windows paths.
    assert.ok(findIdentifierHits("Asked by Alice Example").some((h) => h.startsWith("personal_name:")));
    assert.ok(findIdentifierHits("Call +41 79 123 45 67 now").includes("phone"));
    assert.ok(findIdentifierHits("ssh admin@secretbox").some((h) => h.startsWith("ssh_host:")));
    assert.equal(findIdentifierHits("ssh root@localhost").length, 0);
    assert.ok(findIdentifierHits("/Users/alice/foo").includes("home_path"));
    assert.ok(findIdentifierHits("C:\\Users\\alice\\foo").includes("home_path"));
    // Unified diff added numeric line must not trip phone detector.
    assert.equal(findIdentifierHits("+41 79 123 45 67\n+99 88 77 66").length, 0);
  } finally {
    delete process.env.OPS_REDACT_NAMES;
  }
});

