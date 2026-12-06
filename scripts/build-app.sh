#!/bin/bash
# Build conch.app (Release), install it in /Applications, and leave conch running.
#
#   scripts/build-app.sh
#   CONCH_NO_LAUNCH=1 scripts/build-app.sh   # install only: a conch.app that wasn't running is left closed
#   scripts/build-app.sh --unreviewed        # anything but a clean checkout at origin/main: asks, at a terminal
#   scripts/build-app.sh --check-only        # say whether this checkout may be installed, print the stamp its build
#                                            # would carry, then stop
#
# Only reviewed code is installed. By default the checkout must be clean (`git status --porcelain` empty, untracked
# files included) and its HEAD must be origin/main, fetched now; a fetch that fails refuses. Anything else needs
# --unreviewed and the commit's short sha typed at a real terminal: with no terminal on stdin (an agent's shell, a
# pipe, a heredoc) it refuses outright, and no flag or environment variable stands in for that terminal. Every build
# carries which of the two it was in its Info.plist (`provenance_stamp`), and conch says so while an unreviewed one is
# installed.
#
# A conch.app that is running is quit for the swap and relaunched on the new build, whatever CONCH_NO_LAUNCH says. One
# that isn't is launched as well, unless CONCH_NO_LAUNCH=1: run after the app was quit, this used to install and exit 0
# with nothing running, and conch was down for four minutes before anyone noticed (2026-12). Whenever it launches the
# app it waits, up to a minute, for the daemon to answer on its socket, and fails saying so if it doesn't. The last
# line says whether conch.app is running.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
PROJECT_PATH="$REPO_ROOT/mac-app/conch-mac.xcodeproj"
# .noindex so Spotlight skips the build output. Without it every build
# leaves another launchable "conch" in Launchpad — the user hit this twice.
DERIVED_DATA_PATH="$REPO_ROOT/build/app.noindex"
BUILT_APP_PATH="$DERIVED_DATA_PATH/Build/Products/Release/conch-mac.app"
INSTALLED_APP_PATH="/Applications/conch.app"
TEAM_ID="5DRS8F56M2"
# The app's daemon is on the default socket: the app is opened with a clean environment, so no CONCH_SOCKET reaches it.
DAEMON_SOCKET="/tmp/conch.sock"

UNREVIEWED=""
CHECK_ONLY=""
PRINT_STAMP=""
usage() { echo "usage: scripts/build-app.sh [--unreviewed] [--check-only]" >&2; exit 2; }
while (( $# )); do
  case "$1" in
    --unreviewed) UNREVIEWED=1 ;;
    --check-only) CHECK_ONLY=1 ;;
    # Not in the usage: the stamp this checkout's build would carry as `reviewed` or `unreviewed`, printed and nothing
    # else (no fetch, no check, no build), so a test sees the unreviewed stamp, which only a terminal reaches otherwise.
    --print-stamp)
      [[ "${2:-}" == reviewed || "${2:-}" == unreviewed ]] || usage
      PRINT_STAMP="$2"
      shift ;;
    *) usage ;;
  esac
  shift
done

# The build's provenance (2026-12-02), written into the built Info.plist by the "Stamp build provenance" phase
# (scripts/embed-provenance.sh) before Xcode signs the bundle, so the signature covers it: ConchBuildReviewed and
# ConchBuildCommit (the full sha), and for an unreviewed build ConchBuildBranch and ConchBuildStartedBy, as `key=value`
# lines. While an unreviewed build is installed, conch.app says so in its window (ConchDesign BuildProvenance), and the
# daemon tells you once for each such commit (src/build-provenance.ts).
#
# What the stamp is worth: it catches honest mistakes, and an unreviewed build made by this script unmodified. It doesn't
# catch deliberate forgery. This script writes it from a checkout an agent can edit, so a rewritten script can stamp
# "reviewed"; an unreviewed branch can delete the window's line; and any process can write the daemon's memory of what
# it told (state.json) to keep it quiet. A changed tree is unreviewed, but the code that stamps it runs from that tree.
provenance_stamp() {
  local commit branch
  commit="$(git -C "$REPO_ROOT" rev-parse HEAD)" || return 1
  if [[ "$1" == reviewed ]]; then
    printf 'ConchBuildReviewed=true\nConchBuildCommit=%s\n' "$commit"
    return 0
  fi
  branch="$(git -C "$REPO_ROOT" rev-parse --abbrev-ref HEAD 2>/dev/null)" || branch="HEAD"
  printf 'ConchBuildReviewed=false\nConchBuildCommit=%s\nConchBuildBranch=%s\nConchBuildStartedBy=%s\n' \
    "$commit" "$branch" "$(started_by_session)"
}

