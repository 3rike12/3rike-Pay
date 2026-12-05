import fs from "fs";
import path from "path";
import { parse } from "yaml";

// ============================================
// config.yaml: the settings you tune, in one file in the repo.
//
// Change a value, commit, deploy: no one needs to log in to the server. Names are the same as the
// environment variables they replace (STOCKS_MIN_ORDER_USD, RAIL_RELAY_MIN_USD, ...), so the rest of the
// code reads them exactly as before.
//
// Order of precedence: a real environment variable (or .env) wins, then config.yaml, then the built-in
// default. So an emergency override on the server still works, and nothing breaks if the file is missing.
//
// SECRETS DO NOT BELONG HERE. The file is committed. Any name that looks like a key, secret, token,
// password or connection string is ignored with a warning; keep those in the environment.
// ============================================

const SECRET_NAME = /(KEY|SECRET|TOKEN|PASSWORD|PASSPHRASE|PRIVATE|DATABASE_URL|REDIS_URL|AGENT_DB_URL|AUTHORIZATION)/i;
// Names that contain "KEY" or "TOKEN" but are not secret.
const NOT_SECRET = /^(WHATSAPP_FLOW_.*|PRIVY_APP_ID|PRIVY_TREASURY_WALLET_ID|TREASURY_TOKEN_(CONTRACT|DECIMALS)|FLUTTERWAVE_PUBLIC_KEY|FLUTTERWAVE_SCENARIO_KEY|.*_KEY_PATH)$/;

export function fileConfigPath(): string {
  return process.env.CONFIG_FILE || path.resolve(process.cwd(), "config.yaml");
}

/** Flatten `{ a: 1, group: { b: "x" } }` to `{ a: "1", b: "x" }`: groups in the file are only for reading. */
function flatten(node: unknown, out: Record<string, string> = {}): Record<string, string> {
  if (!node || typeof node !== "object" || Array.isArray(node)) return out;
  for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
    if (v === null || v === undefined) continue;
    if (Array.isArray(v)) out[k] = v.join(",");
    else if (typeof v === "object") flatten(v, out);
    else out[k] = String(v);
  }
  return out;
}

/** Read config.yaml and fill in any variable the environment has not set. Returns the names it applied. */
export function applyFileConfig(file = fileConfigPath(), env: NodeJS.ProcessEnv = process.env): string[] {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return []; // no file is fine
  }
  let values: Record<string, string>;
  try {
    values = flatten(parse(text));
  } catch (error: any) {
    console.warn(`config.yaml could not be read (${error?.message}); using defaults`);
    return [];
  }
  const applied: string[] = [];
  for (const [name, value] of Object.entries(values)) {
    if (SECRET_NAME.test(name) && !NOT_SECRET.test(name)) {
      console.warn(`config.yaml: ${name} looks like a secret and is ignored. Put it in the environment.`);
      continue;
    }
    if (env[name] === undefined) {
      env[name] = value;
      applied.push(name);
    }
  }
  return applied;
}
