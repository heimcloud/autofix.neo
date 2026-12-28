/**
 * SQLite (better-sqlite3) with WAL + foreign keys.
 * Path: OPS_DB_PATH (default /data/ops.sqlite).
 * Schema version via PRAGMA user_version (v2 adds fixing/testing/needs_human + fix_attempts).
 */
import Database from "better-sqlite3";
import fs from "node:fs";
import crypto from "node:crypto";
import path from "node:path";

const DB_PATH = process.env.OPS_DB_PATH || "/data/ops.sqlite";

/** Schema user_version: v2 autofix, v3 PR assist/push, v4 generic repos/watchers/issues. */
export const SCHEMA_VERSION = 4;

const STATUSES = [
  "open",
  "triaged",
  "fixing",
  "testing",
  "needs_human",
  "pr_opened",
  "resolved",
  "closed",
];
const CLASSES = ["software", "human_config", "unknown"];

let db;

export function getDbPath() {
  return DB_PATH;
}

export function getStatuses() {
  return STATUSES;
}

export function getClasses() {
  return CLASSES;
}

/** Reset singleton (tests only). */
export function _resetDbForTests() {
  if (db) {
    try {
      db.close();
    } catch {
      /* ignore */
    }
  }
  db = undefined;
}

export function getDb() {
  if (db) return db;

  const dir = path.dirname(DB_PATH);
  fs.mkdirSync(dir, { recursive: true });

  db = new Database(DB_PATH);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  db.pragma("temp_store = MEMORY");
  migrate(db);
  return db;
}

function migrate(database) {
  const version = Number(database.pragma("user_version", { simple: true }) || 0);
  if (version >= SCHEMA_VERSION) {
    ensureFixAttempts(database);
    ensureRequestColumns(database);
    ensurePrAssistTables(database);
    ensureGenericAutomationTables(database);
    return;
  }

  const tx = database.transaction(() => {
    const hasIncidents = database
      .prepare(
        `SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='incidents'`,
      )
      .get();

    if (!hasIncidents) {
      database.exec(createIncidentsSql());
      database.exec(createEventsSql());
      database.exec(createIndexesSql());
    } else if (version < 2) {
      // Rebuild incidents to widen CHECK constraint from v1 (SQLite cannot ALTER CHECK).
      database.exec(`
        CREATE TABLE incidents_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          report_hash TEXT NOT NULL UNIQUE,
          neo_version TEXT,
          plugin_urls TEXT,
          unit TEXT,
          logs_excerpt TEXT,
          customer_repo_slug TEXT,
          severity TEXT,
          target_hint TEXT,
          target_repo TEXT,
          status TEXT NOT NULL DEFAULT 'open'
            CHECK (status IN (${STATUSES.map((s) => `'${s}'`).join(", ")})),
          class TEXT NOT NULL DEFAULT 'unknown'
            CHECK (class IN ('software', 'human_config', 'unknown')),
          draft_pr_url TEXT,
          draft_pr_number INTEGER,
          draft_branch TEXT,
          compare_url TEXT,
          prepared_pr_title TEXT,
          prepared_pr_body TEXT,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          updated_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
      `);
      const cols = database.prepare(`PRAGMA table_info(incidents)`).all();
      const names = new Set(cols.map((c) => c.name));
      const copy = [
        "id",
        "report_hash",
        "neo_version",
        "plugin_urls",
        "unit",
        "logs_excerpt",
        "customer_repo_slug",
        "severity",
        "target_hint",
        "target_repo",
        "status",
        "class",
        "draft_pr_url",
        "draft_pr_number",
        "draft_branch",
        "created_at",
        "updated_at",
      ].filter((c) => names.has(c));
      database.exec(
        `INSERT INTO incidents_new (${copy.join(", ")})
         SELECT ${copy.join(", ")} FROM incidents`,
      );
      database.exec(`DROP TABLE incidents`);
      database.exec(`ALTER TABLE incidents_new RENAME TO incidents`);
      database.exec(createEventsSql());
      database.exec(createIndexesSql());
    }

    ensureFixAttempts(database);
    ensureRequestColumns(database);
    ensurePrAssistTables(database);
    ensureGenericAutomationTables(database);
    database.pragma(`user_version = ${SCHEMA_VERSION}`);
  });
  tx();
}

function createIncidentsSql() {
  return `
    CREATE TABLE IF NOT EXISTS incidents (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      report_hash TEXT NOT NULL UNIQUE,
      neo_version TEXT,
      plugin_urls TEXT,
      unit TEXT,
      logs_excerpt TEXT,
      customer_repo_slug TEXT,
      severity TEXT,
      target_hint TEXT,
      target_repo TEXT,
      status TEXT NOT NULL DEFAULT 'open'
        CHECK (status IN (${STATUSES.map((s) => `'${s}'`).join(", ")})),
      class TEXT NOT NULL DEFAULT 'unknown'
        CHECK (class IN ('software', 'human_config', 'unknown')),
      draft_pr_url TEXT,
      draft_pr_number INTEGER,
      draft_branch TEXT,
      compare_url TEXT,
      prepared_pr_title TEXT,
      prepared_pr_body TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `;
}

function createEventsSql() {
  return `
    CREATE TABLE IF NOT EXISTS incident_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      incident_id INTEGER NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      message TEXT,
      meta_json TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `;
}

function createIndexesSql() {
  return `
    CREATE INDEX IF NOT EXISTS idx_incidents_status ON incidents(status);
    CREATE INDEX IF NOT EXISTS idx_incidents_created ON incidents(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_incident_events_incident ON incident_events(incident_id);
  `;
}

