# Prints one Orca Whirlpool's config, tick spacing, current tick, and its two mints and token vaults (public data).
import base64, json, struct, sys, urllib.request
A = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"
def b58(b):
    n = int.from_bytes(b, "big"); s = ""
    while n: n, r = divmod(n, 58); s = A[r] + s
    return "1" * (len(b) - len(b.lstrip(b"\0"))) + s
q = json.dumps({"jsonrpc": "2.0", "id": 1, "method": "getAccountInfo", "params": [sys.argv[1], {"encoding": "base64"}]}).encode()
v = json.load(urllib.request.urlopen(urllib.request.Request("https://api.mainnet-beta.solana.com", q, {"content-type": "application/json"}), timeout=20))["result"]["value"]
if v["owner"] != "whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc": sys.exit("not an Orca Whirlpool")
d = base64.b64decode(v["data"][0])
key = lambda o: b58(d[o:o + 32])
print(key(8), struct.unpack_from("<H", d, 41)[0], struct.unpack_from("<i", d, 81)[0], key(101), key(133), key(181), key(213))
