#!/usr/bin/env bash
# Materialize the autofix GitHub token → tmpfs token file. Source:
#   NEO_AUTOFIX_TOKEN_SOURCE (github.tokenFile, a root-readable file), else
#   services.autofix.github.token in settings.toml (read at runtime, never
#   copied into the Nix store).
#
# Result: $TOKEN_DIR 0700 owner:group, $TOKEN_FILE 0400 owner:group (hermes).
# Idempotent; safe to re-run on every activation / `systemctl start`.
# Never fails the activation snippet or unit: a missing/null token is
# "feature off", and any unexpected error only logs a warning (exit 0).
# Never touches other files in the dir (e.g. the reserved pr-token).
set +x
set -eu

TOKEN_FILE="${NEO_AUTOFIX_TOKEN_FILE:-/run/neo-autofix/github-token}"
TOKEN_DIR="$(dirname "$TOKEN_FILE")"
TOKEN_BASE="$(basename "$TOKEN_FILE")"
SETTINGS="${NEO_AUTOFIX_SETTINGS:-/etc/neo/settings.toml}"
SOURCE="${NEO_AUTOFIX_TOKEN_SOURCE:-@source@}"
case "$SOURCE" in @*@) SOURCE="" ;; esac
EXTRACT="${NEO_AUTOFIX_EXTRACT:-@extract@}"
# @owner@/@group@ are substituted by Nix (services.hermes-agent.{user,group}).
OWNER_USER="${NEO_AUTOFIX_OWNER:-@owner@}"
OWNER_GROUP="${NEO_AUTOFIX_GROUP:-@group@}"
# Unsubstituted (script run straight from the repo) → Hermes default.
case "$OWNER_USER" in @*@) OWNER_USER=hermes ;; esac
case "$OWNER_GROUP" in @*@) OWNER_GROUP=hermes ;; esac

stage_dir=""

# Clean up our private staging dir on every exit path and turn any unexpected
# failure into a warning + exit 0 so activations / timers never fail.
finish() {
  local rc=$?
  set +e
  if [[ -n "$stage_dir" ]]; then
    rm -rf -- "$stage_dir"
  fi
  if [[ "$rc" != 0 ]]; then
    echo "neo-autofix: WARNING materialize failed (rc=$rc); token may be unavailable, triage-only" >&2
  fi
  exit 0
}
trap finish EXIT

if ! id -u "$OWNER_USER" >/dev/null 2>&1; then
  echo "neo-autofix: user $OWNER_USER absent; skip materialize"
  exit 0
fi
if command -v getent >/dev/null 2>&1 && ! getent group "$OWNER_GROUP" >/dev/null 2>&1; then
  echo "neo-autofix: group $OWNER_GROUP absent; skip materialize"
  exit 0
fi

# Resolve the token BEFORE touching $TOKEN_DIR or $TOKEN_FILE so an active
# worker reading the existing token never hits a missing/unreadable window.
token=""
token_missing_msg=""
if [[ -n "$SOURCE" ]]; then
  if [[ ! -f "$SOURCE" || ! -r "$SOURCE" ]]; then
    token_missing_msg="neo-autofix: github.tokenFile $SOURCE missing or unreadable; feature off"
  else
    token="$(head -c 4096 -- "$SOURCE" | tr -d '\r\n' || true)"
  fi
else
  if [[ ! -f "$SETTINGS" ]]; then
    token_missing_msg="neo-autofix: no settings.toml at $SETTINGS; feature off"
  else
    token="$("$EXTRACT" "$SETTINGS" || true)"
  fi
fi

# The dir must be a real directory (not a symlink / stray file), owned by
# OWNER_USER:OWNER_GROUP mode 0700. Never chown it to root while updating: a
# concurrent worker process must keep uninterrupted access to $TOKEN_FILE.
if [[ -L "$TOKEN_DIR" || ( -e "$TOKEN_DIR" && ! -d "$TOKEN_DIR" ) ]]; then
  rm -f -- "$TOKEN_DIR"
fi
mkdir -p -- "$TOKEN_DIR"
chown -- "$OWNER_USER:$OWNER_GROUP" "$TOKEN_DIR"
chmod 0700 "$TOKEN_DIR"

# Drop leftover temp files from older versions; never touch reserved pr-token.
rm -f -- "$TOKEN_DIR/.${TOKEN_BASE}".tmp.* "${TOKEN_FILE}".tmp.*

if [[ -n "$token_missing_msg" ]]; then
  rm -f -- "$TOKEN_FILE"
  echo "$token_missing_msg"
  exit 0
fi
if [[ -z "${token}" ]]; then
  rm -f -- "$TOKEN_FILE"
  echo "neo-autofix: GitHub token unset; feature off"
  exit 0
fi

umask 077
# Stage in a private directory on the same parent filesystem (mode 0700, owned
# by the invoking user so the target user cannot race the temp file), then
# atomically rename over $TOKEN_FILE so readers see either old or new, never ENOENT.
stage_dir="$(mktemp -d "$(dirname "$TOKEN_DIR")/.neo-autofix-stage.XXXXXX")"
chmod 0700 "$stage_dir"
tmp="$stage_dir/$TOKEN_BASE"
printf '%s\n' "$token" > "$tmp"
unset token
chown -- "$OWNER_USER:$OWNER_GROUP" "$tmp"
chmod 0400 "$tmp"
mv -f -- "$tmp" "$TOKEN_FILE"
rm -rf -- "$stage_dir"
stage_dir=""
# Confirm mode without revealing contents
echo "neo-autofix: materialized token file mode=$(stat -c '%a' "$TOKEN_FILE") owner=$(stat -c '%U:%G' "$TOKEN_FILE")"
