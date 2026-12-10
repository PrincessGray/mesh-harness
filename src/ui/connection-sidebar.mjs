import {
  channelAgentMembers, channelPlaceholder, channelState, channelStatus, invitationActions,
  mentionInsertion, messageSeq, reconcileOutgoing, sidebarChannelsKey,
} from "./connections.mjs";
import {attachFiles, bindComposer, encodeFiles} from "./channel-tools.mjs";
import {escapeHtml as esc} from "./markdown.mjs";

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

const markup = `
  <header class="conn-head">
    <div class="conn-heading"><span class="state-dot"></span><h2 id="connectionTitle"></h2></div>
    <button type="button" id="connectionClose" class="icon-btn" aria-label="关闭连接侧栏" title="关闭连接侧栏">×</button>
    <div id="connectionPanelSubtitle" class="conn-subtitle"></div>
    <div class="conn-actions">
      <button type="button" id="connectionFilter" class="btn agent-filter" data-agent-filter aria-pressed="false">隐藏 Agent</button>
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

export function mountConnectionSidebar({root, backdrop, api, getAccount, pairFor, modeName, renderLog, onAction}) {
  const doc = root.ownerDocument;
  const viewport = doc.defaultView.matchMedia("(max-width: 1079px)");
  const remembered = new Map();
  let current = null, opener = null;
  const background = [doc.querySelector(".sidebar"), doc.querySelector("#workspace")].filter(Boolean);
  const ownedInert = new Set();

  function syncDrawer() {
    const modal = !!current && viewport.matches;
    backdrop.hidden = !modal;
    if (modal) {
      root.setAttribute("role", "dialog");
      root.setAttribute("aria-modal", "true");
      for (const el of background) if (!el.inert) { el.inert = true; ownedInert.add(el); }
      if (!root.contains(doc.activeElement)) root.querySelector("#connectionClose")?.focus({preventScroll:true});
    } else {
      root.removeAttribute("role");
      root.removeAttribute("aria-modal");
      for (const el of ownedInert) el.inert = false;
      ownedInert.clear();
    }
  }

  function close({restoreFocus = true} = {}) {
    if (!current) return;
    const v = current;
    const heldFocus = viewport.matches || root.contains(doc.activeElement);
    v.controller.abort();
    clearInterval(v.timer);
    v.draft.text = v.input.value;
    v.draft.files = v.files.take();
    current = null;
    root.hidden = true;
    root.replaceChildren();
    syncDrawer();
    if (restoreFocus && heldFocus) {
      const target = opener?.isConnected ? opener : doc.querySelector("#workspace textarea:not(:disabled), #workspace button");
      target?.focus({preventScroll:true});
    }
    opener = null;
    if (!v.draft.text && !v.draft.files.length && !v.pending.length) remembered.delete(v.chatKey);
  }

  function paint(v) {
    if (v === current) renderLog(v, v.log, v.toggle);
  }

  function update(channel) {
    const v = current;
    if (!v || channel?.channel_id !== v.id) return;
    v.data = channel;
    const accountId = getAccount().account_id;
    const controls = connectionControls(channel, accountId);
    const pair = pairFor(channel);
    const find = s => root.querySelector(s);
    const boundNames = [pair.mine, pair.theirs].map(side => side.includes(" · ") ? side.split(" · ")[0] : "");
    const title = channel.note?.trim() || (boundNames.some(Boolean) ? [boundNames[0] || "我方",boundNames[1] || "对方"].join(" ⇄ ") : channel.peer_account_id ? channel.peer_account_id + " · 会话连接" : "待领取邀请");
    find("#connectionTitle").textContent = title;
    find("#connectionTitle").title = title;
    const dot = find(".state-dot");
    dot.className = "state-dot " + controls.status.tone;
    dot.title = controls.status.label;
    const sub = find(".conn-subtitle");
    const bindings = pair.mine + " ⇄ " + pair.theirs;
    replaceMarkup(sub, '<span class="conn-context-status">' + esc(controls.status.label + " · " + modeName(channel)) + '</span> <span class="conn-bindings">' + esc(bindings) + "</span>");
    sub.title = bindings;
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
    if (!v) return;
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
    const trigger = root.contains(doc.activeElement) ? opener : doc.activeElement;
    close({restoreFocus:false});
    opener = trigger;
    const scope = sidebarChannelsKey(getAccount());
    const chatKey = "contact:" + JSON.stringify([scope, channel.channel_id]);
    const draft = remembered.get(chatKey) ?? {text:"", files:[], pending:[]};
    remembered.set(chatKey,draft);
    root.innerHTML = markup;
    root.hidden = false;
    const form = root.querySelector("form"), input = form.elements.namedItem("message");
    const v = current = {kind:"contact", id:channel.channel_id, data:channel, scope, chatKey, draft,
      rows:[], pending:draft.pending, controller:new AbortController(), input, form,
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
    root.querySelector("#connectionClose").focus({preventScroll:true});
    v.timer = setInterval(() => { if (!doc.hidden) void refresh(); }, 2500);
    return refresh();
  }

  root.addEventListener("click", async e => {
    const v = current;
    if (!v) return;
    if (e.target.closest("#connectionClose")) return close();
    const mention = e.target.closest("[data-conn-mention]");
    if (mention) {
      const input = v.input;
      input.setRangeText(mentionInsertion(input.value.slice(0,input.selectionStart),mention.dataset.connMention),input.selectionStart,input.selectionEnd,"end");
      input.focus(); v.syncComposer(); return;
    }
    const button = e.target.closest("[data-conn-action]");
    if (!button || v.busyAction) return;
    const action = button.dataset.connAction;
    const menu = button.closest("details");
    if (menu) menu.open = false;
    v.busyAction = true; button.disabled = true;
    v.error.textContent = "";
    if (action === "bind" && viewport.matches) close({restoreFocus:false});
    try { await onAction(action, v.data); }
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
      else close();
      return;
    }
    if (!viewport.matches || e.key !== "Tab") return;
    const focusable = [...root.querySelectorAll("button:not(:disabled),textarea:not(:disabled),summary,a[href],input:not(:disabled)")].filter(el => el.getClientRects().length);
    const first = focusable[0], last = focusable.at(-1);
    if (e.shiftKey && doc.activeElement === first) { e.preventDefault(); last?.focus(); }
    if (!e.shiftKey && doc.activeElement === last) { e.preventDefault(); first?.focus(); }
  });
  viewport.addEventListener("change", syncDrawer);
  return {open, update, close, refresh, reset() { close({restoreFocus:false}); remembered.clear(); }, get channel() { return current?.data; }};
}
