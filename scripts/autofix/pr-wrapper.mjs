#!/usr/bin/env node
/**
 * neo-autofix-pr: the only code that hands the GitHub token (classic PAT of
 * the bot account that owns the forks, scope public_repo, materialized to
 * /run/neo-autofix/github-token) to the REST API. The same token pushes
 * fix/* | ops/* branches to the forks, but only through neo-autofix-env +
 * the worker's push guard (push-guard.mjs).
 *
 * The worker hands it ONE GitHub REST request as JSON on stdin
 *   {"method":"GET","path":"/repos/example-upstream/neo/pulls?head=example-bot:fix/x&state=all"}
 * and gets ONE JSON line on stdout:
 *   {"ok":true,"status":200,"data":...}          request sent (any HTTP status)
 *   {"ok":false,"refused":true,"reason":"..."}  exit 3: not on the whitelist
 *   {"ok":false,"no_token":true,...}            exit 4: token file missing
 *   {"ok":false,"error":"..."}                  exit 5: network / bad response
 *
 * Whitelist, per configured target (OPS_TARGETS, see targets.js) U = upstream,
 * B = the bot (fork owner):
 *   GET   /repos/U/pulls?head=B:<fix/*|ops/*>&state=open|closed|all
 *   GET   /repos/U/pulls?state=open      (discovery of PRs from the fork)
 *   POST  /repos/U/pulls              head B:<fix/*|ops/*> of the
 *                                     configured fork, base = baseRef,
 *                                     keys title/body/head/base/draft/
 *                                     maintainer_can_modify/head_repo only
 *   GET   /repos/U/pulls/N
 *   PATCH /repos/U/pulls/N            title/body only, PRs the bot opened
 *   POST  /repos/U/issues/N/comments  {body}, PRs from the configured fork
 *   GET   /repos/U/issues/N/comments | /pulls/N/comments | /pulls/N/reviews
 *   POST  /repos/U/pulls/N/requested_reviewers  {reviewers:[login…]}, fork PRs
 *   Reviewer detection (read-only):
 *   GET   /repos/U                    (owner type, default branch)
 *   GET   /repos/U/contents/{CODEOWNERS,.github/CODEOWNERS,docs/CODEOWNERS}?ref=
 *   GET   /repos/U/collaborators      (403 without push access: expected)
 *   GET   /users/<login>              (numeric id + type of a reviewer)
 *   GET   /orgs/<owner of U>/teams/<team>/members  (CODEOWNERS teams)
 * Fork PR = the wrapper GETs it first: head repo = the target's fork, head ref
 * fix/* | ops/*, base = the upstream (whoever opened it: the bot, or a
 * maintainer from the compare link). PATCH additionally needs user.login =
 * bot login. Everything else is refused before the token is read. Outgoing
 * title/body/comment text goes through the fail-closed identifier scan (the
 * worker runs the full gate with the DB slugs before; this is defense in depth).
 * The API base is api.github.com; OPS_PR_API_BASE may only point to
 * http://127.0.0.1 / localhost (tests). No redirects are followed.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadTargets, loadDynamicRepos, findTarget, forkOwner, validRef, LOGIN_RE } from "../../app/lib/targets.js";
import { findIdentifierHits, getExtraRedactSlugs } from "../../app/lib/redact.js";

export const CODEOWNERS_PATHS = ["CODEOWNERS", ".github/CODEOWNERS", "docs/CODEOWNERS"];
export const BRANCH_RE = /^(fix|ops|autofix)\/[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/;
export const ASSIST_MARKERS = ["<!-- neo-ai-review -->", "<!-- neo-pr-autofix -->", "<!-- neo-watcher -->", "<!-- neo-issue-fix -->", "<!-- neo-auto-merge -->"];
const MAX_BODY = 60000;

function hasAssistMarker(text) {
  const s = String(text || "");
  return ASSIST_MARKERS.some((m) => s.includes(m));
}

export class Refused extends Error {}
const refuse = (msg) => {
  throw new Refused(msg);
};

function ownerOf(slug) {
  return String(slug).split("/")[0];
}

function validBranch(b) {
  return typeof b === "string" && BRANCH_RE.test(b) && !b.includes("..") && !b.endsWith(".lock");
}

function allowOnlyKeys(obj, keys, what) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) refuse(`${what}: body must be a JSON object`);
  for (const k of Object.keys(obj)) if (!keys.includes(k)) refuse(`${what}: field ${k} is not allowed`);
}

function checkText(v, what, max = MAX_BODY) {
  if (typeof v !== "string") refuse(`${what} must be a string`);
  if (v.length > max) refuse(`${what} is too long`);
  const hits = findIdentifierHits(v, { knownSlugs: getExtraRedactSlugs() });
  if (hits.length) refuse(`${what} blocked by the redaction gate (${hits.length} identifier hit(s))`);
}

function parseQuery(qs, allowed) {
  const out = {};
  if (!qs) return out;
  for (const part of qs.split("&")) {
    if (!part) continue;
    const i = part.indexOf("=");
    const k = decodeURIComponent(i < 0 ? part : part.slice(0, i));
    const v = decodeURIComponent(i < 0 ? "" : part.slice(i + 1));
    if (!allowed.includes(k)) refuse(`query parameter ${k} is not allowed`);
    if (k in out) refuse(`duplicate query parameter ${k}`);
    out[k] = v;
  }
  return out;
}

const PAGING = ["per_page", "page", "since"];
function checkPaging(q) {
  if (q.per_page != null && !/^\d{1,3}$/.test(q.per_page)) refuse("bad per_page");
  if (q.page != null && !/^\d{1,4}$/.test(q.page)) refuse("bad page");
  if (q.since != null && !/^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(q.since)) refuse("bad since");
}

/**
 * Pure policy check. Returns {kind, target, number?, needsOwnership, query}
 * or throws Refused. The caller performs the ownership GET when asked.
 */
