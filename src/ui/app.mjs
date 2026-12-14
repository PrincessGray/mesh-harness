import { createAccess, hostBannerMarkup, hostPickerMarkup } from "./full-access.mjs";
import { directAccessMarkup } from "./access-panels.mjs";
import { showGrantDialog, showRemoteCreateDialog } from "./access-dialog.mjs";
import { createSuperAgentView } from "./super-agent-view.mjs";
import { autoConnectAllowed, createFriends, showFriendRequest } from "./friends.mjs";
import { directHistoryId, directAgentMembers, sendInstantDirect } from "./connections.mjs";
import { floatingSessions, pendingInvitations, pendingListHtml } from "./network-detail.mjs";
import { createDirectDrafts, directRoutes, directComposerState, channelStatus, invitationActions, parseJoinText, createHistoryCache, messageSeq, reconcileOutgoing, runningTurn, thinkingState, archiveChannel, archiveKey, bindingPair, channelState, contactDirectory, createSidebarCache, mentionInsertion, channelAgentMembers, channelAttachments, channelMessageParts, requestReactivation, isHistorical, readArchive, readPermanentPeers, restoreChannels, setPeerPermanent, sidebarChannelsKey } from "./connections.mjs";

import { displayMessage, escapeHtml as esc, groupMentions, renderMarkdown } from "./markdown.mjs";

import {noteHtml, attachmentLabels, attachFiles, bindComposer, downloadAttachment, encodeFiles} from "./channel-tools.mjs";
import { bindHostRestartBanner } from "./host-restarts.mjs";
import { networkActivity, networkReadState } from "./network-activity.mjs";
import { mountNetworkSidebar } from "./network-sidebar.mjs";
import { openGroupEditor } from "./group-editor.mjs";
import { routeHeader, bindRouteNavigation, splitToggle } from "./breadcrumbs.mjs";
import { channelLabel, mountConnectionSidebar } from "./connection-sidebar.mjs";
import { agentHiddenEmpty, agentToggleLabel, createAgentVisibility, filterAgentMessages } from "./agent-visibility.mjs";

const $ = (id) => document.getElementById(id);
const names = {
  codex: "Codex",
  antigravity: "Antigravity",
  deepseek: "DSH",
  workbuddy: "WorkBuddy",
  doubao: "豆包",
};
const assets = {
  codex: "codex.svg",
  antigravity: "antigravity.svg",
  deepseek: "deepseek.svg",
  workbuddy: "workbuddy.svg",
  doubao: "doubao.png",
};
const icon = (h, alt = names[h] || "") =>
  '<img width="16" height="16" class="h-icon ' +
  (h === "codex" ? "codex-invert" : "") +
  '" src="/icons/' +
  (assets[h] || "mesh.svg") +
  '" alt="' +
  esc(alt) +
  '">';
const field = (id, label, control) =>
  '<div class="field"><label for="' +
  id +
  '">' +
  esc(label) +
  "</label>" +
  control +
  "</div>";
const empty = (text) => '<div class="empty-note">' + esc(text) + "</div>";
const button = (id, text, primary = false) =>
  '<button class="btn' +
  (primary ? " btn-primary" : "") +
  '" id="' +
  id +
  '">' +
  esc(text) +
  "</button>";
const encode = encodeURIComponent;
const accountKey = "mesh-harness.account.v1";
function stored(key, fallback) {
  try {
    return JSON.parse(localStorage.getItem(key)) ?? fallback;
  } catch {
    return fallback;
  }
}
function save(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {}
}
const historyCache = createHistoryCache(localStorage);
const agentVisibility = createAgentVisibility();
const outboxes = new Map();
const composerDrafts = new Map();
const directDrafts = createDirectDrafts({
  invite:peer => api("/api/channels","POST",{peer_account_id:peer,channel_kind:"direct",channel_mode:"chat",ttl_sec:3600}),
  send:(id,message) => api("/api/send","POST",{thread:id,message,mode:"chat",
    external_source:"Mesh Harness",wait:false,wake_on_return:false}),
  changed:(peer,event,text) => {
    if (view?.kind === "direct" && view.id === peer) {
      if (event === "sent") {
        if ($("message")?.value.trim() === text) $("message").value = "";
        if (view.pausedDraft?.trim() === text) view.pausedDraft = "";
      }
      paintDirectDraft(view);
      if (!directDrafts.get(peer)) void refreshView(view,true);
    }
  },
});
const sidebarCache = createSidebarCache(localStorage);
let account = stored(accountKey, {}), accountVersion = 0, identityReady = false;
let {tab, filter} = sidebarCache.navigation();
let threads = sidebarCache.threads(filter),
  rooms = sidebarCache.rooms() ?? [],
  channels = sidebarCache.channels(account) ?? [],
  guestPairs = [];
let guestRequest = 0, alphabetical = false;
const subtabKey = "mesh-harness.network-tab.v1";
const roomIndexKey = "mesh-harness.room-index-collapsed.v1";
let subtab = stored(subtabKey, "messages") === "contacts" ? "contacts" : "messages";
let groupsCollapsed = stored(roomIndexKey, false) === true;
let readState = networkReadState(localStorage, sidebarChannelsKey(account) || "local");
const activity = networkActivity({api, changed:paintNetwork, observe(id, row, preview) {
  const sidebarId = connectionSidebar.channel?.channel_id;
  const visible = !document.hidden && (sidebarId === id || (view && !view.setup && (view.activeId || view.id) === id &&
    connectionSidebar.presentation !== "full" && (!connectionSidebar.mode || !matchMedia("(width < 1080px)").matches) &&
    (!matchMedia("(max-width:720px)").matches || document.querySelector(".app").classList.contains("detail"))));
  readState.observe(id,row,preview,account.account_id,visible);
}});
const network = mountNetworkSidebar({onAction:(action,id) => {
  Promise.resolve().then(() => networkAction(action,id)).catch(err => notify(err.message));
}});
let view = null,
  externalRequest = 0,
  roomsRequest = 0,
  channelsRequest = 0,
  threadError = "",
  focusBefore = null,
  toastTimer;
