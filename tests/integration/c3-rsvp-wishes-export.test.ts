import { describe, it, expect } from "vitest";
import { exports } from "cloudflare:workers";

const BASE = "http://127.0.0.1:8787";
const BOOTSTRAP_KEY = "test-bootstrap-key-0123456789";

async function seedPublishedWedding(slug: string) {
  const email = `${slug}@example.com`;
  await exports.default.fetch(`${BASE}/api/v1/admin/auth/bootstrap`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Bootstrap-Key": BOOTSTRAP_KEY },
    body: JSON.stringify({ email, displayName: `Studio ${slug}`, password: "Password123!" }),
  });
  const loginRes = await exports.default.fetch(`${BASE}/api/v1/admin/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password: "Password123!" }),
  });
  const { token } = await loginRes.json<{ token: string }>();

  const wedRes = await exports.default.fetch(`${BASE}/api/v1/admin/weddings`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({
      slug,
      title: `Đám cưới ${slug}`,
      brideName: "Minh Anh",
      groomName: "Hoàng Nam",
    }),
  });
  const { wedding } = await wedRes.json<{ wedding: { id: string } }>();

  const evtRes = await exports.default.fetch(`${BASE}/api/v1/admin/weddings/${wedding.id}/events`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({
      slug: "tiec-cuoi",
      side: "both",
      title: "Tiệc Cưới",
      localDatetime: "2027-05-30T11:00:00",
      timezone: "Asia/Ho_Chi_Minh",
      venue: "Trung tâm Mẫu",
    }),
  });
  const { event } = await evtRes.json<{ event: { id: string } }>();

  await exports.default.fetch(`${BASE}/api/v1/admin/weddings/${wedding.id}/publish`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
  });

  const csv = [
    "display_name,salutation,party_size_limit,event_slugs",
    "=CMD|'/C calc'!A0,Thân mời,2,tiec-cuoi",
    "Bạn Quốc Bảo,Kính mời,3,tiec-cuoi",
  ].join("\n");

  const impRes = await exports.default.fetch(
    `${BASE}/api/v1/admin/weddings/${wedding.id}/import/commit`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        csv,
        idempotencyKey: `imp-${slug}`,
        duplicateStrategy: "create_separate",
      }),
    },
  );
  const imp = await impRes.json<{ invites: Array<{ inviteId: string; inviteUrl: string }> }>();
  const guestTokens = imp.invites.map((i) => i.inviteUrl.split("/i/")[1]!);

  return { token, weddingId: wedding.id, eventId: event.id, guestTokens };
}

describe("Gate C3 — RSVP, Private Wishes (XSS + Idempotency), Tenant Isolation & Safe CSV Export", () => {
  it("submits & updates RSVP, enforces partySizeLimit, prevents cross-tenant event RSVP, stores private XSS-sanitized wishes, and exports safe CSV", async () => {
    const wedA = await seedPublishedWedding("c3-wedding-a");
    const wedB = await seedPublishedWedding("c3-wedding-b");
    const guestA1Token = wedA.guestTokens[0]!;
    const guestA2Token = wedA.guestTokens[1]!;

    // 1. RSVP partySize > partySizeLimit (2) fails with 400
    const overLimit = await exports.default.fetch(`${BASE}/api/v1/public/rsvp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        token: guestA1Token,
        eventId: wedA.eventId,
        status: "attending",
        partySize: 5,
        requestId: "req-rsvp-over-1",
      }),
    });
    expect(overLimit.status).toBe(400);

    // 2. Cross-tenant event RSVP (Guest A trying Wedding B's eventId) fails with 404
    const crossTenantRsvp = await exports.default.fetch(`${BASE}/api/v1/public/rsvp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        token: guestA1Token,
        eventId: wedB.eventId,
        status: "attending",
        partySize: 1,
        requestId: "req-rsvp-cross-1",
      }),
    });
    expect(crossTenantRsvp.status).toBe(404);

    // 3. Valid RSVP + idempotent retry + update RSVP
    const rsvp1 = await exports.default.fetch(`${BASE}/api/v1/public/rsvp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        token: guestA1Token,
        eventId: wedA.eventId,
        status: "attending",
        partySize: 2,
        note: "Đi cùng <b>vợ</b>",
        requestId: "req-rsvp-ok-001",
      }),
    });
    expect(rsvp1.status).toBe(200);
    const rsvp1Data = await rsvp1.json<{ idempotentReplay: boolean; rsvp: { partySize: number } }>();
    expect(rsvp1Data.idempotentReplay).toBe(false);
    expect(rsvp1Data.rsvp.partySize).toBe(2);

    const rsvpReplay = await exports.default.fetch(`${BASE}/api/v1/public/rsvp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        token: guestA1Token,
        eventId: wedA.eventId,
        status: "attending",
        partySize: 2,
        note: "Đi cùng <b>vợ</b>",
        requestId: "req-rsvp-ok-001",
      }),
    });
    const rsvpReplayData = await rsvpReplay.json<{ idempotentReplay: boolean }>();
    expect(rsvpReplayData.idempotentReplay).toBe(true);

    // Update RSVP to declined -> partySize normalized to 0
    const rsvpUpdate = await exports.default.fetch(`${BASE}/api/v1/public/rsvp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        token: guestA1Token,
        eventId: wedA.eventId,
        status: "declined",
        partySize: 2,
        requestId: "req-rsvp-upd-002",
      }),
    });
    expect(rsvpUpdate.status).toBe(200);
    const rsvpUpdateData = await rsvpUpdate.json<{ rsvp: { status: string; partySize: number } }>();
    expect(rsvpUpdateData.rsvp.status).toBe("declined");
    expect(rsvpUpdateData.rsvp.partySize).toBe(0);

    // 4. Guest A2 submits a Wish WITHOUT submitting an RSVP (independent!) + XSS sanitized + private default
    const wishRes1 = await exports.default.fetch(`${BASE}/api/v1/public/wishes`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        token: guestA2Token,
        message: "Chúc hai bạn hạnh phúc! <script>alert(1)</script><img src=x onerror=alert(2)>",
        requestId: "req-wish-001",
      }),
    });
    expect(wishRes1.status).toBe(201);
    const wish1 = await wishRes1.json<{
      idempotentReplay: boolean;
      wish: { message: string; moderationStatus: string };
    }>();
    expect(wish1.idempotentReplay).toBe(false);
    expect(wish1.wish.message).toBe("Chúc hai bạn hạnh phúc!");
    expect(wish1.wish.moderationStatus).toBe("private");

    // Idempotent wish replay
    const wishRes2 = await exports.default.fetch(`${BASE}/api/v1/public/wishes`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        token: guestA2Token,
        message: "Chúc hai bạn hạnh phúc!",
        requestId: "req-wish-001",
      }),
    });
    expect(wishRes2.status).toBe(200);
    const wish2 = await wishRes2.json<{ idempotentReplay: boolean }>();
    expect(wish2.idempotentReplay).toBe(true);

    // Guest A1 resolve does NOT expose Guest A2's private wish
    const resolveA1 = await exports.default.fetch(`${BASE}/api/v1/public/invitation/resolve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: guestA1Token }),
    });
    const resolveA1Text = await resolveA1.text();
    expect(resolveA1Text).not.toContain("Chúc hai bạn hạnh phúc!");

    // 5. Admin A reads RSVPs, Wishes, and Safe CSV Export; Admin B gets 403
    const adminARsvps = await exports.default.fetch(
      `${BASE}/api/v1/admin/weddings/${wedA.weddingId}/rsvps`,
      { headers: { Authorization: `Bearer ${wedA.token}` } },
    );
    expect(adminARsvps.status).toBe(200);
    const rsvpsData = await adminARsvps.json<{ total: number }>();
    expect(rsvpsData.total).toBe(1);

    const adminAWishes = await exports.default.fetch(
      `${BASE}/api/v1/admin/weddings/${wedA.weddingId}/wishes`,
      { headers: { Authorization: `Bearer ${wedA.token}` } },
    );
    expect(adminAWishes.status).toBe(200);
    const wishesData = await adminAWishes.json<{ total: number; wishes: Array<{ message: string }> }>();
    expect(wishesData.total).toBe(1);
    expect(wishesData.wishes[0]!.message).toBe("Chúc hai bạn hạnh phúc!");

    const crossAdminWishes = await exports.default.fetch(
      `${BASE}/api/v1/admin/weddings/${wedA.weddingId}/wishes`,
      { headers: { Authorization: `Bearer ${wedB.token}` } },
    );
    expect(crossAdminWishes.status).toBe(403);

    // Safe CSV Export neutralizes formula injection ("=CMD|..." -> "'=CMD|...")
    const exportGuests = await exports.default.fetch(
      `${BASE}/api/v1/admin/weddings/${wedA.weddingId}/export?type=guests`,
      { headers: { Authorization: `Bearer ${wedA.token}` } },
    );
    expect(exportGuests.status).toBe(200);
    expect(exportGuests.headers.get("Content-Type")).toContain("text/csv");
    const csvText = await exportGuests.text();
    expect(csvText).toContain("'=CMD|'/C calc'!A0");
  });
});
