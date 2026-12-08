#!/bin/bash
# The gate: every check that used to run in GitHub Actions, plus the ones that
# never did, in one command, with every exit code read.
#
#   scripts/ci-local.sh               fast tier, pre-push's: install, then test tsc swift side by side
#   scripts/ci-local.sh all           fast + mac ios harness e2e skills gap  (the app builds take minutes)
#   scripts/ci-local.sh all --full    the tier whole: nothing skipped as unchanged, nothing taken as already passed
#   scripts/ci-local.sh tsc swift     any subset, side by side after install; a stage named is always run
#
#   install  bun install --frozen-lockfile                 the lockfile matches package.json
#   test     bun test, in parallel workers                 every file, every time
#   tsc      bunx tsc --noEmit                             bun test does not typecheck
#   swift    swift test --package-path design/ConchDesign  when design/ changed
#   mac      xcodebuild conch-mac, Debug, unsigned         when design/, mac-app/ or what its build runs changed
#   ios      xcodebuild conch-ios, Debug, generic iOS Simulator, unsigned   when design/ or mobile/ changed
#   harness  bun test's Mac harnesses: the app's Swift compiled, driven offscreen   when design/ or mac-app/ changed
#   e2e      scripts/chief-e2e.ts: the real daemon and stand-in sessions in a sandbox of its own   when src/ or it changed
#   skills   scripts/skills-library-e2e.ts: Settings › Skills against a sandbox daemon and the real public indexes   when src/ or it changed
#   gap      commits on HEAD since the latest GitHub release — informational, never fails
#
#   CONCH_GATE_JOBS=n  the cores it may use (default a third of this Mac's, at least 4)
#   CONCH_GATE_SLOTS=n gates this Mac runs at once, from any worktree; the next waits for one (default 3, 0: no limit)
#   CONCH_GATE_BASE=r  what "changed" is measured from (default origin/main)
#
# GitHub Actions credits ran out on 2026-09-17, so .github/workflows/ci.yml is
# workflow_dispatch only and nothing in the cloud checks a push. This does.
# scripts/install-hooks.sh makes pre-push run the fast set; `git push --no-verify`
# skips it once.
#
# Each check's output goes to build/ci-local/<check>.log and its exit code is
# read straight from the command, never through a pipe: `$?` after
# `bun test | tail` is tail's, which is how a red main merged on 2026-08-31.
# A failed check's log is also copied to build/ci-local/failed/<check>-<time>.log.
#
# 2026-11-11: lighter. With a dozen agents pushing, gates queued behind the two-slot lock
# (/tmp/conch-probe/gate-lock.sh), the Mac reached a load average of 113, and an agent's own green gate ran again in
# its push's hook. The fast tier took 7-8 minutes, all of it one after another. Three things keep it cheap now:
#  - A tree that passed is not run again. Every stage's pass is recorded in build/ci-local/passed/, keyed by the
#    working tree as the gate tests it (staged, unstaged and untracked files alike), bun.lock, and the bun, Swift,
#    Xcode and macOS versions. A failure is never recorded, and nothing is when the tree moved during the run.
#  - Only what a change can affect runs. "Changed" is every path that differs from the merge-base with
#    $CONCH_GATE_BASE, the working tree included; when that can't be read, everything runs, and a change to this
#    script runs everything. bun test always runs whole: 155 of its 418 files read Swift, docs, plugin or script files
#    as text, which no import graph sees (`bun test --changed` after an edit to DashboardView.swift ran none of the 65
#    files that read it). A change to src/ alone doesn't rebuild the app: in a Debug build a failed compile of the
#    embedded daemon is only a warning, so the mac stage never gated TypeScript.
#  - Independent stages run side by side, each held to a share of $CONCH_GATE_JOBS rather than every core.
set -uo pipefail
cd "$(dirname "$0")/.."

# Run from a git hook (pre-push), git has exported where ITS repository is: GIT_DIR, GIT_INDEX_FILE, GIT_WORK_TREE and
# the rest. Anything below that runs git somewhere else, a test making a scratch repository above all, would then act on
# THIS one: on 2026-12-02 a test's `git commit` in a temp folder landed on the branch being pushed, and its
# `git push origin HEAD:main` was stopped only by having no credentials. Nothing in the gate needs them: it is run from
# the checkout it checks.
# shellcheck disable=SC2046
unset $(git rev-parse --local-env-vars)

