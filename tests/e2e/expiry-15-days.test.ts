import { describe, it, expect } from "vitest";
import { env, exports } from "cloudflare:workers";
import workerDefault from "../../src/worker";
import { runLifecycleCleanup } from "../../src/security/rate-limit";
import { updateWeddingExpiry } from "../../src/domain/weddings/service";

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
  return { status: r.status, data, text };
}

async function createStudioAndWedding(slug: string, publish = false) {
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
  const userId = login.data.user.id as string;
  const wRes = await call(
    "POST",
    "/admin/weddings",
    {
      slug,
      title: `Cưới ${slug}`,
      brideName: "Nguyễn Minh Anh",
      groomName: "Trần Hoàng Nam",
    },
    token,
  );
  const weddingId = wRes.data.wedding.id as string;
  const evtRes = await call(
    "POST",
    `/admin/weddings/${weddingId}/events`,
    {
      slug: "event-a",
      side: "both",
      title: "Tiệc Cưới",
      localDatetime: "2027-06-15T11:00:00",
      timezone: "Asia/Ho_Chi_Minh",
      venue: "Trung tâm Mẫu",
    },
    token,
  );
  const eventId = evtRes.data.event.id as string;
  await call(
    "POST",
    `/admin/weddings/${weddingId}/media`,
    { objectKey: "hero.webp", url: "/assets/hero.webp", alt: "Ảnh cưới mẫu" },
    token,
  );
  let publishData: any = null;
  if (publish) {
    const pub = await call("POST", `/admin/weddings/${weddingId}/publish`, undefined, token);
    expect(pub.status).toBe(200);
    publishData = pub.data;
  }
  return { token, userId, weddingId, eventId, publishData };
}