const keyOf = (t) => JSON.stringify(t.remote ? [t.host, t.harness, t.thread_id] : [t.harness, t.thread_id]);
function notify(text) {
  $("toast").classList.remove("access-toast");
  $("toast").textContent = text;
  $("toast").classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $("toast").classList.remove("show"), 3500);
}
async function api(path, method = "GET", body, signal) {
  const headers = { "x-mesh-view": "dashboard" };
  if (window.__BRIDGE_TOKEN__)
    headers.Authorization = "Bearer " + window.__BRIDGE_TOKEN__;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    cache: "no-store", signal,
  });
  if (!res.ok) {
    const error = await res.json().catch(() => null);
    throw Object.assign(new Error(error?.error || "HTTP " + res.status), {status:res.status});
  }
  return res.json();
}
function on(id, event, fn) {
  const el = $(id);
  el.addEventListener(event, async e => {
    const owner = view?.setup && $("workspace").contains(el) ? view : null;
    try {
      await fn(e);
    } catch (err) {
      if (owner && owner !== view) return;
      if (owner) $("setupError").textContent = err.message;
      else if ($("overlay").classList.contains("open")) $("dialogError").textContent = err.message;
      else notify(err.message);
    }
  });
}
function openDialog(title, html) {
  focusBefore = document.activeElement;
  $("dialogTitle").textContent = title;
  $("dialogError").textContent = "";
  $("dialogBody").onclick = null;
  $("dialogBody").innerHTML = html;
  $("overlay").classList.add("open");
  $("closeDialog").focus();
}
function closeDialog() {
  $("overlay").classList.remove("open");
  $("dialogBody").replaceChildren();
  focusBefore?.focus();
}
on("closeDialog", "click", closeDialog);
on("overlay", "click", (e) => {
  if (e.target === $("overlay")) closeDialog();
});
document.addEventListener("keydown", (e) => {
  if (!$("overlay").classList.contains("open")) return;
  if (e.key === "Escape") closeDialog();
  if (e.key !== "Tab") return;
  const items = [
    ...$("overlay").querySelectorAll(
      "button:not(:disabled),input:not(:disabled),select,textarea,summary",
    ),
  ].filter((el) => el.offsetParent);
  if (e.shiftKey && document.activeElement === items[0]) {
    e.preventDefault();
    items.at(-1)?.focus();
  }
  if (!e.shiftKey && document.activeElement === items.at(-1)) {
    e.preventDefault();
    items[0]?.focus();
  }
});
function paintAccount() {
  const enabled = identityReady && account.configured;
  document.documentElement.toggleAttribute("data-cloud", enabled);
  document.querySelector('[data-tab="messages"]').textContent = "组网";
  if ($("emptyHint")) $("emptyHint").textContent = enabled ? "选择联系人、群组或外部会话" : "选择群组或本机会话";
  $("accountBtn").textContent = account.account_id
    ? "@" + account.account_id
    : account.configured
      ? "云端账号"
      : "未登录";
}
let directoryStream;
function watchChannelUpdates() {
  directoryStream?.abort();
  directoryStream = null;
  if (!account.configured || !account.account_id) return;
  const controller = new AbortController();
  directoryStream = controller;
  const listen = async () => {
    const headers = window.__BRIDGE_TOKEN__ ? {Authorization:"Bearer " + window.__BRIDGE_TOKEN__} : {};
    const response = await fetch("/api/channels/events", {headers,signal:controller.signal,cache:"no-store"});
    if (response.status === 204) return;
    if (!response.ok || !response.body) throw Error("频道事件流暂不可用");
    if (!controller.signal.aborted) {
      void friends.refresh().catch(() => {});
      void access.refresh();
    }
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = "";
    for (;;) {
      const {done,value} = await reader.read();
      if (done) throw Error("频道事件流已断开");
      buffer += value;
      const frames = buffer.split("\n\n");
      buffer = frames.pop();
      for (const frame of frames.filter(f => f.startsWith("event: message-preview\n"))) {
        const line = frame.split("\n").find(x => x.startsWith("data: "));
        if (!line || controller.signal.aborted || tab !== "messages") continue;
        const {channel_id:id, seq} = JSON.parse(line.slice(6));
        if (!channels.some(c => c.channel_id === id) || !Number.isSafeInteger(seq) || seq < 1) continue;
        if (connectionSidebar.channel?.channel_id === id) void connectionSidebar.refresh(seq);
        if (view?.kind === "direct" && view.activeId === id) void refreshView(view);
        void api("/api/channels/"+encode(id)+"/messages?limit=1&since="+(seq-1),"GET",undefined,controller.signal)
          .then(page => { if (!controller.signal.aborted) activity.remember(id,page.messages || []); }).catch(() => {});
      }
      if(frames.some(frame=>frame.startsWith("event: groups\n"))) {
        void loadRooms().catch(err => notify(err.message));
        if(view?.kind==="group" && view.data.scope==="cloud") void refreshView(view);
      }
      if (!controller.signal.aborted && frames.some(frame => /^event: (full_access|friends)\n/.test(frame)))
        void access.refresh();
      if (frames.some(frame => frame.startsWith("event: friends\n")) && !controller.signal.aborted) {
        void friends.refresh().catch(err => { if (!controller.signal.aborted) notify(err.message); });
      }
      if (frames.some(frame => frame.startsWith("event: channels\n")) &&
          (tab === "messages" || ["contact","direct"].includes(view?.kind) || directDrafts.hasWaiting()))
        void loadChannels().catch(() => {});
    }
  };
  listen().catch(() => {
    if (!controller.signal.aborted) setTimeout(() => {
      if (directoryStream === controller) watchChannelUpdates();
    }, 5000);
  });
}
function updateAccount(data) {
  const next = {
    configured: !!data.configured,
    url: data.url || null,
    account_id: data.account_id || null,
  };
  const changed = !!account.configured !== next.configured || account.url !== next.url || sidebarChannelsKey(account) !== sidebarChannelsKey(next);
  sidebarCache.changeAccount(account, next);
  account = next;
  save(accountKey, account);
  if (changed) {
    cloudAccountGeneration++;
    document.querySelector("#accessDialog[open]")?.close();
    access.reset();
    composerDrafts.clear();
    connectionSidebar.reset();
    for (const key of outboxes.keys()) if (key.startsWith("contact:") || key.startsWith("guest:")) outboxes.delete(key);
    directDrafts.clear();
    activity.clear();
    readState = networkReadState(localStorage, sidebarChannelsKey(account) || "local");
    guestPairs = [];
    guestRequest++;
    channelsRequest++;
    roomsRequest++;
    rooms=rooms.filter(room=>room.scope!=="cloud");
    if(view?.data?.scope==="cloud" || view?.kind==="groupManage") showEmpty();
    void loadRooms().catch(err => notify(err.message));
    featureScope = undefined;
    capabilitiesReady = false;
    bindingDetails.clear();
    channels = sidebarCache.channels(account) ?? [];
    if (["friendSetup","contact","direct","peer","invitations","pairSetup","groupSetup","guest","joinSetup","channelSetup"].includes(view?.kind)) showEmpty();
    paintLists();
  }
  if (changed) friends.reset();
  loadAccountFeatures();
  if (changed || (!directoryStream && account.configured && account.account_id)) watchChannelUpdates();
  paintAccount();
  paintNetwork();
}
function theme(value) {
  document.documentElement.dataset.theme = value;
  $("themeBtn").setAttribute(
    "aria-label",
    value === "dark" ? "切换到浅色" : "切换到深色",
  );
  save("mesh-harness.theme", value);
}
theme(stored("mesh-harness.theme", "dark"));
paintAccount();
on("themeBtn", "click", () =>
  theme(document.documentElement.dataset.theme === "dark" ? "light" : "dark"),
);
async function refreshIdentity() {
  const generation = ++accountVersion;
  const [health, cfg] = await Promise.all([
    api("/health"),
    api("/api/cloud-config"),
  ]);
  if (generation !== accountVersion) return;
  $("service").textContent =
    (location.port || "80") +
    " · " +
    (health.harnesses || []).filter((h) => h.online).length +
    " 端在线";
  let id = null;
  if (cfg.configured) {
    id = (health.cloud_sse?.url === cfg.url && health.cloud_sse?.account_id) ||
      (await api("/api/cloud-account")).account_id;
  }
  if (generation !== accountVersion) return;
  identityReady = true;
  updateAccount({ ...cfg, account_id: id });
  await Promise.all([loadChannels(),loadGuests()]);
}
function accountForm() {
  return field(
      "accountName",
      "当前账号",
      '<input id="accountName" readonly value="' +
        esc(account.account_id || "未登录") +
        '">',
    ) +
      field(
        "hubUrl",
        "云端地址",
        '<input id="hubUrl" type="url" placeholder="https://your-hub.example.com" value="' +
          esc(account.url || "") +
          '">',
      ) +
      field(
        "cloudToken",
        "账号 Token",
        '<input type="password" id="cloudToken" autocomplete="off" placeholder="粘贴账号 Token">',
      ) +
      '<div class="actions">' +
      (account.configured ? button("logout", "退出登录") : "") +
      button("switchAccount", account.configured ? "保存并切换" : "连接 Hub", true) +
      "</div>";
}
function bindAccountForm() {
  const changed = async (data) => {
    accountVersion++;
    identityReady = true;
    updateAccount(data);
    closeDialog();
    await Promise.all([loadChannels(),loadGuests()]);
  };
  on("switchAccount", "click", async () =>
    changed(
      await api("/api/cloud-account", "POST", {
        url: $("hubUrl").value,
        token: $("cloudToken").value,
      }),
    ),
  );
  if ($("logout")) on("logout", "click", async () =>
    changed(await api("/api/cloud-config", "DELETE")),
  );
}
on("accountBtn", "click", () => showSettings(true));
async function directory(harness, recent = false, host = "", query = "") {
  // Router prioritizes related sessions. Sort the complete local directory to get the true recent 50.
  const params = new URLSearchParams({ channel: "self", directory: "dashboard" });
  const session = host && access.signal;
  if (host) {
    params.delete("channel");
    params.set("limit","100");
    if (query) params.set("query",query);
  }
  if (harness && harness !== "all") params.set("harness", harness);
  const result = [];
  let offset = 0;
  do {
    params.set("offset", String(offset));
    const data = host ? await access.rpc(host,"/threads?" + params,"GET",undefined,session) : await api("/api/threads?" + params);
    for (const row of data.threads || []) result.push(host ? {...row, remote:true, host} : row);
    if (data.next_offset == null || Number(data.next_offset) <= offset) break;
    offset = Number(data.next_offset);
  } while (true);
  result.sort((a, b) =>
    String(b.updated_at || "").localeCompare(String(a.updated_at || "")),
  );
  return recent ? result.slice(0, 50) : result;
}
async function loadThreads() {
  const version = ++externalRequest;
  const requestedFilter = filter;
  try {
    const host = access.host;
    const query = host ? (tab === "external" ? $("search").value : sidebarQueries.external).trim() : "";
    const rows = await directory(requestedFilter, requestedFilter === "all", host, query);
    if (version === externalRequest) {
      threads = rows;
      if (!host) sidebarCache.saveThreads(requestedFilter, rows);
      paintLists();
    }
  } catch (e) {
    if (version === externalRequest && (threads === null || access.host)) {
      threads = null;
      threadError = e.message;
      paintLists();
    }
  }
}
async function loadChannels(background = false) {
  if (!identityReady || !account.configured || !sidebarChannelsKey(account)) return;
  const version = accountVersion;
  const request = ++channelsRequest;
  const data = await api("/api/channels?include_expired=1");
  if (version === accountVersion && request === channelsRequest &&
      sidebarChannelsKey(stored(accountKey, account)) === sidebarChannelsKey(account)) {
    const latest = (data.channels || []).map(c => ({...c, peer_account_id:c.peer_account_id?.trim() || null}));
    void directDrafts.sync(latest);
    const archived = new Set(archivedRows().map(c => c.channel_id));
    connectionSidebar.syncTabs(latest.filter(c => !archived.has(c.channel_id)));
    const selectedChannel = connectionSidebar.channel;
    if (selectedChannel) {
      const updated = latest.find(c => c.channel_id === selectedChannel.channel_id);
      if (updated) connectionSidebar.update(updated);
      else connectionSidebar.close({restoreFocus:false});
    }
    if (tab === "messages") {
      const rank = c => (channelState(c) === "active" ? 0 : channelState(c) === "pending" ? 1 : 2) * 2 +
        (c.channel_kind === "direct" ? 0 : 1);
      const visible = latest.filter(c => !archived.has(c.channel_id) &&
        (c.peer_account_id || ["pending","active"].includes(channelState(c))))
        .sort((a,b) => rank(a) - rank(b));
      activity.schedule("channels", visible);
    }
    if (background && JSON.stringify(latest) === JSON.stringify(channels)) {
      // A same-count rebind changes the grants without changing the channel directory.
      const current = view;
      if (current?.kind === "direct") {
        const person=allContacts().find(p=>p.id === current.id);
        if (person && directHistoryId(person,account.account_id,instantDirect()) !== current.activeId)
          return selectView("direct",person);
        renderChannelHeader(current);
      }
      if (selectedChannel && ["active","pending"].includes(channelState(selectedChannel))) {
        const id = selectedChannel.channel_id;
        const detail=await api("/api/channels/"+encode(id)+"/threads");
        if (connectionSidebar.channel?.channel_id===id && version===accountVersion && request===channelsRequest) {
          bindingDetails.set(id,{detail});refreshNetworkDetail();
        }
      }
      return;
    }
    bindingDetails.clear();
    channels = latest;
    sidebarCache.saveChannels(account, channels);
    if (view?.kind === "direct") {
      const person = allContacts().find(p => p.id === view.id);
      if (!person) showEmpty();
      else if (directHistoryId(person,account.account_id,instantDirect()) !== view.activeId)
        return selectView("direct",person);
      else {view.data=person; renderChannelHeader(view);}
    }
    paintLists();
  }
}
async function loadRooms() {
  const request = ++roomsRequest;
  const data = await api("/api/groups");
  if (request !== roomsRequest) return;
  if(data.cloud_error) {
    rooms=[...data.rooms,...rooms.filter(r=>r.scope==="cloud")];
  } else rooms = data.rooms;
  sidebarCache.saveRooms(rooms.filter(r=>r.scope!=="cloud"));
  if (tab === "messages") activity.schedule("groups", rooms);
  if(!data.cloud_error && view?.kind==="group" && view.data.scope==="cloud" && !rooms.some(r=>r.room_id===view.id)) showEmpty();
  paintLists();
}
function rowList(id, rows, type, describe, missing) {
  const dest = $(id);
  const query = $("search").value.trim().toLowerCase();
  const items = rows
    .map((data) => ({ data, ...describe(data) }))
    .filter((x) => ([x.title, x.status?.label, x.sub].filter(Boolean).join(" ")).toLowerCase().includes(query));
  if (alphabetical) items.sort((a,b) => a.title.localeCompare(b.title));
  const html =
    items
      .map(
        (x, i) =>
          '<button class="row-item' +
          (view?.kind === type && view.id === x.id ? ' selected" aria-current="true"' : '"') +
          (type === "thread" && !x.data.remote ? ' draggable="true"' : "") +
          ' data-index="' +
          i +
          '"><span class="avatar-circle">' +
          x.image +
          '</span><span class="row-main"><span class="row-title" title="' + esc(x.title) + '">' +
          esc(x.title) +
          '</span><span class="row-sub">' +
          (x.status ? statusHtml(x.status) + " · " : "") + esc(x.sub) +
          "</span></span></button>",
      )
      .join("") || empty(missing);
  if (dest.innerHTML !== html) dest.innerHTML = html;
  const itemAt = e => items[e.target.closest("[data-index]")?.dataset.index]?.data;
  if (type === "thread") {
    dest.ondragstart = e => {
      const session = itemAt(e);
      if (!session || session.remote || !e.dataTransfer) return;
      const {harness, thread_id, title} = session;
      e.dataTransfer.setData(sessionMime, JSON.stringify({harness, thread_id, title: title || ""}));
      e.dataTransfer.effectAllowed = "copy";
    };
  }
  dest.onclick = e => {
    const item = itemAt(e);
    if (!item) return;
    if (type === "thread" && view?.bindSession && !item.remote) {
      view.bindSession(item);
      document.querySelector(".app").classList.add("detail");
    } else {
      selectView(type, item).catch(err => notify(err.message));
    }
  };
}
const modeNames = {
  chat: "问答",
  cowork: "协作",
  task: "任务",
  handoff: "交接",
};
const statusHtml = status => '<span class="channel-status '+esc(status.tone)+'">'+esc(status.label)+'</span>';
const modeName = (c) => modeNames[c.channel_mode || "chat"] || "协作";
const peerKey = (c) => c.peer_account_id || c.channel_id;
const connectionDate = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});
const bindingDetails = new Map();
const inviting = new Set();
let featureScope, featureGeneration = 0, cloudAccountGeneration = 0;
let capabilitiesReady = false, accountCapabilities = {};
const access = createAccess({api, changed:paintAccess, switched:switchDirectory, notify:accessFeedback});
const superAgent = createSuperAgentView({workspace:$("workspace"), api, getAccess:() => access.state,
  onBack:() => document.querySelector(".app").classList.remove("detail"),
  onConfigChange:refreshContactControls});
const friends = createFriends({api, scope:() => identityReady ? sidebarChannelsKey(account) : null,
  changed:refreshContactControls});
function cloudAgentConfig() {
  const config = superAgent.getConfig();
  return {...config, capabilities:capabilitiesReady ? accountCapabilities : {}};
}
function instantDirect() {
  return cloudAgentConfig().capabilities?.instant_direct === true;
}
function permanentPeers() {
  return friends.permanent(friends.state.supported === false ? readPermanentPeers(localStorage,account) : new Set());
}
function refreshContactControls() {
  if (view?.kind === "direct") {
    const person = allContacts().find(p => p.id === view.id);
    if (person && (view.instant !== instantDirect() || directHistoryId(person,account.account_id,instantDirect()) !== view.activeId)) {
      void selectView("direct",person).catch(error => notify(error.message));
      return;
    }
    if (person && $("chatRoute")) {
      view.data = person;
      renderChannelHeader(view);
      renderMessages(view);
    }
  }
  paintLists();
}
function loadAccountFeatures(retry = false) {
  const scope = identityReady ? sidebarChannelsKey(account) : null;
  if (scope === featureScope && !retry) return;
  featureScope = scope;
  capabilitiesReady = false;
  accountCapabilities = {};
  const generation = ++featureGeneration;
  if (!scope) return;
  void friends.refresh().catch(error => { if (scope === featureScope) notify(error.message); });
  void superAgent.refresh().then(config => {
    if (generation !== featureGeneration) return;
    accountCapabilities = config.capabilities || {};
    void access.configure(config);
    capabilitiesReady = true;
    refreshContactControls();
  }).catch(error => {
    if (generation !== featureGeneration) return;
    capabilitiesReady = error.status === 404;
    featureScope = undefined;
    refreshContactControls();
    if (!retry && error.status !== 404) notify(error.message);
  });
}
const connectionSidebar = mountConnectionSidebar({
  root:$("connectionSidebar"), backdrop:$("connectionBackdrop"), api, getAccount:() => account,
  pairFor, modeName, renderLog, onAction:connectionAction, onPeerAction:contactPanelAction,
  getPerson:peer => allContacts().find(p => p.id === peer),
  onPresentation:presentConnection,
  isPermanent:peer => permanentPeers().has(peer), getFriends:() => friends.state, getSuperConfig:cloudAgentConfig, getAccess:() => access.state,
});
const archivedRows = () => readArchive(localStorage, account);
function allContacts() {
  return friends.people(contactDirectory(channels, archivedRows()));
}
function networkHome() {
  subtab = "messages";
  save(subtabKey, subtab);
  showEmpty();
  paintNetwork();
  $("search").focus({preventScroll:true});
  return tab === "messages" ? undefined : setTab("messages");
}

function presentConnection(action, channel) {
  if (action === "network") return networkHome();
  const peer = channel?.peer_account_id;
  if (action === "peer") {
    connectionSidebar.close({restoreFocus:false});
    if (peer && (view?.kind !== "direct" || view.id !== peer)) return openPeer(peer);
    $("toggleAux")?.focus({preventScroll:true});
    return;
  }
  if (action !== "full" && action !== "split") return;
  const primary = peer && (view?.kind !== "direct" || view.id !== peer) ? openPeer(peer) : null;
  document.querySelector(".app").classList.add("detail");
  connectionSidebar.setPresentation(action);
  return primary;
}

async function contactPanelAction(action, peerId) {
  if (action.startsWith("friend-")) {
    const op = action.slice(7);
    if (op === "remove" && !confirm("解除与 " + peerId + " 的好友关系？")) return;
    const scope = sidebarChannelsKey(account);
    await friends.act(op, peerId);
    if (scope === sidebarChannelsKey(account)) await Promise.all([loadChannels(),access.refresh()]);
    return;
  }
  if (action === "toggle-auto") {
    const scope = sidebarChannelsKey(account);
    await superAgent.patchConfig(config => {
      if (!scope || scope !== sidebarChannelsKey(account)) throw Error("云端账号已切换");
      const current = autoConnectAllowed(config, friends.state, peerId);
      return {autoAcceptPeers:{...config.autoAcceptPeers,[peerId]:!current}};
    });
    return;
  }
  if (action === "back") {
    const person = allContacts().find(p => p.id === peerId);
    return person ? connectionSidebar.openDetails(person) : connectionSidebar.close();
  }
  if (action === "new") return showChannelEditor(peerId);
  if (action === "permanent") {
    if (friends.state.supported !== false) return;
    const permanent = readPermanentPeers(localStorage, account).has(peerId);
    setPeerPermanent(localStorage, account, peerId, !permanent);
    paintLists();
    if (view?.kind === "direct" && view.id === peerId) renderChannelHeader(view);
    return;
  }
  if (action === "chat") {
    connectionSidebar.close({restoreFocus:false});
    if (view?.kind !== "direct" || view.id !== peerId) return openPeer(peerId);
    $("message")?.focus({preventScroll:true});
  }
}
function dateLabel(c) {
  const date = new Date(c.updated_at || c.created_at);
  return Number.isFinite(+date) ? connectionDate.format(date) : "";
}
function bindingEntry(c) {
  const id = c.channel_id;
  const version = accountVersion;
  const cached = bindingDetails.get(id);
  if (cached) return cached;
  const entry = {};
  bindingDetails.set(id, entry);
  if (c.my_threads_count === 0 && c.peer_threads_count === 0) {
    entry.detail = {my_threads: [], threads: []};
    return entry;
  }
  entry.ready = api("/api/channels/" + encode(id) + "/threads")
    .then(detail => { entry.detail = detail; })
    .catch(err => { entry.detail = {error: err.message}; })
    .finally(() => {
      if (version === accountVersion && bindingDetails.get(id) === entry) refreshNetworkDetail();
    });
  return entry;
}

