#!/usr/bin/env node
// Pins the SHA-256 of the served agent card on chain, so the Concordium Agent Registry accepts the badge.
// Run it on the server that holds the owner account's key file (the verifier's private.export). The key is read from
// the file, used to sign one transaction, and never printed.
//
//   npm install --no-save @concordium/web-sdk @grpc/grpc-js     (once, in this folder)
//   node scripts/concordium-pin-card.mjs                         # dry run: checks everything, sends nothing
//   node scripts/concordium-pin-card.mjs --send                  # sends the transaction (a small fee in CCD from the owner account)
//
// Options (or environment): --key-file / CONCORDIUM_KEY_FILE, --badge / CONCORDIUM_AGENT_BADGE, --card-url, --registry.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};

const keyFile = opt("key-file", process.env.CONCORDIUM_KEY_FILE || "/etc/3rike/concordium/private.export");
const badge = opt("badge", process.env.CONCORDIUM_AGENT_BADGE || "JyP9Yd9oX5YxUojmsbb9K");
const cardUrl = opt("card-url", "https://api-pay.3rike.com/agent-card.json");
const registry = opt("registry", "https://agent-registry-mcp.concordium.com").replace(/\/$/, "");
const nodeHost = opt("node", "grpc.testnet.concordium.com");
const nodePort = Number(opt("node-port", "20000"));
const send = flag("send");

const fail = (msg) => {
  console.error(`Error: ${msg}`);
  process.exit(1);
};

async function main() {
  // 1. The served card: refuse anything that is not the real card (an error page, a card without the badge block).
  const res = await fetch(cardUrl);
  const bytes = Buffer.from(await res.arrayBuffer());
  if (!res.ok) fail(`the card URL answered HTTP ${res.status}. Wait for the deploy to finish and run this again.`);
  let card;
  try {
    card = JSON.parse(bytes.toString("utf8"));
  } catch {
    fail("the card URL did not return JSON (an error page?). Nothing was changed.");
  }
  if (!card?.capabilities?.extensions?.length) fail("the served card has no badge block yet. Set CONCORDIUM_AGENT_BADGE, redeploy, and run this again.");
  const hash = createHash("sha256").update(bytes).digest("hex");
  console.log(`Card:  ${cardUrl}  (${bytes.length} bytes)`);
  console.log(`Hash:  ${hash}`);

  // 2. The registry builds the call for this badge and hash.
  const built = await (await fetch(`${registry}/v1/build-set-agent-uri/${encodeURIComponent(badge)}?metadata_hash_hex=${hash}`)).json();
  if (!built?.parameter_hex || !built?.contract_address) fail(`the registry did not return a call: ${JSON.stringify(built).slice(0, 200)}`);
  console.log(`Call:  ${built.receive_name} on <${built.contract_address.index},${built.contract_address.subindex}> (${built.network})`);

  // 3. The key file: only the account address, the sign key stays in memory.
  const file = JSON.parse(readFileSync(keyFile, "utf8"));
  const address = file.address;
  const signKey = file.accountKeys?.keys?.[0]?.keys?.[0]?.signKey;
  if (!address || !signKey) fail(`${keyFile} is not a Concordium account key file (no address or sign key).`);

  const { ConcordiumGRPCNodeClient } = await import("@concordium/web-sdk/nodejs");
  const sdk = await import("@concordium/web-sdk");
  const { credentials } = await import("@grpc/grpc-js");
  const { AccountAddress, ContractAddress, Parameter, ReceiveName, Energy, CcdAmount, TransactionExpiry, AccountTransactionType, buildAccountSigner, signTransaction } = sdk;

  const client = new ConcordiumGRPCNodeClient(nodeHost, nodePort, credentials.createSsl());
  const sender = AccountAddress.fromBase58(address);
  const contract = ContractAddress.create(BigInt(built.contract_address.index), BigInt(built.contract_address.subindex));
  const receiveName = ReceiveName.fromString(built.receive_name);
  const parameter = Parameter.fromHexString(built.parameter_hex);

  // 4. Try it first, on the node, without sending anything.
  const sim = await client.invokeContract({ contract, method: receiveName, parameter, invoker: sender, energy: Energy.create(built.suggested_energy || 30000) });
  if (sim.tag !== "success") fail(`the node says this call would fail: ${JSON.stringify(sim, (k, v) => (typeof v === "bigint" ? v.toString() : v)).slice(0, 400)}`);
  console.log(`Check: the call would succeed (${sim.usedEnergy.value} energy), sender ${address}`);

  if (!send) {
    console.log("\nDry run only. Add --send to send it.");
    client.close?.();
    return;
  }

  // 5. Sign and send.
  const nonce = await client.getNextAccountNonce(sender);
  const transaction = {
    type: AccountTransactionType.Update,
    header: { expiry: TransactionExpiry.futureMinutes(10), nonce: nonce.nonce, sender },
    payload: { amount: CcdAmount.zero(), address: contract, receiveName, message: parameter, maxContractExecutionEnergy: Energy.create((built.suggested_energy || 30000) + 10000) },
  };
  const signature = await signTransaction(transaction, buildAccountSigner(signKey));
  const txHash = await client.sendAccountTransaction(transaction, signature);
  console.log(`Sent:  ${txHash.toString()}`);
  const outcome = await client.waitForTransactionFinalization(txHash, 120_000);
  console.log(`Done:  ${JSON.stringify(outcome.summary?.type ?? outcome.outcome ?? "finalized")}`);
  console.log(`\nNow check: ${registry}/v1/check-badge/${badge}   (badge_valid should be true)`);
  client.close?.();
}

main().catch((e) => fail(e?.message || String(e)));
