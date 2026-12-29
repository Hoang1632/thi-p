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


import {publishWeddingRevision} from "../../src/domain/weddings/service";

it("R4 purge and publish interleaving preserves terminal state",async()=>{
 const s=await imported("r4-purge-publish");
 const admin=await db.prepare("SELECT user_id FROM wedding_members WHERE wedding_id=?").bind(s.weddingId).first<{user_id:string}>();
 const before=(await db.prepare("SELECT COUNT(*) n FROM publication_revisions WHERE wedding_id=?").bind(s.weddingId).first<{n:number}>())!.n;
 let injected=false;
 const wrapped=new Proxy(db,{get(target,prop,receiver){
   if(prop==="batch")return async (stmts:D1PreparedStatement[])=>{
     if(!injected){
       injected=true;
       await db.prepare("UPDATE weddings SET status='archived', updated_at='2020-01-01T00:00:00.000Z', retention_days=7 WHERE id=?").bind(s.weddingId).run();
       expect((await runLifecycleCleanup(db,{weddingId:s.weddingId})).purgedArchivedWeddings).toBe(1);
     }
     return db.batch(stmts);
   };
   if(prop==="prepare")return db.prepare.bind(db);
   return Reflect.get(target,prop,receiver);
 }});
 const r=await publishWeddingRevision(wrapped,s.weddingId,admin!.user_id);
 const state=await db.prepare("SELECT status,purged_at FROM weddings WHERE id=?").bind(s.weddingId).first<{status:string;purged_at:string|null}>();
 const after=(await db.prepare("SELECT COUNT(*) n FROM publication_revisions WHERE wedding_id=?").bind(s.weddingId).first<{n:number}>())!.n;
 console.log("publish after purge",injected,r.ok,state?.status,Boolean(state?.purged_at),before,after);
 expect([injected,r.ok,state?.status,Boolean(state?.purged_at),after]).toEqual([true,false,"archived",true,before]);
});
it("R4 real transactional failure rolls back purge deletes and tombstone",async()=>{
 const s=await imported("r4-purge-rollback");
 await db.prepare("UPDATE weddings SET status='archived', updated_at='2020-01-01T00:00:00.000Z', retention_days=7 WHERE id=?").bind(s.weddingId).run();
 const wrapped=new Proxy(db,{get(target,prop,receiver){
   if(prop==="batch")return async(stmts:D1PreparedStatement[])=>db.batch([...stmts,db.prepare("INSERT INTO guests (id) VALUES ('invalid-fixture')")]);
   if(prop==="prepare")return db.prepare.bind(db);
   return Reflect.get(target,prop,receiver);
 }});
 await expect(runLifecycleCleanup(wrapped,{weddingId:s.weddingId})).rejects.toThrow();
 const row=await db.prepare("SELECT purged_at FROM weddings WHERE id=?").bind(s.weddingId).first<{purged_at:string|null}>();
 const n=(await db.prepare("SELECT COUNT(*) n FROM guests WHERE wedding_id=?").bind(s.weddingId).first<{n:number}>())!.n;
 const retry=await runLifecycleCleanup(db,{weddingId:s.weddingId});
 const after=(await db.prepare("SELECT COUNT(*) n FROM guests WHERE wedding_id=?").bind(s.weddingId).first<{n:number}>())!.n;
 console.log("transaction rollback",row?.purged_at,n,retry.purgedArchivedWeddings,after);
 expect([row?.purged_at,n,retry.purgedArchivedWeddings,after]).toEqual([null,1,1,0]);
});
it("R4 in-flight PATCH cannot reopen a purged wedding",async()=>{
 const s=await imported("r4-purge-patch");
 let injected=false;
 const wrapped=new Proxy(db,{get(target,prop,receiver){
   if(prop==="prepare")return (sql:string)=>{
     const stmt=db.prepare(sql);
     if(!sql.includes("UPDATE weddings")||!sql.includes("SET title ="))return stmt;
     return new Proxy(stmt,{get(t,p,r){
       if(p==="bind")return (...args:unknown[])=>{
         const bound=stmt.bind(...args);
         return new Proxy(bound,{get(bt,bp,br){
           if(bp==="run")return async()=>{
             injected=true;
             await db.prepare("UPDATE weddings SET status='archived', updated_at='2020-01-01T00:00:00.000Z', retention_days=7 WHERE id=?").bind(s.weddingId).run();
             expect((await runLifecycleCleanup(db,{weddingId:s.weddingId})).purgedArchivedWeddings).toBe(1);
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
 const response=await createApp().request(BASE+s.p,{method:"PATCH",headers:{"Content-Type":"application/json",Authorization:"Bearer "+s.token},body:JSON.stringify({status:"draft",title:"Synthetic Reopen"})},{...env,DB:wrapped});
 const state=await db.prepare("SELECT status,title,purged_at FROM weddings WHERE id=?").bind(s.weddingId).first<{status:string;title:string;purged_at:string|null}>();
 console.log("patch after purge",injected,response.status,state?.status,state?.title,Boolean(state?.purged_at));
 expect([injected,response.status,state?.status,state?.title,Boolean(state?.purged_at)]).toEqual([true,410,"archived","Wedding r4-purge-patch",true]);
});
