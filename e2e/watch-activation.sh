#!/usr/bin/env bash
# Watches preprod registrations until Midnight applies them (register-design.md §7).
# Runs `check` (Koios and indexer reads only) for each stake address every INTERVAL
# seconds from START (UTC). Records, per key, the first poll where Midnight shows it
# registered (activation) and the first where it shows NIGHT generating.
# Expected, not findings: WAIT FINDING; Midnight "registered" with rate 0 before the
# key's split is observed (cNIGHT created before the registration is never counted).
# Stops watching a key at SPLIT next (expected for a key whose cNIGHT predates its
# registration), at GENERATING, RAMPING or READY (generating), or at any other finding.
# GENERATING is check's verdict for one counted cNIGHT UTXO with no plan given: the key
# generates, and needs a split only for more than one transaction in flight.
# A key given as <stake address>=generate (a registration that rotated its cNIGHT) is
# watched until Midnight counts NIGHT for it, and stops at GENERATING, RAMPING or READY.
# SPLIT next stops it as a finding: since GENERATING, check says SPLIT next for such a
# key only when its cNIGHT is not counted.
# Gives up after MAX_HOURS. Logs every run to OUT (default e2e/out/watch/).
# The indexer credential comes from the env file through node's --env-file; never printed.
# Usage: caffeinate -i e2e/watch-activation.sh <env file> <start, e.g. 2026-12-18T01:30:00> <stake address>[=generate]...
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(dirname "$HERE")"
envfile="${1:?env file}"; start="${2:?start time (UTC)}"; shift 2
INTERVAL="${INTERVAL:-900}"; MAX_HOURS="${MAX_HOURS:-24}"
out="${OUT:-$REPO/e2e/out/watch}"; mkdir -p "$out"
summary="$out/summary.log"
startEpoch=$(date -j -u -f %Y-%m-%dT%H:%M:%S "$start" +%s)
endEpoch=$((startEpoch + MAX_HOURS * 3600))
declare -a keys=("$@")
log() { echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) $*" | tee -a "$summary"; }

now=$(date -u +%s)
if (( now < startEpoch )); then log "waiting until ${start}Z for ${#keys[@]} key(s)"; sleep $((startEpoch - now)); fi

while (( ${#keys[@]} > 0 )); do
  remaining=()
  for entry in "${keys[@]}"; do
    k="${entry%%=*}"; mode=""; [[ "$entry" == *=generate ]] && mode=generate
    tag="${k:0:20}"
    f="$out/$tag.log"
    res=$(cd "$REPO" && npx tsx --env-file="$envfile" src/cli.ts check "$k" --network preprod 2>&1 | grep -v -i 'authorization\|project_id\|dmtr-api-key')
    { echo "=== $(date -u +%Y-%m-%dT%H:%M:%SZ)"; echo "$res"; } >> "$f"
    verdict=$(echo "$res" | tail -1)
    mid=$(echo "$res" | grep -m1 '^MIDNIGHT' || echo 'MIDNIGHT (no line)')
    valid=$(echo "$res" | grep -m1 '^MIDNIGHT valid:' || true)
    log "${tag}… | $mid | ${valid:0:120} | ${verdict:0:160}"
    if [[ "$mid" == "MIDNIGHT registered"* && ! -f "$out/$tag.activated" ]]; then
      date -u +%Y-%m-%dT%H:%M:%SZ > "$out/$tag.activated"; log "${tag}… ACTIVATED on Midnight (first poll showing registered)"
    fi
    if [[ -n "$valid" && "$valid" != "MIDNIGHT valid: 0 "* && ! -f "$out/$tag.generating" ]]; then
      date -u +%Y-%m-%dT%H:%M:%SZ > "$out/$tag.generating"; log "${tag}… GENERATING (first poll with NIGHT counted): $valid"
    elif [[ -n "$valid" && "$valid" == "MIDNIGHT valid: 0 "* ]]; then
      log "${tag}… registered, rate 0: expected until the key's split is observed"
    fi
    if [[ "$mode" == generate ]]; then
      case "$verdict" in
        "WAIT FINDING:"*) remaining+=("$entry") ;;
        "GENERATING:"*|"RAMPING:"*|"READY:"*) log "${tag}… stopped watching: ${verdict%%:*} (rotated at registration; no split needed)" ;;
        "SPLIT next:"*) log "${tag}… stopped watching: FINDING SPLIT next (a rotated key whose cNIGHT Midnight does not count)" ;;
        *) log "${tag}… stopped watching: FINDING ${verdict%%:*}" ;;
      esac
      continue
    fi
    case "$verdict" in
      "WAIT FINDING:"*) remaining+=("$entry") ;;
      "SPLIT next:"*) log "${tag}… stopped watching: SPLIT next (expected; split it, then watch again)" ;;
      "GENERATING:"*|"RAMPING:"*|"READY:"*) log "${tag}… stopped watching: ${verdict%%:*} (generating)" ;;
      *) log "${tag}… stopped watching: FINDING ${verdict%%:*}" ;;
    esac
  done
  keys=("${remaining[@]+"${remaining[@]}"}")
  (( ${#keys[@]} == 0 )) && break
  if (( $(date -u +%s) + INTERVAL > endEpoch )); then log "giving up after ${MAX_HOURS} h; still waiting: ${keys[*]}"; exit 1; fi
  sleep "$INTERVAL"
done
log "done"
