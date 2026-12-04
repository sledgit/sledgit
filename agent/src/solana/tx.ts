// Minimal Solana client: base58, program addresses, legacy transactions, ed25519 signing, JSON-RPC.
// No SDK dependency: the vault needs only a handful of instructions, and every byte here is tested.
import { ed25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

export function b58encode(b: Uint8Array): string {
  let n = 0n;
  for (const x of b) n = (n << 8n) | BigInt(x);
  let s = "";
  while (n > 0n) { s = B58[Number(n % 58n)] + s; n /= 58n; }
  for (const x of b) { if (x !== 0) break; s = "1" + s; }
  return s;
}

export function b58decode(s: string): Uint8Array {
  let n = 0n;
  for (const c of s) {
    const i = B58.indexOf(c);
    if (i < 0) throw new Error(`invalid base58 character ${JSON.stringify(c)}`);
    n = n * 58n + BigInt(i);
  }
  const out: number[] = [];
  while (n > 0n) { out.unshift(Number(n & 0xffn)); n >>= 8n; }
  for (const c of s) { if (c !== "1") break; out.unshift(0); }
  return Uint8Array.from(out);
}

/** A 32-byte public key, kept as base58 text for logs and comparisons. */
export class Pubkey {
  readonly bytes: Uint8Array;
  constructor(v: string | Uint8Array) {
    this.bytes = typeof v === "string" ? b58decode(v) : Uint8Array.from(v);
    if (this.bytes.length !== 32) throw new Error(`public key must be 32 bytes, got ${this.bytes.length}`);
  }
  toString(): string { return b58encode(this.bytes); }
  equals(o: Pubkey): boolean { return this.bytes.every((x, i) => x === o.bytes[i]); }
}

/** noble's decoder throws exactly when 32 bytes are not a curve point; any other failure is rethrown. */
function onCurve(b: Uint8Array): boolean {
  try { ed25519.Point.fromBytes(b); return true; }
  catch (e) {
    if (e instanceof Error && /point|invalid|expected/i.test(e.message)) return false;
    throw e;
  }
}

const PDA_MARKER = new TextEncoder().encode("ProgramDerivedAddress");

export function findProgramAddress(seeds: Uint8Array[], program: Pubkey): [Pubkey, number] {
  for (let bump = 255; bump >= 0; bump--) {
    const h = sha256(concat(...seeds, Uint8Array.of(bump), program.bytes, PDA_MARKER));
    if (!onCurve(h)) return [new Pubkey(h), bump];
  }
  throw new Error("no program address found");
}

export function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

export const u8 = (n: number) => Uint8Array.of(n);
export function u64le(n: bigint): Uint8Array {
  if (n < 0n || n >= 1n << 64n) throw new Error(`u64 out of range: ${n}`);
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, n, true);
  return b;
}
export function u32le(n: number): Uint8Array {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n, true);
  return b;
}

function compactU16(n: number): Uint8Array {
  const out: number[] = [];
  for (;;) {
    let b = n & 0x7f; n >>= 7;
    if (n) b |= 0x80;
    out.push(b);
    if (!n) return Uint8Array.from(out);
  }
}

export interface AccountMeta { pubkey: Pubkey; isSigner: boolean; isWritable: boolean }
export interface Instruction { programId: Pubkey; keys: AccountMeta[]; data: Uint8Array }

export class Keypair {
  readonly publicKey: Pubkey;
  private constructor(private readonly secret: Uint8Array) { this.publicKey = new Pubkey(ed25519.getPublicKey(secret)); }
  /** The 64-byte array Solana CLI keypair files hold (secret seed then public key). */
  static fromSecretKey(sk: Uint8Array): Keypair {
    if (sk.length !== 64) throw new Error("keypair must be 64 bytes");
    const kp = new Keypair(sk.slice(0, 32));
    if (!kp.publicKey.equals(new Pubkey(sk.slice(32)))) throw new Error("keypair file's public key does not match its secret");
    return kp;
  }
  static generate(): Keypair { return new Keypair(ed25519.utils.randomSecretKey()); }
  sign(msg: Uint8Array): Uint8Array { return ed25519.sign(msg, this.secret); }
}

