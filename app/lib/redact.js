/**
 * Redact operator/customer-identifying details and personal data from text
 * destined for GitHub. Public surfaces may only use the incident number +
 * report_hash plus non-identifying technical metadata. Never emit customer
 * slugs, personal names, host names, IPs, emails, phone numbers, home paths,
 * SSH user@host strings, internal board metadata, or plugin URLs that embed
 * a slug.
 *
 * Host-specific terms come from the environment (rendered by the Nix module):
 *  - OPS_REDACT_EXTRA_SLUGS  comma list of terms (rotated slugs, lab host
 *                            names, …), redacted case-insensitively anywhere
 *  - OPS_REDACT_HOSTNAMES    comma list of host names (whole words); the
 *                            module adds the host's own networking.hostName
 *  - OPS_REDACT_NAMES        comma/newline list of personal, customer, or
 *                            company names redacted case-insensitively
 *  - OPS_REDACT_PATTERNS     whitespace-separated whole-token regexes, e.g.
 *                            the shape of customer ids: [A-Z0-9]{10}
 *  - OPS_PUBLIC_OWNERS       comma list of GitHub owners whose owner/repo
 *                            names and github: flake refs are kept (the
 *                            targets' upstream and fork owners)
 */

const DOMAIN_ALLOWLIST = new Set(["github.com", "docker.io"]);

/** github: flake owners that are always fine to mention. */
const BASE_FLAKE_OWNERS = ["NixOS", "nix-community"];

const OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const HOST_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,62})$/;

const IPV4 =
  /\b(?:(?:25[0-5]|2[0-4]\d|[01]?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|[01]?\d?\d)\b/g;

/** IPv6: require '::' or ≥2 colons so digests like sha256:abc are untouched. */
const IPV6 =
  /\b(?:[0-9a-fA-F]{0,4}:){2,7}[0-9a-fA-F]{0,4}\b/g;

const EMAIL = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;

const HOME_PATH = /\/home\/[A-Za-z0-9._-]+/g;
const MAC_HOME_PATH = /\/Users\/[A-Za-z0-9._-]+/g;
const WIN_HOME_PATH = /\b[A-Za-z]:\\Users\\[A-Za-z0-9._-]+/g;

/**
 * SSH / system user@hostname with a bare (single-label) private host.
 * Multi-label FQDNs are already handled by EMAIL/FQDN.
 */
const SSH_USER_HOST =
  /\b(homeserver|admin|root|ubuntu|debian|nixos|deploy)@([A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)\b(?![.A-Za-z0-9_-])/gi;
const SAFE_SSH_HOSTS = new Set(["localhost", "example", "local"]);

/** NixOS generation string carrying a host name: nixos-system-<host>-26.05... */
const NIXOS_SYSTEM_HOST = /\bnixos-system-([A-Za-z0-9][A-Za-z0-9-]{0,62})-(\d{2}\.\d{2}\b)/g;

/**
 * International phone numbers (+CC with 2-5 separated digit groups, 8-15 digits
 * total). Anchored off line-start so unified-diff `+` lines never false-positive.
 */
const PHONE_INTL =
  /(?<!^)(?<![A-Za-z0-9+])\+[1-9]\d{0,2}(?:[\s.-](?:\(\d{1,4}\)|\d{1,4})){2,5}(?![A-Za-z0-9])/gm;

/** Technical/system words never treated as a person name in "Created ... by X". */
const NON_PERSON_ACTORS = new Set([
  "autofix", "github", "hermes", "neo", "nixos", "nix", "docker", "systemd",
  "netbird", "tailscale", "grafana", "prometheus", "loki", "swag", "tinyauth",
  "admin", "operator", "maintainer", "user", "bot", "system", "ci", "actions",
  "nobody", "none", "unknown", "unassigned", "default", "root", "server",
]);

/** Internal Kanban / tracker metadata lines (e.g. copied board cards). */
const BOARD_META_LINE = /^[ \t]*[-*][ \t]*Board:[ \t]*[^\n]+$/gim;
const REDACTED_LINK_LINE = /^[ \t]*[-*][ \t]*Link:[ \t]*\[redacted-url\][ \t]*$/gim;
const PERSON_FIELD_LINE =
  /^([ \t]*[-*][ \t]*(?:Owner|Assignee|Reporter|Author|Customer|Client|Contact|Company|Organization):[ \t]*)(.+)$/gim;
const CREATED_BY_PERSON =
  /\b(Created|Reported|Submitted|Opened|Requested|Assigned)([ \t]*:[ \t]*[^\n]{0,60}?[ \t]+by|[ \t]+by|[ \t]+to)[ \t]+([A-Z][\p{L}'-]{1,30}(?:[ \t]+[A-Z][\p{L}'-]{1,30}){0,2})(?=[ \t.,;!?)\]\r\n]|$)/gu;

