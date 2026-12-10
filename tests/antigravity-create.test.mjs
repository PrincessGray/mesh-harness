import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {fileURLToPath, pathToFileURL} from "node:url";
import {DatabaseSync} from "node:sqlite";
import {createAntigravityAdapter} from "../src/core/adapters/antigravity.mjs";
import {createDesktopConversation} from "../src/core/adapters/desktop-sidecar.mjs";

const created = "11111111-1111-4111-8111-111111111111";
const env = {ANTIGRAVITY_LS_ADDRESS:"127.0.0.1:8123", ANTIGRAVITY_CSRF_TOKEN:"fixture-token"};
async function fixture(t, {withRoute = true} = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mesh-agy-create-"));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const projectsDir = path.join(root, "projects");
  await fs.mkdir(projectsDir);
  const cwd = path.join(root, "Work Area");
  const nested = path.join(cwd, "nested");
  async function project(id,name,folder) {
    const resources = folder ? [{folderUri:pathToFileURL(folder).href}] : [];
    await fs.writeFile(path.join(projectsDir, id + ".json"), JSON.stringify({id,name,projectResources:{resources}}));
  }
  await project("outer","Outer",cwd);
  await project("inner","Inner",nested);
  if (withRoute) await project("route","AgentMesh Route",path.join(root,"route"));
  return {root,cwd,nested,projectsDir,project};
}
test("desktop RPC binds the matching project and sends the first prompt once",async t=>{
  const {root,cwd,nested,projectsDir,project} = await fixture(t);
  const hostEnv = {...env,AGENT_MESH_DEFAULT_WORKSPACE:path.join(root,"configured-route")};
  let expected;
  const used = [];
  const request = async (url, init) => {
    assert.equal(String(url),"http://127.0.0.1:8123/product.v1.ConversationService/CreateConversation");
    assert.equal(init.method,"POST");assert.equal(init.redirect,"manual");
    assert.equal(init.headers["Connect-Protocol-Version"],"1");
    assert.equal(init.headers["x-antigravity-csrf-token"],env.ANTIGRAVITY_CSRF_TOKEN);
    assert.deepEqual(JSON.parse(init.body),{projectId:expected,title:"交接",model:"flash",prompt:[{text:"来源：codex / 测试\n\n第一条"}]});
    used.push(expected);
    return Response.json({conversation:{id:created}});
  };
  async function create(dir, project_id, id){
    expected=id;
    const result=await createDesktopConversation({cwd:dir,project_id,title:"交接",model:"flash",prompt:"来源：codex / 测试\n\n第一条"},
      {env:hostEnv,projectsDir,request,runCli:()=>assert.fail("duplicate CLI creation"),
        onWorkspaceRegistration:()=>assert.fail("reusing a project should not suggest a restart")});
    assert.equal(result,created);
  }
  await create(path.join(nested,"src"),null,"inner");
  await create(path.join(nested,"src"),"outer","inner"); // A shallower preferred project cannot win.
  await project("another","Another",nested);
  await create(nested,null,"route");
  await create(nested,"outer","route");
  await create(nested,"another","another");
  await create(cwd,null,"outer");
  await create(undefined,null,"route"); // Even when the configured default directory has moved.
  assert.deepEqual(used,["inner","inner","route","route","another","outer","route"]);
});
test("an ambiguous workspace without a Route registers only the configured Route", async t => {
  const {root,projectsDir,project,nested} = await fixture(t,{withRoute:false});
  await project("duplicate","Duplicate",nested);
  const routeDirectory = path.join(root,"default-route");
  const initialFiles = await fs.readdir(projectsDir);
  const initialRecords = await Promise.all(initialFiles.map(f=>fs.readFile(path.join(projectsDir,f),"utf8")));
  const attempts = [];
  const options = {
    env:{...env,AGENT_MESH_DEFAULT_WORKSPACE:routeDirectory}, projectsDir,
    request:async (_url,init)=>{
      const {projectId} = JSON.parse(init.body);
      const record = JSON.parse(await fs.readFile(path.join(projectsDir,projectId+".json"),"utf8"));
      assert.equal(record.name,"AgentMesh Route");
      assert.equal(path.relative(routeDirectory,fileURLToPath(record.projectResources.resources[0].folderUri)),"");
      attempts.push(projectId);
      return Response.json({conversation:{id:created}});
    },
    onWorkspaceRegistration:()=>assert.fail("a hot-loaded Route needs no restart"),
    runCli:()=>assert.fail("Route RPC should succeed"),
  };
  for (let i=0;i<2;i++) {
    assert.equal(await createDesktopConversation({cwd:nested,project_id:"outer",prompt:"first"},options),created);
  }
  assert.equal(attempts.length,2);
  assert.equal(attempts[0],attempts[1]);
  const finalFiles = (await fs.readdir(projectsDir)).sort();
  assert.deepEqual(finalFiles,[...initialFiles,attempts[0]+".json"].sort());
  assert.deepEqual(await Promise.all(initialFiles.map(f=>fs.readFile(path.join(projectsDir,f),"utf8"))),initialRecords);
});
test("missing host transport or unsupported RPC safely falls back to agentapi with cwd",async t=>{
  const {cwd,projectsDir}=await fixture(t);
  const opts={cwd,title:"标题",model:"flash",prompt:"第一条"};
  const calls=[];
  const runCli=async (bin,args,options)=>{
    calls.push(args);assert.deepEqual(args.slice(-4),["new-conversation","--model=flash","--title=标题","第一条"]);
    assert.equal(options.cwd,cwd);return {stdout:created};
  };
  const forbidden=()=>assert.fail("unexpected RPC");
  const noRestart=()=>assert.fail("previously registered projects must not prompt for restart");
  assert.equal(await createDesktopConversation(opts,{projectsDir,env:{},request:forbidden,runCli}),created);
  assert.equal(await createDesktopConversation(opts,{projectsDir,env,request:async()=>new Response(null,{status:404}),runCli,onWorkspaceRegistration:noRestart}),created);
  assert.equal(await createDesktopConversation(opts,{projectsDir,env,request:async()=>{throw Object.assign(Error(),{cause:{code:"ECONNREFUSED"}});},runCli}),created);
  assert.equal(calls.length,3);
});
test("fresh workspaces are registered before RPC and reused, including the configured Route directory", async t => {
  const {root}=await fixture(t);
  const routeCwd=path.join(root,"route # 空间");
  for (const [title,cwd,name] of [
    ["folder",path.join(root,"项目 A#"),"项目 A#"],
    ["no-cwd",undefined,"AgentMesh Route"],
    ["resolved-route",routeCwd,"AgentMesh Route"],
  ]) {
    const projectsDir=path.join(root,title), ids=[];
    const request=async (_url,init)=>{
      const body=JSON.parse(init.body);
      const record=JSON.parse(await fs.readFile(path.join(projectsDir,body.projectId+".json"),"utf8"));
      assert.equal(record.name,name);
      assert.equal(record.projectResources.resources.length,1);
      assert.equal(path.relative(cwd ?? routeCwd,fileURLToPath(record.projectResources.resources[0].folderUri)),"");
      assert.deepEqual(record.permissionGrants,{v2Migrated:true});
      assert.deepEqual(body.prompt,[{text:"first"}]);
      ids.push(record.id);
      return Response.json({conversation:{id:created}});
    };
    const options={projectsDir,env:{...env,AGENT_MESH_DEFAULT_WORKSPACE:routeCwd},request,
      onWorkspaceRegistration:()=>assert.fail("a successful project RPC needs no restart"),
      runCli:()=>assert.fail("project RPC should succeed")};
    for(let i=0;i<2;i++) assert.equal(await createDesktopConversation({cwd,prompt:"first"},options),created);
    assert.equal(ids.length,2);
    assert.equal(ids[0],ids[1]);
    assert.deepEqual((await fs.readdir(projectsDir)).filter(f=>f.endsWith(".json")),[ids[0]+".json"]);
  }
});

