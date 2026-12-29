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

describe("Round 2 Extra Regressions — Concurrent Cleanups, Mid-Write Guards, Cross-Chunk Duplicates & Fenced Lease Reclaim", () => {
  it("handles concurrent lifecycle cleanups idempotently (sum purgedArchivedWeddings === 1)", async () => {
    const { token, weddingId } = await setupWedding("r2-conc-cleanup");
    await call(
      "POST",
      `/admin/weddings/${weddingId}/import/commit`,
      {
        csv: "display_name,salutation,party_size_limit,event_slugs\nSecret Name,Thân mời,2,event-a\nSecret Name,Kính mời,2,event-a",
        idempotencyKey: "cc-imp",
      },
      token,
    );
    await db
      .prepare("UPDATE weddings SET status='archived', updated_at='2020-01-01T00:00:00.000Z', retention_days=7 WHERE id=?")
      .bind(weddingId)
      .run();

    const [c1, c2, c3] = await Promise.all([
      runLifecycleCleanup(db, { weddingId }),
      runLifecycleCleanup(db, { weddingId }),
      runLifecycleCleanup(db, { weddingId }),
    ]);

    expect(c1.purgedArchivedWeddings + c2.purgedArchivedWeddings + c3.purgedArchivedWeddings).toBe(1);
    const impRows = await db
      .prepare("SELECT result_json, errors_json FROM guest_imports WHERE wedding_id = ?")
      .bind(weddingId)
      .all<{ result_json: string; errors_json: string }>();
    expect(JSON.stringify(impRows.results)).not.toContain("Secret Name");
  });

  it("rejects RSVP when wedding is archived or event scope removed right before commit, and rejects Wish when expired right before write", async () => {
    const { token, weddingId, eventId } = await setupWedding("r2-midwrite-guards");
    const imp = await call(
      "POST",
      `/admin/weddings/${weddingId}/import/commit`,
      {
        csv: "display_name,salutation,party_size_limit,event_slugs\nGuest Guard 1,Thân mời,2,event-a\nGuest Guard 2,Thân mời,2,event-a",
        idempotencyKey: "guard-imp",
      },
      token,
    );
    const inv1 = imp.data.invites[0];
    const inv2 = imp.data.invites[1];
    const tok1 = (inv1.inviteUrl as string).split("/i/")[1]!;
    const tok2 = (inv2.inviteUrl as string).split("/i/")[1]!;

    // 1. Remove guest_events right before RSVP batch
    let removedScope = false;
    const scopeProxy = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "batch") {
          return async (stmts: D1PreparedStatement[]) => {
            if (!removedScope) {
              removedScope = true;
              await db
                .prepare("DELETE FROM guest_events WHERE guest_id = ? AND wedding_id = ?")
                .bind(inv1.guestId, weddingId)
                .run();
            }
            return db.batch(stmts);
          };
        }
        if (prop === "prepare") return db.prepare.bind(db);
        return Reflect.get(target, prop, receiver);
      },
    });
    const rsvpRes = await submitPublicRsvp(scopeProxy, {
      token: tok1,
      eventId,
      status: "attending",
      partySize: 1,
      requestId: "mid-scope-req",
    });
    expect(removedScope).toBe(true);
    expect(rsvpRes.ok).toBe(false);
    const rsvpCount = (
      await db.prepare("SELECT COUNT(*) AS n FROM rsvps WHERE wedding_id = ?").bind(weddingId).first<{ n: number }>()
    )!.n;
    const reqCount = (
      await db
        .prepare("SELECT COUNT(*) AS n FROM rsvp_requests WHERE wedding_id = ?")
        .bind(weddingId)
        .first<{ n: number }>()
    )!.n;
    expect(rsvpCount).toBe(0);
    expect(reqCount).toBe(0);

    // 2. Expire token right before Wish INSERT
    let expiredInjected = false;
    const expireProxy = new Proxy(db, {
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
                            expiredInjected = true;
                            await db
                              .prepare("UPDATE invitation_tokens SET expires_at = '2020-01-01T00:00:00.000Z' WHERE id = ?")
                              .bind(inv2.inviteId)
                              .run();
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
    const wishRes = await submitPublicWish(expireProxy, {
      token: tok2,
      message: "Should not persist",
      requestId: "mid-expire-wish",
    });
    expect(expiredInjected).toBe(true);
    expect(wishRes.ok).toBe(false);
    const wishCount = (
      await db.prepare("SELECT COUNT(*) AS n FROM wishes WHERE wedding_id = ?").bind(weddingId).first<{ n: number }>()
    )!.n;
    expect(wishCount).toBe(0);
  });

  it("rejects cross-chunk duplicate names under overwrite_existing with 409 before writing any chunk", async () => {
    const { token, weddingId } = await setupWedding("r2-cross-chunk-dup");
    // Seed 1 existing guest
    await call(
      "POST",
      `/admin/weddings/${weddingId}/import/commit`,
      {
        csv: "display_name,salutation,party_size_limit,event_slugs\nCross Dup,Thân mời,2,event-a",
        idempotencyKey: "seed-cross",
      },
      token,
    );

    // 60-row CSV with "Cross Dup" in row 2 (chunk 1) AND row 55 (chunk 2)
    const rows = ["display_name,salutation,party_size_limit,event_slugs"];
    rows.push("Cross Dup,Person 1,1,event-a");
    for (let i = 1; i <= 52; i++) {
      rows.push(`Unique Guest ${i},Thân mời,2,event-a`);
    }
    rows.push("Cross Dup,Person 2,2,event-a");

    const res = await call(
      "POST",
      `/admin/weddings/${weddingId}/import/commit`,
      {
        csv: rows.join("\n"),
        idempotencyKey: "cross-chunk-overwrite",
        duplicateStrategy: "overwrite_existing",
      },
      token,
    );
    expect(res.status).toBe(409);
    expect(res.data.error).toBe("AMBIGUOUS_DUPLICATE");

    // Ensure ZERO new guests from chunk 1 were written
    const total = (await call("GET", `/admin/weddings/${weddingId}/guests`, undefined, token)).data.total;
    expect(total).toBe(1);
  });

  it("fences out a stalled import worker after >30s lease reclaim so stale worker writes 0 rows and cannot clobber reclaimed job", async () => {
    const { userId, weddingId } = await setupWedding("r2-fenced-lease");
    const csvRows = ["display_name,salutation,party_size_limit,event_slugs"];
    for (let i = 0; i < 10; i++) {
      csvRows.push(`LeaseGuest ${i},Thân mời,2,event-a`);
    }
    const csv = csvRows.join("\n");
    const key = "fenced-lease-key";

    let reclaimedByWorkerB = false;
    const workerBBox: { result: Awaited<ReturnType<typeof commitGuestImport>> | null } = {
      result: null,
    };

    // Intercept Worker A right before its chunk db.batch() executes:
    // Simulate >30s stall, let Worker B reclaim the lease and finish committing all 10 guests,
    // then let stalled Worker A resume and attempt its stale batch!
    const stalledWorkerADb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "batch") {
          return async (stmts: D1PreparedStatement[]) => {
            if (!reclaimedByWorkerB) {
              reclaimedByWorkerB = true;
              // Age Worker A's timestamp by >30s so Worker B can legally reclaim
              await db
                .prepare("UPDATE guest_imports SET updated_at = '2020-01-01T00:00:00.000Z' WHERE wedding_id = ? AND idempotency_key = ?")
                .bind(weddingId, key)
                .run();
              // Worker B reclaims (lease_generation 1 -> 2) and completes all 10 guests cleanly
              workerBBox.result = await commitGuestImport(db, env as Env, weddingId, userId, {
                csv,
                idempotencyKey: key,
                duplicateStrategy: "create_separate",
              });
            }
            // Now stalled Worker A executes its outdated batch (lease_generation = 1)
            return db.batch(stmts);
          };
        }
        if (prop === "prepare") return db.prepare.bind(db);
        return Reflect.get(target, prop, receiver);
      },
    });

    const workerAResult = await commitGuestImport(stalledWorkerADb, env as Env, weddingId, userId, {
      csv,
      idempotencyKey: key,
      duplicateStrategy: "create_separate",
    });

    expect(reclaimedByWorkerB).toBe(true);
    expect(workerBBox.result?.ok).toBe(true);
    expect(workerAResult.ok).toBe(false);
    if (!workerAResult.ok) {
      expect(workerAResult.status).toBe(409);
      expect(workerAResult.error).toBe("IMPORT_LEASE_LOST");
    }

    // Verify exact 10 guests (0 duplicates) and job remains 'committed' (Worker A did NOT clobber it)
    const guestCount = (
      await db.prepare("SELECT COUNT(*) AS n FROM guests WHERE wedding_id = ?").bind(weddingId).first<{ n: number }>()
    )!.n;
    const jobRow = await db
      .prepare("SELECT status, lease_generation FROM guest_imports WHERE wedding_id = ? AND idempotency_key = ?")
      .bind(weddingId, key)
      .first<{ status: string; lease_generation: number }>();

    expect(guestCount).toBe(10);
    expect(jobRow?.status).toBe("committed");
    expect(jobRow?.lease_generation).toBe(2);
  });
});