# And so that nothing the gate runs can move this repository unseen again: where HEAD and the index stood at the start.
repo_state() { echo "$(git rev-parse HEAD 2>/dev/null) $(git symbolic-ref -q HEAD 2>/dev/null) $(git ls-files -s 2>/dev/null | git hash-object --stdin 2>/dev/null)"; }
REPO_AT_START=$(repo_state)

LOGS=build/ci-local
PASSED=$LOGS/passed
ESC=$(printf '\033')
FAST="install test tsc swift"
SLOW="mac ios harness e2e skills"
STAGES="install test tsc swift mac ios harness e2e skills gap"
BASE_REF=${CONCH_GATE_BASE:-origin/main}
# The harness stage's files, test/<name>.test.ts.
HARNESSES="sidebar-settle window-churn page-capture-render composer-editor-render lagoon-page"

usage() { sed -n '/^#   scripts/,/^#   CONCH_GATE_BASE/p' "$0" | cut -c3-; }

FULL=""
NAMED=""
ARGS=()
for a in "$@"; do
  case "$a" in
    --full)      FULL=1 ;;
    -h | --help) usage; exit 0 ;;
    *)           ARGS+=("$a") ;;
  esac
done
case "${ARGS[*]:-}" in
  "" | fast) set -- $FAST ;;
  all)       set -- $FAST $SLOW gap ;;
  *)         NAMED=1; set -- "${ARGS[@]}" ;;
esac
for c in "$@"; do
  case " $STAGES " in
    *" $c "*) ;;
    *) echo "unknown check '$c'" >&2; usage >&2; exit 2 ;;
  esac
done

# The working tree as the gate tests it, as a tree id: the index copied, then everything in the tree added to the copy,
# so an unstaged edit or an untracked file counts and the real index is never touched.
worktree_id() {
  local index rc
  index=$(mktemp "${TMPDIR:-/tmp}/ci-local-index.XXXXXX") || return 1
  cp "$(git rev-parse --git-path index)" "$index" 2>/dev/null
  GIT_INDEX_FILE=$index git add -A >/dev/null 2>&1 && GIT_INDEX_FILE=$index git write-tree
  rc=$?
  rm -f "$index"
  return $rc
}
# What a stage's pass is a fact about: the tree, the lockfile, and the tools that ran it.
gate_key() {
  local tree
  tree=$(worktree_id) || return 1
  {
    echo "tree $tree"
    echo "lock $(git hash-object bun.lock 2>/dev/null)"
    echo "bun $(bun --version 2>/dev/null)"
    echo "swift $(swift --version 2>&1 | head -1)"
    echo "xcode $(xcodebuild -version 2>/dev/null | tr '\n' ' ')"
    echo "macos $(sw_vers -buildVersion 2>/dev/null)"
  } | shasum -a 256 | cut -c1-40
}
passed_before() { [ -z "$FULL" ] && [ -z "$NAMED" ] && [ -n "$KEY" ] && grep -qx "$1" "$PASSED/$KEY" 2>/dev/null; }