export function checkRequest(req, { targets = loadTargets(), prAssist = false } = {}) {
  if (!req || typeof req !== "object") refuse("request must be a JSON object");
  const method = String(req.method || "").toUpperCase();
  const full = String(req.path || "");
  if (!/^\/(repos|users|orgs)\//.test(full) || /[\s#\\]|%2f|%2e|\/\.\.?(\/|$|\?)/i.test(full)) refuse("path not allowed");
  const [p, qs = ""] = full.split(/\?(.*)/s, 2);
  const body = req.body;
  let r;
  if ((r = /^\/users\/([^/]+)$/.exec(p))) {
    if (method !== "GET") refuse(`${method} /users/<login> is not allowed`);
    if (qs) refuse("no query");
    if (!LOGIN_RE.test(r[1])) refuse("bad login");
    return { kind: "get_user", login: r[1] };
  }
  if ((r = /^\/orgs\/([^/]+)\/teams\/([^/]+)\/members$/.exec(p))) {
    if (method !== "GET") refuse(`${method} team members is not allowed`);
    const q = parseQuery(qs, PAGING);
    checkPaging(q);
    if (!LOGIN_RE.test(r[1]) || !/^[A-Za-z0-9_.-]{1,100}$/.test(r[2])) refuse("bad team");
    // Only teams of an organization that owns a configured upstream.
    if (!targets.some((t) => ownerOf(t.upstream).toLowerCase() === r[1].toLowerCase())) refuse(`org ${r[1]} owns no configured target`);
    return { kind: "list_team_members", org: r[1], team: r[2] };
  }
  const m = /^\/repos\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)(\/.*)?$/.exec(p);
  if (!m) refuse("path not allowed");
  const target = findTarget(targets, `${m[1]}/${m[2]}`);
  // Exact upstream only (case-insensitive lookup, but the path must name it).
  if (!target) refuse(`repo ${m[1]}/${m[2]} is not a configured target`);
  const rest = m[3] || "";
  if (rest === "") {
    if (method !== "GET") refuse(`${method} /repos/U is not allowed`);
    if (qs) refuse("no query");
    return { kind: "get_repo", target };
  }
  if ((r = /^\/contents\/(.+)$/.exec(rest))) {
    if (method !== "GET") refuse(`${method} contents is not allowed`);
    if (!CODEOWNERS_PATHS.includes(r[1])) refuse("only CODEOWNERS files may be read");
    const q = parseQuery(qs, ["ref"]);
    if (q.ref != null && !validRef(q.ref)) refuse("bad ref");
    return { kind: "get_codeowners", target, file: r[1] };
  }
  if (rest === "/collaborators") {
    if (method !== "GET") refuse(`${method} /collaborators is not allowed`);
    const q = parseQuery(qs, PAGING);
    checkPaging(q);
    return { kind: "list_collaborators", target };
  }
  if ((r = /^\/pulls\/([1-9]\d{0,8})\/requested_reviewers$/.exec(rest))) {
    if (method !== "POST") refuse(`${method} requested_reviewers is not allowed`);
    if (qs) refuse("no query");
    allowOnlyKeys(body, ["reviewers"], "request reviewers");
    if (!Array.isArray(body.reviewers) || !body.reviewers.length || body.reviewers.length > 15) refuse("reviewers must be 1-15 logins");
    for (const l of body.reviewers) if (typeof l !== "string" || !LOGIN_RE.test(l)) refuse("bad reviewer login");
    return { kind: "request_reviewers", target, number: Number(r[1]), needsOwnership: "fork" };
  }
  if ((r = /^\/pulls$/.exec(rest))) {
    if (method === "GET") {
      const q = parseQuery(qs, ["head", "state", ...PAGING]);
      checkPaging(q);
      if (q.state != null && !["open", "closed", "all"].includes(q.state)) refuse("bad state");
      // Discovery: open PRs of the upstream (read-only; the worker filters by fork head).
      if (q.head == null && q.state === "open") return { kind: "list_open_pulls", target, query: q };
      const hm = /^([A-Za-z0-9-]+):(.+)$/.exec(q.head || "");
      if (!hm || !target.fork || hm[1].toLowerCase() !== ownerOf(target.fork).toLowerCase() || !validBranch(hm[2])) refuse("pull list needs head=<fork owner>:<fix/*|ops/*> (or state=open)");
      return { kind: "list_pulls", target, query: q };
    }
    if (method === "POST") {
      if (qs) refuse("no query on create");
      allowOnlyKeys(body, ["title", "body", "head", "base", "draft", "maintainer_can_modify", "head_repo"], "create pull");
      const rawHead = String(body.head || "");
      const hm = /^([A-Za-z0-9-]+):(.+)$/.exec(rawHead);
      let branch = "";
      if (hm) {
        const forkMatch = target.fork && hm[1].toLowerCase() === ownerOf(target.fork).toLowerCase();
        const sameRepoMatch = prAssist && hm[1].toLowerCase() === ownerOf(target.upstream).toLowerCase();
        if (!forkMatch && !sameRepoMatch) {
          refuse("head must be <fork owner>:<fix/*|ops/*|autofix/*> of the configured fork");
        }
        if (!validBranch(hm[2])) refuse("head must be <fork owner>:<fix/*|ops/*|autofix/*>");
        branch = hm[2];
        if (forkMatch) {
          if (body.head_repo != null && body.head_repo !== target.fork && body.head_repo !== target.fork.split("/")[1]) refuse("head_repo must be the configured fork");
          if (target.fork.split("/")[1] !== target.upstream.split("/")[1] && body.head_repo == null) refuse("head_repo required: the fork name differs from the upstream");
        }
      } else if (prAssist && validBranch(rawHead) && !target.fork) {
        branch = rawHead;
      } else {
        refuse("head must be <fork owner>:<fix/*|ops/*|autofix/*> of the configured fork");
      }
      const allowedBase = target.baseRef || (prAssist && validRef(String(body.base || "")) ? String(body.base) : null);
      if (!allowedBase) refuse("base ref of the target is not resolved yet");
      if (target.baseRef && body.base !== target.baseRef) refuse(`base must be ${target.baseRef}`);
      if (body.draft != null && typeof body.draft !== "boolean") refuse("draft must be a boolean");
      if (body.maintainer_can_modify != null && body.maintainer_can_modify !== false) refuse("maintainer_can_modify must be false");
      checkText(body.title, "title", 256);
      checkText(body.body ?? "", "body");
      return { kind: "create_pull", target, branch };
    }
    refuse(`${method} /pulls is not allowed`);
  }
  if ((r = /^\/pulls\/([1-9]\d{0,8})$/.exec(rest))) {
    const number = Number(r[1]);
    if (method === "GET") {
      if (qs) refuse("no query");
      return { kind: "get_pull", target, number };
    }
    if (method === "PATCH") {
      if (qs) refuse("no query");
      allowOnlyKeys(body, ["title", "body"], "update pull");
      if (!Object.keys(body).length) refuse("update pull: nothing to change");
      if (body.title != null) checkText(body.title, "title", 256);
      if (body.body != null) checkText(body.body, "body");
      return { kind: "update_pull", target, number, needsOwnership: "bot" };
    }
    refuse(`${method} /pulls/N is not allowed`);
  }
  if ((r = /^\/issues$/.exec(rest))) {
    if (method === "GET") {
      const q = parseQuery(qs, ["state", "labels", ...PAGING]);
      checkPaging(q);
      if (q.state != null && !["open", "closed", "all"].includes(q.state)) refuse("bad state");
      return { kind: "list_issues", target, query: q };
    }
    if (method === "POST") {
      if (qs) refuse("no query on create issue");
      allowOnlyKeys(body, ["title", "body", "labels"], "create issue");
      checkText(body.title, "title", 256);
      checkText(body.body ?? "", "body");
      if (body.labels != null && (!Array.isArray(body.labels) || body.labels.length > 10)) refuse("bad labels");
      return { kind: "create_issue", target, needsAssist: true };
    }
    refuse(`${method} /issues is not allowed`);
  }
  if ((r = /^\/issues\/([1-9]\d{0,8})$/.exec(rest))) {
    const number = Number(r[1]);
    if (method === "GET") {
      if (qs) refuse("no query");
      return { kind: "get_issue", target, number };
    }
    if (method === "PATCH") {
      if (!prAssist) refuse("closing issues is not allowed");
      if (qs) refuse("no query on close issue");
      allowOnlyKeys(body, ["state", "state_reason"], "close issue");
      if (body.state !== "closed") refuse("PATCH /issues/N only allows state='closed'");
      if (body.state_reason != null && !["completed", "not_planned"].includes(body.state_reason)) refuse("bad state_reason");
      return { kind: "close_issue", target, number, needsAssist: true };
    }
    refuse(`${method} /issues/N is not allowed`);
  }
  if ((r = /^\/pulls\/([1-9]\d{0,8})\/merge$/.exec(rest))) {
    if (!prAssist) refuse("merge is not allowed");
    if (method !== "PUT") refuse(`${method} /pulls/N/merge is not allowed`);
    if (qs) refuse("no query on merge");
    allowOnlyKeys(body, ["sha", "merge_method", "commit_title", "commit_message"], "merge pull");
    if (!/^[0-9a-f]{40}$/.test(String(body.sha || ""))) refuse("merge requires exact 40-hex sha");
    if (body.merge_method != null && !["rebase", "squash", "merge"].includes(body.merge_method)) refuse("bad merge_method");
    if (body.commit_title != null) checkText(body.commit_title, "commit_title", 256);
    if (body.commit_message != null) checkText(body.commit_message, "commit_message", 5000);
    return { kind: "merge_pull", target, number: Number(r[1]), needsAssist: true };
  }
  if ((r = /^\/issues\/([1-9]\d{0,8})\/comments$/.exec(rest))) {
    const number = Number(r[1]);
    if (method === "GET") {
      const q = parseQuery(qs, PAGING);
      checkPaging(q);
      return { kind: "list_issue_comments", target, number };
    }
    if (method === "POST") {
      if (qs) refuse("no query");
      allowOnlyKeys(body, ["body"], "comment");
      checkText(body.body, "comment", 20000);
      if (!body.body.trim()) refuse("empty comment");
      return { kind: "create_comment", target, number, needsOwnership: hasAssistMarker(body.body) ? "fork_or_assist" : "fork" };
    }
    refuse(`${method} /issues/N/comments is not allowed`);
  }
  if ((r = /^\/issues\/comments\/([1-9]\d{0,11})$/.exec(rest))) {
    const commentId = Number(r[1]);
    if (method === "PATCH") {
      if (qs) refuse("no query");
      allowOnlyKeys(body, ["body"], "update comment");
      checkText(body.body, "comment", 20000);
      if (!hasAssistMarker(body.body)) refuse("PATCH comment must carry a neo-ai-review or neo-pr-autofix marker");
      return { kind: "update_comment", target, commentId, needsOwnership: "bot_comment" };
    }
    refuse(`${method} /issues/comments/ID is not allowed`);
  }
  if ((r = /^\/commits\/([0-9a-f]{40})\/check-runs$/.exec(rest))) {
    if (method !== "GET") refuse(`${method} check-runs is not allowed`);
    const q = parseQuery(qs, PAGING);
    checkPaging(q);
    return { kind: "list_check_runs", target, sha: r[1] };
  }
  if ((r = /^\/pulls\/([1-9]\d{0,8})\/(comments|reviews|commits|files)$/.exec(rest))) {
    if (method !== "GET") refuse(`${method} /pulls/N/${r[2]} is not allowed`);
    const q = parseQuery(qs, PAGING);
    checkPaging(q);
    const kindMap = {
      reviews: "list_reviews",
      comments: "list_review_comments",
      commits: "list_pull_commits",
      files: "list_pull_files",
    };
    return { kind: kindMap[r[2]], target, number: Number(r[1]) };
  }
  refuse("path not allowed");
}

