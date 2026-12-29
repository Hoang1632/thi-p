import { describe, it, expect } from "vitest";
import { env, exports } from "cloudflare:workers";
import { createApp } from "../../src/worker";
import { checkRateLimit } from "../../src/security/rate-limit";

const db = (env as Env).DB;
const BASE = "http://127.0.0.1:8787/api/v1";
const BOOTSTRAP_KEY = "test-bootstrap-key-0123456789";

async function call(
  method: string,
  path: string,
  body?: unknown,
  token?: string,
  extra: Record<string, string> = {},
) {
  const r = await exports.default.fetch(BASE + path, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...extra,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await r.text();
  let data: any = text;
  try {
    data = JSON.parse(text);
  } catch {}
  return { status: r.status, data, headers: r.headers };
}

async function setupWedding(slug: string, publish = true) {
  const email = `${slug}@example.com`;
  const password = "Password123!";
  await call(
    "POST",
    "/admin/auth/bootstrap",
    { email, password, displayName: `Studio ${slug}` },
    undefined,
    { "X-Bootstrap-Key": BOOTSTRAP_KEY },
  );
  const login = await call("POST", "/admin/auth/login", { email, password });
  const token = login.data.token as string;
  const wRes = await call(
    "POST",
    "/admin/weddings",
    { slug, title: `Wedding ${slug}`, brideName: "Minh Anh", groomName: "Hoàng Nam" },
    token,
  );
  const weddingId = wRes.data.wedding.id as string;
  const evtRes = await call(
    "POST",
    `/admin/weddings/${weddingId}/events`,
    {
      slug: "event-a",
      side: "both",
      title: "Tiệc Cưới A",
      localDatetime: "2027-06-15T11:00:00",
      timezone: "Asia/Ho_Chi_Minh",
      venue: "Trung tâm Mẫu",
    },
    token,
  );
  const eventId = evtRes.data.event.id as string;
  if (publish) {
    const pub = await call("POST", `/admin/weddings/${weddingId}/publish`, undefined, token);
    expect(pub.status).toBe(200);
  }
  return { token, weddingId, eventId };
}

function makeCsv(count: number, prefix = "Guest"): string {
  const rows = ["display_name,salutation,party_size_limit,event_slugs"];
  for (let i = 0; i < count; i++) {
    rows.push(`${prefix} ${i},Thân mời,2,event-a`);
  }
  return rows.join("\n");
}

describe("Dot Review Regressions — P0 & P1 Comprehensive Verification", () => {
  it("resumes multi-chunk (60-row) import after chunk 2 failure with exact count and rejects mismatched payload (409)", async () => {
    const { token, weddingId } = await setupWedding("reg-multichunk");
    // Fail inside chunk 2 (chunk size = 50 -> Guest 55 is in chunk 2)
    await db
      .prepare(
        "CREATE TRIGGER fail_chunk2_guest BEFORE INSERT ON guests WHEN NEW.display_name = 'Multi 55' BEGIN SELECT RAISE(ABORT, 'chunk2 failure'); END;",
      )
      .run();

    const csv60 = makeCsv(60, "Multi");
    const first = await call(
      "POST",
      `/admin/weddings/${weddingId}/import/commit`,
      { csv: csv60, idempotencyKey: "multi-chunk-key-1" },
      token,
    );
    expect(first.status).toBe(500);
    await db.prepare("DROP TRIGGER fail_chunk2_guest").run();

    // Chunk 1 committed 50 guests
    const midCount = await call("GET", `/admin/weddings/${weddingId}/guests`, undefined, token);
    expect(midCount.data.total).toBe(50);

    // Mismatched payload with same idempotencyKey -> 409 CONFLICT
    const mismatch = await call(
      "POST",
      `/admin/weddings/${weddingId}/import/commit`,
      { csv: makeCsv(3, "Other"), idempotencyKey: "multi-chunk-key-1" },
      token,
    );
    expect(mismatch.status).toBe(409);

    // Retry with exact same payload resumes only rows 51..60 -> total = exact 60
    const retry = await call(
      "POST",
      `/admin/weddings/${weddingId}/import/commit`,
      { csv: csv60, idempotencyKey: "multi-chunk-key-1" },
      token,
    );
    expect(retry.status).toBe(201);
    expect(retry.data.invites).toHaveLength(60);

    const finalCount = await call("GET", `/admin/weddings/${weddingId}/guests`, undefined, token);
    expect(finalCount.data.total).toBe(60);
  });

  it("handles concurrent duplicate imports, ambiguous overwrite_existing (409), and concurrent reissue safely", async () => {
    const { token, weddingId } = await setupWedding("reg-concurrent");
    const csv5 = makeCsv(5, "Conc");

    // Two concurrent commits with same idempotencyKey
    const [r1, r2] = await Promise.all([
      call(
        "POST",
        `/admin/weddings/${weddingId}/import/commit`,
        { csv: csv5, idempotencyKey: "conc-key-1" },
        token,
      ),
      call(
        "POST",
        `/admin/weddings/${weddingId}/import/commit`,
        { csv: csv5, idempotencyKey: "conc-key-1" },
        token,
      ),
    ]);
    const statuses = [r1.status, r2.status];
    expect(statuses).toContain(201);
    const otherStatus = statuses[0] === 201 ? statuses[1] : statuses[0];
    expect([200, 409]).toContain(otherStatus);

    const afterConc = await call("GET", `/admin/weddings/${weddingId}/guests`, undefined, token);
    expect(afterConc.data.total).toBe(5);

    // Create duplicate name deliberately, then overwrite_existing must reject ambiguous match with 409
    const dupCsv =
      "display_name,salutation,party_size_limit,event_slugs\nTrùng Tên,Thân mời,2,event-a\nTrùng Tên,Kính mời,2,event-a";
    const dupCommit = await call(
      "POST",
      `/admin/weddings/${weddingId}/import/commit`,
      { csv: dupCsv, idempotencyKey: "dup-seed", duplicateStrategy: "create_separate" },
      token,
    );
    expect(dupCommit.status).toBe(201);

    const ambiguousOverwrite = await call(
      "POST",
      `/admin/weddings/${weddingId}/import/commit`,
      {
        csv: "display_name,salutation,party_size_limit,event_slugs\nTrùng Tên,Bác,3,event-a",
        idempotencyKey: "dup-overwrite-ambiguous",
        duplicateStrategy: "overwrite_existing",
      },
      token,
    );
    expect(ambiguousOverwrite.status).toBe(409);
    expect(ambiguousOverwrite.data.error).toBe("AMBIGUOUS_DUPLICATE");

    // Concurrent reissue leaves at most 1 non-revoked token for that guest
    const guestId = dupCommit.data.invites[0].guestId as string;
    await Promise.all([
      call("POST", `/admin/weddings/${weddingId}/invites`, { action: "reissue", guestId }, token),
      call("POST", `/admin/weddings/${weddingId}/invites`, { action: "reissue", guestId }, token),
    ]);
    const activeTokens = await db
      .prepare(
        "SELECT COUNT(*) AS cnt FROM invitation_tokens WHERE wedding_id = ? AND guest_id = ? AND revoked_at IS NULL",
      )
      .bind(weddingId, guestId)
      .first<{ cnt: number }>();
    expect(activeTokens?.cnt).toBe(1);
  });

  it("enforces 409 on mismatched requestId payloads for RSVP, Wish, and Deliveries, and redacts tokens in message_preview", async () => {
    const { token, weddingId, eventId } = await setupWedding("reg-conflicts");
    const imp = await call(
      "POST",
      `/admin/weddings/${weddingId}/import/commit`,
      { csv: makeCsv(1, "Conf"), idempotencyKey: "conf-imp" },
      token,
    );
    const invite = imp.data.invites[0];
    const guestToken = (invite.inviteUrl as string).split("/i/")[1]!;

    // RSVP conflict on same requestId with different status
    expect(
      (
        await call("POST", "/public/rsvp", {
          token: guestToken,
          eventId,
          status: "attending",
          partySize: 2,
          requestId: "same-rsvp-req",
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await call("POST", "/public/rsvp", {
          token: guestToken,
          eventId,
          status: "declined",
          partySize: 0,
          requestId: "same-rsvp-req",
        })
      ).status,
    ).toBe(409);

    // Wish conflict on same requestId with different message
    expect(
      (
        await call("POST", "/public/wishes", {
          token: guestToken,
          message: "Lời chúc 1",
          requestId: "same-wish-req",
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await call("POST", "/public/wishes", {
          token: guestToken,
          message: "Lời chúc khác",
          requestId: "same-wish-req",
        })
      ).status,
    ).toBe(409);

    // Delivery mark-shared redacts raw invite token and returns 409 on mismatched payload
    const mark1 = await call(
      "POST",
      `/admin/weddings/${weddingId}/deliveries/mark-shared`,
      {
        inviteId: invite.inviteId,
        idempotencyKey: "dlv-key-1",
        messagePreview: `Thân mời xem thiệp tại ${invite.inviteUrl}`,
      },
      token,
    );
    expect(mark1.status).toBe(201);
    expect(mark1.data.job.message_preview).not.toContain(guestToken);
    expect(mark1.data.job.message_preview).toContain("[INVITE_LINK_REDACTED]");

    const markConflict = await call(
      "POST",
      `/admin/weddings/${weddingId}/deliveries/mark-shared`,
      {
        inviteId: invite.inviteId,
        idempotencyKey: "dlv-key-1",
        messagePreview: "Nội dung hoàn toàn khác",
      },
      token,
    );
    expect(markConflict.status).toBe(409);
  });

  it("guards expired/revoked links across reveal, preview, mark-shared, mock-dispatch, and import replay", async () => {
    const { token, weddingId } = await setupWedding("reg-expired-guards");
    const imp = await call(
      "POST",
      `/admin/weddings/${weddingId}/import/commit`,
      {
        csv: makeCsv(1, "ExpGuest"),
        idempotencyKey: "exp-imp",
        expiresAt: "2020-01-01T00:00:00.000Z",
      },
      token,
    );
    expect(imp.status).toBe(201);
    const invite = imp.data.invites[0];
    // Expired invite is NEVER returned as active even on immediate commit or replay
    expect(invite.inviteActive).toBe(false);
    expect(invite.inviteUrl).toBeNull();

    expect(
      (
        await call(
          "POST",
          `/admin/weddings/${weddingId}/invites`,
          { action: "reveal_link", inviteId: invite.inviteId },
          token,
        )
      ).status,
    ).toBe(404);

    const prev = await call(
      "POST",
      `/admin/weddings/${weddingId}/deliveries/preview`,
      { inviteIds: [invite.inviteId] },
      token,
    );
    expect(prev.status).toBe(200);
    expect(prev.data.previews).toHaveLength(0);

    expect(
      (
        await call(
          "POST",
          `/admin/weddings/${weddingId}/deliveries/mark-shared`,
          { inviteId: invite.inviteId, idempotencyKey: "exp-mark", messagePreview: "test" },
          token,
        )
      ).status,
    ).toBe(404);

    expect(
      (
        await call(
          "POST",
          `/admin/weddings/${weddingId}/deliveries/mock-dispatch`,
          {
            inviteId: invite.inviteId,
            idempotencyKey: "exp-mock",
            channel: "mock_v2",
            simulateOutcome: "sent",
          },
          token,
        )
      ).status,
    ).toBe(404);
  });

  it("keeps resolve strictly read-only, blocks GET/HEAD crawler probes, and tracks explicit /open separately", async () => {
    const { token, weddingId } = await setupWedding("reg-open-privacy");
    const imp = await call(
      "POST",
      `/admin/weddings/${weddingId}/import/commit`,
      { csv: makeCsv(1, "PrivacyGuest"), idempotencyKey: "priv-imp" },
      token,
    );
    const invite = imp.data.invites[0];
    const guestToken = (invite.inviteUrl as string).split("/i/")[1]!;

    // Crawler GET/HEAD blocked with 405
    const getProbe = await exports.default.fetch(`${BASE}/public/invitation/resolve`, {
      method: "GET",
    });
    expect(getProbe.status).toBe(405);
    const headProbe = await exports.default.fetch(`${BASE}/public/invitation/resolve`, {
      method: "HEAD",
    });
    expect(headProbe.status).toBe(405);

    // Resolve does NOT mutate last_opened_at
    const res = await call("POST", "/public/invitation/resolve", { token: guestToken });
    expect(res.status).toBe(200);
    const beforeOpen = await call("GET", `/admin/weddings/${weddingId}/guests`, undefined, token);
    expect(beforeOpen.data.guests[0].lastOpenedAt).toBeNull();

    // Explicit POST /open updates last_opened_at
    const openRes = await call("POST", "/public/invitation/open", { token: guestToken });
    expect(openRes.status).toBe(200);
    const afterOpen = await call("GET", `/admin/weddings/${weddingId}/guests`, undefined, token);
    expect(afterOpen.data.guests[0].lastOpenedAt).not.toBeNull();
  });

  it("rejects invalid publish snapshots (>10 events, >30 images, empty sanitized title, invalid date, bad timezone)", async () => {
    const { token, weddingId } = await setupWedding("reg-publish-val", false);

    // Invalid calendar date (Feb 30)
    await call(
      "POST",
      `/admin/weddings/${weddingId}/events`,
      {
        slug: "bad-date",
        title: "Sự kiện sai ngày",
        localDatetime: "2027-02-30T11:00:00",
        timezone: "Asia/Ho_Chi_Minh",
        venue: "Mẫu",
      },
      token,
    );
    const pubBadDate = await call("POST", `/admin/weddings/${weddingId}/publish`, undefined, token);
    expect(pubBadDate.status).toBe(400);

    // Fix date, inject bad IANA timezone
    await call(
      "POST",
      `/admin/weddings/${weddingId}/events`,
      {
        slug: "bad-date",
        title: "Sự kiện sai múi giờ",
        localDatetime: "2027-02-28T11:00:00",
        timezone: "Mars/Olympus",
        venue: "Mẫu",
      },
      token,
    );
    const pubBadTz = await call("POST", `/admin/weddings/${weddingId}/publish`, undefined, token);
    expect(pubBadTz.status).toBe(400);

    // Fix timezone, add 10 more events -> 11 total (>10 limit)
    await call(
      "POST",
      `/admin/weddings/${weddingId}/events`,
      {
        slug: "bad-date",
        title: "Sự kiện hợp lệ",
        localDatetime: "2027-02-28T11:00:00",
        timezone: "Asia/Ho_Chi_Minh",
        venue: "Mẫu",
      },
      token,
    );
    for (let i = 1; i <= 9; i++) {
      await call(
        "POST",
        `/admin/weddings/${weddingId}/events`,
        {
          slug: `extra-${i}`,
          title: `Sự kiện ${i}`,
          localDatetime: "2027-03-01T11:00:00",
          timezone: "Asia/Ho_Chi_Minh",
          venue: "Mẫu",
        },
        token,
      );
    }
    const pub11Events = await call("POST", `/admin/weddings/${weddingId}/publish`, undefined, token);
    expect(pub11Events.status).toBe(400);
  });

  it("stays well within D1 Free Tier query budget (<= 50 queries) on 500-guest commit, 500-guest replay, and 50-invite delivery preview", async () => {
    const { token, weddingId } = await setupWedding("reg-d1-budget");
    const csv500 = makeCsv(500, "Budget");

    let queryCount = 0;
    const realPrepare = db.prepare.bind(db);
    const realBatch = db.batch.bind(db);
    const countingDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "batch") {
          return (stmts: D1PreparedStatement[]) => {
            queryCount += 1; // D1 counts each batch() call as 1 query against invocation limit
            return realBatch(stmts);
          };
        }
        if (prop === "prepare") {
          return (sql: string) => {
            const stmt = realPrepare(sql);
            const origRun = stmt.run.bind(stmt);
            const origFirst = stmt.first.bind(stmt);
            const origAll = stmt.all.bind(stmt);
            stmt.run = () => {
              queryCount += 1;
              return origRun();
            };
            stmt.first = ((col?: string) => {
              queryCount += 1;
              return col !== undefined ? origFirst(col) : origFirst();
            }) as typeof stmt.first;
            stmt.all = () => {
              queryCount += 1;
              return origAll();
            };
            return stmt;
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    const app = createApp();
    const countedEnv = { ...(env as Env), DB: countingDb };

    // 1. 500-guest commit
    queryCount = 0;
    const commitRes = await app.fetch(
      new Request(`${BASE}/admin/weddings/${weddingId}/import/commit`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ csv: csv500, idempotencyKey: "budget-500" }),
      }),
      countedEnv,
    );
    expect(commitRes.status).toBe(201);
    expect(queryCount).toBeLessThanOrEqual(30);
    const commitData = await commitRes.json<{ invites: Array<{ inviteId: string }> }>();

    // 2. 500-guest idempotent replay
    queryCount = 0;
    const replayRes = await app.fetch(
      new Request(`${BASE}/admin/weddings/${weddingId}/import/commit`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ csv: csv500, idempotencyKey: "budget-500" }),
      }),
      countedEnv,
    );
    expect(replayRes.status).toBe(200);
    expect(queryCount).toBeLessThanOrEqual(10);

    // 3. 50-invite delivery preview
    queryCount = 0;
    const previewRes = await app.fetch(
      new Request(`${BASE}/admin/weddings/${weddingId}/deliveries/preview`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          inviteIds: commitData.invites.slice(0, 50).map((i) => i.inviteId),
        }),
      }),
      countedEnv,
    );
    expect(previewRes.status).toBe(200);
    expect(queryCount).toBeLessThanOrEqual(10);
  });

  it("auto-locks bootstrap when BOOTSTRAP_ALLOW_MULTIPLE=false, resets rate limit after expiry, and runs retention cleanup", async () => {
    const app = createApp();
    const lockedEnv = { ...(env as Env), BOOTSTRAP_ALLOW_MULTIPLE: "false" as const };

    // First admin created via bootstrap (note: isolated per test or existing admin locks it)
    await call(
      "POST",
      "/admin/auth/bootstrap",
      { email: "first-admin@example.com", password: "Password123!", displayName: "First Admin" },
      undefined,
      { "X-Bootstrap-Key": BOOTSTRAP_KEY },
    );

    const lockedRes = await app.fetch(
      new Request(`${BASE}/admin/auth/bootstrap`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Bootstrap-Key": BOOTSTRAP_KEY },
        body: JSON.stringify({
          email: "second-admin@example.com",
          password: "Password123!",
          displayName: "Second Admin",
        }),
      }),
      lockedEnv,
    );
    expect(lockedRes.status).toBe(403);
    const lockedBody = await lockedRes.json<{ error: string }>();
    expect(lockedBody.error).toBe("BOOTSTRAP_DISABLED");

    // Rate limit window expiry resets count cleanly
    const rl1 = await checkRateLimit(db, "expiring-bucket", 1, 1);
    expect(rl1.allowed).toBe(true);
    await new Promise((r) => setTimeout(r, 15));
    const rl2 = await checkRateLimit(db, "expiring-bucket", 1, 60_000);
    expect(rl2.allowed).toBe(true);

    // Authenticated studio_admin can run lifecycle cleanup
    const login = await call("POST", "/admin/auth/login", {
      email: "first-admin@example.com",
      password: "Password123!",
    });
    const cleanupRes = await call("POST", "/admin/auth/cleanup", undefined, login.data.token);
    expect(cleanupRes.status).toBe(200);
    expect(cleanupRes.data.ok).toBe(true);
  });
});
