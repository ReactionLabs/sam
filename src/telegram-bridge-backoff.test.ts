import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addChannel } from "./channels.js";
import { runTelegramBridge, bridgePollBackoffMs, BRIDGE_POLL_MAX_RETRY_DELAY_MS, type SamClient, type TelegramApi } from "./telegram.js";
import { readActivity } from "./activity.js";

// The bridge poll backoff (2026-12-02): a dead Telegram or
// network path used to be retried on a fixed few-second
// cadence forever. The delay now doubles per consecutive
// failed poll up to a cap and resets on the first success;
// the ledger contract (one bridge-poll-failed line per
// burst, re-armed by success) is pinned unchanged here.

test("bridge poll backoff doubles from the base to the cap and never past it",()=>{
 assert.equal(bridgePollBackoffMs(1,3000,60000),3000);
 assert.equal(bridgePollBackoffMs(2,3000,60000),6000);
 assert.equal(bridgePollBackoffMs(3,3000,60000),12000);
 assert.equal(bridgePollBackoffMs(5,3000,60000),48000);
 assert.equal(bridgePollBackoffMs(6,3000,60000),60000);
 assert.equal(bridgePollBackoffMs(40,3000,60000),60000);
 assert.equal(BRIDGE_POLL_MAX_RETRY_DELAY_MS,60000);
});

test("bridge poll backoff honors a zero base and a cap below the base",()=>{
 assert.equal(bridgePollBackoffMs(1,0,60000),0);
 assert.equal(bridgePollBackoffMs(9,0,60000),0);
 assert.equal(bridgePollBackoffMs(4,5000,2000),5000);
 assert.equal(bridgePollBackoffMs(0,3000,60000),3000);
});

test("telegram bridge run loop backs off across a streak and resets after a success",async()=>{
 const root=mkdtempSync(join(tmpdir(),"sam-tg-backoff-"));
 try{
  const channel=addChannel(root,"telegram","Dip Telegram","trading","SAM_CHANNEL_TG_MAIN",[111]);
  const sam:SamClient={ensureChat:async()=>"sam-chat-1",postMessage:async()=>"unused"};
  const script:Array<"throw"|"ok">=["throw","throw","throw","throw","ok","throw","ok"];
  let polls=0;
  const api={getUpdates:async()=>{const step=script[polls]??"ok";polls++;if(step==="throw")throw new Error("Telegram request failed (HTTP 502)");return [];},sendMessage:async()=>{}};
  const delays:number[]=[];
  await runTelegramBridge({root,channel,sam,api:api as unknown as TelegramApi,pollRetryDelayMs:100,pollRetryMaxDelayMs:250,sleep:async(ms)=>{delays.push(ms);},stop:()=>polls>=script.length});
  assert.equal(polls,script.length);
  // Four failures climb 100, 200, then sit at the 250 cap;
  // the success resets the streak, so the next failure is
  // back at the base.
  assert.deepEqual(delays,[100,200,250,250,100]);
  // The ledger contract is untouched by the cadence: the
  // two streaks are two bursts, one line each.
  const failures=readActivity(root,50).filter(l=>l.kind==="bridge-poll-failed");
  assert.equal(failures.length,2);
 }finally{rmSync(root,{recursive:true,force:true});}
});

test("telegram bridge run loop with a zero base delay never waits, as the standing tests rely on",async()=>{
 const root=mkdtempSync(join(tmpdir(),"sam-tg-backoff0-"));
 try{
  const channel=addChannel(root,"telegram","Dip Telegram","trading","SAM_CHANNEL_TG_MAIN",[111]);
  const sam:SamClient={ensureChat:async()=>"sam-chat-1",postMessage:async()=>"unused"};
  let polls=0;
  const api={getUpdates:async()=>{polls++;if(polls<=3)throw new Error("fetch failed");return [];},sendMessage:async()=>{}};
  const delays:number[]=[];
  await runTelegramBridge({root,channel,sam,api:api as unknown as TelegramApi,pollRetryDelayMs:0,sleep:async(ms)=>{delays.push(ms);},stop:()=>polls>=4});
  assert.deepEqual(delays,[0,0,0]);
 }finally{rmSync(root,{recursive:true,force:true});}
});
