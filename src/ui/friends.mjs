import {escapeHtml as esc} from "./markdown.mjs";

const empty = supported => ({supported, friends:[], incoming:[], outgoing:[]});
const sections = ["friends","incoming","outgoing"];

export function friendRelation(directory, peer) {
  if (!directory?.supported || !peer) return "none";
  for (const section of sections) {
    if (directory[section].some(row => row.peer_account_id === peer))
      return section === "friends" ? "friend" : section;
  }
  return "none";
}

export function autoConnectAllowed(config, directory, peer) {
  if (Object.hasOwn(config?.autoAcceptPeers ?? {}, peer)) return config.autoAcceptPeers[peer] === true;
  return friendRelation(directory,peer) === "friend";
}

// Each async response belongs to one signed-in account and one directory revision.
export function createFriends({api, scope, changed = () => {}}) {
  let owner = null, revision = 0, current = empty(null);
  const pending = new Map();
  const state = () => owner && owner === scope() ? current : empty(null);
  function reset() {
    revision++;
    owner = null;
    current = empty(null);
    pending.clear();
  }
  async function refresh() {
    const key = scope();
    if (!key) { reset(); return state(); }
    const ticket = ++revision;
    let directory;
    try { directory = await api("/api/friends"); }
    catch (error) {
      if (key !== scope() || ticket !== revision) return state();
      if (error.status !== 404) throw error;
      directory = empty(false);
    }
    if (key !== scope() || ticket !== revision) return state();
    owner = key;
    current = empty(directory?.supported === true);
    if (current.supported) {
      for (const field of sections) current[field] = (directory[field] ?? []).filter(row => row?.peer_account_id);
    }
    changed();
    return current;
  }
  async function act(op, target, note) {
    const key = scope(), peer = String(target ?? "").trim();
    if (!key || !state().supported) throw Error("当前 Hub 尚未启用好友功能");
    if (!peer) throw Error("请输入对方账号");
    if (!["request","accept","reject","remove"].includes(op)) throw Error("未知好友操作");
    if (pending.has(peer)) throw Error("该联系人的操作正在进行中");
    const task = Symbol(peer);
    pending.set(peer,task);
    try {
      const url = "/api/friends/" + encodeURIComponent(peer);
      const result = op === "request" ? await api("/api/friends/request","POST",{peer_account_id:peer,note:(note ?? "").trim()}) :
        op === "remove" ? await api(url,"DELETE") : await api(url + "/" + op,"POST",{});
      if (key !== scope() || pending.get(peer) !== task) return result;
      // A committed response immediately updates the controls. Reconcile other changes via a fresh read.
      const next = empty(true);
      for (const section of sections) next[section] = current[section].filter(row => row.peer_account_id !== peer);
      if (op === "request" || op === "accept") {
        const section = result.status === "accepted" || op === "accept" ? "friends" : "outgoing";
        next[section].push({...result, peer_account_id:peer});
      }
      revision++;
      current = next;
      changed();
      await refresh().catch(() => {});
      return result;
    } finally { if (pending.get(peer) === task) pending.delete(peer); }
  }
  function people(directory) {
    const result = new Map(directory.map(person => [person.id, person]));
    const data = state();
    if (data.supported) for (const field of sections) for (const {peer_account_id:peer} of data[field]) {
      if (!result.has(peer)) result.set(peer,{id:peer,peerId:peer,connections:[],selected:null});
    }
    return [...result.values()];
  }
  function permanent(legacy) {
    const data = state();
    if (data.supported === false) return legacy;
    return new Set(data.friends.map(row => row.peer_account_id));
  }
  return {get state() { return state(); }, refresh, reset, act, people, permanent, relation:peer => friendRelation(state(),peer)};
}

export function showFriendRequest({openSetupPage, isCurrent, submit, peer = "", onSent}) {
  const page = openSetupPage("friendSetup","添加好友",'<form id="friendRequestForm" class="friend-form" aria-labelledby="setupTitle">' +
    '<label>对方账号<input class="setup-search" name="peer" required autocomplete="off" autocapitalize="none" spellcheck="false" value="'+esc(peer)+'"></label>' +
    '<label>备注（可选）<input class="setup-search" name="note" maxlength="200" autocomplete="off"></label>' +
    '<div><button type="submit" class="btn btn-primary">发送申请</button></div><p class="friend-feedback" role="status"></p></form>', {peer});
  const form = document.getElementById("friendRequestForm"), button = form.querySelector("button");
  form.onsubmit = async event => {
    event.preventDefault();
    if (button.disabled || !form.reportValidity()) return;
    const target = form.elements.namedItem("peer").value.trim();
    const note = form.elements.namedItem("note").value.trim();
    const feedback = form.querySelector("[role=status]");
    button.disabled = true;
    feedback.textContent = "";
    document.getElementById("setupError").textContent = "";
    try {
      const result = await submit(target,note);
      if (!isCurrent(page)) return;
      feedback.textContent = result?.status === "accepted" ? "已成为好友" : "好友申请已发送";
      await onSent?.(target,result);
    } catch (error) {
      if (isCurrent(page)) document.getElementById("setupError").textContent = error.message;
    } finally { button.disabled = false; }
  };
  return page;
}
