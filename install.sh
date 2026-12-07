#!/usr/bin/env bash
# Install or update bayun in one go:
#
#   curl -fsSL https://raw.githubusercontent.com/sergeyksv/bayun/main/install.sh | bash
#
# or, from a checkout: ./install.sh
#
# Re-running is safe and is also how you update (`bayun update` does the same).
#
# Environment:
#   BAYUN_REPO          git URL to clone from (default: the GitHub repo)
#   BAYUN_SRC           where the source lives (default: ~/.local/share/bayun, or the checkout
#                       this script is run from)
#   BAYUN_DSH_PROFILES  dsh profiles to add the plugin to (default: every existing profile)
#   BAYUN_NO_TIMER=1    do not install the systemd timer
set -euo pipefail

REPO="${BAYUN_REPO:-https://github.com/sergeyksv/bayun.git}"
BIN="$HOME/.local/bin"

say() { printf '\033[1m==> %s\033[0m\n' "$*"; }
warn() { printf '\033[33m!   %s\033[0m\n' "$*" >&2; }
die() { printf '\033[31mx   %s\033[0m\n' "$*" >&2; exit 1; }
have() { command -v "$1" >/dev/null 2>&1; }

# --- requirements -----------------------------------------------------------
have git || die "git is required"
have node || die "Node.js 24+ is required"
node_major="$(node -p 'process.versions.node.split(".")[0]')"
[ "$node_major" -ge 24 ] || die "Node.js 24+ is required (found $(node -v))"
if have pnpm; then PNPM=(pnpm)
elif have corepack; then PNPM=(corepack pnpm)
else PNPM=(npx -y pnpm@10); fi

# --- source -----------------------------------------------------------------
here=""
if [ -n "${BASH_SOURCE[0]:-}" ] && [ -f "${BASH_SOURCE[0]}" ]; then
  here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
fi
if [ -n "${BAYUN_SRC:-}" ]; then SRC="$BAYUN_SRC"
elif [ -n "$here" ] && [ -f "$here/packages/cli/package.json" ]; then SRC="$here"
else SRC="$HOME/.local/share/bayun"; fi

if [ -d "$SRC/.git" ]; then
  if [ "$SRC" != "$here" ] || [ "${BAYUN_PULL:-}" = 1 ]; then
    say "updating $SRC"
    git -C "$SRC" pull --ff-only
  fi
else
  say "cloning into $SRC"
  mkdir -p "$(dirname "$SRC")"
  git clone "$REPO" "$SRC"
fi

say "building"
(cd "$SRC" && "${PNPM[@]}" install --frozen-lockfile --silent && "${PNPM[@]}" -r --silent build)

# --- CLI on PATH ------------------------------------------------------------
mkdir -p "$BIN"
chmod +x "$SRC/packages/cli/dist/cli.js"
# A launcher, not a symlink: the symlink's `#!/usr/bin/env node` takes the first node on PATH, and a
# shell or an agent started before `nvm alias default 24` still has an older one (no node:sqlite).
# The launcher pins the Node this install was checked with, as the timer does.
NODE_BIN="$(command -v node)"
rm -f "$BIN/bayun"   # never write through an old symlink into cli.js
cat >"$BIN/bayun" <<LAUNCHER
#!/bin/sh
# bayun launcher, written by install.sh: runs the CLI with the Node it was installed with.
node='$NODE_BIN'
if [ ! -x "\$node" ]; then
  node="\$(command -v node || true)"
  major="\$( [ -n "\$node" ] && "\$node" -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
  if [ "\$major" -lt 24 ]; then
    echo "bayun needs Node.js 24+ ($NODE_BIN is gone, found \$( [ -n "\$node" ] && "\$node" -v || echo none)): rerun install.sh" >&2
    exit 1
  fi
fi
exec "\$node" '$SRC/packages/cli/dist/cli.js' "\$@"
LAUNCHER
chmod +x "$BIN/bayun"
case ":$PATH:" in
  *":$BIN:"*) ;;
  *) warn "$BIN is not on PATH; add it in your shell profile" ;;
esac
bayun() { "$BIN/bayun" "$@"; }
say "bayun → $SRC/packages/cli/dist/cli.js (node: $NODE_BIN)"

# --- model key --------------------------------------------------------------
for key_name in $(bayun secret missing || true); do
  key=""
  if { exec 3<>/dev/tty; } 2>/dev/null; then
    printf 'API key for nap/sleep (%s), empty to skip: ' "$key_name" >&3
    read -rs -u 3 key || key=""
    echo >&3
    exec 3>&-
    if [ -n "$key" ]; then printf '%s' "$key" | bayun secret set "$key_name"; fi
  fi
  if [ -z "$key" ]; then
    warn "no $key_name: memory is collected, but nap/sleep wait for a key. To add it later run"
    warn "    bayun secret set $key_name"
    warn "and paste the key at the hidden prompt (never put the key itself on the command line)"
  fi
done

# --- agents -----------------------------------------------------------------
# dsh installs plugins with `pnpm` from PATH. Without one there, give it the pnpm the build used,
# for the length of this script.
if ! have pnpm; then
  shim="$(mktemp -d)"
  trap 'rm -rf "$shim"' EXIT
  printf '#!/bin/sh\nexec %s "$@"\n' "${PNPM[*]}" >"$shim/pnpm"
  chmod +x "$shim/pnpm"
  PATH="$shim:$PATH"
fi

