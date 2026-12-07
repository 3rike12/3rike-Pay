import { describe, it, expect, vi, beforeEach } from "vitest";
import bcrypt from "bcryptjs";

const cfg: any = vi.hoisted(() => ({ logLevel: "silent", logFormat: "json", admin: { username: "", passwordHash: "", sessionSecret: "" } }));
vi.mock("@/config", () => ({ config: cfg }));

import express from "express";
import request from "supertest";
import adminRouter, { makeSession, validSession } from "@/api/admin";
import { resetMetrics, metrics } from "@/utils/metrics";

const SECRET = "s".repeat(40);
const app = express();
app.use("/admin", adminRouter);

const configured = () => {
  cfg.admin = { username: "boss", passwordHash: bcrypt.hashSync("a very long password", 4), sessionSecret: SECRET };
};
const login = (user = "boss", pass = "a very long password") => request(app).post("/admin/login").type("form").send({ username: user, password: pass });
const cookieOf = (res: any) => String(res.headers["set-cookie"]?.[0] ?? "").split(";")[0];

beforeEach(() => {
  cfg.admin = { username: "", passwordHash: "", sessionSecret: "" };
  resetMetrics();
});

describe("the admin area is off unless fully configured", () => {
  it("answers 404 to everything, so nothing shows it exists", async () => {
    for (const path of ["/admin", "/admin/login", "/admin/metrics", "/admin/metrics.json"]) expect((await request(app).get(path)).status).toBe(404);
    expect((await login()).status).toBe(404);
  });

  it("stays off with a short session secret", async () => {
    configured();
    cfg.admin.sessionSecret = "short";
    expect((await request(app).get("/admin/login")).status).toBe(404);
  });
});

describe("signing in", () => {
  beforeEach(configured);

  it("shows the login page, with no store and a content-security-policy", async () => {
    const res = await request(app).get("/admin/login");
    expect(res.status).toBe(200);
    expect(res.text).toContain("Sign in");
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.headers["content-security-policy"]).toContain("default-src 'none'");
  });

  it("the right login sets a locked-down cookie and lets them in", async () => {
    const res = await login();
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe("/admin/metrics");
    const raw = String(res.headers["set-cookie"]);
    expect(raw).toMatch(/HttpOnly/);
    expect(raw).toMatch(/SameSite=Strict/);
    expect(raw).toMatch(/Path=\/admin/);
    const page = await request(app).get("/admin/metrics").set("Cookie", cookieOf(res));
    expect(page.status).toBe(200);
    expect(page.text).toContain("Metrics");
    // The page's own script at least parses (it runs in the browser, which these tests do not have).
    const js = /<script nonce="[^"]+">([\s\S]*?)<\/script>/.exec(page.text)?.[1] ?? "";
    expect(js.length).toBeGreaterThan(200);
    expect(() => new Function(js)).not.toThrow();
  });

  it("a wrong password and a wrong username get the same plain answer and no cookie", async () => {
    const a = await login("boss", "wrong password here");
    const b = await login("nobody", "a very long password");
    for (const r of [a, b]) {
      expect(r.status).toBe(401);
      expect(r.text).toContain("Wrong username or password.");
      expect(r.headers["set-cookie"]).toBeUndefined();
    }
  });
});

describe("everything else needs a session", () => {
  beforeEach(configured);

  it("sends a browser to the login page and a script a 401", async () => {
    const browser = await request(app).get("/admin/metrics").set("Accept", "text/html");
    expect(browser.status).toBe(302);
    expect(browser.headers.location).toBe("/admin/login");
    const script = await request(app).get("/admin/metrics.json").set("Accept", "application/json");
    expect(script.status).toBe(401);
    expect((await request(app).get("/admin/metrics.txt").set("Accept", "text/plain")).status).toBe(401);
  });

  it("refuses a forged, tampered or expired session", async () => {
    const good = makeSession();
    expect(validSession(good)).toBe(true);
    const [payload, mac] = good.split(".");
    const forged = `${Buffer.from(JSON.stringify({ exp: Date.now() + 9e9 })).toString("base64url")}.${mac}`;
    expect(validSession(forged)).toBe(false);
    expect(validSession(`${payload}.${mac}x`)).toBe(false);
    expect(validSession("garbage")).toBe(false);
    expect(validSession(undefined)).toBe(false);
    expect(validSession(makeSession(Date.now() - 9 * 3600_000))).toBe(false);
    const res = await request(app).get("/admin/metrics.json").set("Cookie", `admin_session=${forged}`).set("Accept", "application/json");
    expect(res.status).toBe(401);
  });

  it("a session signed with another secret is no good", () => {
    const old = makeSession();
    cfg.admin.sessionSecret = "z".repeat(40);
    expect(validSession(old)).toBe(false);
  });

  it("serves the live numbers as JSON and as text once signed in", async () => {
    const cookie = cookieOf(await login());
    metrics.messages.inc({ outcome: "ok" }, 3);
    const json = await request(app).get("/admin/metrics.json").set("Cookie", cookie);
    expect(json.status).toBe(200);
    const messages = json.body.counters.find((c: any) => c.name === "threerike_messages_total");
    expect(messages.series).toEqual([{ labels: { outcome: "ok" }, value: 3 }]);
    expect(json.headers["cache-control"]).toBe("no-store");
    const text = await request(app).get("/admin/metrics.txt").set("Cookie", cookie);
    expect(text.text).toContain('threerike_messages_total{outcome="ok"} 3');
  });

  it("signing out clears the cookie", async () => {
    const cookie = cookieOf(await login());
    const out = await request(app).post("/admin/logout").set("Cookie", cookie);
    expect(out.status).toBe(303);
    expect(String(out.headers["set-cookie"])).toMatch(/Max-Age=0/);
  });
});

// Last, because the limit is per address and lasts for the rest of this file.
describe("guessing", () => {
  beforeEach(configured);
  it("is limited to a few wrong tries", async () => {
    let last = 0;
    for (let i = 0; i < 12; i++) last = (await login("boss", "nope nope nope")).status;
    expect(last).toBe(429);
  });
});
