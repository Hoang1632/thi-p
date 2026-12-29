import { describe, it, expect } from "vitest";
import { exports } from "cloudflare:workers";
import invitationSchema from "../../src/contract/invitation.schema.json";
import { validateAgainstJsonSchema } from "../helpers/json-schema-validator";

const BASE = "http://127.0.0.1:8787";
const BOOTSTRAP_KEY = "test-bootstrap-key-0123456789";

async function setupWeddingForC2(slug: string) {
  const email = `${slug}@example.com`;
  await exports.default.fetch(`${BASE}/api/v1/admin/auth/bootstrap`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Bootstrap-Key": BOOTSTRAP_KEY },
    body: JSON.stringify({ email, displayName: "Studio C2", password: "Password123!" }),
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
      title: "Minh Anh & Hoàng Nam",
      brideName: "Nguyễn Minh Anh",
      groomName: "Trần Hoàng Nam",
      templateId: "ivory",
      templateVersion: "1",
      theme: { accent: "#922B3E" },
    }),
  });
  const { wedding } = await wedRes.json<{ wedding: { id: string } }>();

  await exports.default.fetch(`${BASE}/api/v1/admin/weddings/${wedding.id}/events`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({
      slug: "vu-quy",
      side: "bride",
      title: "Lễ Vu Quy",
      localDatetime: "2027-05-29T10:30:00",
      timezone: "Asia/Ho_Chi_Minh",
      venue: "Tư gia Nhà Gái",
    }),
  });

  await exports.default.fetch(`${BASE}/api/v1/admin/weddings/${wedding.id}/events`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({
      slug: "thanh-hon",
      side: "groom",
      title: "Lễ Thành Hôn",
      localDatetime: "2027-05-30T11:00:00",
      timezone: "Asia/Ho_Chi_Minh",
      venue: "Trung tâm Tiệc cưới",
    }),
  });

  return { token, weddingId: wedding.id };
}

function extractRawToken(inviteUrl: string): string {
  const parts = inviteUrl.split("/i/");
  return parts[1] ?? "";
}

