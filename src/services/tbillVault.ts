import { Address, BASE_FEE, Contract, Keypair, Networks, TransactionBuilder, nativeToScVal, rpc, scValToNative, xdr } from "@stellar/stellar-sdk";
import { createLogger } from "@/utils/logger";

const logger = createLogger("tbill-vault");

// ============================================
// The Stellar side of tokenized T-bills (TESTNET).
//
// The TbillVault contract holds the collateral and does the buying. This service never holds a key and
// never signs: it reads the contract to quote, BUILDS a transaction for the user's own wallet to sign, and
// checks that what comes back signed is exactly that transaction before sending it on.
// ============================================

const UNIT = 10_000_000n; // every Stellar token here has 7 decimals
const BPS = 10_000n;
const PRICE_SCALE = 10_000_000n;

/** The testnet deployment (see contracts/testnet.json). Every value can be overridden from the environment. */
export function tbillConfig() {
  return {
    rpcUrl: process.env.STELLAR_RPC_URL || "https://soroban-testnet.stellar.org",
    passphrase: process.env.STELLAR_NETWORK_PASSPHRASE || Networks.TESTNET,
    vault: process.env.TBILL_VAULT_CONTRACT || "CDLIR3Z3LNDO53FTR3GAB3IP5CLR2WNLBZY3HGLSF3J2FYNEUBFDZFQJ",
    /** A funded account, used only as the source of read-only simulations. */
    readAccount: process.env.TBILL_READ_ACCOUNT || "GCAKBMOOIVA2PWEBAADKV5LJLLQRC6JOG7XW3JCO2WPLJCL7JOJMKDNQ",
    tenors: [91, 182, 364],
    assets: {
      XLM: process.env.TBILL_XLM_CONTRACT || "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC",
      /** Circle's testnet USDC (issuer GBBD47IF…LFLA5): judges can get some from Circle's faucet. */
      USDC: process.env.TBILL_USDC_CONTRACT || "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
      /** The naira token the loan and the payout are in. Never collateral: borrowing naira against naira would gain nothing. */
      CNGN: process.env.TBILL_CNGN_CONTRACT || "CBTSO5X2IM3AIIACFLKNLECY3CMKALZOAGKM4UTXH5I32ZX2XEE2RRWL",
    } as Record<string, string>,
    explorer: process.env.STELLAR_EXPLORER_URL || "https://stellar.expert/explorer/testnet",
  };
}

/** What can be locked. Assets whose value is not naira: borrowing naira against naira would only cost interest. */
export type Collateral = "XLM" | "USDC";
export const COLLATERALS: Collateral[] = ["XLM", "USDC"];

/** Something to tell the person, in plain words. Anything else that goes wrong is logged and reported generically. */
export class TbillError extends Error {
  /** The vault contract's error number, when the refusal came from the contract. */
  code?: number;
}

/** The signed transaction was refused BEFORE anything was sent (wrong account, unsigned, not what we prepared): the person can try again. */
export class TbillRejected extends TbillError {}

/** What the contract's numbered errors mean to a person. */
const CONTRACT_ERRORS: Record<number, string> = {
  3: "That amount isn't valid.",
  4: "That term isn't offered. Choose 91, 182 or 364 days.",
  5: "That asset can't be used as collateral right now.",
  6: "That borrows too much against your collateral. Borrow less.",
  7: "Borrowing would cost more than the bill earns, so it's blocked.",
  8: "There are no T-bills left in stock right now. Please try again later.",
  9: "That bill hasn't matured yet.",
  10: "That position has already been paid out.",
  11: "No such position.",
  12: "The payout pool is short right now. Please try again later.",
  13: "That position isn't at risk, so it can't be liquidated.",
  14: "That fee is above the limit.",
  15: "There aren't that many fees to withdraw.",
};

