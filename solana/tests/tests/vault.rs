//! The vault program in LiteSVM against a mainnet snapshot of the Orca SOL/USDC Whirlpool.
#![allow(dead_code)]
//! Build first (`anchor build` in solana/), fetch fixtures (`tests/fetch-fixtures.sh`), then `cargo test` here.
use std::{fs, path::Path, str::FromStr};

use base64::Engine;
use borsh::{BorshDeserialize, BorshSerialize};
use litesvm::LiteSVM;
use sha2::{Digest, Sha256};
use solana_account::Account;
use solana_address::Address;
use solana_clock::Clock;
use solana_instruction::{AccountMeta, Instruction};
use solana_keypair::Keypair;
use solana_message::Message;
use solana_program_option::COption;
use solana_program_pack::Pack;
use solana_signer::Signer;
use solana_transaction::Transaction;
use spl_token_interface::state::{Account as TokenAccount, AccountState};

const PROGRAM: &str = "AfVgXnXhBR1n8XqtrxjLkuzZHvioJZJfBYjRAiwmQmw2";
const WHIRLPOOL: &str = "whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc";
const POOL: &str = "Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE";
const POOL_VAULT_A: &str = "EUuUbDcafPrmVTD5M6qoJAoyyNbihBhugADAxRMn5he9";
const POOL_VAULT_B: &str = "2WLWEuKDgkDUccTpbwYp1GToYktiSB1cXvreHUwiSUVP";
const WSOL: &str = "So11111111111111111111111111111111111111112";
const USDC: &str = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const TOKEN_PROGRAM: &str = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const SYSTEM_PROGRAM: &str = "11111111111111111111111111111111";
const SOL: u64 = 1_000_000_000;
const USD: u64 = 1_000_000;
const T0: i64 = 1_796_000_000; // a fixed start time, on an hour boundary + 0

fn a(s: &str) -> Address { Address::from_str(s).unwrap() }
fn disc(prefix: &str, name: &str) -> [u8; 8] {
    let h = Sha256::digest(format!("{prefix}:{name}").as_bytes());
    h[..8].try_into().unwrap()
}

// ---------- borsh mirrors of the program's types ----------
#[derive(BorshSerialize, BorshDeserialize, Clone, Debug, PartialEq)]
struct PriceFeed { account: [u8; 32], feed_id: [u8; 32], shard_id: u16 }
#[derive(BorshSerialize, BorshDeserialize, Clone, Debug, PartialEq)]
struct TokenLimit { mint: [u8; 32], max_per_trade: u64, max_per_day: u64, deposit_cap: u64, price_feed: Option<PriceFeed> }
#[derive(BorshSerialize, BorshDeserialize, Clone, Debug, PartialEq)]
struct Pair { mint_in: [u8; 32], mint_out: [u8; 32], pool: [u8; 32], min_price_num: u64, min_price_den: u64, max_dev_bps: u16 }
#[derive(BorshSerialize, BorshDeserialize, Clone, Debug, PartialEq)]
struct Policy { tokens: Vec<TokenLimit>, pairs: Vec<Pair>, max_trades_per_hour: u8, agent_can_freeze: bool, oracle_max_age_s: u16, oracle_max_conf_bps: u16 }
#[derive(BorshDeserialize, Debug)]
struct Usage { _hour: i64, _mints: [[u8; 32]; 4], _spent: [[u64; 25]; 4], _trades: u32 }
/// The vault account after its 8-byte discriminator.
#[derive(BorshDeserialize, Debug)]
struct VaultState {
    _creator: [u8; 32], _vault_id: u64, _bump: u8, _owner: [u8; 32], _proposed_owner: Option<[u8; 32]>, _agent: [u8; 32],
    _frozen: bool, seq: u64, _policy: Policy, _pending: Option<(Policy, i64)>, _usage: Usage, records: u64, record_head: [u8; 32],
}

#[derive(BorshDeserialize, Debug)]
struct Traded {
    vault: [u8; 32], seq: u64, receipt_hash: [u8; 32], pool: [u8; 32], mint_in: [u8; 32], mint_out: [u8; 32],
    amount_in: u64, amount_out: u64, min_out: u64, band_floor: u64, oracle_floor: u64,
}
#[derive(BorshDeserialize, Debug)]
struct Refused {
    vault: [u8; 32], seq: u64, receipt_hash: [u8; 32], reason: u8,
    mint_in: [u8; 32], mint_out: [u8; 32], amount_in: u64, min_out: u64,
}
#[derive(BorshDeserialize, Debug)]
struct Skipped { vault: [u8; 32], seq: u64, receipt_hash: [u8; 32], note: String }

// Refusal enum order in the program.
const FROZEN: u8 = 0;
const UNKNOWN_PAIR: u8 = 1;
const TRADE_CAP: u8 = 2;
const DAY_CAP: u8 = 3;
const RATE_LIMIT: u8 = 4;
const ORACLE_STALE: u8 = 7;
const ORACLE_CONF: u8 = 8;
const ORACLE_PRICE: u8 = 9;
const PYTH_RECEIVER: &str = "rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ";
const PYTH_PRICE_FEED_PROGRAM: &str = "pythWSnswVUd12oZpeFP8e9CVaEqJg25g1Vtc2biRsT";
const MEMO: &str = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";
/// The first 8 bytes of a call the program makes to itself to publish an event (Anchor's event tag, little-endian).
const EVENT_TAG: [u8; 8] = [0xe4, 0x45, 0xa5, 0x2e, 0x51, 0xcb, 0x9a, 0x1d];
const SOL_FEED: [u8; 32] = [0xef; 32];
const USDC_FEED: [u8; 32] = [0xea; 32];

fn policy() -> Policy {
    let (sol, usdc, pool) = (a(WSOL).to_bytes(), a(USDC).to_bytes(), a(POOL).to_bytes());
    Policy {
        tokens: vec![
            TokenLimit { mint: sol, max_per_trade: 2 * SOL, max_per_day: 5 * SOL, deposit_cap: 20 * SOL, price_feed: None },
            TokenLimit { mint: usdc, max_per_trade: 200 * USD, max_per_day: 500 * USD, deposit_cap: 1_000 * USD, price_feed: None },
        ],
        pairs: vec![
            // sell SOL for at least 60 USDC per SOL: micro-USDC per lamport = 60e6 / 1e9 = 6/100
            Pair { mint_in: sol, mint_out: usdc, pool, min_price_num: 6, min_price_den: 100, max_dev_bps: 0 },
            // buy SOL at no worse than 80 USDC per SOL: lamports per micro-USDC = 1e9 / 80e6 = 25/2
            Pair { mint_in: usdc, mint_out: sol, pool, min_price_num: 25, min_price_den: 2, max_dev_bps: 0 },
        ],
        max_trades_per_hour: 2,
        agent_can_freeze: false,
        oracle_max_age_s: 0,
        oracle_max_conf_bps: 0,
    }
}

