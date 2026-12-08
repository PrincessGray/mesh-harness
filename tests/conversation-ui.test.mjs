import test from "node:test";
import assert from "node:assert/strict";
import { displayMessage, renderMarkdown } from "../src/ui/markdown.mjs";
import { createHistoryCache, reconcileOutgoing, runningTurn, thinkingState } from "../src/ui/connections.mjs";

const user = (n, text = "你好") => ({message_number:n, role:"user", text});
const reply = (n, text = "收到") => ({message_number:n, role:"assistant", text});
const storage = () => {
  const map = new Map();
  return {map, getItem:k=>map.get(k) ?? null, setItem:(k,v)=>map.set(k,v)};
};

test("display strips native metadata without modifying history or Markdown examples", () => {
  const xml = ["environment_context","permissions","collaboration_mode","turn_aborted","oai-mem-citation"]
    .map(t=>"<"+t+" version=\"1\">\n内部\n</"+t+">").join("\r\n");
  const original = "收到\n"+xml+'\n  ::browser-complete{title="完成"}\r\n';
  const raw = reply(2, original);
  assert.equal(displayMessage(raw.text,"assistant"),"收到");
  assert.equal(raw.text,original);
  assert.equal(renderMarkdown(displayMessage(xml+"\n::task-done{x=1}","assistant")),"");
  assert.equal(displayMessage("来源：external / Mesh Harness\r\n\r\n你好","user"),"你好");
  assert.equal(displayMessage("保留\n来源：external / Test\n\n引用","user"),"保留\n来源：external / Test\n\n引用");
  assert.equal(displayMessage("来源：codex / Alice\n\n正文","user"),"来源：codex / Alice\n\n正文");
  const sample = ["~~~xml",xml.replaceAll("\r\n","\n"),"::keep{x=1}","~~~"].join("\n");
  assert.equal(displayMessage(sample,"assistant"), sample);
  assert.equal(displayMessage("示例 \x60<turn_aborted>x</turn_aborted>\x60","assistant"),"示例 \x60<turn_aborted>x</turn_aborted>\x60");
});

test("two identical sends reconcile against different subsequent user rows, including routed echoes", () => {
  const items = [{text:"你好",after:3},{text:"你好",after:3}];
  const rows = [user(3),reply(4,"你好"),user(5,"来源：external / Mesh Harness\n\n你好")];
  reconcileOutgoing(items,rows,"thread");
  assert.deepEqual(items.map(i=>i.echo),[5,undefined]);
  items.shift();
  reconcileOutgoing(items,rows,"thread");
  assert.equal(items[0].echo,undefined);
  reconcileOutgoing(items,[...rows,user(6)],"thread");
  assert.equal(items[0].echo,6);
});

test("contact and room echoes require own sender and use acknowledged sequence when available", () => {
  for (const [kind, make] of [
    ["group",(seq,id)=>({seq,sender_type:"human",sender_user_id:id,content:"好"})],
    ["contact",(seq,id)=>({seq,sender_id:id,body:"好"})],
  ]) {
    const p = [{text:"好",after:1,receiptSeq:5},{text:"好",after:1,error:"断开了"}];
    reconcileOutgoing(p,[make(2,"alice"),make(4,"bob")],kind,"alice");
    assert.ok(!p[0].echo);
    reconcileOutgoing(p,[make(4,"bob"),make(5,"alice")],kind,"alice");
    assert.equal(p[0].echo,5); assert.ok(!p[1].echo);
  }
});

test("thinking follows the submitted turn, native activity and visible replies", () => {
  for (const status of ["queued","dispatching","native_queued","native_running","running"]) assert.ok(runningTurn(status));
  const old = [user(1),reply(2)], active = {turn_id:"new",status:"running"};
  const start = thinkingState(null,{turn_id:"old",status:"completed"},old,[{text:"你好"}]);
  assert.ok(start.visible);
  let s = thinkingState(start,active,[...old,user(3)],[{echo:3,turnId:"new"}]);
  assert.ok(s.visible);
  s = thinkingState(s,active,[...old,user(3),reply(4,"::browser-complete{x=1}")],[]);
  assert.ok(s.visible);
  s = thinkingState(s,active,[...old,user(3),reply(5)],[]);
  assert.ok(!s.visible);
  assert.ok(!thinkingState(s,active,[...old,user(3),reply(5)],[]).visible);
  assert.ok(thinkingState(s,{...active,turn_id:"next"},old,[]).visible);
  for (const status of ["completed","failed","awaiting_approval"])
    assert.ok(!thinkingState(start,{status},old,[{done:true}]).visible);
});

test("history restores the latest 30 synchronously with paging, isolates harnesses and evicts least recently opened", () => {
  const disk=storage(), cache=createHistoryCache(disk);
  const rows=Array.from({length:50},(_,i)=>user(i+1,i===49?"来源：external / Mesh Harness\n\n尾页":"历史"));
  cache.write("thread","thread:codex/A",rows,null);
  const warm=createHistoryCache(disk).read("thread:codex/A");
  assert.equal(warm.rows.length,30); assert.equal(warm.before,21); assert.equal(warm.rows.at(-1).text,"尾页");
  assert.ok(!cache.read("thread:doubao/A"));
  for(let i=0;i<14;i++) cache.write("group","group:"+i,[{seq:1,sender_type:"human",content:"消息"}],null);
  cache.read("thread:codex/A"); cache.write("group","group:14",[],null);
  assert.ok(!cache.read("group:0")); assert.ok(cache.read("thread:codex/A")); assert.ok(cache.read("group:14"));
  cache.write("contact","contact:alice",[user(1,"私人联系")],null);
  assert.ok(!cache.read("contact:alice"));
});

test("history storage stays bounded for long reports and still works when localStorage is unavailable", () => {
  const disk=storage(), cache=createHistoryCache(disk);
  for(let i=0;i<24;i++) cache.write("thread","thread:"+i,[reply(1,"甲".repeat(100000))],null);
  assert.ok([...disk.map.values()][0].length<=256*1024);
  assert.ok(cache.read("thread:23").rows[0].text.endsWith("…"));
  const denied=createHistoryCache({getItem(){throw Error("denied")},setItem(){throw Error("quota")}});
  assert.doesNotThrow(()=>denied.write("thread","test",[user(1)],null));
  assert.ok(!denied.read("test"));
});

test("a partially corrupted stored history is a cache miss", () => {
  const disk = storage();
  disk.setItem("mesh-harness.history.v1", JSON.stringify([{key:"group:r",rows:[null]}]));
  assert.equal(createHistoryCache(disk).read("group:r"), undefined);
});

test("unread history with identical text cannot acknowledge a send before its baseline arrives", () => {
  const p = [{text:"你好",after:null}];
  reconcileOutgoing(p,[user(6)],"thread");
  assert.ok(!p[0].echo);
  p[0].after = 6;
  reconcileOutgoing(p,[user(6),user(7)],"thread");
  assert.equal(p[0].echo,7);
});