/** Serialize a legacy message: signers first (writable before read-only), then non-signers likewise. */
export function compileMessage(ixs: Instruction[], payer: Pubkey, recentBlockhash: string): { message: Uint8Array; signers: Pubkey[] } {
  const metas = new Map<string, { pubkey: Pubkey; isSigner: boolean; isWritable: boolean }>();
  const add = (m: AccountMeta) => {
    const k = m.pubkey.toString();
    const cur = metas.get(k);
    metas.set(k, { pubkey: m.pubkey, isSigner: (cur?.isSigner ?? false) || m.isSigner, isWritable: (cur?.isWritable ?? false) || m.isWritable });
  };
  add({ pubkey: payer, isSigner: true, isWritable: true });
  for (const ix of ixs) { ix.keys.forEach(add); add({ pubkey: ix.programId, isSigner: false, isWritable: false }); }
  const all = [...metas.values()];
  const payerKey = payer.toString();
  const rank = (m: { pubkey: Pubkey; isSigner: boolean; isWritable: boolean }) =>
    m.pubkey.toString() === payerKey ? 0 : m.isSigner ? (m.isWritable ? 1 : 2) : m.isWritable ? 3 : 4;
  all.sort((a, b) => rank(a) - rank(b));
  const index = new Map(all.map((m, i) => [m.pubkey.toString(), i]));
  const signers = all.filter((m) => m.isSigner);
  const header = Uint8Array.of(
    signers.length,
    signers.filter((m) => !m.isWritable).length,
    all.filter((m) => !m.isSigner && !m.isWritable).length,
  );
  const body = ixs.map((ix) => concat(
    u8(index.get(ix.programId.toString())!),
    compactU16(ix.keys.length),
    Uint8Array.from(ix.keys.map((k) => index.get(k.pubkey.toString())!)),
    compactU16(ix.data.length),
    ix.data,
  ));
  const message = concat(header, compactU16(all.length), ...all.map((m) => m.pubkey.bytes), b58decode(recentBlockhash), compactU16(ixs.length), ...body);
  return { message, signers: signers.map((m) => m.pubkey) };
}

export function signTransaction(ixs: Instruction[], payer: Keypair, others: Keypair[], recentBlockhash: string): Uint8Array {
  const { message, signers } = compileMessage(ixs, payer.publicKey, recentBlockhash);
  const byKey = new Map([payer, ...others].map((k) => [k.publicKey.toString(), k]));
  const sigs = signers.map((s) => {
    const k = byKey.get(s.toString());
    if (!k) throw new Error(`missing signer ${s}`);
    return k.sign(message);
  });
  return concat(compactU16(sigs.length), ...sigs, message);
}

export class Rpc {
  static readonly RETRIES = 6;
  /** First wait after a 429; doubled each time (0.5 s to 16 s). Tests set it to 0. */
  static backoffMs = 500;
  constructor(readonly url: string, private readonly timeoutMs = 30_000) {}

  async call<T>(method: string, params: unknown[]): Promise<T> {
    // A public RPC answers 429 when asked too fast. The request was not run, so asking again is safe (a signed
    // transaction sent twice is the same transaction).
    let res: Response;
    for (let attempt = 0; ; attempt++) {
      res = await fetch(this.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (res.status !== 429 || attempt >= Rpc.RETRIES) break;
      await new Promise((r) => setTimeout(r, Rpc.backoffMs * 2 ** attempt));
    }
    if (!res.ok) throw new Error(`${method}: HTTP ${res.status}`);
    const j = (await res.json()) as { result?: T; error?: { code: number; message: string; data?: unknown } };
    if (j.error) throw new Error(`${method}: ${j.error.message}${j.error.data ? " " + JSON.stringify(j.error.data).slice(0, 2_000) : ""}`);
    return j.result as T;
  }

  async blockhash(): Promise<string> {
    return (await this.call<{ value: { blockhash: string } }>("getLatestBlockhash", [{ commitment: "confirmed" }])).value.blockhash;
  }

  async account(key: Pubkey): Promise<{ owner: string; lamports: number; data: Uint8Array } | null> {
    const r = await this.call<{ value: { owner: string; lamports: number; data: [string, string] } | null }>("getAccountInfo", [key.toString(), { encoding: "base64", commitment: "confirmed" }]);
    return r.value && { owner: r.value.owner, lamports: r.value.lamports, data: Uint8Array.from(Buffer.from(r.value.data[0], "base64")) };
  }

  /** Send and wait for confirmation; returns the signature and the program logs. */
  async send(tx: Uint8Array, { simulateFirst = true, pollMs = 1_000, timeoutMs = 60_000 } = {}): Promise<{ signature: string; logs: string[] }> {
    const b64 = Buffer.from(tx).toString("base64");
    if (simulateFirst) {
      const sim = await this.call<{ value: { err: unknown; logs: string[] | null } }>("simulateTransaction", [b64, { encoding: "base64", commitment: "confirmed" }]);
      if (sim.value.err) throw new Error(`simulation failed: ${JSON.stringify(sim.value.err)}\n${(sim.value.logs ?? []).join("\n")}`);
    }
    const signature = await this.call<string>("sendTransaction", [b64, { encoding: "base64", preflightCommitment: "confirmed" }]);
    const until = Date.now() + timeoutMs;
    while (Date.now() < until) {
      const t = await this.call<{ meta: { err: unknown; logMessages: string[] } } | null>("getTransaction", [signature, { encoding: "json", commitment: "confirmed", maxSupportedTransactionVersion: 0 }]);
      if (t) {
        if (t.meta.err) throw new Error(`transaction ${signature} failed: ${JSON.stringify(t.meta.err)}\n${t.meta.logMessages.join("\n")}`);
        return { signature, logs: t.meta.logMessages };
      }
      await new Promise((r) => setTimeout(r, pollMs));
    }
    throw new Error(`transaction ${signature} not confirmed within ${timeoutMs} ms`);
  }
}