# Who started an unreviewed build, as far as this script can say: the conch session `conch agent whoami` finds by walking
# up from its own process to a session's (src/caller-session.ts). That walk is the process table's word, not a variable
# anyone can set, and its id is one the daemon can place among its sessions. Empty when no session is above the script
# (a terminal of your own), when conch can't tell (no bun, a sandbox that hides the process table), and when it takes
# more than WHOAMI_SECONDS: the build goes on either way. Its usage line goes to a scratch file, not the user's
# mcp-usage.jsonl (CONCH_MCP_USAGE_FILE): a build isn't an agent's call.
WHOAMI_SECONDS=5
started_by_session() {
  local said log
  [[ -f "$REPO_ROOT/src/cli.ts" ]] && command -v bun >/dev/null 2>&1 || return 0
  log="$(mktemp "${TMPDIR:-/tmp}/conch-build-whoami.XXXXXX")" || return 0
  said="$(CONCH_MCP_USAGE_FILE="$log" within "$WHOAMI_SECONDS" bun "$REPO_ROOT/src/cli.ts" agent whoami --json 2>/dev/null)" || said=""
  rm -f "$log"
  [[ "$(plutil -extract caller raw -o - - <<<"$said" 2>/dev/null)" == verified ]] || return 0
  plutil -extract session raw -o - - <<<"$said" 2>/dev/null | head -1 | tr -d '\r'
}

# Runs a command for at most <seconds>, then stops it (macOS has no `timeout`). The watchdog's output goes nowhere, so a
# `$(...)` around this waits only for the command.
within() { # <seconds> <command...>
  local limit="$1" pid watchdog status
  shift
  "$@" &
  pid=$!
  ( sleep "$limit"; kill "$pid" 2>/dev/null ) >/dev/null 2>&1 &
  watchdog=$!
  wait "$pid" && status=0 || status=$?
  kill "$watchdog" 2>/dev/null || true
  return "$status"
}

if [[ -n "$PRINT_STAMP" ]]; then provenance_stamp "$PRINT_STAMP"; exit; fi

# Whether this checkout may be installed (2026-12-02, review of #660). The app is signed with the team's identity, and
# the daemon takes whatever carries that signature for conch's Mac app (src/app-peer.ts): it alone saves the sidebar,
# names project team leads and edits team templates. So a build of any checkout an agent can write to could grant
# itself all of that. Clean and at origin/main is reviewed code; anything else is installed only when a person types
# the commit's short sha at a terminal. Called in an `if`, where `set -e` doesn't reach, so each step checks itself.
#
# What the terminal check is worth: it stops an agent that runs this script as it runs any command, and a person who
# didn't mean to install unreviewed code. It doesn't stop a program that sets out to pass it: one that runs the script
# on a pty of its own and types the sha passes for a person at a terminal. That is deliberate forgery, which nothing in
# this script can tell from a person, and which the provenance stamp above doesn't catch either: a program that forges
# a terminal can as well edit the script, the window's line or state.json.
BUILD_KIND=""
review_check() {
  local fetched head main status branch short ahead changed untracked answer
  if ! fetched="$(git -C "$REPO_ROOT" fetch --quiet origin main 2>&1)"; then
    echo "error: couldn't fetch origin main, so this build can't be checked against reviewed code: ${fetched:-git fetch failed}" >&2
    return 1
  fi
  if ! head="$(git -C "$REPO_ROOT" rev-parse HEAD 2>/dev/null)"; then
    echo "error: $REPO_ROOT has no commit to build" >&2
    return 1
  fi
  if ! main="$(git -C "$REPO_ROOT" rev-parse --verify --quiet refs/remotes/origin/main)"; then
    echo "error: origin has no main branch to check this build against" >&2
    return 1
  fi
  if ! status="$(git -C "$REPO_ROOT" status --porcelain)"; then
    echo "error: git status failed in $REPO_ROOT" >&2
    return 1
  fi
  if [[ "$head" == "$main" && -z "$status" ]]; then
    echo "Reviewed code: a clean checkout at origin/main (${head:0:9})"
    BUILD_KIND=reviewed
    return 0
  fi
  branch="$(git -C "$REPO_ROOT" rev-parse --abbrev-ref HEAD)" || branch="HEAD"
  short="$(git -C "$REPO_ROOT" rev-parse --short HEAD)" || return 1
  ahead="$(git -C "$REPO_ROOT" rev-list --count "$main..HEAD")" || return 1
  changed="$(git -C "$REPO_ROOT" diff --name-only "$main" | wc -l)" || return 1
  untracked="$(git -C "$REPO_ROOT" ls-files --others --exclude-standard | wc -l)" || return 1
  changed=$((changed + untracked))
  if [[ -z "$UNREVIEWED" ]]; then
    echo "error: $branch@$short isn't reviewed code ($ahead commits not on origin/main, $changed files changed): conch.app is installed from a clean checkout at origin/main. To install this build anyway, run scripts/build-app.sh --unreviewed yourself, at a terminal." >&2
    return 1
  fi
  if [[ ! -t 0 ]]; then
    echo "error: --unreviewed is confirmed by typing at a terminal, and stdin isn't one; nothing was built or installed" >&2
    return 1
  fi
  printf 'Install an unreviewed build from %s@%s (%s commits not on origin/main, %s files changed)? Type the short sha to confirm: ' \
    "$branch" "$short" "$ahead" "$changed"
  read -r answer || answer=""
  if [[ "$answer" != "$short" ]]; then
    echo "error: not confirmed; nothing was built or installed" >&2
    return 1
  fi
  BUILD_KIND=unreviewed
}