if have claude; then
  say "Claude Code plugin"
  if claude plugin marketplace list 2>/dev/null | grep -q '❯ bayun$'; then
    claude plugin marketplace update bayun >/dev/null
  else
    claude plugin marketplace add "$SRC" >/dev/null
  fi
  if claude plugin list 2>/dev/null | grep -q 'bayun@bayun'; then
    claude plugin enable bayun@bayun >/dev/null 2>&1 || true
  else
    claude plugin install bayun@bayun >/dev/null || warn "Claude Code: installing the plugin failed; the rest of the install goes on"
  fi
  echo "    bayun@bayun enabled (new sessions)"
fi

if have dsh; then
  profiles="${BAYUN_DSH_PROFILES:-$(ls "$HOME/.dsh/profiles" 2>/dev/null || true)}"
  for p in $profiles; do
    if dsh plugin --profile "$p" list 2>/dev/null | grep -q '@bayun/dsh'; then
      echo "    dsh profile $p: already has @bayun/dsh"
    else
      say "dsh plugin → profile $p"
      dsh plugin --profile "$p" add "$SRC/packages/dsh" >/dev/null || warn "dsh profile $p: adding the plugin failed (see the log above); the rest of the install goes on"
    fi
  done
  [ -n "$profiles" ] && echo "    restart dsh to load the new version"
fi

# Agents installed by their own installers are often not on a non-interactive PATH: look where they put themselves.
if have opencode || [ -x "$HOME/.opencode/bin/opencode" ]; then
  say "opencode plugin"
  oc="${XDG_CONFIG_HOME:-$HOME/.config}/opencode"
  mkdir -p "$oc/plugins" "$oc/skills"
  # opencode discovers both directories itself, so nothing in opencode.jsonc changes.
  for pair in "$SRC/packages/opencode:$oc/plugins/bayun" "$SRC/packages/claude-plugin/skills/bayun:$oc/skills/bayun"; do
    target="${pair%%:*}" link="${pair#*:}"
    if [ -e "$link" ] && [ ! -L "$link" ]; then
      warn "$link exists and is not a symlink; leaving it alone"
    else
      ln -sfn "$target" "$link"
    fi
  done
  echo "    $oc/plugins/bayun → $SRC/packages/opencode"
  echo "    new sessions get the recap; restart a running opencode server to pick it up"
fi

if have pi || [ -x "${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/bin/pi" ]; then
  say "pi extension"
  pa="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"
  mkdir -p "$pa/extensions" "$pa/skills"
  # pi discovers a folder in extensions/ through its package.json ("pi.extensions"), and skills/ itself.
  for pair in "$SRC/packages/pi:$pa/extensions/bayun" "$SRC/packages/claude-plugin/skills/bayun:$pa/skills/bayun"; do
    target="${pair%%:*}" link="${pair#*:}"
    if [ -e "$link" ] && [ ! -L "$link" ]; then
      warn "$link exists and is not a symlink; leaving it alone"
    else
      ln -sfn "$target" "$link"
    fi
  done
  echo "    $pa/extensions/bayun → $SRC/packages/pi"
  echo "    new pi sessions get the recap (/reload in a running one)"
fi

# --- schedule ---------------------------------------------------------------
if [ "${BAYUN_NO_TIMER:-}" != 1 ]; then
  if have systemctl && systemctl --user show-environment >/dev/null 2>&1; then
    say "timer"
    bayun timer install | sed 's/^/    /'
  else
    warn "no systemd user session: run 'bayun tick' periodically (cron/launchd) yourself"
  fi
fi

say "collecting existing history"
bayun harvest >/dev/null 2>&1 || warn "harvest failed; it will be retried by the timer"
# awk, not head: head closes the pipe early, and under pipefail the SIGPIPE ended the install (141).
bayun status --all 2>/dev/null | sed 's/^/    /' | awk 'NR <= 40' || true
if have claude && ! grep -qs '"cleanupPeriodDays"' "$HOME/.claude/settings.json"; then
  warn "Claude Code deletes session logs older than 30 days. bayun keeps what it has collected,"
  warn "but to be safe set \"cleanupPeriodDays\": 365 in ~/.claude/settings.json"
fi
echo "    Old history is read by deep sleep in portions: bayun sleep --backlog (per project)"

# Deep sleep runs its agent in bubblewrap. Being installed is not enough: Ubuntu 24.04+ blocks the
# user namespaces it needs unless an AppArmor profile allows them for bwrap.
if ! have bwrap; then
  warn "bubblewrap (bwrap) is missing: deep sleep needs it (apt install bubblewrap)"
elif ! bwrap_err="$(bwrap --ro-bind / / --unshare-all --die-with-parent true 2>&1)"; then
  warn "bwrap is installed but cannot start, so deep sleep will refuse to run: ${bwrap_err:-unknown error}"
  if [ "$(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns 2>/dev/null)" = 1 ]; then
    warn "AppArmor restricts unprivileged user namespaces; allow them for bwrap only:"
    cat >&2 <<'HINT'
sudo tee /etc/apparmor.d/bwrap >/dev/null <<'PROFILE'
abi <abi/4.0>,
include <tunables/global>

profile bwrap /usr/bin/bwrap flags=(unconfined) {
  userns,
  include if exists <local/bwrap>
}
PROFILE
sudo apparmor_parser -r /etc/apparmor.d/bwrap
HINT
  fi
fi

say "done"
cat <<EOF
    Memory is collected from Claude Code, dsh, opencode and pi logs every 5 minutes.
    Each workspace gets .bayun/ (git-ignored) with recap, lore and dreams.
    Try:   bayun status --all      bayun search <words>      bayun dreams
EOF
