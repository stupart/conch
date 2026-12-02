#!/bin/bash
# Xcode build phase ("Stamp build provenance", conch-mac target): write the build's provenance stamp into the built
# Info.plist, which the app reads at launch (ConchDesign BuildProvenance) and the daemon reads as it starts
# (src/build-provenance.ts).
#
# The stamp comes from CONCH_BUILD_STAMP, a build setting naming the file scripts/build-app.sh wrote once it had decided
# whether this build is reviewed (`provenance_stamp` there says what each key means and what the stamp is worth): one
# `key=value` line for each of ConchBuildReviewed, ConchBuildCommit, ConchBuildBranch, ConchBuildStartedBy. Without it
# (any other build: Xcode's own, the CI gate's, a release) nothing is stamped, and the app reads a development build
# with no stamp as unreviewed. The phase takes the processed Info.plist as its input, so it runs after Xcode writes it,
# and before Xcode's CodeSign, which seals the stamp with the rest; build-app.sh checks the stamp is there and the seal
# holds.
#
# Environment (all set by Xcode but the first): CONCH_BUILD_STAMP, TARGET_BUILD_DIR, INFOPLIST_PATH.
set -euo pipefail

: "${TARGET_BUILD_DIR:?run this from the conch-mac Xcode build}"
: "${INFOPLIST_PATH:?run this from the conch-mac Xcode build}"
PLIST="$TARGET_BUILD_DIR/$INFOPLIST_PATH"

if [[ -z "${CONCH_BUILD_STAMP:-}" ]]; then
  echo "note: no provenance stamp in this build (CONCH_BUILD_STAMP is unset; scripts/build-app.sh sets it)"
  exit 0
fi
if [[ ! -f "$CONCH_BUILD_STAMP" ]]; then
  echo "error: CONCH_BUILD_STAMP=$CONCH_BUILD_STAMP is not a file" >&2
  exit 1
fi

while IFS='=' read -r key value || [[ -n "$key" ]]; do
  [[ -n "$key" ]] || continue
  case "$key" in
    ConchBuildReviewed)
      [[ "$value" == true || "$value" == false ]] || { echo "error: ConchBuildReviewed is '$value', not true or false" >&2; exit 1; }
      plutil -replace "$key" -bool "$value" "$PLIST" ;;
    ConchBuildCommit|ConchBuildBranch|ConchBuildStartedBy)
      plutil -replace "$key" -string "$value" "$PLIST" ;;
    *)
      echo "error: $CONCH_BUILD_STAMP names $key, which isn't one of the stamp's keys" >&2
      exit 1 ;;
  esac
done <"$CONCH_BUILD_STAMP"
echo "stamped $PLIST: $(tr '\n' ' ' <"$CONCH_BUILD_STAMP")"
