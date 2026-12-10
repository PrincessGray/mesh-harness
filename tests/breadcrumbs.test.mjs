import test from "node:test";
import assert from "node:assert/strict";
import {bindRouteNavigation, routeHeader, splitToggle} from "../src/ui/breadcrumbs.mjs";

const destinations = html => [...html.matchAll(/data-route-to="([^"]+)"/g)].map(match => match[1]);

test("a direct chat shows its contact, network and live session count", () => {
  const html = routeHeader({kind:"direct",peer:"bob",permanent:true,activeCount:2,note:"变更评审"});
  assert.deepEqual(destinations(html), ["network","connections"]);
  assert.match(html, /aria-current="page"[^>]*>[\s\S]*?bob/);
  assert.match(html, /长期联系人/);
  assert.match(html, /变更评审/);
  assert.match(html, /2 条进行中/);
  assert.doesNotMatch(html, /直接连接/);
  const quiet = routeHeader({kind:"direct",peer:"alice",permanent:false,activeCount:0});
  assert.deepEqual(destinations(quiet),["network"]);
  assert.match(quiet,/临时联系人/);
});

test("full and setup paths keep each ancestor navigable and escape dynamic labels", () => {
  const channel = {title:"<review>",mode:"chat",bindings:"Codex ⇄ DeepSeek",tone:"active"};
  const full = routeHeader({kind:"full",peer:"bob",channel});
  assert.deepEqual(destinations(full),["network","peer"]);
  assert.match(full,/state-dot active/);
  assert.match(full,/&lt;review&gt;/);
  assert.match(full,/问答/);
  assert.match(full,/Codex ⇄ DeepSeek/);
  const setup = routeHeader({kind:"setup",peer:"bob",channel,title:"更换会话"});
  assert.deepEqual(destinations(setup),["network","peer","channel"]);
  assert.equal((setup.match(/aria-current="page"/g)||[]).length,1);
  assert.match(setup,/更换会话/);
  assert.doesNotMatch(setup,/<review>/);
  const anonymous = routeHeader({kind:"full",channel});
  assert.deepEqual(destinations(anonymous),["network"]);
});

test("groups show scope and current roster, and group settings returns to the group", () => {
  const group={scope:"cloud",title:"设计评审",users:[{},{}],members:[{status:"active"},{status:"muted"},{status:"removed"}]};
  const html = routeHeader({kind:"group",group});
  assert.deepEqual(destinations(html),["network"]);
  assert.match(html,/跨端云群/);
  assert.match(html,/2 人 · 2 位 Agent/);
  assert.deepEqual(destinations(routeHeader({kind:"setup",group,title:"群设置"})),["network","group"]);
});

test("the header handles clicks on a crumb's children and releases its delegated listener", () => {
  const handlers = new Map(), calls = [];
  const el = {
    addEventListener:(name,cb)=>handlers.set(name,cb),
    removeEventListener:(name,cb)=>{assert.equal(handlers.get(name),cb);handlers.delete(name);},
    contains:button=>button.inHeader,
  };
  const unbind = bindRouteNavigation(el,target=>calls.push(target));
  for (const [routeTo,inHeader] of [["channel",true],["peer",true],["network",false]]) {
    handlers.get("click")({target:{closest:()=>({dataset:{routeTo},inHeader})}});
  }
  assert.deepEqual(calls,["channel","peer"]);
  unbind();
  assert.equal(handlers.size,0);
  assert.match(splitToggle({expanded:true}),/aria-expanded="true"/);
  assert.match(splitToggle({full:true}),/id="connectionSplit"/);
});