/** PR from the configured fork on a fix/* | ops/* branch into the upstream (any author). */
export function isForkPull(pr, target) {
  return Boolean(
    pr &&
      target?.fork &&
      pr.head &&
      pr.head.repo &&
      String(pr.head.repo.full_name || "").toLowerCase() === String(target.fork).toLowerCase() &&
      validBranch(pr.head.ref) &&
      pr.base &&
      pr.base.repo &&
      String(pr.base.repo.full_name || "").toLowerCase() === target.upstream.toLowerCase(),
  );
}

/** "Our PR": a fork PR the bot opened itself. */
export function isOwnPull(pr, target, botLogin) {
  return isForkPull(pr, target) && Boolean(pr.user) && String(pr.user.login || "").toLowerCase() === String(botLogin).toLowerCase();
}

export function apiBase(env = process.env) {
  const v = String(env.OPS_PR_API_BASE || "").replace(/\/+$/, "");
  if (!v) return "https://api.github.com";
  if (/^http:\/\/(127\.0\.0\.1|localhost)(:\d{1,5})?$/.test(v)) return v;
  refuse("OPS_PR_API_BASE may only point to http://127.0.0.1 or localhost");
}

/** Why there is no token: not readable by this user (→ sudo neo-autofix-check) or really missing. */
export function noTokenMessage(file, uid = process.getuid?.()) {
  const hint = "run `sudo neo-autofix-check` (runs the check as hermes with the worker environment)";
  let exists = false;
  try {
    fs.statSync(file);
    exists = true;
  } catch (e) {
    if (e?.code === "EACCES") exists = true;
  }
  if (exists) return `token file not readable by this user; ${hint}`;
  if (uid !== 0 && !fs.existsSync(path.dirname(file))) return `token file not visible to this user (or not materialized); ${hint}`;
  return `token file missing (github.token / github.tokenFile not set or neo-autofix-token not run); ${hint}`;
}

