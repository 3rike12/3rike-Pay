// Deploy the TESTNET mock T-bill to Base Sepolia.
//   node scripts/tbill-deploy.mjs --key-file /path/to/key --rate-bps 450
// The key file holds one funded Base Sepolia private key (0x...). It is read, never printed or logged.
// Afterwards: send some Base Sepolia USDC (faucet.circle.com) to the printed contract address; that is the
// reserve redemptions are paid from. Then set STOCKS_VENUE=tbill and STOCKS_TBILL_CONTRACT=<address>.
import fs from "node:fs";
import { createRequire } from "node:module";
import { createPublicClient, createWalletClient, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { baseSepolia } from "viem/chains";

const require = createRequire(import.meta.url);
const solc = require("solc");
const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i > -1 ? process.argv[i + 1] : d; };
const keyFile = arg("key-file");
if (!keyFile) { console.error("Usage: node scripts/tbill-deploy.mjs --key-file <file> [--rate-bps 450] [--rpc <url>]"); process.exit(1); }
const USDC = arg("usdc", "0x036CbD53842c5426634e7929541eC2318f3dCF7e"); // Circle's USDC on Base Sepolia
const rateBps = BigInt(arg("rate-bps", "450"));
const rpc = arg("rpc", "https://sepolia.base.org");

const source = fs.readFileSync(new URL("../contracts/MockTBill.sol", import.meta.url), "utf8");
const out = JSON.parse(solc.compile(JSON.stringify({
  language: "Solidity", sources: { "MockTBill.sol": { content: source } },
  settings: { optimizer: { enabled: true, runs: 200 }, outputSelection: { "*": { "*": ["abi", "evm.bytecode.object"] } } },
})));
const errs = (out.errors ?? []).filter((e) => e.severity === "error");
if (errs.length) { console.error(errs.map((e) => e.formattedMessage).join("\n")); process.exit(1); }
const c = out.contracts["MockTBill.sol"].MockTBill;

const account = privateKeyToAccount(fs.readFileSync(keyFile, "utf8").trim());
const pub = createPublicClient({ chain: baseSepolia, transport: http(rpc) });
const wallet = createWalletClient({ account, chain: baseSepolia, transport: http(rpc) });
const hash = await wallet.deployContract({ abi: c.abi, bytecode: `0x${c.evm.bytecode.object}`, args: [USDC, rateBps] });
const receipt = await pub.waitForTransactionReceipt({ hash });
console.log(`Deployed MockTBill at ${receipt.contractAddress} (tx ${hash}), ${rateBps} bps a year, USDC ${USDC}`);
console.log("Next: send Base Sepolia USDC to that address as the redemption reserve, and the treasury wallet needs USDC to buy with.");