struct Env {
    svm: LiteSVM,
    owner: Keypair,
    agent: Keypair,
    vault: Address,
    vault_sol: Address,
    vault_usdc: Address,
    owner_sol: Address,
    owner_usdc: Address,
    /// Price accounts passed with each swap: (SOL's, USDC's). None passes none.
    prices: Option<(Address, Address)>,
}

fn load_fixture(svm: &mut LiteSVM, key: &str) {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("fixtures").join(format!("{key}.json"));
    let j: serde_json::Value = serde_json::from_str(&fs::read_to_string(&path).unwrap_or_else(|_| panic!("missing {path:?}: run fetch-fixtures.sh"))).unwrap();
    let acc = &j["account"];
    let data = base64::engine::general_purpose::STANDARD.decode(acc["data"][0].as_str().unwrap()).unwrap();
    svm.set_account(a(key), Account {
        lamports: acc["lamports"].as_u64().unwrap(),
        data,
        owner: a(acc["owner"].as_str().unwrap()),
        executable: false,
        rent_epoch: 0,
    }).unwrap();
}

fn pda(seeds: &[&[u8]]) -> Address { Address::find_program_address(seeds, &a(PROGRAM)).0 }

fn tick_arrays(a_to_b: bool) -> [Address; 3] {
    let tick = i32::from_le_bytes(fs::read_to_string(Path::new(env!("CARGO_MANIFEST_DIR")).join("fixtures/snapshot.txt"))
        .ok().and_then(|s| s.split_whitespace().nth(1).map(|t| t.trim_end_matches(',').to_string()))
        .map(|t| t.parse::<i32>().unwrap()).unwrap().to_le_bytes());
    let span = 352;
    let start = tick.div_euclid(span) * span;
    let starts = if a_to_b { [start, start - span, start - 2 * span] } else { [start, start + span, start + 2 * span] };
    starts.map(|s| Address::find_program_address(&[b"tick_array", &a(POOL).to_bytes(), s.to_string().as_bytes()], &a(WHIRLPOOL)).0)
}

fn token_account(svm: &mut LiteSVM, key: Address, mint: Address, owner: Address, amount: u64) {
    let native = mint == a(WSOL);
    let rent = svm.minimum_balance_for_rent_exemption(TokenAccount::LEN);
    let mut data = vec![0u8; TokenAccount::LEN];
    TokenAccount {
        mint, owner, amount, delegate: COption::None, state: AccountState::Initialized,
        is_native: if native { COption::Some(rent) } else { COption::None }, delegated_amount: 0, close_authority: COption::None,
    }.pack_into_slice(&mut data);
    svm.set_account(key, Account { lamports: rent + if native { amount } else { 0 }, data, owner: a(TOKEN_PROGRAM), executable: false, rent_epoch: 0 }).unwrap();
}

fn balance(svm: &LiteSVM, key: &Address) -> u64 {
    TokenAccount::unpack(&svm.get_account(key).unwrap().data).unwrap().amount
}

fn set_time(svm: &mut LiteSVM, t: i64) {
    let mut c: Clock = svm.get_sysvar();
    c.unix_timestamp = t;
    c.slot += 1;
    svm.set_sysvar(&c);
    svm.expire_blockhash();
}

fn send(svm: &mut LiteSVM, payer: &Keypair, signers: &[&Keypair], ix: Instruction) -> Result<Vec<String>, String> {
    send_many(svm, payer, signers, &[ix])
}

fn send_many(svm: &mut LiteSVM, payer: &Keypair, signers: &[&Keypair], ixs: &[Instruction]) -> Result<Vec<String>, String> {
    let msg = Message::new(ixs, Some(&payer.pubkey()));
    let keys = msg.account_keys.clone();
    let tx = Transaction::new(signers, msg, svm.latest_blockhash());
    let r = svm.send_transaction(tx);
    svm.expire_blockhash();
    match r {
        Ok(m) => {
            // The record is read from the program's calls to itself (inner instructions), which no log limit touches.
            let inner = m.inner_instructions.iter().flatten().map(|i| &i.instruction)
                .filter(|c| keys[c.program_id_index as usize] == a(PROGRAM) && c.data.len() > 8 && c.data[..8] == EVENT_TAG)
                .map(|c| c.data[8..].to_vec());
            RECORD.with(|r| r.borrow_mut().extend(inner));
            Ok(m.logs)
        }
        Err(e) => Err(format!("{:?} | {}", e.err, e.meta.logs.join("\n"))),
    }
}

thread_local! {
    /// Every event of every successful transaction this test sent, in order, as logged.
    static RECORD: std::cell::RefCell<Vec<Vec<u8>>> = const { std::cell::RefCell::new(vec![]) };
}

/// Events our program emitted, as logged, read only from log lines produced while our program is the one
/// executing (Orca's own events share the log).
fn raw_events(logs: &[String]) -> Vec<Vec<u8>> {
    let mut stack: Vec<String> = vec![];
    let mut out = vec![];
    for l in logs {
        // Only the runtime's own lines move the stack; a program's text is "Program log: ..." or "Program data: ...".
        if let Some(rest) = l.strip_prefix("Program ").filter(|r| !r.starts_with("log: ") && !r.starts_with("data: ")) {
            let mut w = rest.split_whitespace();
            let (id, verb) = (w.next().unwrap_or(""), w.next().unwrap_or(""));
            if verb == "invoke" { stack.push(id.to_string()); continue; }
            if verb == "success" || verb == "failed:" { stack.pop(); continue; }
        }
        if stack.last().map(String::as_str) != Some(PROGRAM) { continue; }
        let Some(b) = l.strip_prefix("Program data: ") else { continue };
        out.push(base64::engine::general_purpose::STANDARD.decode(b).unwrap());
    }
    out
}

fn events<T: BorshDeserialize>(logs: &[String], name: &str) -> Vec<T> {
    let d = disc("event", name);
    raw_events(logs).iter().filter(|b| b.len() > 8 && b[..8] == d).map(|b| T::deserialize(&mut &b[8..]).unwrap()).collect()
}

/// The running hash a reader computes from the events it has seen.
fn fold(events: &[Vec<u8>]) -> [u8; 32] {
    let mut head = [0u8; 32];
    for (i, e) in events.iter().enumerate() {
        let mut h = Sha256::new();
        h.update(head); h.update((i as u64 + 1).to_le_bytes()); h.update(e);
        head = h.finalize().into();
    }
    head
}

fn vault_state(e: &Env) -> VaultState {
    VaultState::deserialize(&mut &e.svm.get_account(&e.vault).unwrap().data[8..]).unwrap()
}

fn ix(name: &str, args: Vec<u8>, mut accounts: Vec<AccountMeta>) -> Instruction {
    let mut data = disc("global", name).to_vec();
    data.extend(args);
    // Every instruction ends with the event authority and the program itself, for the event calls.
    accounts.push(AccountMeta::new_readonly(pda(&[b"__event_authority"]), false));
    accounts.push(AccountMeta::new_readonly(a(PROGRAM), false));
    Instruction { program_id: a(PROGRAM), accounts, data }
}

fn setup() -> Env { setup_with(policy()) }

