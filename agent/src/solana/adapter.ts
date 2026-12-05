// A Solana vault behind the same interface the arena tick uses for NEAR (TickVault), so prompts, receipts,
// attestation and outcomes are identical on both chains. Base and quote are mint addresses.
import { inspect } from "node:util";
import type { Policy as NearPolicy, Preview, RefusalCode, TickVault, TxResult, Usage, VaultEvent as NearEvent } from "../vault.js";
import { Keypair, Pubkey, Rpc, signTransaction } from "./tx.js";
import * as V from "./vault.js";

/** Genesis hashes, so a mainnet RPC can never turn a devnet run into mainnet signing (as `Vault.assertChain` on NEAR). */
export const GENESIS: Record<string, string> = {
  "solana-mainnet": "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d",
  "solana-devnet": "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG",
};

export interface SolanaNet { id: "solana-devnet" | "solana-mainnet" | "solana-localnet"; rpc: string; base: string; quote: string; explorer: string }
/** A transaction's page on the explorer: `explorer` holds the cluster query (e.g. `?cluster=devnet`). */
export const explorerTx = (net: SolanaNet, signature: string) => `https://explorer.solana.com/tx/${signature}${net.explorer}`;

const REFUSAL_MAP: Record<V.Refusal, RefusalCode> = {
  frozen: "frozen", unknown_pair: "pair_not_allowed", trade_cap: "trade_cap", day_cap: "daily_cap",
  rate_limit: "rate_limit", band: "unpriceable", zero_amount: "zero_amount",
  oracle_stale: "unpriceable", oracle_conf: "unpriceable", oracle_price: "unpriceable",
};

const nowHour = () => BigInt(Math.floor(Date.now() / 1000 / 3600));

export class SolanaVault implements TickVault {
  readonly rpc: Rpc;
  readonly vault: Pubkey;
  chainId?: string;
  /** ES-private, so JSON.stringify/inspect of the vault can never reach the agent's key. */
  #agent?: Keypair;

  /** How far under the pool's live quote a fill may land; the program's band floor applies on top. */
  readonly slippageBps: number;

  constructor(readonly net: SolanaNet, readonly id: string, readonly pool: Pubkey, agent?: Keypair, opts: { timeoutMs?: number; slippageBps?: number } = {}) {
    this.rpc = new Rpc(net.rpc, opts.timeoutMs);
    this.slippageBps = opts.slippageBps ?? 100;
    this.vault = new Pubkey(id);
    this.#agent = agent;
  }