export function readToken(file) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > 4096) return null;
    const t = fs.readFileSync(fd, "utf8").trim();
    return /^[A-Za-z0-9_]{20,255}$/.test(t) ? t : null;
  } catch {
    return null;
  } finally {
    if (fd != null) fs.closeSync(fd);
  }
}

async function call(base, token, method, apiPath, body) {
  const headers = {
    accept: "application/vnd.github+json",
    "x-github-api-version": "2022-11-28",
    "user-agent": "neo-autofix",
    ...(body !== undefined ? { "content-type": "application/json" } : {}),
  };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(base + apiPath, {
    method,
    redirect: "error",
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30000),
  });
  const scopes = res.headers.get("x-oauth-scopes");
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { message: text.slice(0, 500) };
  }
  return { status: res.status, data, scopes };
}

/** Token kind from its prefix + the scopes header (never prints the token). */
export function tokenKind(token, scopesHeader) {
  if (/^github_pat_/.test(token)) return "fine-grained";
  if (/^ghp_/.test(token)) return "classic";
  if (/^gh[ousr]_/.test(token)) return "other";
  // Unprefixed (legacy 40-hex classic) tokens: classic only when GitHub names
  // OAuth scopes; no / an empty X-OAuth-Scopes header = no classic scopes.
  return String(scopesHeader ?? "").trim() ? "classic" : "fine-grained";
}

