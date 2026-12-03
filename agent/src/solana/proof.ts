// What the model-proof checker needs from Solana: an anchor block for a fresh call, that block again at checking time,
// and the vault's decisions as the chain recorded them. With these, a Solana vault's proofs are checked by the same
// code as a NEAR vault's (attest/season.ts).
import type { ChainDecision } from "../attest/chain.js";
import type { SeasonChain } from "../attest/season.js";
import type { ChainBlock } from "../attest/verify.js";
import type { Provenance } from "../provenance.js";
import { collectVault } from "./collect.js";
import { Pubkey, type Rpc } from "./tx.js";
import { parseVault, PROGRAM_ID, vaultAddress } from "./vault.js";

interface Block { blockhash: string; blockTime: number | null }
const BLOCK_OPTS = { transactionDetails: "none", rewards: false, maxSupportedTransactionVersion: 0, commitment: "finalized" };
/** A slot can be empty (its leader produced no block); the RPC says so with one of these codes. */
const SKIPPED = /-32007|-32009|skipped|missing in long-term storage/i;

async function block(rpc: Rpc, slot: number): Promise<Block | null> {
  try {
    return await rpc.call<Block | null>("getBlock", [slot, BLOCK_OPTS]);
  } catch (e) {
    if (SKIPPED.test((e as Error).message)) return null;
    throw e;
  }
}

/** A recent finalized block: its slot and hash. The signed request carries these, so the reply cannot predate it. */
export async function solanaAnchor(rpc: Rpc): Promise<{ block_height: number; block_hash: string }> {
  const tip = await rpc.call<number>("getSlot", [{ commitment: "finalized" }]);
  for (let slot = tip; slot > tip - 16 && slot > 0; slot--) {
    const b = await block(rpc, slot);
    if (b) return { block_height: slot, block_hash: b.blockhash };
  }
  throw new Error("no finalized block found for the anchor");
}

/** The block at `slot`, for checking an anchor. Throws when there is none or it carries no time. */
export async function solanaBlockAt(rpc: Rpc, slot: number): Promise<ChainBlock> {
  const b = await block(rpc, slot);
  if (!b) throw new Error(`no block at slot ${slot}`);
  if (typeof b.blockTime !== "number") throw new Error(`block at slot ${slot} has no time`);
  return { hash: b.blockhash, time_secs: b.blockTime };
}

/**
 * A Solana vault for the season check. Its decisions are read from the program's own event calls, and are returned only
 * when they hash to the vault's running record: a missing transaction fails here, not silently.
 */
export function solanaSeasonChain(rpc: Rpc, opts: { pauseMs?: number } = {}): SeasonChain & { block: (network: string, height: number) => Promise<ChainBlock> } {
  const state = async (vault: string) => {
    const acc = await rpc.account(new Pubkey(vault));
    if (!acc || acc.owner !== PROGRAM_ID.toString()) throw new Error(`no vault account ${vault}`);
    return parseVault(acc.data);
  };
  return {
    async provenance(vault): Promise<Provenance> {
      try {
        const acc = await rpc.account(new Pubkey(vault));
        if (!acc) return { sledgit_vault: false, status: "unverified", reason: "no such account" };
        if (acc.owner !== PROGRAM_ID.toString()) return { sledgit_vault: false, status: "unverified", reason: `account owned by ${acc.owner}, not the vault program` };
        const s = parseVault(acc.data);
        const derived = vaultAddress(new Pubkey(s.creator), s.vaultId).toString();
        if (derived !== vault) return { sledgit_vault: false, status: "unverified", reason: "address is not the program's vault address for its creator and id" };
        return { sledgit_vault: true, status: "genuine", reason: "account of the vault program at its derived address (the program is upgradeable by its authority)" };
      } catch (e) {
        return { sledgit_vault: false, status: "unverified", reason: (e as Error).message.slice(0, 160) };
      }
    },
    async decisions(vault): Promise<ChainDecision[]> {
      const { events, record } = await collectVault(rpc, new Pubkey(vault), opts);
      if (!record.complete) throw new Error(`the events read (${record.seen}) do not hash to the vault's record (${record.on_chain}): a transaction is missing`);
      const out: ChainDecision[] = [];
      for (const e of events) {
        if (e.event !== "request" && e.event !== "refuse" && e.event !== "skip") continue;
        const d = e.data as { seq: number; receipt_hash: string; token_in?: string; token_out?: string; amount_in?: string; note?: string };
        out.push({ seq: d.seq, event: e.event, receipt_hash: d.receipt_hash, tx: e.tx, block_time_secs: Math.floor(e.block_time_ms / 1000), tx_block_height: e.block_height,
          ...(d.token_in ? { token_in: d.token_in, token_out: d.token_out, amount_in: d.amount_in } : {}), ...(d.note !== undefined ? { note: d.note } : {}) });
      }
      return out.sort((a, b) => a.seq - b.seq);
    },
    async decimals(mint) {
      const a = await rpc.account(new Pubkey(mint));
      if (!a || a.data.length < 82) throw new Error(`no mint ${mint}`);
      return a.data[44];
    },
    async seq(vault) { return Number((await state(vault)).seq); },
    block: (_network, height) => solanaBlockAt(rpc, height),
  };
}