function ensureFixAttempts(database) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS fix_attempts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      incident_id INTEGER NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
      attempt INTEGER NOT NULL,
      branch TEXT,
      result TEXT,
      evidence_path TEXT,
      compare_url TEXT,
      meta_json TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE (incident_id, attempt)
    );
    CREATE INDEX IF NOT EXISTS idx_fix_attempts_incident ON fix_attempts(incident_id);
  `);
}

/**
 * Where an incident came from (additive columns, no rebuild):
 *   source        reporter (POST /api/incidents, default) | manual (public form,
 *                 untrusted: never auto-enqueued) | admin (admin composer, trusted)
 *   title         short title (manual / admin)
 *   request_type  bug | feature (manual / admin)
 *   request_body  admin composer markdown, passed to Hermes verbatim
 *   contact       optional contact of a manual report: admin-only, never public,
 *                 never in a job, a PR or the board card
 */
export const SOURCES = ["reporter", "manual", "admin"];
function ensureRequestColumns(database) {
  const have = new Set(database.prepare(`PRAGMA table_info(incidents)`).all().map((c) => c.name));
  const add = [
    ["source", "TEXT NOT NULL DEFAULT 'reporter'"],
    ["title", "TEXT"],
    ["request_type", "TEXT"],
    ["request_body", "TEXT"],
    ["contact", "TEXT"],
  ];
  for (const [name, decl] of add) if (!have.has(name)) database.exec(`ALTER TABLE incidents ADD COLUMN ${name} ${decl}`);
  database.exec(`CREATE INDEX IF NOT EXISTS idx_incidents_source ON incidents(source)`);
}

/**
 * Manual report (public form) or admin request (composer): a new incident with
 * an explicit source. Never enqueues anything itself.
 */
export function createRequestIncident({ source, title, requestType, body, logsExcerpt = null, contact = null, targetRepo = null, unit = null }) {
  if (source !== "manual" && source !== "admin") throw new Error("invalid_source");
  const database = getDb();
  const now = new Date().toISOString();
  const hash = `${source}-${crypto.randomUUID()}`;
  const info = database
    .prepare(
      `INSERT INTO incidents (report_hash, unit, logs_excerpt, severity, target_hint, target_repo, status, class,
        source, title, request_type, request_body, contact, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      hash,
      unit,
      logsExcerpt,
      source === "manual" ? "warning" : "info",
      targetRepo,
      targetRepo,
      source === "admin" ? "software" : "unknown",
      source,
      title,
      requestType,
      source === "admin" ? body : null,
      source === "manual" ? contact : null,
      now,
      now,
    );
  const incident = database.prepare(`SELECT * FROM incidents WHERE id = ?`).get(info.lastInsertRowid);
  addIncidentEvent(
    incident.id,
    "ingest",
    source === "manual" ? "Manual report (public form, untrusted): waits for a human" : "Admin request (composer)",
    { source, request_type: requestType },
  );
  return incident;
}

export function addIncidentEvent(incidentId, kind, message, meta = null) {
  const database = getDb();
  const info = database
    .prepare(
      `INSERT INTO incident_events (incident_id, kind, message, meta_json)
       VALUES (?, ?, ?, ?)`,
    )
    .run(
      incidentId,
      kind,
      message || null,
      meta == null ? null : JSON.stringify(meta),
    );
  return database
    .prepare(`SELECT * FROM incident_events WHERE id = ?`)
    .get(info.lastInsertRowid);
}

/**
 * Idempotent ingest on report_hash.
 * @returns {{ incident: object, created: boolean }}
 */
export function upsertIncident(payload) {
  const database = getDb();
  const reportHash = String(payload.report_hash || "").trim();
  if (!reportHash) {
    throw Object.assign(new Error("report_hash_required"), { status: 400 });
  }

  const existing = database
    .prepare(`SELECT * FROM incidents WHERE report_hash = ?`)
    .get(reportHash);
  if (existing) {
    addIncidentEvent(existing.id, "ingest_duplicate", "Duplicate report_hash ignored", {
      report_hash: reportHash,
    });
    return { incident: existing, created: false };
  }

  const pluginUrls =
    payload.plugin_urls == null
      ? null
      : typeof payload.plugin_urls === "string"
        ? payload.plugin_urls
        : JSON.stringify(payload.plugin_urls);

  const severity = payload.severity != null ? String(payload.severity) : null;
  const targetHint = payload.target_hint != null ? String(payload.target_hint).trim() : null;
  const now = new Date().toISOString();

  const info = database
    .prepare(
      `INSERT INTO incidents (
        report_hash, neo_version, plugin_urls, unit, logs_excerpt,
        customer_repo_slug, severity, target_hint, target_repo,
        status, class, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', 'unknown', ?, ?)`,
    )
    .run(
      reportHash,
      payload.neo_version != null ? String(payload.neo_version) : null,
      pluginUrls,
      payload.unit != null ? String(payload.unit) : null,
      payload.logs_excerpt != null ? String(payload.logs_excerpt) : null,
      payload.customer_repo_slug != null ? String(payload.customer_repo_slug) : null,
      severity,
      targetHint,
      targetHint || null,
      now,
      now,
    );

  const incident = database
    .prepare(`SELECT * FROM incidents WHERE id = ?`)
    .get(info.lastInsertRowid);
  addIncidentEvent(incident.id, "ingest", "Incident ingested", {
    severity,
    target_hint: targetHint,
  });
  return { incident, created: true };
}

export function listIncidents({ status = null, limit = 100 } = {}) {
  const database = getDb();
  const lim = Math.min(Math.max(Number(limit) || 100, 1), 500);
  if (status) {
    return database
      .prepare(
        `SELECT * FROM incidents WHERE status = ? ORDER BY id DESC LIMIT ?`,
      )
      .all(status, lim);
  }
  return database
    .prepare(`SELECT * FROM incidents ORDER BY id DESC LIMIT ?`)
    .all(lim);
}

export function getIncident(id) {
  return getDb().prepare(`SELECT * FROM incidents WHERE id = ?`).get(id);
}