/**
 * `--check`: what the token can do, per capability (no single ambiguous ok):
 *   api_ok   GET /user answers 200 (token valid, GitHub reachable)
 *   push_ok  login = bot login and permissions.push on every configured fork
 *   pr_ok    classic PAT with public_repo / repo: can open upstream PRs and
 *            comment. A fine-grained token cannot open PRs on repos outside
 *            its owner (the upstream owners) → pr_ok false: PR loop disabled.
 * Prints booleans / logins / scope names / messages, never the token.
 * Exit 0 all ok, 2 push ok but no PR capability, 1 otherwise, 4 no token.
 */
export async function checkMode(env = process.env) {
  const targets = loadDynamicRepos(env);
  const botLogin = env.OPS_PR_BOT_LOGIN || forkOwner(targets);
  const base = apiBase(env);
  const tokenFile = env.OPS_PR_TOKEN_FILE || "/run/neo-autofix/github-token";
  const token = readToken(tokenFile);
  if (!token) return { code: 4, out: { api_ok: false, push_ok: false, pr_ok: false, no_token: true, messages: [noTokenMessage(tokenFile)] } };
  const u = await call(base, token, "GET", "/user");
  const scopes = u.scopes == null ? [] : String(u.scopes).split(",").map((x) => x.trim()).filter(Boolean);
  const kind = tokenKind(token, u.scopes);
  const out = {
    api_ok: u.status === 200,
    push_ok: false,
    pr_ok: false,
    token_kind: kind,
    login: u.status === 200 ? String(u.data?.login || "") : null,
    login_ok: u.status === 200 && (!botLogin || String(u.data?.login || "").toLowerCase() === botLogin.toLowerCase()),
    scopes,
    forks: {},
    messages: [],
  };
  if (!out.api_ok) out.messages.push(`GET /user: HTTP ${u.status}`);
  else if (!out.login_ok) out.messages.push(`token belongs to ${out.login || "?"}, expected ${botLogin}`);
  for (const t of targets) {
    const pushRepo = t.fork || t.upstream;
    const r = out.api_ok ? await call(base, token, "GET", `/repos/${pushRepo}`) : { status: 0 };
    out.forks[pushRepo] = r.status === 200 ? { exists: true, push: r.data?.permissions?.push === true } : { exists: false, status: r.status };
  }
  out.push_ok = out.login_ok && Object.values(out.forks).every((f) => f.exists && f.push);
  if (out.api_ok && !out.push_ok) out.messages.push("no push permission on every configured repo/fork");
  if (kind !== "classic") {
    out.messages.push(`${kind} token: upstream PR creation unsupported (the PR loop needs a classic PAT with public_repo); PR loop disabled, compare links only`);
  } else if (!(scopes.includes("public_repo") || scopes.includes("repo"))) {
    out.messages.push(`classic token without public_repo (scopes: ${scopes.join(", ") || "none"}); PR loop disabled`);
  }
  out.pr_ok = out.api_ok && out.login_ok && kind === "classic" && (scopes.includes("public_repo") || scopes.includes("repo"));
  return { code: out.push_ok && out.pr_ok ? 0 : out.push_ok ? 2 : 1, out };
}

