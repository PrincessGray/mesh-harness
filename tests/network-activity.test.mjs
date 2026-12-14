import test from "node:test";
import assert from "node:assert/strict";
import {setImmediate as tick} from "node:timers/promises";
import {messagePreview, networkActivity, networkReadState} from "../src/ui/network-activity.mjs";

const stamp = day => new Date(Date.UTC(2025, 0, day)).toISOString();

test("channel summaries compare message and reply times and handle attachment-only posts", () => {
  const activity = networkActivity({changed() {}});
  activity.remember("channel", [
    {body:"first", reply:"reply\n received", created_at:stamp(1),updated_at:stamp(3)},
    {body:"older message", created_at:stamp(2)}
  ]);
  assert.deepEqual(activity.previews.get("channel"), {text:"reply received",at:stamp(3)});
  assert.deepEqual(messagePreview({files:[{name:"notes.pdf"}],created_at:stamp(4)}),
    {text:"[附件] notes.pdf",at:stamp(4)});
});

test("channel summaries traverse ascending history once and ignore duplicate in-flight reads", async () => {
  const paths = [];
  const activity = networkActivity({changed() {}, async api(path) {
    paths.push(path);
    const first = path.includes("since=0&");
    return {messages:Array.from({length:first ? 200 : 1},(_,i)=>({
      seq:first ? i+1 : 201, created_at:first ? stamp(1) : stamp(2),body:first ? "old" : "latest"
    }))};
  }});
  const rows = [{channel_id:"ch_demo"}];
  activity.schedule("channels",rows);
  activity.schedule("channels",rows);
  await tick();
  assert.equal(activity.previews.get("ch_demo").text,"latest");
  activity.schedule("channels",rows);
  assert.deepEqual(paths,["/api/channels/ch_demo/messages?since=0&limit=200","/api/channels/ch_demo/messages?since=200&limit=200"]);
});

test("room preview reads only the tail, skips pending rooms, and ignores responses after account switch", async () => {
  let finish;
  const calls = [];
  const activity = networkActivity({changed() {},api(path) {
    calls.push(path);
    return new Promise(resolve=>{finish=resolve;});
  }});
  activity.schedule("groups",[{room_id:"pending",my_status:"pending"},{room_id:"active",last_seq:400}]);
  assert.deepEqual(calls,["/api/groups/active/messages?after=399&limit=200"]);
  activity.clear();
  finish({messages:[{seq:400,created_at:stamp(1),content:"previous account"}]});
  await tick();
  assert.equal(activity.previews.size,0);
});

test("unread dots follow new incoming activity, clear on open and isolate accounts", async () => {
  const data = new Map();
  const storage = {getItem:key=>data.get(key),setItem:(key,value)=>data.set(key,value)};
  const state = networkReadState(storage,"hub/me");
  const see = (day, sender, shown) => state.observe("channel",{sender_id:sender},{at:stamp(day)},"me",shown);
  see(1,"peer",false);
  assert.equal(state.unread.size,0);
  see(2,"peer",false);
  assert.ok(state.unread.has("channel"));
  state.acknowledge("channel",Date.parse(stamp(2)));
  see(3,"me",false);
  await tick();
  assert.equal(state.unread.size,0);
  const restored = networkReadState(storage,"hub/me");
  restored.observe("channel",{sender_id:"peer"},{at:stamp(4)},"me",false);
  assert.ok(restored.unread.has("channel"));
  const other = networkReadState(storage,"hub/other");
  other.observe("channel",{sender_id:"peer"},{at:stamp(4)},"other",false);
  assert.equal(other.unread.size,0);
});

test("skips dead unclaimed historical channels and avoids re-polling unchanged ended channels", async () => {
  const calls = [];
  const activity = networkActivity({changed() {}, async api(path) {
    calls.push(path);
    return {messages:[{seq:1,created_at:stamp(1),body:"历史消息",attachments:[{name:"a.txt"}]}]};
  }});
  const items = [
    {channel_id:"dead_unclaimed", peer_account_id:null, status:"revoked", updated_at:stamp(2)},
    {channel_id:"ended_with_preview", peer_account_id:"bob", status:"expired", updated_at:stamp(2), last_message:{text:"已有预览",at:stamp(1)}},
    {channel_id:"ended_real", peer_account_id:"kevin", status:"expired", updated_at:stamp(2)},
  ];
  activity.schedule("channels", items);
  await tick();
  assert.deepEqual(calls, ["/api/channels/ended_real/messages?since=0&limit=200"]);
  assert.equal(activity.previews.get("ended_real").text, "历史消息");
  assert.equal(messagePreview({attachments:[{name:"spec.md"}],created_at:stamp(3)}).text, "[附件] spec.md");
});
