#!/bin/bash
# Snapshot one more Orca Whirlpool from mainnet for the local validator: the pool, its config, token vaults, mints,
# oracle account and the tick arrays around its price. Public chain data only; the files are gitignored.
#   bash tests/fetch-pool.sh <whirlpool address>
set -euo pipefail
POOL=${1:?usage: fetch-pool.sh <whirlpool address>}
cd "$(dirname "$0")/fixtures"
P=whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc
read -r config spacing tick mintA vaultA mintB vaultB <<< "$(python3 -I ../pool-info.py "$POOL")"
span=$(( 88 * spacing ))
start=$(( (tick < 0 ? (tick - span + 1) : tick) / span * span ))
accounts=("$POOL" "$config" "$mintA" "$vaultA" "$mintB" "$vaultB")
for k in -2 -1 0 1 2; do
  accounts+=("$(solana find-program-derived-address "$P" string:tick_array pubkey:"$POOL" string:"$(( start + k * span ))" | head -1)")
done
accounts+=("$(solana find-program-derived-address "$P" string:oracle pubkey:"$POOL" | head -1)")
for a in "${accounts[@]}"; do
  # A tick array or oracle account that was never created has nothing to fetch.
  solana account -um "$a" --output json -o "$a.json" >/dev/null 2>&1 || { rm -f "$a.json"; echo "absent: $a"; }
  sleep 0.4
done
echo "pool $POOL: spacing $spacing, tick $tick, mints $mintA / $mintB"