export async function handle(req, env = process.env) {
  const prAssistOn = ["1", "true", "yes", "on"].includes(String(env.OPS_PR_ASSIST || "").toLowerCase());
  const targets = prAssistOn ? loadDynamicRepos(env) : loadTargets(env);
  const botLogin = env.OPS_PR_BOT_LOGIN || forkOwner(targets);
  const ck = checkRequest(req, { targets, prAssist: prAssistOn });
  if (ck.needsAssist && !prAssistOn) {
    return { code: 3, out: { ok: false, refused: true, reason: `${ck.kind} requires OPS_PR_ASSIST=1` } };
  }
  const base = apiBase(env);
  const tokenFile = env.OPS_PR_TOKEN_FILE || "/run/neo-autofix/github-token";
  const token = readToken(tokenFile);
  if (!token) return { code: 4, out: { ok: false, no_token: true, reason: "PR token file missing or unreadable" } };
  const method = String(req.method).toUpperCase();
  if (ck.needsOwnership) {
    if (!botLogin && (ck.needsOwnership === "bot" || ck.needsOwnership === "bot_comment")) {
      return { code: 3, out: { ok: false, refused: true, reason: "no bot login (no targets configured)" } };
    }
    const prAssistOn = ["1", "true", "yes", "on"].includes(String(env.OPS_PR_ASSIST || "").toLowerCase());
    if (ck.needsOwnership === "bot_comment") {
      if (!prAssistOn) return { code: 3, out: { ok: false, refused: true, reason: "PR assist is disabled (OPS_PR_ASSIST)" } };
      const existing = await call(base, token, "GET", `/repos/${ck.target.upstream}/issues/comments/${ck.commentId}`);
      if (existing.status !== 200) return { code: 3, out: { ok: false, refused: true, reason: `comment ownership check failed (HTTP ${existing.status})` } };
      const ownerMatch = String(existing.data?.user?.login || "").toLowerCase() === botLogin.toLowerCase();
      if (!ownerMatch || !hasAssistMarker(existing.data?.body)) {
        return { code: 3, out: { ok: false, refused: true, reason: "comment is not an autofix PR assist comment owned by the bot" } };
      }
    } else {
      const pr = await call(base, token, "GET", `/repos/${ck.target.upstream}/pulls/${ck.number}`);
      if (pr.status === 404 && ck.needsOwnership === "fork_or_assist" && prAssistOn) {
        // Assist marker comments may also be posted on plain GitHub issues (e.g. closing note).
        const iss = await call(base, token, "GET", `/repos/${ck.target.upstream}/issues/${ck.number}`);
        if (iss.status !== 200) {
          return { code: 3, out: { ok: false, refused: true, reason: `issue ownership check failed (HTTP ${iss.status})` } };
        }
      } else {
        if (pr.status !== 200) return { code: 3, out: { ok: false, refused: true, reason: `ownership check failed (HTTP ${pr.status})` } };
        const allowAssist = ck.needsOwnership === "fork_or_assist" && prAssistOn && pr.data?.state === "open";
        if (!isForkPull(pr.data, ck.target) && !allowAssist) {
          return { code: 3, out: { ok: false, refused: true, reason: "not a PR from the configured fork (fix/* | ops/* branch)" } };
        }
        if (ck.needsOwnership === "bot" && !isOwnPull(pr.data, ck.target, botLogin)) {
          return { code: 3, out: { ok: false, refused: true, reason: "not a PR opened by the autofix bot from the configured fork" } };
        }
      }
    }
  }
  const r = await call(base, token, method, String(req.path), req.body === undefined || method === "GET" ? undefined : req.body);
  // Read-only PR assist fallback: if the bot PAT expired (HTTP 401), retry public GETs
  // unauthenticated and flag token_error so the dashboard warns the operator while still
  // syncing open PRs and CI check status.
  if (prAssistOn && method === "GET" && !ck.needsOwnership && r.status === 401) {
    const pub = await call(base, null, "GET", String(req.path));
    if (pub.status >= 200 && pub.status < 300) {
      return { code: 0, out: { ok: true, status: pub.status, data: pub.data, token_error: "GitHub token rejected (HTTP 401)" } };
    }
  }
  return { code: 0, out: { ok: true, status: r.status, data: r.data } };
}

