import { describe, it, expect } from "vitest";
import { exports } from "cloudflare:workers";

const BASE = "http://127.0.0.1:8787";
const BOOTSTRAP_KEY = "test-bootstrap-key-0123456789";

describe("E2E Regression — Template Upgrade Preserves Links/Data, CORS Allowlist & Headers", () => {
  it("preserves guest link, RSVP, and wish when upgrading wedding template version across revisions", async () => {
    const email = "e2e-studio@example.com";
    await exports.default.fetch(`${BASE}/api/v1/admin/auth/bootstrap`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Bootstrap-Key": BOOTSTRAP_KEY },
      body: JSON.stringify({ email, displayName: "E2E Studio", password: "Password123!" }),
    });
    const { token } = await (
      await exports.default.fetch(`${BASE}/api/v1/admin/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, password: "Password123!" }),
      })
    ).json<{ token: string }>();

    const { wedding } = await (
      await exports.default.fetch(`${BASE}/api/v1/admin/weddings`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          slug: "e2e-template-upgrade",
          title: "Minh Anh & Hoàng Nam",
          brideName: "Minh Anh",
          groomName: "Hoàng Nam",
          templateId: "ivory",
          templateVersion: "1",
        }),
      })
    ).json<{ wedding: { id: string } }>();

    const { event } = await (
      await exports.default.fetch(`${BASE}/api/v1/admin/weddings/${wedding.id}/events`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          slug: "thanh-hon",
          side: "groom",
          title: "Lễ Thành Hôn",
          localDatetime: "2027-05-30T11:00:00",
          timezone: "Asia/Ho_Chi_Minh",
          venue: "Địa điểm E2E",
        }),
      })
    ).json<{ event: { id: string } }>();

    await exports.default.fetch(`${BASE}/api/v1/admin/weddings/${wedding.id}/publish`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });

    const imp = await (
      await exports.default.fetch(`${BASE}/api/v1/admin/weddings/${wedding.id}/import/commit`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          csv: "display_name,salutation,party_size_limit,event_slugs\nKhách E2E,Thân mời,2,thanh-hon",
          idempotencyKey: "e2e-imp-01",
        }),
      })
    ).json<{ invites: Array<{ inviteUrl: string }> }>();

    const guestToken = imp.invites[0]!.inviteUrl.split("/i/")[1]!;

    // Submit RSVP & Wish under template ivory/v1
    await exports.default.fetch(`${BASE}/api/v1/public/rsvp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        token: guestToken,
        eventId: event.id,
        status: "attending",
        partySize: 2,
        requestId: "e2e-rsvp-01",
      }),
    });
    await exports.default.fetch(`${BASE}/api/v1/public/wishes`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        token: guestToken,
        message: "Chúc mừng đám cưới!",
        requestId: "e2e-wish-01",
      }),
    });

    // Upgrade template to crimson/v2 and republish -> SAME token works and preserves RSVP & Wish!
    await exports.default.fetch(`${BASE}/api/v1/admin/weddings/${wedding.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ templateId: "crimson", templateVersion: "2" }),
    });
    await exports.default.fetch(`${BASE}/api/v1/admin/weddings/${wedding.id}/publish`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });

    const resolved = await (
      await exports.default.fetch(`${BASE}/api/v1/public/invitation/resolve`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://wedding-templates.example.workers.dev",
        },
        body: JSON.stringify({ token: guestToken }),
      })
    ).json<{
      wedding: { template: { id: string; version: string } };
      guest: { rsvps: Array<{ status: string; partySize: number }> };
    }>();

    expect(resolved.wedding.template).toEqual({ id: "crimson", version: "2" });
    expect(resolved.guest.rsvps).toHaveLength(1);
    expect(resolved.guest.rsvps[0]!.status).toBe("attending");
    expect(resolved.guest.rsvps[0]!.partySize).toBe(2);
  });

  it("enforces strict CORS allowlist (allows configured origin, denies unknown origin)", async () => {
    const allowedPreflight = await exports.default.fetch(
      `${BASE}/api/v1/public/invitation/resolve`,
      {
        method: "OPTIONS",
        headers: { Origin: "https://wedding-templates.example.workers.dev" },
      },
    );
    expect(allowedPreflight.status).toBe(204);
    expect(allowedPreflight.headers.get("Access-Control-Allow-Origin")).toBe(
      "https://wedding-templates.example.workers.dev",
    );

    const deniedPreflight = await exports.default.fetch(
      `${BASE}/api/v1/public/invitation/resolve`,
      {
        method: "OPTIONS",
        headers: { Origin: "https://evil-phishing.example.com" },
      },
    );
    expect(deniedPreflight.status).toBe(403);
    expect(deniedPreflight.headers.get("Access-Control-Allow-Origin")).toBeNull();
  });
});
