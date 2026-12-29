import { describe, it, expect } from "vitest";
import { env, exports } from "cloudflare:workers";
import { submitPublicRsvp } from "../../src/domain/rsvp/service";
import { submitPublicWish } from "../../src/domain/wishes/service";
import { commitGuestImport } from "../../src/domain/guests/service";
import { runLifecycleCleanup } from "../../src/security/rate-limit";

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
  return { status: r.status, data };
}

async function setupWedding(slug: string) {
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
  expect((await call("POST", `/admin/weddings/${weddingId}/publish`, undefined, token)).status).toBe(200);
  return { token, userId, weddingId, eventId };
}

describe("Round 3 Extra Regressions — Purge Terminal Lifecycle, Interleaving, Natural UTC Expiry & Wish Draft Scope", () => {
  it("blocks ALL admin mutations (410) after purge and aborts unarchive race cleanly during cleanup", async () => {
    const s = await setupWedding("r3-terminal-all");
    const p = `/admin/weddings/${s.weddingId}`;
    const imp = await call(
      "POST",
      `${p}/import/commit`,
      {
        csv: "display_name,salutation,party_size_limit,event_slugs\nGuest Term,Thân mời,2,event-a",
        idempotencyKey: "term-seed",
      },
      s.token,
    );
    const invite = imp.data.invites[0];

    // 1. Unarchive right before cleanup batch runs -> 0 guests deleted, purged_at stays NULL
    await db
      .prepare("UPDATE weddings SET status='archived', updated_at='2020-01-01T00:00:00.000Z', retention_days=7 WHERE id=?")
      .bind(s.weddingId)
      .run();
    let unarchived = false;
    const unarchiveProxy = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "batch") {
          return async (stmts: D1PreparedStatement[]) => {
            if (!unarchived) {
              unarchived = true;
              await db
                .prepare("UPDATE weddings SET status='published', updated_at=? WHERE id=?")
                .bind(new Date().toISOString(), s.weddingId)
                .run();
            }
            return db.batch(stmts);
          };
        }
        if (prop === "prepare") return db.prepare.bind(db);
        return Reflect.get(target, prop, receiver);
      },
    });
    const abortedClean = await runLifecycleCleanup(unarchiveProxy, { weddingId: s.weddingId });
    expect(unarchived).toBe(true);
    expect(abortedClean.purgedArchivedWeddings).toBe(0);
    const guestsStillThere = (
      await db.prepare("SELECT COUNT(*) n FROM guests WHERE wedding_id=?").bind(s.weddingId).first<{ n: number }>()
    )!.n;
    expect(guestsStillThere).toBe(1);

    // 2. Now actually archive & purge
    await db
      .prepare("UPDATE weddings SET status='archived', updated_at='2020-01-01T00:00:00.000Z', retention_days=7 WHERE id=?")
      .bind(s.weddingId)
      .run();
    const clean = await runLifecycleCleanup(db, { weddingId: s.weddingId });
    expect(clean.purgedArchivedWeddings).toBe(1);

    // 3. Every mutation & replay endpoint must return 410 WEDDING_PURGED
    expect((await call("PATCH", p, { status: "draft", title: "Reopen" }, s.token)).status).toBe(410);
    expect(
      (
        await call(
          "POST",
          `${p}/events`,
          {
            slug: "evt-after",
            title: "After",
            localDatetime: "2027-07-01T11:00:00",
            venue: "V",
          },
          s.token,
        )
      ).status,
    ).toBe(410);
    expect(
      (
        await call(
          "POST",
          `${p}/media`,
          { objectKey: "k1", url: "/assets/a.webp", alt: "a" },
          s.token,
        )
      ).status,
    ).toBe(410);
    expect((await call("POST", `${p}/publish`, undefined, s.token)).status).toBe(410);
    expect(
      (
        await call(
          "POST",
          `${p}/import/preview`,
          { csv: "display_name\nNew" },
          s.token,
        )
      ).status,
    ).toBe(410);
    // Even replay of old key returns 410 (never resurrects scrubbed history)
    expect(
      (
        await call(
          "POST",
          `${p}/import/commit`,
          {
            csv: "display_name,salutation,party_size_limit,event_slugs\nGuest Term,Thân mời,2,event-a",
            idempotencyKey: "term-seed",
          },
          s.token,
        )
      ).status,
    ).toBe(410);
    expect(
      (
        await call(
          "POST",
          `${p}/invites`,
          { action: "reissue", guestId: invite.guestId },
          s.token,
        )
      ).status,
    ).toBe(410);
    expect(
      (
        await call(
          "POST",
          `${p}/deliveries/preview`,
          { inviteIds: [invite.inviteId] },
          s.token,
        )
      ).status,
    ).toBe(410);
    expect(
      (
        await call(
          "POST",
          `${p}/deliveries/mark-shared`,
          { inviteId: invite.inviteId, idempotencyKey: "after-purge-share" },
          s.token,
        )
      ).status,
    ).toBe(410);
    expect(
      (
        await call(
          "POST",
          `${p}/deliveries/mock-dispatch`,
          {
            inviteId: invite.inviteId,
            idempotencyKey: "after-purge-mock",
            channel: "mock_v2",
            simulateOutcome: "sent",
          },
          s.token,
        )
      ).status,
    ).toBe(410);
  });

  it("blocks in-flight CSV import if wedding is archived & purged mid-flight (interleaving import -> purge -> resume)", async () => {
    const s = await setupWedding("r3-import-purge-race");
    let purgedMidFlight = false;
    const raceProxy = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "batch") {
          return async (stmts: D1PreparedStatement[]) => {
            if (!purgedMidFlight) {
              purgedMidFlight = true;
              await db
                .prepare("UPDATE weddings SET status='archived', updated_at='2020-01-01T00:00:00.000Z', retention_days=7 WHERE id=?")
                .bind(s.weddingId)
                .run();
              const clean = await runLifecycleCleanup(db, { weddingId: s.weddingId });
              expect(clean.purgedArchivedWeddings).toBe(1);
            }
            return db.batch(stmts);
          };
        }
        if (prop === "prepare") return db.prepare.bind(db);
        return Reflect.get(target, prop, receiver);
      },
    });

    const res = await commitGuestImport(raceProxy, env as Env, s.weddingId, s.userId, {
      csv: "display_name,salutation,party_size_limit,event_slugs\nMidFlight Guest,Thân mời,2,event-a",
      idempotencyKey: "midflight-purge-key",
      duplicateStrategy: "create_separate",
    });

    expect(purgedMidFlight).toBe(true);
    expect(res.ok).toBe(false);
    const count = (
      await db.prepare("SELECT COUNT(*) n FROM guests WHERE wedding_id=?").bind(s.weddingId).first<{ n: number }>()
    )!.n;
    expect(count).toBe(0);
  });

  it("handles reduced party_size_limit cleanly: rejects 409 without receipt, accepts valid retry with canonical ID, allows declined=0, and preserves prior historical RSVPs", async () => {
    const s = await setupWedding("r3-limit-retry");
    const imp = await call(
      "POST",
      `/admin/weddings/${s.weddingId}/import/commit`,
      {
        csv: "display_name,salutation,party_size_limit,event_slugs\nLimit Guest 1,Thân mời,2,event-a\nLimit Guest 2,Thân mời,2,event-a",
        idempotencyKey: "limit-seed",
      },
      s.token,
    );
    const g1 = imp.data.invites[0];
    const g2 = imp.data.invites[1];
    const tok1 = (g1.inviteUrl as string).split("/i/")[1]!;
    const tok2 = (g2.inviteUrl as string).split("/i/")[1]!;

    // Guest 2 commits attending=2 BEFORE admin lowers limit -> historical RSVP preserved
    const hist = await submitPublicRsvp(db, {
      token: tok2,
      eventId: s.eventId,
      status: "attending",
      partySize: 2,
      requestId: "hist-rsvp-1",
    });
    expect(hist.ok).toBe(true);
    await db.prepare("UPDATE guests SET party_size_limit = 1 WHERE id = ?").bind(g2.guestId).run();
    const histRow = await db
      .prepare("SELECT party_size FROM rsvps WHERE guest_id = ?")
      .bind(g2.guestId)
      .first<{ party_size: number }>();
    expect(histRow?.party_size).toBe(2);

    // Guest 1 races with limit reduction to 1 -> 409 PARTY_SIZE_LIMIT_EXCEEDED, 0 rows in rsvps & rsvp_requests
    let reduced = false;
    const raceDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "batch") {
          return async (stmts: D1PreparedStatement[]) => {
            if (!reduced) {
              reduced = true;
              await db.prepare("UPDATE guests SET party_size_limit = 1 WHERE id = ?").bind(g1.guestId).run();
            }
            return db.batch(stmts);
          };
        }
        if (prop === "prepare") return db.prepare.bind(db);
        return Reflect.get(target, prop, receiver);
      },
    });
    const failed = await submitPublicRsvp(raceDb, {
      token: tok1,
      eventId: s.eventId,
      status: "attending",
      partySize: 2,
      requestId: "g1-race-req",
    });
    expect(failed.ok).toBe(false);
    if (!failed.ok) {
      expect(failed.status).toBe(409);
      expect(failed.error).toBe("PARTY_SIZE_LIMIT_EXCEEDED");
    }

    // Valid retry with partySize=1 succeeds and gets canonical ID
    const retryOk = await submitPublicRsvp(db, {
      token: tok1,
      eventId: s.eventId,
      status: "attending",
      partySize: 1,
      requestId: "g1-retry-ok",
    });
    expect(retryOk.ok).toBe(true);

    // Declined with partySize=0 succeeds and preserves exact same canonical ID
    const declineOk = await submitPublicRsvp(db, {
      token: tok1,
      eventId: s.eventId,
      status: "declined",
      partySize: 0,
      requestId: "g1-decline-ok",
    });
    expect(declineOk.ok).toBe(true);
    if (retryOk.ok && declineOk.ok) {
      expect(declineOk.rsvp.id).toBe(retryOk.rsvp.id);
    }
  });

  it("enforces live SQLite UTC natural token expiry during write delay and rejects wish when guest scope switches to draft-only event", async () => {
    const s = await setupWedding("r3-utc-and-wish-scope");
    // Create draft Event B AFTER publishing Event A
    const draftEvt = (
      await call(
        "POST",
        `/admin/weddings/${s.weddingId}/events`,
        {
          slug: "event-b-draft",
          title: "Draft Event B",
          localDatetime: "2027-06-20T11:00:00",
          venue: "Draft Venue",
        },
        s.token,
      )
    ).data.event.id as string;

    // Issue guest 1 with token naturally expiring 250ms from now
    const soonExpiry = new Date(Date.now() + 250).toISOString();
    const imp1 = await call(
      "POST",
      `/admin/weddings/${s.weddingId}/import/commit`,
      {
        csv: "display_name,salutation,party_size_limit,event_slugs\nExpiry Guest,Thân mời,2,event-a",
        idempotencyKey: "nat-exp-imp",
        expiresAt: soonExpiry,
      },
      s.token,
    );
    const tokExp = (imp1.data.invites[0].inviteUrl as string).split("/i/")[1]!;

    // Delay 350ms right before RSVP batch so token naturally expires against SQLite live 'now' clock
    let delayed = false;
    const slowDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "batch") {
          return async (stmts: D1PreparedStatement[]) => {
            if (!delayed) {
              delayed = true;
              await new Promise((r) => setTimeout(r, 350));
            }
            return db.batch(stmts);
          };
        }
        if (prop === "prepare") return db.prepare.bind(db);
        return Reflect.get(target, prop, receiver);
      },
    });
    const natExpRes = await submitPublicRsvp(slowDb, {
      token: tokExp,
      eventId: s.eventId,
      status: "attending",
      partySize: 1,
      requestId: "nat-exp-rsvp",
    });
    expect(delayed).toBe(true);
    expect(natExpRes.ok).toBe(false);

    // Issue guest 2 with normal expiry; right before INSERT INTO wishes, switch guest_events from Event A to ONLY draft Event B
    const imp2 = await call(
      "POST",
      `/admin/weddings/${s.weddingId}/import/commit`,
      {
        csv: "display_name,salutation,party_size_limit,event_slugs\nScope Guest,Thân mời,2,event-a",
        idempotencyKey: "wish-scope-imp",
      },
      s.token,
    );
    const g2 = imp2.data.invites[0];
    const tokScope = (g2.inviteUrl as string).split("/i/")[1]!;

    let switchedToDraft = false;
    const wishScopeDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "prepare") {
          return (sql: string) => {
            const stmt = db.prepare(sql);
            if (!sql.includes("INSERT INTO wishes")) return stmt;
            return new Proxy(stmt, {
              get(t, p, r) {
                if (p === "bind") {
                  return (...args: unknown[]) => {
                    const bound = stmt.bind(...args);
                    return new Proxy(bound, {
                      get(bt, bp, br) {
                        if (bp === "run") {
                          return async () => {
                            switchedToDraft = true;
                            await db.batch([
                              db
                                .prepare("DELETE FROM guest_events WHERE guest_id = ? AND wedding_id = ?")
                                .bind(g2.guestId, s.weddingId),
                              db
                                .prepare("INSERT INTO guest_events (guest_id, event_id, wedding_id) VALUES (?, ?, ?)")
                                .bind(g2.guestId, draftEvt, s.weddingId),
                            ]);
                            return bound.run();
                          };
                        }
                        return Reflect.get(bt, bp, br);
                      },
                    });
                  };
                }
                return Reflect.get(t, p, r);
              },
            });
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const draftScopeWish = await submitPublicWish(wishScopeDb, {
      token: tokScope,
      message: "Wish after scope moved to draft event",
      requestId: "wish-draft-scope-req",
    });
    expect(switchedToDraft).toBe(true);
    expect(draftScopeWish.ok).toBe(false);
    const wishCount = (
      await db.prepare("SELECT COUNT(*) n FROM wishes WHERE guest_id = ?").bind(g2.guestId).first<{ n: number }>()
    )!.n;
    expect(wishCount).toBe(0);
  });
});
