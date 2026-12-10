import assert from "node:assert/strict";
import {once} from "node:events";
import test from "node:test";
import {createBridgeHttpServer} from "../src/transport/http.mjs";
import {defaultRestartHost} from "../src/setup.mjs";

const token = "test-only-admin";
const event = {harness:"future-host", harness_label:"Future Host", workspace_name:"Project", cwd:"/fixture/project",
  reason:"新增工作区", created_at:"2030-01-01T00:00:00.000Z"};

async function fixture(t, restartHost) {
  let pending = [event];
  const bridge = {
    listHostRestarts: () => pending,
    dismissHostRestart(harness, version) {
      pending = pending.filter(e => e.harness !== harness || e.created_at !== version);
      return pending;
    },
  };
  const server = createBridgeHttpServer({bridge, token, restartHost}).listen(0,"127.0.0.1");
  await once(server,"listening");
  t.after(() => server.close());
  const base = "http://127.0.0.1:" + server.address().port + "/api/host-restarts";
  const api = async (action = "", body = {}, headers = {}) => {
    const method = action ? "POST" : "GET";
    const response = await fetch(base + action, {method,
      headers: {authorization:"Bearer " + token, "content-type":"application/json", ...headers},
      ...(action && {body:JSON.stringify(body)})});
    return {status:response.status, data:await response.json()};
  };
  return {api, update:e => { pending = [e]; }};
}

test("administrator can list and dismiss a pending notice without restarting a host", async t => {
  const {api} = await fixture(t, () => assert.fail("must not restart"));
  const path = "/" + event.harness + "/dismiss";
  assert.deepEqual((await api()).data.pending, [event]);
  assert.equal((await api(path, {}, {authorization:""})).status, 401);
  assert.equal((await api(path, {}, {origin:"https://unrelated.example"})).status, 403);
  assert.equal((await api(path, {created_at:"stale"})).status, 409);
  assert.deepEqual((await api()).data.pending, [event]);
  assert.deepEqual(await api(path, {created_at:event.created_at}), {status:200, data:{ok:true, applied:true, pending:[]}});
  assert.equal((await api(path)).data.applied, false);
  assert.equal((await api("/" + event.harness + "/restart")).data.applied, false);
});

test("concurrent restarts share one launch; a newer revision survives an older restart", async t => {
  let calls = 0, release, admitted;
  const started = new Promise(r => {admitted = r;});
  const gate = new Promise(r => {release = r;});
  const {api, update} = await fixture(t, async (harness, options) => {
    assert.equal(harness, event.harness);
    assert.equal(options.waitForExit, true);
    calls++;
    admitted();
    await gate;
    return {status:"restarted", harness};
  });
  const path = "/" + event.harness + "/restart";
  const first = api(path, {created_at:event.created_at});
  await started;
  const duplicate = api(path, {created_at:event.created_at});
  // Once the server has handled later requests, the duplicate is either joined or a stale retry.
  assert.equal((await api("/" + event.harness + "/dismiss")).status, 409);
  const next = {...event, workspace_name:"Another", created_at:"2030-01-01T00:00:01.000Z"};
  update(next);
  assert.equal((await api(path,{created_at:next.created_at})).status,409);
  release();
  assert.deepEqual((await first).data, {ok:true, applied:true, pending:[next]});
  assert.ok([200,409].includes((await duplicate).status));
  assert.equal(calls, 1);
  assert.deepEqual((await api(path,{created_at:next.created_at})).data, {ok:true, applied:true, pending:[]});
  assert.equal(calls, 2);
});

test("unsupported, stopped and unsuccessful restarts retain their recommendation for retry", async t => {
  let outcome = "unsupported";
  const {api} = await fixture(t, () => ({status:outcome}));
  const path = "/" + event.harness + "/restart";
  for (const [state, expected] of [["unsupported",501],["not_running",503],["scheduled",503],["failed",503]]) {
    outcome = state;
    const result = await api(path);
    assert.equal(result.status, expected);
    assert.ok(result.data.error);
    assert.deepEqual((await api()).data.pending, [event]);
  }
  outcome = "restarted";
  assert.deepEqual((await api(path)).data, {ok:true, applied:true, pending:[]});
});

test("setup's restart runner waits for the registered launcher and propagates a failed launch", async () => {
  for (const ok of [true,false]) {
    const calls = [];
    async function runAsync(command, args) {
      calls.push({command, args});
      if (command === "pgrep") return {stdout:"1234"};
      assert.equal(command, "/bin/sh");
      if (!ok) throw Error("test launch failure");
      return {stdout:""};
    }
    const result = await defaultRestartHost("antigravity", {platform:"darwin", env:{}, waitForExit:true, runAsync});
    assert.equal(result.status, ok ? "restarted" : "failed");
    assert.equal(calls.length, 2);
  }
  assert.equal(defaultRestartHost("constructor", {platform:"win32"}).status, "unsupported");
});

test("Windows restart reports success only after the hidden helper launches the registered desktop app", async () => {
  let launch;
  const result = await defaultRestartHost("antigravity", {platform:"win32", waitForExit:true, runAsync:async (_command, args, options) => {
    assert.equal(options.windowsHide, true);
    const script = args.at(-1);
    if (script.includes("Select-Object -First 1")) return {stdout:"C:\\User's Apps\\Antigravity.exe\r\n"};
    launch = script;
    return {stdout:""};
  }});
  assert.equal(result.status,"restarted");
  assert.match(launch,/Start-Process -FilePath 'C:\\User''s Apps\\Antigravity\.exe' -ErrorAction Stop/);
});


test("Windows Codex restart addresses the desktop package executable alone and leaves the CLI alone", async () => {
  const image = "C:\\Program Files\\WindowsApps\\OpenAI.Codex_fixture\\app\\ChatGPT.exe";
  const scripts = [];
  const result = await defaultRestartHost("codex",{platform:"win32",waitForExit:true,runAsync:async (_command,args,options) => {
    assert.equal(options.windowsHide,true);
    scripts.push(args.at(-1));
    return {stdout:scripts.length === 1 ? image : ""};
  }});
  assert.equal(result.status,"restarted");
  const [lookup,restart]=scripts;
  assert.match(lookup,/Get-AppxPackage -Name 'OpenAI\.Codex'/);
  assert.match(lookup,/\$_.Id -eq 'App'/);
  assert.match(lookup,/\$_.Path -eq \$image/);
  assert.match(lookup,/resources\/app\.asar/);
  assert.ok(restart.includes("Where-Object { $_.Path -eq '" + image + "' } | ForEach-Object"));
  assert.match(restart,/Start-Process -FilePath 'codex:\/\/'/);

  let reads = 0;
  assert.equal((await defaultRestartHost("codex",{platform:"win32",waitForExit:true,runAsync:async () => {
    reads++; return {stdout:""};
  }})).status,"not_running");
  assert.equal(reads,1);
});
