#!/bin/sh
# e2e/run-step7.sh: at START_AT (UTC), check Docker, start the pinned proof server on 6301, run the
# concurrency proof (MODE, default auto; recorded as STEP, result in OUT), then stop the proof server.
# Run it under caffeinate.
# If Docker is down or the proof server does not come up, it records why and stops: no retry loop.
set -u
START_AT=${START_AT:-2026-12-13T03:35:00Z}
MODE=${MODE:-auto}
STEP=${STEP:-7-concurrency}
OUT=${OUT:-../out/7-concurrency.json}
LOG=${LOG:-$(cd "$(dirname "$0")" && pwd)/out/7-run.log}
say() { echo "$(date -u +%FT%TZ) $*" | tee -a "$LOG"; }
now=$(date -u +%s); at=$(date -j -u -f '%Y-%m-%dT%H:%M:%SZ' "$START_AT" +%s)
if docker info --format '{{.ServerVersion}}' >/dev/null 2>&1; then say "docker up at launch ($(docker info --format '{{.ServerVersion}}'))"; else say "WARNING: Docker is not running at launch; it is checked again at $START_AT"; fi
say "waiting until $START_AT"
[ "$at" -gt "$now" ] && sleep $((at - now))
cd "$(dirname "$0")/midnight" || exit 1

if ! docker info --format '{{.ServerVersion}}' >/dev/null 2>&1; then
  say "STOPPED: Docker is not running (docker info failed); the proof server cannot start. Not retrying."
  exit 10
fi
say "docker $(docker info --format '{{.ServerVersion}}')"
if ! out=$(docker run -d --rm --name nsk-e2e-proof-server -p 6301:6300 midnightntwrk/proof-server@sha256:787ef99db4b4706eb14d94ad389ca45f1c09bcdf740afecb01899bfbda63dc64 2>&1); then
  say "STOPPED: the proof server did not start: $out. Not retrying."
  exit 11
fi
# One readiness wait (the server needs a few seconds to listen), not a retry of the start.
v=
for i in $(seq 1 40); do v=$(curl -s -m 3 http://localhost:6301/version) && [ -n "$v" ] && break; sleep 3; done
if [ -z "$v" ]; then
  say "STOPPED: the proof server started but did not answer /version within 120 s. Logs: $(docker logs --tail 5 nsk-e2e-proof-server 2>&1 | tr '\n' ' ')"
  docker stop nsk-e2e-proof-server >/dev/null 2>&1
  exit 12
fi
say "proof server $v, proof versions $(curl -s -m 3 http://localhost:6301/proof-versions)"
PROOF_SERVER_URL=http://localhost:6301 E2E_STEP=$STEP node --import ../record.mjs concurrency.mjs "$MODE" "$OUT" 2>&1 | grep --line-buffered -v 'RPC-CORE\|API/INIT\|    at ' | tee -a "$LOG"
docker stop nsk-e2e-proof-server >/dev/null 2>&1
say "done"