fn setup_with(policy: Policy) -> Env {
    let so = Path::new(env!("CARGO_MANIFEST_DIR")).join("../target/deploy/sledgit_vault.so");
    let mut svm = LiteSVM::new();
    svm.add_program_from_file(a(PROGRAM), &so).unwrap_or_else(|_| panic!("missing {so:?}: run anchor build"));
    svm.add_program_from_file(a(WHIRLPOOL), Path::new(env!("CARGO_MANIFEST_DIR")).join("fixtures/whirlpool.so")).unwrap();
    for k in [POOL, POOL_VAULT_A, POOL_VAULT_B, USDC, WSOL, "2LecshUwdy9xi7meFgHtFJQNSKk4KdTrcpvaB56dP2NQ"] { load_fixture(&mut svm, k); }
    for t in tick_arrays(true).iter().chain(tick_arrays(false).iter()) { load_fixture(&mut svm, &t.to_string()); }
    set_time(&mut svm, T0);

    let owner = Keypair::new();
    let agent = Keypair::new();
    svm.airdrop(&owner.pubkey(), 100 * SOL).unwrap();
    svm.airdrop(&agent.pubkey(), SOL).unwrap();

    let vault_id: u64 = 1;
    let vault = pda(&[b"vault", &owner.pubkey().to_bytes(), &vault_id.to_le_bytes()]);
    let mut args = vault_id.to_le_bytes().to_vec();
    args.extend(agent.pubkey().to_bytes());
    args.extend(borsh::to_vec(&policy).unwrap());
    send(&mut svm, &owner, &[&owner], ix("initialize", args, vec![
        AccountMeta::new(owner.pubkey(), true), AccountMeta::new(vault, false), AccountMeta::new_readonly(a(SYSTEM_PROGRAM), false),
    ])).expect("initialize");

    let mut opened = vec![];
    for mint in [WSOL, USDC] {
        let vt = pda(&[b"token", &vault.to_bytes(), &a(mint).to_bytes()]);
        send(&mut svm, &owner, &[&owner], ix("open_token_account", vec![], vec![
            AccountMeta::new(owner.pubkey(), true), AccountMeta::new(vault, false), AccountMeta::new_readonly(a(mint), false),
            AccountMeta::new(vt, false), AccountMeta::new_readonly(a(TOKEN_PROGRAM), false), AccountMeta::new_readonly(a(SYSTEM_PROGRAM), false),
        ])).expect("open_token_account");
        opened.push(vt);
    }
    let (owner_sol, owner_usdc) = (Address::new_unique(), Address::new_unique());
    token_account(&mut svm, owner_sol, a(WSOL), owner.pubkey(), 30 * SOL);
    token_account(&mut svm, owner_usdc, a(USDC), owner.pubkey(), 0);
    let mut e = Env { svm, owner, agent, vault, vault_sol: opened[0], vault_usdc: opened[1], owner_sol, owner_usdc, prices: None };
    let (os, vs) = (e.owner_sol, e.vault_sol);
    deposit(&mut e, os, vs, 10 * SOL).expect("deposit");
    e
}

fn deposit(e: &mut Env, from: Address, to: Address, amount: u64) -> Result<Vec<String>, String> {
    let owner = e.owner.insecure_clone();
    send(&mut e.svm, &owner, &[&owner], ix("deposit", amount.to_le_bytes().to_vec(), vec![
        AccountMeta::new_readonly(owner.pubkey(), true), AccountMeta::new(e.vault, false),
        AccountMeta::new(from, false), AccountMeta::new(to, false), AccountMeta::new_readonly(a(TOKEN_PROGRAM), false),
    ]))
}

fn withdraw(e: &mut Env, signer: &Keypair, from: Address, to: Address, amount: u64) -> Result<Vec<String>, String> {
    send(&mut e.svm, signer, &[signer], ix("withdraw", amount.to_le_bytes().to_vec(), vec![
        AccountMeta::new_readonly(signer.pubkey(), true), AccountMeta::new(e.vault, false),
        AccountMeta::new(from, false), AccountMeta::new(to, false), AccountMeta::new_readonly(a(TOKEN_PROGRAM), false),
    ]))
}

fn swap_ix(e: &Env, signer: &Address, sell_sol: bool, amount_in: u64, min_out: u64, receipt: [u8; 32], pool: Address) -> Instruction {
    let (tin, tout) = if sell_sol { (e.vault_sol, e.vault_usdc) } else { (e.vault_usdc, e.vault_sol) };
    let t = tick_arrays(sell_sol); // pool mint A is wSOL, so selling SOL is a_to_b
    let oracle = Address::find_program_address(&[b"oracle", &a(POOL).to_bytes()], &a(WHIRLPOOL)).0;
    let mut args = amount_in.to_le_bytes().to_vec();
    args.extend(min_out.to_le_bytes());
    args.extend(receipt);
    ix("request_swap", args, vec![
        AccountMeta::new_readonly(*signer, true), AccountMeta::new(e.vault, false),
        AccountMeta::new(tin, false), AccountMeta::new(tout, false),
        AccountMeta::new(pool, false), AccountMeta::new(a(POOL_VAULT_A), false), AccountMeta::new(a(POOL_VAULT_B), false),
        AccountMeta::new(t[0], false), AccountMeta::new(t[1], false), AccountMeta::new(t[2], false), AccountMeta::new(oracle, false),
        AccountMeta::new_readonly(a(WHIRLPOOL), false), AccountMeta::new_readonly(a(TOKEN_PROGRAM), false),
        AccountMeta::new_readonly(a(if sell_sol { WSOL } else { USDC }), false), AccountMeta::new_readonly(a(if sell_sol { USDC } else { WSOL }), false),
        // An optional account that is left out is passed as the program's own id.
        AccountMeta::new_readonly(e.prices.map_or(a(PROGRAM), |(s, u)| if sell_sol { s } else { u }), false),
        AccountMeta::new_readonly(e.prices.map_or(a(PROGRAM), |(s, u)| if sell_sol { u } else { s }), false),
    ])
}

/// A Pyth `PriceUpdateV2` account as the receiver program writes it (134 bytes).
fn price_account(svm: &mut LiteSVM, key: Address, owner: &str, full: bool, feed: [u8; 32], price: i64, conf: u64, exponent: i32, publish_time: i64) {
    let mut d = vec![0u8; 134];
    d[..8].copy_from_slice(&disc("account", "PriceUpdateV2"));
    d[40] = full as u8;
    d[41..73].copy_from_slice(&feed);
    d[73..81].copy_from_slice(&price.to_le_bytes());
    d[81..89].copy_from_slice(&conf.to_le_bytes());
    d[89..93].copy_from_slice(&exponent.to_le_bytes());
    d[93..101].copy_from_slice(&publish_time.to_le_bytes());
    svm.set_account(key, Account { lamports: svm.minimum_balance_for_rent_exemption(134), data: d, owner: a(owner), executable: false, rent_epoch: 0 }).unwrap();
}

