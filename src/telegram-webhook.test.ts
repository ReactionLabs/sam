import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addChannel } from "./channels.js";
import { webhookIntake, webhookSecretAccepted, startTelegramWebhookServer, runTelegramWebhookBridge, loadBridgeState, type SamClient, type TelegramApi } from "./telegram.js";
import { readActivity } from "./activity.js";

// The webhook delivery shape (2026-12-10, selfwork-6801702d):
// the failure shape these tests pin is the bridge-poll-failed
// class itself - the poll's long-lived outbound fetch dying
// on the box's network path (the ledgered evidence: "fetch
// failed: read ECONNRESET", 428 coalesced bursts) - and the
// seam the class lived on: an always-running outbound poll.
// The webhook removes that seam (Telegram pushes; the bridge
// only receives), so the poll loop is never entered in
// webhook mode, and the new inbound door fails closed on its
// secret header before any body is read as an update.

const SECRET="test-webhook-secret";
const ownerUpdate={update_id:41,message:{chat:{id:555},from:{id:111},text:"stack health?"}};

test("webhook intake accepts only a correctly headed, well-shaped update",()=>{
 assert.deepEqual(webhookIntake(SECRET,SECRET,JSON.stringify(ownerUpdate)),{accepted:true,update:ownerUpdate});
 // The header is the door: missing, wrong, near-miss, and
 // multi-valued headers all refuse as 401 before the body
 // is even parsed (a garbage body behind a bad header is
 // still a 401, never a 400 that would teach a prober the
 // shape the door wants).
 assert.deepEqual(webhookIntake(SECRET,undefined,JSON.stringify(ownerUpdate)),{accepted:false,status:401});
 assert.deepEqual(webhookIntake(SECRET,"wrong-secret",JSON.stringify(ownerUpdate)),{accepted:false,status:401});
 assert.deepEqual(webhookIntake(SECRET,SECRET+"x",JSON.stringify(ownerUpdate)),{accepted:false,status:401});
 assert.deepEqual(webhookIntake(SECRET,[SECRET,SECRET],JSON.stringify(ownerUpdate)),{accepted:false,status:401});
 assert.deepEqual(webhookIntake(SECRET,"wrong-secret","not json"),{accepted:false,status:401});
 assert.equal(webhookSecretAccepted(SECRET,SECRET),true);
 assert.equal(webhookSecretAccepted(SECRET,""),false);
 // A genuine header over a broken body is a 400: malformed
 // JSON, a non-object payload, and an update whose fields
 // fail the same grading the poll door applies.
 assert.deepEqual(webhookIntake(SECRET,SECRET,"not json"),{accepted:false,status:400});
 assert.deepEqual(webhookIntake(SECRET,SECRET,"[1,2]"),{accepted:false,status:400});
 assert.deepEqual(webhookIntake(SECRET,SECRET,JSON.stringify({update_id:"41"})),{accepted:false,status:400});
 assert.deepEqual(webhookIntake(SECRET,SECRET,JSON.stringify({update_id:41,message:{chat:{id:"555"}}})),{accepted:false,status:400});
});

test("webhook server refuses unauthenticated hits and relays an authenticated owner update end to end",async()=>{
 const root=mkdtempSync(join(tmpdir(),"sam-tg-wh-"));
 try{
  const channel=addChannel(root,"telegram","Dip Telegram","trading","SAM_CHANNEL_TG_MAIN",[111]);
  const sent:Array<{chat:number;text:string}>=[];
  const sam:SamClient={ensureChat:async()=>"sam-chat-1",postMessage:async(_id,content)=>"Reply to: "+content};
  const server=await startTelegramWebhookServer({root,channel,sam,send:async(chat,text)=>{sent.push({chat,text});},secretToken:SECRET,port:0});
  try{
   const base="http://127.0.0.1:"+server.port+"/telegram-webhook";
   const post=(headers:Record<string,string>,body:string)=>fetch(base,{method:"POST",headers,body});
   // No header: refused, and nothing reaches SAM.
   assert.equal((await post({},JSON.stringify(ownerUpdate))).status,401);
   // Wrong header: refused the same way.
   assert.equal((await post({"x-telegram-bot-api-secret-token":"nope"},JSON.stringify(ownerUpdate))).status,401);
   // Even a read probe without the header learns only 401.
   assert.equal((await fetch(base)).status,401);
   assert.equal(sent.length,0);
   // The real header over a broken body: 400, still nothing relayed.
   assert.equal((await post({"x-telegram-bot-api-secret-token":SECRET},"not json")).status,400);
   assert.equal(sent.length,0);
   // The genuine delivery: 200, and the owner's message is
   // answered through the same handler the poll loop used,
   // with the offset consumed and saved exactly as before.
   assert.equal((await post({"x-telegram-bot-api-secret-token":SECRET},JSON.stringify(ownerUpdate))).status,200);
   const deadline=Date.now()+5000;
   while(!sent.length&&Date.now()<deadline)await new Promise(r=>setTimeout(r,25));
   assert.deepEqual(sent,[{chat:555,text:"Reply to: stack health?"}]);
   assert.equal(loadBridgeState(root).offset,42);
  }finally{await server.close();}
 }finally{rmSync(root,{recursive:true,force:true});}
});

test("webhook runner registers the webhook with Telegram and never polls",async()=>{
 const root=mkdtempSync(join(tmpdir(),"sam-tg-wh-run-"));
 try{
  const channel=addChannel(root,"telegram","Dip Telegram","trading","SAM_CHANNEL_TG_MAIN",[111]);
  const sam:SamClient={ensureChat:async()=>"sam-chat-1",postMessage:async(_id,content)=>"Reply to: "+content};
  const registrations:Array<{url:string;secret:string}>=[];
  const sent:Array<{chat:number;text:string}>=[];
  let polls=0;
  const api={
   setWebhook:async(url:string,secret:string)=>{registrations.push({url,secret});},
   getUpdates:async()=>{polls++;throw new Error("getUpdates must never run in webhook mode");},
   sendMessage:async(chat:number,text:string)=>{sent.push({chat,text});},
  };
  let stopping=false;
  const running=runTelegramWebhookBridge({root,channel,sam,api:api as unknown as TelegramApi,secretToken:SECRET,webhookUrl:"https://example.invalid:8443/telegram-webhook",port:0,stop:()=>stopping});
  // Registration happens before the runner settles into
  // serving; the port is ephemeral here, so reachability of
  // the listener is proven by the registration ordering and
  // the server test above rather than a dial-back.
  const deadline=Date.now()+5000;
  while(!registrations.length&&Date.now()<deadline)await new Promise(r=>setTimeout(r,25));
  assert.deepEqual(registrations,[{url:"https://example.invalid:8443/telegram-webhook",secret:SECRET}]);
  stopping=true;
  await running;
  assert.equal(polls,0);
  assert.equal(sent.length,0);
  // And no poll failure could be ledgered by a loop that
  // never ran: the class's absence is the countable win.
  assert.equal(readActivity(root,50).filter(l=>l.kind==="bridge-poll-failed").length,0);
 }finally{rmSync(root,{recursive:true,force:true});}
});
