import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createAgentHub } from "../src/core/router.mjs";
import { openTurnLedger } from "../src/core/adapters/deepseek-ledger.mjs";
import { nativeCliTurns } from "../src/core/adapters/native-cli-turns.mjs";
import { createSuperAgent } from "../src/core/super-agent.mjs";

test("Super Agent directory finds old outstanding turns in all five ledgers beyond both recent-history limits", async t => {
  const root = mkdtempSync(path.join(os.tmpdir(), "mesh-long-running-"));
  const options = { stateDirectory:root, codexHome:root, brainDir:root, dshHome:root };
  const hosts = ["codex","antigravity","deepseek","workbuddy","doubao"];
  const adapters = {};
  for (const host of ["deepseek","workbuddy","doubao"]) openTurnLedger(path.join(root,host+".sqlite")).close();
  for (const host of ["workbuddy","doubao"]) {
    adapters[host] = { name:host, ...nativeCliTurns(options,host,null,root) };
  }
  const hub = createAgentHub({...options, adapters});
  t.after(() => { hub.close(); rmSync(root,{ recursive:true, force:true }); });
  hub.getTurnStatus({}); // Create native schemas before inserting the historical fixture.

  const expected = {codex:"awaiting_approval", antigravity:"awaiting_input", deepseek:"running", workbuddy:"running", doubao:"delivery_uncertain"};
  const catalog = [];
  for (const host of hosts) {
    const native = host !== "codex", thread = "work-" + host;
    catalog.push({harness:host,thread_id:thread,title:"Work"});
    const db = new DatabaseSync(path.join(root, native ? host+".sqlite" : "turns.sqlite"));
    try {
      const insert = native
        ? db.prepare("INSERT INTO turns(id,thread,body,mode,route,status,created,updated) VALUES(?,?,'','task',?,?,?,?)")
        : db.prepare("INSERT INTO turns(id,data) VALUES(?,?)");
      for (let i=0; i<36; i++) {
        const id = host + "-" + i, time = new Date(Date.UTC(2025,0,1,0,0,i)).toISOString();
        const status = i === 0 ? expected[host] : "completed";
        if (native) insert.run(id,thread,JSON.stringify({from:{harness:"external",label:"Local test"},to:{label:"Work"}}),status,time,time);
        else insert.run(id,JSON.stringify({turn_id:id,thread_id:thread,status,started_at:time,updated_at:time}));
      }
      if (host === "workbuddy") db.prepare("UPDATE turns SET pid=? WHERE status='running'").run(process.pid);
      if (host === "codex") {
        // Insert more active threads than the router's public window, plus an obsolete approval.
        for (let i=0; i<32; i++) {
          const id = "extra-" + i;
          insert.run(id,JSON.stringify({turn_id:id,thread_id:id,status:"running",...(i === 31 && {completed_at:"2024-01-01"})}));
        }
      }
    } finally { db.close(); }
  }
  const recent = hub.getTurnStatus({}).turns;
  assert.equal(recent.length,30);
  assert.ok(recent.every(row => !row.turn_id.endsWith("-0")));
  const all = hub.getTurnStatus({activeOnly:true}).turns;
  assert.equal(all.length,36);
  assert.ok(all.every(row => !row.completed_at && row.status !== "completed"));

  let prompt;
  const bridge = {
    getTurnStatus: hub.getTurnStatus,
    listThreads: async () => ({threads:catalog}),
    resolveEndpoint: async (harness,thread) => ({harness,thread}),
    sendMessage: async req => { prompt=req.message; return {status:"completed",reply:"ok"}; },
  };
  const agent = createSuperAgent({bridge,configPath:path.join(root,"front-desk.json")});
  await agent.configure({enabled:true,threadId:"front-desk"});
  await agent.send("current work");
  for (const [host,status] of Object.entries(expected)) assert.ok(prompt.includes(status+" "+host+":work-"+host),host);
});