/// A vault whose two pairs must fill within 1% of the Pyth prices, with SOL at `sol_price` (8 decimals) and USDC at 1.
fn setup_priced(sol_price: i64) -> (Env, Address, Address) {
    let feed = |id: &[u8; 32]| Address::find_program_address(&[&0u16.to_le_bytes(), id], &a(PYTH_PRICE_FEED_PROGRAM)).0;
    let (ps, pu) = (feed(&SOL_FEED), feed(&USDC_FEED));
    let mut p = policy();
    p.tokens[0].price_feed = Some(PriceFeed { account: ps.to_bytes(), feed_id: SOL_FEED, shard_id: 0 });
    p.tokens[1].price_feed = Some(PriceFeed { account: pu.to_bytes(), feed_id: USDC_FEED, shard_id: 0 });
    for pair in p.pairs.iter_mut() { pair.max_dev_bps = 100; }
    p.oracle_max_age_s = 60;
    p.oracle_max_conf_bps = 100;
    let mut e = setup_with(p);
    price_account(&mut e.svm, ps, PYTH_RECEIVER, true, SOL_FEED, sol_price, sol_price as u64 / 1_000, -8, T0);
    price_account(&mut e.svm, pu, PYTH_RECEIVER, true, USDC_FEED, 100_000_000, 10_000, -8, T0);
    e.prices = Some((ps, pu));
    (e, ps, pu)
}

fn swap(e: &mut Env, sell_sol: bool, amount_in: u64, min_out: u64, receipt: [u8; 32]) -> Result<Vec<String>, String> {
    let agent = e.agent.insecure_clone();
    let i = swap_ix(e, &agent.pubkey(), sell_sol, amount_in, min_out, receipt, a(POOL));
    send(&mut e.svm, &agent, &[&agent], i)
}

fn owner_call(e: &mut Env, signer: &Keypair, name: &str, args: Vec<u8>) -> Result<Vec<String>, String> {
    send(&mut e.svm, signer, &[signer], ix(name, args, vec![AccountMeta::new_readonly(signer.pubkey(), true), AccountMeta::new(e.vault, false)]))
}

// ---------- tests ----------

#[test]
fn sells_and_buys_on_the_real_pool() {
    let mut e = setup();
    let logs = swap(&mut e, true, SOL, 0, [7; 32]).expect("sell 1 SOL");
    let t = &events::<Traded>(&logs, "TradeExecuted")[0];
    assert_eq!((t.seq, t.receipt_hash, t.amount_in), (1, [7; 32], SOL));
    assert_eq!(t.band_floor, 60 * USD, "band floor at 60 USDC per SOL");
    let px = t.amount_out as f64 / USD as f64;
    assert!(px > 60.0 && px < 90.0, "price {px} near the snapshot's ~$70.8");
    assert_eq!(balance(&e.svm, &e.vault_sol), 9 * SOL);
    assert_eq!(balance(&e.svm, &e.vault_usdc), t.amount_out);
    let cu: u64 = logs.iter().filter(|l| l.starts_with(&format!("Program {PROGRAM} consumed"))).filter_map(|l| l.split_whitespace().nth(3)?.parse().ok()).next().unwrap();
    assert!(cu < 200_000, "request_swap fits the default compute budget ({cu})");
    // The agent's client tests read this transaction's log: SLEDGIT_WRITE_FIXTURE=<file> records it again.
    if let Ok(path) = std::env::var("SLEDGIT_WRITE_FIXTURE") { fs::write(path, serde_json::to_string_pretty(&logs).unwrap() + "\n").unwrap(); }
    println!("sold 1 SOL for {px} USDC, {cu} compute units");
    if let Ok(path) = std::env::var("SLEDGIT_WRITE_LOGS") { fs::write(path, serde_json::to_string_pretty(&logs).unwrap()).unwrap(); }

    set_time(&mut e.svm, T0 + 10);
    let logs = swap(&mut e, false, 50 * USD, 0, [8; 32]).expect("buy with 50 USDC");
    let b = &events::<Traded>(&logs, "TradeExecuted")[0];
    assert_eq!((b.seq, b.amount_in), (2, 50 * USD));
    assert!(b.amount_out >= 50 * 25 * USD / 2, "at no worse than 80 USDC per SOL");
    println!("bought {} SOL for 50 USDC", b.amount_out as f64 / SOL as f64);
}

#[test]
fn refusals_are_recorded_and_move_nothing() {
    let mut e = setup();
    let logs = swap(&mut e, true, 3 * SOL, 0, [1; 32]).expect("over the trade cap is a refusal, not an error");
    let r = &events::<Refused>(&logs, "TradeRefused")[0];
    assert_eq!((r.reason, r.seq, r.amount_in), (TRADE_CAP, 1, 3 * SOL));
    assert_eq!(balance(&e.svm, &e.vault_sol), 10 * SOL);

    swap(&mut e, true, 2 * SOL, 0, [2; 32]).unwrap();
    set_time(&mut e.svm, T0 + 5);
    swap(&mut e, true, 2 * SOL, 0, [3; 32]).unwrap();
    set_time(&mut e.svm, T0 + 6);
    let logs = swap(&mut e, true, SOL / 10, 0, [4; 32]).unwrap();
    assert_eq!(events::<Refused>(&logs, "TradeRefused")[0].reason, RATE_LIMIT, "2 trades per clock hour");

    set_time(&mut e.svm, T0 + 3_600);
    let logs = swap(&mut e, true, 2 * SOL, 0, [5; 32]).unwrap();
    assert_eq!(events::<Refused>(&logs, "TradeRefused")[0].reason, DAY_CAP, "4 + 2 > 5 SOL in 24 h");
    let logs = swap(&mut e, true, SOL, 0, [6; 32]).unwrap();
    assert_eq!(events::<Traded>(&logs, "TradeExecuted").len(), 1, "4 + 1 = 5 SOL is allowed");

    set_time(&mut e.svm, T0 + 24 * 3_600);
    let logs = swap(&mut e, true, 2 * SOL, 0, [8; 32]).unwrap();
    assert_eq!(events::<Refused>(&logs, "TradeRefused")[0].reason, DAY_CAP, "the first hour's 4 SOL still counts 24 hours on");
    set_time(&mut e.svm, T0 + 25 * 3_600);
    let logs = swap(&mut e, true, 2 * SOL, 0, [9; 32]).unwrap();
    assert_eq!(events::<Traded>(&logs, "TradeExecuted").len(), 1, "the first hour's 4 SOL fell out of the window");
}

#[test]
fn unknown_direction_is_refused() {
    let mut e = setup();
    let mut p = policy();
    p.pairs.truncate(1); // sell SOL only
    let o = e.owner.insecure_clone();
    owner_call(&mut e, &o, "propose_policy", borsh::to_vec(&p).unwrap()).unwrap();
    set_time(&mut e.svm, T0 + 24 * 3_600);
    let anyone = Keypair::new();
    e.svm.airdrop(&anyone.pubkey(), SOL).unwrap();
    send(&mut e.svm, &anyone, &[&anyone], ix("apply_policy", vec![], vec![AccountMeta::new(e.vault, false)])).unwrap();
    swap(&mut e, true, SOL, 0, [1; 32]).unwrap();
    let logs = swap(&mut e, false, 10 * USD, 0, [2; 32]).unwrap();
    assert_eq!(events::<Refused>(&logs, "TradeRefused")[0].reason, UNKNOWN_PAIR);
}

