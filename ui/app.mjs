import { createHistoryCache, messageSeq, reconcileOutgoing, runningTurn, thinkingState, archiveChannel, archiveKey, bindingPair, channelState, contactDirectory, createSidebarCache, invitationFor, isHistorical, readArchive, readPermanentPeers, restoreChannels, setPeerPermanent, sidebarChannelsKey } from "./connections.mjs";

import { displayMessage, escapeHtml as esc, groupMentions, renderMarkdown } from "./markdown.mjs";

import { openGroupEditor } from "./group-editor.mjs";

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
const outboxes = new Map();
const sidebarCache = createSidebarCache(localStorage);
let account = stored(accountKey, {}), accountVersion = 0, identityReady = false;
let {tab, filter} = sidebarCache.navigation();
let threads = sidebarCache.threads(filter),
  rooms = sidebarCache.rooms() ?? [],
  channels = sidebarCache.channels(account) ?? [],
  activeOnly = false,
  alphabetical = false;
let view = null,
  externalRequest = 0,
  roomsRequest = 0,
  channelsRequest = 0,
  threadError = "",
  focusBefore = null,
  toastTimer;
const keyOf = (t) => JSON.stringify([t.harness, t.thread_id]);
function notify(text) {
  $("toast").textContent = text;
  $("toast").classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $("toast").classList.remove("show"), 3500);
}
async function api(path, method = "GET", body) {
  const headers = { "x-mesh-view": "dashboard" };
  if (window.__BRIDGE_TOKEN__)
    headers.Authorization = "Bearer " + window.__BRIDGE_TOKEN__;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    cache: "no-store",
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
  document.querySelector('[data-tab="messages"]').textContent = enabled ? "组网" : "群聊";
  if ($("emptyHint")) $("emptyHint").textContent = enabled ? "选择联系人、群组或外部会话" : "选择群组或本机会话";
  $("accountBtn").textContent = account.account_id
    ? "@" + account.account_id
    : account.configured
      ? "云端账号"
      : "未登录";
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
    for (const key of outboxes.keys()) if (key.startsWith("contact:")) outboxes.delete(key);
    channelsRequest++;
    bindingDetails.clear();
    channels = sidebarCache.channels(account) ?? [];
    if (["contact","peer","pairSetup","groupSetup"].includes(view?.kind)) showEmpty();
    if (!next.configured) {
      activeOnly = false;
      $("activeChannels").setAttribute("aria-pressed", "false");
    }
    paintLists();
  }
  paintAccount();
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
function bindDisclosures() {
  const key = "mesh-harness.collapsed";
  const saved = stored(key, {});
  const collapsed = saved && typeof saved === "object" ? saved : {};
  for (const toggle of document.querySelectorAll("[data-toggle]")) {
    const group = toggle.dataset.toggle;
    const list = $(toggle.getAttribute("aria-controls"));
    function render() {
      list.hidden = collapsed[group] === true;
      toggle.setAttribute("aria-expanded", String(!list.hidden));
      toggle.querySelector(".section-chevron").textContent = list.hidden
        ? "▸"
        : "▾";
    }
    render();
    toggle.onclick = () => {
      collapsed[group] = !list.hidden;
      render();
      save(key, collapsed);
    };
  }
}
bindDisclosures();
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
  identityReady = true;
  let id = cfg.configured && cfg.url === account.url ? account.account_id : null;
  updateAccount({ ...cfg, account_id:id });
  if (cfg.configured) {
    id =
      (health.cloud_sse?.url === cfg.url && health.cloud_sse?.account_id) ||
      (await api("/api/cloud-account")).account_id;
  }
  if (generation !== accountVersion) return;
  identityReady = true;
  updateAccount({ ...cfg, account_id: id });
  await loadChannels();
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
    await loadChannels();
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
async function directory(harness, recent = false) {
  // Router prioritizes related sessions. Sort the complete local directory to get the true recent 50.
  const params = new URLSearchParams({ channel: "self", directory: "dashboard" });
  if (harness && harness !== "all") params.set("harness", harness);
  const result = [];
  let offset = 0;
  do {
    params.set("offset", String(offset));
    const data = await api("/api/threads?" + params);
    result.push(...(data.threads || []));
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
    const rows = await directory(requestedFilter, requestedFilter === "all");
    if (version === externalRequest) {
      threads = rows;
      sidebarCache.saveThreads(requestedFilter, rows);
      paintLists();
    }
  } catch (e) {
    if (version === externalRequest && threads === null) {
      threadError = e.message;
      paintLists();
    }
  }
}
async function loadChannels() {
  if (!identityReady || !account.configured || !sidebarChannelsKey(account)) return;
  const version = accountVersion;
  const request = ++channelsRequest;
  const data = await api("/api/channels?include_expired=1");
  if (version === accountVersion && request === channelsRequest &&
      sidebarChannelsKey(stored(accountKey, account)) === sidebarChannelsKey(account)) {
    bindingDetails.clear();
    channels = (data.channels || []).map((c) => ({
      ...c,
      peer_account_id: c.peer_account_id?.trim() || null,
    }));
    sidebarCache.saveChannels(account, channels);
    if (view?.kind === "peer") {
      const person = allContacts().find(p => p.id === view.id);
      if (person?.selected) return selectView("contact", person.selected);
      if (!person) showEmpty();
    }
    paintLists();
  }
}
async function loadRooms() {
  const request = ++roomsRequest;
  const data = await api("/api/groups");
  if (request !== roomsRequest) return;
  rooms = data.rooms;
  sidebarCache.saveRooms(rooms);
  paintLists();
}
function rowList(id, rows, type, describe, missing) {
  const dest = $(id);
  const query = $("search").value.trim().toLowerCase();
  const items = rows
    .map((data) => ({ data, ...describe(data) }))
    .filter((x) => (x.title + " " + x.sub).toLowerCase().includes(query));
  if (alphabetical) items.sort((a, b) => a.title.localeCompare(b.title));
  const html =
    items
      .map(
        (x, i) =>
          '<button class="row-item ' +
          ((view?.kind === type && view.id === x.id) ||
            (type === "peer" && view?.kind === "contact" && peerKey(view.data) === x.id) ? "selected" : "") +
          '"' + (type === "thread" ? ' draggable="true"' : "") +
          ' data-index="' +
          i +
          '"><span class="avatar-circle">' +
          x.image +
          '</span><span class="row-main"><span class="row-title" title="' + esc(x.title) + '">' +
          esc(x.title) +
          '</span><span class="row-sub">' +
          esc(x.sub) +
          "</span></span></button>",
      )
      .join("") || empty(missing);
  if (dest.innerHTML !== html) dest.innerHTML = html;
  const itemAt = e => items[e.target.closest("[data-index]")?.dataset.index]?.data;
  if (type === "thread") {
    dest.ondragstart = e => {
      const session = itemAt(e);
      if (!session || !e.dataTransfer) return;
      const {harness, thread_id, title} = session;
      e.dataTransfer.setData(sessionMime, JSON.stringify({harness, thread_id, title: title || ""}));
      e.dataTransfer.effectAllowed = "copy";
    };
  }
  dest.onclick = e => {
    const item = itemAt(e);
    if (!item) return;
    if (type === "thread" && view?.bindSession) {
      view.bindSession(item);
      document.querySelector(".app").classList.add("detail");
    } else {
      selectView(type, item).catch(err => notify(err.message));
    }
  };
}
const statusNames = {
  active: "进行中",
  pending: "邀请待接受",
  expired: "已到期",
  revoked: "已撤销",
  closed: "已撤销",
};
const modeNames = {
  chat: "问答",
  cowork: "协作",
  task: "任务",
  handoff: "交接",
};
const statusName = (c) => statusNames[channelState(c)] || "状态未知";
const modeName = (c) => modeNames[c.channel_mode || "chat"] || "协作";
const peerKey = (c) => c.peer_account_id || c.channel_id;
const connectionDate = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});
const bindingDetails = new Map();
const inviting = new Set();
const messageStates = {
  queued: "排队中",
  delivered: "已送达",
  files_ready: "附件已就绪",
  agent_done: "已回复",
  failed: "发送失败",
};
const archivedRows = () => readArchive(localStorage, account);
function allContacts() {
  return contactDirectory(channels, archivedRows());
}
function contactChannels() {
  return allContacts().flatMap(person => person.connections);
}
function expandPeerSection(peerId) {
  const permanent = readPermanentPeers(localStorage, account).has(peerId);
  const control = document.querySelector(permanent ? '[aria-controls="permanentContacts"]' : '[aria-controls="contacts"]');
  if (control?.getAttribute("aria-expanded") === "false") control.click();
}
function wirePeerToggle(peerId) {
  const btn = $("peerType");
  if (!btn || !peerId) return;
  const update = () => {
    const permanent = readPermanentPeers(localStorage, account).has(peerId);
    btn.textContent = permanent ? "移至临时" : "设为长期";
  };
  update();
  on("peerType", "click", () => {
    const permanent = !readPermanentPeers(localStorage, account).has(peerId);
    setPeerPermanent(localStorage, account, peerId, permanent);
    paintLists();
    expandPeerSection(peerId);
    update();
  });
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
      if (version === accountVersion && bindingDetails.get(id) === entry && view?.kind === "contact"
          && peerKey(view.data) === peerKey(c)) renderConnections();
    });
  return entry;
}
function renderConnections() {
  if (view?.kind === "peer") {
    $("contactConns").hidden = false;
    $("contactConnTitle").textContent = view.data.peerId + " · 连接";
    $("contactConnCount").textContent = "0";
    $("contactConnList").innerHTML = empty("连接已全部归档");
    return;
  }
  const selected = view?.kind === "contact" ? view.data : null;
  const items = selected ? contactChannels().filter(c => peerKey(c) === peerKey(selected)) : [];
  $("contactConns").hidden = !items.length;
  if (!items.length) {
    $("contactConnList").replaceChildren();
    return;
  }
  $("contactConnTitle").textContent = (selected.peer_account_id || "待领取邀请") + " · 连接";
  $("contactConnCount").textContent = items.length;
  $("contactConnList").innerHTML = items.map(c => {
    const pair = bindingPair(c, bindingEntry(c).detail);
    const current = c.channel_id === selected.channel_id;
    const historical = isHistorical(c);
    const tip = pair.mine + " ⇄ " + pair.theirs;
    if (current && $("connectionSubtitle")) {
      $("connectionSubtitle").textContent = tip;
      $("connectionSubtitle").title = tip;
    }
    const actionButtons = historical
      ? '<div class="conn-tools"><button data-action="invite" title="重新激活" aria-label="重新激活"' +
        (inviting.has(c.channel_id) ? " disabled" : "") + '><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 6a5 5 0 1 1 0 5M3 2v4h4"/></svg></button><button data-action="archive" title="归档" aria-label="归档"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2 3h12v3H2zM3.5 6v7h9V6M6 8.5h4"/></svg></button></div>' : "";
    return '<div class="connection' + (historical ? " historical" : "") + '" data-channel="' + esc(c.channel_id) + '">' +
      '<button class="conn-card" type="button" aria-pressed="' + current + '" title="' + esc(tip) + '">' +
      '<span class="binding-line"><i class="state-dot ' + esc(channelState(c)) + '"></i><strong>' + esc(pair.mine) + '</strong></span>' +
      '<span class="binding-line peer"><span aria-hidden="true">⇄</span><span>' + esc(pair.theirs) + '</span></span>' +
      '<span class="conn-meta"><span class="mode-tag">' + esc(modeName(c)) + '</span>' + esc([statusName(c), dateLabel(c)].filter(Boolean).join(" · ")) +
      '</span></button>' + actionButtons + '</div>';
  }).join("");
}
on("contactConnList", "click", async e => {
  const card = e.target.closest("[data-channel]");
  const c = card && contactChannels().find(c => c.channel_id === card.dataset.channel);
  if (!c) return;
  const action = e.target.closest("[data-action]")?.dataset.action;
  if (!action) return selectView("contact", c);
  const version = accountVersion;
  if (action === "invite") {
    if (inviting.has(c.channel_id)) return;
    inviting.add(c.channel_id);
    renderConnections();
    try {
      if (bindingDetails.get(c.channel_id)?.detail?.error) bindingDetails.delete(c.channel_id);
      const entry = bindingEntry(c);
      await entry.ready;
      if (version !== accountVersion) return;
      const created = await api("/api/channels", "POST", invitationFor(c, entry.detail));
      if (version !== accountVersion) return;
      const fresh = {...created, peer_account_id: c.peer_account_id, my_threads_count: entry.detail?.my_threads?.length ?? 0, peer_threads_count: 0};
      channels = [fresh, ...channels.filter(row => row.channel_id !== fresh.channel_id)];
      // We already have the invitation, even if refreshing the directory fails.
      bindingDetails.set(fresh.channel_id, {detail:{my_threads:entry.detail?.my_threads ?? [], threads:[]}});
      await selectView("contact", fresh);
      notify("已重新邀请 " + c.peer_account_id);
      await loadChannels();
    } finally {
      inviting.delete(c.channel_id);
      renderConnections();
    }
    return;
  }
  const entry = bindingEntry(c);
  await entry.ready;
  if (version !== accountVersion) return;
  const pair = bindingPair(c, entry.detail);
  archiveChannel(localStorage, account, {channel_id:c.channel_id, peer:c.peer_account_id, ...pair, mode:modeName(c), date:dateLabel(c)});
  if (view?.kind === "contact" && view.id === c.channel_id) {
    const next = contactChannels().find(row => peerKey(c) === peerKey(row));
    if (next) await selectView("contact", next);
    else await selectView("peer", {id:peerKey(c)});
  }
  paintLists();
  notify("连接已归档");
});