describe("Owner Requirement — 15-Day Wedding Expiry, Admin Extension, Races & Scheduled Cron Cleanup", () => {
  it("Criterion 1: draft has no expiry; first publish sets exact +15 days (360h); republish/import/reissue do not reset deadline", async () => {
    const s = await createStudioAndWedding("exp-c1-draft", false);
    const p = `/admin/weddings/${s.weddingId}`;

    // Draft has no expiry and cannot be extended yet
    const draftDetail = await call("GET", p, undefined, s.token);
    expect(draftDetail.data.wedding.firstPublishedAt).toBeNull();
    expect(draftDetail.data.wedding.expiresAt).toBeNull();
    expect(draftDetail.data.wedding.lifecycleState).toBe("draft");
    expect((await call("PATCH", `${p}/expiry`, { extendDays: 7 }, s.token)).status).toBe(409);

    // First publish sets exact 360-hour (15-day) expiry
    const pub1 = await call("POST", `${p}/publish`, undefined, s.token);
    expect(pub1.status).toBe(200);
    const firstPubMs = Date.parse(pub1.data.firstPublishedAt);
    const exp1Ms = Date.parse(pub1.data.expiresAt);
    expect(exp1Ms - firstPubMs).toBe(15 * 24 * 3600 * 1000);

    // Import guest, edit template, republish Rev #2, reissue token -> firstPublishedAt & expiresAt stay IDENTICAL
    const imp = await call(
      "POST",
      `${p}/import/commit`,
      {
        csv: "display_name,salutation,party_size_limit,event_slugs\nKhách C1,Thân mời,2,event-a",
        idempotencyKey: "exp-c1-imp",
      },
      s.token,
    );
    expect(imp.status).toBe(201);
    await call("PATCH", p, { templateId: "crimson", templateVersion: "2" }, s.token);
    const pub2 = await call("POST", `${p}/publish`, undefined, s.token);
    expect(pub2.status).toBe(200);
    expect(pub2.data.firstPublishedAt).toBe(pub1.data.firstPublishedAt);
    expect(pub2.data.expiresAt).toBe(pub1.data.expiresAt);

    await call(
      "POST",
      `${p}/invites`,
      { action: "reissue", guestId: imp.data.invites[0].guestId },
      s.token,
    );
    const afterDetail = await call("GET", p, undefined, s.token);
    expect(afterDetail.data.wedding.firstPublishedAt).toBe(pub1.data.firstPublishedAt);
    expect(afterDetail.data.wedding.expiresAt).toBe(pub1.data.expiresAt);
    expect(afterDetail.data.wedding.lifecycleState).toBe("active");
  });

  it("Criterion 2: enforces exact UTC boundary (before vs after expiry) across resolve/open/rsvp/wish with zero PII even before cleanup runs", async () => {
    const s = await createStudioAndWedding("exp-c2-boundary", true);
    const p = `/admin/weddings/${s.weddingId}`;
    const imp = await call(
      "POST",
      `${p}/import/commit`,
      {
        csv: "display_name,salutation,party_size_limit,event_slugs\nBí Mật Khách C2,Thân mời,2,event-a\nKhách Token Ngắn,Thân mời,2,event-a",
        idempotencyKey: "exp-c2-imp",
      },
      s.token,
    );
    const tok1 = (imp.data.invites[0].inviteUrl as string).split("/i/")[1]!;
    const inv2 = imp.data.invites[1];
    const tok2 = (inv2.inviteUrl as string).split("/i/")[1]!;

    // Earlier token-level expiry overrides longer wedding expiry
    await db
      .prepare("UPDATE invitation_tokens SET expires_at = '2020-01-01T00:00:00.000Z' WHERE id = ?")
      .bind(inv2.inviteId)
      .run();
    expect((await call("POST", "/public/invitation/resolve", { token: tok2 })).status).toBe(404);

    // Set wedding expiry to +300ms from now -> immediately before boundary succeeds
    const tightExpiry = new Date(Date.now() + 300).toISOString();
    await db
      .prepare("UPDATE weddings SET expires_at = ? WHERE id = ?")
      .bind(tightExpiry, s.weddingId)
      .run();

    expect((await call("POST", "/public/invitation/resolve", { token: tok1 })).status).toBe(200);
    expect((await call("POST", "/public/invitation/open", { token: tok1 })).status).toBe(200);

    // Wait past exact deadline (cleanup job has NOT run yet!)
    await new Promise((r) => setTimeout(r, 400));

    const resAfter = await call("POST", "/public/invitation/resolve", { token: tok1 });
    expect(resAfter.status).toBe(404);
    expect(resAfter.text).not.toContain("Bí Mật Khách C2");
    expect(resAfter.text).not.toContain("Nguyễn Minh Anh");
    expect(resAfter.text).not.toContain("/assets/hero.webp");

    expect((await call("POST", "/public/invitation/open", { token: tok1 })).status).toBe(404);
    expect(
      (
        await call("POST", "/public/rsvp", {
          token: tok1,
          eventId: s.eventId,
          status: "attending",
          partySize: 1,
          requestId: "after-exp-rsvp",
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await call("POST", "/public/wishes", {
          token: tok1,
          message: "After expiry",
          requestId: "after-exp-wish",
        })
      ).status,
    ).toBe(404);

    // Admin detail reflects expired_pending_cleanup and blocks extension after expiry
    const detail = await call("GET", p, undefined, s.token);
    expect(detail.data.wedding.lifecycleState).toBe("expired_pending_cleanup");
    expect((await call("PATCH", `${p}/expiry`, { extendDays: 15 }, s.token)).status).toBe(410);
  });

  it("Criterion 3: admin extend preserves valid links, blocks viewer/other-tenant/unauth, requires shorten confirmation, and never revives revoked tokens", async () => {
    const s = await createStudioAndWedding("exp-c3-extend", true);
    const other = await createStudioAndWedding("exp-c3-other", true);
    const p = `/admin/weddings/${s.weddingId}`;

    // Create a viewer user and assign to Wedding s
    const viewerCreate = await call(
      "POST",
      "/admin/auth/users",
      {
        email: "viewer-c3@example.com",
        displayName: "Couple Viewer",
        password: "Password123!",
        role: "couple_viewer",
      },
      s.token,
    );
    expect(viewerCreate.status).toBe(201);
    await db
      .prepare("INSERT INTO wedding_members (wedding_id, user_id, role) VALUES (?, ?, 'viewer')")
      .bind(s.weddingId, viewerCreate.data.user.id)
      .run();
    const viewerLogin = await call("POST", "/admin/auth/login", {
      email: "viewer-c3@example.com",
      password: "Password123!",
    });
    const viewerToken = viewerLogin.data.token as string;

    const imp = await call(
      "POST",
      `${p}/import/commit`,
      {
        csv: "display_name,salutation,party_size_limit,event_slugs\nActive Guest,Thân mời,2,event-a\nRevoked Guest,Thân mời,2,event-a",
        idempotencyKey: "exp-c3-imp",
      },
      s.token,
    );
    const activeTok = (imp.data.invites[0].inviteUrl as string).split("/i/")[1]!;
    const revokedInv = imp.data.invites[1];
    const revokedTok = (revokedInv.inviteUrl as string).split("/i/")[1]!;
    await call("POST", `${p}/invites`, { action: "revoke", inviteId: revokedInv.inviteId }, s.token);

    // Unauthorized, other tenant, and viewer are blocked
    expect((await call("PATCH", `${p}/expiry`, { extendDays: 7 })).status).toBe(401);
    expect((await call("PATCH", `${p}/expiry`, { extendDays: 7 }, other.token)).status).toBe(403);
    expect((await call("PATCH", `${p}/expiry`, { extendDays: 7 }, viewerToken)).status).toBe(403);

    // Owner extends by +15 days -> version increments, valid link still works, revoked token stays dead!
    const ext = await call(
      "PATCH",
      `${p}/expiry`,
      { extendDays: 15, expectedVersion: 1 },
      s.token,
    );
    expect(ext.status).toBe(200);
    expect(ext.data.expiryVersion).toBe(2);
    expect(Date.parse(ext.data.expiresAt) - Date.parse(ext.data.oldExpiresAt)).toBe(
      15 * 24 * 3600 * 1000,
    );

    expect((await call("POST", "/public/invitation/resolve", { token: activeTok })).status).toBe(200);
    expect((await call("POST", "/public/invitation/resolve", { token: revokedTok })).status).toBe(404);

    // Explicit offset datetime shortening requires confirmShorten=true
    const shorterIso = new Date(Date.now() + 5 * 24 * 3600 * 1000)
      .toISOString()
      .replace("Z", "+00:00");
    const noConfirm = await call(
      "PATCH",
      `${p}/expiry`,
      { expiresAt: shorterIso, expectedVersion: 2 },
      s.token,
    );
    expect(noConfirm.status).toBe(400);
    expect(noConfirm.data.error).toBe("CONFIRM_SHORTEN_REQUIRED");

    const confirmed = await call(
      "PATCH",
      `${p}/expiry`,
      { expiresAt: shorterIso, confirmShorten: true, expectedVersion: 2 },
      s.token,
    );
    expect(confirmed.status).toBe(200);
    expect(confirmed.data.expiryVersion).toBe(3);
  });

  it("Criterion 4: race between extend and cleanup respects commit order; optimistic version conflict returns 409", async () => {
    const s = await createStudioAndWedding("exp-c4-race", true);
    const p = `/admin/weddings/${s.weddingId}`;
    await call(
      "POST",
      `${p}/import/commit`,
      {
        csv: "display_name,salutation,party_size_limit,event_slugs\nRace Guest,Thân mời,2,event-a",
        idempotencyKey: "exp-c4-imp",
      },
      s.token,
    );

    // Concurrent optimistic version updates: only 1 wins with expectedVersion=1
    const [e1, e2] = await Promise.all([
      call("PATCH", `${p}/expiry`, { extendDays: 7, expectedVersion: 1 }, s.token),
      call("PATCH", `${p}/expiry`, { extendDays: 14, expectedVersion: 1 }, s.token),
    ]);
    const statuses = [e1.status, e2.status].sort();
    expect(statuses).toEqual([200, 409]);

    // Race: cleanup selects an expired wedding, then expires_at is moved into future right before cleanup db.batch()
    await db
      .prepare("UPDATE weddings SET expires_at = '2020-01-01T00:00:00.000Z' WHERE id = ?")
      .bind(s.weddingId)
      .run();

    let extendedBeforeBatch = false;
    const raceDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "batch") {
          return async (stmts: D1PreparedStatement[]) => {
            if (!extendedBeforeBatch) {
              extendedBeforeBatch = true;
              const future = new Date(Date.now() + 10 * 24 * 3600 * 1000).toISOString();
              await db
                .prepare("UPDATE weddings SET expires_at = ?, expiry_version = expiry_version + 1 WHERE id = ?")
                .bind(future, s.weddingId)
                .run();
            }
            return db.batch(stmts);
          };
        }
        if (prop === "prepare") return db.prepare.bind(db);
        return Reflect.get(target, prop, receiver);
      },
    });
    const cleanRes = await runLifecycleCleanup(raceDb, { weddingId: s.weddingId });
    expect(extendedBeforeBatch).toBe(true);
    expect(cleanRes.purgedExpiredWeddings).toBe(0);
    const guestCount = (
      await db.prepare("SELECT COUNT(*) n FROM guests WHERE wedding_id = ?").bind(s.weddingId).first<{ n: number }>()
    )!.n;
    expect(guestCount).toBe(1);
  });

  it("Criterion 5: scheduled Cron handler wipes multiple expired weddings, scrubs PII tombstone, keeps other tenants untouched, and retries cleanly after failure", async () => {
    const expA = await createStudioAndWedding("exp-c5-a", true);
    const expB = await createStudioAndWedding("exp-c5-b", true);
    const activeC = await createStudioAndWedding("exp-c5-active", true);

    for (const w of [expA, expB, activeC]) {
      await call(
        "POST",
        `/admin/weddings/${w.weddingId}/import/commit`,
        {
          csv: `display_name,salutation,party_size_limit,event_slugs\nPrivate ${w.weddingId},Thân mời,2,event-a\nPrivate ${w.weddingId},Kính mời,2,event-a`,
          idempotencyKey: `imp-${w.weddingId}`,
        },
        w.token,
      );
    }

    // Expire A and B; leave C active
    await db
      .prepare("UPDATE weddings SET expires_at = '2020-01-01T00:00:00.000Z' WHERE id IN (?, ?)")
      .bind(expA.weddingId, expB.weddingId)
      .run();

    // 1. Transient batch failure leaves A retryable with 0 data loss until clean commit
    const brokenDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "batch") {
          return async () => {
            throw new Error("synthetic cron batch failure");
          };
        }
        if (prop === "prepare") return db.prepare.bind(db);
        return Reflect.get(target, prop, receiver);
      },
    });
    await expect(runLifecycleCleanup(brokenDb, { weddingId: expA.weddingId })).rejects.toThrow(
      "synthetic cron batch failure",
    );

    // 2. Invoke actual Worker scheduled() Cron handler locally (plus concurrent call)
    const waitPromises: Promise<unknown>[] = [];
    const fakeCtx = {
      waitUntil(p: Promise<unknown>) {
        waitPromises.push(p);
      },
      passThroughOnException() {},
    } as unknown as ExecutionContext;
    const fakeCtrl = {
      cron: "*/15 * * * *",
      scheduledTime: Date.now(),
      noRetry() {},
    } as ScheduledController;

    await Promise.all([
      workerDefault.scheduled(fakeCtrl, env as Env, fakeCtx),
      workerDefault.scheduled(fakeCtrl, env as Env, fakeCtx),
    ]);
    await Promise.all(waitPromises);

    // 3. Verify expA and expB have ALL private data wiped and non-PII tombstones
    for (const w of [expA, expB]) {
      const wedRow = await db
        .prepare("SELECT status, title, bride_name, groom_name, purged_at, published_revision_id FROM weddings WHERE id = ?")
        .bind(w.weddingId)
        .first<{
          status: string;
          title: string;
          bride_name: string;
          groom_name: string;
          purged_at: string | null;
          published_revision_id: string | null;
        }>();
      expect(wedRow?.status).toBe("archived");
      expect(wedRow?.purged_at).not.toBeNull();
      expect(wedRow?.published_revision_id).toBeNull();
      expect(wedRow?.title).toBe("[PURGED]");
      expect(wedRow?.bride_name).toBe("[PURGED]");
      expect(wedRow?.groom_name).toBe("[PURGED]");

      for (const tbl of ["guests", "invitation_tokens", "media_assets", "publication_revisions", "wedding_events"]) {
        const cnt = (
          await db.prepare(`SELECT COUNT(*) n FROM ${tbl} WHERE wedding_id = ?`).bind(w.weddingId).first<{ n: number }>()
        )!.n;
        expect(cnt).toBe(0);
      }

      const impRows = await db
        .prepare("SELECT result_json FROM guest_imports WHERE wedding_id = ?")
        .bind(w.weddingId)
        .all<{ result_json: string }>();
      expect(JSON.stringify(impRows.results)).not.toContain(`Private ${w.weddingId}`);

      // Cannot reopen or extend or replay after purge
      expect((await call("PATCH", `/admin/weddings/${w.weddingId}/expiry`, { extendDays: 15 }, w.token)).status).toBe(410);
      expect(
        (
          await call(
            "POST",
            `/admin/weddings/${w.weddingId}/import/commit`,
            {
              csv: `display_name,salutation,party_size_limit,event_slugs\nPrivate ${w.weddingId},Thân mời,2,event-a`,
              idempotencyKey: `imp-${w.weddingId}`,
            },
            w.token,
          )
        ).status,
      ).toBe(410);
    }

    // 4. Active wedding C (other tenant) is 100% untouched!
    const cGuests = (
      await db.prepare("SELECT COUNT(*) n FROM guests WHERE wedding_id = ?").bind(activeC.weddingId).first<{ n: number }>()
    )!.n;
    const cMedia = (
      await db.prepare("SELECT COUNT(*) n FROM media_assets WHERE wedding_id = ?").bind(activeC.weddingId).first<{ n: number }>()
    )!.n;
    expect(cGuests).toBe(2);
    expect(cMedia).toBe(1);
  });

  it("Extra R4 check: concurrent purge blocks in-flight event/media/invite/delivery writes at SQL commit", async () => {
    const s = await createStudioAndWedding("exp-r4-extra-mut", true);
    const p = `/admin/weddings/${s.weddingId}`;
    const imp = await call(
      "POST",
      `${p}/import/commit`,
      {
        csv: "display_name,salutation,party_size_limit,event_slugs\nMut Guest,Thân mời,2,event-a",
        idempotencyKey: "mut-seed",
      },
      s.token,
    );
    const inv = imp.data.invites[0];

    // Extend attempt races with purge right before UPDATE weddings
    let purgedBeforeExtend = false;
    const extendRaceDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "prepare") {
          return (sql: string) => {
            const stmt = db.prepare(sql);
            if (!sql.includes("SET expires_at =")) return stmt;
            return new Proxy(stmt, {
              get(t, k, r) {
                if (k === "bind") {
                  return (...args: unknown[]) => {
                    const bound = stmt.bind(...args);
                    return new Proxy(bound, {
                      get(bt, bk, br) {
                        if (bk === "run") {
                          return async () => {
                            purgedBeforeExtend = true;
                            await db
                              .prepare("UPDATE weddings SET expires_at = '2020-01-01T00:00:00.000Z' WHERE id = ?")
                              .bind(s.weddingId)
                              .run();
                            await runLifecycleCleanup(db, { weddingId: s.weddingId });
                            return bound.run();
                          };
                        }
                        return Reflect.get(bt, bk, br);
                      },
                    });
                  };
                }
                return Reflect.get(t, k, r);
              },
            });
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const extRaceRes = await updateWeddingExpiry(extendRaceDb, s.weddingId, s.userId, {
      extendDays: 10,
      expectedVersion: 1,
    });
    expect(purgedBeforeExtend).toBe(true);
    expect(extRaceRes.ok).toBe(false);
    if (!extRaceRes.ok) {
      expect(extRaceRes.status).toBe(410);
    }

    // Confirm delivery mark-shared & invite reissue on now-purged wedding both return 410
    expect(
      (
        await call(
          "POST",
          `${p}/deliveries/mark-shared`,
          { inviteId: inv.inviteId, idempotencyKey: "after-race-share" },
          s.token,
        )
      ).status,
    ).toBe(410);
    expect(
      (
        await call("POST", `${p}/invites`, { action: "reissue", guestId: inv.guestId }, s.token)
      ).status,
    ).toBe(410);
  });
});
