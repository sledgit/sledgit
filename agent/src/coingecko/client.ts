// CoinGecko API client for the on-chain (GeckoTerminal) data the agents are graded on. The key comes from the
// environment and is sent only as a header to CoinGecko's own host; it is never logged or put in an error.
export const COINGECKO_API = "https://pro-api.coingecko.com/api/v3";
/** The on-chain data comes from CoinGecko's API (GeckoTerminal); this is the wording its attribution guide lists for it. */
export const ATTRIBUTION = "Powered by CoinGecko API";
export const ATTRIBUTION_URL = "https://www.coingecko.com/en/api";

export type Fetch = (url: string, init: { headers: Record<string, string>; signal: AbortSignal }) => Promise<{ status: number; ok: boolean; json(): Promise<unknown> }>;

export class CoinGeckoError extends Error {
  constructor(readonly status: number, readonly path: string) { super(`CoinGecko ${status} for ${path}`); }
}

const ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const NETWORK = /^[a-z0-9-]{2,40}$/;

export class CoinGecko {
  readonly #key: string;
  constructor(key: string | undefined, private readonly fetcher: Fetch = fetch as unknown as Fetch, private readonly timeoutMs = 15_000) {
    if (!key) throw new Error("COINGECKO_API_KEY is not set");
    this.#key = key;
  }

  private async get(path: string): Promise<unknown> {
    const r = await this.fetcher(COINGECKO_API + path, { headers: { accept: "application/json", "x-cg-pro-api-key": this.#key }, signal: AbortSignal.timeout(this.timeoutMs) });
    if (!r.ok) throw new CoinGeckoError(r.status, path);
    return r.json();
  }

  /** One pool with its tokens: price, liquidity, volume, trades, age. */
  pool(network: string, pool: string): Promise<unknown> {
    check(network, pool);
    return this.get(`/onchain/networks/${network}/pools/${pool}?include=base_token,quote_token,dex`);
  }

  /** Pools on one exchange that pass size, age and CoinGecko's own quality checks, largest volume first (20 a page). */
  pools(o: { network: string; dex: string; minReserveUsd: number; minVolume24hUsd: number; minAgeHours: number; page?: number }): Promise<unknown> {
    if (!NETWORK.test(o.network) || !NETWORK.test(o.dex)) throw new Error("bad network or exchange id");
    const n = (v: number) => { if (!Number.isFinite(v) || v < 0) throw new Error("bad filter value"); return Math.floor(v); };
    const page = n(o.page ?? 1) || 1;
    return this.get(`/onchain/pools/megafilter?networks=${o.network}&dexes=${o.dex}&reserve_in_usd_min=${n(o.minReserveUsd)}&h24_volume_usd_min=${n(o.minVolume24hUsd)}` +
      `&pool_created_hour_min=${n(o.minAgeHours)}&checks=good_gt_score,on_coingecko&sort=h24_volume_usd_desc&include=base_token,quote_token&page=${page}`);
  }

  /** A pool's latest trades (up to 300 from the last 24 hours), each with its transaction and the account that sent it. */
  trades(network: string, pool: string): Promise<unknown> {
    check(network, pool);
    return this.get(`/onchain/networks/${network}/pools/${pool}/trades`);
  }

  /** One token: holders, mint and freeze authority, honeypot flag, GeckoTerminal score. */
  tokenInfo(network: string, token: string): Promise<unknown> {
    check(network, token);
    return this.get(`/onchain/networks/${network}/tokens/${token}/info`);
  }
  /** Hourly price candles for one pool, newest first, in USD for the pool's base token: [time (s), open, high, low, close, volume]. Up to 1000 a call. */
  ohlcv(network: string, pool: string, o: { limit?: number; before?: number } = {}): Promise<unknown> {
    check(network, pool);
    const limit = Math.min(1000, Math.max(1, Math.floor(o.limit ?? 1000)));
    const before = o.before === undefined ? "" : `&before_timestamp=${Math.floor(o.before)}`;
    return this.get(`/onchain/networks/${network}/pools/${pool}/ohlcv/hour?aggregate=1&limit=${limit}&currency=usd&token=base${before}`);
  }
}

function check(network: string, address: string): void {
  if (!NETWORK.test(network)) throw new Error("bad network id");
  if (!ADDRESS.test(address)) throw new Error("bad address");
}