if ! review_check; then exit 1; fi
if ! STAMP="$(provenance_stamp "$BUILD_KIND")"; then
  echo "error: couldn't say which commit this build is, so it can't be stamped; nothing was built or installed" >&2
  exit 1
fi
printf '%s\n' "$STAMP"
if [[ -n "$CHECK_ONLY" ]]; then exit 0; fi

if ! command -v xcodebuild >/dev/null 2>&1; then
  echo "error: xcodebuild was not found. Install Xcode before building the conch macOS app." >&2
  exit 1
fi

if ! xcodebuild -version >/dev/null 2>&1; then
  echo "error: xcodebuild cannot use a full Xcode installation. Install Xcode and select it with xcode-select." >&2
  exit 1
fi

IDENTITIES="$(security find-identity -v -p codesigning 2>&1 || true)"
IDENTITY_MATCH="$(printf '%s\n' "$IDENTITIES" | grep -F "Developer ID Application:" | grep -F "($TEAM_ID)" || true)"
if [[ -z "$IDENTITY_MATCH" ]]; then
  cat >&2 <<EOF
error: A Developer ID Application signing identity for team $TEAM_ID was not found in the keychain.
Check the available code-signing identities with exactly this command:
  security find-identity -v -p codesigning
EOF
  exit 1
fi

cd "$REPO_ROOT"

# The lagoon's page (LagoonPane.swift), from the brand repo when it's on this Mac: built into a scratch folder of ours, or
# its dist/lagoon reused when that is up to date (scripts/prepare-lagoon.sh). The "Embed lagoon" build phase copies it into
# Contents/Resources/Lagoon before Xcode seals the bundle; it is never committed here. Without the brand repo, a line says
# so and the app is built without it.
LAGOON_SCRATCH="$(mktemp -d "${TMPDIR:-/tmp}/conch-lagoon-build.XXXXXX")"
trap 'rm -rf "$LAGOON_SCRATCH"' EXIT
LAGOON_BUNDLE="$("$SCRIPT_DIR/prepare-lagoon.sh" "$LAGOON_SCRATCH")"