#[test]
fn a_fill_below_the_band_reverts_everything() {
    let mut e = setup();
    // The agent's own min_out above the market: Orca refuses, the whole transaction reverts.
    assert!(swap(&mut e, true, SOL, 1_000 * USD, [1; 32]).is_err());
    assert_eq!(balance(&e.svm, &e.vault_sol), 10 * SOL);
    // A band above the market (sell SOL for at least 1,000 USDC): same.
    let mut p = policy();
    p.pairs[0].min_price_num = 1;
    p.pairs[0].min_price_den = 1;
    let o = e.owner.insecure_clone();
    owner_call(&mut e, &o, "propose_policy", borsh::to_vec(&p).unwrap()).unwrap();
    set_time(&mut e.svm, T0 + 24 * 3_600);
    let o = e.owner.insecure_clone();
    send(&mut e.svm, &o, &[&o], ix("apply_policy", vec![], vec![AccountMeta::new(e.vault, false)])).unwrap();
    assert!(swap(&mut e, true, SOL, 0, [2; 32]).is_err());
    assert_eq!(balance(&e.svm, &e.vault_sol), 10 * SOL);
}

#[test]
fn only_the_agent_trades_and_only_on_the_policy_pool() {
    let mut e = setup();
    let o = e.owner.insecure_clone();
    let i = swap_ix(&e, &o.pubkey(), true, SOL, 0, [1; 32], a(POOL));
    assert!(send(&mut e.svm, &o, &[&o], i).is_err(), "owner is not the agent");
    let agent = e.agent.insecure_clone();
    let i = swap_ix(&e, &agent.pubkey(), true, SOL, 0, [1; 32], a("2LecshUwdy9xi7meFgHtFJQNSKk4KdTrcpvaB56dP2NQ"));
    let err = send(&mut e.svm, &agent, &[&agent], i).unwrap_err();
    assert!(err.contains("BadPool") || err.contains("0x177b") || err.contains("Custom"), "{err}");
    assert_eq!(balance(&e.svm, &e.vault_sol), 10 * SOL);
}

#[test]
fn agent_cannot_swap_through_another_vaults_token_account() {
    let mut e = setup();
    // An attacker's token account (not the vault's PDA) as the output: the seeds check rejects it.
    let stranger = Address::new_unique();
    token_account(&mut e.svm, stranger, a(USDC), e.agent.pubkey(), 0);
    let agent = e.agent.insecure_clone();
    let mut i = swap_ix(&e, &agent.pubkey(), true, SOL, 0, [1; 32], a(POOL));
    i.accounts[3] = AccountMeta::new(stranger, false);
    assert!(send(&mut e.svm, &agent, &[&agent], i).is_err());
    assert_eq!(balance(&e.svm, &stranger), 0);
}

#[test]
fn only_the_owner_withdraws_and_only_to_itself() {
    let mut e = setup();
    let agent = e.agent.insecure_clone();
    let agent_sol = Address::new_unique();
    token_account(&mut e.svm, agent_sol, a(WSOL), agent.pubkey(), 0);
    let vs = e.vault_sol;
    assert!(withdraw(&mut e, &agent, vs, agent_sol, SOL).is_err(), "agent cannot withdraw");
    let o = e.owner.insecure_clone();
    assert!(withdraw(&mut e, &o, vs, agent_sol, SOL).is_err(), "owner cannot send to someone else");
    let os = e.owner_sol;
    withdraw(&mut e, &o, vs, os, 4 * SOL).unwrap();
    assert_eq!(balance(&e.svm, &e.vault_sol), 6 * SOL);
    assert_eq!(balance(&e.svm, &e.owner_sol), 24 * SOL);
}

#[test]
fn deposit_cap_holds() {
    let mut e = setup();
    let (os, vs) = (e.owner_sol, e.vault_sol);
    assert!(deposit(&mut e, os, vs, 10 * SOL + 1).is_err(), "10 + 10.000000001 > 20 SOL");
    deposit(&mut e, os, vs, 10 * SOL).unwrap();
}

#[test]
fn freeze_stops_trading_and_only_the_owner_unfreezes() {
    let mut e = setup();
    let agent = e.agent.insecure_clone();
    assert!(owner_call(&mut e, &agent, "freeze", vec![]).is_err(), "the agent may not freeze unless the policy says so");
    let mut e = setup_with(Policy { agent_can_freeze: true, ..policy() });
    let agent = e.agent.insecure_clone();
    owner_call(&mut e, &agent, "freeze", vec![]).expect("the agent may freeze when the policy allows it");
    let logs = swap(&mut e, true, SOL, 0, [1; 32]).unwrap();
    assert_eq!(events::<Refused>(&logs, "TradeRefused")[0].reason, FROZEN);
    assert!(owner_call(&mut e, &agent, "unfreeze", vec![]).is_err());
    let o = e.owner.insecure_clone();
    let (vs, os) = (e.vault_sol, e.owner_sol);
    withdraw(&mut e, &o, vs, os, SOL).expect("withdraw works while frozen");
    owner_call(&mut e, &o, "unfreeze", vec![]).unwrap();
    set_time(&mut e.svm, T0 + 1);
    let logs = swap(&mut e, true, SOL, 0, [2; 32]).unwrap();
    assert_eq!(events::<Traded>(&logs, "TradeExecuted").len(), 1);
}

#[test]
fn policy_waits_for_the_timelock() {
    let mut e = setup();
    let o = e.owner.insecure_clone();
    let mut p = policy();
    p.max_trades_per_hour = 1;
    let ag = e.agent.insecure_clone();
    assert!(owner_call(&mut e, &ag, "propose_policy", borsh::to_vec(&p).unwrap()).is_err(), "agent cannot propose");
    owner_call(&mut e, &o, "propose_policy", borsh::to_vec(&p).unwrap()).unwrap();
    set_time(&mut e.svm, T0 + 24 * 3_600 - 1);
    assert!(send(&mut e.svm, &o, &[&o], ix("apply_policy", vec![], vec![AccountMeta::new(e.vault, false)])).is_err(), "1 s early");
    set_time(&mut e.svm, T0 + 24 * 3_600);
    send(&mut e.svm, &o, &[&o], ix("apply_policy", vec![], vec![AccountMeta::new(e.vault, false)])).unwrap();
    swap(&mut e, true, SOL / 10, 0, [1; 32]).unwrap();
    set_time(&mut e.svm, T0 + 24 * 3_600 + 1);
    let logs = swap(&mut e, true, SOL / 10, 0, [2; 32]).unwrap();
    assert_eq!(events::<Refused>(&logs, "TradeRefused")[0].reason, RATE_LIMIT);
    // A bad policy never gets proposed.
    let mut bad = policy();
    bad.tokens[0].max_per_trade = 6 * SOL;
    assert!(owner_call(&mut e, &o, "propose_policy", borsh::to_vec(&bad).unwrap()).is_err());
}

