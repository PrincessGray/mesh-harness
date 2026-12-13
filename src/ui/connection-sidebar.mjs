import {
  channelAgentMembers, channelPlaceholder, channelState, channelStatus, invitationActions,
  mentionInsertion, messageSeq, reconcileOutgoing, sidebarChannelsKey,
} from "./connections.mjs";
import {attachFiles, bindComposer, encodeFiles} from "./channel-tools.mjs";
import {escapeHtml as esc} from "./markdown.mjs";
import {contactAccessMarkup} from "./access-panels.mjs";
import {bindingRows, contactDetailsMarkup, managedSessions, peerActionsMarkup} from "./network-detail.mjs";
import {bindRouteNavigation, routeHeader, splitToggle} from "./breadcrumbs.mjs";

export function connectionControls(channel, accountId) {
  const state = channelState(channel);
  const invitation = invitationActions(channel, accountId);
  return {
    status:channelStatus(channel, accountId),
    canChat:state === "active",
    canBind:state === "active" || state === "pending",
    canEnd:state === "active",
    canReactivate:!!channel.peer_account_id && ["expired","revoked","closed"].includes(state),
    canArchive:["expired","revoked","closed"].includes(state),
    invitation,
  };
}

// A receipt may update a row previously seen by SSE. Refresh the last page
// inclusive, preserving the older prefix and advancing across any new pages.
export async function readConnectionTail(channelId, previous, api, signal, sinceSeq) {
  const tailStart = (previous.at(-100)?.seq ?? 1) - 1;
  let cursor = Number.isSafeInteger(sinceSeq) ? Math.max(0, Math.min(sinceSeq - 1, tailStart)) : tailStart;
  const rows = previous.filter(row => row.seq <= cursor);
  const url = "/api/channels/" + encodeURIComponent(channelId) + "/messages";
  for (;;) {
    const page = await api(url + "?since=" + cursor + "&limit=100", "GET", undefined, signal);
    signal.throwIfAborted();
    const batch = page.messages || [];
    rows.push(...batch);
    if (batch.length < 100) return rows;
    const next = batch.at(-1)?.seq;
    if (!Number.isSafeInteger(next) || next <= cursor) throw Error("连接历史未返回有效的下一页");
    cursor = next;
  }
}

const strip = '<div class="conn-strip"><div id="connectionTabs" role="tablist" aria-label="辅助栏标签"></div>' +
  '<div class="conn-strip-tools"><button type="button" id="connectionNew" class="icon-btn" data-peer-action="new" aria-label="新建 Agent 连接" title="新建 Agent 连接">＋</button>' +
  '<button type="button" id="connectionClose" class="icon-btn" aria-label="收起辅助栏" title="收起辅助栏"><svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.6"><path d="m8 5 5 5-5 5"/></svg></button></div></div>';

function readingPosition(log) {
  if (!log.clientHeight) return null;
  if (log.scrollHeight - log.scrollTop - log.clientHeight <= 2) return {bottom:true};
  const top = log.getBoundingClientRect().top;
  const index = Array.from(log.children).findIndex(el => el.getBoundingClientRect().bottom > top);
  return {top:log.scrollTop, index, offset:index < 0 ? 0 : log.children[index].getBoundingClientRect().top - top};
}

function restorePosition(log, position) {
  if (!position || !log.clientHeight) return;
  if (position.bottom) {log.scrollTop = log.scrollHeight; return;}
  const anchor = log.children[position.index];
  log.scrollTop = anchor ? log.scrollTop + anchor.getBoundingClientRect().top - log.getBoundingClientRect().top - position.offset : position.top;
}

export function channelLabel(channel, pair) {
  const names = [pair.mine, pair.theirs].map(name => name?.includes(" · ") ? name.split(" · ")[0] : "");
  return channel.note?.trim() || (names.some(Boolean) ? [names[0] || "我方", names[1] || "对方"].join(" ⇄ ") :
    channel.peer_account_id ? channel.peer_account_id + " · 会话连接" : "待领取邀请");
}