# Every path that differs from the merge-base with $BASE_REF, both sides of a rename, untracked files too.
CHANGED=$LOGS/changed.txt
read_changes() {
  local base
  base=$(git merge-base HEAD "$BASE_REF" 2>/dev/null) || return 1
  BASE_SHORT=$(git rev-parse --short "$base")
  { git diff --name-only --no-renames "$base" -- && git ls-files --others --exclude-standard; } >"$CHANGED" || return 1
}
# The paths a stage's result can depend on. install, test, tsc and gap have none listed: they always run.
inputs() { # <check>
  case "$1" in
    swift) echo '^design/' ;;
    # The project, its package, the build phases' scripts (embed-*, and the fetch-* they call), and package.json (the
    # embedded daemon must report its version).
    mac)   echo '^(design/|mac-app/|scripts/(embed|fetch)-[^/]*$|package\.json$)' ;;
    ios)   echo '^(design/|mobile/)' ;;
    # The Swift they compile, and themselves with their fixtures.
    harness) echo "^(design/|mac-app/|test/($(echo $HARNESSES | tr ' ' '|'))\.test\.ts$|test/fixtures/(sidebar-settle|window-churn|page-capture|composer-editor|lagoon))" ;;
    # The daemon and CLI it runs, itself and its stand-in, and what bun installs for them.
    e2e)     echo '^(src/|scripts/chief-e2e\.ts$|scripts/fixtures/chief-e2e-agent\.ts$|package\.json$|bun\.lock$)' ;;
    skills)  echo '^(src/|scripts/skills-library-e2e\.ts$|package\.json$|bun\.lock$)' ;;
  esac
}
affected() { # <check> → 0 when what changed can change its result
  local pattern
  pattern=$(inputs "$1")
  [ -z "$pattern" ] && return 0
  # Asked for by name or --full, or with no way to tell what changed: it runs.
  if [ -n "$FULL" ] || [ -n "$NAMED" ] || [ -z "$CHANGES_KNOWN" ]; then return 0; fi
  # A change to the gate runs all of it, so the gate is what checks itself.
  grep -qx 'scripts/ci-local\.sh' "$CHANGED" && return 0
  grep -qE "$pattern" "$CHANGED"
}

# The cloud's release-gap job: how stale is what `brew install` delivers. A
# warning, never a failure — being ahead of a release is normal.
release_gap() {
  local tag ahead
  tag=$(gh release view --json tagName --jq .tagName 2>/dev/null) \
    || { echo "no release to measure against (gh offline, signed out, or nothing published)"; return 0; }
  ahead=$(git rev-list --count "$tag..HEAD" 2>/dev/null) \
    || { echo "$tag is not fetched locally — git fetch --tags"; return 0; }
  echo "HEAD is $ahead commits ahead of $tag"
  [ "$ahead" -gt 25 ] && echo "warning: anyone installing from Homebrew is getting $tag"
  return 0
}

mkdir -p "$LOGS" "$PASSED"
# Records of trees long gone: a month is far longer than any branch waits for its push.
find "$PASSED" -type f -mtime +30 -delete 2>/dev/null
KEY=$(gate_key 2>/dev/null) || KEY=""
CHANGES_KNOWN=""
BASE_SHORT=""
read_changes && CHANGES_KNOWN=1

# Xcode registers every app it builds with Launch Services, so each worktree's build became another "conch" in
# Spotlight, Launchpad and Open With, and stayed one after the worktree went: 301 had piled up by 2026-10-08. Only
# /Applications/conch.app should be conch to macOS. Never fails a stage.
unregister() { # <app>
  /System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -u "$1" >/dev/null 2>&1 || true
}