/** Most recent event of one kind (meta parsed), or null. */
export function getLatestIncidentEvent(incidentId, kind) {
  const row = getDb()
    .prepare(`SELECT * FROM incident_events WHERE incident_id = ? AND kind = ? ORDER BY id DESC LIMIT 1`)
    .get(incidentId, kind);
  if (!row) return null;
  let meta = null;
  try {
    meta = row.meta_json ? JSON.parse(row.meta_json) : null;
  } catch {
    meta = null;
  }
  return { ...row, meta };
}

/** All events of the given kinds for one incident (oldest first, no limit). */
export function listIncidentEventsOfKinds(incidentId, kinds) {
  const k = [...kinds].map(String);
  if (!k.length) return [];
  return getDb()
    .prepare(`SELECT * FROM incident_events WHERE incident_id = ? AND kind IN (${k.map(() => "?").join(", ")}) ORDER BY id ASC`)
    .all(incidentId, ...k);
}

export function listIncidentEvents(incidentId, { limit = 100 } = {}) {
  const lim = Math.min(Math.max(Number(limit) || 100, 1), 500);
  return getDb()
    .prepare(
      `SELECT * FROM incident_events WHERE incident_id = ? ORDER BY id ASC LIMIT ?`,
    )
    .all(incidentId, lim);
}

export function updateIncident(id, patch) {
  const database = getDb();
  const row = database.prepare(`SELECT * FROM incidents WHERE id = ?`).get(id);
  if (!row) return null;

  const next = { ...row };
  if (patch.status != null) {
    if (!STATUSES.includes(patch.status)) {
      throw Object.assign(new Error("invalid_status"), { status: 400 });
    }
    next.status = patch.status;
  }
  if (patch.class != null) {
    if (!CLASSES.includes(patch.class)) {
      throw Object.assign(new Error("invalid_class"), { status: 400 });
    }
    next.class = patch.class;
  }
  if (patch.target_repo !== undefined) {
    next.target_repo = patch.target_repo ? String(patch.target_repo).trim() : null;
  }
  if (patch.draft_pr_url !== undefined) next.draft_pr_url = patch.draft_pr_url;
  if (patch.draft_pr_number !== undefined) next.draft_pr_number = patch.draft_pr_number;
  if (patch.draft_branch !== undefined) next.draft_branch = patch.draft_branch;
  if (patch.compare_url !== undefined) next.compare_url = patch.compare_url;
  if (patch.prepared_pr_title !== undefined) {
    next.prepared_pr_title = patch.prepared_pr_title;
  }
  if (patch.prepared_pr_body !== undefined) {
    next.prepared_pr_body = patch.prepared_pr_body;
  }

  const now = new Date().toISOString();
  database
    .prepare(
      `UPDATE incidents SET
         status = ?, class = ?, target_repo = ?,
         draft_pr_url = ?, draft_pr_number = ?, draft_branch = ?,
         compare_url = ?, prepared_pr_title = ?, prepared_pr_body = ?,
         updated_at = ?
       WHERE id = ?`,
    )
    .run(
      next.status,
      next.class,
      next.target_repo,
      next.draft_pr_url,
      next.draft_pr_number,
      next.draft_branch,
      next.compare_url ?? null,
      next.prepared_pr_title ?? null,
      next.prepared_pr_body ?? null,
      now,
      id,
    );

  return database.prepare(`SELECT * FROM incidents WHERE id = ?`).get(id);
}

export function countByStatus() {
  const rows = getDb()
    .prepare(`SELECT status, COUNT(*) AS n FROM incidents GROUP BY status`)
    .all();
  const out = Object.fromEntries(STATUSES.map((s) => [s, 0]));
  for (const r of rows) out[r.status] = r.n;
  return out;
}

export function listDistinctCustomerRepoSlugs() {
  const rows = getDb()
    .prepare(
      `SELECT DISTINCT customer_repo_slug AS slug FROM incidents
       WHERE customer_repo_slug IS NOT NULL AND trim(customer_repo_slug) != ''`,
    )
    .all();
  return rows.map((r) => String(r.slug));
}

