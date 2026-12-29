import { describe, it, expect } from "vitest";
import { exports } from "cloudflare:workers";

const BASE = "http://127.0.0.1:8787";
const BOOTSTRAP_KEY = "test-bootstrap-key-0123456789";

async function seedForC4() {
  const email = "studio-c4@example.com";
  await exports.default.fetch(`${BASE}/api/v1/admin/auth/bootstrap`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Bootstrap-Key": BOOTSTRAP_KEY },
    body: JSON.stringify({ email, displayName: "Studio C4", password: "Password123!" }),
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
      slug: "c4-delivery-wedding",
      title: "Minh Anh & Hoàng Nam",
      brideName: "Minh Anh",
      groomName: "Hoàng Nam",
    }),
  });
  const { wedding } = await wedRes.json<{ wedding: { id: string } }>();

  await exports.default.fetch(`${BASE}/api/v1/admin/weddings/${wedding.id}/events`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({
      slug: "tiec",
      side: "both",
      title: "Tiệc cưới",
      localDatetime: "2027-05-30T11:00:00",
      timezone: "Asia/Ho_Chi_Minh",
      venue: "Địa điểm mẫu",
    }),
  });

  await exports.default.fetch(`${BASE}/api/v1/admin/weddings/${wedding.id}/publish`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
  });

  const impRes = await exports.default.fetch(
    `${BASE}/api/v1/admin/weddings/${wedding.id}/import/commit`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        csv: "display_name,salutation,party_size_limit,event_slugs\nBạn Phương,Thân mời,2,tiec",
        idempotencyKey: "imp-c4-01",
        duplicateStrategy: "create_separate",
      }),
    },
  );
  const imp = await impRes.json<{ invites: Array<{ inviteId: string; inviteUrl: string }> }>();
  return { token, weddingId: wedding.id, inviteId: imp.invites[0]!.inviteId };
}

describe("Gate C4 — Share Adapter, Disabled Providers & Mock Outbox Retry Logic", () => {
  it("previews copyable share text, marks manually shared (not delivered), blocks SMS/Messenger, and bounds 429/permanent retries", async () => {
    const { token, weddingId, inviteId } = await seedForC4();

    // 1. Share preview (free V1 adapter)
    const prevRes = await exports.default.fetch(
      `${BASE}/api/v1/admin/weddings/${weddingId}/deliveries/preview`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ inviteIds: [inviteId] }),
      },
    );
    expect(prevRes.status).toBe(200);
    const prevData = await prevRes.json<{
      realDeliveryEnabled: boolean;
      previews: Array<{
        channel: string;
        realExternalSend: boolean;
        inviteUrl: string;
        messageText: string;
      }>;
    }>();
    expect(prevData.realDeliveryEnabled).toBe(false);
    expect(prevData.previews).toHaveLength(1);
    expect(prevData.previews[0]!.channel).toBe("share_manual");
    expect(prevData.previews[0]!.realExternalSend).toBe(false);
    expect(prevData.previews[0]!.messageText).toContain("Thân mời Bạn Phương");
    expect(prevData.previews[0]!.messageText).toContain(prevData.previews[0]!.inviteUrl);

    // 2. Mark shared manually (status is 'shared_manually', delivered is false)
    const markRes = await exports.default.fetch(
      `${BASE}/api/v1/admin/weddings/${weddingId}/deliveries/mark-shared`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          inviteId,
          idempotencyKey: "share-manual-01",
          messagePreview: prevData.previews[0]!.messageText,
        }),
      },
    );
    expect(markRes.status).toBe(201);
    const markData = await markRes.json<{ delivered: boolean; job: { status: string } }>();
    expect(markData.delivered).toBe(false);
    expect(markData.job.status).toBe("shared_manually");

    // 3. Real SMS & Messenger adapters are strictly blocked in V1
    for (const disabledChannel of ["sms_disabled", "messenger_disabled"] as const) {
      const blocked = await exports.default.fetch(
        `${BASE}/api/v1/admin/weddings/${weddingId}/deliveries/mock-dispatch`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
          body: JSON.stringify({
            inviteId,
            idempotencyKey: `blocked-${disabledChannel}`,
            channel: disabledChannel,
            simulateOutcome: "sent",
          }),
        },
      );
      expect(blocked.status).toBe(403);
    }

    // 4. Mock outbox 429 retry backoff -> halts at maxAttempts = 2
    const r1 = await exports.default.fetch(
      `${BASE}/api/v1/admin/weddings/${weddingId}/deliveries/mock-dispatch`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          inviteId,
          idempotencyKey: "outbox-429-test",
          channel: "mock_v2",
          simulateOutcome: "rate_limit_429",
          maxAttempts: 2,
        }),
      },
    );
    const d1 = await r1.json<{
      simulatedOnly: boolean;
      delivered: boolean;
      job: { status: string; attempts: number; next_retry_at: string | null };
    }>();
    expect(d1.simulatedOnly).toBe(true);
    expect(d1.delivered).toBe(false);
    expect(d1.job.status).toBe("retry_scheduled");
    expect(d1.job.attempts).toBe(1);
    expect(d1.job.next_retry_at).not.toBeNull();

    const r2 = await exports.default.fetch(
      `${BASE}/api/v1/admin/weddings/${weddingId}/deliveries/mock-dispatch`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          inviteId,
          idempotencyKey: "outbox-429-test",
          channel: "mock_v2",
          simulateOutcome: "rate_limit_429",
          maxAttempts: 2,
        }),
      },
    );
    const d2 = await r2.json<{ job: { status: string; attempts: number; next_retry_at: string | null } }>();
    expect(d2.job.status).toBe("failed_max_attempts");
    expect(d2.job.attempts).toBe(2);
    expect(d2.job.next_retry_at).toBeNull();

    // 3rd call must NOT increment attempts (bounded, idempotent terminal state)
    const r3 = await exports.default.fetch(
      `${BASE}/api/v1/admin/weddings/${weddingId}/deliveries/mock-dispatch`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          inviteId,
          idempotencyKey: "outbox-429-test",
          channel: "mock_v2",
          simulateOutcome: "rate_limit_429",
          maxAttempts: 2,
        }),
      },
    );
    const d3 = await r3.json<{ idempotentReplay: boolean; job: { attempts: number } }>();
    expect(d3.idempotentReplay).toBe(true);
    expect(d3.job.attempts).toBe(2);

    // 5. Permanent invalid recipient stops immediately on attempt 1
    const permRes = await exports.default.fetch(
      `${BASE}/api/v1/admin/weddings/${weddingId}/deliveries/mock-dispatch`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          inviteId,
          idempotencyKey: "outbox-perm-test",
          channel: "mock_v2",
          simulateOutcome: "permanent_invalid",
          maxAttempts: 3,
        }),
      },
    );
    const permData = await permRes.json<{ job: { status: string; attempts: number } }>();
    expect(permData.job.status).toBe("failed_permanent");
    expect(permData.job.attempts).toBe(1);
  });
});
