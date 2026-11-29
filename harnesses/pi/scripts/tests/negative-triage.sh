#!/bin/bash
# Negative controls for tests/handoff-triage.test.ts. Each case breaks one safeguard in a
# disposable copy and requires the named test to fail. Run from harnesses/pi.
set -u
source_dir=$(pwd)
scratch=$(mktemp -d "${TMPDIR:-/tmp}/negative-triage.XXXXXX")
trap 'rm -rf "$scratch"' EXIT
status=0
selected=("$@")

check() {
  local name=$1 file=$2 pattern=$3 replacement=$4 test_name=$5
  local copy="$scratch/$name"

  # Optional arguments select cases, so each run stays within a command timeout.
  if [ ${#selected[@]} -gt 0 ] && [[ " ${selected[*]} " != *" $name "* ]]; then
    return
  fi

  mkdir -p "$copy"
  tar -C "$source_dir" --exclude=node_modules -cf - . | tar -C "$copy" -xf -
  ln -s "$source_dir/node_modules" "$copy/node_modules"
  PATTERN=$pattern REPLACEMENT=$replacement perl -0pi -e \
    's/\Q$ENV{PATTERN}\E/$ENV{REPLACEMENT}/' "$copy/$file"

  if cmp -s "$source_dir/$file" "$copy/$file"; then
    echo "FAULT NOT APPLIED: $name"
    status=1
    return
  fi

  if (cd "$copy" && node --import tsx --test --test-timeout=20000 --test-name-pattern="$test_name" \
    tests/handoff-triage.test.ts >"$copy.log" 2>&1); then
    echo "UNDETECTED: $name"
    status=1
  else
    echo "detected: $name"
  fi
}

check no-obligation src/handoff-triage.ts "old.state IN ('queued','handling','admitted')" \
  "0" 'incident'
check no-resend-guard src/handoff-store.ts "if (!guard.autonomous) {" \
  "if (true) {" 'incident'
check no-tool-fence src/handoff-tools.ts "if (turn.triage && !triageTools.has(event.toolName))" \
  "if (false)" 'incident'
check no-idle-escalation src/handoff-tools.ts "      if (o.state === 'woken') {" \
  "      if (o.state === 'never') {" 'passive|after-start'
check no-busy-wait src/handoff-tools.ts "    if (!ctx.isIdle()) {
      return
    }" "" 'busy'
check no-offer-cap src/handoff-tools.ts "if (o.offers >= triageOffers) {" "if (false) {" \
  'offers-spent'
check no-origin-scope src/handoff-store.ts \
  "WHERE r.source=? AND r.session=? AND o.state<>'closed'" \
  "WHERE r.source=? AND (r.session=? OR 1) AND o.state<>'closed'" 'origin conversation'
exit $status
