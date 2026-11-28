#!/bin/bash
# Snapshot the Orca SOL/USDC Whirlpool and everything a swap touches from mainnet, for the LiteSVM tests.
# Public chain data only; the files are gitignored. Re-run to refresh (the pool's price moves).
set -euo pipefail
cd "$(dirname "$0")/fixtures" 2>/dev/null || { mkdir -p "$(dirname "$0")/fixtures"; cd "$(dirname "$0")/fixtures"; }
P=whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc
POOL=Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE
[ -f whirlpool.so ] || solana program dump -um "$P" whirlpool.so
accounts=(
  "$POOL"
  2LecshUwdy9xi7meFgHtFJQNSKk4KdTrcpvaB56dP2NQ   # whirlpools config
  EUuUbDcafPrmVTD5M6qoJAoyyNbihBhugADAxRMn5he9   # pool token vault A (wSOL)
  2WLWEuKDgkDUccTpbwYp1GToYktiSB1cXvreHUwiSUVP   # pool token vault B (USDC)
  So11111111111111111111111111111111111111112    # wSOL mint
  EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v   # USDC mint
)
# Tick arrays around the current tick (5 arrays of 88 ticks x spacing 4 = 352).
tick=$(python3 -I - "$POOL" <<'EOF'
import base64, json, struct, sys, urllib.request
b = json.dumps({"jsonrpc":"2.0","id":1,"method":"getAccountInfo","params":[sys.argv[1],{"encoding":"base64"}]}).encode()
v = json.load(urllib.request.urlopen(urllib.request.Request("https://api.mainnet-beta.solana.com", b, {"content-type":"application/json"}), timeout=20))
print(struct.unpack_from("<i", base64.b64decode(v["result"]["value"]["data"][0]), 81)[0])
EOF
)
start=$(( (tick < 0 ? (tick - 351) : tick) / 352 * 352 ))
for k in -2 -1 0 1 2; do
  s=$(( start + k * 352 ))
  accounts+=("$(solana find-program-derived-address "$P" string:tick_array pubkey:"$POOL" string:"$s" | head -1)")
done
echo "tick $tick, arrays from $(( start - 704 )) to $(( start + 704 ))" > snapshot.txt
for a in "${accounts[@]}"; do
  solana account -um "$a" --output json -o "$a.json" >/dev/null
  sleep 0.4
done
date -u +"fetched %Y-%m-%dT%H:%M:%SZ" >> snapshot.txt
cat snapshot.txt
