import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import {DatabaseSync} from "node:sqlite";
import {randomUUID} from "node:crypto";
import {mkdtemp,mkdir,writeFile,readFile,rm,stat} from "node:fs/promises";
import {setTimeout as delay} from "node:timers/promises";
import {initJobs,pollJob,reserveJob} from "../src/core/branch-jobs.mjs";
import {cleanupSnapshot,runCodexBranch} from "../src/core/branch-runner.mjs";

const parentThreadId = "12345678-1234-4123-a123-123456789abc";
function checkReadOnly(args) {
  assert.deepEqual(args.slice(0,5), ["-a","never","exec","-s","read-only"]);
  for (const flag of ["--ephemeral","--json","--ignore-user-config","--ignore-rules"]) assert.ok(args.includes(flag));
  for (const feature of ["shell_tool","apps","hooks","plugins","multi_agent","image_generation"])
    assert.ok(args.some((arg,i)=>arg==="--disable" && args[i+1]===feature));
  assert.ok(args.includes('web_search="disabled"'));
  assert.equal(args.at(-1), "-");
}

test("Codex busy chat forks only the resolved parent and passes the question via stdin",async()=>{
  const calls=[];
  const answer=await runCodexBranch("old fact?","fallback excerpt","cwd",parentThreadId,async(args,input,cwd)=>{
    calls.push(args);checkReadOnly(args);
    assert.equal(args[5],"fork");assert.deepEqual(args.slice(-2),[parentThreadId,"-"]);
    assert.equal(cwd,"cwd");assert.match(input,/old fact\?/);assert.ok(!input.includes("fallback excerpt"));
    assert.ok(!args.includes("old fact?"));return "inherited fact";
  });
  assert.equal(answer,"inherited fact");assert.equal(calls.length,1);
});

test("Codex fork failure retries the frozen snapshot once under the same restrictions",async()=>{
  const calls=[];
  const answer=await runCodexBranch("question","original snapshot","cwd",parentThreadId,async(args,input)=>{
    calls.push({args,input});
    if(args.includes("fork"))throw Error("parent unavailable");
    return "snapshot answer";
  });
  assert.equal(answer,"snapshot answer");assert.equal(calls.length,2);
  for(const {args} of calls)checkReadOnly(args);
  assert.ok(calls[0].args.includes("fork"));assert.ok(!calls[1].args.includes(parentThreadId));
  assert.ok(!calls[1].args.includes("fork"));assert.equal(calls[1].input,"original snapshot");
});

test("legacy Codex jobs go straight to snapshot and a failed fallback propagates",async()=>{
  for(const id of [undefined,"--last",parentThreadId]){
    const calls=[];
    await assert.rejects(runCodexBranch("q","frozen","cwd",id,async args=>{
      calls.push(args);throw Error(args.includes("fork")?"fork failed":"snapshot failed");
    }),/snapshot failed/);
    assert.deepEqual(calls.map(args=>args.includes("fork")),id===parentThreadId?[true,false]:[false]);
  }
});

test("a restarted bridge reaps an interrupted job's owned directory and forgets the snapshot",async()=>{
  const root=await mkdtemp(path.join(os.tmpdir(),"mesh-job-test-"));
  const id="turn_"+randomUUID(),work=path.join(os.tmpdir(),"mesh-readonly-"+id),ledger=path.join(root,"turns.sqlite");
  const db=new DatabaseSync(ledger);
  try{
    db.exec("PRAGMA busy_timeout=5000");
    initJobs(db);reserveJob(db,id,"codex","synthetic",{messages:[],cutoff:{message_number:0,source_line:0}});
    await mkdir(work);await writeFile(path.join(work,".mesh-branch-owner"),id);
    db.prepare("UPDATE mesh_branch_jobs SET state='running',created=0 WHERE id=?").run(id);
    let result;
    for(let i=0;i<100;i++){
      result=pollJob(db,ledger,id);
      if(result.status==="failed")break;
      await delay(50);
    }
    assert.equal(result.status,"failed");assert.match(result.error,/已清理/);
    assert.equal(db.prepare("SELECT payload FROM mesh_branch_jobs").get().payload,null);
    assert.equal(await stat(work).catch(()=>null),null);
  }finally{db.close();await rm(work,{recursive:true,force:true});await rm(root,{recursive:true,force:true,maxRetries:6});}
});

test("cleanup refuses a foreign directory and invalid job IDs",async()=>{
  const id="turn_"+randomUUID(),work=path.join(os.tmpdir(),"mesh-readonly-"+id);
  await mkdir(work);await writeFile(path.join(work,".mesh-branch-owner"),"someone-else");
  try{
    await assert.rejects(cleanupSnapshot("codex",id),/所有权/);
    await assert.rejects(cleanupSnapshot("codex","../other"),/编号/);
    assert.equal(await readFile(path.join(work,".mesh-branch-owner"),"utf8"),"someone-else");
  }finally{await rm(work,{recursive:true,force:true});}
});