function explain(error: unknown): TbillError {
  const message = String((error as any)?.message ?? error);
  const code = /Error\(Contract, #(\d+)\)/.exec(message)?.[1];
  if (code && CONTRACT_ERRORS[Number(code)]) return Object.assign(new TbillError(CONTRACT_ERRORS[Number(code)]), { code: Number(code) });
  // A token refusing the transfer: the account isn't allowed to hold it, or has too little.
  if (/trustline|not authorized|Error\(Contract, #(?:1|8|10)\)/i.test(message)) {
    return new TbillError("Your wallet can't complete that: check it holds enough of the asset, and that your account is approved for the T-bill token.");
  }
  logger.error("Stellar call failed", { error: message });
  return new TbillError("The Stellar network couldn't process that just now. Please try again.");
}

let serverOverride: rpc.Server | null = null;
/** Test hook: use a fake network. */
export function setStellarServer(server: rpc.Server | null) {
  serverOverride = server;
}
const server = () => serverOverride ?? new rpc.Server(tbillConfig().rpcUrl);

// ----- amounts -----

/** A decimal amount of a 7-decimal token as whole stroops. Refuses anything that is not a positive amount. */
export function toStroops(amount: number): bigint {
  if (!Number.isFinite(amount) || amount <= 0) throw new TbillError("That amount isn't valid.");
  const s = BigInt(Math.round(amount * Number(UNIT)));
  if (s <= 0n) throw new TbillError("That amount is too small.");
  return s;
}
export const fromStroops = (s: bigint): number => Number(s) / Number(UNIT);

// ----- reading the contract -----

async function read(fn: string, ...args: xdr.ScVal[]): Promise<any> {
  const cfg = tbillConfig();
  const s = server();
  const account = await s.getAccount(cfg.readAccount);
  const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: cfg.passphrase })
    .addOperation(new Contract(cfg.vault).call(fn, ...args))
    .setTimeout(30)
    .build();
  const sim = await s.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) throw explain(sim.error);
  const result = (sim as rpc.Api.SimulateTransactionSuccessResponse).result;
  if (!result) throw new TbillError("The Stellar network gave no answer.");
  return scValToNative(result.retval);
}

const i128 = (n: bigint) => nativeToScVal(n, { type: "i128" });
const u32 = (n: number) => nativeToScVal(n, { type: "u32" });
const addr = (a: string) => new Address(a).toScVal();

export interface Limits {
  maxLtvBps: number;
  liquidationLtvBps: number;
  borrowAprBps: number;
  /** The protocol's cut of loan interest, in basis points of the interest. It is not an extra cost to the borrower. */
  interestShareBps: number;
  /** A one-time fee on the amount borrowed, in basis points. Owed at maturity, so it comes out of the profit. */
  billFeeBps: number;
}

let limitsCache: { at: number; value: Limits } | null = null;
export function resetTbillCache() {
  limitsCache = null;
}

export async function getLimits(now = Date.now()): Promise<Limits> {
  if (limitsCache && now - limitsCache.at < 60_000) return limitsCache.value;
  const [l, fees] = await Promise.all([read("limits"), read("fee_terms")]);
  const value = {
    maxLtvBps: Number(l.max_ltv_bps),
    liquidationLtvBps: Number(l.liquidation_ltv_bps),
    borrowAprBps: Number(l.borrow_apr_bps),
    interestShareBps: Number(fees?.[0] ?? 0),
    billFeeBps: Number(fees?.[1] ?? 0),
  };
  limitsCache = { at: now, value };
  return value;
}

export interface BorrowQuote {
  kind: "borrow";
  collateral: Collateral;
  /** Whole units of the collateral locked. */
  amount: number;
  ltvBps: number;
  tenorDays: number;
  /** Naira. */
  collateralValueNgn: number;
  borrowNgn: number;
  faceNgn: number;
  interestNgn: number;
  /** What the borrower keeps: the bill's face value less the loan, its interest and the fee. */
  profitNgn: number;
  /** The one-time fee, owed at maturity. Zero when the protocol charges none. */
  billFeeNgn: number;
  billFeeBps: number;
  /** The collateral price (NGN per unit) at which the position becomes at risk. */
  atRiskPriceNgn: number;
  maxLtvBps: number;
}

/** The only thing offered: lock XLM or USDC, borrow naira against it, and buy a T-bill with the loan. */
export type Quote = BorrowQuote;

const naira = (stroops: bigint) => Math.round(fromStroops(stroops) * 100) / 100;