describe("Gate C2 — CSV Import (500 rows + Unicode + Idempotency), Tokens & Public Resolve", () => {
  it("previews, commits with idempotency, enforces draft privacy, resolves valid DTO, revokes & reissues", async () => {
    const { token, weddingId } = await setupWeddingForC2("wedding-c2-main");

    const csv = [
      "display_name,salutation,party_size_limit,event_slugs,contact_phone",
      "Bạn Minh Phương,Thân mời,2,vu-quy,0900000001",
      "Bạn Minh Phương,Kính mời,3,thanh-hon,0900000002",
      ",Thân mời,1,vu-quy,",
    ].join("\n");

    // 1. Preview detects 2 valid, 1 error, 1 duplicate warning
    const prevRes = await exports.default.fetch(
      `${BASE}/api/v1/admin/weddings/${weddingId}/import/preview`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ csv }),
      },
    );
    expect(prevRes.status).toBe(200);
    const prevData = await prevRes.json<{
      validCount: number;
      errorCount: number;
      duplicateWarningCount: number;
    }>();
    expect(prevData.validCount).toBe(2);
    expect(prevData.errorCount).toBe(1);
    expect(prevData.duplicateWarningCount).toBe(1);

    // 2. Commit batch creates 2 separate guests (does not auto-merge)
    const commitRes1 = await exports.default.fetch(
      `${BASE}/api/v1/admin/weddings/${weddingId}/import/commit`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          csv,
          idempotencyKey: "imp-key-c2-001",
          duplicateStrategy: "create_separate",
        }),
      },
    );
    expect(commitRes1.status).toBe(201);
    const commit1 = await commitRes1.json<{
      idempotentReplay: boolean;
      counts: { created: number; errors: number };
      invites: Array<{ guestId: string; inviteId: string; inviteUrl: string }>;
    }>();
    expect(commit1.idempotentReplay).toBe(false);
    expect(commit1.counts.created).toBe(2);
    expect(commit1.counts.errors).toBe(1);
    expect(commit1.invites).toHaveLength(2);

    // 3. Retry with same idempotency key does NOT duplicate guests
    const commitRes2 = await exports.default.fetch(
      `${BASE}/api/v1/admin/weddings/${weddingId}/import/commit`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          csv,
          idempotencyKey: "imp-key-c2-001",
          duplicateStrategy: "create_separate",
        }),
      },
    );
    expect(commitRes2.status).toBe(200);
    const commit2 = await commitRes2.json<{ idempotentReplay: boolean; invites: unknown[] }>();
    expect(commit2.idempotentReplay).toBe(true);
    expect(commit2.invites).toHaveLength(2);

    const guestsRes = await exports.default.fetch(`${BASE}/api/v1/admin/weddings/${weddingId}/guests`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const guestsData = await guestsRes.json<{ total: number }>();
    expect(guestsData.total).toBe(2);

    const invite1 = commit1.invites[0]!;
    const rawToken1 = extractRawToken(invite1.inviteUrl);
    expect(rawToken1.length).toBeGreaterThanOrEqual(32);

    // 4. Draft wedding MUST NOT resolve publicly (returns 404)
    const draftResolve = await exports.default.fetch(`${BASE}/api/v1/public/invitation/resolve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: rawToken1 }),
    });
    expect(draftResolve.status).toBe(404);

    // 5. Publish wedding -> now resolve succeeds and matches schema v1 strictly
    const pubRes = await exports.default.fetch(
      `${BASE}/api/v1/admin/weddings/${weddingId}/publish`,
      { method: "POST", headers: { Authorization: `Bearer ${token}` } },
    );
    expect(pubRes.status).toBe(200);

    const liveResolve = await exports.default.fetch(`${BASE}/api/v1/public/invitation/resolve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: rawToken1 }),
    });
    expect(liveResolve.status).toBe(200);
    expect(liveResolve.headers.get("Cache-Control")).toBe("no-store");
    expect(liveResolve.headers.get("Referrer-Policy")).toBe("no-referrer");
    expect(liveResolve.headers.get("X-Robots-Tag")).toBe("noindex, nofollow");

    const dto = await liveResolve.json<Record<string, unknown>>();
    expect(validateAgainstJsonSchema(invitationSchema, dto)).toEqual([]);
    // Guest 1 only invited to vu-quy (1 event)
    const weddingDto = dto.wedding as { events: Array<{ title: string }> };
    expect(weddingDto.events).toHaveLength(1);
    expect(weddingDto.events[0]!.title).toBe("Lễ Vu Quy");
    // No PII leaked
    expect(JSON.stringify(dto)).not.toContain("0900000001");

    // 6. Reveal link decrypts active invite URL for admin
    const revealRes = await exports.default.fetch(
      `${BASE}/api/v1/admin/weddings/${weddingId}/invites`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ action: "reveal_link", inviteId: invite1.inviteId }),
      },
    );
    expect(revealRes.status).toBe(200);
    const revealData = await revealRes.json<{ invite: { inviteUrl: string } }>();
    expect(revealData.invite.inviteUrl).toBe(invite1.inviteUrl);

    // 7. Reissue revokes old token and issues a working new token
    const reissueRes = await exports.default.fetch(
      `${BASE}/api/v1/admin/weddings/${weddingId}/invites`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ action: "reissue", guestId: invite1.guestId }),
      },
    );
    expect(reissueRes.status).toBe(200);
    const reissueData = await reissueRes.json<{ invite: { inviteId: string; inviteUrl: string } }>();
    const rawTokenNew = extractRawToken(reissueData.invite.inviteUrl);
    expect(rawTokenNew).not.toBe(rawToken1);

    const oldAfterReissue = await exports.default.fetch(
      `${BASE}/api/v1/public/invitation/resolve`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: rawToken1 }),
      },
    );
    expect(oldAfterReissue.status).toBe(404);

    const newAfterReissue = await exports.default.fetch(
      `${BASE}/api/v1/public/invitation/resolve`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: rawTokenNew }),
      },
    );
    expect(newAfterReissue.status).toBe(200);

    // 8. Revoke new token -> 404
    const revokeRes = await exports.default.fetch(
      `${BASE}/api/v1/admin/weddings/${weddingId}/invites`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ action: "revoke", inviteId: reissueData.invite.inviteId }),
      },
    );
    expect(revokeRes.status).toBe(200);

    const revokedResolve = await exports.default.fetch(`${BASE}/api/v1/public/invitation/resolve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: rawTokenNew }),
    });
    expect(revokedResolve.status).toBe(404);

    // 9. Expired token -> 404
    const expRes = await exports.default.fetch(`${BASE}/api/v1/admin/weddings/${weddingId}/invites`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        action: "issue",
        guestId: invite1.guestId,
        expiresAt: "2020-01-01T00:00:00.000Z",
      }),
    });
    expect(expRes.status).toBe(201);
    const expData = await expRes.json<{ invite: { inviteUrl: string } }>();
    const expResolve = await exports.default.fetch(`${BASE}/api/v1/public/invitation/resolve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: extractRawToken(expData.invite.inviteUrl) }),
    });
    expect(expResolve.status).toBe(404);
  });

  it("handles 500 Unicode guest rows cleanly in chunked D1 commits", async () => {
    const { token, weddingId } = await setupWeddingForC2("wedding-c2-500rows");
    const lines = ["display_name,salutation,party_size_limit,event_slugs"];
    for (let i = 1; i <= 500; i++) {
      lines.push(`Khách mời Tiếng Việt #${i},Thân mời,2,thanh-hon`);
    }
    const csv500 = lines.join("\n");

    const commitRes = await exports.default.fetch(
      `${BASE}/api/v1/admin/weddings/${weddingId}/import/commit`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          csv: csv500,
          idempotencyKey: "imp-500-rows-01",
          duplicateStrategy: "create_separate",
        }),
      },
    );
    expect(commitRes.status).toBe(201);
    const data = await commitRes.json<{ counts: { created: number; errors: number } }>();
    expect(data.counts.created).toBe(500);
    expect(data.counts.errors).toBe(0);
  });
});