echo "Building conch.app (Release) with derived data at $DERIVED_DATA_PATH"
# The embed phases (uv, daemon, speech engine, tmux) write into the bundle
# without declared outputs, so Xcode can't see that they changed it. A build
# that changes no app code finds its CodeSign step up to date and keeps the old
# seal over the new files: #466 installed a conch.app whose seal didn't name
# Helpers/tmux, and it failed verification with conch already quit. Without
# the product, the bundle is made again and signed every time.
rm -rf "$BUILT_APP_PATH"
# CONCH_DAEMON_SOURCE=checkout: this is the dev install, so the app runs the
# daemon from the checkout first (DaemonHost.prefersCheckout) — the bundled one
# would be stale the moment anyone edits the source. It still carries the
# bundled daemon and engine, checked below exactly as a release checks them.
# The version the app shows (About, Finder's Get Info) is conch's, from package.json, and the build number is the
# commit count, rising with every commit. The project's MARKETING_VERSION is a placeholder 1.0, which every build
# shipped as until 2026-10-09 (conch 0.4.0 called itself "1.0").
APP_VERSION="$(sed -n 's/^ *"version": *"\([^"]*\)".*/\1/p' "$REPO_ROOT/package.json" | head -1)"
APP_BUILD="$(git -C "$REPO_ROOT" rev-list --count HEAD 2>/dev/null || echo 1)"
# The stamp goes to the build phase as a file rather than build settings, which Xcode would expand `$(...)` in.
mkdir -p "$DERIVED_DATA_PATH"
STAMP_FILE="$DERIVED_DATA_PATH/provenance.stamp"
printf '%s\n' "$STAMP" >"$STAMP_FILE"
xcodebuild \
  -project "$PROJECT_PATH" \
  -scheme conch-mac \
  -configuration Release \
  -destination 'platform=macOS' \
  -derivedDataPath "$DERIVED_DATA_PATH" \
  MARKETING_VERSION="${APP_VERSION:-1.0}" \
  CURRENT_PROJECT_VERSION="$APP_BUILD" \
  CONCH_BUILD_STAMP="$STAMP_FILE" \
  CONCH_LAGOON_BUNDLE="$LAGOON_BUNDLE" \
  CONCH_DAEMON_SOURCE=checkout \
  build

if [[ ! -d "$BUILT_APP_PATH" ]]; then
  echo "error: xcodebuild succeeded but the app was not found at $BUILT_APP_PATH" >&2
  exit 1
fi

# The stamp is in the built Info.plist, each key as decided: a phase that didn't run would leave an app with none. One
# written after the seal fails the signature check below.
while IFS='=' read -r key value; do
  stamped="$(plutil -extract "$key" raw "$BUILT_APP_PATH/Contents/Info.plist" 2>/dev/null)" || stamped="(missing)"
  if [[ "$stamped" != "$value" ]]; then
    echo "error: the built conch.app's $key is '$stamped', not '$value': the Stamp build provenance phase didn't stamp it" >&2
    exit 1
  fi
done <<<"$STAMP"

# The lagoon was asked for and isn't in the app: the build phase didn't run, and the seal is over something else.
if [[ -n "$LAGOON_BUNDLE" && ! -f "$BUILT_APP_PATH/Contents/Resources/Lagoon/index.html" ]]; then
  echo "error: the lagoon ($LAGOON_BUNDLE) didn't reach $BUILT_APP_PATH/Contents/Resources/Lagoon" >&2
  exit 1
fi

# Checked BEFORE the installed app is touched: a build that doesn't verify
# leaves the working conch.app in place and running, rather than a broken one
# that won't launch.
echo "Verifying the built signature:"
if ! codesign --verify --deep --strict --verbose=2 "$BUILT_APP_PATH"; then
  echo "error: the built conch.app doesn't verify; the installed one was left as it was" >&2
  exit 1
fi

echo "Installing $INSTALLED_APP_PATH"
# Replacing the bundle pulls the ground out from under a RUNNING copy: the
# process survives on its open inode but its resources are gone, and it starts
# reporting nonsense — the user saw "daemon not responding" from an app whose
# daemon was perfectly healthy. If it was running, put it back afterwards.
#
# Resolved to PIDs and killed one by one, never `pkill -f`: a pattern kill
# reaches whatever else happens to match it, and has already cost this project
# another session's work.
WAS_RUNNING=""
RUNNING_PIDS="$(pgrep -f "$INSTALLED_APP_PATH/Contents/MacOS/" || true)"
if [[ -n "$RUNNING_PIDS" ]]; then
  WAS_RUNNING=1
  echo "conch.app is running (pids: $RUNNING_PIDS) — it will be relaunched on the new build"
  for pid in $RUNNING_PIDS; do kill "$pid" 2>/dev/null || true; done
  # Until each has actually gone, not a fixed second: a copy still quitting when the bundle is swapped keeps running
  # the old build.
  for pid in $RUNNING_PIDS; do
    for _ in $(seq 1 50); do kill -0 "$pid" 2>/dev/null || break; sleep 0.2; done
  done
fi
# Swapped in by rename, not deleted and then copied. `rm -rf` then `ditto` left /Applications/conch.app missing
# or half-written for seconds, and the Dock, which watches its pinned apps, cached the "can't open" circle-slash
# for conch and kept it (2026-10-04: the user found conch's Dock icon blank; seen again 2026-10-08 after a day of
# installs). The new build is copied beside the old one first, on the same volume, so the swap is two renames
# microseconds apart.
STAGED_APP_PATH="$(dirname "$INSTALLED_APP_PATH")/.conch-installing.app"
RETIRED_APP_PATH="$(dirname "$INSTALLED_APP_PATH")/.conch-retired.app"
rm -rf "$STAGED_APP_PATH" "$RETIRED_APP_PATH"
ditto "$BUILT_APP_PATH" "$STAGED_APP_PATH"
if [[ -e "$INSTALLED_APP_PATH" ]]; then mv "$INSTALLED_APP_PATH" "$RETIRED_APP_PATH"; fi
mv "$STAGED_APP_PATH" "$INSTALLED_APP_PATH"
rm -rf "$RETIRED_APP_PATH"
# Only the installed copy is conch to Launch Services: the build product Xcode registered, and the two names
# above, would each be another "conch" in Spotlight, Launchpad and Open With (301 of them had piled up by
# 2026-10-08). Re-registering the installed copy refreshes its icon for the Dock and Finder.
LSREGISTER=/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister
"$LSREGISTER" -u "$BUILT_APP_PATH" >/dev/null 2>&1 || true
"$LSREGISTER" -u "$STAGED_APP_PATH" >/dev/null 2>&1 || true
"$LSREGISTER" -u "$RETIRED_APP_PATH" >/dev/null 2>&1 || true
"$LSREGISTER" -f "$INSTALLED_APP_PATH" >/dev/null 2>&1 || true

echo "Verifying installed signature:"
codesign --verify --strict --verbose=2 "$INSTALLED_APP_PATH"
codesign -dv --verbose=2 "$INSTALLED_APP_PATH"

# The natural voices set themselves up with the uv the app carries
# (scripts/embed-uv.sh, src/voice-env.ts). A Release app without it, or with
# it unsigned, would leave every new user on the macOS `say` voice.
UV_HELPER="$INSTALLED_APP_PATH/Contents/Helpers/uv"
if [[ ! -x "$UV_HELPER" ]]; then
  echo "error: $UV_HELPER is missing — the Embed uv helper build phase did not run" >&2
  exit 1
fi
echo "Verifying the embedded uv:"
codesign --verify --strict --verbose=2 "$UV_HELPER"
codesign -dv --verbose=2 "$UV_HELPER" 2>&1 | grep -E '^(Authority=Developer ID Application|TeamIdentifier|CodeDirectory)'
"$UV_HELPER" --version

# The daemon and seashell's speech engine the app carries (scripts/embed-daemon.sh,
# scripts/embed-engine.sh): present, signed, entitled, the app's architectures,
# the source's version.
echo "Verifying the bundled daemon and speech engine:"
"$SCRIPT_DIR/check-app-bundle.sh" "$INSTALLED_APP_PATH" checkout

# A conch running now started before the swap, or during it, so it is the old build: something reopened it after it
# was asked to quit (2026-10-12, the lagoon switch missing from a window whose title bar said "a newer conch is
# installed"), and `open` below would only have brought that copy forward. Quit it too, and wait, before opening the new one.
STALE_PIDS="$(pgrep -f "$INSTALLED_APP_PATH/Contents/MacOS/" || true)"
if [[ -n "$STALE_PIDS" ]]; then
  WAS_RUNNING=1
  echo "conch.app was reopened on the old build (pids: $STALE_PIDS) — quitting it for the new one"
  for pid in $STALE_PIDS; do kill "$pid" 2>/dev/null || true; done
  for pid in $STALE_PIDS; do
    for _ in $(seq 1 50); do kill -0 "$pid" 2>/dev/null || break; sleep 0.2; done
  done
fi

# Not running: launched all the same, unless asked not to, so a deploy never leaves conch down without saying so.
LAUNCH="$WAS_RUNNING"
if [[ -z "$WAS_RUNNING" ]]; then
  if [[ "${CONCH_NO_LAUNCH:-}" == 1 ]]; then
    echo "conch.app wasn't running; CONCH_NO_LAUNCH=1 leaves it closed"
  else
    LAUNCH=1
    echo "conch.app wasn't running — launching it (CONCH_NO_LAUNCH=1 would leave it closed)"
  fi
fi

# The Mac app's health check: a ping the daemon answers before anything else (`Pong`, src/control-server.ts). `from`
# keeps this one from counting as the app. `nc -w 2` bounds a daemon that accepts and never answers.
daemon_answers() {
  local reply
  reply="$(printf '{"kind":"ping","from":"build-app"}\n' | nc -U -w 2 "$DAEMON_SOCKET" 2>/dev/null || true)"
  [[ "$reply" == *'"kind":"pong"'* ]]
}

if [[ -n "$LAUNCH" ]]; then
  if [[ -n "$WAS_RUNNING" ]]; then echo "Relaunching conch.app"; else echo "Launching conch.app"; fi
  # -g: in the background, so a deploy never takes focus from whatever you're typing in.
  # A clean environment: run from inside an agent session, `open` hands the app that session's (its account
  # folder, its tmux), and the daemon the app starts would inherit them (2026-10-02). The app cleans its daemon's
  # environment too (DaemonEnvironment); this keeps the app itself out of it.
  relaunch() {
    env -i HOME="$HOME" USER="${USER:-$(id -un)}" LOGNAME="${LOGNAME:-${USER:-$(id -un)}}" PATH=/usr/bin:/bin:/usr/sbin:/sbin \
      open -g -a "$INSTALLED_APP_PATH"
  }
  running() { pgrep -f "$INSTALLED_APP_PATH/Contents/MacOS/" >/dev/null; }
  # Something else may be reopening it already: it was, on three deploys running (2026-10-12), and an `open` landing
  # mid-launch failed with -600 and stopped this script. So: launched only when nothing is, a failed `open` is not
  # the end of the deploy, and it is waited for.
  sleep 1
  running || relaunch || true
  for _ in $(seq 1 50); do running && break; sleep 0.2; done
  if ! running; then
    relaunch || true
    for _ in $(seq 1 50); do running && break; sleep 0.2; done
  fi
  running || { echo "error: conch.app didn't start; open it from /Applications" >&2; exit 1; }
  # Launched in the background, conch came back with no window, only its menu bar item, until it was reopened
  # (2026-10-12: a deploy left the user's window gone). Once it's up, a second `open -g` is the Dock click that brings
  # its window back, still without taking focus.
  sleep 2
  relaunch || true
  # …and it didn't always (2026-10-18: no window, and a Dock click made none). If there is still no window, quit it and
  # open it in the foreground, which has always made one: a stolen focus beats a conch with nothing to show.
  has_window() { swift "$SCRIPT_DIR/conch-window.swift" 2>/dev/null; }
  for _ in $(seq 1 10); do has_window && break; sleep 1; done
  if ! has_window; then
    echo "conch.app came back without its window — opening it again in the foreground"
    for pid in $(pgrep -f "$INSTALLED_APP_PATH/Contents/MacOS/" || true); do
      osascript -e 'with timeout of 15 seconds' -e 'tell application id "ai.blueprintstudio.conch" to quit' -e 'end timeout' >/dev/null 2>&1 || kill "$pid" 2>/dev/null || true
      for _ in $(seq 1 50); do kill -0 "$pid" 2>/dev/null || break; sleep 0.2; done
    done
    env -i HOME="$HOME" USER="${USER:-$(id -un)}" LOGNAME="${LOGNAME:-${USER:-$(id -un)}}" PATH=/usr/bin:/bin:/usr/sbin:/sbin \
      open -a "$INSTALLED_APP_PATH" || true
    for _ in $(seq 1 15); do has_window && break; sleep 1; done
    has_window || echo "warning: conch.app still has no window; open it from /Applications" >&2
  fi
  # The app starts its daemon, or adopts one already answering: a running app with no daemon is conch down all the same.
  DAEMON_DEADLINE=$((SECONDS + 60))
  until daemon_answers; do
    if (( SECONDS >= DAEMON_DEADLINE )); then
      echo "error: conch.app is running, but its daemon didn't answer on $DAEMON_SOCKET within a minute; open conch.app to see why" >&2
      exit 1
    fi
    sleep 1
  done
fi

if [[ -d "$INSTALLED_APP_PATH/Contents/Resources/Lagoon" ]]; then
  echo "The lagoon is in the app: $(du -sh "$INSTALLED_APP_PATH/Contents/Resources/Lagoon" | cut -f1) (the switch beside the title)"
fi

echo "Installed $INSTALLED_APP_PATH"

APP_PIDS="$(pgrep -f "$INSTALLED_APP_PATH/Contents/MacOS/" | tr '\n' ' ' || true)"
if [[ -z "$APP_PIDS" ]]; then
  echo "conch.app is NOT running: open it from /Applications to start conch"
elif daemon_answers; then
  echo "conch.app is running (pids: ${APP_PIDS% }), and its daemon answers on $DAEMON_SOCKET"
else
  echo "conch.app is running (pids: ${APP_PIDS% }), but its daemon doesn't answer on $DAEMON_SOCKET"
fi
