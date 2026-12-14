import assert from "node:assert/strict";
import test from "node:test";
import { contactDirectory } from "../src/ui/connections.mjs";
import { networkListHtml, networkRows } from "../src/ui/network-sidebar.mjs";

const account = { configured: true, account_id: "alice" };
const iso = (h) => new Date(Date.UTC(2025, 0, 12, h)).toISOString();
const channel = (id, peer, kind, status, h, extra = {}) => ({
  channel_id: id,
  peer_account_id: peer,
  channel_kind: kind,
  status,
  updated_at: iso(h),
  initiator_id: "alice",
  ...extra,
});
const channels = [
  channel("one", "bob", "direct", "active", 1),
  channel("two", "bob", "session", "pending", 3, { note: "接口联调", initiator_id: "bob" }),
  channel("three", "charlie", "session", "revoked", 4),
  channel("four", null, "session", "pending", 2),
];
const people = contactDirectory(channels);
const rooms = [{ room_id: "room", scope: "local", title: "设计群", updated_at: iso(2) }];
const base = { account, people, rooms, now: Date.parse(iso(12)) };
const state = (extra = {}) => ({ ...base, ...extra });
const rows = (extra = {}) => networkRows(state(extra));
const render = (extra = {}) => networkListHtml(rows(extra), state(extra));

test("每个联系人一行，聊天和连接变动按实际发生时间排序", () => {
  const previews = new Map([["one", { text: "确认收到", at: iso(5) }]]);
  const latest = rows({ previews });
  assert.equal(latest[0].id, "bob");
  assert.equal(latest[0].text, "确认收到");
  assert.equal(latest[0].pending, 1);
  assert.equal(latest.filter((r) => r.id === "bob").length, 1);
  previews.set("one", { text: "更早的聊天", at: iso(2) });
  assert.equal(rows({ previews })[0].id, "charlie");
  assert.deepEqual(rows({ previews }).find((r) => r.id === "bob").text, "[待你接受] 接口联调");
  assert.equal(rows().find((r) => r.id === "four").title, "待领取邀请");
});
test("待接受云群在前，本地模式仅展示本机群，过期配对隐藏", () => {
  const mixed = [
    ...rooms,
    {
      room_id: "cloud",
      scope: "cloud",
      title: "评审",
      my_status: "pending",
      invite_note: "看看原型",
      updated_at: iso(0),
    },
  ];
  const pairs = [
    { guest_id: "joined", status: "active", created_at: iso(2), note: "接口答疑" },
    { guest_id: "closed", status: "closed" },
    { guest_id: "old", status: "active", expires_at: iso(0) },
  ];
  const list = rows({ rooms: mixed, pairs });
  assert.equal(list[0].id, "cloud");
  assert.match(list[0].text, /待你接受.*看看原型/);
  assert.deepEqual(
    list.filter((r) => r.action === "guest").map((r) => r.id),
    ["joined"],
  );
  assert.deepEqual(
    rows({ rooms: mixed, pairs, account: { configured: false } }).map((r) => r.id),
    ["room"],
  );
});
test("通讯录支持长期临时、邀请汇总与可搜索的折叠群索引", () => {
  const view = { subtab: "contacts", groupsCollapsed: true, permanent: new Set(["bob"]) };
  const html = render(view);
  assert.match(html, /待处理邀请[\s\S]*aria-label="1 条待处理邀请"/);
  assert.match(html, /长期联系人[\s\S]*?data-net-action="person" data-net-id="bob"[\s\S]*?临时联系人/);
  assert.match(html, /aria-expanded="false"/);
  assert.match(render({ ...view, query: "设计" }), /aria-expanded="true"[\s\S]*设计群/);
  assert.doesNotMatch(render({ ...view, account: { configured: false } }), /添加联系人|生成口令|加入连接/);
});
test("未读点按底层会话聚合，待办优先；搜索预览并安全呈现", () => {
  const previews = new Map([["three", { text: "<b>现场</b>", at: iso(8) }]]);
  const unread = new Set(["two", "three"]);
  const html = render({ previews, unread, query: "现场" });
  assert.match(html, /未读消息/);
  assert.match(html, /&lt;b&gt;现场&lt;\/b&gt;/);
  assert.doesNotMatch(html, /<b>|bob/);
  const incoming = render({ unread, query: "接口联调" });
  assert.match(incoming, /1 条待处理邀请/);
  assert.doesNotMatch(incoming, /未读消息/);
});
test("连接状态沿用四种语义色", () => {
  const sources = [
    channel("a", "a", "session", "active", 1),
    channel("b", "b", "session", "pending", 1, { initiator_id: "b" }),
    channel("c", "c", "session", "pending", 1),
    channel("d", "d", "session", "closed", 1),
  ];
  const html = render({ people: contactDirectory(sources) });
  for (const [tone, label] of [
    ["active", "正在连接"],
    ["incoming", "待你接受"],
    ["outgoing", "等待对方接受"],
    ["neutral", "已结束"],
  ]) {
    assert.match(html, new RegExp("tone-" + tone + "[^>]*>\\[" + label + "\\]"));
  }
});
test("联系人始终优先展示最后一条消息，不被连接更新时间或空历史会话覆盖", () => {
  const sources = [
    channel("direct_bob", "bob", "direct", "active", 10),
    channel("ended_bob", "bob", "session", "expired", 11, { note: "旧协作" }),
    channel("empty_kevin", "kevin", "session", "expired", 9, { channel_mode: "cowork" }),
    channel("msg_kevin", "kevin", "session", "expired", 8),
    channel("fresh_dave", "dave", "direct", "active", 7),
  ];
  const previews = new Map([
    ["direct_bob", { text: "NVIDIA 这篇论文很有意思", at: iso(3) }],
    ["msg_kevin", { text: "收到", at: iso(2) }],
  ]);
  const list = rows({ people: contactDirectory(sources), previews });
  const bob = list.find((r) => r.id === "bob");
  const kevin = list.find((r) => r.id === "kevin");
  const dave = list.find((r) => r.id === "dave");
  assert.equal(bob.text, "NVIDIA 这篇论文很有意思");
  assert.equal(bob.at, Date.parse(iso(3)));
  assert.equal(bob.tone, undefined);
  assert.equal(kevin.text, "收到");
  assert.equal(kevin.at, Date.parse(iso(2)));
  assert.equal(kevin.tone, undefined);
  assert.equal(dave.text, "暂无聊天记录");
  assert.equal(dave.tone, "");
});
