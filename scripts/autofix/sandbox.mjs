/**
 * Sandboxed Hermes execution for PR review and PR autofix.
 *
 * Security model:
 *  - Builds an ephemeral HERMES_HOME inside the per-run scratch directory.
 *    Copies ONLY auth.json, a sanitized config.yaml (MCP servers, gateways,
 *    and chat integrations stripped; terminal pinned to repoDir), and a
 *    sanitized .env (LLM provider keys only; NO GitHub/Telegram/Neo tokens).
 *  - Runs Hermes inside bubblewrap (`bwrap`) with PID namespace isolation:
 *      * /nix/store, /etc, /run/current-system mounted read-only
 *      * /var, /home, /root, /run, /tmp, /etc/neo, /etc/neo-autofix replaced
 *        with empty tmpfs (hiding /var/neo, /run/neo-autofix/github-token,
 *        host config, and real $HOME)
 *      * /nix/var/nix/daemon-socket bound so `nix eval` / `nix flake check`
 *        work inside the sandbox
 *      * repoDir, ephemeralHermesHome, scratch work dir, and optional
 *        CARGO_TARGET_DIR bound read-write
 *      * --clearenv + explicit safe env vars only
 *  - Fail-closed: when sandbox is true (default), missing `bwrap` refuses to
 *    run rather than silently falling back to unsandboxed execution.
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

const ALLOWED_ENV_KEY_RE =
  /^(OPENAI_API_KEY|ANTHROPIC_API_KEY|OPENROUTER_API_KEY|GEMINI_API_KEY|GOOGLE_API_KEY|XAI_API_KEY|GLM_API_KEY|ZHIPU_API_KEY|MINIMAX_API_KEY|DEEPSEEK_API_KEY|MISTRAL_API_KEY|GROQ_API_KEY|COHERE_API_KEY|TOGETHER_API_KEY|FIREWORKS_API_KEY|PERPLEXITY_API_KEY|LLM_[A-Z0-9_]+|HERMES_MODEL|HERMES_PROVIDER|NOUS_[A-Z0-9_]+|VERTEX_[A-Z0-9_]+|GOOGLE_CLOUD_[A-Z0-9_]+|HTTP_PROXY|HTTPS_PROXY|NO_PROXY|http_proxy|https_proxy|no_proxy)$/;

const STRIP_YAML_SECTIONS = new Set([
  "mcp_servers",
  "telegram",
  "discord",
  "slack",
  "whatsapp",
  "signal",
  "gateway",
  "web",
  "matrix",
  "webhook",
  "webhooks",
  "cron",
]);

/** Strip sensitive / network-integration top-level YAML sections and pin terminal. */
export function sanitizeHermesConfigYaml(raw, { repoDir } = {}) {
  const lines = String(raw || "").split(/\r?\n/);
  const out = [];
  let skipping = false;
  for (const line of lines) {
    const topMatch = /^([A-Za-z0-9_-]+)\s*:/.exec(line);
    if (topMatch) {
      const key = topMatch[1];
      if (STRIP_YAML_SECTIONS.has(key) || key === "terminal") {
        skipping = true;
        continue;
      }
      skipping = false;
      out.push(line);
      continue;
    }
    if (skipping) {
      // Top-level comment or blank line does not end an indented block; only next top-level key does.
      continue;
    }
    out.push(line);
  }
  if (repoDir) {
    out.push("terminal:");
    out.push("  backend: local");
    out.push(`  cwd: ${JSON.stringify(repoDir)}`);
  }
  out.push("mcp_servers: {}");
  return out.join("\n").trim() + "\n";
}