#[test]
fn log_skip_records_a_hold() {
    let mut e = setup();
    let agent = e.agent.insecure_clone();
    let args = |note: &str| { let mut a = [5u8; 32].to_vec(); a.extend(borsh::to_vec(&note.to_string()).unwrap()); a };
    let logs = send(&mut e.svm, &agent, &[&agent], ix("log_skip", args("hold"), vec![
        AccountMeta::new_readonly(agent.pubkey(), true), AccountMeta::new(e.vault, false),
    ])).unwrap();
    let s = &events::<Skipped>(&logs, "HoldLogged")[0];
    assert_eq!((s.seq, s.receipt_hash, s.note.as_str()), (1, [5; 32], "hold"));
    assert!(send(&mut e.svm, &agent, &[&agent], ix("log_skip", args(&"x".repeat(281)), vec![
        AccountMeta::new_readonly(agent.pubkey(), true), AccountMeta::new(e.vault, false),
    ])).is_err(), "notes are capped at 280 bytes");
    let o = e.owner.insecure_clone();
    assert!(send(&mut e.svm, &o, &[&o], ix("log_skip", args("hold"), vec![
        AccountMeta::new_readonly(o.pubkey(), true), AccountMeta::new(e.vault, false),
    ])).is_err(), "only the agent logs decisions");
}

#[test]
fn ownership_moves_in_two_steps() {
    let mut e = setup();
    let o = e.owner.insecure_clone();
    let next = Keypair::new();
    e.svm.airdrop(&next.pubkey(), SOL).unwrap();
    let agent_key = e.agent.pubkey().to_bytes().to_vec();
    assert!(owner_call(&mut e, &o, "propose_owner", agent_key).is_err(), "agent can't be owner");
    owner_call(&mut e, &o, "propose_owner", next.pubkey().to_bytes().to_vec()).unwrap();
    let stranger = Keypair::new();
    e.svm.airdrop(&stranger.pubkey(), SOL).unwrap();
    assert!(send(&mut e.svm, &stranger, &[&stranger], ix("accept_owner", vec![], vec![
        AccountMeta::new_readonly(stranger.pubkey(), true), AccountMeta::new(e.vault, false)])).is_err());
    send(&mut e.svm, &next, &[&next], ix("accept_owner", vec![], vec![
        AccountMeta::new_readonly(next.pubkey(), true), AccountMeta::new(e.vault, false)])).unwrap();
    let (vs, os) = (e.vault_sol, e.owner_sol);
    assert!(withdraw(&mut e, &o, vs, os, SOL).is_err(), "the old owner is out");
    let next_sol = Address::new_unique();
    token_account(&mut e.svm, next_sol, a(WSOL), next.pubkey(), 0);
    withdraw(&mut e, &next, vs, next_sol, SOL).unwrap();
}

#[test]
fn agent_cannot_be_set_to_the_owner() {
    let mut e = setup();
    let o = e.owner.insecure_clone();
    assert!(owner_call(&mut e, &o, "set_agent", o.pubkey().to_bytes().to_vec()).is_err());
    let new_agent = Keypair::new();
    owner_call(&mut e, &o, "set_agent", new_agent.pubkey().to_bytes().to_vec()).unwrap();
    assert!(swap(&mut e, true, SOL, 0, [1; 32]).is_err(), "the old agent key is out");
}

#[test]
fn token_accounts_close_when_empty_but_the_vault_never_does() {
    let mut e = setup();
    let o = e.owner.insecure_clone();
    let close_ta = |e: &mut Env, signer: &Keypair, vt: Address| send(&mut e.svm, signer, &[signer], ix("close_token_account", vec![], vec![
        AccountMeta::new(signer.pubkey(), true), AccountMeta::new(e.vault, false), AccountMeta::new(vt, false),
        AccountMeta::new_readonly(a(TOKEN_PROGRAM), false)]));
    let (vs, vu, os) = (e.vault_sol, e.vault_usdc, e.owner_sol);
    assert!(close_ta(&mut e, &o, vs).is_err(), "a token account with a balance stays open");
    withdraw(&mut e, &o, vs, os, 10 * SOL).unwrap();
    let agent = e.agent.insecure_clone();
    assert!(close_ta(&mut e, &agent, vs).is_err(), "only the owner closes");
    close_ta(&mut e, &o, vs).unwrap();
    close_ta(&mut e, &o, vu).unwrap();
    assert!(send(&mut e.svm, &o, &[&o], ix("close_vault", vec![], vec![
        AccountMeta::new(o.pubkey(), true), AccountMeta::new(e.vault, false)])).is_err(), "there is no way to close a vault");
    assert!(vault_state(&e).records > 0, "the vault and its record are still there");
}

#[test]
fn every_event_is_in_the_running_hash() {
    let mut e = setup();
    let agent = e.agent.insecure_clone();
    swap(&mut e, true, SOL, 0, [1; 32]).unwrap();                 // a trade
    swap(&mut e, true, 3 * SOL, 0, [2; 32]).unwrap();             // a refusal
    let mut note = [3u8; 32].to_vec();
    note.extend(borsh::to_vec(&"hold".to_string()).unwrap());
    send(&mut e.svm, &agent, &[&agent], ix("log_skip", note, vec![
        AccountMeta::new_readonly(agent.pubkey(), true), AccountMeta::new(e.vault, false)])).unwrap();
    let o = e.owner.insecure_clone();
    let (vs, os) = (e.vault_sol, e.owner_sol);
    withdraw(&mut e, &o, vs, os, SOL).unwrap();
    owner_call(&mut e, &o, "freeze", vec![]).unwrap();
    owner_call(&mut e, &o, "unfreeze", vec![]).unwrap();

    let seen = RECORD.with(|r| r.borrow().clone());
    let v = vault_state(&e);
    assert_eq!(v.seq, 3, "three decisions");
    assert_eq!(v.records, seen.len() as u64, "created, two token accounts opened, deposit, trade, refusal, hold, withdraw, freeze, unfreeze");
    assert_eq!(v.records, 10);
    assert_eq!(v.record_head, fold(&seen), "a reader with every event reaches the head on chain");
    // A reader shown a log with the trade cut out does not.
    let mut hidden = seen.clone();
    hidden.remove(4);
    assert_ne!(v.record_head, fold(&hidden));
    // A failed transaction leaves the record as it was.
    assert!(swap(&mut e, true, SOL, u64::MAX, [4; 32]).is_err());
    assert_eq!(vault_state(&e).record_head, v.record_head);
}