stage() { # <check>   the check itself; launch() keeps its output and exit code
  case "$1" in
    install) bun install --frozen-lockfile ;;
    # Without $TMUX: a suite started inside a tmux pane (a conch background session) would otherwise hand it to every
    # tmux a test spawns, and a bare tmux there reaches the real server (test/preload.ts can't clear it for children).
    # --timings: each worker starts on the slowest files left, from the last run's durations.
    test)    env -u TMUX -u TMUX_PANE bun test --parallel="$TEST_WORKERS" \
               --timings="$LOGS/test-timings.json" --update-timings ;;
    tsc)     bunx tsc --noEmit ;;
    swift)   swift test --package-path design/ConchDesign -j "$SWIFT_JOBS" ;;
    mac)     xcodebuild -project mac-app/conch-mac.xcodeproj -scheme conch-mac -configuration Debug \
               -destination 'platform=macOS' -derivedDataPath "$LOGS/mac.noindex" -jobs "$MAC_JOBS" \
               CODE_SIGNING_ALLOWED=NO -quiet build \
               && unregister "$LOGS/mac.noindex/Build/Products/Debug/conch-mac.app" \
               && ls -d "$LOGS/mac.noindex/Build/Products/Debug/conch-mac.app" ;;
    ios)     xcodebuild -project mobile/conch-ios/conch-ios.xcodeproj -scheme conch-ios -configuration Debug \
               -destination 'generic/platform=iOS Simulator' -derivedDataPath "$LOGS/ios.noindex" -jobs "$IOS_JOBS" \
               CODE_SIGNING_ALLOWED=NO -quiet build \
               && unregister "$LOGS/ios.noindex/Build/Products/Debug-iphonesimulator/conch-ios.app" \
               && ls -d "$LOGS/ios.noindex/Build/Products/Debug-iphonesimulator/conch-ios.app" ;;
    # 2026-11-11: the bun tests that compile the Mac app's own Swift with swiftc and drive it offscreen. They were 213 s
    # of the suite's 381 and its three slowest files (page-capture-render 82 s, composer-editor-render 69, lagoon-page
    # 63), so every push paid for them, and they read nothing of src/. Like the sidebar settle harness before them
    # (391dc308, then in the mac stage), they run only with CONCH_APP_HARNESS=1: here, beside the app builds.
    harness) CONCH_APP_HARNESS=1 CONCH_WINDOW_CHURN=1 CONCH_GATE_JOBS="$MAC_JOBS" env -u TMUX -u TMUX_PANE bun test --parallel=2 \
               $(for h in $HARNESSES; do printf 'test/%s.test.ts ' "$h"; done) ;;
    # 2026-12-02: the chief of staff's sandbox, in the gate rather than run by hand. It makes its own socket, config,
    # home, tmux server and port, never the live ones, and of what is shared it reads only the hook trace, where it
    # fails only on lines of its own; so it runs beside the other stages, and beside another gate's sandbox.
    e2e)     env -u TMUX -u TMUX_PANE bun scripts/chief-e2e.ts ;;
    # 2026-12-02: Settings › Skills end to end, about 4 s, in a sandbox of its own (never --start, so no tmux). It reads the
    # real public skill indexes, so it needs the network: offline, it fails rather than passing on nothing.
    skills)  env -u TMUX -u TMUX_PANE bun scripts/skills-library-e2e.ts ;;
    gap)     release_gap ;;
  esac
}

# What runs: every stage asked for, less the ones nothing changed can affect and the ones this tree already passed.
# install is the others' footing: it runs whenever any of them does.
RESULTS=()
SKIPPED=()
WORK=()
for c in "$@"; do
  [ "$c" = install ] && continue
  if ! affected "$c"; then
    SKIPPED+=("$(printf '· %-8s skipped — nothing it builds from changed since %s (%s); --full runs it' "$c" "$BASE_REF" "$BASE_SHORT")")
  elif [ "$c" != gap ] && passed_before "$c"; then
    RESULTS+=("$(printf '✓ %-8s cached  this tree passed it before' "$c")")
  else
    WORK+=("$c")
  fi
done
RUN_INSTALL=""
case " $* " in
  *" install "*)
    if [ "${#WORK[@]}" -gt 0 ] && [ "${WORK[*]}" != gap ] || ! passed_before install; then RUN_INSTALL=1
    else RESULTS=("$(printf '✓ %-8s cached  this tree passed it before' install)" ${RESULTS[@]+"${RESULTS[@]}"}); fi ;;
esac

# The cores the gate may use, and each stage's share. Two gates can hold the lock at once beside every agent's own
# work, so a gate takes a third of the Mac, not all of it: before 2026-11-11 swift test and xcodebuild each took every
# core while bun test used about one. With an app build running beside it the suite's share halves, and the mac build,
# the longest stage then, gets the other half.
CORES=$(sysctl -n hw.ncpu 2>/dev/null || echo 8)
JOBS=${CONCH_GATE_JOBS:-$((CORES / 3))}
[ "$JOBS" -ge 4 ] 2>/dev/null || JOBS=4
SWIFT_JOBS=$((JOBS / 3))
MAC_JOBS=$((JOBS / 2))
IOS_JOBS=$((JOBS / 3))
case " ${WORK[*]:-} " in
  *" mac "* | *" ios "* | *" harness "*) TEST_WORKERS=$((JOBS / 2)) ;;
  *)                     TEST_WORKERS=$((JOBS - 1)) ;;
esac
[ "$TEST_WORKERS" -ge 2 ] || TEST_WORKERS=2