export function addFixAttempt(incidentId, { attempt, branch, result, evidence_path, compare_url, meta } = {}) {
  const database = getDb();
  const info = database
    .prepare(
      `INSERT INTO fix_attempts (incident_id, attempt, branch, result, evidence_path, compare_url, meta_json)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      incidentId,
      attempt,
      branch || null,
      result || null,
      evidence_path || null,
      compare_url || null,
      meta == null ? null : JSON.stringify(meta),
    );
  return database.prepare(`SELECT * FROM fix_attempts WHERE id = ?`).get(info.lastInsertRowid);
}

/** Merge a lab outcome into the incident's latest fix attempt row (no new attempt). */
export function updateLatestFixAttempt(incidentId, { result, metaPatch = {} } = {}) {
  const database = getDb();
  const row = database
    .prepare(`SELECT * FROM fix_attempts WHERE incident_id = ? ORDER BY attempt DESC, id DESC LIMIT 1`)
    .get(incidentId);
  if (!row) return null;
  let meta = {};
  try {
    meta = row.meta_json ? JSON.parse(row.meta_json) : {};
  } catch {
    meta = {};
  }
  database
    .prepare(`UPDATE fix_attempts SET result = ?, meta_json = ? WHERE id = ?`)
    .run(result || row.result, JSON.stringify({ ...meta, ...metaPatch }), row.id);
  return database.prepare(`SELECT * FROM fix_attempts WHERE id = ?`).get(row.id);
}

export function listFixAttempts(incidentId) {
  return getDb()
    .prepare(
      `SELECT * FROM fix_attempts WHERE incident_id = ? ORDER BY attempt ASC`,
    )
    .all(incidentId);
}

export function nextFixAttemptNumber(incidentId) {
  const row = getDb()
    .prepare(
      `SELECT COALESCE(MAX(attempt), 0) AS n FROM fix_attempts WHERE incident_id = ?`,
    )
    .get(incidentId);
  return Number(row?.n || 0) + 1;
}

function groupByIncident(rows) {
  const out = new Map();
  for (const r of rows) {
    if (!out.has(r.incident_id)) out.set(r.incident_id, []);
    out.get(r.incident_id).push(r);
  }
  return out;
}

/** All events for many incidents in one query → Map(incident_id → rows ASC). */
export function listEventsForIncidents(ids) {
  const list = [...new Set((ids || []).map(Number).filter(Boolean))];
  if (!list.length) return new Map();
  const rows = getDb()
    .prepare(
      `SELECT * FROM incident_events WHERE incident_id IN (SELECT value FROM json_each(?)) ORDER BY id ASC`,
    )
    .all(JSON.stringify(list));
  return groupByIncident(rows);
}

/** All fix attempts for many incidents → Map(incident_id → rows by attempt). */
export function listFixAttemptsForIncidents(ids) {
  const list = [...new Set((ids || []).map(Number).filter(Boolean))];
  if (!list.length) return new Map();
  const rows = getDb()
    .prepare(
      `SELECT * FROM fix_attempts WHERE incident_id IN (SELECT value FROM json_each(?)) ORDER BY incident_id, attempt ASC`,
    )
    .all(JSON.stringify(list));
  return groupByIncident(rows);
}

/**
 * Cheap change watermarks for live updates: max event / attempt ids and the
 * latest incident update. Every mutation path bumps at least one of them.
 */
export function getWatermarks() {
  const r = getDb()
    .prepare(
      `SELECT (SELECT COALESCE(MAX(id), 0) FROM incident_events) AS ev,
              (SELECT COALESCE(MAX(id), 0) FROM fix_attempts) AS fa,
              (SELECT COALESCE(MAX(updated_at), '') FROM incidents) AS up,
              (SELECT COUNT(*) FROM incidents) AS n`,
    )
    .get();
  return { ev: Number(r.ev), fa: Number(r.fa), up: String(r.up || ""), n: Number(r.n) };
}

/** Incident ids touched after the given watermarks (capped). */
export function incidentIdsChangedSince(w, limit = 200) {
  const rows = getDb()
    .prepare(
      `SELECT incident_id AS id FROM incident_events WHERE id > ?
       UNION SELECT incident_id FROM fix_attempts WHERE id > ?
       UNION SELECT id FROM incidents WHERE updated_at > ?
       LIMIT ?`,
    )
    .all(Number(w.ev) || 0, Number(w.fa) || 0, String(w.up || ""), limit + 1);
  return rows.map((r) => Number(r.id));
}

function ensurePrAssistTables(database) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS pull_requests (
      repo TEXT NOT NULL,
      number INTEGER NOT NULL,
      title TEXT NOT NULL DEFAULT '',
      body TEXT,
      author_login TEXT NOT NULL DEFAULT '',
      author_id INTEGER,
      state TEXT NOT NULL DEFAULT 'open',
      draft INTEGER NOT NULL DEFAULT 0,
      trusted INTEGER NOT NULL DEFAULT 0,
      head_sha TEXT NOT NULL DEFAULT '',
      head_ref TEXT NOT NULL DEFAULT '',
      head_repo TEXT,
      head_clone_url TEXT,
      base_ref TEXT NOT NULL DEFAULT '',
      maintainer_can_modify INTEGER NOT NULL DEFAULT 0,
      html_url TEXT,
      labels_json TEXT NOT NULL DEFAULT '[]',
      checks_status TEXT NOT NULL DEFAULT 'pending',
      checks_json TEXT NOT NULL DEFAULT '[]',
      review_status TEXT NOT NULL DEFAULT 'none',
      review_sha TEXT,
      review_summary TEXT,
      review_comment_id INTEGER,
      autofix_status TEXT NOT NULL DEFAULT 'none',
      autofix_attempts INTEGER NOT NULL DEFAULT 0,
      last_autofix_sha TEXT,
      autofix_summary TEXT,
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      synced_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (repo, number)
    );

    CREATE TABLE IF NOT EXISTS decisions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL,
      ref_key TEXT NOT NULL UNIQUE,
      repo TEXT,
      pr_number INTEGER,
      incident_id INTEGER,
      title TEXT NOT NULL,
      summary TEXT NOT NULL DEFAULT '',
      options_json TEXT NOT NULL DEFAULT '[]',
      payload_json TEXT NOT NULL DEFAULT '{}',
      status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'resolved', 'dismissed')),
      choice TEXT,
      note TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      resolved_at TEXT
    );

    CREATE TABLE IF NOT EXISTS push_subscriptions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      endpoint TEXT NOT NULL UNIQUE,
      p256dh TEXT NOT NULL,
      auth TEXT NOT NULL,
      user_agent TEXT,
      label TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      last_sent_at TEXT,
      last_error TEXT
    );

    CREATE TABLE IF NOT EXISTS trusted_authors (
      login TEXT PRIMARY KEY,
      github_id INTEGER,
      added_by TEXT NOT NULL DEFAULT 'admin',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_prs_state ON pull_requests(state, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_decisions_status ON decisions(status, created_at DESC);
  `);
}