function pairFor(channel) {
  return bindingPair(channel,bindingEntry(channel).detail);
}
function updateMarkup(root, html) {
  if (!root || root._markup === html) return;
  const expanded = root.querySelector("details[open]");
  const focused = root.contains(document.activeElement) ? document.activeElement : null;
  const channel = focused?.closest("[data-channel]")?.dataset.channel, action = focused?.dataset.action;
  root.innerHTML = html;
  root._markup = html;
  const details = root.querySelector("details");
  if (expanded && details) details.open = true;
  if (focused?.tagName === "SUMMARY") root.querySelector("summary")?.focus({preventScroll:true});
  else if (action) Array.from(root.querySelectorAll("[data-action]")).find(el=>el.dataset.action===action && el.closest("[data-channel]")?.dataset.channel===channel)?.focus({preventScroll:true});
}

function refreshNetworkDetail() {
  if (connectionSidebar.channel) connectionSidebar.update(connectionSidebar.channel);
  if (connectionSidebar.mode === "details") {
    const person = allContacts().find(p => p.id === connectionSidebar.peerId);
    if (person) connectionSidebar.updateDetails(person);
    else connectionSidebar.close({restoreFocus:false});
  }
  if (view?.kind === "invitations") {
    updateMarkup($("networkInvitations"),pendingListHtml(pendingInvitations(channels,rooms,account.account_id,friends.state)));
  } else if (view?.kind === "direct" && $("sessionFloat")) {
    updateMarkup($("directGrantStatus"),directAccessMarkup(view.id,access.state));
    const html = floatingSessions(view.data,account.account_id,pairFor);
    updateMarkup($("sessionFloat"),html);
    $("sessionFloat").hidden = !html;
  }
}

async function archiveConnection(channel) {
  const version = accountVersion;
  const entry = bindingEntry(channel);
  await entry.ready;
  if (version !== accountVersion || !channels.some(c => c.channel_id === channel.channel_id && isHistorical(c))) return;
  archiveChannel(localStorage, account, {channel_id:channel.channel_id,peer:channel.peer_account_id,
    ...bindingPair(channel,entry.detail),mode:modeName(channel),date:dateLabel(channel)});
  connectionSidebar.dropChannel(channel.channel_id);
  if (view?.kind === "direct" && view.id === channel.peer_account_id) {
    view.data = allContacts().find(p=>p.id === view.id) || view.data;
  }
  paintLists();
  refreshNetworkDetail();
  notify("连接已归档");
}
async function connectionAction(action, channel) {
  if (action === "view" || action === "open") return openConnection(channel);
  if (action === "bind") return showChannelEditor(channel.peer_account_id,channel);
  if (action === "reactivate") return reactivateConnection(channel);
  if (action === "archive") return archiveConnection(channel);
  if (action === "end" && !confirm("结束与 "+(channel.peer_account_id || "对方")+" 的这条连接？")) return;
  if (["accept", "revoke", "end"].includes(action)) {
    const version = accountVersion;
    await api("/api/channels/"+encode(channel.channel_id)+"/"+(action === "end" ? "revoke" : action),"POST",{});
    if (version === accountVersion) await loadChannels();
  }
}
function wireConnectionActions(container) {
  const busy = new Set();
  container.onclick = async e => {
    const control = e.target.closest("[data-action]"), row = control?.closest("[data-channel]");
    if (!row || busy.has(row.dataset.channel)) return;
    const channel = channels.find(c=>c.channel_id===row.dataset.channel);
    if (!channel) return;
    const action = control.dataset.action;
    busy.add(channel.channel_id);
    control.disabled = true;
    try {
      const disclosure = control.closest(".net-float-disclosure");
      if (disclosure && (action === "view" || action === "open")) {
        disclosure.open = false;
        disclosure.querySelector("summary")?.focus({preventScroll:true});
      }
      await connectionAction(action, channel);
    } catch (err) {notify(err.message);}
    finally {busy.delete(channel.channel_id); control.disabled = false;}
  };
}

function showContactDetails(peerId, toggle = false) {
  const person = allContacts().find(p => p.id === peerId);
  if (!person) return showEmpty();
  if (!person.peerId) return openPeer(person.id);
  if (toggle && connectionSidebar.mode === "details" && connectionSidebar.peerId === person.peerId) {
    return connectionSidebar.close();
  }
  const primary = view?.kind !== "direct" || view.id !== person.id ? selectView("direct", person) : null;
  document.querySelector(".app").classList.add("detail");
  connectionSidebar.openDetails(person);
  return primary;
}

function showInvitations() {
  const page = openSetupPage("invitations","待处理邀请",'<div id="networkInvitations"></div>');
  const busy = new Set();
  on("networkInvitations","click",async e=>{
    const control=e.target.closest("[data-action]"), row=control?.closest("[data-invite-id]");
    if (!row || busy.has(row.dataset.inviteId)) return;
    const {inviteId:id,inviteType:type}=row.dataset, action=control.dataset.action;
    if (type === "friend") {
      busy.add(id); control.disabled = true;
      try { await contactPanelAction(action === "accept" ? "friend-accept" : "friend-reject", id); }
      finally { busy.delete(id); control.disabled = false; }
      return;
    }
    const item=type==="group" ? rooms.find(r=>r.room_id===id) : channels.find(c=>c.channel_id===id);
    if (!item) return;
    if (action==="view") return type==="group" ? showGroup(item) : openConnection(item);
    busy.add(id); control.disabled=true;
    try {
      if (type==="group") {
        await api("/api/groups/"+encode(id)+"/"+(action==="accept" ? "accept" : "decline"),"POST",{});
        await loadRooms();
      } else {
        await api("/api/channels/"+encode(id)+"/"+action,"POST",{});
        await loadChannels();
      }
      if (view===page) refreshNetworkDetail();
    } finally {busy.delete(id);control.disabled=false;}
  });
  refreshNetworkDetail();
}

async function reactivateConnection(channel) {
  if (inviting.has(channel.channel_id)) return;
  const version = accountVersion;
  inviting.add(channel.channel_id);
  refreshNetworkDetail();
  try {
    const updated = await requestReactivation(channel, api);
    if (version !== accountVersion) return;
    ++channelsRequest;
    const fresh = {...channel, ...updated};
    channels = channels.map(c => c.channel_id === channel.channel_id ? fresh : c);
    bindingDetails.delete(channel.channel_id);
    if (connectionSidebar.channel?.channel_id === channel.channel_id) connectionSidebar.update(fresh);
    await loadChannels();
  } finally {
    inviting.delete(channel.channel_id);
    refreshNetworkDetail();
  }
}
function showSettings(cloudOpen = false) {
  const rows = account.configured ? archivedRows() : [];
  const restoreAll = rows.length > 1 ? '<button class="btn" data-restore-all>全部恢复</button>' : "";
  const archive = '<div class="archive-heading"><h3>已归档连接</h3>' + restoreAll + '</div>' +
    (rows.length ? rows.map(row => '<div class="archive-item"><div><strong>' + esc(row.peer || "联系人") +
      '</strong><span>' + esc(row.mine + " ⇄ " + row.theirs) + '</span><small>' + esc([row.mode, row.date].filter(Boolean).join(" · ")) +
      '</small></div><button class="btn" data-restore="' + esc(row.channel_id) + '">恢复</button></div>').join("") : empty("暂无已归档连接"));
  openDialog("设置", '<div class="settings-row"><span>外观</span>' + button("settingsTheme", "") + '</div>' +
    '<details class="cloud-settings"' + (cloudOpen === true ? " open" : "") + '><summary>自托管云端协作（可选）</summary>' +
    button("settingsJoin","输入口令加入") + accountForm() + '</details>' + (archiveKey(account) ? archive : ""));
  const themeLabel = () => { $("settingsTheme").textContent = document.documentElement.dataset.theme === "dark" ? "切换到浅色" : "切换到深色"; };
  themeLabel();
  on("settingsTheme","click", () => { $("themeBtn").click(); themeLabel(); });
  bindAccountForm();
  on("settingsJoin","click",()=>{closeDialog();return showJoin();});
  const scope = archiveKey(account);
  $("dialogBody").onclick = async e => {
    const button = e.target.closest("[data-restore],[data-restore-all]");
    if (!button || scope !== archiveKey(account)) return;
    try {
      const ids = new Set(button.hasAttribute("data-restore-all") ? rows.map(row => row.channel_id) : [button.dataset.restore]);
      restoreChannels(localStorage, account, ids);
      closeDialog();
      const restored = channels.find(row => ids.has(row.channel_id));
      if (restored) {
        if (tab !== "messages") await setTab("messages");
        if (scope !== archiveKey(account)) return;
        await openConnection(restored);
      }
      paintLists();
    } catch (err) { notify(err.message); }
  };
}
on("settingsBtn", "click", () => showSettings());

async function loadGuests() {
  if (!identityReady || !account.configured || !account.account_id || tab !== "messages") return;
  const request = ++guestRequest;
  const data = await api("/api/pair/guests");
  if (request !== guestRequest) return;
  guestPairs = (data.pairs || []).filter(row => row.status === "active");
  activity.schedule("pair", guestPairs);
  paintNetwork();
}

function paintNetwork() {
  network.render({tab,subtab,account:identityReady ? account : {},people:allContacts(),rooms,pairs:guestPairs,
    friends:friends.state, permanent:permanentPeers(), previews:activity.previews,
    query:$("search").value,groupsCollapsed,unread:readState.unread,
    selected:view && {kind:view.kind, id:view.id,peerId:view.kind === "contact" ? peerKey(view.data) : view.id}});
}

async function networkAction(action,id) {
  if (action === "subtab") {
    subtab = id === "contacts" ? "contacts" : "messages";
    save(subtabKey,subtab);
    $("search").value = "";
    paintNetwork();
    return;
  }
  if (action === "toggle-groups") {
    groupsCollapsed = !groupsCollapsed;
    save(roomIndexKey,groupsCollapsed);
    return paintNetwork();
  }
  if (action === "group") {
    const room = rooms.find(row => row.room_id === id);
    if (room) return selectView("group",room);
  }
  if (action === "super-agent") return selectView("super-agent", {});
  if (action === "new-group") return showGroup();
  if (!identityReady || !account.configured) return;
  if (action === "invite") {
    const accountScope = sidebarChannelsKey(account);
    if (friends.state.supported == null) await friends.refresh();
    if (accountScope !== sidebarChannelsKey(account)) return;
    if (friends.state.supported !== true) return showChannelEditor();
    return showFriendRequest({openSetupPage,isCurrent:page => page === view,
      submit:(peer,note) => friends.act("request",peer,note)});
  }
  if (action === "new-session") return showChannelEditor(id || "", null, "新建 Agent 连接");
  if (action === "pair") return showPair();
  if (action === "join") return showJoin();
  if (action === "pending") return showInvitations();
  if (action === "chat") return openPeer(id);
  if (action === "person") return showContactDetails(id);
  if (action === "channel") {
    const channel = channels.find(row => row.channel_id === id);
    if (channel) return openConnection(channel);
  }
  if (action === "guest") {
    const pair = guestPairs.find(row => row.guest_id === id);
    if (pair) return selectView("guest",pair);
  }
}

function accessFeedback(text, error = false) {
  const feedback = document.querySelector("#saDialog[open] .sa-feedback");
  if (feedback) {
    feedback.classList.toggle("sa-error",error);
    feedback.textContent = text;
    return;
  }
  notify(text);
  $("toast").classList.add("access-toast");
}

function paintAccess() {
  const picker = $("hostPicker"), banner = $("remoteBanner");
  updateMarkup(picker,hostPickerMarkup(access.state.granted_by,access.host));
  picker.hidden = !access.state.granted_by.length;
  updateMarkup(banner,hostBannerMarkup(access.host,true));
  banner.hidden = !access.host;
  superAgent.refreshAccess();
  refreshNetworkDetail();
}

function switchDirectory(host) {
  clearTimeout(searchTimer);
  if ($("toast").classList.contains("access-toast")) $("toast").classList.remove("show");
  if (view?.previous?.remote) view.previous = null;
  ++externalRequest;
  for (const key of outboxes.keys()) if (key.startsWith("remote:")) outboxes.delete(key);
  document.querySelector("#remoteCreateDialog[open]")?.close();
  sidebarQueries.external = "";
  if (tab === "external") $("search").value = "";
  threads = host ? null : sidebarCache.threads(filter);
  threadError = "";
  if (host || view?.remote || !view) {
    showEmpty();
    if (host) {
      $("workspace").innerHTML = '<div class="empty-work"><img src="/icons/mesh.svg" alt=""><h2>' +
        esc(host) + ' 的主机</h2><div>选择左侧会话或新建远程会话</div></div>';
    }
  }
  paintAccess();
  paintLists();
  if (host || tab === "external") void setTab("external").catch(error => notify(error.message));
  $("hostPicker").querySelector('[aria-pressed="true"]')?.scrollIntoView({block:"nearest",inline:"nearest"});
}