test("a cold project tries a distinct Route once on 400/404, then uses the official CLI when necessary", async t => {
  const {root}=await fixture(t);
  for(const [code,routeWorks,preinstalled] of [[400,true,true],[404,false,true],[400,true,false]]) {
    const projectsDir=path.join(root,"projects-"+code+"-"+preinstalled);
    const cwd=path.join(root,"unregistered-"+code);
    const calls=[], registrations=[];
    const routeFile = path.join(projectsDir,"loaded-route.json");
    const routeRecord = JSON.stringify({id:"loaded-route",name:"AgentMesh Route",projectResources:{resources:[{folderUri:pathToFileURL(path.join(root,"route")).href}]}});
    await fs.mkdir(projectsDir);
    if (preinstalled) await fs.writeFile(routeFile,routeRecord);
    const request=async (_url,init)=>{
      const {projectId}=JSON.parse(init.body);
      calls.push(projectId);
      if(calls.length===1) {
        assert.equal(registrations.length,0,"wait for the native host to reject the project");
        assert.notEqual(projectId,"loaded-route");
        const project=JSON.parse(await fs.readFile(path.join(projectsDir,projectId+".json"),"utf8"));
        assert.equal(path.relative(cwd,fileURLToPath(project.projectResources.resources[0].folderUri)),"");
        // A Route published concurrently should also be visible to the fallback lookup.
        if (!preinstalled) await fs.writeFile(routeFile,routeRecord);
        return new Response(null,{status:code});
      }
      assert.equal(registrations.length,1,"report the cold project before trying the Route");
      assert.equal(projectId,"loaded-route");
      return routeWorks?Response.json({conversation:{id:created}}):new Response(null,{status:404});
    };
    const runCli=async (_bin,args,opts)=>{
      assert.equal(opts.cwd,cwd);
      assert.equal(args.at(-1),"first");
      calls.push("cli");
      return {stdout:created};
    };
    assert.equal(await createDesktopConversation({cwd,prompt:"first"},{env,projectsDir,request,runCli,
      onWorkspaceRegistration:event=>registrations.push(event)}),created);
    assert.equal(registrations.length,1);
    const [registration]=registrations;
    assert.deepEqual(registration,{created:true,loaded:false,cwd,workspace_name:path.basename(cwd),reason:"新工作区配置已保存，重启桌面端后显示在项目列表"});
    assert.equal(calls.length,routeWorks?2:3);
    assert.deepEqual(calls.slice(1),routeWorks?["loaded-route"]:["loaded-route","cli"]);
    assert.notEqual(calls[0],"loaded-route");
  }
});