const URL_LIKE =
  /\b(?:github:[^\s`'"]+|git\+https:\/\/[^\s`'"]+|git\+ssh:\/\/[^\s`'"]+|https?:\/\/[^\s`'"]+)/gi;

const FQDN =
  /(?<![A-Za-z0-9_-])(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}(?![A-Za-z0-9_-])/gi;

/**
 * Real DNS TLDs (gTLDs, ccTLDs, and private/local suffixes) matched by the
 * bare-FQDN redactor. Matching only actual TLDs avoids corrupting dotted code
 * and Nix attribute paths such as `documentation.doc.enable`, `python3.doc`,
 * `environment.extraOutputsToInstall`, or `services.reporter.endpoint`.
 * Full URLs (`https://...`) are already redacted unconditionally by URL_LIKE.
 */
const REAL_TLDS = new Set([
  // Common gTLDs & infrastructure TLDs
  "com", "net", "org", "edu", "gov", "mil", "int", "info", "biz", "name",
  "pro", "mobi", "jobs", "tel", "aero", "coop", "museum", "travel", "arpa",
  "app", "dev", "io", "ai", "co", "me", "tv", "cc", "sh", "gg", "to", "fm",
  "im", "ly", "so", "vc", "ws", "xyz", "site", "online", "cloud", "tech",
  "space", "host", "server", "digital", "network", "systems", "solutions",
  "services", "software", "tools", "studio", "design", "agency", "works",
  "world", "today", "live", "life", "link", "page", "blog", "wiki", "zone",
  "store", "shop", "club", "team", "group", "community", "social", "chat",
  "email", "mail", "media", "news", "press", "video", "music", "photo",
  "photos", "pics", "art", "fun", "games", "game", "run", "wtf", "lol",
  "one", "top", "vip", "icu", "cyou", "cfd", "sbs", "bond", "buzz", "click",
  "fit", "plus", "guru", "ninja", "rocks", "cool", "codes", "build", "pub",
  "box", "casa", "homes", "house", "family", "swiss", "berlin", "london",
  "nyc", "tokyo", "paris", "amsterdam", "bzh", "cat", "gal", "eus", "scot",
  // Reserved / private / local network suffixes
  "local", "lan", "home", "internal", "localdomain", "corp", "intranet",
  "private", "example", "test", "invalid", "localhost", "onion", "tailscale",
  "mesh", "wg", "vpn", "duckdns", "nip", "sslip", "xip",
  // Country-code TLDs (excluding common source/doc suffixes handled below)
  "ac", "ad", "ae", "af", "ag", "al", "am", "ao", "aq", "ar", "as", "at",
  "au", "aw", "ax", "az", "ba", "bb", "bd", "be", "bf", "bg", "bh", "bi",
  "bj", "bm", "bn", "bo", "br", "bs", "bt", "bw", "by", "bz", "ca", "cd",
  "cf", "cg", "ch", "ci", "ck", "cl", "cm", "cn", "cr", "cu", "cv", "cw",
  "cx", "cy", "cz", "de", "dj", "dk", "dm", "do", "dz", "ec", "ee", "eg",
  "er", "es", "et", "eu", "fi", "fj", "fk", "fo", "fr", "ga", "gd", "ge",
  "gf", "gh", "gi", "gl", "gm", "gn", "gp", "gq", "gr", "gs", "gt", "gu",
  "gw", "gy", "hk", "hm", "hn", "hr", "ht", "hu", "id", "ie", "il", "in",
  "iq", "ir", "is", "it", "je", "jm", "jo", "jp", "ke", "kg", "kh", "ki",
  "km", "kn", "kp", "kr", "kw", "ky", "kz", "la", "lb", "lc", "li", "lk",
  "lr", "ls", "lt", "lu", "lv", "ma", "mc", "md", "mg", "mh", "mk", "ml",
  "mm", "mn", "mo", "mp", "mq", "mr", "ms", "mt", "mu", "mv", "mw", "mx",
  "my", "mz", "na", "nc", "ne", "nf", "ng", "ni", "nl", "no", "np", "nr",
  "nu", "nz", "om", "pa", "pe", "pf", "pg", "ph", "pk", "pl", "pm", "pn",
  "pr", "ps", "pt", "pw", "py", "qa", "re", "ro", "rs", "ru", "rw", "sa",
  "sb", "sc", "sd", "se", "sg", "si", "sk", "sl", "sm", "sn", "sr", "ss",
  "st", "su", "sv", "sx", "sy", "sz", "tc", "td", "tf", "tg", "th", "tj",
  "tk", "tl", "tm", "tn", "tr", "tt", "tw", "tz", "ua", "ug", "uk", "us",
  "uy", "uz", "va", "ve", "vg", "vi", "vn", "vu", "wf", "ye", "yt", "za",
  "zm", "zw",
]);

