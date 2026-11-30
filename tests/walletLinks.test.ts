import { describe, it, expect } from "vitest";
import { phoneWallets, walletLinkFor } from "../web/src/invest/wcSession";

const URI = "wc:abc@2?relay-protocol=irn&symKey=k";
const enc = encodeURIComponent(URI);

describe("opening a wallet app from a phone", () => {
  it("uses a universal link that already ends in /wc as it is", () => {
    expect(walletLinkFor({ name: "LOBSTR", mobile: { native: "lobstr://", universal: "https://lobstr.co/uni/wc" } }, URI)).toBe(`https://lobstr.co/uni/wc?uri=${enc}`);
  });
  it("adds /wc to other universal links and falls back to the native scheme", () => {
    expect(walletLinkFor({ name: "A", mobile: { universal: "https://link.safepal.io" } }, URI)).toBe(`https://link.safepal.io/wc?uri=${enc}`);
    expect(walletLinkFor({ name: "V", mobile: { native: "freighterwallet://wc-redirect", universal: "" } }, URI)).toBe(`freighterwallet://wc-redirect/wc?uri=${enc}`);
  });
  it("skips wallets with no usable link or not on this platform", () => {
    const list = [
      { name: "None", mobile: { native: "", universal: "" }, app: { android: "x", ios: "x" } },
      { name: "AndroidOnly", mobile: { native: "a://" }, app: { android: "x" } },
      { name: "Both", mobile: { native: "b://" }, app: { android: "x", ios: "y" } },
    ];
    expect(phoneWallets(list, URI, "ios").map((w) => w.name)).toEqual(["Both"]);
    expect(phoneWallets(list, URI, "android").map((w) => w.name)).toEqual(["AndroidOnly", "Both"]);
  });
});