async function main() {
  if (process.argv.includes("--check")) {
    let res;
    try {
      res = await checkMode();
    } catch (err) {
      res = { code: 5, out: { api_ok: false, push_ok: false, pr_ok: false, error: String(err && err.message ? err.message : err).slice(0, 300) } };
    }
    process.stdout.write(JSON.stringify(res.out) + "\n");
    process.exitCode = res.code;
    return;
  }
  let raw = "";
  for await (const c of process.stdin) {
    raw += c;
    if (raw.length > 200000) break;
  }
  let out;
  let code = 0;
  try {
    const req = JSON.parse(raw);
    ({ code, out } = await handle(req));
  } catch (err) {
    if (err instanceof Refused) {
      code = 3;
      out = { ok: false, refused: true, reason: err.message };
    } else {
      code = 5;
      out = { ok: false, error: String(err && err.message ? err.message : err).slice(0, 300) };
    }
  }
  process.stdout.write(JSON.stringify(out) + "\n");
  process.exitCode = code;
}

function isMainModule(metaUrl) {
  // Node runs the main module from its realpath (symlinks resolved) while
  // argv[1] keeps the path as typed (/app -> store path in the container).
  try {
    return Boolean(process.argv[1]) && fs.realpathSync(fileURLToPath(metaUrl)) === fs.realpathSync(path.resolve(process.argv[1]));
  } catch {
    return false;
  }
}

if (isMainModule(import.meta.url) || process.argv[1]?.endsWith("neo-autofix-pr")) {
  main();
}
