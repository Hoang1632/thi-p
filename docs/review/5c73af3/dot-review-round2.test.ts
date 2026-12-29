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
it("revocation before RSVP transaction must reject write (controlled local interleaving)",async()=>{
 const s=await imported("r2-revoke-rsvp");
 let injected=false;
 const wrapped=new Proxy(db,{get(target,prop,receiver){
   if(prop==="batch")return async (stmts:D1PreparedStatement[])=>{
      if(!injected){injected=true;await db.prepare("UPDATE invitation_tokens SET revoked_at=? WHERE id=?").bind(new Date().toISOString(),s.invite.inviteId).run();}
      return db.batch(stmts);
   };
   if(prop==="prepare")return db.prepare.bind(db);
   return Reflect.get(target,prop,receiver);
 }});
 const result=await submitPublicRsvp(wrapped,{token:s.guestToken,eventId:s.eventId,status:"attending",partySize:2,requestId:"r2-revoke-rsvp-1"});
 const n=(await db.prepare("SELECT COUNT(*) n FROM rsvps WHERE wedding_id=?").bind(s.weddingId).first<{n:number}>())!.n;
 console.log("revoked before batch",injected,result.ok,n);
 expect([injected,result.ok,n]).toEqual([true,false,0]);
});
it("revocation before wish write rejects write (controlled local interleaving)",async()=>{
 const s=await imported("r2-revoke-wish");
 let injected=false;
 const wrapped=new Proxy(db,{get(target,prop,receiver){
   if(prop==="prepare")return (sql:string)=>{
      const stmt=db.prepare(sql);
      if(!sql.includes("INSERT INTO wishes"))return stmt;
      return new Proxy(stmt,{get(t,p,r){
        if(p==="bind")return (...args:unknown[])=>{
          const bound=stmt.bind(...args);
          return new Proxy(bound,{get(bt,bp,br){
            if(bp==="run")return async()=>{
              injected=true;await db.prepare("UPDATE invitation_tokens SET revoked_at=? WHERE id=?").bind(new Date().toISOString(),s.invite.inviteId).run();
              return bound.run();
            };
            return Reflect.get(bt,bp,br);
          }});
        };
        return Reflect.get(t,p,r);
      }});
   };
   return Reflect.get(target,prop,receiver);
 }});
 const result=await submitPublicWish(wrapped,{token:s.guestToken,message:"A fictional wish",requestId:"r2-revoke-wish-1"});
 const n=(await db.prepare("SELECT COUNT(*) n FROM wishes WHERE wedding_id=?").bind(s.weddingId).first<{n:number}>())!.n;
 console.log("revoked before wish write",injected,result.ok,n);
 expect([injected,result.ok,n]).toEqual([true,false,0]);
});
it("duplicate input rows may not silently overwrite same guest",async()=>{
 const s=await imported("r2-overwrite-dupe");
 const csv="display_name,salutation,party_size_limit,event_slugs,contact_phone\nRound2 0,Person A,1,event-a,0900000011\nRound2 0,Person B,2,event-a,0900000022";
 const r=await call("POST",s.p+"/import/commit",{csv,idempotencyKey:"r2-two-rows",duplicateStrategy:"overwrite_existing"},s.token);
 const detail=await call("GET",s.p+"/guests",undefined,s.token);
 console.log("ambiguous input overwrite",r.status,r.data.counts,detail.data.guests[0].salutation);
 expect(r.status).toBe(409);
});
it("cleanup deletes guest personal names still in import history and counts purge once",async()=>{
 const s=await setupWedding("r2-retention");
 const p="/admin/weddings/"+s.weddingId;
 const r=await call("POST",p+"/import/commit",{csv:"display_name,salutation,party_size_limit,event_slugs\nSynthetic Person Private,Thân mời,2,event-a\nSynthetic Person Private,Thân mời,2,event-a",idempotencyKey:"r2-privacy"},s.token);
 expect(r.status).toBe(201);
 await db.prepare("UPDATE weddings SET status='archived', updated_at='2020-01-01T00:00:00.000Z', retention_days=7 WHERE id=?").bind(s.weddingId).run();
 const a=await runLifecycleCleanup(db),b=await runLifecycleCleanup(db);
 const rows=await db.prepare("SELECT result_json FROM guest_imports WHERE wedding_id=?").bind(s.weddingId).all<{result_json:string}>();
 const remaining=JSON.stringify(rows.results).includes("Synthetic Person Private");
 console.log("retention import name remains, purge counts",remaining,a.purgedArchivedWeddings,b.purgedArchivedWeddings);
 expect([remaining,b.purgedArchivedWeddings]).toEqual([false,0]);
});
it("two concurrent first RSVP writes must return the same stable ID",async()=>{
 const s=await imported("r2-concurrent-rsvp");
 const [a,b]=await Promise.all([
  call("POST","/public/rsvp",{token:s.guestToken,eventId:s.eventId,status:"attending",partySize:2,requestId:"r2-concurrent-1"}),
  call("POST","/public/rsvp",{token:s.guestToken,eventId:s.eventId,status:"declined",partySize:0,requestId:"r2-concurrent-2"})
 ]);
 const row=await db.prepare("SELECT id FROM rsvps WHERE wedding_id=?").bind(s.weddingId).first<{id:string}>();
 console.log("concurrent initial RSVP",a.status,b.status,"same id",a.data.rsvp?.id===b.data.rsvp?.id,"stored matches",a.data.rsvp?.id===row?.id,b.data.rsvp?.id===row?.id);
 expect([a.status,b.status,a.data.rsvp?.id,b.data.rsvp?.id]).toEqual([200,200,row?.id,row?.id]);
});