export function upsertPullRequest(pr) {
  const database = getDb();
  const repo = String(pr.repo || "");
  const number = Number(pr.number);
  if (!repo || !number) throw new Error("repo and number required");
  const existing = database.prepare(`SELECT * FROM pull_requests WHERE repo = ? AND number = ?`).get(repo, number);
  const now = new Date().toISOString();
  database
    .prepare(
      `INSERT INTO pull_requests (
        repo, number, title, body, author_login, author_id, state, draft, trusted,
        head_sha, head_ref, head_repo, head_clone_url, base_ref, maintainer_can_modify,
        html_url, labels_json, checks_status, checks_json,
        review_status, review_sha, review_summary, review_comment_id,
        autofix_status, autofix_attempts, last_autofix_sha, autofix_summary,
        updated_at, synced_at
      ) VALUES (
        @repo, @number, @title, @body, @author_login, @author_id, @state, @draft, @trusted,
        @head_sha, @head_ref, @head_repo, @head_clone_url, @base_ref, @maintainer_can_modify,
        @html_url, @labels_json, @checks_status, @checks_json,
        @review_status, @review_sha, @review_summary, @review_comment_id,
        @autofix_status, @autofix_attempts, @last_autofix_sha, @autofix_summary,
        @updated_at, @synced_at
      )
      ON CONFLICT(repo, number) DO UPDATE SET
        title = excluded.title,
        body = excluded.body,
        author_login = excluded.author_login,
        author_id = COALESCE(excluded.author_id, pull_requests.author_id),
        state = excluded.state,
        draft = excluded.draft,
        trusted = excluded.trusted,
        head_sha = excluded.head_sha,
        head_ref = excluded.head_ref,
        head_repo = excluded.head_repo,
        head_clone_url = excluded.head_clone_url,
        base_ref = excluded.base_ref,
        maintainer_can_modify = excluded.maintainer_can_modify,
        html_url = excluded.html_url,
        labels_json = excluded.labels_json,
        checks_status = excluded.checks_status,
        checks_json = excluded.checks_json,
        review_status = COALESCE(NULLIF(excluded.review_status, ''), pull_requests.review_status),
        review_sha = COALESCE(excluded.review_sha, pull_requests.review_sha),
        review_summary = COALESCE(excluded.review_summary, pull_requests.review_summary),
        review_comment_id = COALESCE(excluded.review_comment_id, pull_requests.review_comment_id),
        autofix_status = COALESCE(NULLIF(excluded.autofix_status, ''), pull_requests.autofix_status),
        autofix_attempts = CASE WHEN excluded.autofix_attempts > pull_requests.autofix_attempts THEN excluded.autofix_attempts ELSE pull_requests.autofix_attempts END,
        last_autofix_sha = COALESCE(excluded.last_autofix_sha, pull_requests.last_autofix_sha),
        autofix_summary = COALESCE(excluded.autofix_summary, pull_requests.autofix_summary),
        updated_at = excluded.updated_at,
        synced_at = excluded.synced_at`,
    )
    .run({
      repo,
      number,
      title: String(pr.title ?? existing?.title ?? ""),
      body: pr.body !== undefined ? pr.body : existing?.body ?? null,
      author_login: String(pr.author_login ?? existing?.author_login ?? ""),
      author_id: pr.author_id != null ? Number(pr.author_id) : existing?.author_id ?? null,
      state: String(pr.state ?? existing?.state ?? "open"),
      draft: pr.draft != null ? (pr.draft ? 1 : 0) : existing?.draft ?? 0,
      trusted: pr.trusted != null ? (pr.trusted ? 1 : 0) : existing?.trusted ?? 0,
      head_sha: String(pr.head_sha ?? existing?.head_sha ?? ""),
      head_ref: String(pr.head_ref ?? existing?.head_ref ?? ""),
      head_repo: pr.head_repo ?? existing?.head_repo ?? null,
      head_clone_url: pr.head_clone_url ?? existing?.head_clone_url ?? null,
      base_ref: String(pr.base_ref ?? existing?.base_ref ?? ""),
      maintainer_can_modify: pr.maintainer_can_modify != null ? (pr.maintainer_can_modify ? 1 : 0) : existing?.maintainer_can_modify ?? 0,
      html_url: pr.html_url ?? existing?.html_url ?? null,
      labels_json: pr.labels ? JSON.stringify(pr.labels) : existing?.labels_json ?? "[]",
      checks_status: String(pr.checks_status ?? existing?.checks_status ?? "pending"),
      checks_json: pr.checks ? JSON.stringify(pr.checks) : existing?.checks_json ?? "[]",
      review_status: pr.review_status ?? existing?.review_status ?? "none",
      review_sha: pr.review_sha ?? existing?.review_sha ?? null,
      review_summary: pr.review_summary ?? existing?.review_summary ?? null,
      review_comment_id: pr.review_comment_id ?? existing?.review_comment_id ?? null,
      autofix_status: pr.autofix_status ?? existing?.autofix_status ?? "none",
      autofix_attempts: pr.autofix_attempts != null ? Number(pr.autofix_attempts) : existing?.autofix_attempts ?? 0,
      last_autofix_sha: pr.last_autofix_sha ?? existing?.last_autofix_sha ?? null,
      autofix_summary: pr.autofix_summary ?? existing?.autofix_summary ?? null,
      updated_at: pr.updated_at || now,
      synced_at: now,
    });
  return getPullRequest(repo, number);
}

export function getPullRequest(repo, number) {
  return getDb().prepare(`SELECT * FROM pull_requests WHERE repo = ? AND number = ?`).get(repo, Number(number)) || null;
}

export function listPullRequests({ state = "open", limit = 100 } = {}) {
  const database = getDb();
  if (state === "all") {
    return database.prepare(`SELECT * FROM pull_requests ORDER BY state = 'open' DESC, updated_at DESC LIMIT ?`).all(limit);
  }
  return database.prepare(`SELECT * FROM pull_requests WHERE state = ? ORDER BY updated_at DESC LIMIT ?`).all(state, limit);
}

export function markMissingOpenPrsClosed(repo, openNumbers) {
  const database = getDb();
  const keep = new Set((openNumbers || []).map(Number));
  const current = database.prepare(`SELECT number FROM pull_requests WHERE repo = ? AND state = 'open'`).all(repo);
  const now = new Date().toISOString();
  for (const row of current) {
    if (!keep.has(Number(row.number))) {
      database.prepare(`UPDATE pull_requests SET state = 'closed', synced_at = ? WHERE repo = ? AND number = ?`).run(now, repo, row.number);
    }
  }
}