/** Keep only safe LLM / proxy variables from a .env file; drop all host/GitHub/Neo secrets. */
export function sanitizeHermesDotEnv(raw) {
  const out = [];
  for (const line of String(raw || "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).replace(/^export\s+/, "").trim();
    if (ALLOWED_ENV_KEY_RE.test(key)) {
      out.push(trimmed);
    }
  }
  return out.join("\n") + (out.length ? "\n" : "");
}

/**
 * Create an isolated ephemeral HERMES_HOME inside scratchDir containing only
 * LLM credentials, sanitized config.yaml, and the requested PR skills.
 */
export function prepareEphemeralHermesHome({
  sourceHermesHome,
  scratchDir,
  repoDir,
  skillNames = ["autofix-pr-review", "autofix-pr-fix"],
}) {
  const hermesHome = path.join(scratchDir, "hermes-home");
  const skillsDest = path.join(hermesHome, "skills");
  for (const sub of ["skills", "cron", "sessions", "logs", "memories", "plugins"]) {
    fs.mkdirSync(path.join(hermesHome, sub), { recursive: true, mode: 0o700 });
  }

  if (sourceHermesHome && fs.existsSync(sourceHermesHome)) {
    // 1. Copy auth.json (OAuth tokens for the LLM provider only)
    const authSrc = path.join(sourceHermesHome, "auth.json");
    if (fs.existsSync(authSrc)) {
      fs.copyFileSync(authSrc, path.join(hermesHome, "auth.json"));
      fs.chmodSync(path.join(hermesHome, "auth.json"), 0o600);
    }

    // 2. Sanitized config.yaml
    const cfgSrc = path.join(sourceHermesHome, "config.yaml");
    const rawCfg = fs.existsSync(cfgSrc) ? fs.readFileSync(cfgSrc, "utf8") : "";
    fs.writeFileSync(path.join(hermesHome, "config.yaml"), sanitizeHermesConfigYaml(rawCfg, { repoDir }), { mode: 0o600 });

    // 3. Sanitized .env
    const envSrc = path.join(sourceHermesHome, ".env");
    if (fs.existsSync(envSrc)) {
      const rawEnv = fs.readFileSync(envSrc, "utf8");
      fs.writeFileSync(path.join(hermesHome, ".env"), sanitizeHermesDotEnv(rawEnv), { mode: 0o600 });
    }

    // 4. Copy or symlink requested skills
    const srcSkills = path.join(sourceHermesHome, "skills");
    for (const name of skillNames) {
      const src = path.join(srcSkills, name);
      if (fs.existsSync(src)) {
        const target = fs.realpathSync(src);
        fs.symlinkSync(target, path.join(skillsDest, name));
      }
    }
  } else {
    fs.writeFileSync(path.join(hermesHome, "config.yaml"), sanitizeHermesConfigYaml("", { repoDir }), { mode: 0o600 });
  }

  return hermesHome;
}

/** Build the safe environment map exposed inside the sandbox (never carries secrets). */
export function buildSandboxEnv({
  workHome,
  hermesHome,
  cargoTargetDir = "",
  gitAuthorName = "autofix-bot",
  gitAuthorEmail = "autofix-bot@users.noreply.github.com",
  baseEnv = process.env,
}) {
  const env = {
    PATH: baseEnv.PATH || "/run/current-system/sw/bin:/usr/bin:/bin",
    HOME: workHome,
    HERMES_HOME: hermesHome,
    TMPDIR: "/tmp",
    LANG: baseEnv.LANG || "C.UTF-8",
    LC_ALL: baseEnv.LC_ALL || "C.UTF-8",
    GIT_AUTHOR_NAME: gitAuthorName,
    GIT_AUTHOR_EMAIL: gitAuthorEmail,
    GIT_COMMITTER_NAME: gitAuthorName,
    GIT_COMMITTER_EMAIL: gitAuthorEmail,
    GIT_TERMINAL_PROMPT: "0",
    // Allow git to operate on the bound PR checkout safely.
    GIT_CONFIG_NOSYSTEM: "1",
  };
  for (const k of [
    "PKG_CONFIG_PATH",
    "OPENSSL_LIB_DIR",
    "OPENSSL_INCLUDE_DIR",
    "SSL_CERT_FILE",
    "NIX_SSL_CERT_FILE",
    "NIX_PATH",
    "NIX_REMOTE",
    "RUST_BACKTRACE",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "NO_PROXY",
  ]) {
    if (baseEnv[k]) env[k] = baseEnv[k];
  }
  if (cargoTargetDir) env.CARGO_TARGET_DIR = cargoTargetDir;
  return env;
}

/**
 * Construct bubblewrap CLI arguments for an isolated PR dev sandbox.
 * Pure function so tests can assert exact mount/env isolation without requiring bwrap.
 */
export function buildBwrapArgs({
  repoDir,
  workHome,
  hermesHome,
  cargoTargetDir = "",
  env = {},
  cmd,
  args = [],
}) {
  const b = [
    "--die-with-parent",
    "--unshare-pid",
    "--new-session",
    "--dev",
    "/dev",
    "--proc",
    "/proc",
    "--ro-bind",
    "/nix/store",
    "/nix/store",
    "--ro-bind-try",
    "/etc",
    "/etc",
    "--tmpfs",
    "/etc/neo",
    "--tmpfs",
    "/etc/neo-autofix",
    "--tmpfs",
    "/var",
    "--tmpfs",
    "/home",
    "--tmpfs",
    "/root",
    "--tmpfs",
    "/tmp",
    "--tmpfs",
    "/run",
    "--ro-bind-try",
    "/run/current-system",
    "/run/current-system",
    "--ro-bind-try",
    "/run/systemd/resolve",
    "/run/systemd/resolve",
    "--ro-bind-try",
    "/run/nscd",
    "/run/nscd",
    "--ro-bind-try",
    "/etc/profiles",
    "/etc/profiles",
    "--bind-try",
    "/nix/var/nix/daemon-socket",
    "/nix/var/nix/daemon-socket",
    "--bind-try",
    "/nix/var/nix/profiles",
    "/nix/var/nix/profiles",
    "--bind",
    repoDir,
    repoDir,
    "--bind",
    workHome,
    workHome,
    "--bind",
    hermesHome,
    hermesHome,
  ];
  if (cargoTargetDir) {
    b.push("--bind-try", cargoTargetDir, cargoTargetDir);
  }
  b.push("--chdir", repoDir, "--clearenv");
  for (const [k, v] of Object.entries(env)) {
    if (v != null && v !== "") b.push("--setenv", k, String(v));
  }
  b.push("--", cmd, ...args);
  return b;
}

export function isBwrapAvailable(bwrapBin = "bwrap") {
  try {
    const r = spawnSync(bwrapBin, ["--version"], { encoding: "utf8", timeout: 5000 });
    return r.status === 0;
  } catch {
    return false;
  }
}

/**
 * Execute Hermes with a prompt on a PR checkout.
 * When `sandbox` is true (default), runs inside `bwrap` and fails closed if `bwrap` is unavailable.
 */
export function runHermesSandboxed({
  hermesBin = "hermes",
  bwrapBin = "bwrap",
  sandbox = true,
  sourceHermesHome = process.env.HERMES_HOME || "",
  scratchDir,
  repoDir,
  cargoTargetDir = process.env.CARGO_TARGET_DIR || "",
  prompt,
  skill = "",
  maxIterations = 30,
  timeoutMs = 1200_000,
  gitAuthorName = "autofix-bot",
  gitAuthorEmail = "autofix-bot@users.noreply.github.com",
  skillNames = ["autofix-pr-review", "autofix-pr-fix"],
}) {
  const workHome = path.join(scratchDir, "work-home");
  fs.mkdirSync(workHome, { recursive: true, mode: 0o700 });
  if (cargoTargetDir) {
    try {
      fs.mkdirSync(cargoTargetDir, { recursive: true });
    } catch {
      /* ignore */
    }
  }

  const hermesHome = prepareEphemeralHermesHome({
    sourceHermesHome,
    scratchDir,
    repoDir,
    skillNames,
  });

  const env = buildSandboxEnv({
    workHome,
    hermesHome,
    cargoTargetDir,
    gitAuthorName,
    gitAuthorEmail,
  });

  const promptPath = path.join(workHome, "prompt.md");
  fs.writeFileSync(promptPath, String(prompt || ""), { mode: 0o600 });

  const hermesArgs = [
    "--yolo",
    "chat",
    "-Q",
    "--source",
    "tool",
    "--max-turns",
    String(maxIterations),
    ...(skill ? ["-s", skill] : []),
    "--query-file",
    promptPath,
  ];

  if (sandbox) {
    if (!isBwrapAvailable(bwrapBin)) {
      return {
        status: null,
        stdout: "",
        stderr: `bubblewrap (${bwrapBin}) is not available; refusing to run PR code unsandboxed`,
        error: "sandbox_unavailable",
        sandboxed: false,
      };
    }
    const bwrapArgs = buildBwrapArgs({
      repoDir,
      workHome,
      hermesHome,
      cargoTargetDir,
      env,
      cmd: hermesBin,
      args: hermesArgs,
    });
    const r = spawnSync(bwrapBin, bwrapArgs, {
      encoding: "utf8",
      cwd: repoDir,
      timeout: timeoutMs,
      maxBuffer: 64 * 1024 * 1024,
      env: { PATH: env.PATH },
    });
    return {
      status: r.status,
      stdout: r.stdout || "",
      stderr: r.stderr || "",
      error: r.error ? r.error.code || r.error.message : null,
      sandboxed: true,
    };
  }

  const r = spawnSync(hermesBin, hermesArgs, {
    encoding: "utf8",
    cwd: repoDir,
    timeout: timeoutMs,
    maxBuffer: 64 * 1024 * 1024,
    env,
  });
  return {
    status: r.status,
    stdout: r.stdout || "",
    stderr: r.stderr || "",
    error: r.error ? r.error.code || r.error.message : null,
    sandboxed: false,
  };
}
