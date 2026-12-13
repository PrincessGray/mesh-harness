import test from "node:test";
import assert from "node:assert/strict";
import { directAccessMarkup, settingsAccessMarkup } from "../src/ui/access-panels.mjs";
import { contactDetailsMarkup } from "../src/ui/network-detail.mjs";

const peer = { peer_account_id: "bob" };
const directory = { supported: true, friends: [peer], incoming: [], outgoing: [] };
const access = { supported: true, granted_to: [], granted_by: [] };
const details = (state, friends = directory) => contactDetailsMarkup("bob", friends, { enabled: true }, false, state);

test("unsupported hubs hide every full access surface, empty grants keep chat and settings quiet", () => {
  const unsupported = { supported: false, granted_by: [peer], granted_to: [peer] };
  for (const state of [undefined, unsupported, access]) {
    assert.equal(directAccessMarkup("bob", state), "");
    assert.equal(settingsAccessMarkup(state), "");
  }
  assert.doesNotMatch(details(unsupported), /完全权限|data-access-action/);
});

test("only accepted friends get the full access grant button", () => {
  assert.match(details(access), /data-access-action="grant" data-peer="bob">开放完全权限…/);
  for (const friends of [{}, { incoming: [peer] }, { outgoing: [peer] }]) {
    const html = details(access, { ...directory, friends: [], ...friends });
    assert.match(html, /加为好友后可按需开放完全权限/);
    assert.doesNotMatch(html, /data-access-action/);
  }
});

test("both directions coexist, revocation removes only the local warning", () => {
  const sent = { ...peer, local_enabled: true, expires_at: null };
  const state = { ...access, granted_to: [sent], granted_by: [{ ...peer, online: true }] };
  for (const render of [details, value => directAccessMarkup("bob", value)]) {
    const html = render(state);
    assert.match(html, /⚠ 已开放完全权限/);
    assert.match(html, /data-access-action="revoke" data-peer="bob">立即撤销/);
    assert.match(html, /对方已开放完全权限/);
    assert.match(html, /data-access-action="enter" data-peer="bob">进入对方主机/);
    const revoked = render({ ...state, granted_to: [{ ...sent, local_enabled: false }] });
    assert.doesNotMatch(revoked, /⚠ 已开放完全权限|立即撤销/);
    assert.match(revoked, /进入对方主机/);
  }
  assert.match(details(state), /长期有效/);
  assert.equal(directAccessMarkup("alice", state), "");
});

test("settings show expiry, online status and per-peer actions, escaping account names", () => {
  const html = settingsAccessMarkup({ ...access,
    granted_to: [{ ...peer, expires_at: "2040-01-01T00:00:00Z" }],
    granted_by: [{ ...peer, online: false }, { peer_account_id: '<x>"', online: true }],
  });
  assert.match(html, /完全权限授权/);
  assert.match(html, /到期/);
  assert.match(html, /离线/);
  assert.match(html, /在线/);
  assert.match(html, /data-access-action="decline" data-peer="bob">放弃权限/);
  assert.doesNotMatch(html, /<x>/);
  assert.match(html, /&lt;x&gt;/);
});