const markup = `
  <header class="conn-head">
    <div class="conn-heading"><span class="state-dot"></span><h2 id="connectionTitle"></h2></div>
    <div id="connectionRoute"></div>
    <div id="connectionPanelSubtitle" class="conn-subtitle"></div>
    <div class="conn-actions">
      <button type="button" id="connectionFilter" class="btn agent-filter" data-agent-filter aria-pressed="false">隐藏 Agent</button>
      <button type="button" class="btn conn-view-button" id="connectionFull" title="全宽查看">Full View</button>
      ${splitToggle({full:true})}
      <span id="connectionManage"></span>
    </div>
  </header>
  <section class="conn-invite invitation-bar" hidden></section>
  <div id="connectionLog" class="messages" role="log" aria-label="连接消息" aria-live="off"></div>
  <div class="conn-error" role="status"></div>
  <div class="composer-wrap"><form class="composer" aria-label="连接消息输入框">
    <div class="mention-tools" id="connectionMentions"></div>
    <div class="file-tray"></div><div data-file-error role="alert"></div>
    <div class="composer-body"><textarea name="message" id="connectionMessage" rows="1" aria-label="连接消息"></textarea></div>
    <div class="composer-toolbar">
      <input type="file" multiple hidden><button type="button" class="composer-icon composer-attach" aria-label="添加附件" title="添加附件"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m8 13 7-7a3 3 0 0 1 4.2 4.2l-9 9a5 5 0 0 1-7.1-7.1l9-9M7.6 14.2l7.5-7.5"/></svg></button>
      <span class="composer-hint">Shift + Enter 换行</span>
      <button type="submit" class="composer-icon composer-send" aria-label="发送" title="发送" disabled><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 19V5m-6 6 6-6 6 6"/></svg></button>
    </div>
  </form></div>`;

const actionButton = (action, label, primary = false) =>
  '<button type="button" class="btn' + (primary ? ' btn-primary' : '') + '" data-conn-action="' + action + '">' + label + '</button>';

function replaceMarkup(el, html) {
  if (el._connectionMarkup !== html) {
    el.innerHTML = html;
    el._connectionMarkup = html;
  }
}