export function upsertDecision({ kind, ref_key, repo = null, pr_number = null, incident_id = null, title, summary = "", options = [], payload = {} }) {
  const database = getDb();
  const existing = database.prepare(`SELECT * FROM decisions WHERE ref_key = ?`).get(ref_key);
  if (existing) {
    if (existing.status === "pending") {
      database
        .prepare(`UPDATE decisions SET title = ?, summary = ?, options_json = ?, payload_json = ? WHERE id = ?`)
        .run(title, summary, JSON.stringify(options), JSON.stringify(payload), existing.id);
    }
    return { decision: getDecision(existing.id), created: false };
  }
  const info = database
    .prepare(
      `INSERT INTO decisions (kind, ref_key, repo, pr_number, incident_id, title, summary, options_json, payload_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(kind, ref_key, repo, pr_number, incident_id, title, summary, JSON.stringify(options), JSON.stringify(payload));
  return { decision: getDecision(info.lastInsertRowid), created: true };
}

export function getDecision(id) {
  return getDb().prepare(`SELECT * FROM decisions WHERE id = ?`).get(Number(id)) || null;
}

export function listDecisions({ status = "pending", limit = 100 } = {}) {
  const database = getDb();
  if (status === "all") {
    return database.prepare(`SELECT * FROM decisions ORDER BY status = 'pending' DESC, created_at DESC LIMIT ?`).all(limit);
  }
  return database.prepare(`SELECT * FROM decisions WHERE status = ? ORDER BY created_at DESC LIMIT ?`).all(status, limit);
}

export function countPendingDecisions() {
  const r = getDb().prepare(`SELECT COUNT(*) AS n FROM decisions WHERE status = 'pending'`).get();
  return Number(r?.n || 0);
}

export function resolveDecision(id, { choice, note = "", status = "resolved" }) {
  const database = getDb();
  const now = new Date().toISOString();
  database
    .prepare(`UPDATE decisions SET status = ?, choice = ?, note = ?, resolved_at = ? WHERE id = ?`)
    .run(status, String(choice || ""), String(note || ""), now, Number(id));
  return getDecision(id);
}

export function upsertPushSubscription({ endpoint, p256dh, auth, user_agent = "", label = "" }) {
  const database = getDb();
  database
    .prepare(
      `INSERT INTO push_subscriptions (endpoint, p256dh, auth, user_agent, label)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(endpoint) DO UPDATE SET
         p256dh = excluded.p256dh,
         auth = excluded.auth,
         user_agent = excluded.user_agent,
         label = CASE WHEN excluded.label != '' THEN excluded.label ELSE push_subscriptions.label END,
         last_error = NULL`,
    )
    .run(endpoint, p256dh, auth, String(user_agent || "").slice(0, 200), String(label || "").slice(0, 80));
  return database.prepare(`SELECT * FROM push_subscriptions WHERE endpoint = ?`).get(endpoint);
}

export function listPushSubscriptions() {
  return getDb().prepare(`SELECT * FROM push_subscriptions ORDER BY id DESC`).all();
}

export function deletePushSubscription(id) {
  getDb().prepare(`DELETE FROM push_subscriptions WHERE id = ?`).run(Number(id));
}

export function deletePushSubscriptionByEndpoint(endpoint) {
  getDb().prepare(`DELETE FROM push_subscriptions WHERE endpoint = ?`).run(String(endpoint || ""));
}

export function markPushSubscriptionResult(id, error) {
  const now = new Date().toISOString();
  getDb()
    .prepare(`UPDATE push_subscriptions SET last_sent_at = ?, last_error = ? WHERE id = ?`)
    .run(now, error ? String(error).slice(0, 200) : null, Number(id));
}

export function listTrustedAuthors() {
  return getDb().prepare(`SELECT * FROM trusted_authors ORDER BY login ASC`).all();
}

export function addTrustedAuthor(login, { github_id = null, added_by = "admin" } = {}) {
  const clean = String(login || "").trim().toLowerCase();
  if (!clean) throw new Error("login required");
  getDb()
    .prepare(
      `INSERT INTO trusted_authors (login, github_id, added_by)
       VALUES (?, ?, ?)
       ON CONFLICT(login) DO UPDATE SET github_id = COALESCE(excluded.github_id, trusted_authors.github_id)`,
    )
    .run(clean, github_id != null ? Number(github_id) : null, added_by);
  return getDb().prepare(`SELECT * FROM trusted_authors WHERE login = ?`).get(clean);
}

export function removeTrustedAuthor(login) {
  const clean = String(login || "").trim().toLowerCase();
  getDb().prepare(`DELETE FROM trusted_authors WHERE login = ?`).run(clean);
}

// ------------------------------------------------ generic repos, watchers, issues (v4)

function ensureGenericAutomationTables(database) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS repositories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      slug TEXT NOT NULL UNIQUE,
      fork_slug TEXT,
      base_ref TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      pr_review INTEGER NOT NULL DEFAULT 1,
      pr_autofix INTEGER NOT NULL DEFAULT 1,
      issue_autopilot INTEGER NOT NULL DEFAULT 1,
      auto_merge_bot INTEGER NOT NULL DEFAULT 0,
      auto_merge_human INTEGER NOT NULL DEFAULT 0,
      auto_merge_method TEXT NOT NULL DEFAULT 'rebase'
        CHECK (auto_merge_method IN ('rebase', 'squash', 'merge')),
      custom_instructions TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS watchers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      repo_slug TEXT NOT NULL,
      name TEXT NOT NULL,
      schedule TEXT NOT NULL DEFAULT 'daily'
        CHECK (schedule IN ('daily', 'weekly', 'manual')),
      prompt TEXT NOT NULL,
      auto_merge INTEGER NOT NULL DEFAULT 1,
      enabled INTEGER NOT NULL DEFAULT 1,
      last_run_at TEXT,
      last_status TEXT NOT NULL DEFAULT 'idle',
      last_summary TEXT,
      last_pr_number INTEGER,
      last_pr_url TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (repo_slug) REFERENCES repositories(slug) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS github_issues (
      repo TEXT NOT NULL,
      number INTEGER NOT NULL,
      title TEXT NOT NULL DEFAULT '',
      body TEXT,
      author_login TEXT NOT NULL DEFAULT '',
      author_id INTEGER,
      state TEXT NOT NULL DEFAULT 'open',
      trusted INTEGER NOT NULL DEFAULT 0,
      html_url TEXT,
      labels_json TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'open',
      linked_pr_number INTEGER,
      linked_pr_url TEXT,
      summary TEXT,
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      synced_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (repo, number)
    );

    CREATE INDEX IF NOT EXISTS idx_watchers_repo ON watchers(repo_slug);
    CREATE INDEX IF NOT EXISTS idx_gh_issues_state ON github_issues(state, updated_at DESC);
  `);
}

