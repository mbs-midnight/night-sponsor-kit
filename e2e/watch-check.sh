#!/bin/sh
# e2e/watch-check.sh <step-prefix> <stop-verdict-regex> [minutes between runs] [extra check args…]
# Runs check (recorded) until its verdict line matches the regex; logs one line per run.
set -u
prefix=$1; stop=$2; every=${3:-10}; shift 3 2>/dev/null || shift $#
# The throwaway wallet's Cardano address, from the environment (E2E_ADDRESS); run from e2e/out.
A=${E2E_ADDRESS:?set E2E_ADDRESS to the throwaway wallet\'s Cardano address}
D=$(grep ^DUST_ADDRESS= ../../.env.preview | cut -d= -f2)
i=0
while :; do
  i=$((i+1)); n=$(printf '%s-%03d' "$prefix" "$i")
  out=$(E2E_STEP=$n node --import ../record.mjs --import tsx ../../src/cli.ts check $A --network preview --plan plan.json --dust "$D" --json "$n.json" "$@" 2>&1)
  v=$(printf '%s\n' "$out" | grep -E '^(READY|RAMPING|SPLIT|WAIT|REGISTRATION|NIGHT|ESCALATE|DUST)[A-Z ]*[:(]|^[A-Z ]+ (FINDING|next)' | tail -1)
  m=$(printf '%s\n' "$out" | grep -E '^MIDNIGHT' | head -1)
  echo "$(date -u +%FT%TZ) $n | $m | $v" | tee -a "$prefix.log"
  printf '%s\n' "$v" | grep -qE "$stop" && break
  sleep $((every*60))
done