function showSettings(cloudOpen = false) {
  const rows = account.configured ? archivedRows() : [];
  const restoreAll = rows.length > 1 ? '<button class="btn" data-restore-all>全部恢复</button>' : "";
  const archive = '<div class="archive-heading"><h3>已归档连接</h3>' + restoreAll + '</div>' +
    (rows.length ? rows.map(row => '<div class="archive-item"><div><strong>' + esc(row.peer || "联系人") +
      '</strong><span>' + esc(row.mine + " ⇄ " + row.theirs) + '</span><small>' + esc([row.mode, row.date].filter(Boolean).join(" · ")) +
      '</small></div><button class="btn" data-restore="' + esc(row.channel_id) + '">恢复</button></div>').join("") : empty("暂无已归档连接"));
  openDialog("设置", '<div class="settings-row"><span>外观</span>' + button("settingsTheme", "") + '</div>' +
    '<details class="cloud-settings"' + (cloudOpen === true ? " open" : "") + '><summary>自托管云端协作（可选）</summary>' +
    accountForm() + (account.configured ? archive : "") + '</details>');
  const themeLabel = () => { $("settingsTheme").textContent = document.documentElement.dataset.theme === "dark" ? "切换到浅色" : "切换到深色"; };
  themeLabel();
  on("settingsTheme","click", () => { $("themeBtn").click(); themeLabel(); });
  bindAccountForm();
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
        activeOnly = false;
        $("activeChannels").setAttribute("aria-pressed", "false");
        if ($("search").value) $("search").value = "";
        expandPeerSection(restored.peer_account_id);
        const toggle = document.querySelector('[aria-controls="contactConnList"]');
        if (toggle?.getAttribute("aria-expanded") === "false") toggle.click();
        await selectView("contact", restored);
      }
      paintLists();
    } catch (err) { notify(err.message); }
  };
}
on("settingsBtn", "click", () => showSettings());

