// Deploy the TESTNET mock bills to Base Sepolia.
//   node scripts/tbill-deploy.mjs --key-file /path/to/key              # the USD bill (paid in USDC)
//   node scripts/tbill-deploy.mjs --key-file /path/to/key --ngn        # mock cNGN + the naira bill (paid in cNGN)
// The key file holds one funded Base Sepolia private key (0x...). It is read, never printed or logged.
// Then fund them (see contracts/README.md) and set the printed addresses in the environment.
import fs from "node:fs";
import { createRequire } from "node:module";
import { createPublicClient, createWalletClient, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { baseSepolia } from "viem/chains";

const require = createRequire(import.meta.url);
const solc = require("solc");
const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i > -1 ? process.argv[i + 1] : d; };
const flag = (n) => process.argv.includes(`--${n}`);
const keyFile = arg("key-file");
if (!keyFile) { console.error("Usage: node scripts/tbill-deploy.mjs --key-file <file> [--ngn] [--rate-bps 450] [--ngn-rate-bps 1800] [--ngn-per-usd 1500] [--rpc <url>]"); process.exit(1); }
const USDC = arg("usdc", "0x036CbD53842c5426634e7929541eC2318f3dCF7e"); // Circle's USDC on Base Sepolia
const rpc = arg("rpc", "https://sepolia.base.org");

const source = fs.readFileSync(new URL("../contracts/MockTBill.sol", import.meta.url), "utf8");
const out = JSON.parse(solc.compile(JSON.stringify({
  language: "Solidity", sources: { "MockTBill.sol": { content: source } },
  settings: { optimizer: { enabled: true, runs: 200 }, outputSelection: { "*": { "*": ["abi", "evm.bytecode.object"] } } },
})));
const errs = (out.errors ?? []).filter((e) => e.severity === "error");
if (errs.length) { console.error(errs.map((e) => e.formattedMessage).join("\n")); process.exit(1); }
const compiled = (name) => out.contracts["MockTBill.sol"][name];

const account = privateKeyToAccount(fs.readFileSync(keyFile, "utf8").trim());
const pub = createPublicClient({ chain: baseSepolia, transport: http(rpc) });
const wallet = createWalletClient({ account, chain: baseSepolia, transport: http(rpc) });
async function deploy(name, args) {
  const c = compiled(name);
  const hash = await wallet.deployContract({ abi: c.abi, bytecode: `0x${c.evm.bytecode.object}`, args });
  const r = await pub.waitForTransactionReceipt({ hash });
  return r.contractAddress;
}

if (!flag("ngn")) {
  const rate = BigInt(arg("rate-bps", "450"));
  const bill = await deploy("MockTBill", [USDC, rate, "Mock US Treasury Bill", "tTBILL"]);
  console.log(`USD bill: ${bill} (${rate} bps a year, paid in USDC ${USDC})`);
  console.log(`Set STOCKS_TBILL_CONTRACT=${bill}. Send Base Sepolia USDC to ${bill} as the redemption reserve.`);
} else {
  const ngnPerUsd = BigInt(Math.round(Number(arg("ngn-per-usd", "1500")) * 1e6));
  const rate = BigInt(arg("ngn-rate-bps", "1800"));
  const cngn = await deploy("MockCNGN", [USDC, ngnPerUsd]);
  const bill = await deploy("MockTBill", [cngn, rate, "Mock Nigerian Treasury Bill", "tNGNBILL"]);
  console.log(`Mock cNGN: ${cngn} (1 USDC = ${Number(ngnPerUsd) / 1e6} cNGN; owner can setRate and mint)`);
  console.log(`Naira bill: ${bill} (${rate} bps a year, paid in cNGN)`);
  console.log(`Set STOCKS_CNGN_CONTRACT=${cngn} and STOCKS_NGNBILL_CONTRACT=${bill}.`);
  console.log(`Reserves: send Base Sepolia USDC to ${cngn} (pays people who swap cNGN back), and mint cNGN to ${bill} (pays bill redemptions): the owner key can call mint(${bill}, amount) on ${cngn}.`);
}