function createRemoteThread() {
  const host = access.host, signal = access.signal;
  if (!host) return;
  showRemoteCreateDialog(host, async body => {
    const result = await access.rpc(host,"/threads","POST",body,signal);
    if (["failed","delivery_uncertain"].includes(result.status))
      throw Error(result.error || "未能确认远程投递，请先检查会话列表，避免重复发送");
    if (filter !== "all" && filter !== body.harness) {
      filter = "all";
      threads = null;
      sidebarCache.saveNavigation(tab,filter);
      paintNavigation();
    }
    $("search").value = "";
    void loadThreads();
    if (!result.thread_id) {
      notify("已提交创建请求，请稍后刷新远程会话列表");
      return;
    }
    void selectView("thread",{...result,host,remote:true,harness:body.harness,title:result.title || body.message.slice(0,60)})
      .catch(error => notify(error.message));
  });
}

document.addEventListener("click", async event => {
  const button = event.target.closest("button[data-access-action],button[data-host],#newRemoteThread");
  if (!button || button.disabled) return;
  const {accessAction:action, peer, host} = button.dataset;
  const generation = cloudAccountGeneration;
  try {
    if (button.id === "newRemoteThread") return createRemoteThread();
    if (host !== undefined || action === "enter") {
      const target = host ?? peer;
      if (target && access.host === target) switchDirectory(target);
      else access.choose(target);
      return;
    }
    if (action === "grant") {
      showGrantDialog(peer, async body => {
        if (generation !== cloudAccountGeneration || friends.relation(peer) !== "friend")
          throw Error("账号或好友关系已变更，请重新确认");
        await access.change(action,peer,body);
        if (generation === cloudAccountGeneration) accessFeedback("已向 " + peer + " 开放完全权限");
      });
      return;
    }
    button.disabled = true;
    await access.change(action,peer);
    if (generation === cloudAccountGeneration)
      accessFeedback(action === "revoke" ? "已撤销对 " + peer + " 的授权" : "已放弃 " + peer + " 的完全权限");
  } catch (error) {
    if (generation === cloudAccountGeneration) accessFeedback(error.message,true);
  } finally {
    button.disabled = false;
  }
});

function paintLists() {
  paintNetwork();
  refreshNetworkDetail();
  rowList(
    "externalList",
    threads ?? [],
    "thread",
    (t) => ({
      id: keyOf(t),
      title: t.title || t.thread_id,
      sub: names[t.harness] || t.harness,
      image: icon(t.harness),
    }),
    threads === null ? (threadError || "正在读取会话…") : "没有匹配的会话",
  );
}
let externalSearchOpen = false;
const sidebarQueries = { external:"", messages:"" };
function paintSearch() {
  const network = tab === "messages";
  $("searchBox").hidden = !network && !externalSearchOpen;
  $("searchBtn").hidden = network;
  $("searchBtn").setAttribute("aria-expanded", String(externalSearchOpen));
  $("search").placeholder = network ? "搜索聊天与联系人" : "搜索会话";
}
function paintNavigation() {
  paintSearch();
  $("paneMessages").hidden = tab !== "messages";
  $("paneExternal").hidden = tab !== "external";
  for (const btn of document.querySelectorAll("[data-tab]"))
    btn.classList.toggle("active", btn.dataset.tab === tab);
  for (const btn of document.querySelectorAll("[data-h]"))
    btn.classList.toggle("active", btn.dataset.h === filter);
}
async function setTab(next) {
  if (next !== tab) {
    sidebarQueries[tab] = $("search").value;
    $("search").value = sidebarQueries[next] || "";
  }
  tab = next;
  sidebarCache.saveNavigation(tab, filter);
  paintNavigation();
  paintNetwork();
  if (next === "external") await loadThreads();
  else await Promise.all([loadRooms(), loadChannels(), loadGuests()]);
}
for (const btn of document.querySelectorAll("[data-tab]"))
  btn.onclick = () => setTab(btn.dataset.tab).catch((e) => notify(e.message));
for (const btn of document.querySelectorAll("[data-h]"))
  btn.onclick = () => {
    if (filter !== btn.dataset.h) {
      filter = btn.dataset.h;
      threads = access.host ? null : sidebarCache.threads(filter);
    }
    threadError = "";
    sidebarCache.saveNavigation(tab, filter);
    paintNavigation();
    paintLists();
    loadThreads();
  };
on("searchBtn", "click", () => {
  externalSearchOpen = !externalSearchOpen;
  paintSearch();
  if (externalSearchOpen) $("search").focus();
  else {
    $("search").value = "";
    searchThreads();
  }
});
let searchTimer;
function searchThreads() {
  paintLists();
  if (tab === "external" && access.host) {
    externalRequest++;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(loadThreads, 220);
  }
}
on("search", "input", searchThreads);
$("externalSort")?.addEventListener("click", e => {
  alphabetical = !alphabetical;
  e.currentTarget.setAttribute("aria-pressed",String(alphabetical));
  paintLists();
});
$("search").addEventListener("keydown", e => {
  if (e.key !== "Escape" || e.isComposing) return;
  e.preventDefault();
  if (tab === "external") {
    $("searchBtn").click();
    $("searchBtn").focus();
  } else {
    $("search").value = "";
    paintLists();
  }
});
function activateView(next) {
  if (view?.kind === "super-agent") superAgent.leave();
  view?.rememberComposer?.();
  view?.controller?.abort();
  view = next;
  const opened = next?.activeId || next?.id;
  const preview = activity.previews.get(opened);
  if (preview && ["direct","contact","group","guest"].includes(next.kind))
    readState.acknowledge(opened, Date.parse(preview.at));
}
function showEmpty() {
  connectionSidebar.close({restoreFocus:false});
  activateView(null);
  document.querySelector(".app").classList.remove("detail");
  $("workspace").innerHTML =
    '<div class="empty-work"><img src="/icons/mesh.svg" alt=""><h2>Mesh Harness</h2><div id="emptyHint">' + (identityReady && account.configured ? "选择联系人、群组或外部会话" : "选择群组或本机会话") + '</div>' +
    button("emptyGroup", "新建协作群") +
    "</div>";
  on("emptyGroup", "click", () => showGroup());
}

const sessionMime = "application/x-mesh-harness-session";

function matchesSession(t, query) {
  const text = [t.title || t.thread_id, t.harness, names[t.harness]].join(" ").toLowerCase();
  return query.trim().toLowerCase().split(/\s+/).every(word => text.includes(word));
}

function resolveDrop(transfer, candidates) {
  if (!transfer || !Array.from(transfer.types).includes(sessionMime)) return null;
  try {
    const data = JSON.parse(transfer.getData(sessionMime));
    return candidates.find(t => t.harness === data?.harness && t.thread_id === data.thread_id) || null;
  } catch { return null; }
}

const narrowSidebar = matchMedia("(width < 1080px)");
function suspendNarrowSidebar(page) {
  if (!connectionSidebar.mode || (!narrowSidebar.matches && connectionSidebar.presentation !== "full")) return;
  page.drawer = {peerId:connectionSidebar.peerId, channelId:connectionSidebar.channel?.channel_id,
    presentation:connectionSidebar.presentation};
  connectionSidebar.close({restoreFocus:false});
}
narrowSidebar.addEventListener("change", () => {
  if (view?.setup) suspendNarrowSidebar(view);
});

function leaveSetup(page) {
  if (view !== page) return;
  const previous = page.previous;
  const people = allContacts();
  const data = previous?.kind === "direct" ? people.find(p => p.id === previous.id) : previous?.data;
  let primary;
  if (previous && data) primary = selectView(previous.kind, data);
  else {
    showEmpty();
    paintLists();
  }
  if (page.drawer && !connectionSidebar.mode) {
    const channel = channels.find(c => c.channel_id === page.drawer.channelId);
    const person = people.find(p => p.id === page.drawer.peerId);
    if (channel) {
      connectionSidebar.open(channel);
      if (page.drawer.presentation === "full") connectionSidebar.setPresentation("full");
    } else if (person) connectionSidebar.openDetails(person);
  }
  return primary;
}

function openSetupPage(kind, title, body, context = {}) {
  const page = {kind, setup:true, previous:view?.setup ? view.previous : view,
    drawer:view?.setup ? view.drawer : null, options:[]};
  suspendNarrowSidebar(page);
  activateView(page);
  document.querySelector(".app").classList.add("detail");
  const parentChannel = context.channel;
  const parentGroup = context.group;
  const peer = context.peer || parentChannel?.peer_account_id;
  const route = routeHeader({kind:"setup", title, peer, group:parentGroup, channel:parentChannel && channelCrumb(parentChannel)});
  $("workspace").innerHTML = '<section class="setup-page" aria-labelledby="setupTitle"><header class="setup-nav mesh-route-head">' +
    '<button class="btn mobile-back" id="setupSidebar" aria-label="返回侧栏">‹</button><div id="setupRoute">' + route + '</div>' +
    '<button type="button" class="icon-btn" id="exitSetup" aria-label="关闭页面" title="关闭页面">×</button></header>' +
    '<div class="setup-body"><h1 tabindex="-1" id="setupTitle">' + esc(title) + '</h1>' + body +
    '<div id="setupError" class="modal-error" role="alert"></div></div></section>';
  bindRouteNavigation($("setupRoute"), target => {
    if (target === "network") return networkHome();
    if (target === "peer" && peer) return presentConnection("peer",{peer_account_id:peer});
    if (target === "group" && parentGroup) return selectView("group", parentGroup);
    if (target === "channel" && parentChannel) {
      const channel = channels.find(c => c.channel_id === parentChannel.channel_id);
      if (!channel) return leaveSetup(page);
      const primary = openConnection(channel);
      if (page.drawer?.presentation === "full") connectionSidebar.setPresentation("full");
      return primary;
    }
  });
  $("setupTitle").focus({preventScroll:true});
  $("setupSidebar").onclick = () => document.querySelector(".app").classList.remove("detail");
  on("exitSetup","click", () => leaveSetup(page));
  paintLists();
  return page;
}