# 2026-12-08: a gate's slot on the Mac. Every session's gate ran whenever it was started, from whichever worktree, beside
# a dozen agent sessions; a timing-sensitive test failed the gate almost daily at load averages of 20 to 40. Measured
# that day, three suites side by side beside nine busy processes passed and took about 70 s each, against 45 s alone and
# about 140 s one after another, so three run at once, and a fourth waits for one of them rather than slowing all four.
# A slot is a lock (flock, through lockf on fd 9) on a file in this user's own temp folder, whatever TMPDIR a session
# sets, so every gate of the user's sees the same ones. The kernel lets it go when the gate ends, however it ends: only
# this shell holds it. Each stage's subshell closes fd 9 first, so nothing a stage leaves running (a tmux server, a
# daemon) keeps a slot: `stage 9>&-` was not enough, as bash 3.2 hands a copy of the fd it saved to what it runs.
GATE_SLOTS=${CONCH_GATE_SLOTS:-3}
GATE_LOCKS=${CONCH_GATE_LOCK_DIR:-$(getconf DARWIN_USER_TEMP_DIR 2>/dev/null || echo "${TMPDIR:-/tmp}/")conch-gate}
take_slot() {
  [ "$GATE_SLOTS" -gt 0 ] 2>/dev/null && mkdir -p "$GATE_LOCKS" 2>/dev/null || return 0
  local i waited=""
  while :; do
    for ((i = 1; i <= GATE_SLOTS; i++)); do
      exec 9>>"$GATE_LOCKS/slot-$i"
      if lockf -s -t 0 9; then
        echo "$(pwd) (pid $$, since $(date +%H:%M:%S))" >"$GATE_LOCKS/slot-$i.who"
        [ -n "$waited" ] && echo "  · a gate slot came free after $((SECONDS - waited))s"
        return 0
      fi
      exec 9>&-
    done
    if [ -z "$waited" ]; then
      waited=$SECONDS
      echo "→ waiting for a gate slot: $GATE_SLOTS gates are running on this Mac (CONCH_GATE_SLOTS sets how many)"
      for ((i = 1; i <= GATE_SLOTS; i++)); do sed 's/^/    /' "$GATE_LOCKS/slot-$i.who" 2>/dev/null; done
    fi
    sleep 2
  done
}

FAILED=""
NEWLY_PASSED=""
PIDS=()
NAMES=()
# Runs a check in the background. Its exit code is read straight from the check inside the subshell, never through a
# pipe, and written beside its log with how long it took.
launch() { # <check>
  local name=$1
  rm -f "$LOGS/$name.rc"
  ( exec 9>&-; start=$SECONDS; stage "$name" >"$LOGS/$name.log" 2>&1; echo "$? $((SECONDS - start))" >"$LOGS/$name.rc" ) &
  PIDS+=($!)
  NAMES+=("$name")
}
# A failed stage's log, copied where the next run won't overwrite it: build/ci-local/<check>.log is rewritten every run,
# so a flake was gone before anyone read it (2026-12-02: the swift stage failed twice in a day, and neither log was left
# to say which tests). The last ten failures of each stage are kept.
FAILED_LOGS=$LOGS/failed
keep_failure() { # <check>   prints the copy's path
  local name=$1 copy
  copy="$FAILED_LOGS/$name-$(date +%Y%m%d-%H%M%S).log"
  mkdir -p "$FAILED_LOGS" && cp "$LOGS/$name.log" "$copy" 2>/dev/null || return 1
  ls -1 "$FAILED_LOGS/$name"-*.log 2>/dev/null | sort -r | tail -n +11 | while read -r old; do rm -f "$old"; done
  echo "$copy"
}
settle() { # <check>   once its run has ended
  local name=$1 log="$LOGS/$1.log" rc elapsed detail="" kept
  read -r rc elapsed <"$LOGS/$name.rc" 2>/dev/null || { rc=1; elapsed="?"; }
  case "$name" in
    test)      detail=$(sed "s/$ESC\[[0-9;]*m//g" "$log" | grep -oE '^ *[0-9]+ (pass|fail)$' | xargs) ;;   # bun colours even a log file
    harness)
      detail=$(sed "s/$ESC\[[0-9;]*m//g" "$log" | grep -oE '^ *[0-9]+ (pass|fail|skip)$' | xargs)
      case "$detail" in *" skip"*) ;; *) detail="$detail 0 skip" ;; esac
      if [ "$(launchctl managername 2>/dev/null)" != Aqua ] && [[ "$detail" =~ [1-9][0-9]*\ skip ]]; then
        detail="$detail — desktop tests skipped: no logged-in desktop session"
      fi ;;
    swift)     detail=$(grep -oE 'Executed [0-9]+ tests?, with ([0-9]+ tests? skipped and )?[0-9]+ failures?' "$log" | tail -1) ;;
    mac | ios) detail=$(tail -1 "$log") ;;   # -quiet drops BUILD SUCCEEDED; the .app is the proof
    e2e)       detail="$(grep '^✓ ' "$log" | grep -vc '^✓ all chief sandbox scenarios passed$') checks" ;;
    skills)    detail="$(grep -c '^  ✓ ' "$log") checks" ;;
    gap)       detail=$(head -1 "$log") ;;
  esac
  if [ "$rc" -eq 0 ]; then
    RESULTS+=("$(printf '✓ %-8s %4ss  %s' "$name" "$elapsed" "$detail")")
    [ "$name" = gap ] || NEWLY_PASSED="$NEWLY_PASSED $name"
  else
    FAILED="$FAILED $name"
    kept=$(keep_failure "$name") || kept=$log
    RESULTS+=("$(printf '✗ %-8s %4ss  exit %s — %s' "$name" "$elapsed" "$rc" "$kept")")
    echo "  ✗ $name failed (exit $rc) — last 40 lines of $log, kept as $kept:"
    tail -n 40 "$log" | sed 's/^/    /'
  fi
}
wait_all() {
  local i=0
  while [ "$i" -lt "${#PIDS[@]}" ]; do
    wait "${PIDS[$i]}"
    settle "${NAMES[$i]}"
    i=$((i + 1))
  done
  PIDS=()
  NAMES=()
}