  get agentId(): string | undefined { return this.#agent?.publicKey.toString(); }
  toJSON() { return { net: this.net.id, id: this.id, agent: this.agentId }; }
  [inspect.custom]() { return `SolanaVault(${this.net.id} ${this.id}${this.agentId ? ` as ${this.agentId}` : ""})`; }

  /** The RPC must serve the selected cluster. Localnet accepts any genesis but only a loopback RPC. */
  async assertChain(): Promise<void> {
    const g = await this.rpc.call<string>("getGenesisHash", []);
    if (this.net.id === "solana-localnet") {
      if (!/^http:\/\/(127\.0\.0\.1|localhost):/.test(this.net.rpc)) throw new Error("solana-localnet needs a loopback RPC");
    } else if (g !== GENESIS[this.net.id]) {
      throw new Error(`RPC serves genesis ${g}, but the selected network is ${this.net.id}`);
    }
    this.chainId = `${this.net.id}:${g}`;
  }

  /** The vault must name this key as its agent, and the policy must hold the base/quote pair on this pool. */
  async assertAgent(): Promise<void> {
    const s = await this.state();
    if (!this.#agent || s.agent !== this.agentId) throw new Error(`vault agent is ${s.agent}, not this key (${this.agentId ?? "none"})`);
    const base = new Pubkey(this.net.base), quote = new Pubkey(this.net.quote);
    for (const [i, o] of [[base, quote], [quote, base]]) {
      const p = s.policy.pairs.find((x) => x.mintIn.equals(i) && x.mintOut.equals(o));
      if (p && !p.pool.equals(this.pool)) throw new Error(`policy prices ${i}->${o} on ${p.pool}, not ${this.pool}`);
    }
  }

  async state(): Promise<V.VaultState> {
    const a = await this.rpc.account(this.vault);
    if (!a) throw new Error(`no vault account ${this.id}`);
    if (a.owner !== V.PROGRAM_ID.toString()) throw new Error(`${this.id} is not owned by the vault program`);
    return V.parseVault(a.data);
  }

  async config() {
    const s = await this.state();
    return { agent_id: s.agent, frozen: s.frozen, seq: Number(s.seq), owner_id: s.owner };
  }

  /** The NEAR shape the tick and prompt expect; `pool` replaces NEAR's numeric pool_id (0 here). */
  async policy(): Promise<NearPolicy> {
    const p = (await this.state()).policy;
    return {
      tokens: p.tokens.map((t) => ({ token: t.mint.toString(), max_per_trade: t.maxPerTrade.toString(), max_per_day: t.maxPerDay.toString() })),
      pairs: p.pairs.map((x) => ({ token_in: x.mintIn.toString(), token_out: x.mintOut.toString(), pool_id: 0, pool: x.pool.toString(),
        min_price_num: x.minPriceNum.toString(), min_price_den: x.minPriceDen.toString() })),
      max_trades_per_hour: p.maxTradesPerHour,
      max_slippage_bps: 0,
    };
  }

  async usage(): Promise<Usage> {
    const s = await this.state();
    const h = nowHour();
    const u = V.rolledUsage(s.usage, h);
    return { hour: h.toString(), trades: u.trades, spent: [...u.spent24h].map(([m, v]) => [m, v.toString()]) };
  }

  /** Solana swaps settle in one transaction: nothing is ever in flight. */
  async inFlight(): Promise<null> { return null; }
  async intents(): Promise<{ open_intent: null }> { return { open_intent: null }; }

  async decimals(mint: string): Promise<number> {
    const a = await this.rpc.account(new Pubkey(mint));
    if (!a || a.data.length < 82) throw new Error(`no mint ${mint}`);
    return a.data[44];
  }

  async balance(mint: string): Promise<bigint> {
    const a = await this.rpc.account(V.vaultTokenAddress(this.vault, new Pubkey(mint)));
    if (!a) return 0n;
    return new DataView(a.data.buffer, a.data.byteOffset).getBigUint64(64, true);
  }

  async view<T>(method: string): Promise<T> {
    throw new Error(`view ${method}: not available on Solana vaults (staked pairs are NEAR only for now)`);
  }

  async preview(tokenIn: string, tokenOut: string, amountIn: bigint, minOut: bigint): Promise<Preview> {
    const c = V.checkRequest(await this.state(), nowHour(), new Pubkey(tokenIn), new Pubkey(tokenOut), amountIn, minOut);
    return c.ok ? { ok: true, pool_id: 0, band_floor: c.bandFloor.toString() } : { ok: false, code: REFUSAL_MAP[c.reason], reason: c.reason };
  }

  /**
   * A swap that fails reverts its whole transaction and leaves no trace, so the decision is then recorded as a hold
   * with the fixed note `failed:swap` (NEAR records failed swaps as events; this keeps one record per decision).
   */
  async requestSwap(tokenIn: string, tokenOut: string, amountIn: bigint, minOut: bigint, receiptHash: string): Promise<TxResult> {
    const poolAcc = await this.rpc.account(this.pool);
    if (!poolAcc) throw new Error(`no pool ${this.pool}`);
    const poolState = V.parsePool(poolAcc.data);
    const mintIn = new Pubkey(tokenIn);
    const guard = V.guardMinOut(poolState, poolState.mintA.equals(mintIn), amountIn, this.slippageBps);
    const mintOut = new Pubkey(tokenOut);
    // A pair with a price check needs the two price accounts the policy names; the program rejects any other.
    const policy = (await this.state()).policy;
    const checked = (policy.pairs.find((p) => p.mintIn.equals(mintIn) && p.mintOut.equals(mintOut))?.maxDevBps ?? 0) > 0;
    const feed = (m: Pubkey) => policy.tokens.find((t) => t.mint.equals(m))?.priceFeed?.account;
    const r = await this.send(V.requestSwap({
      agent: this.key().publicKey, vault: this.vault, pool: this.pool, poolState,
      mintIn, mintOut, amountIn, minOut: guard > minOut ? guard : minOut, receiptHash: hashBytes(receiptHash),
      ...(checked ? { priceIn: feed(mintIn), priceOut: feed(mintOut) } : {}),
    }));
    if (r.ok || r.tx) return r;
    const rec = await this.send(V.logSkip(this.key().publicKey, this.vault, hashBytes(receiptHash), "failed:swap"));
    return { ...rec, ok: false, failure: r.failure, outcome: { status: "failed", reason: r.failure ?? "swap failed" } };
  }

  logSkip(receiptHash: string, note: string): Promise<TxResult> {
    return this.send(V.logSkip(this.key().publicKey, this.vault, hashBytes(receiptHash), note));
  }

  freeze(): Promise<TxResult> {
    return this.send(V.freeze(this.key().publicKey, this.vault));
  }

  private key(): Keypair {
    if (!this.#agent) throw new Error("no agent key loaded");
    return this.#agent;
  }

  private async send(ix: ReturnType<typeof V.logSkip>): Promise<TxResult> {
    const k = this.key();
    let sent: { signature: string; logs: string[] };
    try {
      sent = await this.rpc.send(signTransaction([ix], k, [], await this.rpc.blockhash()));
    } catch (e) {
      const reason = (e as Error).message.split("\n")[0].slice(0, 300);
      return { tx: "", ok: false, events: [], failure: reason, outcome: { status: "failed", reason } };
    }
    const ev = V.eventsFromLogs(sent.logs);
    const events: NearEvent[] = ev.map((e) => ({ event: e.event, data: Object.fromEntries(Object.entries(e).map(([k2, v]) => [k2, typeof v === "bigint" ? v.toString() : v])) }));
    const e = ev[0];
    const outcome: TxResult["outcome"] = !e ? { status: "error", reason: "no vault event in the transaction" }
      : e.event === "trade" ? { status: "traded", amount_out: e.amountOut.toString(), venue: "orca" }
      : e.event === "refused" ? { status: "refused", code: REFUSAL_MAP[e.reason], reason: e.reason }
      : { status: "skipped" };
    return { tx: sent.signature, ok: !!e, events, outcome };
  }
}

function hashBytes(hex: string): Uint8Array {
  if (!/^[0-9a-f]{64}$/.test(hex)) throw new Error("receipt hash must be 64 hex characters");
  return Uint8Array.from(Buffer.from(hex, "hex"));
}

export const SOLANA_NETS: Record<"solana-localnet" | "solana-devnet", Omit<SolanaNet, "rpc"> & { rpc: string }> = {
  "solana-localnet": { id: "solana-localnet", rpc: "http://127.0.0.1:8899", base: V.WSOL.toString(), quote: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", explorer: "?cluster=custom&customUrl=http://127.0.0.1:8899" },
  // Orca's devnet SOL/devUSDC pool and its devUSDC mint.
  "solana-devnet": { id: "solana-devnet", rpc: "https://api.devnet.solana.com", base: V.WSOL.toString(), quote: "BRjpCHtyQLNCo8gqRUr8jtdAj5AjPYQaoqbvcZiHok1k", explorer: "?cluster=devnet" },
};
export const DEFAULT_POOL: Record<keyof typeof SOLANA_NETS, string> = {
  "solana-localnet": "Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE",
  "solana-devnet": "3KBZiL2g8C7tiJ32hTv5v3KM7aK9htpqTw4cTXz1HvPt",
};

