import test from "node:test";
import assert from "node:assert/strict";
import {createSidebarCache, sidebarChannelsKey} from "../src/ui/connections.mjs";

function fixture() {
  const values = new Map();
  const storage = {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: key => values.delete(key),
  };
  return {values, storage, cache:createSidebarCache(storage)};
}

test("sidebar restores navigation and each Harness filter independently, including empty results", () => {
  const {storage, cache} = fixture();
  assert.deepEqual(cache.navigation(), {tab:"external", filter:"all"});
  for (const filter of ["all", "codex", "antigravity", "deepseek", "workbuddy", "doubao"]) {
    assert.equal(cache.threads(filter), null);
    cache.saveThreads(filter, [{harness:"codex", thread_id:filter, transcript:"private"}]);
    cache.saveNavigation("messages", filter);
    assert.deepEqual(createSidebarCache(storage).navigation(), {tab:"messages", filter});
  }
  const reload = createSidebarCache(storage);
  assert.deepEqual(reload.threads("all"), [{harness:"codex", thread_id:"all"}]);
  assert.deepEqual(reload.threads("deepseek"), [{harness:"codex", thread_id:"deepseek"}]);
  cache.saveThreads("codex", []);
  assert.deepEqual(reload.threads("codex"), []);
  cache.saveNavigation("missing", "typo");
  assert.deepEqual(reload.navigation(), {tab:"external", filter:"all"});
});

test("rooms retain their local roster without live turns or message bodies", () => {
  const {cache} = fixture();
  const users = [{user_id:"alice", display_name:"Alice"}];
  const members = [{member_id:"a", display_name:"A", handle:"a", status:"muted"}];
  assert.equal(cache.rooms(), null);
  cache.saveRooms([{room_id:"g", title:"Group", users, members, running_members:members, last_message:"private"}]);
  assert.deepEqual(cache.rooms(), [{room_id:"g", title:"Group", users, members}]);
  cache.saveRooms([]);
  assert.deepEqual(cache.rooms(), []);
});

test("switch and logout evict only the previous Hub/account directory; tokens are never cached", () => {
  const {storage, values, cache} = fixture();
  const alice = {configured:true, url:"https://first.test", account_id:"alice"};
  const bob = {...alice, account_id:"bob"};
  const second = {...alice, url:"https://second.test"};
  for (const account of [alice, bob, second])
    cache.saveChannels(account, [{channel_id:account.url + account.account_id, invite_token:"private"}]);
  const same = {...alice, url:alice.url + "/"};
  cache.changeAccount(alice, same);
  assert.deepEqual(cache.channels(same), [{channel_id:"https://first.testalice"}]);
  assert.ok(![...values.values()].join("").includes("private"));
  cache.changeAccount(alice, bob);
  assert.equal(storage.getItem(sidebarChannelsKey(alice)), null);
  assert.deepEqual(cache.channels(bob), [{channel_id:"https://first.testbob"}]);
  cache.changeAccount(bob, {});
  cache.saveChannels({}, [{channel_id:"anonymous"}]);
  assert.equal(cache.channels(bob), null);
  assert.equal(cache.channels({}), null);
  assert.equal(values.size, 1);
  assert.deepEqual(cache.channels(second), [{channel_id:"https://second.testalice"}]);
});

test("malformed rows, invalid JSON and unavailable storage degrade to cache misses", () => {
  const {values, cache} = fixture();
  cache.saveRooms([]);
  const [key] = values.keys();
  for (const broken of ["bad JSON", "{}", "[null]", '[{"room_id":"g","members":[]}]']) {
    values.set(key, broken);
    assert.equal(cache.rooms(), null);
  }
  const deny = () => { throw Error("storage disabled"); };
  const disabled = createSidebarCache({getItem:deny, setItem:deny, removeItem:deny});
  assert.equal(disabled.threads("codex"), null);
  disabled.saveThreads("codex", []);
  disabled.changeAccount({configured:true, url:"http://hub", account_id:"a"}, {});
});
