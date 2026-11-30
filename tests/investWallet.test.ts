import { describe, it, expect } from "vitest";
import {
  addressesFromSession, buildSignRequest, chainFor, isPending, pickStellarSession, signedXdrFrom, WC_PENDING_WINDOW_MS, WC_STELLAR_METHODS,
  type WcSessionLike,
} from "../web/src/invest/wcSession";

const A = "GDV2MBP3RC6GJMEAD4OGF4V5OB3YXHCGT4S2XQO32NIHGZZ7MNAKJ6Q4";
const B = "GCAKBMOOIVA2PWEBAADKV5LJLLQRC6JOG7XW3JCO2WPLJCL7JOJMKDNQ";
const NOW = 1_800_000_000;
const session = (topic: string, expiry: number, accounts: string[]): WcSessionLike => ({ topic, expiry, namespaces: { stellar: { accounts } } });

describe("which network a page is on", () => {
  it("is read from the network passphrase", () => {
    expect(chainFor("Test SDF Network ; September 2015")).toBe("stellar:testnet");
    expect(chainFor("Public Global Stellar Network ; September 2015")).toBe("stellar:pubnet");
  });
});

describe("recovering a wallet connection after a trip to the wallet app", () => {
  it("picks the session for this network", () => {
    const s = [session("t1", NOW + 100, [`stellar:testnet:${A}`])];
    expect(pickStellarSession(s, "stellar:testnet", NOW)).toEqual({ address: A, topic: "t1" });
  });

  it("never lets a testnet session connect a mainnet page, or the reverse", () => {
    const s = [session("t1", NOW + 100, [`stellar:testnet:${A}`])];
    expect(pickStellarSession(s, "stellar:pubnet", NOW)).toBeNull();
    expect(pickStellarSession([session("t2", NOW + 100, [`stellar:pubnet:${B}`])], "stellar:testnet", NOW)).toBeNull();
  });

  it("ignores expired sessions, including one that expires right now", () => {
    expect(pickStellarSession([session("old", NOW - 1, [`stellar:testnet:${A}`])], "stellar:testnet", NOW)).toBeNull();
    expect(pickStellarSession([session("edge", NOW, [`stellar:testnet:${A}`])], "stellar:testnet", NOW)).toBeNull();
  });

  it("takes the one that lasts longest when there are several", () => {
    const s = [session("short", NOW + 10, [`stellar:testnet:${A}`]), session("long", NOW + 900, [`stellar:testnet:${B}`])];
    expect(pickStellarSession(s, "stellar:testnet", NOW)).toEqual({ address: B, topic: "long" });
  });

  it("refuses anything that is not a Stellar address, and survives junk", () => {
    expect(pickStellarSession([session("x", NOW + 10, ["stellar:testnet:not-an-address", "eip155:1:0xabc", "stellar:testnet:"])], "stellar:testnet", NOW)).toBeNull();
    expect(pickStellarSession([{ topic: "z", expiry: NOW + 10 }, null as any, undefined as any], "stellar:testnet", NOW)).toBeNull();
    expect(pickStellarSession(undefined as any, "stellar:testnet", NOW)).toBeNull();
  });

  it("lists the addresses in a session", () => {
    expect(addressesFromSession(session("t", NOW + 10, [`stellar:testnet:${A}`, `stellar:testnet:${B}`]))).toEqual([A, B]);
    expect(addressesFromSession({ topic: "t", expiry: 1 })).toEqual([]);
  });
});

describe("a connect attempt in progress", () => {
  it("counts as pending for 15 minutes, so a page reloaded by the phone knows it is mid-connection", () => {
    const t = 1_000_000;
    expect(isPending(t, t + 1000)).toBe(true);
    expect(isPending(t, t + WC_PENDING_WINDOW_MS)).toBe(true);
    expect(isPending(t, t + WC_PENDING_WINDOW_MS + 1)).toBe(false);
  });
  it("is not pending when nothing was started, or the clock is odd", () => {
    expect(isPending(null, 5)).toBe(false);
    expect(isPending(undefined, 5)).toBe(false);
    expect(isPending(0, 5)).toBe(false);
    expect(isPending(NaN, 5)).toBe(false);
    expect(isPending(1000, 500)).toBe(false); // started "in the future"
  });
});

describe("asking the wallet to sign", () => {
  it("builds the Stellar sign request for the right chain", () => {
    expect(buildSignRequest("topic1", "AAAA", "stellar:testnet")).toEqual({
      topic: "topic1", chainId: "stellar:testnet", request: { method: "stellar_signXDR", params: { xdr: "AAAA" } },
    });
    expect(WC_STELLAR_METHODS.SIGN).toBe("stellar_signXDR");
  });
  it("reads the signed transaction whichever key the wallet used", () => {
    expect(signedXdrFrom({ signedXDR: "X" })).toBe("X");
    expect(signedXdrFrom({ signedTxXdr: "Y" })).toBe("Y");
    expect(signedXdrFrom({})).toBeNull();
    expect(signedXdrFrom(null)).toBeNull();
    expect(signedXdrFrom({ signedXDR: "" })).toBeNull();
  });
});
