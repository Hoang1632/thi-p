import { describe, it, expect } from "vitest";
import { exports } from "cloudflare:workers";

const BASE = "http://127.0.0.1:8787";

describe("Gate C5 — HTTP Security Headers, Smoke HTML, Contract Endpoints & Rate Limiting", () => {
  it("serves technical smoke HTML with no-store, no-referrer, and noindex headers", async () => {
    const res = await exports.default.fetch(`${BASE}/smoke`);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("text/html");
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get("Referrer-Policy")).toBe("no-referrer");
    expect(res.headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
    const html = await res.text();
    expect(html).toContain("Wedding Core V1.1 — Technical API Smoke Harness");
  });

  it("exposes versioned v1 contract artifacts via HTTP", async () => {
    const oa = await exports.default.fetch(`${BASE}/api/v1/contract/openapi.json`);
    expect(oa.status).toBe(200);
    const schema = await exports.default.fetch(`${BASE}/api/v1/contract/invitation.schema.json`);
    expect(schema.status).toBe(200);
    const fixture = await exports.default.fetch(`${BASE}/api/v1/contract/demo-fixture.json`);
    expect(fixture.status).toBe(200);
  });

  it("returns 400 on malformed JSON without leaking internal stack traces", async () => {
    const res = await exports.default.fetch(`${BASE}/api/v1/public/invitation/resolve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{not-valid-json",
    });
    expect(res.status).toBe(400);
    const text = await res.text();
    expect(text).not.toContain("at ");
    expect(text).not.toContain("Error:");
  });

  it("enforces rate limiting (HTTP 429) on public resolve endpoint per IP", async () => {
    const ip = "203.0.113.99";
    let saw429 = false;
    for (let i = 0; i < 65; i++) {
      const res = await exports.default.fetch(`${BASE}/api/v1/public/invitation/resolve`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "CF-Connecting-IP": ip,
        },
        body: JSON.stringify({ token: "nonexistent-token-for-rate-limit-test-0001" }),
      });
      if (res.status === 429) {
        saw429 = true;
        break;
      }
    }
    expect(saw429).toBe(true);
  });
});