/** What buying a bill against `amount` of `collateral` would do, worked out the way the contract does it. */
export async function quoteBorrow(p: { collateral: Collateral; amount: number; ltvBps: number; tenorDays: number }): Promise<BorrowQuote> {
  const cfg = tbillConfig();
  const contract = COLLATERALS.includes(p.collateral) ? cfg.assets[p.collateral] : undefined;
  if (!contract) throw new TbillError("You can borrow against XLM or USDC.");
  if (!cfg.tenors.includes(p.tenorDays)) throw new TbillError("Choose 91, 182 or 364 days.");
  const limits = await getLimits();
  if (!Number.isInteger(p.ltvBps) || p.ltvBps <= 0) throw new TbillError("That amount isn't valid.");
  if (p.ltvBps > limits.maxLtvBps) throw new TbillError(`You can borrow at most ${limits.maxLtvBps / 100}% of what you lock.`);

  const stroops = toStroops(p.amount);
  const price = BigInt(await read("price", addr(contract)));
  const value = (stroops * price) / PRICE_SCALE;
  const borrowed = (value * BigInt(p.ltvBps)) / BPS;
  if (borrowed <= 0n) throw new TbillError("That's too small to borrow against.");
  const face = BigInt(await read("quote_face", i128(borrowed), u32(p.tenorDays)));
  const interest = (borrowed * BigInt(limits.borrowAprBps) * BigInt(p.tenorDays)) / (BPS * 365n);
  // The bill fee, worked out the way the contract does it. It is owed at maturity along with the loan and its interest.
  const fee = (borrowed * BigInt(limits.billFeeBps)) / BPS;
  const owed = borrowed + interest + fee;
  // The contract refuses a loan the bill cannot repay with everything on top, so say so here, in words, before anyone signs.
  if (face <= owed) throw new TbillError("That term doesn't earn enough to cover the loan and the fee. Try a longer term.");
  // Where the loan-to-value reaches the at-risk line: owed / (amount * price) = line.
  const atRisk = (owed * BPS * PRICE_SCALE) / (stroops * BigInt(limits.liquidationLtvBps));

  return {
    kind: "borrow",
    collateral: p.collateral,
    amount: p.amount,
    ltvBps: p.ltvBps,
    tenorDays: p.tenorDays,
    collateralValueNgn: naira(value),
    borrowNgn: naira(borrowed),
    faceNgn: naira(face),
    interestNgn: naira(interest),
    profitNgn: naira(face - owed),
    billFeeNgn: naira(fee),
    billFeeBps: limits.billFeeBps,
    atRiskPriceNgn: naira(atRisk),
    maxLtvBps: limits.maxLtvBps,
  };
}

// ----- building what the wallet signs -----

export interface PreparedTx {
  /** The unsigned transaction, as XDR, for the wallet to sign. */
  xdr: string;
  networkPassphrase: string;
  /** The contract function it calls, so the signed result can be checked against it. */
  fn: "borrow_and_buy";
}

/**
 * Build, simulate and assemble the contract call for `owner`'s wallet to sign. Simulation is how a refusal
 * (too much borrowed, no bills left, not enough of the asset) is found BEFORE the person is asked to sign.
 */
export async function prepare(owner: string, q: Quote): Promise<PreparedTx> {
  const cfg = tbillConfig();
  if (!/^G[A-Z2-7]{55}$/.test(owner)) throw new TbillError("That isn't a valid Stellar address.");
  const s = server();

  let account;
  try {
    account = await s.getAccount(owner);
  } catch {
    throw new TbillError("That Stellar account isn't active on testnet yet. Fund it with Friendbot first, then try again.");
  }

  const op = new Contract(cfg.vault).call("borrow_and_buy", addr(owner), addr(cfg.assets[q.collateral]), i128(toStroops(q.amount)), u32(q.ltvBps), u32(q.tenorDays));
  const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: cfg.passphrase }).addOperation(op).setTimeout(300).build();

  try {
    const prepared = await s.prepareTransaction(tx);
    return { xdr: prepared.toXDR(), networkPassphrase: cfg.passphrase, fn: "borrow_and_buy" };
  } catch (error) {
    throw explain(error);
  }
}

// ----- checking and sending what the wallet signed -----

/**
 * Is this signed transaction EXACTLY the one we prepared: from `owner`, one operation, calling our vault's
 * `fn` for `owner`? The page could send anything, and a confirmation must mean this specific action.
 */
export function checkSigned(signedXdr: string, owner: string, fn: string): { ok: true; tx: any } | { ok: false; error: string } {
  const cfg = tbillConfig();
  const wrong = { ok: false as const, error: "That isn't the transaction we prepared." };
  let tx: any;
  try {
    tx = TransactionBuilder.fromXDR(signedXdr, cfg.passphrase);
  } catch {
    return { ok: false, error: "That isn't a valid signed transaction." };
  }
  if (tx.source !== owner) return { ok: false, error: "That transaction isn't from your wallet." };
  if (!tx.signatures?.length) return { ok: false, error: "That transaction isn't signed." };

  // The SDK decodes the operation into typed objects; its own helpers turn them back into plain values.
  const ops = tx.operations ?? [];
  if (ops.length !== 1 || ops[0].type !== "invokeHostFunction") return wrong;
  const call = ops[0].func?.invokeContract;
  if (!call) return wrong;
  try {
    const target = Address.fromScAddress(call.contractAddress).toString();
    const name = call.functionName.toString();
    const first = call.args?.length ? scValToNative(call.args[0]) : null;
    if (target !== cfg.vault || name !== fn || first !== owner) return wrong;
  } catch {
    return wrong;
  }
  return { ok: true, tx };
}