if [ -n "$RUN_INSTALL" ] || { [ "${#WORK[@]}" -gt 0 ] && [ "${WORK[*]}" != gap ]; }; then take_slot; fi
if [ -n "$RUN_INSTALL" ]; then
  echo "→ install"
  launch install
  wait_all
fi
case " $FAILED " in
  *" install "*) ;;
  *)
    if [ "${#WORK[@]}" -gt 0 ]; then
      echo "→ ${WORK[*]}  side by side on $JOBS cores (bun test ×$TEST_WORKERS, swift -j $SWIFT_JOBS, mac -jobs $MAC_JOBS, ios -jobs $IOS_JOBS)"
      for c in "${WORK[@]}"; do launch "$c"; done
      wait_all
    fi
    ;;
esac

# Passes are kept only for the tree that was tested: an edit made while the gate ran is not what passed.
if [ -n "$KEY" ] && [ -n "$NEWLY_PASSED" ]; then
  if [ "$(gate_key 2>/dev/null)" = "$KEY" ]; then
    for c in $NEWLY_PASSED; do grep -qx "$c" "$PASSED/$KEY" 2>/dev/null || echo "$c" >>"$PASSED/$KEY"; done
  else
    echo "  · the tree changed while the gate ran, so none of this run's passes are kept"
  fi
fi

echo
echo "── gate ──"
[ "${#RESULTS[@]}" -gt 0 ] && printf '  %s\n' "${RESULTS[@]}"
[ "${#SKIPPED[@]}" -gt 0 ] && printf '  %s\n' "${SKIPPED[@]}"
for c in $SLOW; do
  case " $* " in *" $c "*) ;; *) printf '  · %-8s not run — slow; opt in with `scripts/ci-local.sh all` or `%s`\n' "$c" "$c" ;; esac
done
echo
if [ "$(repo_state)" != "$REPO_AT_START" ]; then
  echo "✗ this repository's HEAD or index moved while the gate ran: a commit, a checkout or a staging happened here."
  echo "  before: $REPO_AT_START"
  echo "  after:  $(repo_state)"
  echo "  If you did not do that yourself, something the gate ran acted on this repository: look at git reflog before pushing."
  FAILED="$FAILED repository-moved"
fi
if [ -n "$FAILED" ]; then echo "✗ gate failed:$FAILED (${SECONDS}s)"; exit 1; fi
if [ -z "$RUN_INSTALL" ] && [ "${#WORK[@]}" -eq 0 ]; then
  echo "✓ gate passed (${SECONDS}s): this tree passed it before, so nothing ran"
  exit 0
fi
echo "✓ gate passed (${SECONDS}s)"