#[test]
fn a_swap_fails_if_a_vault_token_account_carries_a_delegate_or_close_authority() {
    for which in 0..2 {
        let mut e = setup();
        let mut acc = e.svm.get_account(&e.vault_usdc).unwrap();
        let mut t = TokenAccount::unpack(&acc.data).unwrap();
        if which == 0 { t.delegate = COption::Some(e.agent.pubkey()); t.delegated_amount = u64::MAX; }
        else { t.close_authority = COption::Some(e.agent.pubkey()); }
        t.pack_into_slice(&mut acc.data);
        e.svm.set_account(e.vault_usdc, acc).unwrap();
        let err = swap(&mut e, true, SOL, 0, [1; 32]).unwrap_err();
        assert!(err.contains("TokenAccountChanged"), "{err}");
        assert_eq!(balance(&e.svm, &e.vault_sol), 10 * SOL, "nothing moved");
    }
}

// ---------- the price check (the snapshot pool trades at about 70.90 USDC per SOL) ----------

#[test]
fn a_fill_within_the_price_check_trades_and_the_event_carries_the_floor() {
    let (mut e, _, _) = setup_priced(7_090_000_000);
    let logs = swap(&mut e, true, SOL, 0, [1; 32]).unwrap();
    let t = &events::<Traded>(&logs, "TradeExecuted")[0];
    assert_eq!(t.oracle_floor, 70_191_000, "1 SOL at 70.90, less 1%");
    assert!(t.amount_out >= t.oracle_floor && t.oracle_floor > t.band_floor);
    set_time(&mut e.svm, T0 + 1);
    let logs = swap(&mut e, false, 50 * USD, 0, [2; 32]).unwrap();
    let t = &events::<Traded>(&logs, "TradeExecuted")[0];
    assert_eq!(t.oracle_floor, (50 * 1_000_000_000u64 * 100 / 7_090) * 9_900 / 10_000, "50 USDC at 70.90, less 1%");
    assert!(t.amount_out >= t.oracle_floor);
}

#[test]
fn a_fill_worse_than_the_price_check_reverts_but_a_better_one_trades() {
    // Pyth says 75: the pool pays about 5.5% less than that for SOL, which is outside 1%.
    let (mut e, _, _) = setup_priced(7_500_000_000);
    assert!(swap(&mut e, true, SOL, 0, [1; 32]).is_err(), "selling SOL below the price check fails");
    assert_eq!((balance(&e.svm, &e.vault_sol), balance(&e.svm, &e.vault_usdc)), (10 * SOL, 0), "nothing moved");
    assert_eq!(vault_state(&e).seq, 0);
    // The same pool is cheap for a buyer, so buying SOL is inside the check. Fund USDC from a 70.90 vault first.
    let (mut e, ps, pu) = setup_priced(7_090_000_000);
    swap(&mut e, true, SOL, 0, [1; 32]).unwrap();
    price_account(&mut e.svm, ps, PYTH_RECEIVER, true, SOL_FEED, 7_500_000_000, 7_500_000, -8, T0 + 1);
    set_time(&mut e.svm, T0 + 1);
    swap(&mut e, false, 50 * USD, 0, [2; 32]).expect("buying SOL under the Pyth price trades");
    // And at 66, buying is the side that fails.
    price_account(&mut e.svm, ps, PYTH_RECEIVER, true, SOL_FEED, 6_600_000_000, 6_600_000, -8, T0 + 3_600);
    price_account(&mut e.svm, pu, PYTH_RECEIVER, true, USDC_FEED, 100_000_000, 10_000, -8, T0 + 3_600);
    set_time(&mut e.svm, T0 + 3_600);
    let before = (balance(&e.svm, &e.vault_sol), balance(&e.svm, &e.vault_usdc));
    assert!(swap(&mut e, false, 10 * USD, 0, [3; 32]).is_err(), "buying SOL above the price check fails");
    assert_eq!((balance(&e.svm, &e.vault_sol), balance(&e.svm, &e.vault_usdc)), before);
}

#[test]
fn an_old_wide_or_negative_price_is_a_recorded_refusal() {
    let (mut e, ps, pu) = setup_priced(7_090_000_000);
    set_time(&mut e.svm, T0 + 61);
    let logs = swap(&mut e, true, SOL, 0, [1; 32]).unwrap();
    assert_eq!(events::<Refused>(&logs, "TradeRefused")[0].reason, ORACLE_STALE);
    // Only the output token's price is old.
    price_account(&mut e.svm, ps, PYTH_RECEIVER, true, SOL_FEED, 7_090_000_000, 7_090_000, -8, T0 + 61);
    let logs = swap(&mut e, true, SOL, 0, [2; 32]).unwrap();
    assert_eq!(events::<Refused>(&logs, "TradeRefused")[0].reason, ORACLE_STALE);
    price_account(&mut e.svm, pu, PYTH_RECEIVER, true, USDC_FEED, 100_000_000, 1_000_001, -8, T0 + 61);
    let logs = swap(&mut e, true, SOL, 0, [3; 32]).unwrap();
    assert_eq!(events::<Refused>(&logs, "TradeRefused")[0].reason, ORACLE_CONF, "confidence just over 1%");
    price_account(&mut e.svm, pu, PYTH_RECEIVER, true, USDC_FEED, -100_000_000, 0, -8, T0 + 61);
    let logs = swap(&mut e, true, SOL, 0, [4; 32]).unwrap();
    assert_eq!(events::<Refused>(&logs, "TradeRefused")[0].reason, ORACLE_PRICE);
    assert_eq!((balance(&e.svm, &e.vault_sol), vault_state(&e).seq), (10 * SOL, 4), "four refusals, nothing moved");
}

#[test]
fn the_agent_cannot_choose_the_price_account() {
    let (mut e, ps, pu) = setup_priced(7_090_000_000);
    // A look-alike account with a friendlier price, at another address.
    let fake = Address::new_unique();
    price_account(&mut e.svm, fake, PYTH_RECEIVER, true, SOL_FEED, 6_000_000_000, 0, -8, T0);
    e.prices = Some((fake, pu));
    assert!(swap(&mut e, true, SOL, 0, [1; 32]).unwrap_err().contains("BadPriceAccount"));
    e.prices = Some((pu, ps));
    assert!(swap(&mut e, true, SOL, 0, [1; 32]).unwrap_err().contains("BadPriceAccount"), "the two accounts swapped over");
    e.prices = None;
    assert!(swap(&mut e, true, SOL, 0, [1; 32]).unwrap_err().contains("BadPriceAccount"), "left out");
    e.prices = Some((ps, pu));
    // The policy's address, but not Pyth's account, not fully verified, or another feed.
    price_account(&mut e.svm, ps, SYSTEM_PROGRAM, true, SOL_FEED, 7_090_000_000, 0, -8, T0);
    assert!(swap(&mut e, true, SOL, 0, [1; 32]).unwrap_err().contains("BadPriceAccount"), "not owned by Pyth's receiver");
    price_account(&mut e.svm, ps, PYTH_RECEIVER, false, SOL_FEED, 7_090_000_000, 0, -8, T0);
    assert!(swap(&mut e, true, SOL, 0, [1; 32]).unwrap_err().contains("BadPriceAccount"), "not fully verified");
    price_account(&mut e.svm, ps, PYTH_RECEIVER, true, USDC_FEED, 7_090_000_000, 0, -8, T0);
    assert!(swap(&mut e, true, SOL, 0, [1; 32]).unwrap_err().contains("BadPriceAccount"), "another feed");
    assert_eq!((balance(&e.svm, &e.vault_sol), vault_state(&e).seq), (10 * SOL, 0));
    // A mint that is not the token account's mint is rejected too.
    price_account(&mut e.svm, ps, PYTH_RECEIVER, true, SOL_FEED, 7_090_000_000, 0, -8, T0);
    let agent = e.agent.insecure_clone();
    let mut i = swap_ix(&e, &agent.pubkey(), true, SOL, 0, [1; 32], a(POOL));
    i.accounts[13] = AccountMeta::new_readonly(a(USDC), false);
    assert!(send(&mut e.svm, &agent, &[&agent], i).is_err(), "wrong mint for the decimals");
    swap(&mut e, true, SOL, 0, [1; 32]).expect("and the right accounts trade");
}

