#!/usr/bin/env bash
# Offline signing dry run for a register build (register-design.md §7):
#   1. cardano-cli (Docker, --network none, keys mounted read-only) writes a
#      payment and a stake witness with the commands the summary gives;
#   2. night-sponsor-kit assemble merges them (--offline: no network at all);
#   3. cardano-cli, independently, reads the assembled transaction back (txid,
#      decoded view) and signs the same body itself, for comparison.
# Never submits; never prints key material. Usage:
#   e2e/register-sign-dry.sh <key name under e2e/keys> <prefix of the register build, e.g. e2e/out/register-dry>
set -euo pipefail
umask 077
HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(dirname "$HERE")"
IMAGE='ghcr.io/intersectmbo/cardano-node:11.2.4@sha256:9474b3dde40e559cd16214ffe35a27b7a9aabf6478e9548e136a25cc18662dec'
name="${1:?key name}"
prefix="${2:?register build prefix}"
[[ "$name" =~ ^[a-z0-9-]+$ ]] || { echo "bad name: $name" >&2; exit 1; }
keys="$REPO/e2e/keys/$name"
[ -f "$keys/payment.skey" ] && [ -f "$keys/stake.skey" ] || { echo "no keys in e2e/keys/$name" >&2; exit 1; }
txjson="$(cd "$(dirname "$prefix")" && pwd)/$(basename "$prefix").tx.json"
[ -f "$txjson" ] || { echo "no $txjson" >&2; exit 1; }

work="$REPO/e2e/out/sign-dry-$name"
rm -rf "$work"
mkdir -m 700 "$work"
cp "$txjson" "$work/register.tx.json"
cp "${txjson%.tx.json}.cbor.hex" "$work/register.cbor.hex"
cp "${txjson%.tx.json}.summary.json" "$work/register.summary.json"

cli() { docker run --rm --network none --user "$(id -u):$(id -g)" -v "$keys:/keys:ro" -v "$work:/work" --entrypoint cardano-cli "$IMAGE" "$@"; }

echo "== 1. cardano-cli witnesses (offline)"
cli conway transaction witness --tx-body-file /work/register.tx.json --signing-key-file /keys/payment.skey --testnet-magic 1 --out-file /work/payment.witness
cli conway transaction witness --tx-body-file /work/register.tx.json --signing-key-file /keys/stake.skey --testnet-magic 1 --out-file /work/stake.witness
echo "payment.witness, stake.witness written"

echo "== 2. night-sponsor-kit assemble (--offline)"
(cd "$work" && npx --prefix "$REPO" tsx "$REPO/src/cli.ts" assemble register.tx.json payment.witness stake.witness --offline --allow-simulated)

echo "== 3. cardano-cli reads it back"
echo "unsigned txid: $(cli conway transaction txid --tx-file /work/register.tx.json)"
echo "signed txid:   $(cli conway transaction txid --tx-file /work/signed.tx.json)"
cli debug transaction view --tx-file /work/signed.tx.json --output-json > "$work/signed.view.json"
echo "== 4. cardano-cli signs the same body itself"
cli conway transaction sign --tx-file /work/register.tx.json --signing-key-file /keys/payment.skey --signing-key-file /keys/stake.skey --testnet-magic 1 --out-file /work/signed-by-cli.tx.json
echo "cli-signed txid: $(cli conway transaction txid --tx-file /work/signed-by-cli.tx.json)"
echo "outputs in $work (git-ignored)"
