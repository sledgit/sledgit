#!/bin/bash
# A local validator with the built vault program, Orca's Whirlpool program and the mainnet SOL/USDC pool snapshot
# (tests/fetch-fixtures.sh). Real pool math and prices, no network and no cost. Ctrl-C stops it.
#   bash scripts/local-validator.sh [ledger dir]
set -euo pipefail
cd "$(dirname "$0")/.."
F=tests/fixtures
L=${1:-${TMPDIR:-/tmp}/sledgit-solana-ledger}
[ -f target/deploy/sledgit_vault.so ] || { echo "build first: anchor build" >&2; exit 1; }
[ -f $F/whirlpool.so ] || { echo "fetch fixtures first: bash tests/fetch-fixtures.sh" >&2; exit 1; }
args=()
for f in $F/*.json; do args+=(--account "$(basename "$f" .json)" "$f"); done
exec solana-test-validator --ledger "$L" --reset --quiet --rpc-port 8899 \
  --bpf-program AfVgXnXhBR1n8XqtrxjLkuzZHvioJZJfBYjRAiwmQmw2 target/deploy/sledgit_vault.so \
  --bpf-program whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc $F/whirlpool.so \
  "${args[@]}"
