#!/usr/bin/env bash
# Watches preprod registrations until Midnight applies them (register-design.md §7).
# Runs `check` (Koios and indexer reads only) for each stake address every INTERVAL
# seconds from START (UTC), and stops watching a key at SPLIT next or at any finding
# other than WAIT FINDING. Gives up after MAX_HOURS. Logs every run to e2e/out/watch/.
# The indexer credential comes from the env file through node's --env-file; never printed.
# Usage: caffeinate -i e2e/watch-activation.sh <env file> <start, e.g. 2026-12-18T01:30:00> <stake address>...
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(dirname "$HERE")"
envfile="${1:?env file}"; start="${2:?start time (UTC)}"; shift 2
INTERVAL="${INTERVAL:-900}"; MAX_HOURS="${MAX_HOURS:-24}"
out="$REPO/e2e/out/watch"; mkdir -p "$out"
summary="$out/summary.log"
startEpoch=$(date -j -u -f %Y-%m-%dT%H:%M:%S "$start" +%s)
endEpoch=$((startEpoch + MAX_HOURS * 3600))
declare -a keys=("$@")
log() { echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) $*" | tee -a "$summary"; }

now=$(date -u +%s)
if (( now < startEpoch )); then log "waiting until ${start}Z for ${#keys[@]} key(s)"; sleep $((startEpoch - now)); fi

while (( ${#keys[@]} > 0 )); do
  remaining=()
  for k in "${keys[@]}"; do
    f="$out/${k:0:20}.log"
    res=$(cd "$REPO" && npx tsx --env-file="$envfile" src/cli.ts check "$k" --network preprod 2>&1 | grep -v -i 'authorization\|project_id')
    { echo "=== $(date -u +%Y-%m-%dT%H:%M:%SZ)"; echo "$res"; } >> "$f"
    verdict=$(echo "$res" | tail -1)
    mid=$(echo "$res" | grep -m1 '^MIDNIGHT' || echo 'MIDNIGHT (no line)')
    log "${k:0:20}… | $mid | ${verdict:0:160}"
    case "$verdict" in
      "WAIT FINDING:"*) remaining+=("$k") ;;
      *) log "${k:0:20}… stopped watching: ${verdict%%:*}" ;;
    esac
  done
  keys=("${remaining[@]+"${remaining[@]}"}")
  (( ${#keys[@]} == 0 )) && break
  if (( $(date -u +%s) + INTERVAL > endEpoch )); then log "giving up after ${MAX_HOURS} h; still waiting: ${keys[*]}"; exit 1; fi
  sleep "$INTERVAL"
done
log "done"
