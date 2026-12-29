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


import { submitPublicRsvp } from "../../src/domain/rsvp/service";
import { submitPublicWish } from "../../src/domain/wishes/service";
import { runLifecycleCleanup } from "../../src/security/rate-limit";
const raw=(url:string)=>url.split("/i/")[1]!;
async function imported(slug:string) {
 const s=await setupWedding(slug);
 const p="/admin/weddings/"+s.weddingId;
 const res=await call("POST",p+"/import/commit",{csv:makeCsv(1,"Round2"),idempotencyKey:"round2-seed-key"},s.token);
 expect(res.status).toBe(201);
 return {...s,p,invite:res.data.invites[0],guestToken:raw(res.data.invites[0].inviteUrl)};
}

it("R3 cleanup failure must leave purge retryable",async()=>{
 const s=await imported("r3-purge-failure");
 await db.prepare("UPDATE weddings SET status='archived', updated_at='2020-01-01T00:00:00.000Z', retention_days=7 WHERE id=?").bind(s.weddingId).run();
 let injected=false;
 const broken=new Proxy(db,{get(target,prop,receiver){
   if(prop==="batch")return async (stmts:D1PreparedStatement[])=>{injected=true;throw new Error("synthetic transient D1 batch failure");};
   if(prop==="prepare")return db.prepare.bind(db);
   return Reflect.get(target,prop,receiver);
 }});
 await expect(runLifecycleCleanup(broken,{weddingId:s.weddingId})).rejects.toThrow("synthetic transient");
 const retry=await runLifecycleCleanup(db,{weddingId:s.weddingId});
 const n=(await db.prepare("SELECT COUNT(*) n FROM guests WHERE wedding_id=?").bind(s.weddingId).first<{n:number}>())!.n;
 console.log("purge retry",injected,retry.purgedArchivedWeddings,n);
 expect([injected,retry.purgedArchivedWeddings,n]).toEqual([true,1,0]);
});
it("R3 a purged wedding must not accept new guests through API",async()=>{
 const s=await imported("r3-purge-reimport");
 await db.prepare("UPDATE weddings SET status='archived', updated_at='2020-01-01T00:00:00.000Z', retention_days=7 WHERE id=?").bind(s.weddingId).run();
 const a=await runLifecycleCleanup(db,{weddingId:s.weddingId});
 expect(a.purgedArchivedWeddings).toBe(1);
 const r=await call("POST",s.p+"/import/commit",{csv:makeCsv(1,"Synthetic New"),idempotencyKey:"new-after-purge"},s.token);
 const b=await runLifecycleCleanup(db,{weddingId:s.weddingId});
 const n=(await db.prepare("SELECT COUNT(*) n FROM guests WHERE wedding_id=?").bind(s.weddingId).first<{n:number}>())!.n;
 console.log("purged wedding reimport",r.status,b.purgedArchivedWeddings,n);
 expect([r.status>=400,n]).toEqual([true,0]);
});
it("R3 RSVP cannot exceed party size reduced before commit",async()=>{
 const s=await imported("r3-party-limit");
 let injected=false;
 const wrapped=new Proxy(db,{get(target,prop,receiver){
   if(prop==="batch")return async (stmts:D1PreparedStatement[])=>{
     if(!injected){injected=true;await db.prepare("UPDATE guests SET party_size_limit=1 WHERE id=?").bind(s.invite.guestId).run();}
     return db.batch(stmts);
   };
   if(prop==="prepare")return db.prepare.bind(db);
   return Reflect.get(target,prop,receiver);
 }});
 const result=await submitPublicRsvp(wrapped,{token:s.guestToken,eventId:s.eventId,status:"attending",partySize:2,requestId:"r3-limit-change"});
 const row=await db.prepare("SELECT r.party_size,g.party_size_limit FROM rsvps r JOIN guests g ON r.guest_id=g.id WHERE r.wedding_id=?").bind(s.weddingId).first();
 console.log("party limit race",injected,result.ok,JSON.stringify(row));
 expect([injected,result.ok,row]).toEqual([true,false,null]);
});