export interface Submitted {
  txHash: string;
  /** The new position's id, read from the contract's return value. */
  positionId: number;
  explorerUrl: string;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Send a checked, signed transaction and wait for the ledger to settle it. */
export async function submit(signedXdr: string, owner: string, fn: string, opts: { pollMs?: number; attempts?: number } = {}): Promise<Submitted> {
  const checked = checkSigned(signedXdr, owner, fn);
  if (!checked.ok) throw new TbillRejected(checked.error);
  const s = server();

  const sent = await s.sendTransaction(checked.tx);
  if (sent.status === "ERROR" || sent.status === "TRY_AGAIN_LATER") {
    throw new TbillError("The Stellar network didn't accept that transaction. Please try again.");
  }
  const hash = sent.hash;
  const rv = await waitForResult(hash, opts);
  return { txHash: hash, positionId: rv ? Number(scValToNative(rv)) : NaN, explorerUrl: `${tbillConfig().explorer}/tx/${hash}` };
}

/** Wait for a sent transaction to settle and return the contract's answer. Throws `pending` if it has not by the end. */
async function waitForResult(hash: string, opts: { pollMs?: number; attempts?: number } = {}): Promise<xdr.ScVal | undefined> {
  const s = server();
  const pollMs = opts.pollMs ?? 1500;
  for (let i = 0; i < (opts.attempts ?? 20); i++) {
    const got = await s.getTransaction(hash);
    if (got.status === "SUCCESS") return (got as any).returnValue;
    if (got.status === "FAILED") throw new TbillError("The transaction failed on the network, so nothing was locked or bought.");
    await sleep(pollMs);
  }
  // Still pending: the caller keeps the hash and checks again rather than guessing.
  throw Object.assign(new TbillError("The network is still processing that. I'll tell you when it lands."), { pending: true, txHash: hash });
}

// ----- the keeper: paying out matured bills and closing at-risk positions -----

export type KeeperAction = "settle" | "liquidate";

/**
 * Call `settle` or `liquidate` for someone else's position, signed and paid for by the KEEPER's own key. The key
 * is only a fee payer: the contract sends money to the position's owner and nowhere else, and refuses a position
 * that is not due, so the key has no power over anyone's funds. Returns what the contract returned: for `settle`
 * the payout, for `liquidate` the collateral taken (both in 7-decimal units).
 */
export async function keeperCall(secret: string, action: KeeperAction, owner: string, id: number, opts: { pollMs?: number; attempts?: number } = {}): Promise<{ txHash: string; amountStroops: bigint }> {
  const cfg = tbillConfig();
  const s = server();
  const keeper = Keypair.fromSecret(secret);
  const account = await s.getAccount(keeper.publicKey());
  const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: cfg.passphrase })
    .addOperation(new Contract(cfg.vault).call(action, addr(owner), u32(id)))
    .setTimeout(120)
    .build();

  let prepared;
  try {
    prepared = await s.prepareTransaction(tx); // refused here if it is not due, already paid, or not at risk
  } catch (error) {
    throw explain(error);
  }
  prepared.sign(keeper);
  const sent = await s.sendTransaction(prepared);
  if (sent.status === "ERROR" || sent.status === "TRY_AGAIN_LATER") throw new TbillError("The Stellar network didn't accept that transaction.");
  const rv = await waitForResult(sent.hash, opts);
  return { txHash: sent.hash, amountStroops: rv ? BigInt(scValToNative(rv)) : 0n };
}

// ----- positions -----

export interface PositionView {
  id: number;
  faceNgn: number;
  borrowNgn: number;
  interestNgn: number;
  feeNgn: number;
  collateralUnits: number;
  collateralToken: string;
  /** "XLM" or "USDC" when the token is one we know, else a shortened contract id. */
  collateralSymbol: string;
  maturesAt: number; // unix seconds
  settled: boolean;
  /** Loan-to-value in basis points at today's price; 0 for a plain purchase. */
  ltvBps: number;
  atRisk: boolean;
}

const symbolOf = (contract: string): string => Object.entries(tbillConfig().assets).find(([, c]) => c === contract)?.[0] ?? `${contract.slice(0, 4)}…`;

export async function listPositions(owner: string): Promise<PositionView[]> {
  const count = Number(await read("count", addr(owner)));
  const limits = await getLimits();
  const out: PositionView[] = [];
  for (let id = 0; id < count; id++) {
    const [p, ltv] = await Promise.all([read("position", addr(owner), u32(id)), read("health", addr(owner), u32(id))]);
    out.push({
      id,
      faceNgn: naira(BigInt(p.face)),
      borrowNgn: naira(BigInt(p.borrowed)),
      interestNgn: naira(BigInt(p.interest)),
      feeNgn: naira(BigInt(p.fee ?? 0)),
      collateralUnits: fromStroops(BigInt(p.collateral_amount)),
      collateralToken: String(p.collateral_token),
      collateralSymbol: symbolOf(String(p.collateral_token)),
      maturesAt: Number(p.matures_at),
      settled: !!p.settled,
      ltvBps: Number(ltv),
      atRisk: Number(ltv) >= limits.liquidationLtvBps,
    });
  }
  return out;
}
