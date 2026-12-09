import test from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {bindHostRestartBanner} from "../src/ui/host-restarts.mjs";

const first = {harness:"fixture", harness_label:"测试宿主", workspace_name:"<项目>", created_at:"today"};
const other = {...first, harness:"second", harness_label:"另一个宿主", workspace_name:"第二个项目"};

function fixture(api) {
  const nodes = Object.fromEntries(["hostRestartBanner","hostRestartMessage","restartHost","dismissHostRestart"].map(id => [id,{}]));
  const notifications = [];
  const refresh = bindHostRestartBanner({$:id=>nodes[id], api, notify:text=>notifications.push(text)});
  return {...nodes, notifications, refresh};
}

test("the global restart bar is initially hidden and exposes both actions as native buttons", async () => {
  const html = await readFile(new URL("../src/ui/index.html",import.meta.url),"utf8");
  assert.match(html, /id="hostRestartBanner"[^>]*hidden>/);
  assert.match(html, /id="hostRestartMessage" role="status"/);
  for (const id of ["restartHost","dismissHostRestart"]) assert.match(html,new RegExp('<button type="button"[^>]+id="'+id+'"'));
});

test("a restart is single-flight, shows progress, and an old poll cannot restore the notice", async () => {
  const calls = [];
  let finishAction, finishPoll;
  const ui = fixture(async (path,method,body) => {
    calls.push({path,method,body});
    if (method === "POST") return new Promise(resolve => {finishAction=resolve;});
    if (calls.length === 1) return {pending:[first,other]};
    return new Promise(resolve => {finishPoll=resolve;});
  });
  await ui.refresh();
  assert.equal(ui.hostRestartMessage.textContent,"测试宿主 新增了工作区「<项目>」，重启后即可在桌面端显示");
  const stalePoll=ui.refresh();
  const restarting=ui.restartHost.onclick();
  await ui.restartHost.onclick();
  await ui.dismissHostRestart.onclick();
  assert.equal(ui.restartHost.disabled,true);
  assert.equal(ui.dismissHostRestart.disabled,true);
  assert.equal(ui.restartHost.textContent,"正在重启…");
  assert.deepEqual(calls.filter(c=>c.method), [{path:"/api/host-restarts/fixture/restart",method:"POST",body:{created_at:first.created_at}}]);
  finishAction({ok:true,pending:[other]});
  await restarting;
  finishPoll({pending:[first,other]});
  await stalePoll;
  assert.equal(ui.hostRestartBanner.hidden,false);
  assert.match(ui.hostRestartMessage.textContent,/另一个宿主/);
  assert.equal(ui.restartHost.disabled,false);
  assert.deepEqual(ui.notifications,["已发送 测试宿主 重启请求"]);
});

test("an already handled recommendation cannot claim another window restarted the host", async () => {
  const ui = fixture(async (_path, method) => method === "POST"
    ? {ok:true, applied:false, pending:[]} : {pending:[first]});
  await ui.refresh();
  await ui.restartHost.onclick();
  assert.equal(ui.hostRestartBanner.hidden,true);
  assert.deepEqual(ui.notifications,[]);
});

test("Later hides the recommendation immediately, rolls back on failure and can be retried", async () => {
  let finish,fail;
  const calls=[];
  const ui=fixture(async (path,method,body) => {
    if(!method) return {pending:[first]};
    calls.push({path,body});
    return new Promise((resolve,reject)=>{finish=resolve;fail=reject;});
  });
  await ui.refresh();
  const failed=ui.dismissHostRestart.onclick();
  assert.equal(ui.hostRestartBanner.hidden,true);
  fail(Error("连接中断"));
  await failed;
  assert.equal(ui.hostRestartBanner.hidden,false);
  assert.deepEqual(ui.notifications,["连接中断"]);
  const retry=ui.dismissHostRestart.onclick();
  finish({ok:true,pending:[]});
  await retry;
  assert.equal(ui.hostRestartBanner.hidden,true);
  assert.deepEqual(calls,[1,2].map(()=>({path:"/api/host-restarts/fixture/dismiss",body:{created_at:first.created_at}})));
});