export function listRepositories() {
  return getDb().prepare(`SELECT * FROM repositories ORDER BY slug ASC`).all();
}

export function getRepository(slug) {
  return getDb().prepare(`SELECT * FROM repositories WHERE lower(slug) = lower(?)`).get(String(slug || "").trim()) || null;
}

export function upsertRepository(repo) {
  const database = getDb();
  const slug = String(repo.slug || "").trim();
  if (!slug || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(slug)) throw new Error("valid owner/repo slug required");
  const existing = getRepository(slug);
  const forkSlug = repo.fork_slug !== undefined ? (String(repo.fork_slug || "").trim() || null) : existing?.fork_slug ?? null;
  if (forkSlug && !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(forkSlug)) throw new Error("invalid fork owner/repo");
  const baseRef = repo.base_ref !== undefined ? (String(repo.base_ref || "").trim() || null) : existing?.base_ref ?? null;
  const method = ["rebase", "squash", "merge"].includes(repo.auto_merge_method)
    ? repo.auto_merge_method
    : existing?.auto_merge_method || "rebase";
  const now = new Date().toISOString();
  database
    .prepare(
      `INSERT INTO repositories (
        slug, fork_slug, base_ref, enabled, pr_review, pr_autofix,
        issue_autopilot, auto_merge_bot, auto_merge_human, auto_merge_method,
        custom_instructions, updated_at
      ) VALUES (
        @slug, @fork_slug, @base_ref, @enabled, @pr_review, @pr_autofix,
        @issue_autopilot, @auto_merge_bot, @auto_merge_human, @auto_merge_method,
        @custom_instructions, @updated_at
      )
      ON CONFLICT(slug) DO UPDATE SET
        fork_slug = excluded.fork_slug,
        base_ref = excluded.base_ref,
        enabled = excluded.enabled,
        pr_review = excluded.pr_review,
        pr_autofix = excluded.pr_autofix,
        issue_autopilot = excluded.issue_autopilot,
        auto_merge_bot = excluded.auto_merge_bot,
        auto_merge_human = excluded.auto_merge_human,
        auto_merge_method = excluded.auto_merge_method,
        custom_instructions = excluded.custom_instructions,
        updated_at = excluded.updated_at`,
    )
    .run({
      slug: existing ? existing.slug : slug,
      fork_slug: forkSlug,
      base_ref: baseRef,
      enabled: repo.enabled != null ? (repo.enabled ? 1 : 0) : existing?.enabled ?? 1,
      pr_review: repo.pr_review != null ? (repo.pr_review ? 1 : 0) : existing?.pr_review ?? 1,
      pr_autofix: repo.pr_autofix != null ? (repo.pr_autofix ? 1 : 0) : existing?.pr_autofix ?? 1,
      issue_autopilot: repo.issue_autopilot != null ? (repo.issue_autopilot ? 1 : 0) : existing?.issue_autopilot ?? 1,
      auto_merge_bot: repo.auto_merge_bot != null ? (repo.auto_merge_bot ? 1 : 0) : existing?.auto_merge_bot ?? 0,
      auto_merge_human: repo.auto_merge_human != null ? (repo.auto_merge_human ? 1 : 0) : existing?.auto_merge_human ?? 0,
      auto_merge_method: method,
      custom_instructions: repo.custom_instructions !== undefined ? String(repo.custom_instructions || "").slice(0, 4000) : existing?.custom_instructions ?? "",
      updated_at: now,
    });
  return getRepository(slug);
}

export function deleteRepository(slug) {
  getDb().prepare(`DELETE FROM repositories WHERE lower(slug) = lower(?)`).run(String(slug || "").trim());
}

/** Seed repositories table from legacy OPS_TARGETS once if completely empty. */
export function seedRepositoriesIfEmpty(targets) {
  const existing = listRepositories();
  if (existing.length > 0 || !Array.isArray(targets) || !targets.length) return existing;
  for (const t of targets) {
    if (!t?.upstream) continue;
    try {
      upsertRepository({
        slug: t.upstream,
        fork_slug: t.fork || null,
        base_ref: t.baseRef || null,
        enabled: true,
        pr_review: true,
        pr_autofix: true,
        issue_autopilot: true,
        auto_merge_bot: false,
      });
    } catch {
      /* ignore bad seed */
    }
  }
  return listRepositories();
}

export function listWatchers(repoSlug = null) {
  const database = getDb();
  if (repoSlug) {
    return database.prepare(`SELECT * FROM watchers WHERE lower(repo_slug) = lower(?) ORDER BY id ASC`).all(String(repoSlug));
  }
  return database.prepare(`SELECT * FROM watchers ORDER BY repo_slug ASC, id ASC`).all();
}

export function getWatcher(id) {
  return getDb().prepare(`SELECT * FROM watchers WHERE id = ?`).get(Number(id)) || null;
}