// ---------- fixes from the review of 2 December ----------

#[test]
fn a_flooded_log_cannot_hide_a_trade() {
    let mut e = setup();
    let agent = e.agent.insecure_clone();
    // 45 memo instructions fill the 10 KB log before the vault writes a line.
    let mut ixs: Vec<Instruction> = (0..45).map(|_| Instruction { program_id: a(MEMO), accounts: vec![], data: vec![] }).collect();
    ixs.push(swap_ix(&e, &agent.pubkey(), true, 2 * SOL, 0, [9; 32], a(POOL)));
    let logs = send_many(&mut e.svm, &agent, &[&agent], &ixs).expect("the transaction succeeds");
    assert_eq!(raw_events(&logs).len(), 0, "the log has lost the trade");
    let seen = RECORD.with(|r| r.borrow().clone());
    let t = Traded::deserialize(&mut &seen.last().unwrap()[8..]).unwrap();
    assert_eq!((t.amount_in, t.receipt_hash), (2 * SOL, [9; 32]), "the program's call to itself still carries it");
    assert_eq!(vault_state(&e).record_head, fold(&seen), "and the record is complete");
}

#[test]
fn nobody_else_can_publish_an_event() {
    let mut e = setup();
    let agent = e.agent.insecure_clone();
    let mut data = EVENT_TAG.to_vec();
    data.extend(disc("event", "Withdrawn"));
    data.extend([0u8; 72]);
    let forged = Instruction { program_id: a(PROGRAM), accounts: vec![AccountMeta::new_readonly(pda(&[b"__event_authority"]), false)], data };
    assert!(send(&mut e.svm, &agent, &[&agent], forged).is_err(), "the event authority must sign, and only the program can");
}

#[test]
fn the_day_cap_cannot_be_spent_twice_inside_24_hours() {
    let mut p = policy();
    p.tokens[0].max_per_trade = 5 * SOL;
    let mut e = setup_with(p);
    let boundary = (T0.div_euclid(3_600) + 1) * 3_600;
    set_time(&mut e.svm, boundary - 1);
    swap(&mut e, true, 5 * SOL, 0, [1; 32]).unwrap();
    set_time(&mut e.svm, boundary + 23 * 3_600);
    let logs = swap(&mut e, true, 5 * SOL, 0, [2; 32]).unwrap();
    assert_eq!(events::<Refused>(&logs, "TradeRefused")[0].reason, DAY_CAP, "23 hours and a second later");
    set_time(&mut e.svm, boundary + 24 * 3_600);
    let logs = swap(&mut e, true, 5 * SOL, 0, [3; 32]).unwrap();
    assert_eq!(events::<Traded>(&logs, "TradeExecuted").len(), 1, "24 hours and a second later");
}

#[test]
fn a_new_owner_does_not_inherit_a_proposed_policy() {
    let mut e = setup();
    let o = e.owner.insecure_clone();
    let mut loose = policy();
    loose.tokens[0].max_per_trade = 5 * SOL;
    owner_call(&mut e, &o, "propose_policy", borsh::to_vec(&loose).unwrap()).unwrap();
    let next = Keypair::new();
    e.svm.airdrop(&next.pubkey(), SOL).unwrap();
    owner_call(&mut e, &o, "propose_owner", next.pubkey().to_bytes().to_vec()).unwrap();
    owner_call(&mut e, &next, "accept_owner", vec![]).unwrap();
    set_time(&mut e.svm, T0 + 24 * 3_600);
    let agent = e.agent.insecure_clone();
    assert!(send(&mut e.svm, &agent, &[&agent], ix("apply_policy", vec![], vec![AccountMeta::new(e.vault, false)])).is_err(), "nothing is pending");
    let logs = swap(&mut e, true, 3 * SOL, 0, [1; 32]).unwrap();
    assert_eq!(events::<Refused>(&logs, "TradeRefused")[0].reason, TRADE_CAP, "the old rules still apply");
}

#[test]
fn a_proposed_policy_expires_if_it_is_not_applied_within_a_day_of_ripening() {
    let mut e = setup();
    let o = e.owner.insecure_clone();
    let mut p = policy();
    p.max_trades_per_hour = 1;
    owner_call(&mut e, &o, "propose_policy", borsh::to_vec(&p).unwrap()).unwrap();
    set_time(&mut e.svm, T0 + 48 * 3_600);
    let err = send(&mut e.svm, &o, &[&o], ix("apply_policy", vec![], vec![AccountMeta::new(e.vault, false)])).unwrap_err();
    assert!(err.contains("PolicyExpired"), "{err}");
    owner_call(&mut e, &o, "propose_policy", borsh::to_vec(&p).unwrap()).expect("it can be proposed again");
    set_time(&mut e.svm, T0 + 96 * 3_600 - 1);
    send(&mut e.svm, &o, &[&o], ix("apply_policy", vec![], vec![AccountMeta::new(e.vault, false)])).expect("the last second of the window");
}

#[test]
fn a_price_account_must_be_pyths_feed_account() {
    // An ordinary price-update account (one its poster can rewrite) is not accepted by the policy at all.
    let mut p = policy();
    p.tokens[0].price_feed = Some(PriceFeed { account: Address::new_unique().to_bytes(), feed_id: SOL_FEED, shard_id: 0 });
    let owner = Keypair::new();
    let mut e = setup();
    e.svm.airdrop(&owner.pubkey(), SOL).unwrap();
    let vault = pda(&[b"vault", &owner.pubkey().to_bytes(), &7u64.to_le_bytes()]);
    let mut args = 7u64.to_le_bytes().to_vec();
    args.extend(e.agent.pubkey().to_bytes());
    args.extend(borsh::to_vec(&p).unwrap());
    let err = send(&mut e.svm, &owner, &[&owner], ix("initialize", args, vec![
        AccountMeta::new(owner.pubkey(), true), AccountMeta::new(vault, false), AccountMeta::new_readonly(a(SYSTEM_PROGRAM), false)])).unwrap_err();
    assert!(err.contains("BadPolicy"), "{err}");
}