/** Common source extensions that collide with rare 2-letter ccTLDs. */
const AMBIGUOUS_CODE_EXTS = new Set(["md", "sh", "rs", "py", "pl", "cc"]);

/** Leading labels of Nix / systemd / code dotted attribute paths (never hostnames). */
const CODE_ATTR_PREFIXES = new Set([
  "config", "pkgs", "prev", "final", "lib", "inputs", "self", "flake", "outputs",
  "services", "systemd", "networking", "environment", "documentation", "boot",
  "security", "virtualisation", "users", "programs", "hardware", "nix", "nixpkgs",
  "neo", "options", "checks", "packages", "modules", "python3", "python314",
  "process", "fs", "path", "os", "http", "https", "console", "window", "document",
]);

const splitList = (v, re) =>
  [...new Set(String(v || "").split(",").map((x) => x.trim()).filter((x) => x && re.test(x)))];

const splitNames = (v) =>
  [
    ...new Set(
      String(v || "")
        .split(/[,\n]/)
        .map((x) => x.trim())
        .filter((x) => x.length >= 2 && x.length <= 120),
    ),
  ].sort((a, b) => b.length - a.length);

function nameBoundaryRe(name) {
  return new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(name)}(?![A-Za-z0-9_])`, "gi");
}

function isPhoneMatch(match) {
  const digits = match.replace(/\D/g, "");
  return digits.length >= 8 && digits.length <= 15;
}

/**
 * Strip structured internal board/tracker metadata and "Created ... by <Name>"
 * personal attributions while keeping technical content intact.
 */
export function stripPersonalMetadata(text) {
  let out = text == null ? "" : String(text);
  out = out.replace(BOARD_META_LINE, "");
  out = out.replace(REDACTED_LINK_LINE, "");
  out = out.replace(PERSON_FIELD_LINE, (full, prefix, rawVal) => {
    const val = String(rawVal || "").trim();
    if (!val || /^\[redacted-[a-z-]+\]$/i.test(val)) return full;
    if (/^(?:nobody|none|unassigned|n\/a|-)$/i.test(val)) return "";
    return `${prefix}[redacted-name]`;
  });
  out = out.replace(CREATED_BY_PERSON, (full, verb, mid, name) => {
    const words = String(name).trim().split(/\s+/);
    if (words.every((w) => NON_PERSON_ACTORS.has(w.toLowerCase()))) return full;
    return `${verb}${mid} [redacted-name]`;
  });
  out = out.replace(/\n{3,}/g, "\n\n");
  return out;
}

/**
 * Compile OPS_REDACT_PATTERNS: whole-token, case-sensitive. Patterns that do
 * not compile or match the empty string are ignored (logged once).
 */
export function compilePatterns(raw) {
  const out = [];
  for (const p of String(raw || "").split(/\s+/).filter(Boolean)) {
    if (p.length > 200) continue;
    try {
      const re = new RegExp(`\\b(?:${p})\\b`, "g");
      if (new RegExp(`^(?:${p})$`).test("")) throw new Error("matches empty");
      out.push(re);
    } catch (err) {
      if (!warnedPatterns.has(p)) {
        warnedPatterns.add(p);
        console.error(`redact: ignoring OPS_REDACT_PATTERNS entry (${err.message})`);
      }
    }
  }
  return out;
}
const warnedPatterns = new Set();

let cached = { key: null, cfg: null };

/** Host-specific redaction settings from the environment (cached per value). */
export function redactConfig(env = process.env) {
  const key = [
    env.OPS_REDACT_HOSTNAMES,
    env.OPS_REDACT_NAMES,
    env.OPS_REDACT_PATTERNS,
    env.OPS_PUBLIC_OWNERS,
  ]
    .map((v) => v || "")
    .join("\u0000");
  if (cached.key === key) return cached.cfg;
  const owners = splitList(env.OPS_PUBLIC_OWNERS, OWNER_RE);
  const ownersAlt = owners.map(escapeRegExp).join("|");
  const flakeAlt = [...BASE_FLAKE_OWNERS, ...owners].map(escapeRegExp).join("|");
  const cfg = {
    hostnames: splitList(env.OPS_REDACT_HOSTNAMES, HOST_RE),
    names: splitNames(env.OPS_REDACT_NAMES),
    patterns: compilePatterns(env.OPS_REDACT_PATTERNS),
    publicOwners: owners,
    /** owner/repo of the public GitHub accounts the autofix loop works with. */
    publicRepo: owners.length ? new RegExp(`(?<![A-Za-z0-9_.-])(?:${ownersAlt})\\/[A-Za-z0-9_-][A-Za-z0-9_.-]*(?<![.])`, "g") : null,
    /** github:owner/repo flake refs we keep; everything else goes. */
    flakeAllow: new RegExp(`^github:(?:${flakeAlt})\\/[A-Za-z0-9_.-]+(?:\\/[A-Za-z0-9_.-]+)?$`),
  };
  cached = { key, cfg };
  return cfg;
}

function matchesPattern(cfg, s) {
  return cfg.patterns.some((re) => {
    re.lastIndex = 0;
    return re.test(s);
  });
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * @param {string} text
 * @param {{ knownSlugs?: string[] }} [opts]
 * @returns {string}
 */
export function redactIdentifyingDetails(text, opts = {}) {
  let out = text == null ? "" : String(text);
  const known = Array.isArray(opts.knownSlugs) ? opts.knownSlugs : [];
  const cfg = redactConfig();

  for (const slug of known) {
    const s = String(slug || "").trim();
    if (!s) continue;
    out = out.replace(new RegExp(escapeRegExp(s), "gi"), "[redacted-slug]");
  }

  // Patterns are case-sensitive (e.g. lowercase hex SHAs vs. [A-Z0-9]{10}).
  for (const re of cfg.patterns) {
    re.lastIndex = 0;
    out = out.replace(re, "[redacted-slug]");
  }

  out = out.replace(EMAIL, "[redacted-email]");
  out = out.replace(IPV4, "[redacted-ip]");
  out = out.replace(IPV6, "[redacted-ip]");
  out = out.replace(HOME_PATH, "/home/[redacted-user]");
  out = out.replace(MAC_HOME_PATH, "/Users/[redacted-user]");
  out = out.replace(WIN_HOME_PATH, (m) => `${m.slice(0, 2)}\\Users\\[redacted-user]`);
  out = out.replace(PHONE_INTL, (m) => (isPhoneMatch(m) ? "[redacted-phone]" : m));
  out = out.replace(SSH_USER_HOST, (m, user, host) =>
    SAFE_SSH_HOSTS.has(host.toLowerCase()) ? m : `${user}@[redacted-host]`,
  );
  out = out.replace(NIXOS_SYSTEM_HOST, "nixos-system-[redacted-host]-$2");

  for (const host of cfg.hostnames) {
    out = out.replace(
      new RegExp(`\\b${escapeRegExp(host)}\\b`, "gi"),
      "[redacted-host]",
    );
  }

  for (const name of cfg.names) {
    out = out.replace(nameBoundaryRe(name), "[redacted-name]");
  }

  out = out.replace(URL_LIKE, (match) => {
    if (match.startsWith("github:")) {
      // Drop query/trailing punctuation sometimes attached
      const trimmed = match.replace(/[),.;]+$/, "");
      if (cfg.flakeAllow.test(trimmed) && !matchesPattern(cfg, trimmed)) {
        return match;
      }
      return "[redacted-url]";
    }
    try {
      const raw = match.replace(/^git\+/, "");
      const u = new URL(raw);
      const host = u.hostname.toLowerCase();
      if (!DOMAIN_ALLOWLIST.has(host)) return "[redacted-url]";
      if (
        matchesPattern(cfg, u.pathname) ||
        known.some((s) => s && u.href.toLowerCase().includes(String(s).toLowerCase()))
      ) {
        return "[redacted-url]";
      }
      return match;
    } catch {
      return "[redacted-url]";
    }
  });

  // Repo names of the public upstreams / forks (example-upstream/plugin.neo)
  // are not host names: keep "<owner>/<repo>" intact through the FQDN rule.
  const keptRepos = [];
  if (cfg.publicRepo) {
    out = out.replace(cfg.publicRepo, (m) => {
      keptRepos.push(m);
      return `\uE002${keptRepos.length - 1}\uE002`;
    });
  }
  out = out.replace(FQDN, (match, offset, fullStr) => {
    const lower = match.toLowerCase();
    if (DOMAIN_ALLOWLIST.has(lower)) return match;
    const labels = lower.split(".");
    const ext = labels[labels.length - 1];
    // Not a known DNS TLD -> code/Nix dotted attribute path (e.g. documentation.doc.enable).
    if (!REAL_TLDS.has(ext)) return match;
    const prevChar = offset > 0 ? fullStr[offset - 1] : "";
    // Code attribute paths starting with Nix/JS/systemd roots (e.g. config.services.x.id)
    // when not a 3-label real domain ending in an unambiguous TLD.
    if (CODE_ATTR_PREFIXES.has(labels[0]) && ext.length === 2 && !["ch", "de", "uk", "eu", "fr", "nl", "at", "us", "ca", "au"].includes(ext)) {
      return match;
    }
    if (AMBIGUOUS_CODE_EXTS.has(ext) && (prevChar === "/" || labels.length === 2)) {
      return match;
    }
    if (labels.length >= 2) {
      const root = labels.slice(-2).join(".");
      if (DOMAIN_ALLOWLIST.has(root)) return match;
    }
    return "[redacted-host]";
  });
  out = out.replace(/\uE002(\d+)\uE002/g, (_, i) => keptRepos[Number(i)] ?? "");
  out = stripPersonalMetadata(out);

  return out;
}

/**
 * @param {string[]} fromDb
 * @param {...(string|null|undefined)} extras
 */
export function mergeKnownSlugs(fromDb = [], ...extras) {
  const set = new Set();
  for (const s of [...fromDb, ...extras]) {
    const v = s != null ? String(s).trim() : "";
    if (v) set.add(v);
  }
  return [...set];
}

/**
 * Extra burned / rotated slugs that must stay redacted even if DB rows change.
 * Comma-separated via OPS_REDACT_EXTRA_SLUGS.
 * @returns {string[]}
 */
export function getExtraRedactSlugs() {
  const raw = process.env.OPS_REDACT_EXTRA_SLUGS || "";
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

// ------------------------------------------------------------ IPv4 gate
// Push / PR gate on IPv4 literals. Fail closed on every private, CGNAT,
// link-local and public address. Narrow allowlist (never identifying):
//   0.0.0.0 (unspecified, also 0.0.0.0/0), 127.0.0.0/8 (loopback),
//   192.0.2.0/24, 198.51.100.0/24, 203.0.113.0/24 (RFC 5737 documentation).
// Not an address at all (never a hit): an octet > 255, or a dotted run of
// more than four numbers (e.g. 1.2.3.4.5). Word boundaries as before (v2.57.46.71
// is not matched, as with the old \b…\b pattern).
const IPV4_CANDIDATE = /(?<![\w.])(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?!\w|\.\d)/g;

/** Pattern class of an IPv4 address (octet array): allowed classes are "loopback" | "unspecified" | "documentation". */
export function ipv4Class(o) {
  const [a, b, c] = o;
  if (o.every((x) => x === 0)) return "unspecified";
  if (a === 127) return "loopback";
  if ((a === 192 && b === 0 && c === 2) || (a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113)) return "documentation";
  if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) return "private";
  if (a === 100 && b >= 64 && b <= 127) return "cgnat";
  if (a === 169 && b === 254) return "link_local";
  if (a === 0 || a >= 224) return "reserved";
  return "public";
}
export const IPV4_ALLOWED_CLASSES = new Set(["loopback", "unspecified", "documentation"]);

/** Masked form for display: keeps only what the class already says (10.x.x.x, 192.x.x.x, x.x.x.x). */
export function maskIpv4(o, cls = ipv4Class(o)) {
  if (cls === "private") return o[0] === 10 ? "10.x.x.x" : o[0] === 172 ? "172.x.x.x" : "192.x.x.x";
  if (cls === "cgnat") return "100.x.x.x";
  if (cls === "link_local") return "169.254.x.x";
  return "x.x.x.x";
}

/** IPv4 literals the gate blocks: [{ index, cls, masked }] (never the raw value). */
export function ipv4GateMatches(text) {
  const raw = text == null ? "" : String(text);
  const out = [];
  IPV4_CANDIDATE.lastIndex = 0;
  for (const m of raw.matchAll(IPV4_CANDIDATE)) {
    const o = m.slice(1, 5).map(Number);
    if (o.some((x) => x > 255)) continue;
    const cls = ipv4Class(o);
    if (IPV4_ALLOWED_CLASSES.has(cls)) continue;
    out.push({ index: m.index, cls, masked: maskIpv4(o, cls) });
  }
  return out;
}

/**
 * Return list of hit descriptions if text still contains identifiers after redaction
 * would leave them (or raw known slugs / slug-shape tokens).
 * Used for fail-closed push gates.
 * @param {string} text
 * @param {{ knownSlugs?: string[] }} [opts]
 * @returns {string[]}
 */
export function findIdentifierHits(text, opts = {}) {
  const raw = text == null ? "" : String(text);
  const hits = [];
  const known = Array.isArray(opts.knownSlugs) ? opts.knownSlugs : [];
  for (const slug of known) {
    const s = String(slug || "").trim();
    // Case-insensitive: a lower-cased slug in a path/branch must still fail closed.
    if (s && raw.toLowerCase().includes(s.toLowerCase())) {
      hits.push(`known_slug:${s.slice(0, 2)}…`);
    }
  }
  const cfg = redactConfig();
  // Configured id shapes still present (fail closed on any).
  for (const re of cfg.patterns) {
    re.lastIndex = 0;
    for (const m of raw.match(re) || []) hits.push(`slug_shape:${m.slice(0, 2)}…`);
  }
  if (ipv4GateMatches(raw).length) hits.push("ipv4");
  if (/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.test(raw)) hits.push("email");
  if (/\/(?:home|Users)\/[A-Za-z0-9._-]+|\b[A-Za-z]:\\Users\\[A-Za-z0-9._-]+/.test(raw)) hits.push("home_path");
  PHONE_INTL.lastIndex = 0;
  for (const m of raw.matchAll(PHONE_INTL)) {
    if (isPhoneMatch(m[0])) {
      hits.push("phone");
      break;
    }
  }
  SSH_USER_HOST.lastIndex = 0;
  for (const m of raw.matchAll(SSH_USER_HOST)) {
    if (!SAFE_SSH_HOSTS.has(m[2].toLowerCase())) {
      hits.push(`ssh_host:${m[2].slice(0, 2)}…`);
    }
  }
  for (const host of cfg.hostnames) {
    if (new RegExp(`\\b${escapeRegExp(host)}\\b`, "i").test(raw)) hits.push(`lab_host:${host.slice(0, 2)}…`);
  }
  for (const name of cfg.names) {
    if (nameBoundaryRe(name).test(raw)) hits.push(`personal_name:${name.slice(0, 2)}…`);
  }
  return hits;
}

/**
 * @param {string} text
 * @param {{ knownSlugs?: string[] }} [opts]
 */
export function assertNoIdentifyingDetails(text, opts = {}) {
  const hits = findIdentifierHits(text, opts);
  if (hits.length) {
    const err = new Error(`redaction_fail_closed:${hits.join(",")}`);
    err.hits = hits;
    err.status = 422;
    throw err;
  }
  return true;
}
