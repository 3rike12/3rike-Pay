import { describe, it, expect } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { applyFileConfig } from "@/config/fileConfig";

const write = (text: string) => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "cfg-")), "config.yaml");
  fs.writeFileSync(f, text);
  return f;
};

describe("config.yaml", () => {
  it("fills in unset names, flattening groups; the environment wins", () => {
    const env: NodeJS.ProcessEnv = { STOCKS_MAX_ORDER_USD: "50" };
    const applied = applyFileConfig(write("stocks:\n  STOCKS_MIN_ORDER_USD: 2\n  STOCKS_MAX_ORDER_USD: 500\nFX:\n  FX_CACHE_SECONDS: 60\nflag: false\nlist: [a, b]\n"), env);
    expect(env.STOCKS_MIN_ORDER_USD).toBe("2");
    expect(env.STOCKS_MAX_ORDER_USD).toBe("50");
    expect(env.FX_CACHE_SECONDS).toBe("60");
    expect(env.flag).toBe("false");
    expect(env.list).toBe("a,b");
    expect(applied).not.toContain("STOCKS_MAX_ORDER_USD");
  });
  it("ignores anything that looks like a secret", () => {
    const env: NodeJS.ProcessEnv = {};
    applyFileConfig(write("STOCKS_LLM_API_KEY: abc\nDATABASE_URL: x\nWEBHOOK_SECRET: y\nPRIVY_APP_ID: ok\nWHATSAPP_FLOW_KYC_ID: '1'\n"), env);
    expect(env.STOCKS_LLM_API_KEY).toBeUndefined();
    expect(env.DATABASE_URL).toBeUndefined();
    expect(env.WEBHOOK_SECRET).toBeUndefined();
    expect(env.PRIVY_APP_ID).toBe("ok");
    expect(env.WHATSAPP_FLOW_KYC_ID).toBe("1");
  });
  it("a missing or broken file changes nothing", () => {
    const env: NodeJS.ProcessEnv = {};
    expect(applyFileConfig("/nonexistent/config.yaml", env)).toEqual([]);
    expect(applyFileConfig(write(": : :\n  - ["), env)).toEqual([]);
    expect(env).toEqual({});
  });
  it("the committed config.yaml parses and sets only known-safe names", () => {
    const env: NodeJS.ProcessEnv = {};
    const applied = applyFileConfig(path.resolve(__dirname, "../config.yaml"), env);
    expect(applied).toContain("STOCKS_MIN_ORDER_USD");
    expect(applied.some((n) => /KEY|SECRET|TOKEN|PASSWORD/.test(n))).toBe(false);
  });
});
