import { describe, it, expect } from "vitest";
import { relayThroughApi } from "../web/src/invest/wcSession";

describe("reaching the WalletConnect relay through our API", () => {
  it("moves the relay's host to the API and keeps the signed query", () => {
    expect(relayThroughApi("wss://relay.walletconnect.org/?auth=abc&projectId=p", "https://api-pay.3rike.com")).toBe("wss://api-pay.3rike.com/wcrelay?auth=abc&projectId=p");
    expect(relayThroughApi("wss://relay.walletconnect.com/?auth=abc", "https://api-pay.3rike.com")).toBe("wss://api-pay.3rike.com/wcrelay?auth=abc");
  });
  it("leaves every other address alone", () => {
    expect(relayThroughApi("wss://example.com/socket", "https://api-pay.3rike.com")).toBe("wss://example.com/socket");
    expect(relayThroughApi("not a url", "https://api-pay.3rike.com")).toBe("not a url");
  });
});
