import { displayMessage, escapeHtml as esc, renderMarkdown } from "./markdown.mjs";
import { settingsAccessMarkup } from "./access-panels.mjs";
import { bindComposer } from "./channel-tools.mjs";

const hosts = { codex: "Codex", antigravity: "Antigravity", deepseek: "DeepSeek (DSH)" };
const allHosts = { ...hosts, workbuddy: "WorkBuddy", doubao: "豆包" };
const base = "/api/super-agent";
const defaults = {
  enabled: false,
  harnessId: "codex",
  threadId: null,
  privateSessions: [],
  autoAcceptPeers: {},
  routing_count: 0,
  compressEpoch: 0,
  capabilities: {},
};
function options(selected) {
  return Object.entries(hosts)
    .map(([id, name]) => `<option value="${id}"${id === selected ? " selected" : ""}>${name}</option>`)
    .join("");
}
function createFrontConfig(api, changed = () => {}) {
  let config = { ...defaults },
    version = 0,
    writes = Promise.resolve(),
    ready = false;
  function apply(data) {
    config = { ...config, ...data };
    ready = true;
    changed(config);
    return config;
  }
  async function refresh() {
    const serial = ++version;
    await writes;
    if (serial !== version) return config;
    const data = await api(base + "/config");
    return serial === version ? apply(data) : config;
  }
  function write(operation) {
    ++version;
    const result = writes.then(async () => apply(await operation(config)));
    writes = result.catch(() => {});
    return result;
  }
  return {
    getConfig: () => config,
    ready: () => ready,
    refresh,
    patchConfig: (patch) =>
      write((c) => api(base + "/config", "POST", typeof patch === "function" ? patch(c) : patch)),
    rollover: () => write(() => api(base + "/rollover", "POST", {})),
  };
}
function privacyChoices(threads, config, query = "") {
  const hide = new Set(config.privateSessions),
    needle = query.trim().toLocaleLowerCase();
  return threads
    .filter(
      (row) =>
        row.harness &&
        row.thread_id &&
        !row.archived &&
        !row.internal &&
        row.title !== "Mesh Harness · Super Agent" &&
        !(row.harness === config.harnessId && row.thread_id === config.threadId),
    )
    .map((row) => ({
      key: row.harness + ":" + row.thread_id,
      title: row.title || row.label || row.thread_id,
      host: allHosts[row.harness] || row.harness,
    }))
    .filter((row) => (row.title + " " + row.host + " " + row.key).toLocaleLowerCase().includes(needle))
    .map((row) => ({ ...row, hidden: hide.has(row.key) }));
}
// Native messages retain their original payload; strip front desk envelopes only in the transcript.
function frontHistory(page) {
  const rows = [];
  for (const m of page) {
    if (!["user", "assistant"].includes(m.role)) continue;
    let text = displayMessage(m.text ?? m.content, m.role).trim();
    if (m.role === "user") {
      if (text.startsWith("你是 Mesh Harness 的对外组网前台") && text.includes("</routing_ledger>"))
        text = text.slice(text.indexOf("</routing_ledger>") + "</routing_ledger>".length).trimStart();
      if (text.startsWith("<recent_dialogue>") && text.endsWith("</recent_dialogue>")) continue;
      text = text.replace(/\n\n<routing_ledger_delta version="\d+">[\s\S]*?<\/routing_ledger_delta>$/u, "");
      if (
        text.startsWith("manage_network 工具结果（按本轮权限继续") ||
        text === "此会话用于 Mesh Harness 组网前台。请回复就绪。"
      )
        continue;
      const direct =
        /^(?:本机主人指令。|远端来信，)[^\n]*\n你的最终简报将发回直连聊天[^\n]*\n(\{[^\n]*\})\n/u.exec(text);
      if (direct) {
        try {
          const meta = JSON.parse(direct[1]);
          if (meta.channel_id && meta.sender_id) text = text.slice(direct[0].length);
        } catch {
          /* Keep ordinary text. */
        }
      }
    } else if (text.startsWith("{")) {
      try {
        const obj = JSON.parse(text);
        if (obj && Object.keys(obj).length === 1 && typeof obj.manage_network?.action === "string") continue;
      } catch {
        /* Plain text may start with a brace. */
      }
    }
    if (text.trim()) rows.push({ ...m, text: text.trim() });
  }
  return rows;
}
function visibleFrontMessages(history, outbox) {
  const rows = [...history];
  let cursor = 0;
  for (const entry of outbox) {
    const userIndex = history.findIndex(
      (m, i) =>
        i >= cursor &&
        (m.message_number ?? m.seq ?? i + 1) > entry.after &&
        m.role === "user" &&
        m.text === entry.text,
    );
    if (userIndex < 0) rows.push({ role: "user", text: entry.text });
    else cursor = userIndex + 1;
    if (entry.reply) {
      const replyIndex =
        userIndex < 0
          ? -1
          : history.findIndex((m, i) => i >= cursor && m.role === "assistant" && m.text === entry.reply);
      if (replyIndex < 0) rows.push({ role: "assistant", text: entry.reply });
      else cursor = replyIndex + 1;
    }
    if (entry.error) rows.push({ role: "error", text: entry.error });
    if (entry.pending) rows.push({ role: "pending" });
  }
  return rows;
}
const mark = '<img class="sa-mark" src="/icons/mesh.svg" width="30" height="30" alt="">';
function rowHtml(row) {
  if (row.role === "pending")
    return '<div class="thinking" role="status">Super Agent 正在思考<i aria-hidden="true"></i></div>';
  if (row.role === "error") return `<p class="sa-error" role="alert">${esc(row.text)}</p>`;
  if (row.role === "user")
    return `<div class="msg-user"><div class="msg-user-bubble markdown">${renderMarkdown(row.text)}</div></div>`;
  return `<div class="msg-agent"><span class="msg-agent-avatar">${mark}</span><div><div class="msg-agent-head"><b class="msg-agent-name">Super Agent</b></div><div class="msg-agent-body markdown">${renderMarkdown(row.text)}</div></div></div>`;
}
const shell = (back, enabled) =>
  `<header class="chat-head sa-head"><div class="chat-head-left">${back ? '<button type="button" class="icon-btn mobile-back" data-sa-back aria-label="返回列表">‹</button>' : ""}${mark}<h1>Super Agent</h1></div>${enabled ? '<button type="button" class="icon-btn net-more" id="saSettings" title="Super Agent 设置" aria-label="Super Agent 设置" aria-haspopup="dialog">···</button>' : ""}</header>`;