export function mountConnectionSidebar({root, backdrop, api, getAccount, pairFor, modeName, renderLog, onAction,
    isPermanent, getFriends, getSuperConfig, getAccess, onPeerAction, getPerson, onPresentation}) {
  const doc = root.ownerDocument;
  const viewport = doc.defaultView.matchMedia("(width < 1080px)");
  const remembered = new Map();
  let current = null, opener = null;
  const background = [doc.querySelector(".sidebar"), doc.querySelector("#workspace")].filter(Boolean);
  const ownedInert = new Set();

  // Each contact retains its ordered tabs while the drawer is collapsed or another contact is open.
  const shelves = new Map();
  let shelf;
  function shelfFor(peerId, anonymousId) {
    const scope = sidebarChannelsKey(getAccount());
    const key = JSON.stringify([scope, peerId || null, peerId ? null : anonymousId]);
    if (!shelves.has(key)) shelves.set(key, {scope, peerId, channels:new Map(), active:null});
    return shelves.get(key);
  }

  function paintTabs() {
    if (!current || !shelf) return;
    const list = root.querySelector("#connectionTabs");
    const idFor = id => "conn-tab-" + encodeURIComponent(id);
    const target = shelf.active ? idFor(shelf.active) : "conn-tab-details";
    const tab = (id, attrs, label, inner) => '<button type="button" role="tab" class="conn-tab" id="' + esc(id) + '" ' +
      attrs + ' aria-controls="connectionTabPanel" aria-selected="' + (id === target) + '" tabindex="' +
      (id === target ? 0 : -1) + '" title="' + esc(label) + '">' + inner + '</button>';
    const items = shelf.peerId ? [tab("conn-tab-details", "data-tab-details", "联系人详情", "联系人详情")] : [];
    const connections = [];
    for (const [id, c] of shelf.channels) {
      const label = channelLabel(c, pairFor(c));
      const status = channelStatus(c, getAccount().account_id);
      connections.push('<span class="conn-tab-group">' + tab(idFor(id), 'data-tab-channel="' + esc(id) + '"', label,
        '<i aria-hidden="true" class="state-dot ' + esc(status.tone) + '"></i><span>' + esc(label) + '</span>') +
        '<button type="button" class="conn-tab-close" data-tab-close="' + esc(id) + '" tabindex="' + (id === shelf.active ? 0 : -1) +
        '" aria-label="关闭标签 ' + esc(label) + '" title="关闭标签">×</button></span>');
    }
    if (connections.length) items.push('<div role="presentation" class="conn-open-tabs">' + connections.join("") + '</div>');
    const html = items.join("");
    if (list._connectionMarkup !== html) {
      const focusId = list.contains(doc.activeElement) ? doc.activeElement.id : null;
      const closeId = list.contains(doc.activeElement) ? doc.activeElement.dataset.tabClose : null;
      replaceMarkup(list,html);
      if (focusId || closeId) [...list.querySelectorAll("button")].find(b =>
        closeId ? b.dataset.tabClose === closeId : b.id === focusId)?.focus({preventScroll:true});
    }
    root.querySelector("#connectionTabPanel").setAttribute("aria-labelledby", target);
    root.querySelector("#connectionNew").hidden = !shelf.peerId;
  }

  function showDetailsTab() {
    const person = getPerson?.(shelf?.peerId) || shelf?.person;
    if (person) openDetails(person);
    else if (shelf?.peerId) onPeerAction?.("back", shelf.peerId);
    else close();
  }

  function closeTab(id) {
    if (!shelf?.channels.has(id)) return;
    const ids = [...shelf.channels.keys()], position = ids.indexOf(id);
    shelf.channels.delete(id);
    if (shelf.active !== id) {
      const key = "contact:" + JSON.stringify([shelf.scope,id]);
      const draft = remembered.get(key);
      if (draft) releaseHistory(key, draft);
      paintTabs();
      focusTab();
      return;
    }
    const next = ids[position + 1] || ids[position - 1];
    if (next) open(shelf.channels.get(next));
    else showDetailsTab();
    focusTab();
  }

  function focusTab() {
    const tab = root.querySelector('[role="tab"][aria-selected="true"]');
    tab?.focus({preventScroll:true});
    const group = tab?.closest?.(".conn-tab-group") || tab;
    group?.scrollIntoView?.({block:"nearest",inline:"nearest"});
  }

  function reopen(person) {
    if (!person?.peerId) return;
    const previous = shelfFor(person.peerId);
    const channel = person.connections.find(c => c.channel_id === previous.active);
    return channel ? open(channel) : openDetails(person);
  }

  function dropChannel(id) {
    for (const book of shelves.values()) {
      if (!book.channels.has(id)) continue;
      if (book === shelf && current) closeTab(id);
      else {
        book.channels.delete(id);
        if (book.active === id) book.active = null;
      }
      remembered.delete("contact:" + JSON.stringify([book.scope, id]));
    }
  }

  function syncTabs(channels) {
    const lookup = new Map(channels.filter(c => c.channel_kind !== "direct").map(c => [c.channel_id,c]));
    for (const book of shelves.values()) {
      for (const id of [...book.channels.keys()]) {
        const fresh = lookup.get(id);
        if (fresh && (fresh.peer_account_id || null) === (book.peerId || null)) book.channels.set(id, fresh);
        else dropChannel(id);
      }
    }
    paintTabs();
  }

  function setPresentation(mode) {
    if (current?.kind !== "contact" || !["full","split"].includes(mode)) return;
    if (root.dataset.presentation === mode) return;
    const v = current;
    const position = readingPosition(v.log);
    root.dataset.presentation = mode;
    syncDrawer();
    restorePosition(v.log, position);
    const button = root.querySelector(mode === "full" ? "#connectionSplit" : "#connectionFull");
    button?.focus({preventScroll:true});
  }

  function syncDrawer() {
    const full = !!current && root.dataset.presentation === "full";
    const modal = !!current && !full && viewport.matches;
    for (const attr of ["aria-pressed","aria-expanded"])
      doc.querySelector("#toggleAux")?.setAttribute(attr, String(!!current && !full));
    doc.querySelector("#peerDetails")?.setAttribute("aria-expanded", String(current?.kind === "details"));
    backdrop.hidden = !modal;
    if (modal) {
      root.setAttribute("role", "dialog");
      root.setAttribute("aria-modal", "true");
      for (const el of background) if (!el.inert) { el.inert = true; ownedInert.add(el); }
      if (!root.contains(doc.activeElement)) root.querySelector("#connectionClose")?.focus({preventScroll:true});
    } else {
      if (full) root.setAttribute("role", "main");
      else root.removeAttribute("role");
      root.removeAttribute("aria-modal");
      for (const el of ownedInert) el.inert = false;
      ownedInert.clear();
    }
  }

  function releaseHistory(key, draft) {
    delete draft.rows;
    delete draft.position;
    if (!draft.text && !draft.files.length && !draft.pending.length) remembered.delete(key);
  }

  function close({restoreFocus = true} = {}) {
    if (!current) return;
    const v = current;
    const heldFocus = viewport.matches || root.contains(doc.activeElement);
    if (v.kind === "contact") {
      v.controller.abort();
      clearInterval(v.timer);
      v.draft.text = v.input.value;
      v.draft.files = v.files.take();
      if (shelf?.channels.has(v.id)) {
        v.draft.rows = v.rows;
        v.draft.position = readingPosition(v.log);
      } else releaseHistory(v.chatKey, v.draft);
    }
    current = null;
    root.hidden = true;
    delete root.dataset.mode;
    delete root.dataset.presentation;
    root.replaceChildren();
    syncDrawer();
    if (restoreFocus && heldFocus) {
      const target = opener?.isConnected ? opener : doc.querySelector("#workspace textarea:not(:disabled), #workspace button");
      target?.focus({preventScroll:true});
    }
    opener = null;
  }

  function beginMode(mode, html) {
    const trigger = root.contains(doc.activeElement) ? opener : doc.activeElement;
    close({restoreFocus:false});
    opener = trigger;
    root.innerHTML = strip + '<section id="connectionTabPanel" role="tabpanel">' + html + '</section>';
    root.dataset.mode = mode;
    root.dataset.presentation = "split";
    root.setAttribute("aria-labelledby", "connectionTitle");
    root.hidden = false;
  }

  function updateDetails(person) {
    const v = current;
    if (v?.kind !== "details" || person?.peerId !== v.peerId) return;
    v.person = person;
    shelf.person = person;
    paintTabs();
    replaceMarkup(root.querySelector("#peerAccess"), contactAccessMarkup(v.peerId, getFriends?.(), getAccess?.()));
    const controls = root.querySelector("#peerActions");
    const control = controls.contains(doc.activeElement) && doc.activeElement.dataset.peerAction;
    replaceMarkup(controls,peerActionsMarkup(v.peerId,getFriends?.(),getSuperConfig?.(),isPermanent(v.peerId)));
    if (control && !controls.contains(doc.activeElement)) {
      (controls.querySelector('[data-peer-action="'+control+'"]') ?? controls.querySelector("button") ?? root.querySelector("#contactChat"))?.focus({preventScroll:true});
    }
    const list = root.querySelector("#peerConnections");
    const html = managedSessions(person, getAccount().account_id, pairFor);
    if (list._connectionMarkup === html) return;
    const focused = list.contains(doc.activeElement) ? doc.activeElement : null;
    const id = focused?.closest("[data-channel]")?.dataset.channel;
    const action = focused?.dataset.action;
    replaceMarkup(list, html);
    if (id && action) {
      const restored = [...list.querySelectorAll("[data-action]")].find(el =>
        el.dataset.action === action && el.closest("[data-channel]")?.dataset.channel === id);
      (restored ?? root.querySelector("#detailNewChannel")).focus({preventScroll:true});
    }
  }

  function openDetails(person) {
    if (!person?.peerId) return;
    if (current?.kind === "details" && current.peerId === person.peerId) return updateDetails(person);
    const returnTo = current?.data?.peer_account_id === person.peerId ? current.id : null;
    beginMode("details", contactDetailsMarkup(person.peerId,getFriends?.(),getSuperConfig?.(),isPermanent(person.peerId),getAccess?.()));
    shelf = shelfFor(person.peerId);
    shelf.active = null;
    current = {kind:"details", peerId:person.peerId, person, error:root.querySelector(".conn-error")};
    updateDetails(person);
    syncDrawer();
    const row = returnTo && [...root.querySelectorAll("[data-channel]")].find(el => el.dataset.channel === returnTo);
    (row?.querySelector('[data-action="view"]') ?? root.querySelector("#connectionClose")).focus({preventScroll:true});
  }

  function paint(v) {
    if (v === current) renderLog(v, v.log, v.toggle);
  }

  function update(channel) {
    const v = current;
    if (v?.kind !== "contact" || channel?.channel_id !== v.id) return;
    v.data = channel;
    const accountId = getAccount().account_id;
    const controls = connectionControls(channel, accountId);
    const pair = pairFor(channel);
    const find = s => root.querySelector(s);
    shelf.channels.set(v.id, channel);
    paintTabs();
    const bindingsSummary = [pair.mine || "我方未绑定", pair.theirs || "对方未绑定"].map(side => side.split(" · ")[0]).join(" ⇄ ");
    const title = channelLabel(channel, pair);
    replaceMarkup(find("#connectionRoute"), routeHeader({kind:"full", peer:channel.peer_account_id,
      channel:{title, tone:controls.status.tone, mode:modeName(channel), bindings:bindingsSummary}}));
    find("#connectionTitle").textContent = title;
    find("#connectionTitle").title = title;
    const dot = find(".conn-heading .state-dot");
    dot.className = "state-dot " + controls.status.tone;
    dot.title = controls.status.label;
    const sub = find(".conn-subtitle");
    replaceMarkup(sub, '<span class="conn-bindings net-binding-pair">' + bindingRows(pair) +
      '</span><span class="conn-context-status">' + esc(controls.status.label + " · " + modeName(channel)) + '</span>');
    sub.title = pair.mine + " ⇄ " + pair.theirs;
    const manage = [];
    if (controls.canEnd) manage.push(actionButton("end","结束连接"));
    if (controls.canReactivate) manage.push(actionButton("reactivate","重新激活"));
    if (controls.canArchive) manage.push(actionButton("archive","归档"));
    replaceMarkup(find("#connectionManage"),
      (controls.canBind ? actionButton("bind", channel.my_threads_count > 0 ? "更换会话" : "绑定我方会话") : "") +
      (manage.length ? '<details class="conn-manage"><summary aria-label="连接管理" title="连接管理">···</summary><div class="conn-menu">' + manage.join("") + "</div></details>" : ""));
    const invite = find(".conn-invite");
    invite.hidden = !controls.invitation.length;
    const incoming = controls.invitation.includes("accept");
    replaceMarkup(invite, invite.hidden ? "" : '<section class="invite-card"><div class="invite-copy"><strong>' +
      (incoming ? "收到连接邀请" : "等待对方接受") + '</strong></div><div class="invite-actions">' +
      (incoming ? actionButton("accept","接受邀请",true) + actionButton("revoke","拒绝") : actionButton("revoke","撤销邀请")) + "</div></section>");
    const members = channelAgentMembers(channel, accountId);
    replaceMarkup(find("#connectionMentions"), !controls.canChat || !members.length ? "" :
      ["所有人", ...members.map(m => m.handle)].map(name =>
        '<button type="button" class="chip" data-conn-mention="' + esc(name) + '">@' + esc(name) + '</button>').join(""));
    v.input.disabled = !controls.canChat;
    v.input.placeholder = channelPlaceholder(channel, accountId);
    find(".composer-attach").hidden = !controls.canChat;
    v.syncComposer();
  }

  async function refresh(sinceSeq) {
    const v = current;
    if (v?.kind !== "contact") return;
    if (v.reading) {
      if (Number.isSafeInteger(sinceSeq)) v.reread = Math.min(v.reread ?? Infinity, sinceSeq);
      return;
    }
    v.reading = true;
    try {
      v.rows = await readConnectionTail(v.id, v.rows, api, v.controller.signal, sinceSeq);
      if (v !== current) return;
      v.historyReady = true;
      reconcileOutgoing(v.pending, v.rows, "contact", getAccount().account_id);
      for (let i = v.pending.length - 1; i >= 0; i--) {
        if (v.pending[i].echo && !v.pending[i].posting) v.pending.splice(i, 1);
      }
      if (v.lastReadError && v.error.textContent === v.lastReadError) v.error.textContent = "";
      v.lastReadError = "";
      paint(v);
    } catch (err) {
      if (current === v) v.error.textContent = v.lastReadError = err.message;
    } finally {
      v.reading = false;
      if (current === v && v.reread != null) {
        const next = v.reread;
        v.reread = null;
        void refresh(next);
      }
    }
  }

  async function send(v) {
    if (v !== current || v.submit.disabled || channelState(v.data) !== "active") return;
    const text = v.input.value.trim(), files = v.files.take();
    v.input.value = "";
    const item = {text, files:files.map(({name,size}) => ({name,size})), sentAt:Date.now(),
      after:v.historyReady ? messageSeq(v.rows.at(-1)) : null, posting:true};
    v.pending.push(item);
    v.syncComposer();
    paint(v);
    v.log.scrollTop = v.log.scrollHeight;
    try {
      const attachments = files.length ? await encodeFiles(files) : undefined;
      if (v.scope !== sidebarChannelsKey(getAccount())) throw Error("云端账号已切换，请重新发送");
      const receipt = await api("/api/send", "POST", {thread:v.id, message:text, attachments,
        mode:v.data.channel_mode || "chat", external_source:"Mesh Harness", wait:false, wake_on_return:false});
      item.receiptSeq = receipt.seq;
      if (item.echo && receipt.seq && item.echo !== receipt.seq) item.echo = null;
      item.after ??= Math.max(0, (receipt.seq || 1) - 1);
    } catch (err) {
      item.error = err.message;
      if (files.length && v.scope === sidebarChannelsKey(getAccount())) {
        if (current?.chatKey === v.chatKey) {
          current.files.restore(files);
          if (!current.input.value) current.input.value = text;
        } else {
          v.draft.files = [...v.draft.files, ...files];
          v.draft.text ||= text;
        }
      }
    } finally {
      item.posting = false;
      if (current?.chatKey === v.chatKey) {
        current.syncComposer();
        paint(current);
        void refresh(item.receiptSeq || 1);
      }
    }
  }

  function open(channel) {
    if (!channel?.channel_id || channel.channel_kind === "direct") return;
    if (current?.id === channel.channel_id && current.scope === sidebarChannelsKey(getAccount())) {
      update(channel);
      return refresh();
    }
    beginMode("chat", markup);
    shelf = shelfFor(channel.peer_account_id, channel.channel_id);
    shelf.active = channel.channel_id;
    const scope = sidebarChannelsKey(getAccount());
    const chatKey = "contact:" + JSON.stringify([scope, channel.channel_id]);
    const draft = remembered.get(chatKey) ?? {text:"", files:[], pending:[]};
    remembered.set(chatKey,draft);
    const form = root.querySelector("form"), input = form.elements.namedItem("message");
    const v = current = {kind:"contact", id:channel.channel_id, data:channel, scope, chatKey, draft,
      rows:draft.rows || [], pending:draft.pending, controller:new AbortController(), input, form,
      log:root.querySelector("#connectionLog"), toggle:root.querySelector("#connectionFilter"),
      error:root.querySelector(".conn-error"), submit:form.querySelector("[type=submit]")};
    input.value = draft.text;
    const upload = form.querySelector("input[type=file]");
    v.files = attachFiles(form, upload, form.querySelector(".file-tray"), () => v.syncComposer?.());
    v.syncComposer = bindComposer(form, () => ({hasFiles:!!v.files.count, blocked:v.pending.some(item => item.posting)}));
    if (draft.files.length) v.files.restore(draft.files);
    form.querySelector(".composer-attach").onclick = () => upload.click();
    form.onsubmit = e => { e.preventDefault(); void send(v); };
    update(channel);
    paint(v);
    syncDrawer();
    restorePosition(v.log, draft.position);
    focusTab();
    v.timer = setInterval(() => { if (!doc.hidden) void refresh(); }, 2500);
    return refresh();
  }

  bindRouteNavigation(root, target => {
    if (current?.kind === "contact") onPresentation?.(target,current.data);
  });
  root.addEventListener("keydown", e => {
    const button = e.target.closest('[role="tab"]');
    if (!button) return;
    if (e.key === "Delete" && button.dataset.tabChannel) {
      e.preventDefault(); closeTab(button.dataset.tabChannel); return;
    }
    if (!["ArrowLeft","ArrowRight","Home","End"].includes(e.key)) return;
    const tabs = [...root.querySelectorAll('[role="tab"]')];
    const index = tabs.indexOf(button);
    const next = e.key === "Home" ? 0 : e.key === "End" ? tabs.length-1 :
      (index + (e.key === "ArrowLeft" ? -1 : 1) + tabs.length) % tabs.length;
    e.preventDefault();
    tabs[next].click();
    focusTab();
  });
  root.addEventListener("click", async e => {
    const v = current;
    if (!v) return;
    if (e.target.closest("#connectionClose")) return close();
    if (e.target.closest("#connectionFull")) return onPresentation?.("full", v.data);
    if (e.target.closest("#connectionSplit")) return onPresentation?.("split", v.data);
    const tabClose = e.target.closest("[data-tab-close]");
    if (tabClose) return closeTab(tabClose.dataset.tabClose);
    if (e.target.closest("[data-tab-details]")) {showDetailsTab(); focusTab(); return;}
    const tab = e.target.closest("[data-tab-channel]");
    if (tab) return open(shelf.channels.get(tab.dataset.tabChannel));
    const peerButton = e.target.closest("[data-peer-action]");
    if (peerButton) {
      const peerId = v.kind === "details" ? v.peerId : v.data.peer_account_id;
      if (peerId && !v.peerActionPending) {
        v.peerActionPending = true;
        peerButton.disabled = true;
        if (v.error) v.error.textContent = "";
        try { await onPeerAction(peerButton.dataset.peerAction, peerId); }
        catch (err) { if (current === v) v.error.textContent = err.message; }
        finally { v.peerActionPending = false; peerButton.disabled = false; }
      }
      return;
    }
    const mention = e.target.closest("[data-conn-mention]");
    if (mention) {
      const input = v.input;
      input.setRangeText(mentionInsertion(input.value.slice(0,input.selectionStart),mention.dataset.connMention),input.selectionStart,input.selectionEnd,"end");
      input.focus(); v.syncComposer(); return;
    }
    const button = e.target.closest(v.kind === "details" ? "[data-action]" : "[data-conn-action]");
    if (!button || v.busyAction) return;
    const action = button.dataset.connAction ?? button.dataset.action;
    const channel = v.kind === "details"
      ? v.person.connections.find(c => c.channel_id === button.closest("[data-channel]")?.dataset.channel)
      : v.data;
    if (!channel) return;
    const menu = button.closest("details");
    if (menu) menu.open = false;
    v.busyAction = true; button.disabled = true;
    v.error.textContent = "";
    try { await onAction(action, channel); }
    catch (err) { if (current === v) v.error.textContent = err.message; }
    finally { v.busyAction = false; button.disabled = false; }
  });
  backdrop.addEventListener("click", () => close());
  doc.addEventListener("keydown", e => {
    if (!current || e.defaultPrevented || !root.contains(e.target)) return;
    if (e.key === "Escape") {
      const menu = root.querySelector("details[open]");
      e.preventDefault();
      if (menu) { menu.open = false; menu.querySelector("summary").focus(); }
      else if (root.dataset.presentation === "full") onPresentation?.("split", current.data);
      else close();
      return;
    }
    if (root.dataset.presentation === "full" || !viewport.matches || e.key !== "Tab") return;
    const focusable = [...root.querySelectorAll("button:not(:disabled),textarea:not(:disabled),summary,a[href],input:not(:disabled)")].filter(el => el.getClientRects().length);
    const first = focusable[0], last = focusable.at(-1);
    if (e.shiftKey && doc.activeElement === first) { e.preventDefault(); last?.focus(); }
    if (!e.shiftKey && doc.activeElement === last) { e.preventDefault(); first?.focus(); }
  });
  viewport.addEventListener("change", syncDrawer);
  return {
    open, openDetails, update, updateDetails, close, refresh, reopen, setPresentation, syncTabs, dropChannel, closeTab,
    reset() { close({restoreFocus:false}); remembered.clear(); shelves.clear(); shelf = null; },
    get presentation() { return root.dataset.presentation || "split"; },
    get channel() { return current?.data; },
    get peerId() { return current?.peerId ?? current?.data?.peer_account_id ?? null; },
    get mode() { return root.dataset.mode ?? null; },
  };
}