function connectDrop(page, target, bind, options = () => page.options) {
  page.bindSession = bind;
  const accepts = e => Array.from(e.dataTransfer?.types || []).includes(sessionMime);
  target.ondragover = e => {
    if (!accepts(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
    target.classList.add("over");
  };
  target.ondragleave = e => {
    if (!target.contains(e.relatedTarget)) target.classList.remove("over");
  };
  target.ondrop = e => {
    target.classList.remove("over");
    if (!accepts(e)) return;
    e.preventDefault();
    const row = resolveDrop(e.dataTransfer, [...(threads ?? []).filter(t => !t.remote), ...options()]);
    if (row) bind(row);
    else notify("请从本机的外部会话列表选择会话");
  };
}

function sessionName(t) {
  return esc(t.title || t.thread_id);
}
function setupRadios(name, label, values, defaultValue) {
  return '<fieldset class="setup-choice"><legend>' + label + '</legend><div>' +
    values.map(([value, text]) => '<label><input type="radio" name="' + name + '" value="' + value + '"' +
      (value === defaultValue ? ' checked' : '') + '><span>' + text + '</span></label>').join("") + '</div></fieldset>';
}

function pairCreateError(error) {
  const reason = String(error?.message || "").trim();
  const status = Number(reason.match(/\bHTTP\s+(\d{3})\b/i)?.[1] || error?.status || 0);
  if (status === 404 || status === 405)
    return "生成口令失败：未找到配对接口（HTTP " + status + "）。请检查云端 Hub 地址，以及是否已升级到支持配对的版本。";
  if (status === 401 || status === 403)
    return "生成口令失败：当前请求未获授权（HTTP " + status + "）。请检查登录状态和访问权限。";
  if ([408, 504].includes(status) || /timeout|timed out|超时/i.test(reason))
    return "生成口令超时，请检查本机服务与云端 Hub 的连接，然后重试。";
  if (/failed to fetch|fetch failed|network|econn|enotfound|socket|load failed/i.test(reason))
    return "生成口令失败：网络连接失败。请确认本机 Mesh Harness 和云端 Hub 可访问后重试。";
  return "生成口令失败：" + (reason || "服务未返回错误原因，请稍后重试。");
}

async function openChannelResult(result, page) {
  if (view !== page) return;
  const id = result.channel_id;
  const previous = channels.find(c => c.channel_id === id);
  // A directory refresh triggered by our own SSE event may still be in flight.
  // Use the committed response to open the channel without depending on that refresh.
  ++channelsRequest;
  const row = result.status ? {
    ...previous, ...result,
    peer_account_id:result.initiator_id === account.account_id ? result.peer_id : result.initiator_id,
  } : previous && {...previous, my_threads_count:result.threads?.length ?? previous.my_threads_count};
  if (row) {
    channels = previous ? channels.map(c => c.channel_id === id ? row : c) : [row,...channels];
    bindingDetails.delete(id);
    if (page.kind === "direct") {
      const person=allContacts().find(p=>p.id === page.id);
      if (person && directRoutes(person,account.account_id).active?.channel_id !== page.activeId)
        await selectView("direct",person);
      else if (person) {page.data=person; renderChannelHeader(page); paintLists();}
      void directDrafts.sync(channels);
    } else if (page.kind === "channelSetup" && page.previous) {
      await leaveSetup(page);
    } else await openConnection(row);
    await loadChannels(true);
    return;
  }
  await loadChannels();
  const refreshed = channels.find(c => c.channel_id === id);
  if (view !== page || page.kind === "direct") return;
  if (page.kind === "channelSetup" && page.previous) await leaveSetup(page);
  else if (refreshed) await openConnection(refreshed);
}

function bindPicker(page, root) {
  root.innerHTML = '<label>绑定我方会话<input type="search" class="setup-search" placeholder="搜索会话，或从 Harness 拖入" autocomplete="off"></label>' +
    '<div class="binding-choice" aria-live="polite"></div><div class="session-matches" hidden></div>';
  const search = root.querySelector("input"), list = root.querySelector(".session-matches"), choice = root.querySelector(".binding-choice");
  let options = [];
  let selected = null, ready = false, loading = null;
  function matches() {
    const html = options.map((t,i)=>matchesSession(t,search.value) ?
      '<button type="button" class="session-option" data-index="'+i+'">'+icon(t.harness,"")+
      '<span>'+sessionName(t)+'</span><small>'+esc(names[t.harness] || t.harness)+'</small></button>' : "").join("");
    list.innerHTML = html || empty(ready ? "没有匹配的会话" : "正在读取会话…");
  }
  function bind(t) {
    selected = t; search.value=""; list.hidden=true;
    choice.innerHTML = t ? '<div class="bound-session">'+icon(t.harness,"")+'<span>'+sessionName(t)+
      '</span><button type="button" aria-label="清除绑定">×</button></div>' : "";
  }
  function open() {
    list.hidden=false; matches();
    if (loading || ready) return;
    loading = directory(null).then(rows => {
      if (view !== page) return;
      options=rows;ready=true;matches();
    }).catch(err=>{list.textContent=err.message;}).finally(()=>{loading=null;});
  }
  search.onfocus=open; search.oninput=open;
  root.onkeydown=e=>{
    if(e.key==="Escape"){list.hidden=true;e.stopPropagation();return;}
    if(e.target!==search || !["ArrowDown","Enter"].includes(e.key))return;
    e.preventDefault();
    const first=list.querySelector("[data-index]");
    if(!first || list.hidden){open();return;}
    if(e.key==="Enter")bind(options[Number(first.dataset.index)]);
    else first.focus();
  };
  root.onfocusout=e=>{if(!root.contains(e.relatedTarget))list.hidden=true;};
  list.onclick=e=>{const b=e.target.closest("[data-index]");if(b)bind(options[Number(b.dataset.index)]);};
  choice.onclick=()=>{bind(null);search.focus();};
  connectDrop(page,root,bind,()=>options);
  if (!page.setup) delete page.bindSession;
  return () => selected ? {harness:selected.harness,thread_id:selected.thread_id,title:selected.title || selected.thread_id} : null;
}

const noteField = '<label class="note-field" for="collaborationNote">备注（可选）</label>' +
  '<input class="setup-search" id="collaborationNote" maxlength="200" placeholder="说明本次协作目的，例如：联调登录接口">';

function showChannelEditor(peer = "", channel = null, title = "") {
  const changing = !!channel;
  const pageTitle = changing ? (channel.my_threads_count ? "更换会话" : "绑定我方会话") : title || (peer ? "新建 Agent 连接" : "邀请联系人");
  const page = openSetupPage("channelSetup", pageTitle,
    '<form id="channelForm" class="channel-form">' +
    (!changing ? '<label>对方账号<input class="setup-search" id="channelPeer" value="'+esc(peer)+'" placeholder="留空生成公开邀请码" autocomplete="off"></label>' : "") +
    '<div id="channelPicker" class="binding-picker"></div>' +
    (!changing ? '<div>' + noteField + '</div>' + setupRadios("channelMode","模式",[["chat","问答"],["task","任务"],["cowork","协作"]],"chat") +
      '<label>有效期<select class="setup-search" id="channelTtl"></select></label>' : "") +
    '<button class="btn btn-primary" id="saveChannel">'+(changing?"保存绑定":"发送邀请")+'</button></form>' +
    '<div id="channelShare" hidden><output class="token-box" id="shareCode"></output>'+button("copyCode","复制邀请码")+'</div>', {peer,channel});
  const pick = bindPicker(page,$("channelPicker")), form = $("channelForm"), submit=$("saveChannel");
  if (!changing) {
    const peerInput=$("channelPeer"), ttl=$("channelTtl");
    function setLabel(){submit.textContent=peerInput.value.trim()?"发送邀请":"生成邀请码";}
    function setTtl(){const cowork=form.elements.channelMode.value==="cowork";
      ttl.replaceChildren(...(cowork ? [["1 小时",3600],["8 小时",28800],["24 小时",86400],["手动结束",0]] :
        [["15 分钟",900],["1 小时",3600]]).map(([label,val])=>new Option(label,String(val))));
      ttl.value=cowork?"28800":"3600";
    }
    form.oninput=()=>{$("channelShare").hidden=true;};
    peerInput.oninput=setLabel; form.elements.channelMode.forEach(el=>el.onchange=setTtl);setTtl();setLabel();
    on("copyCode","click",async()=>{await navigator.clipboard.writeText($("shareCode").textContent);notify("邀请码已复制");});
  }
  form.onsubmit=async e=>{
    e.preventDefault();if(submit.disabled)return;
    const target=pick(), error=$("setupError");
    if(changing && !target){error.textContent="请选择我方会话";return;}
    submit.disabled=true;error.textContent="";
    try {
      let result;
      if(changing) {
        result=await api("/api/channels/"+encode(channel.channel_id)+"/threads","PUT",{threads:[target]});
      } else {
        const accountId=form.elements.channelPeer.value.trim(), mode=form.elements.channelMode.value;
        result=await api("/api/channels","POST",{peer_account_id:accountId || undefined,channel_mode:mode,
          allow_task:mode!=="chat",ttl_sec:Number(form.elements.channelTtl.value),note:form.elements.collaborationNote.value.trim(),threads:target?[target]:[]});
      }
      if(view!==page)return;
      if(result.invite_token) {
        $("shareCode").textContent=result.invite_token;$("channelShare").hidden=false;
        await loadChannels();
      } else await openChannelResult(result,page);
    } catch(err){if(view===page)error.textContent=err.message;}
    finally{submit.disabled=false;}
  };
}
function channelCrumb(channel) {
  return {title:channelLabel(channel, pairFor(channel)), tone:channelStatus(channel, account.account_id).tone};
}

function renderWorkspaceRoute(v) {
  const el = $("chatRoute");
  if (v !== view || !el) return;
  const person = v.data;
  const data = v.kind === "group" ? {kind:"group", group:v.data} : {
    kind:"direct", peer:person.peerId, permanent:permanentPeers().has(person.peerId), friendsSupported:friends.state.supported === true,
    activeCount:person.connections.filter(c => (c.channel_kind ?? "session") === "session" && channelState(c) === "active").length,
    note:directRoutes(person, account.account_id).primary?.note,
  };
  const html = routeHeader(data);
  if (el._markup === html) return;
  const focusedRoute = el.contains(document.activeElement) && document.activeElement.dataset.routeTo;
  el.innerHTML = html;
  el._markup = html;
  if (focusedRoute) [...el.querySelectorAll("[data-route-to]")].find(b => b.dataset.routeTo === focusedRoute)?.focus({preventScroll:true});
}

function renderChannelHeader(v) {
  const bar = $("invitationBar");
  const routes = directRoutes(v.data,account.account_id);
  renderWorkspaceRoute(v);
  refreshNetworkDetail();
  paintDirectDraft(v);
  renderMentionChips(v,directAgentMembers(account.account_id,v.id,cloudAgentConfig()).map(member => member.handle));
  const ids = new Set();
  for (const channel of instantDirect() ? [] : routes.pending) {
    const actions = invitationActions(channel,account.account_id,v.kind);
    if (!actions.length) continue;
    ids.add(channel.channel_id);
    const card = Array.from(bar.children).find(el=>el.dataset.invite === channel.channel_id);
    const signature = JSON.stringify([channel.initiator_id,channel.note,channel.channel_mode,channel.my_threads_count]);
    if (card?.dataset.signature === signature) continue;
    const next = document.createElement("section");
    next.className = "invite-card";
    next.dataset.invite = channel.channel_id;
    next.dataset.signature = signature;
    if (card) card.replaceWith(next); else bar.append(next);
    mountInvitationCard(v,channel,actions,next);
  }
  for (const card of Array.from(bar.children)) if (!ids.has(card.dataset.invite)) card.remove();
  bar.hidden = !bar.childElementCount;
}

function mountInvitationCard(v,channel,actions,card) {
  const incoming = actions.includes("accept");
  function action(name,label,primary=false) {
    return '<button type="button" class="btn'+(primary?' btn-primary':'')+'" data-action="'+name+'">'+label+'</button>';
  }
  card.innerHTML = '<div class="invite-copy"><strong>' + (incoming ? "收到连接邀请" : "等待对方接受") +
    '</strong><span>' + esc(channel.peer_account_id || "公开邀请") + ' · ' + esc(modeName(channel)) + '</span></div>' +
    '<div class="invite-actions">'+(incoming ? action("accept","接受邀请",true)+action("revoke","拒绝") :
      action("revoke","撤销邀请"))+'</div>'+
    noteHtml(channel.note) +
    '<div class="invite-error" role="alert"></div>';
  let busy=false;
  card.onclick = async e => {
    const button=e.target.closest("[data-action]");
    if (!button || busy || view!==v) return;
    const action=button.dataset.action;
    busy=true;
    const buttons=Array.from(card.querySelectorAll("[data-action]"));
    buttons.forEach(b=>b.disabled=true);
    const error=card.querySelector("[role=alert]");
    error.textContent="";
    try {
      const result=await api("/api/channels/"+encode(channel.channel_id)+"/"+action,"POST",{});
      if (view !== v) return;
      await openChannelResult(result,v);
    } catch(err) {error.textContent=err.message;}
    finally {busy=false;buttons.forEach(b=>b.disabled=false);}
  };
}

async function showJoin() {
  const page = openSetupPage("joinSetup","加入连接",
    '<form id="joinForm" aria-labelledby="setupTitle"><label class="setup-label" for="joinText">一次性口令或邀请码</label>' +
    '<textarea class="setup-search join-text" id="joinText" rows="3" required maxlength="4096" autocomplete="off" spellcheck="false" placeholder="粘贴对方的完整分享语，或直接输入口令"></textarea>' +
    '<label class="setup-label" for="joinHub">Hub 地址</label><input id="joinHub" class="setup-search" type="url" placeholder="https://your-hub.example.com" autocomplete="off">' +
    '<div id="joinPicker" class="binding-picker"></div><div class="setup-submit"><button type="submit" class="btn btn-primary">加入连接</button></div></form>' +
    '<section class="pair-management"><h2>已加入的配对</h2><div id="joinedPairs"></div></section>');
  const input = $("joinText"), hub = $("joinHub"), form = $("joinForm");
  const pick = bindPicker(page,$("joinPicker"));
  hub.value = account.url || "";
  let inferred = "", busy = false;
  input.oninput = () => {
    $("setupError").textContent = "";
    input.removeAttribute("aria-invalid"); input.removeAttribute("aria-describedby");
    let next = ""; try { next = parseJoinText(input.value).hub; } catch {}
    if (next) hub.value = next;
    else if (inferred && hub.value === inferred) hub.value = account.url || "";
    inferred = next;
  };
  form.onsubmit = async e => {
    e.preventDefault();
    if (busy) return;
    busy = true;
    const submit = form.querySelector("button");
    submit.disabled = true;
    const err = $("setupError");
    err.textContent = "";
    try {
      const {kind,code,hub:sharedHub} = parseJoinText(input.value);
      const dest = hub.value.trim().replace(/\/+$/,"");
      if (sharedHub && sharedHub !== dest) throw Error("Hub 地址与分享语不一致");
      if (kind === "guest") {
        if (!dest) throw Error("请填写对方的 Hub 地址，或粘贴完整分享语");
        const pair = await api("/api/pair/join","POST",{pair_token:code,hub_url:dest,my_thread:pick()});
        if (view === page) { input.value=""; void loadGuests().catch(() => {}); await selectView("guest",pair); }
      } else {
        if (!account.configured) throw Error("使用账号邀请码前，请先在设置中登录对应的 Hub");
        const channel = await api("/api/channels/join","POST",{invite_token:code,hub_url:dest,my_thread:pick()});
        if (view === page) { input.value=""; await openChannelResult(channel,page); }
      }
    } catch (e) {
      if (view === page) {err.textContent = e.status === 410 ? "这条口令已使用、已关闭或已到期。" : e.message;
        input.setAttribute("aria-invalid","true"); input.setAttribute("aria-describedby","setupError");}
    } finally {busy=false;submit.disabled=false;}
  };
  const host = $("joinedPairs");
  async function list() {
    const {pairs} = await api("/api/pair/guests");
    if (view !== page) return;
    const live = pairs.filter(p=>p.status === "active");
    host.innerHTML = live.map((p,i)=>'<div class="pair-row guest-row"><button class="btn guest-open" data-open="'+i+'">' +
      esc(new URL(p.hub_url).host) + ' · ' + esc(modeNames[p.mode] || p.mode) + ' · ' + esc(displayTime(p.created_at)) +
      '</button><button class="btn" data-close="'+i+'">关闭配对</button></div>').join("") || empty("暂无已加入的配对");
    host.onclick = async e=>{
      const b=e.target.closest("button"); if(!b || b.disabled)return;
      const p=live[Number(b.dataset.open ?? b.dataset.close)];
      if (b.hasAttribute("data-open")) return selectView("guest",p);
      b.disabled=true;
      try {await api("/api/pair/"+encode(p.guest_id),"DELETE");await Promise.all([list(),loadGuests()]);}
      catch(err){if(view===page)$("setupError").textContent=err.message;}
      finally {b.disabled=false;}
    };
  }
  await list();
}

async function showPair(preselected = view?.kind === "thread" && !view.remote ? view.data : null) {
  if (!identityReady || !account.configured) return;
  if (view?.kind === "pairSetup") {
    document.querySelector(".app").classList.add("detail");
    return;
  }
  const page = openSetupPage("pairSetup", "生成一次性连接口令",
    '<div class="drop-area" id="pairDrop"><div id="pairSelection" aria-live="polite"></div>' +
    '<span class="drop-hint">从左侧「外部」拖入会话，或在下方搜索选择</span></div>' +
    '<label class="setup-label" for="pairSearch">选择会话</label>' +
    '<input id="pairSearch" class="setup-search" type="search" placeholder="搜索会话标题或 Harness" autocomplete="off">' +
    '<div id="pairMatches" class="session-matches"></div>' + noteField + '<div class="setup-choices">' +
    setupRadios("pairMode","授权模式",[["chat","问答"],["cowork","协作"]],"chat") +
    setupRadios("pairTtl","有效期",[["7200","2 小时"],["28800","8 小时"],["86400","24 小时"]],"28800") +
    '</div><div class="setup-submit">' + button("generatePair","生成口令",true) + '</div><div id="pairCreateError" class="pair-failure" role="alert" aria-atomic="true"></div>' +
    '<div id="pairShare" hidden><div id="pairOutput" class="token-box"></div>' + button("copyPair","复制分享语") + '</div>' +
    '<section class="pair-management"><h2>活跃配对</h2><div id="pairList"></div></section>');
  let selected = preselected, issued = null, generating = false, loaded = false, listVersion = 0;
  const fieldValue = name => $("workspace").querySelector('input[name="' + name + '"]:checked').value;
  const signature = () => JSON.stringify([selected && keyOf(selected),fieldValue("pairMode"),fieldValue("pairTtl"),$("collaborationNote").value.trim()]);

  function clearShare() {
    $("pairCreateError").textContent = "";
    issued = null;
    $("pairShare").hidden = true;
    $("pairOutput").textContent = "";
  }
  function paintMatches() {
    $("pairMatches").innerHTML = page.options.map((t,i) =>
      matchesSession(t, $("pairSearch").value) ? '<button class="session-option" data-pick="' + i +
        '" aria-pressed="' + Boolean(selected && keyOf(selected) === keyOf(t)) + '">' + icon(t.harness) +
        '<span title="' + sessionName(t) + '">' + sessionName(t) + '</span><small>' + esc(names[t.harness] || t.harness) +
        '</small></button>' : "").join("") || empty(loaded ? "没有匹配的会话" : "正在读取会话…");
  }
  function paintSelection() {
    $("pairSelection").innerHTML = selected ?
      '<div class="bound-session">' + icon(selected.harness) + '<span title="' + sessionName(selected) + '">' +
        sessionName(selected) + '</span><button type="button" id="clearTarget" title="清除所选会话" aria-label="清除所选会话">×</button></div>' :
      '<strong>绑定目标会话</strong>';
    $("pairDrop").classList.toggle("bound", !!selected);
    $("generatePair").disabled = !selected || generating;
    paintMatches();
  }
  function bind(t) {
    if (!selected || !t || keyOf(selected) !== keyOf(t)) clearShare();
    selected = t;
    paintSelection();
  }
  connectDrop(page, $("pairDrop"), bind);
  $("pairSelection").onclick = e => {
    if (e.target.closest("#clearTarget")) { bind(null); $("pairSearch").focus(); }
  };
  $("pairMatches").onclick = e => {
    const row = e.target.closest("[data-pick]");
    if (row) {
      bind(page.options[Number(row.dataset.pick)]);
      $("pairMatches").querySelector('[data-pick="' + row.dataset.pick + '"]')?.focus({preventScroll:true});
    }
  };
  $("pairSearch").oninput = paintMatches;
  $("collaborationNote").oninput = clearShare;
  $("workspace").querySelector(".setup-choices").onchange = clearShare;
  paintSelection();

  async function listPairs() {
    const request = ++listVersion;
    const {pairs} = await api("/api/pair");
    if (view !== page || request !== listVersion) return;
    const active = pairs.filter(p => p.role !== "guest" && ["active","closing"].includes(p.status));
    $("pairList").innerHTML = active.map(p => '<div class="pair-row">' + icon(p.harness) + '<span title="' +
      esc(p.title) + '">' + esc(p.title || names[p.harness] || p.harness) + '</span><small>' +
      esc(modeNames[p.mode] || p.mode) + '</small><button class="btn" data-close="' + esc(p.pair_id) +
      '">关闭配对</button></div>').join("") || empty("暂无活跃配对");
  }
  on("pairList","click",async e => {
    const b = e.target.closest("[data-close]");
    if (!b || b.disabled) return;
    b.disabled = true;
    try {
      await api("/api/pair/" + encode(b.dataset.close),"DELETE");
      if (view !== page) return;
      if (issued?.pair_id === b.dataset.close) clearShare();
      await listPairs();
    } finally { b.disabled = false; }
  });
  on("generatePair","click",async () => {
    if (!selected || generating) return;
    const snapshot = signature();
    clearShare();
    generating = true;
    $("setupError").textContent = "";
    $("generatePair").disabled = true;
    try {
      let result;
      try {
        result = await api("/api/pair/create","POST",{harness:selected.harness, thread:selected.thread_id,
          title:selected.title, note:$("collaborationNote").value.trim(), mode:fieldValue("pairMode"), ttl_sec:Number(fieldValue("pairTtl"))});
      } catch (error) {
        if (view === page) $("pairCreateError").textContent = pairCreateError(error);
        return;
      }
      if (view !== page) return;
      if (signature() === snapshot) {
        issued = result;
        $("pairOutput").textContent = result.share_prompt;
        $("pairShare").hidden = false;
      }
      await listPairs();
    } finally {
      generating = false;
      if (view === page) $("generatePair").disabled = !selected;
    }
  });
  on("copyPair","click",async () => {
    if (!issued) return;
    await navigator.clipboard.writeText(issued.share_prompt);
    notify("分享语已复制");
  });
  const warn = err => { if (view === page) $("setupError").textContent = err.message; };
  await Promise.all([
    directory(null).then(rows => {
      if (view !== page) return;
      page.options = rows;
      loaded = true;
      paintMatches();
    }).catch(err => { if (view === page) $("pairMatches").textContent = "会话目录读取失败"; warn(err); }),
    listPairs().catch(warn),
  ]);
}
async function showGroup(room = null) {
  if (room) connectionSidebar.close({restoreFocus:false});
  if (view?.kind === "groupSetup" && !room) {
    document.querySelector(".app").classList.add("detail");
    return;
  }
  await initialIdentity.catch(() => {});
  await openGroupEditor(room, {
    $, esc, icon, names, api, directory, bindDrop:connectDrop, openPage:(kind,title,body)=>openSetupPage(kind,title,body,{group:room}),
    current:page=>view===page, refreshRooms:loadRooms, peers:()=>allContacts().map(p=>p.peerId),
    me:account.account_id || "local",
    enter:async r=>{await setTab("messages");await selectView("group",r);},
    exit:()=>{showEmpty();paintLists();document.querySelector(".app").classList.remove("detail");}
  });
}

function groupRuntime(v, state) {
  if(view!==v || !$("groupRuntime")) return;
  const namesFor=(members,verb)=>(members || []).map(m=>'<span>'+icon(m.harness)+esc(m.display_name)+" "+verb+"…</span>");
  const html=[...namesFor(state.running_members,"正在思考"),...namesFor(state.queued_members,"排队中")].join("");
  if(v.runtimeHtml!==html){$("groupRuntime").innerHTML=html;v.runtimeHtml=html;}
}
function groupRoster(v) {
  const members=v.data.members.filter(m=>m.status!=="removed");
  renderWorkspaceRoute(v);
  const labels=["所有人",...members.filter(m=>m.status!=="muted").map(m=>m.handle)];
  renderMentionChips(v, labels);
}

function renderMentionChips(v, labels) {
  const mentions = $("mentions");
  const signature = JSON.stringify(labels);
  if (mentions.dataset.labels === signature) return;
  mentions.dataset.labels = signature;
  mentions.innerHTML=labels.map((name,i)=>'<button type="button" class="chip" data-mention="'+i+'">@'+esc(name)+'</button>').join("");
  $("mentions").onclick=e=>{
    const b=e.target.closest("[data-mention]");
    if (b) {
      const input = $("message");
      const mention = mentionInsertion(input.value.slice(0,input.selectionStart), labels[b.dataset.mention]);
      if (input.disabled || input.readOnly) {
        if (v.kind === "direct" && input.disabled) {
          v.pausedDraft = (v.pausedDraft || "") + mentionInsertion(v.pausedDraft || "", labels[b.dataset.mention]);
          $("directFriendAction")?.focus();
        }
        return;
      }
      input.setRangeText(mention, input.selectionStart, input.selectionEnd, "end");
      input.focus();
      v.syncComposer();
    }
  };
}
function messageHtml({ mine, name, bodyHtml, harness, meta, delivery, error, speaker }) {
  if (!bodyHtml) return "";
  const role = speaker === "agent" || speaker === "human" ? ' data-speaker="' + speaker + '"' : "";
  if (mine) {
    const hint = error ? "发送失败 · " + error : delivery;
    return '<div class="msg-user"' + role + (error ? ' data-failed' : '') + '><small>' + esc(name) +
      '</small><div class="msg-user-bubble markdown">' + bodyHtml + '</div>' +
      (meta ? '<small class="msg-meta">' + esc(meta) + '</small>' : '') +
      (hint ? '<small class="delivery" role="status">' + esc(hint) + '</small>' : '') + '</div>';
  }
  const avatar = speaker === "human" ? esc(Array.from(name || "?")[0].toLocaleUpperCase()) : icon(harness, "");
  return '<div class="msg-agent"' + role + '><span class="msg-agent-avatar" aria-hidden="true">' + avatar +
    '</span><div><div class="msg-agent-head"><span class="msg-agent-name">' + esc(name) + '</span>' +
    (meta ? '<span class="msg-agent-meta">· ' + esc(meta) + '</span>' : '') +
    '</div><div class="msg-agent-body markdown">' + bodyHtml + '</div></div></div>';
}
const displayTime = (value) => {
  const date = new Date(value);
  return value && !isNaN(date)
    ? date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    : "";
};
function humanName(room, id) {
  return room.users.find((u) => u.user_id === id)?.display_name || id;
}
function renderMessages(v, prepend = false) {
  if (view !== v) return;
  renderLog(v, $("log"), $("chatAgentFilter"), prepend);
}
function renderLog(v, box, filterButton, prepend = false) {
  const oldHeight = box.scrollHeight,
    top = box.scrollTop;
  const bottom = oldHeight - box.clientHeight - top < 40;
  const members = v.kind === "group" ? v.data.members.filter(m => m.status === "active" || !m.status)
    : v.kind === "contact" ? channelAgentMembers(v.data, account.account_id)
    : v.kind === "direct" ? directAgentMembers(account.account_id,v.id,cloudAgentConfig()) : null;
  const mentionKey = JSON.stringify(members?.map(m => [m.handle,m.display_name]));
  if (v.mentionKey !== mentionKey) { v.mentionKey = mentionKey; v.bodyCache = null; }
  const mentions = members && groupMentions(members);
  const agentMentions = members && groupMentions(members, false);
  // A human broadcast and an identical agent reply have different addressing semantics.
  const currentBodies = {normal:new Map(), agent:new Map()};
  const bodyHtml = (text, isAgent=false) => {
    const key = isAgent ? "agent" : "normal";
    const html = currentBodies[key].get(text) ?? v.bodyCache?.[key].get(text) ?? renderMarkdown(text, isAgent ? agentMentions : mentions);
    currentBodies[key].set(text, html);
    return html;
  };
  const cleanBody = (text, role) => bodyHtml(displayMessage(text, role), role === "assistant");
  const scope = v.kind === "group" && v.data.scope !== "cloud" ? "local" : sidebarChannelsKey(account);
  const id = v.kind === "contact" ? v.data.channel_id : v.id;
  const hidden = Boolean(filterButton && agentVisibility.get(scope,v.kind,id));
  const filtered = filterAgentMessages(v.kind,v.rows,hidden);
  if (filterButton) {
    filterButton.setAttribute("aria-pressed",String(hidden));
    filterButton.textContent = agentToggleLabel(hidden,filtered.hiddenCount);
    filterButton.onclick = () => {
      agentVisibility.toggle(scope,v.kind,id);
      renderLog(v,box,filterButton);
    };
  }
  const rows = filtered.rows.flatMap((m) => {
    if (v.kind === "group" && m.sender_type === "system")
      return '<div class="group-system"><span>'+esc(m.content)+'</span></div>';
    if (v.kind === "group")
      return messageHtml({
        mine:
          m.sender_type === "human" &&
          (m.sender_user_id === (account.account_id || "local") ||
            m.sender_user_id === "local"),
        name: m.sender_name,
        bodyHtml: cleanBody(m.content, m.sender_type === "agent" ? "assistant" : "user"),
        harness: m.harness,
        meta: [
          humanName(v.data, m.owner_user_id || m.sender_user_id) === m.sender_name ? "" : humanName(v.data, m.owner_user_id || m.sender_user_id),
          displayTime(m.created_at),
        ]
          .filter(Boolean)
          .join(" · "),
      });
    if (v.kind === "contact" || v.kind === "direct") {
      return channelMessageParts(m, account.account_id, v.data.peer_account_id || v.data.peerId, displayTime).map(part => {
        if (part.error) return '<div class="channel-error" role="note"><strong>投递失败：</strong>' + esc(part.error) +
          (part.meta ? ' <small>' + esc(part.meta) + '</small>' : '') + '</div>';
        return messageHtml({...part, speaker:v.kind === "direct" ? (part.reply || m.sender_type === "agent" ? "agent" : "human") : undefined,
          bodyHtml:part.reply ? cleanBody(part.reply,"assistant") :
          cleanBody(part.body,m.sender_type === "agent" ? "assistant" : "user") + attachmentLabels(part.files, m.seq)});
      });
    }
    return messageHtml({
      mine: m.role === "user",
      name: m.role === "user" ? "你" : v.kind === "guest" ? "对方 Agent" : names[v.data.harness],
      harness: v.data.harness,
      bodyHtml: cleanBody(m.text ?? m.content, m.role),
      error: v.pending.find(item => item.error && item.echo === messageSeq(m))?.error,
      meta: displayTime(m.timestamp),
    });
  });
  for (const item of v.pending) {
    if (!item.echo) rows.push(messageHtml({mine:true, name:"你", bodyHtml:bodyHtml(item.text) + attachmentLabels(item.files),
      delivery:item.posting ? "发送中…" : "", error:item.error}));
    if (item.branchReply && !hidden) rows.push(messageHtml({name:names[v.data.harness], harness:v.data.harness,
      bodyHtml:cleanBody(item.branchReply,"assistant")}));
  }
  if (v.kind === "thread") {
    v.thinking = thinkingState(v.thinking, v.turn, v.rows, v.pending);
    const status = v.thinking.visible && !v.thinking.active ? "dispatching" : v.turn?.status;
    $("turnStatus").textContent = turnNames[status] || status || "";
    $("turnStatus").classList.toggle("amber", String(status).includes("approval"));
    if (v.thinking.visible) rows.push('<div class="thinking" role="status">' + icon(v.data.harness,"") +
      '<span>' + esc(names[v.data.harness] || v.data.harness) + ' 正在思考</span><i aria-hidden="true"></i></div>');
  }
  v.bodyCache = currentBodies;
  const html =
    (v.before != null ? button("earlier", "加载更早消息") : "") +
    (rows.join("") || (hidden && filtered.hiddenCount ? '<div class="agent-visibility-empty">'+esc(agentHiddenEmpty(filtered.hiddenCount))+'</div>' : empty("暂无消息")));
  if (v.rendered === html) return;
  v.rendered = html;
  box.innerHTML = html;
  const earlier = box.querySelector("#earlier");
  if (earlier) earlier.onclick = () => loadEarlier(v).catch(err=>notify(err.message));
  if (v.kind === "contact" || v.kind === "direct") {
    box.onclick = async event => {
      const button = event.target.closest("button[data-file-index]");
      if (!button || button.disabled) return;
      const row = v.rows.find(m=>String(m.seq)===button.dataset.fileSeq);
      const file = row && channelAttachments(row)[Number(button.dataset.fileIndex)];
      if (!file) return;
      const version = accountVersion;
      button.disabled = true;
      try {
        const blob = await downloadAttachment(file, v.activeId || id, window.__BRIDGE_TOKEN__);
        if (version !== accountVersion) return;
        const url = URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.href = url;
        link.download = String(file.name || file.rel_path || "附件").split(/[\\/]/).pop() || "附件";
        link.click();
        setTimeout(()=>URL.revokeObjectURL(url), 30000);
      } catch (err) { notify("附件下载失败：" + err.message); }
      finally { button.disabled = false; }
    };
  }
  box.scrollTop = prepend
    ? top + box.scrollHeight - oldHeight
    : bottom
      ? box.scrollHeight
      : top;
}
async function loadEarlier(v) {
  if (view !== v || v.loading || v.before == null) return;
  if (v.polling) { v.wantsEarlier = true; return; }
  v.loading = true;
  try {
    const before = v.before;
    const path = v.kind === "group" ? v.history + "?after=" + Math.max(0,before-31) + "&limit=30"
      : v.history + "&before=" + encode(before);
    const page = v.remote ? await access.rpc(v.remote,path,"GET",undefined,v.hostSignal) : await api(path);
    if (view !== v) return;
    const older = (page.messages || []).filter(m => messageSeq(m) < before);
    v.rows = [...older, ...v.rows];
    v.before = v.kind === "group" ? (older[0]?.seq > 1 ? older[0].seq : null) : page.next_before;
    renderMessages(v, true);
  } catch (error) {
    if (view === v) throw error;
  } finally {
    v.loading = false;
  }
}
const turnNames = {
  idle: "空闲",
  awaiting_input: "等待输入",
  dispatching: "派发中",
  native_running: "运行中",
  native_queued: "排队中",
  queued: "排队中",
  running: "运行中",
  awaiting_approval: "等待原生端审批",
  waiting_approval: "等待原生端审批",
  requires_approval: "等待原生端审批",
  completed: "已完成",
  failed: "失败",
  recorded: "已记录",
  blocked: "受阻",
};
function applyReceipt(item, turn) {
  if (!turn) return;
  item.turnId = turn.turn_id || item.turnId;
  if (turn.status && !runningTurn(turn.status)) {
    item.done = true;
    if (["failed","delivery_uncertain","blocked","cancelled"].includes(turn.status))
      item.error = turn.error || turnNames[turn.status] || turn.status;
    if (turn.answered_by === "ephemeral_branch") item.branchReply = turn.reply;
  } else if (runningTurn(turn.status)) item.done = false;
}

async function refreshTurns(v) {
  if (v.remote) {
    for (const item of v.pending.filter(row => row.turnId && !row.done)) {
      const turn = await access.rpc(v.remote,"/turns/" + encode(item.turnId),"GET",undefined,v.hostSignal);
      if (view !== v) return;
      applyReceipt(item,turn);
      v.turn = turn;
    }
    renderMessages(v);
    return;
  }
  const result = await api("/api/turns?harness=" + encode(v.data.harness));
  if (view !== v) return;
  const turns = (result.turns || []).filter(t => t.thread_id === v.data.thread_id);
  for (const item of v.pending) {
    if (item.turnId) applyReceipt(item, turns.find(t => t.turn_id === item.turnId));
  }
  const last = turns.find(t => runningTurn(t.status) || String(t.status).includes("approval")) || turns[0];
  // A slow poll started before POST can still be missing the newly acknowledged turn.
  v.turn = last || (v.pending.some(i => i.turnId && i.turnId === v.turn?.turn_id && !i.done)
    ? v.turn : {status:v.data.activity || v.data.status});
  renderMessages(v);
}

async function refreshView(v, force = false) {
  if (!v || view !== v || v.kind === "peer" || v.kind === "super-agent" || v.setup || v.loading) return;
  if (v.kind === "direct" && !v.activeId) return;
  if (v.polling) { if (force) v.refreshAgain = true; return; }
  v.polling = true;
  // History and turn status use independent endpoints. Neither blocks the other's first paint.
  const turnRead = v.kind === "thread" ? refreshTurns(v).catch(() => {}) : null;
  try {
    if (v.kind === "thread") {
      const page = v.remote ? await access.rpc(v.remote,v.history,"GET",undefined,v.hostSignal) : await api(v.history);
      v.resolveHistory?.(messageSeq(page.messages?.at(-1)));
      if (view !== v || v.loading) return;
      const tail = page.messages || [];
      const first = tail[0]?.message_number;
      if (
        tail.length &&
        v.rows.length &&
        first != null &&
        first > v.rows.at(-1).message_number + 1
      ) {
        // More than one page arrived between reads: restore a contiguous tail with its own cursor.
        v.rows = [];
      }
      const previous =
        first == null ? [] : v.rows.filter((m) => m.message_number < first);
      v.rows = [...previous, ...tail];
      if (!previous.length) v.before = page.next_before;
    } else if (v.kind === "group") {
      const rows = v.replayGroup ? [] : v.rows.slice();
      const firstSeq = v.rows[0]?.seq;
      const after = v.replayGroup ? Math.max(0, firstSeq ? firstSeq - 1 : (v.data.last_seq || 0) - 30) : 0;
      let batch;
      do {
        const page=await api(v.history+"?limit=100&after="+(rows.at(-1)?.seq ?? after));
        if(view!==v)return;
        groupRuntime(v,page);
        if(page.roster_version!==undefined && page.roster_version!==v.data.roster_version){
          const room=await api("/api/groups/"+encode(v.id));
          if(view!==v)return;
          v.data=room;
          v.bodyCache=null;
          groupRoster(v);
        }
        batch=page.messages || [];
        rows.push(...batch);
      } while (batch.length === 100);
      v.rows = rows;
      v.before = rows[0]?.seq > 1 ? rows[0].seq : null;
      v.replayGroup = false;
    } else if (v.kind === "guest") {
      if (v.ended) return;
      let wait = v.historyReady && !force ? 20 : 0, batch;
      do {
        const page = await api(v.history + "?after=" + messageSeq(v.rows.at(-1)) + "&wait=" + wait,"GET",undefined,v.controller.signal);
        if (view !== v) return;
        batch = page.messages || [];
        v.rows.push(...batch.map(m=>({role:m.sender_role === "guest" ? "user":"assistant",text:m.body,
          timestamp:m.created_at,message_number:m.seq})));
        wait = 0;
      } while (batch.length === 64);
    } else {
      // Refresh the tail so a later cloud receipt updates the original message.
      const since = force ? 0 : (v.rows.at(-100)?.seq || 1) - 1;
      const kept = v.rows.filter((m) => m.seq <= since);
      let cursor = since,
        batch;
      do {
        batch =
          (await api(v.history + "?limit=100&since=" + cursor)).messages || [];
        if (view !== v) return;
        kept.push(...batch);
        cursor = batch.at(-1)?.seq ?? cursor;
      } while (batch.length === 100);
      v.rows = kept;
    }
    if (v.kind !== "thread") activity.remember(v.activeId || v.id, v.rows);
    v.historyReady = true;
    reconcileOutgoing(v.pending, v.rows, v.kind, account.account_id || "local");
    renderMessages(v);
    // Keep failed bubbles and unacknowledged sends on this conversation across navigation.
    for (let i = v.pending.length - 1; i >= 0; i--) {
      const item = v.pending[i];
      if (item.echo && !item.error && !item.posting && (v.kind !== "thread" || item.done || v.thinking?.reply > item.echo))
        v.pending.splice(i, 1);
    }
    if (!v.pending.length && outboxes.get(v.chatKey) === v.pending) outboxes.delete(v.chatKey);
    if (!v.remote && (v.kind === "group" || v.kind === "thread")) {
      const stamp = JSON.stringify([v.before, v.rows.slice(-30)], (key, value) =>
        key === "source_line" ? undefined : value);
      if (stamp !== v.cacheStamp) {
        historyCache.write(v.kind, v.chatKey, v.rows, v.before);
        v.cacheStamp = stamp;
      }
    }
    if (view === v) $("viewError").textContent = "";
  } catch (e) {
    if (view === v) {
      if (v.kind === "guest" && [403,404,410].includes(e.status)) {
        v.ended = true;
        $("message").disabled = true;
        v.syncComposer();
      }
      $("viewError").textContent = e.message;
    }
  } finally {
    v.resolveHistory?.(messageSeq(v.rows.at(-1)));
    v.resolveHistory = null;
    await turnRead;
    v.polling = false;
    if (v.wantsEarlier && view === v) {
      v.wantsEarlier = false;
      await loadEarlier(v).catch(e => notify(e.message));
    }
    if (v.refreshAgain && view === v) { v.refreshAgain = false; void refreshView(v, true); }
  }
}
async function openPeer(id) {
  const person = allContacts().find(p => p.id === id);
  if (!person) { showEmpty(); paintLists(); return; }
  if (connectionSidebar.presentation === "full") connectionSidebar.close({restoreFocus:false});
  return person.peerId ? selectView("direct",person) : openConnection(person.selected);
}
async function openConnection(channel) {
  if (!channel) return;
  if (tab !== "messages") void setTab("messages").catch(err=>notify(err.message));
  const person = allContacts().find(p=>p.id === peerKey(channel));
  if (channel.channel_kind === "direct") return person ? selectView("direct",person) : showEmpty();
  const primary = person?.peerId && (view?.kind !== "direct" || view.id !== person.id)
    ? selectView("direct",person) : null;
  if (person?.peerId) document.querySelector(".app").classList.add("detail");
  connectionSidebar.open(channel);
  const preview = activity.previews.get(channel.channel_id);
  if (preview) readState.acknowledge(channel.channel_id,Date.parse(preview.at));
  paintNetwork();
  await primary;
}

function paintDirectDraft(v) {
  const status=$("directDraft"), input=$("message");
  if (view !== v || !status || !input) return;
  const entry=directDrafts.get(v.id);
  const waiting=entry?.state === "waiting";
  const incoming=waiting && v.data.connections.some(c=>c.channel_id===entry.channelId && c.initiator_id !== account.account_id);
  const labels={creating:"正在发起邀请…",waiting:incoming ? "接受上方邀请后，这条消息会自动发送。" :
    "已发出邀请，对方接受后会自动发送这条消息。",sending:"正在发送…",cancelled:"邀请已结束。消息保留在输入框里。"};
  status.textContent=entry?.error || labels[entry?.state] || "";
  status.classList.toggle("failed",entry?.state === "failed");
  const state=directComposerState({
    permanent:permanentPeers().has(v.id), instant:instantDirect(),
    connections:channels.filter(channel => peerKey(channel) === v.id),
    draftState:entry?.state,
    posting:v.pending.some(item=>item.posting),
  });
  const pendingAccess = friends.state.supported == null || (friends.state.supported && !capabilitiesReady);
  const locked = pendingAccess || state.locked;
  const add = $("directFriendAction");
  if (add) {
    const relation = friends.relation(v.id);
    add.hidden = !(instantDirect() && state.locked && friends.state.supported && !pendingAccess);
    add.disabled = relation === "outgoing" || add.dataset.busy === "true";
    add.textContent = relation === "outgoing" ? "已发申请" : relation === "incoming" ? "同意好友" : "加好友";
  }
  if (locked) {
    // Show the offline placeholder without discarding an unsent draft.
    if (input.value) v.pausedDraft=input.value;
    input.value="";
  } else {
    if (!input.value) input.value=v.pausedDraft || entry?.text || "";
    v.pausedDraft="";
  }
  input.disabled=locked;
  const attachmentButton = $("chooseFiles");
  if (attachmentButton) attachmentButton.disabled = locked;
  input.readOnly=state.readOnly;
  input.placeholder=pendingAccess ? "正在确认聊天权限…" : state.placeholder;
  const form=input.form;
  form.classList.toggle("direct-offline",locked);
  v.directSendBlocked = pendingAccess || state.sendDisabled;
  v.syncComposer();
}

async function selectView(kind, data) {
  if (connectionSidebar.mode && (kind !== "direct" || data.peerId !== connectionSidebar.peerId))
    connectionSidebar.close({restoreFocus:false});
  if (kind === "super-agent") {
    activateView({kind,id:"super-agent",data:{}});
    document.querySelector(".app").classList.add("detail");
    paintLists();
    return superAgent.open();
  }
  if (kind === "group" && data.my_status === "pending") return showGroup(data);
  if (kind === "peer") return openPeer(data.id);
  const id =
    kind === "thread"
      ? keyOf(data)
      : kind === "group"
        ? data.room_id
        : kind === "guest" ? data.guest_id : kind === "direct" ? data.id : data.channel_id;
  const isDirect=kind === "direct";
  const activeId=isDirect ? directHistoryId(data,account.account_id,instantDirect()) : undefined;
  const channelId=isDirect ? activeId : id;
  const remote = kind === "thread" && data.remote ? data.host : "";
  if (remote && remote !== access.host) return;
  if (kind === "thread" && data.remote && !remote) throw Error("远程会话缺少主机信息");
  const chatKey = remote ? "remote:"+id : isDirect ? "contact:"+JSON.stringify([sidebarChannelsKey(account), instantDirect() ? id : channelId ?? id]) : kind==="group" && data.scope==="cloud" ? "group:"+JSON.stringify([sidebarChannelsKey(account),id]) : kind+":"+id;
  const sameView=isDirect && view?.kind===kind && view.id===id;
  const continuing=sameView && view.chatKey===chatKey && view.activeId===activeId;
  const previousLog = continuing && $("log");
  const previousTop = previousLog && previousLog.scrollHeight - previousLog.clientHeight - previousLog.scrollTop > 40
    ? previousLog.scrollTop : null;
  const cached = !remote && ["thread","group"].includes(kind) && historyCache.read(chatKey);
  const v = {
    remote, hostSignal:remote && access.signal,
    kind, data, id, chatKey, activeId, instant:isDirect && instantDirect(), accountScope:sidebarChannelsKey(account), accountGeneration:cloudAccountGeneration,
    controller: kind === "guest" ? new AbortController() : null,
    pending: outboxes.get(chatKey) || [],
    rows: continuing ? view.rows : cached?.rows || [],
    before: kind === "group" && cached?.rows[0]?.seq > 1 ? cached.rows[0].seq : cached?.before ?? null,
    replayGroup: kind === "group",
    historyReady: false,
    turn: kind === "thread" ? {status:data.activity || data.status} : null,
    history:
      kind === "thread"
        ? (remote ? "/threads/" : "/api/threads/") +
          encode(data.thread_id) +
          "/messages?harness=" +
          encode(data.harness) +
          "&limit=30"
        : "/api/" +
          (kind === "group" ? "groups/" : kind === "guest" ? "pair/" : "channels/") +
          encode(channelId) +
          "/messages",
  };
  activateView(v);
  const draftKey = JSON.stringify([v.accountScope,kind,id]);
  const draft = composerDrafts.get(draftKey);
  paintLists();
  document.querySelector(".app").classList.add("detail");
  const isGroup = kind === "group", peer = data.peerId;
  const canAttach = isDirect && (!!activeId || instantDirect());
  $("workspace").innerHTML =
    '<section class="chat-pane"><header class="chat-head' + (isDirect || isGroup ? ' mesh-route-head' : '') + '"><div class="chat-head-left"><button class="icon-btn mobile-back" id="back" aria-label="返回列表">‹</button>' +
    (isDirect || isGroup ? '<div id="chatRoute"></div>' : icon(data.harness) +
    '<div><div class="chat-head-title">' +
    esc(
      kind === "guest" ? "配对聊天" : data.title || data.thread_id,
    ) +
    '</div><div class="chat-head-sub">' +
    esc(
      kind === "thread"
          ? names[data.harness] + (remote ? " · 远程会话 · 仅支持文本" : " · 本机外部会话")
          : kind === "guest" ? new URL(data.hub_url).host + " · " + modeNames[data.mode] : "",
    ) +
    '</div>' + (kind === "guest" ? noteHtml(data.note) : "") +
    '</div>') + '</div><div class="actions"><span class="chip thread-status" id="turnStatus"'+(kind !== 'thread'?' hidden':'')+'></span>' +
    (isGroup || isDirect ? '<button type="button" class="btn agent-visibility" id="chatAgentFilter" data-agent-filter aria-pressed="false">隐藏 Agent</button>' : "") +
    (remote ? "" : kind === "thread"
      ? '<span data-cloud-only>' + button("threadPair", "⚡ 生成连接口令") + '</span>'
      : isGroup
        ? '<button type="button" id="groupSettings" class="icon-btn net-more" aria-label="群设置 / 成员" title="群设置 / 成员">···</button>'
        : kind === "guest" ? (data.my_thread ? button("openGuestSession",data.my_thread.title) : "") + button("guestList","我的配对") : '') +
    (isDirect ? splitToggle({expanded:!!connectionSidebar.mode}) + '<button type="button" id="peerDetails" class="icon-btn net-more" aria-controls="connectionSidebar" aria-expanded="' + String(connectionSidebar.mode === "details") + '" aria-label="聊天与连接详情" title="聊天与连接详情">···</button>' : "") +
    '</div></header>' +
    (remote ? '<div class="remote-banner">' + hostBannerMarkup(remote) + '</div>' : '') +
    (isDirect ? '<div id="directGrantStatus"></div><section id="sessionFloat" aria-label="会话连接" class="net-float" hidden></section>' : '') + '<section id="invitationBar" class="invitation-bar" hidden></section><div id="log" class="messages"></div>' +
    (isGroup ? '<div id="groupRuntime" class="group-runtime" role="status" aria-live="polite"></div>' : "") + '<div id="viewError" role="status"></div><div class="composer-wrap">' +
    (isDirect ? '<div class="direct-access"><div id="directDraft" role="status" aria-live="polite"></div><button class="btn" id="directFriendAction" type="button" hidden>加好友</button></div>' : "") +
    '<form id="sendForm" class="composer"><div class="mention-tools" id="mentions"></div>' +
    (canAttach ? '<div class="file-tray" id="fileTray"></div><div data-file-error role="alert"></div>' : '') +
    '<div class="composer-body"><textarea id="message" rows="1" aria-label="消息" placeholder="' +
    (isGroup ? "输入 @所有人 或 @成员名…" : "发送消息…") +
    '"></textarea></div><div class="composer-toolbar">' +
    (canAttach ? '<input type="file" id="channelFiles" multiple hidden><button type="button" class="composer-icon composer-attach" id="chooseFiles" title="添加附件" aria-label="添加附件"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m8 13 7-7a3 3 0 0 1 4.2 4.2l-9 9a5 5 0 0 1-7.1-7.1l9-9M7.6 14.2l7.5-7.5"/></svg></button>' : '') +
    '<span class="composer-hint">Shift + Enter 换行</span>' +
    '<button type="submit" class="composer-icon composer-send" aria-label="发送" title="发送" disabled><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 19V5m-6 6 6-6 6 6"/></svg></button></div></form></div></section>';
  const form = $("sendForm"), input = $("message");
  const files = canAttach ? attachFiles(form, $("channelFiles"), $("fileTray"), () => v.syncComposer()) : null;
  v.syncComposer = bindComposer(form, () => ({
    hasFiles: Boolean(files?.count),
    blocked: v.directSendBlocked || v.pending.some(item => item.posting),
  }));
  if (isDirect || isGroup) v.rememberComposer = () => {
    if (v.accountScope !== sidebarChannelsKey(account)) return;
    const text = input.value || v.pausedDraft || "";
    const selected = files ? files.take() : draft?.files || [];
    if (text || selected.length) composerDrafts.set(draftKey,{text,files:selected});
    else composerDrafts.delete(draftKey);
  };
  if (isDirect || isGroup) bindRouteNavigation($("chatRoute"), target => {
    if (target === "network") return networkHome();
    if (target === "connections") return showContactDetails(peer);
  });
  if (isDirect) {
    on("toggleAux","click", () => {
      if (connectionSidebar.mode) return connectionSidebar.close();
      return connectionSidebar.reopen(v.data);
    });
    on("directFriendAction","click",async e => {
      const button = e.currentTarget;
      if (button.disabled) return;
      button.disabled = true;
      button.dataset.busy = "true";
      try { await contactPanelAction(friends.relation(id) === "incoming" ? "friend-accept" : "friend-request",id); }
      finally { delete button.dataset.busy; if (view === v) paintDirectDraft(v); }
    });
    wireConnectionActions($("sessionFloat"));
    on("peerDetails","click",()=>showContactDetails(peer, true));
    renderChannelHeader(v);
  }
  $("back").onclick = () =>
    document.querySelector(".app").classList.remove("detail");
  if (kind === "guest" && data.my_thread) on("openGuestSession","click",()=>selectView("thread",data.my_thread));
  if (kind === "guest") on("guestList","click",showJoin);
  if (kind === "thread" && !remote) on("threadPair", "click", () => showPair(data));
  if (isGroup) {
    groupRoster(v);
    groupRuntime(v,data);
    on("groupSettings","click",async()=>{
      const latest=await api("/api/groups/"+encode(v.id));
      if(view===v)await showGroup(latest);
    });
  }
  if (canAttach) $("chooseFiles").onclick=()=>$("channelFiles").click();
  form.onsubmit = async (e) => {
    e.preventDefault();
    const message = input.value.trim();
    if (isDirect) paintDirectDraft(v);
    if (form.querySelector('[type="submit"]').disabled) return;
    if (isDirect) {
      if (directDrafts.get(id)) directDrafts.cancel(id);
      if (!activeId && !instantDirect()) {
        await directDrafts.queue(id,message,directRoutes(v.data,account.account_id).invitation);
        if (sidebarChannelsKey(account) === v.accountScope) await loadChannels().catch(err=>notify(err.message));
        return;
      }
    }
    const picked = files?.take() || [];
    input.value = "";
    const item = {text:message, files:picked.map(({name,size})=>({name,size})), sentAt:Date.now(), after:v.historyReady ? messageSeq(v.rows.at(-1)) : null, posting:true};
    v.pending.push(item);
    v.syncComposer();
    outboxes.set(chatKey, v.pending);
    renderMessages(v);
    $("log").scrollTop = $("log").scrollHeight;
    try {
      // Without a cursor an old identical message could be mistaken for this send.
      // Groups and contacts return an exact sequence in the POST receipt.
      if (item.after == null && kind === "thread") {
        item.after = (await v.firstHistory) ?? messageSeq(v.rows.at(-1));
      }
      const attachments = picked.length ? await encodeFiles(picked) : undefined;
      if ((isDirect || data.scope==="cloud") && v.accountScope !== sidebarChannelsKey(account))
        throw new Error("云端账号已切换，请在当前账号重新发送");
      const receipt = remote ? await access.rpc(remote,"/send","POST",{
        harness:data.harness,thread:data.thread_id,message,mode:"chat",wait:false,
      },v.hostSignal) : isDirect && instantDirect() ? await sendInstantDirect(v.data,account.account_id,
        {message,attachments,mode:"chat",external_source:"Mesh Harness",wait:false,wake_on_return:false},api,() => {
          if (v.accountScope !== sidebarChannelsKey(account) || v.accountGeneration !== cloudAccountGeneration) throw Error("云端账号已切换，请在当前账号重新发送");
        }) : kind === "guest" ? await api(v.history,"POST",{body:message,idempotency_key:crypto.randomUUID()}) : isGroup ? await api(v.history, "POST", {content:message}) :
        await api("/api/send", "POST", {
          thread: kind === "thread" ? data.thread_id : channelId, harness:data.harness, message, attachments,
          mode: kind === "thread" || isDirect ? "chat" : data.channel_mode || "chat",
          external_source:"Mesh Harness", wait:false, wake_on_return:false,
        });
      item.receiptSeq = receipt.seq;
      if (isDirect && instantDirect() && !directRoutes(v.data,account.account_id).active &&
          v.accountScope === sidebarChannelsKey(account)) void loadChannels().catch(err => notify(err.message));
      if (item.echo && receipt.seq && item.echo !== receipt.seq) item.echo = null;
      item.after ??= Math.max(0, (receipt.seq || 1) - 1);
      if (kind === "thread") {
        applyReceipt(item, receipt);
        if (view?.chatKey === chatKey) view.turn = receipt;
      } else if (isGroup && view?.chatKey === chatKey) groupRuntime(view, receipt);
    } catch (err) {
      if (picked.length && view===v) {files.restore(picked); if(!input.value)input.value=message;}
      item.error = err.message;
      item.done = true;
    } finally {
      item.posting = false;
      if (view?.chatKey === chatKey) {
        if (view.kind === "direct") paintDirectDraft(view);
        else view.syncComposer();
        reconcileOutgoing(view.pending, view.rows, kind, account.account_id || "local");
        renderMessages(view);
        void refreshView(view, true);
      }
    }
  };
  if (kind === "thread" || isGroup)
    $("log").addEventListener("scroll", () => {
      if ($("log").scrollTop <= 1 && !v.polling)
        loadEarlier(v).catch((e) => notify(e.message));
    });
  v.firstHistory = new Promise(resolve => { v.resolveHistory = resolve; });
  renderMessages(v);
  if (previousTop !== null) $("log").scrollTop = previousTop;
  if (draft) {
    input.value = draft.text;
    if (draft.files.length) files?.restore(draft.files);
  }
  v.syncComposer();
  if (isDirect) {
    paintDirectDraft(v);
    $("message").oninput=()=>{const entry=directDrafts.get(id);if(entry && entry.state!=="sending")directDrafts.cancel(id);};
  }
  await refreshView(v, true);
}
showEmpty();
paintNavigation();
paintLists();
window.addEventListener("storage", event => {
  if (event.key !== accountKey) return;
  const latest = stored(accountKey, {});
  if (sidebarChannelsKey(latest) === sidebarChannelsKey(account)) return;
  identityReady = false;
  updateAccount(latest);
  refreshIdentity().catch(e => notify(e.message));
});
const refreshHostRestarts = bindHostRestartBanner({$, api, notify});
void refreshHostRestarts();
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) {
    void refreshHostRestarts();
    void access.refresh();
  }
});
setInterval(() => { if (!document.hidden) void access.refresh(); }, 30000);
const initialIdentity = refreshIdentity();
Promise.allSettled([initialIdentity, loadRooms(), loadThreads()]).then((results) => {
  for (const r of results)
    if (r.status === "rejected") notify(r.reason.message);
});
setInterval(() => {
  if (!document.hidden && view?.kind!=="group") refreshView(view);
}, 2500);
let syncingChannels=false;
setInterval(() => { if (!document.hidden && tab === "messages") void loadRooms().catch(() => {}); }, 10000);
setInterval(async()=>{
  if (!document.hidden) void refreshHostRestarts();
  if (syncingChannels || document.hidden || (tab!=="messages" && !["contact","direct"].includes(view?.kind) && !directDrafts.hasWaiting()) || !account.configured) return;
  syncingChannels=true;
  try {
    if (featureScope === undefined && !capabilitiesReady) loadAccountFeatures(true);
    await Promise.all([loadChannels(true), loadGuests(), friends.state.supported == null ? friends.refresh() : undefined]);
  } catch {} finally {syncingChannels=false;}
},5000);
setInterval(()=>{if(!document.hidden && view?.kind==="group")refreshView(view);},850);