function paintLists() {
  const people = allContacts();
  const filtered = activeOnly ? people.filter(p => p.selected && channelState(p.selected) === "active") : people;
  const permanent = readPermanentPeers(localStorage, account);
  const longTerm = filtered.filter(p => permanent.has(p.peerId));
  const temporary = filtered.filter(p => !permanent.has(p.peerId));
  $("permanentSection").hidden = !longTerm.length;
  $("permanentCount").textContent = String(longTerm.length);
  $("contactCount").textContent = String(temporary.length);
  $("groupCount").textContent = String(rooms.length);
  renderConnections();
  const describe = person => ({
    id:person.id, title:person.peerId || "待领取邀请",
    sub:person.selected ? statusName(person.selected) + " · " + modeName(person.selected) : "全部已归档",
    image:esc(person.peerId ? Array.from(person.peerId)[0].toLocaleUpperCase() : "邀"),
  });
  rowList("permanentContacts", longTerm, "peer", describe, "暂无匹配联系人");
  rowList("contacts", temporary, "peer", describe, account.configured ? "暂无临时联系人" : "登录后查看联系人");
  rowList(
    "groups",
    rooms,
    "group",
    (r) => ({
      id: r.room_id,
      title: r.title,
      sub: r.users.length + " 人 · " + r.members.filter(m=>m.status!=="removed").length + " 位 Agent",
      image: "#",
    }),
    "暂无群组",
  );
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
function paintNavigation() {
  $("paneMessages").hidden = tab !== "messages";
  $("paneExternal").hidden = tab !== "external";
  for (const btn of document.querySelectorAll("[data-tab]"))
    btn.classList.toggle("active", btn.dataset.tab === tab);
  for (const btn of document.querySelectorAll("[data-h]"))
    btn.classList.toggle("active", btn.dataset.h === filter);
}
async function setTab(next) {
  tab = next;
  sidebarCache.saveNavigation(tab, filter);
  paintNavigation();
  if (next === "external") await loadThreads();
  else await Promise.all([loadRooms(), loadChannels()]);
}
for (const btn of document.querySelectorAll("[data-tab]"))
  btn.onclick = () => setTab(btn.dataset.tab).catch((e) => notify(e.message));
for (const btn of document.querySelectorAll("[data-h]"))
  btn.onclick = () => {
    if (filter !== btn.dataset.h) {
      filter = btn.dataset.h;
      threads = sidebarCache.threads(filter);
    }
    threadError = "";
    sidebarCache.saveNavigation(tab, filter);
    paintNavigation();
    paintLists();
    loadThreads();
  };
on("searchBtn", "click", () => {
  $("searchBox").hidden = !$("searchBox").hidden;
  if (!$("searchBox").hidden) $("search").focus();
  else {
    $("search").value = "";
    paintLists();
  }
});
on("search", "input", paintLists);
on("activeChannels", "click", () => {
  activeOnly = !activeOnly;
  $("activeChannels").setAttribute("aria-pressed", String(activeOnly));
  paintLists();
});
on("sortBtn", "click", () => {
  alphabetical = !alphabetical;
  $("sortBtn").setAttribute("aria-pressed", String(alphabetical));
  paintLists();
});
function showEmpty() {
  view = null;
  if ($("contactConns")) {
    $("contactConns").hidden = true;
    $("contactConnList").innerHTML = "";
  }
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

function openSetupPage(kind, title, body) {
  const previous = view?.setup ? view.previous : view;
  const page = {kind, setup:true, previous, options:[]};
  view = page;
  document.querySelector(".app").classList.add("detail");
  $("workspace").innerHTML = '<section class="setup-page" aria-labelledby="setupTitle"><header class="setup-nav">' +
    '<button class="btn mobile-back" id="setupSidebar">‹ 侧栏</button>' +
    '<button type="button" class="icon-btn" id="exitSetup" aria-label="关闭页面" title="关闭页面">×</button></header>' +
    '<div class="setup-body"><h1 tabindex="-1" id="setupTitle">' + esc(title) + '</h1>' + body +
    '<div id="setupError" class="modal-error" role="alert"></div></div></section>';
  $("setupTitle").focus({preventScroll:true});
  $("setupSidebar").onclick = () => document.querySelector(".app").classList.remove("detail");
  on("exitSetup","click", () => {
    if (previous) return selectView(previous.kind, previous.data);
    showEmpty();
    paintLists();
  });
  paintLists();
  return page;
}

function connectDrop(page, target, bind) {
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
    const row = resolveDrop(e.dataTransfer, [...(threads ?? []), ...page.options]);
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

async function showPair(preselected = view?.kind === "thread" ? view.data : null) {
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
    '<div id="pairMatches" class="session-matches"></div><div class="setup-choices">' +
    setupRadios("pairMode","授权模式",[["chat","问答"],["cowork","协作"]],"chat") +
    setupRadios("pairTtl","有效期",[["7200","2 小时"],["28800","8 小时"],["86400","24 小时"]],"28800") +
    '</div><div class="setup-submit">' + button("generatePair","生成口令",true) + '</div><div id="pairCreateError" class="pair-failure" role="alert" aria-atomic="true"></div>' +
    '<div id="pairShare" hidden><div id="pairOutput" class="token-box"></div>' + button("copyPair","复制分享语") + '</div>' +
    '<section class="pair-management"><h2>活跃配对</h2><div id="pairList"></div></section>');
  let selected = preselected, issued = null, generating = false, loaded = false, listVersion = 0;
  const fieldValue = name => $("workspace").querySelector('input[name="' + name + '"]:checked').value;
  const signature = () => JSON.stringify([selected && keyOf(selected),fieldValue("pairMode"),fieldValue("pairTtl")]);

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
  $("workspace").querySelector(".setup-choices").onchange = clearShare;
  paintSelection();

  async function listPairs() {
    const request = ++listVersion;
    const {pairs} = await api("/api/pair");
    if (view !== page || request !== listVersion) return;
    const active = pairs.filter(p => ["active","closing"].includes(p.status));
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
          title:selected.title, mode:fieldValue("pairMode"), ttl_sec:Number(fieldValue("pairTtl"))});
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
on("openPairBtnTop", "click", () => showPair());
on("openPairStrip", "click", () => showPair());
async function showGroup(room = null) {
  if (view?.kind === "groupSetup" && !room) {
    document.querySelector(".app").classList.add("detail");
    return;
  }
  await initialIdentity.catch(() => {});
  await openGroupEditor(room, {
    $, esc, icon, names, api, directory, bindDrop:connectDrop, openPage:openSetupPage,
    current:page=>view===page, refreshRooms:loadRooms, peers:()=>allContacts().map(p=>p.peerId),
    me:account.account_id || "local",
    enter:async r=>{await setTab("messages");await selectView("group",r);},
    exit:()=>{showEmpty();paintLists();document.querySelector(".app").classList.remove("detail");}
  });
}
on("newGroupBtn", "click", () => showGroup());
on("groupTop", "click", () => showGroup());

function groupRuntime(v, state) {
  if(view!==v || !$("groupRuntime")) return;
  const namesFor=(members,verb)=>(members || []).map(m=>'<span>'+icon(m.harness)+esc(m.display_name)+" "+verb+"…</span>");
  const html=[...namesFor(state.running_members,"正在思考"),...namesFor(state.queued_members,"排队中")].join("");
  if(v.runtimeHtml!==html){$("groupRuntime").innerHTML=html;v.runtimeHtml=html;}
}
function groupRoster(v) {
  const members=v.data.members.filter(m=>m.status!=="removed");
  $("workspace").querySelector(".chat-head-title").textContent=v.data.title;
  $("workspace").querySelector(".chat-head-sub").textContent=v.data.users.length+" 人 · "+members.length+" 位 Agent";
  const labels=["所有人",...members.filter(m=>m.status!=="muted").map(m=>m.handle)];
  $("mentions").innerHTML=labels.map((name,i)=>'<button class="chip" data-mention="'+i+'">@'+esc(name)+'</button>').join("");
  $("mentions").onclick=e=>{
    const b=e.target.closest("[data-mention]");
    if(b){$("message").value+="@"+labels[b.dataset.mention]+" ";$("message").focus();}
  };
}
function messageHtml({ mine, name, bodyHtml, harness, meta, delivery, error }) {
  if (!bodyHtml) return "";
  if (mine) {
    const hint = error ? "发送失败 · " + error : delivery;
    return '<div class="msg-user"' + (error ? ' data-failed' : '') + '><small>' + esc(name) +
      '</small><div class="msg-user-bubble markdown">' + bodyHtml + '</div>' +
      (hint ? '<small class="delivery" role="status">' + esc(hint) + '</small>' : '') + '</div>';
  }
  return '<div class="msg-agent"><span class="msg-agent-avatar">' + icon(harness, "") +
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
  const box = $("log"),
    oldHeight = box.scrollHeight,
    top = box.scrollTop;
  const bottom = oldHeight - box.clientHeight - top < 40;
  const members = v.kind === "group" ? v.data.members.filter(m => m.status === "active" || !m.status) : null;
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
  const rows = v.rows.flatMap((m) => {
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
    if (v.kind === "contact") {
      const messages = [
        messageHtml({
          mine: m.sender_id === account.account_id,
          name: m.sender_id,
          bodyHtml: cleanBody(m.body, "user"),
          meta: messageStates[m.state] ?? m.state,
        }),
      ];
      if (m.reply)
        messages.push(
          messageHtml({
            name: "Agent",
            bodyHtml: cleanBody(m.reply, "assistant"),
            meta: displayTime(m.created_at),
          }),
        );
      return messages;
    }
    return messageHtml({
      mine: m.role === "user",
      name: m.role === "user" ? "你" : names[v.data.harness],
      harness: v.data.harness,
      bodyHtml: cleanBody(m.text ?? m.content, m.role),
      error: v.pending.find(item => item.error && item.echo === messageSeq(m))?.error,
      meta: displayTime(m.timestamp),
    });
  });
  for (const item of v.pending) {
    if (!item.echo) rows.push(messageHtml({mine:true, name:"你", bodyHtml:bodyHtml(item.text),
      delivery:item.posting ? "发送中…" : "", error:item.error}));
    if (item.branchReply) rows.push(messageHtml({name:names[v.data.harness], harness:v.data.harness,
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
    (rows.join("") || empty("暂无消息"));
  if (v.rendered === html) return;
  v.rendered = html;
  box.innerHTML = html;
  if ($("earlier")) on("earlier", "click", () => loadEarlier(v));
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
    const page = await api(path);
    if (view !== v) return;
    const older = (page.messages || []).filter(m => messageSeq(m) < before);
    v.rows = [...older, ...v.rows];
    v.before = v.kind === "group" ? (older[0]?.seq > 1 ? older[0].seq : null) : page.next_before;
    renderMessages(v, true);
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
  if (!v || view !== v || v.kind === "peer" || v.setup || v.loading) return;
  if (v.polling) { if (force) v.refreshAgain = true; return; }
  v.polling = true;
  // History and turn status use independent endpoints. Neither blocks the other's first paint.
  const turnRead = v.kind === "thread" ? refreshTurns(v).catch(() => {}) : null;
  try {
    if (v.kind === "thread") {
      const page = await api(v.history);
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
    } else {
      if (channelState(v.data) !== "active") return;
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
    if (v.kind !== "contact") {
      const stamp = JSON.stringify([v.before, v.rows.slice(-30)], (key, value) =>
        key === "source_line" ? undefined : value);
      if (stamp !== v.cacheStamp) {
        historyCache.write(v.kind, v.chatKey, v.rows, v.before);
        v.cacheStamp = stamp;
      }
    }
    if (view === v) $("viewError").textContent = "";
  } catch (e) {
    if (view === v) $("viewError").textContent = e.message;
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
  if (person.selected) return selectView("contact", person.selected);

  const page = {kind:"peer", id, data:person};
  view = page;
  paintLists();
  document.querySelector(".app").classList.add("detail");
  $("workspace").innerHTML = '<section class="chat-pane"><header class="chat-head"><div class="chat-head-left">' +
    '<button class="icon-btn mobile-back" id="back" aria-label="返回列表">‹</button><div class="chat-head-title">' +
    esc(person.peerId) + '</div></div>' + button("peerType","设为长期") + '</header>' +
    '<div class="peer-empty"><h2>连接已全部归档</h2><p>可在 ⚙ 设置中恢复，或直接发起新连接。</p><div class="actions">' +
    button("peerRestore","在设置中恢复") + button("newPeerInvite","发起问答连接",true) + '</div></div></section>';
  $("back").onclick = () => document.querySelector(".app").classList.remove("detail");
  wirePeerToggle(person.peerId);
  on("peerRestore","click",()=>showSettings(true));
  const key = JSON.stringify([archiveKey(account), id]);
  const invite = $("newPeerInvite");
  invite.disabled = inviting.has(key);
  on("newPeerInvite","click", async () => {
    if (inviting.has(key)) return;
    inviting.add(key);
    invite.disabled = true;
    const version = accountVersion;
    try {
      const created = await api("/api/channels","POST",{peer_account_id:person.peerId, channel_mode:"chat", allow_task:false, threads:[]});
      if (version !== accountVersion) return;
      const fresh = {...created, peer_account_id:person.peerId, my_threads_count:0, peer_threads_count:0};
      channels = [fresh, ...channels.filter(c => c.channel_id !== fresh.channel_id)];
      paintLists();
      if (view?.kind === "peer" && view.id === id) await selectView("contact", fresh);
    } finally {
      inviting.delete(key);
      if (version === accountVersion && view?.kind === "peer" && view.id === id) $("newPeerInvite").disabled = false;
    }
  });
}
async function selectView(kind, data) {
  if (kind === "peer") return openPeer(data.id);
  const id =
    kind === "thread"
      ? keyOf(data)
      : kind === "group"
        ? data.room_id
        : data.channel_id;
  const chatKey = kind + ":" + (kind === "contact" ? JSON.stringify([sidebarChannelsKey(account), id]) : id);
  const cached = kind !== "contact" && historyCache.read(chatKey);
  const v = {
    kind, data, id, chatKey,
    pending: outboxes.get(chatKey) || [],
    rows: cached?.rows || [],
    before: kind === "group" && cached?.rows[0]?.seq > 1 ? cached.rows[0].seq : cached?.before ?? null,
    replayGroup: kind === "group",
    historyReady: false,
    turn: kind === "thread" ? {status:data.activity || data.status} : null,
    history:
      kind === "thread"
        ? "/api/threads/" +
          encode(data.thread_id) +
          "/messages?harness=" +
          encode(data.harness) +
          "&limit=30"
        : "/api/" +
          (kind === "group" ? "groups/" : "channels/") +
          encode(id) +
          "/messages",
  };
  view = v;
  paintLists();
  document.querySelector(".app").classList.add("detail");
  const isGroup = kind === "group",
    peer = data.peer_account_id;
  $("workspace").innerHTML =
    '<section class="chat-pane"><header class="chat-head"><div class="chat-head-left"><button class="icon-btn mobile-back" id="back" aria-label="返回列表">‹</button>' +
    (isGroup ? '<span class="avatar-circle">#</span>' : icon(data.harness)) +
    '<div><div class="chat-head-title">' +
    esc(
      kind === "contact" ? peer || "待领取邀请" : data.title || data.thread_id,
    ) +
    '</div><div class="chat-head-sub"' + (kind === "contact" ? ' id="connectionSubtitle"' : '') + '>' +
    esc(
      isGroup
        ? data.users.length + " 人 · " + data.members.length + " 位 Agent"
        : kind === "thread"
          ? names[data.harness] + " · 本机外部会话"
          : Object.values(bindingPair(data, bindingEntry(data).detail)).join(" ⇄ "),
    ) +
    '</div></div></div><div class="actions"><span class="chip thread-status" id="turnStatus"'+(isGroup?' hidden':'')+'></span>' +
    (kind === "thread"
      ? '<span data-cloud-only>' + button("threadPair", "⚡ 生成连接口令") + '</span>'
      : isGroup
        ? button("groupSettings","群设置 / 成员")
        : peer ? button("peerType","设为长期") : "") +
    '</div></header><div id="log" class="messages"></div>' +
    (isGroup ? '<div id="groupRuntime" class="group-runtime" role="status" aria-live="polite"></div>' : "") + '<div id="viewError" role="status"></div><div class="composer-wrap"><div class="mention-tools" id="mentions"></div><form id="sendForm" class="composer"><input id="message" aria-label="消息" placeholder="' +
    (isGroup ? "输入 @所有人 或 @成员名…" : "发送消息…") +
    '"><button class="btn btn-primary">发送</button></form></div></section>';
  if (kind === "contact") {
    $("connectionSubtitle").title = $("connectionSubtitle").textContent;
    wirePeerToggle(peer);
  }
  $("back").onclick = () =>
    document.querySelector(".app").classList.remove("detail");
  if (kind === "thread") on("threadPair", "click", () => showPair(data));
  if (isGroup) {
    groupRoster(v);
    groupRuntime(v,data);
    on("groupSettings","click",async()=>{
      const latest=await api("/api/groups/"+encode(v.id));
      if(view===v)await showGroup(latest);
    });
  }
  if (kind === "contact" && channelState(data) !== "active") {
    $("message").disabled = true;
    $("sendForm").querySelector("button").disabled = true;
    $("viewError").textContent = statusName(data);
  }
  $("sendForm").onsubmit = async (e) => {
    e.preventDefault();
    const input = $("message"),
      b = e.currentTarget.querySelector("button"),
      message = input.value.trim();
    if (!message || b.disabled) return;
    b.disabled = true;
    input.value = "";
    const item = {text:message, sentAt:Date.now(), after:v.historyReady ? messageSeq(v.rows.at(-1)) : null, posting:true};
    v.pending.push(item);
    outboxes.set(chatKey, v.pending);
    renderMessages(v);
    $("log").scrollTop = $("log").scrollHeight;
    try {
      // Without a cursor an old identical message could be mistaken for this send.
      // Groups and contacts return an exact sequence in the POST receipt.
      if (item.after == null && kind === "thread") {
        item.after = (await v.firstHistory) ?? messageSeq(v.rows.at(-1));
      }
      if (kind === "contact" && chatKey !== "contact:" + JSON.stringify([sidebarChannelsKey(account), id]))
        throw new Error("云端账号已切换，请在当前账号重新发送");
      const receipt = isGroup ? await api(v.history, "POST", {content:message}) :
        await api("/api/send", "POST", {
          thread: kind === "thread" ? data.thread_id : id, harness:data.harness, message,
          mode: kind === "thread" ? "chat" : data.channel_mode || "chat",
          external_source:"Mesh Harness", wait:false, wake_on_return:false,
        });
      item.receiptSeq = receipt.seq;
      if (item.echo && receipt.seq && item.echo !== receipt.seq) item.echo = null;
      item.after ??= Math.max(0, (receipt.seq || 1) - 1);
      if (kind === "thread") {
        applyReceipt(item, receipt);
        if (view?.chatKey === chatKey) view.turn = receipt;
      } else if (isGroup && view?.chatKey === chatKey) groupRuntime(view, receipt);
    } catch (err) {
      item.error = err.message;
      item.done = true;
    } finally {
      item.posting = false;
      b.disabled = false;
      if (view?.chatKey === chatKey) {
        reconcileOutgoing(view.pending, view.rows, kind, account.account_id || "local");
        renderMessages(view);
        void refreshView(view, true);
      }
    }
  };
  if (kind !== "contact")
    $("log").addEventListener("scroll", () => {
      if ($("log").scrollTop <= 1 && !v.polling)
        loadEarlier(v).catch((e) => notify(e.message));
    });
  v.firstHistory = new Promise(resolve => { v.resolveHistory = resolve; });
  renderMessages(v);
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
const initialIdentity = refreshIdentity();
Promise.allSettled([initialIdentity, loadRooms(), loadThreads()]).then((results) => {
  for (const r of results)
    if (r.status === "rejected") notify(r.reason.message);
  if (
    !view &&
    !$("overlay").classList.contains("open") &&
    rooms.length &&
    tab === "messages" &&
    !matchMedia("(max-width:720px)").matches
  )
    selectView("group", rooms[0]).catch((e) => notify(e.message));
});
setInterval(() => {
  if (!document.hidden && view?.kind!=="group") refreshView(view);
}, 2500);
setInterval(()=>{if(!document.hidden && view?.kind==="group")refreshView(view);},850);