export function createWatcher({ repo_slug, name, schedule = "daily", prompt, auto_merge = true, enabled = true }) {
  const database = getDb();
  const repo = getRepository(repo_slug);
  if (!repo) throw new Error(`repository ${repo_slug} not found`);
  const cleanName = String(name || "").trim().slice(0, 120);
  const cleanPrompt = String(prompt || "").trim().slice(0, 4000);
  if (!cleanName || !cleanPrompt) throw new Error("watcher name and instructions are required");
  const sched = ["daily", "weekly", "manual"].includes(schedule) ? schedule : "daily";
  const info = database
    .prepare(
      `INSERT INTO watchers (repo_slug, name, schedule, prompt, auto_merge, enabled)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(repo.slug, cleanName, sched, cleanPrompt, auto_merge ? 1 : 0, enabled ? 1 : 0);
  return getWatcher(info.lastInsertRowid);
}

export function updateWatcherRun(id, patch = {}) {
  const cur = getWatcher(id);
  if (!cur) return null;
  const now = new Date().toISOString();
  getDb()
    .prepare(
      `UPDATE watchers SET
        last_run_at = COALESCE(?, last_run_at),
        last_status = COALESCE(?, last_status),
        last_summary = COALESCE(?, last_summary),
        last_pr_number = COALESCE(?, last_pr_number),
        last_pr_url = COALESCE(?, last_pr_url),
        enabled = COALESCE(?, enabled),
        auto_merge = COALESCE(?, auto_merge),
        updated_at = ?
       WHERE id = ?`,
    )
    .run(
      patch.last_run_at ?? null,
      patch.last_status ?? null,
      patch.last_summary ?? null,
      patch.last_pr_number != null ? Number(patch.last_pr_number) : null,
      patch.last_pr_url ?? null,
      patch.enabled != null ? (patch.enabled ? 1 : 0) : null,
      patch.auto_merge != null ? (patch.auto_merge ? 1 : 0) : null,
      now,
      Number(id),
    );
  return getWatcher(id);
}

export function deleteWatcher(id) {
  getDb().prepare(`DELETE FROM watchers WHERE id = ?`).run(Number(id));
}

export function upsertGithubIssue(issue) {
  const database = getDb();
  const repo = String(issue.repo || "").trim();
  const number = Number(issue.number);
  if (!repo || !number) throw new Error("repo and number required");
  const existing = database.prepare(`SELECT * FROM github_issues WHERE repo = ? AND number = ?`).get(repo, number);
  const now = new Date().toISOString();
  database
    .prepare(
      `INSERT INTO github_issues (
        repo, number, title, body, author_login, author_id, state, trusted,
        html_url, labels_json, status, linked_pr_number, linked_pr_url, summary,
        updated_at, synced_at
      ) VALUES (
        @repo, @number, @title, @body, @author_login, @author_id, @state, @trusted,
        @html_url, @labels_json, @status, @linked_pr_number, @linked_pr_url, @summary,
        @updated_at, @synced_at
      )
      ON CONFLICT(repo, number) DO UPDATE SET
        title = excluded.title,
        body = excluded.body,
        author_login = excluded.author_login,
        author_id = COALESCE(excluded.author_id, github_issues.author_id),
        state = excluded.state,
        trusted = excluded.trusted,
        html_url = excluded.html_url,
        labels_json = excluded.labels_json,
        status = COALESCE(NULLIF(excluded.status, ''), github_issues.status),
        linked_pr_number = COALESCE(excluded.linked_pr_number, github_issues.linked_pr_number),
        linked_pr_url = COALESCE(excluded.linked_pr_url, github_issues.linked_pr_url),
        summary = COALESCE(excluded.summary, github_issues.summary),
        updated_at = excluded.updated_at,
        synced_at = excluded.synced_at`,
    )
    .run({
      repo,
      number,
      title: String(issue.title ?? existing?.title ?? ""),
      body: issue.body !== undefined ? issue.body : existing?.body ?? null,
      author_login: String(issue.author_login ?? existing?.author_login ?? ""),
      author_id: issue.author_id != null ? Number(issue.author_id) : existing?.author_id ?? null,
      state: String(issue.state ?? existing?.state ?? "open"),
      trusted: issue.trusted != null ? (issue.trusted ? 1 : 0) : existing?.trusted ?? 0,
      html_url: issue.html_url ?? existing?.html_url ?? null,
      labels_json: issue.labels ? JSON.stringify(issue.labels) : existing?.labels_json ?? "[]",
      status: issue.status ?? existing?.status ?? "open",
      linked_pr_number: issue.linked_pr_number ?? existing?.linked_pr_number ?? null,
      linked_pr_url: issue.linked_pr_url ?? existing?.linked_pr_url ?? null,
      summary: issue.summary ?? existing?.summary ?? null,
      updated_at: issue.updated_at || now,
      synced_at: now,
    });
  return getGithubIssue(repo, number);
}

export function getGithubIssue(repo, number) {
  return getDb().prepare(`SELECT * FROM github_issues WHERE repo = ? AND number = ?`).get(String(repo || ""), Number(number)) || null;
}

export function listGithubIssues({ state = "open", limit = 100 } = {}) {
  const database = getDb();
  if (state === "all") {
    return database.prepare(`SELECT * FROM github_issues ORDER BY state = 'open' DESC, updated_at DESC LIMIT ?`).all(limit);
  }
  return database.prepare(`SELECT * FROM github_issues WHERE state = ? ORDER BY updated_at DESC LIMIT ?`).all(state, limit);
}

export function markMissingOpenIssuesClosed(repo, openNumbers) {
  const database = getDb();
  const keep = new Set((openNumbers || []).map(Number));
  const current = database.prepare(`SELECT number FROM github_issues WHERE repo = ? AND state = 'open'`).all(repo);
  const now = new Date().toISOString();
  for (const row of current) {
    if (!keep.has(Number(row.number))) {
      database.prepare(`UPDATE github_issues SET state = 'closed', status = 'closed', synced_at = ? WHERE repo = ? AND number = ?`).run(now, repo, row.number);
    }
  }
}