const welcome = (host) =>
  `<div class="sa-welcome"><div class="sa-start">${mark}<h2>启用 Super Agent</h2><p>用本机已有的会话宿主匹配工作会话、联系协作方。无需 API Key。</p><form id="saStart"><label for="saHost">会话宿主</label><select id="saHost">${options(host)}</select><button class="btn btn-primary" id="saEnable" type="submit">启用 Super Agent</button></form></div></div>`;
const chat = `<div class="messages sa-log" id="saLog" aria-label="Super Agent 聊天记录"></div><div class="composer-wrap"><form class="composer" id="saForm"><div class="composer-body"><textarea id="saMessage" name="message" rows="1" aria-label="给 Super Agent 的消息" placeholder="直接吩咐，例如：帮我找 bob 联调登录接口、交接需求或生成一次性口令…"></textarea></div><div class="composer-toolbar"><span class="composer-hint">Shift + Enter 换行</span><button type="submit" class="composer-icon composer-send" aria-label="发送" title="发送" disabled><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 19V5m-6 6 6-6 6 6"/></svg></button></div></form></div>`;

function createSuperAgentView({ workspace, api, getAccess, onConfigChange = () => {}, onBack }) {
  let view,
    dialog,
    timer,
    bound = "",
    draft = "";
  const sessions = new Map();
  const store = createFrontConfig(api, (cfg) => {
    updateScreen();
    onConfigChange(cfg);
  });
  const config = store.getConfig;
  const key = (c) => JSON.stringify([c.harnessId, c.threadId]);
  const find = (selector) => view?.querySelector(selector);
  const showing = (panel) => panel && panel === view && workspace.contains(panel);
  function session(c) {
    const id = key(c);
    if (!sessions.has(id))
      sessions.set(id, { rows: [], outbox: [], before: null, ready: false, loading: false });
    return sessions.get(id);
  }
  function status(text, error = false) {
    const node = find("[data-sa-status]");
    if (node) {
      node.textContent = text;
      node.classList.toggle("sa-error", error);
    }
  }
  function paintLog(placement) {
    const box = find("#saLog");
    if (!box) return;
    const data = session(config()),
      rows = visibleFrontMessages(data.rows, data.outbox);
    const html =
      (data.before != null
        ? '<button type="button" class="btn sa-older" id="saOlder">加载更早消息</button>'
        : "") +
      (rows.map(rowHtml).join("") ||
        `<p class="sa-empty">${data.error ? esc(data.error) : data.ready ? "可以直接说出要协作的事。" : "正在读取对话…"}</p>`);
    if (html === box._rendered) return;
    const prior = box.scrollHeight,
      top = box.scrollTop,
      bottom = prior - top - box.clientHeight < 48;
    box.innerHTML = html;
    box._rendered = html;
    const older = find("#saOlder");
    if (older) older.onclick = () => loadHistory(true);
    if (placement === "older") box.scrollTop = top + box.scrollHeight - prior;
    else if (placement === "bottom" || bottom) box.scrollTop = box.scrollHeight;
  }
  async function loadHistory(older = false) {
    const c = config(),
      data = session(c);
    if (!c.threadId || !c.enabled || data.loading || (older && data.before == null)) return;
    data.loading = true;
    try {
      const query = new URLSearchParams({ harness: c.harnessId, limit: "30" });
      if (older) query.set("before", data.before);
      const res = await api("/api/threads/" + encodeURIComponent(c.threadId) + "/messages?" + query);
      const raw = res.messages ?? [],
        incoming = frontHistory(raw),
        first = raw[0]?.message_number ?? raw[0]?.seq;
      if (older) data.rows = [...incoming, ...data.rows];
      else
        data.rows = [
          ...(first == null ? [] : data.rows.filter((row) => (row.message_number ?? row.seq) < first)),
          ...incoming,
        ];
      if (older || !data.ready) data.before = res.next_before ?? null;
      data.ready = true;
      data.after = Math.max(
        data.after ?? 0,
        res.total_messages ?? raw.at(-1)?.message_number ?? raw.at(-1)?.seq ?? raw.length,
      );
      data.error = "";
      if (
        data.outbox.length &&
        data.outbox.every((e) => !e.pending && !e.error) &&
        visibleFrontMessages(data.rows, data.outbox).length === data.rows.length
      )
        data.outbox = [];
    } catch (error) {
      data.error = error.message;
    } finally {
      data.loading = false;
      if (key(config()) === key(c) && showing(view)) {
        paintLog(older ? "older" : undefined);
        view.syncComposer?.();
      }
    }
  }
  function leave() {
    if (find("#saMessage")) draft = find("#saMessage").value;
    clearInterval(timer);
    dialog?.close();
    dialog = null;
    view = null;
    bound = "";
  }
  function open() {
    leave();
    const panel = workspace.ownerDocument.createElement("section");
    panel.className = "chat-pane sa-pane";
    panel.setAttribute("aria-label", "Super Agent");
    workspace.replaceChildren(panel);
    view = panel;
    updateScreen();
    return store.refresh().catch((error) => {
      if (!showing(panel)) return;
      if (store.ready()) return status(error.message, true);
      panel.innerHTML =
        shell(onBack, false) +
        '<div class="sa-welcome"><div class="sa-start"><p role="alert"></p><button class="btn" type="button">重新读取配置</button></div></div>';
      panel.querySelector("p").textContent = error.message;
      panel.querySelector(".sa-start button").onclick = open;
      panel.querySelector("[data-sa-back]")?.addEventListener("click", onBack);
    });
  }
  function updateScreen() {
    if (!showing(view)) return;
    const c = config(),
      id = JSON.stringify([store.ready(), c.enabled, key(c)]);
    if (id === bound) return;
    clearInterval(timer);
    const reopen = dialog?.open && c.enabled;
    dialog?.close();
    dialog = null;
    bound = id;
    const panel = view;
    panel.innerHTML =
      shell(onBack, store.ready()) +
      '<p class="sa-status" data-sa-status role="status"></p>' +
      (!store.ready() ? '<p class="sa-empty">正在读取配置…</p>' : c.enabled ? chat : welcome(c.harnessId));
    find("[data-sa-back]")?.addEventListener("click", onBack);
    if (!store.ready()) return;
    find("#saSettings").onclick = settings;
    if (!c.enabled) {
      refreshAccess();
      find("#saStart").onsubmit = async (event) => {
        event.preventDefault();
        const button = find("#saEnable");
        if (button.disabled) return;
        button.disabled = true;
        button.textContent = "正在启用…";
        try {
          await store.patchConfig({ enabled: true, harnessId: find("#saHost").value });
        } catch (error) {
          if (showing(panel)) status(error.message, true);
        } finally {
          button.disabled = false;
          button.textContent = "启用 Super Agent";
        }
      };
      return;
    }
    const data = session(c),
      form = find("#saForm"),
      input = find("#saMessage");
    if (!c.threadId) data.ready = true;
    input.value = draft;
    input.oninput = () => {
      draft = input.value;
    };
    const sync = bindComposer(form, () => ({ blocked: data.outbox.some((entry) => entry.pending) }));
    panel.syncComposer = sync;
    form.onsubmit = async (event) => {
      event.preventDefault();
      if (!input.value.trim() || data.outbox.some((e) => e.pending)) return;
      const entry = { text: input.value.trim(), after: data.after ?? 0, pending: true };
      data.outbox.push(entry);
      draft = input.value = "";
      sync();
      paintLog("bottom");
      try {
        const ack = await api(base + "/send", "POST", { message: entry.text });
        entry.reply = String(ack.reply ?? "").trim();
        if (!c.threadId && ack.thread_id) {
          sessions.set(key({ ...c, threadId: ack.thread_id }), data);
          sessions.delete(key(c));
          await store.refresh();
        }
      } catch (error) {
        entry.error = error.message;
      } finally {
        entry.pending = false;
        if (showing(view) && session(config()) === data) {
          view.syncComposer?.();
          paintLog();
          void loadHistory();
        }
      }
    };
    paintLog("bottom");
    void loadHistory();
    timer = setInterval(() => {
      if (!workspace.ownerDocument.hidden) void loadHistory();
    }, 6000);
    if (reopen) settings();
  }
  function refreshAccess() {
    if (!showing(view)) return;
    const html = settingsAccessMarkup(getAccess?.());
    // A host grant is independent of the local Super Agent's on/off switch.
    if (!config().enabled) {
      const button = find("#saSettings");
      if (button) button.hidden = !html;
      if (!html) dialog?.close();
    }
    if (!dialog?.open) return;
    const container = dialog.querySelector("#saAccess");
    if (container._accessMarkup === html) return;
    container._accessMarkup = html;
    container.hidden = !html;
    container.innerHTML = html;
  }
  function settings() {
    if (dialog?.open || !showing(view)) return;
    const d = workspace.ownerDocument.createElement("dialog");
    dialog = d;
    d.id = "saDialog";
    d.className = "sa-dialog";
    d.setAttribute("aria-labelledby", "saDialogTitle");
    d.innerHTML = `<header><h2 id="saDialogTitle">Super Agent 设置</h2><button class="icon-btn" type="button" aria-label="关闭设置" data-sa-close>×</button></header>
      <div class="sa-controls"><label class="sa-setting-line" for="saSettingsHost">会话宿主<select id="saSettingsHost">${options(config().harnessId)}</select></label>
      <p class="sa-route-count"></p><div id="saAccess" hidden></div><section class="sa-private"><h3>隐私会话</h3><p>勾选的会话将从路由目录中隐藏。</p>
      <input type="search" id="saPrivacySearch" placeholder="搜索本机会话" aria-label="搜索本机会话"><div id="saPrivacyList" aria-label="隐私会话"></div></section>
      <div class="sa-setting-line"><button type="button" class="btn" id="saRollover">换新窗</button><button type="button" class="btn" id="saDisable">停用 Super Agent</button></div>
      <p class="sa-feedback" role="status"></p></div>`;
    if (!config().enabled) {
      for (const control of d.querySelectorAll(".sa-setting-line, .sa-route-count")) control.hidden = true;
    }
    view.append(d);
    d.querySelector("[data-sa-close]").onclick = () => d.close();
    d.addEventListener(
      "close",
      () => {
        if (dialog === d) dialog = null;
        d.remove();
      },
      { once: true },
    );
    d.showModal();
    refreshAccess();
    const list = d.querySelector("#saPrivacyList"),
      search = d.querySelector("#saPrivacySearch");
    let directory = null;
    function draw() {
      if (!d.open) return;
      d.querySelector(".sa-route-count").textContent = `路由目录覆盖 ${config().routing_count ?? 0} 个会话`;
      const selected = list.contains(d.ownerDocument.activeElement)
        ? d.ownerDocument.activeElement.value
        : null;
      const choices = privacyChoices(directory || [], config(), search.value);
      list.innerHTML =
        directory === null
          ? "<small>正在读取会话…</small>"
          : choices
              .map(
                (row) =>
                  `<label class="sa-choice"><input type="checkbox" value="${esc(row.key)}" aria-label="${esc(row.title)}"${row.hidden ? " checked" : ""}><span>${esc(row.title)}</span><small>${esc(row.host)}</small></label>`,
              )
              .join("") || "<small>没有匹配的会话</small>";
      if (selected)
        [...list.querySelectorAll("input")]
          .find((input) => input.value === selected)
          ?.focus({ preventScroll: true });
    }
    function feedback(message, error = false) {
      const el = d.querySelector(".sa-feedback");
      el.textContent = message;
      el.classList.toggle("sa-error", error);
    }
    async function save(button, operation, message) {
      if (button.disabled) return;
      button.disabled = true;
      try {
        await operation();
        if (showing(view)) {
          if (dialog && dialog !== d) dialog.querySelector(".sa-feedback").textContent = message;
          else if (dialog === d) feedback(message);
          else status(message);
        }
        void store
          .refresh()
          .then(draw)
          .catch((err) => {
            if (d.open) feedback(err.message, true);
          });
      } catch (err) {
        if (d.open) {
          feedback(err.message, true);
          d.querySelector("#saSettingsHost").value = config().harnessId;
        }
      } finally {
        button.disabled = false;
      }
    }
    d.querySelector("#saSettingsHost").onchange = (event) => {
      const host = event.target;
      return save(host, () => store.patchConfig({ harnessId: host.value }), "已切换宿主");
    };
    d.querySelector("#saDisable").onclick = (event) =>
      save(event.target, () => store.patchConfig({ enabled: false }), "已停用 Super Agent");
    const roll = d.querySelector("#saRollover");
    roll.disabled = !config().threadId;
    roll.onclick = () => {
      feedback("正在准备新窗…");
      return save(roll, store.rollover, "已换新窗");
    };
    search.oninput = draw;
    list.onchange = async (event) => {
      const box = event.target,
        id = box.value,
        checked = box.checked;
      if (!box.matches("input[type=checkbox]")) return;
      await save(
        box,
        () =>
          store.patchConfig((cfg) => {
            const keys = new Set(cfg.privateSessions);
            if (checked) keys.add(id);
            else keys.delete(id);
            return { privateSessions: [...keys] };
          }),
        "隐私设置已保存",
      );
      box.checked = config().privateSessions.includes(id);
    };
    draw();
    void store
      .refresh()
      .then(draw)
      .catch((err) => {
        if (d.open) feedback(err.message, true);
      });
    void (async () => {
      const items = [];
      let offset = 0;
      do {
        const page = await api("/api/threads?limit=100&channel=self&offset=" + offset);
        if (!d.open) return;
        items.push(...page.threads);
        if (page.next_offset == null) break;
        if (!Number.isSafeInteger(page.next_offset) || page.next_offset <= offset)
          throw Error("会话目录分页无效");
        offset = page.next_offset;
      } while (d.open);
      directory = items;
      draw();
    })().catch((err) => {
      if (d.open) {
        list.textContent = "";
        feedback(err.message, true);
      }
    });
  }
  return { open, leave, refreshAccess, getConfig: config, refresh: store.refresh, patchConfig: store.patchConfig };
}

export { createSuperAgentView, createFrontConfig, privacyChoices, frontHistory, visibleFrontMessages };
