#!/usr/bin/env bash
# Throwaway preprod keys for the register end-to-end (docs/drafts/register-design.md §7).
# Generates a payment and a stake key per name with cardano-cli in Docker, offline
# (--network none), into e2e/keys/<name>/ (git-ignored, mode 700; .skey files mode 600).
# Prints only the base and stake addresses. Never prints, copies or reads a .skey itself.
# Usage: e2e/preprod-keys.sh a b
set -euo pipefail
IMAGE='ghcr.io/intersectmbo/cardano-node:11.2.4@sha256:9474b3dde40e559cd16214ffe35a27b7a9aabf6478e9548e136a25cc18662dec'
ROOT="$(cd "$(dirname "$0")" && pwd)/keys"
[ $# -ge 1 ] || { echo "usage: $0 <name>..." >&2; exit 1; }
umask 077
mkdir -p "$ROOT"
chmod 700 "$ROOT"
cli() { docker run --rm --network none --user "$(id -u):$(id -g)" -v "$ROOT:/keys" --entrypoint cardano-cli "$IMAGE" "$@"; }
for name in "$@"; do
  [[ "$name" =~ ^[a-z0-9-]+$ ]] || { echo "bad name: $name" >&2; exit 1; }
  dir="$ROOT/$name"
  if [ -e "$dir" ]; then echo "$name: e2e/keys/$name exists; not overwriting" >&2; exit 1; fi
  mkdir -m 700 "$dir"
  cli conway address key-gen --verification-key-file "/keys/$name/payment.vkey" --signing-key-file "/keys/$name/payment.skey" >/dev/null
  cli conway stake-address key-gen --verification-key-file "/keys/$name/stake.vkey" --signing-key-file "/keys/$name/stake.skey" >/dev/null
  cli conway address build --payment-verification-key-file "/keys/$name/payment.vkey" --stake-verification-key-file "/keys/$name/stake.vkey" --testnet-magic 1 --out-file "/keys/$name/base.addr"
  cli conway stake-address build --stake-verification-key-file "/keys/$name/stake.vkey" --testnet-magic 1 --out-file "/keys/$name/stake.addr"
  chmod 600 "$dir"/*
  echo "$name  base:  $(cat "$dir/base.addr")"
  echo "$name  stake: $(cat "$dir/stake.addr")"
done