test("a cold Route never retries its own ID and an uncertain native receipt never replays the prompt", async t => {
  const {root}=await fixture(t);
  const projectsDir=path.join(root,"cold-route-projects");
  const opts={projectsDir,env:{...env,AGENT_MESH_DEFAULT_WORKSPACE:path.join(root,"route-cwd")}};
  let attempts=0,cli=0;
  const runCli=async (_bin,_args,{cwd})=>{
    assert.equal(cwd,opts.env.AGENT_MESH_DEFAULT_WORKSPACE);
    assert.ok((await fs.stat(cwd)).isDirectory());
    cli++;return {stdout:created};
  };
  await createDesktopConversation({prompt:"first"},{...opts,runCli,request:async()=>{attempts++;return new Response(null,{status:404});}});
  assert.equal(attempts,1);assert.equal(cli,1);
  const lostReceipt=async()=>{attempts++;return Response.json({});};
  await assert.rejects(createDesktopConversation({cwd:path.join(root,"other"),prompt:"first"},
    {...opts,projectsDir:path.join(root,"other-projects"),request:lostReceipt,runCli}),/未返回有效会话 ID/);
  assert.equal(attempts,2);assert.equal(cli,1);
});
test("an installed Route is not retried for a new project after a server error or uncertain receipt", async t => {
  const {root,projectsDir} = await fixture(t);
  for (const [name,response,expected] of [
    ["unavailable",new Response(null,{status:503}),/503/],
    ["uncertain",Response.json({}),/未返回有效会话 ID/],
  ]) {
    const calls = [];
    const cwd = path.join(root,name);
    await assert.rejects(createDesktopConversation({cwd,prompt:"first"},{
      env,projectsDir,
      request:async (_url,init)=>{ calls.push(JSON.parse(init.body).projectId); return response; },
      onWorkspaceRegistration:()=>assert.fail("a server error or an uncertain receipt is not a cold-project rejection"),
      runCli:()=>assert.fail("do not replay the prompt"),
    }),expected);
    assert.equal(calls.length,1);
    assert.notEqual(calls[0],"route");
  }
});
test("uncertain creation never triggers a duplicate; invalid host credentials stay out of the fallback",async t=>{
  const {cwd,projectsDir}=await fixture(t);
  const opts={cwd,prompt:"一次"};
  const runCli=()=>assert.fail("duplicate CLI creation");
  for (const request of [async()=>Response.json({}),async()=>new Response(null,{status:503}),
      async()=>{throw new TypeError("connection lost");}]) {
    await assert.rejects(createDesktopConversation(opts,{env,projectsDir,request,runCli}),/Antigravity/);
  }
  const independentCli=async (_bin,_args,options)=>{
    assert.equal(options.env.ANTIGRAVITY_CSRF_TOKEN,undefined);
    assert.equal(options.env.ANTIGRAVITY_LS_ADDRESS,undefined);
    return {stdout:created};
  };
  for (const status of [401,403]) assert.equal(await createDesktopConversation(opts,{env,projectsDir,
    request:async()=>new Response(null,{status}),runCli:independentCli}),created);
  assert.equal(await createDesktopConversation(opts,{env:{...env,ANTIGRAVITY_LS_ADDRESS:"https://example.com"},
    projectsDir,request:()=>assert.fail("credential sent to a remote URL"),runCli:independentCli}),created);
});
test("old create request ledgers migrate in place and preserve project information through the queue",async t=>{
  let adapter;
  t.after(()=>adapter?.close());
  const {root,cwd}=await fixture(t);
  const stateDirectory=path.join(root,"state");await fs.mkdir(stateDirectory);
  const file=path.join(stateDirectory,"antigravity.sqlite");
  const old=new DatabaseSync(file);
  old.exec(`CREATE TABLE create_requests(id TEXT PRIMARY KEY,title TEXT,model TEXT,prompt TEXT NOT NULL,status TEXT NOT NULL,thread_id TEXT,error TEXT,created TEXT NOT NULL,updated TEXT NOT NULL);
    INSERT INTO create_requests(id,title,prompt,status,created,updated) VALUES('previous','老会话','旧消息','queued','time','time')`);
  old.close();
  adapter=createAntigravityAdapter({brainDir:path.join(root,"brain"),stateDirectory,pollMs:5});
  const calls=[];
  const submit=async req=>{calls.push(req);return created;};
  await adapter.pump(()=>{},submit);
  assert.deepEqual(calls,[{title:"老会话",model:"",prompt:"旧消息"}]);
  assert.equal(adapter.workspaceReload,"restart_required");
  const pending=adapter.createThread({message:"来源：codex / 源\n\n新消息",title:"新会话",model:"flash",cwd,project_id:"outer"});
  await adapter.pump(()=>{},submit);
  const receipt=await pending;
  assert.equal(receipt.thread_id,created);
  assert.ok(!Object.hasOwn(receipt,"workspace_registration"));
  assert.deepEqual(calls[1],{title:"新会话",model:"flash",cwd,project_id:"outer",prompt:"来源：codex / 源\n\n新消息"});
  const db=new DatabaseSync(file,{readOnly:true});
  try { const row=db.prepare("SELECT cwd,project_id FROM create_requests WHERE title=?").get("新会话");assert.equal(row.cwd,cwd);assert.equal(row.project_id,"outer"); }
  finally {db.close();}
});

test("a separate sidecar records a cold workspace in the successful creation receipt",async t=>{
  let server,sidecar;
  t.after(()=>{server?.close();sidecar?.close();});
  const {root}=await fixture(t);
  const opts={brainDir:path.join(root,"brain"),stateDirectory:path.join(root,"state"),pollMs:5};
  server=createAntigravityAdapter(opts);
  sidecar=createAntigravityAdapter(opts);
  const cwd=path.join(root,"Fresh"), projectsDir=path.join(root,"clean-catalogue");
  await sidecar.pump(()=>{});
  const pending=server.createThread({cwd,title:"首条",message:"新建项目"});
  let deliveries=0;
  await sidecar.pump(()=>{},(input,events)=>createDesktopConversation(input,{
    ...events, env, projectsDir, request:async()=>new Response(null,{status:404}),
    runCli:async()=>{deliveries++;return {stdout:created};},
  }));
  const receipt=await pending;
  assert.equal(deliveries,1);
  assert.equal(receipt.thread_id,created);
  assert.equal(receipt.status,"running");
  assert.deepEqual(receipt.workspace_registration,{published:true,created:true,loaded:false,workspace_name:"Fresh",cwd,reason:"新工作区配置已保存，重启桌面端后显示在项目列表"});
});
