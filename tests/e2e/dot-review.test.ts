import { it, expect } from "vitest";
import { env, exports } from "cloudflare:workers";
import { checkRateLimit } from "../../src/security/rate-limit";
const db=(env as Env).DB;
const base="http://127.0.0.1:8787/api/v1";
const call=async(method:string,path:string,body?:any,token?:string,extra={})=>{
 const r=await exports.default.fetch(base+path,{method,headers:{"Content-Type":"application/json",...(token?{Authorization:"Bearer "+token}:{}),...extra},...(body===undefined?{}:{body:JSON.stringify(body)})});
 return {status:r.status,data:await r.json<any>()};
};
async function setup(slug:string){
 const email=slug+"@example.com",password="Password123!";
 expect((await call("POST","/admin/auth/bootstrap",{email,password,displayName:"Studio QA"},undefined,{"X-Bootstrap-Key":"test-bootstrap-key-0123456789"})).status).toBe(201);
 const a=(await call("POST","/admin/auth/login",{email,password})).data.token;
 const w=(await call("POST","/admin/weddings",{slug,title:"QA",brideName:"A",groomName:"B"},a)).data.wedding.id;
 const p="/admin/weddings/"+w;
 const evt=(await call("POST",p+"/events",{slug:"event-a",title:"Event A",localDatetime:"2027-01-01T11:00:00",venue:"QA"},a)).data.event.id;
 expect((await call("POST",p+"/publish",undefined,a)).status).toBe(200);
 return {a,w,p,evt};
}
const raw=(url:string)=>url.split("/i/")[1];
const csv=(n:number)=>"display_name,salutation,party_size_limit,event_slugs\n"+Array.from({length:n},(_,i)=>"Guest "+i+",Thân mời,2,event-a").join("\n");
it("reissue keeps RSVP and counts one guest",async()=>{
 const {a,p,evt}=await setup("dot-reissue");
 const x=(await call("POST",p+"/import/commit",{csv:csv(1),idempotencyKey:"review-reissue"},a)).data.invites[0];
 expect((await call("POST","/public/rsvp",{token:raw(x.inviteUrl),eventId:evt,status:"attending",partySize:2,requestId:"request-001"})).status).toBe(200);
 const rr=await call("POST",p+"/invites",{action:"reissue",guestId:x.guestId},a);
 const t=raw(rr.data.invite.inviteUrl);
 const res=await call("POST","/public/invitation/resolve",{token:t});
 console.log("reissued RSVP count",res.data.guest.rsvps.length);
 expect((await call("POST","/public/rsvp",{token:t,eventId:evt,status:"attending",partySize:2,requestId:"request-002"})).status).toBe(200);
 const summary=(await call("GET",p+"/rsvps",undefined,a)).data.summaryByEvent[0];
 console.log("reissue summary",summary.attendingCount,summary.attendingPartySize);
 expect([res.data.guest.rsvps.length,summary.attendingCount,summary.attendingPartySize]).toEqual([1,1,2]);
});
it("stale retry cannot override newer RSVP",async()=>{
 const {a,p,evt}=await setup("dot-rsvp-retry");
 const x=(await call("POST",p+"/import/commit",{csv:csv(1),idempotencyKey:"review-retry"},a)).data.invites[0];
 const t=raw(x.inviteUrl), first={token:t,eventId:evt,status:"attending",partySize:2,requestId:"request-001"};
 await call("POST","/public/rsvp",first);
 await call("POST","/public/rsvp",{...first,status:"declined",partySize:0,requestId:"request-002"});
 await call("POST","/public/rsvp",first);
 const r=(await call("POST","/public/invitation/resolve",{token:t})).data.guest.rsvps[0];
 console.log("status after stale request",r.status);
 expect(r.status).toBe("declined");
});
it("failed import chunk cannot duplicate prior guests on retry",async()=>{
 const {a,p,w}=await setup("dot-import-retry");
 await db.prepare("CREATE TRIGGER fail_review_guest BEFORE INSERT ON guests WHEN NEW.display_name = 'Guest 25' BEGIN SELECT RAISE(ABORT, 'fake failure'); END;").run();
 const body={csv:csv(26),idempotencyKey:"review-interrupt"};
 const first=await call("POST",p+"/import/commit",body,a);
 await db.prepare("DROP TRIGGER fail_review_guest").run();
 const afterFail=(await call("GET",p+"/guests",undefined,a)).data.total;
 const second=await call("POST",p+"/import/commit",body,a);
 const afterRetry=(await call("GET",p+"/guests",undefined,a)).data.total;
 console.log("import",first.status,afterFail,second.status,afterRetry);
 expect(afterRetry).toBe(26);
});
it("atomic limiter under concurrent requests", async()=>{
 const key="dot-concurrent";
 const results=await Promise.all(Array.from({length:25},()=>checkRateLimit(db,key,5)));
 const n=results.filter(x=>x.allowed).length;
 console.log("concurrent permits",n);
 expect(n).toBeLessThanOrEqual(5);
});
it("cannot RSVP to unpublished draft event",async()=>{
 const {a,p,evt}=await setup("dot-draft-event");
 const second=(await call("POST",p+"/events",{slug:"event-b",title:"Draft",localDatetime:"2027-01-02T11:00:00",venue:"Private draft"},a)).data.event.id;
 const x=(await call("POST",p+"/import/commit",{csv:"display_name,salutation,party_size_limit,event_slugs\nGuest,Thân mời,2,event-b",idempotencyKey:"review-draft"},a)).data.invites[0];
 const t=raw(x.inviteUrl);
 const resolve=await call("POST","/public/invitation/resolve",{token:t});
 const r=await call("POST","/public/rsvp",{token:t,eventId:second,status:"attending",partySize:1,requestId:"request-001"});
 console.log("visible event count, RSVP to draft",resolve.status,resolve.data.wedding?.events?.length ?? 0,r.status);
 expect(resolve.status).toBe(404);
 expect(r.status).toBe(404);
});
