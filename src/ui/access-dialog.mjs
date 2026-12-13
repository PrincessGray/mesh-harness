import {escapeHtml as esc} from "./markdown.mjs";

const durations = new Map([
  ["3600", "1 小时"],
  ["86400", "24 小时（推荐）"],
  ["604800", "7 天"],
  ["null", "长期（直到手动撤销）"],
]);
const hosts = new Map([
  ["codex", "Codex"],
  ["antigravity", "Antigravity"],
  ["deepseek", "DeepSeek (DSH)"],
  ["doubao", "豆包"],
]);

export function grantRequest(peer, acknowledged, account, ttl) {
  if (!peer || acknowledged !== true || account !== peer || !durations.has(ttl)) return null;
  return {confirm:true, ttl_sec:ttl === "null" ? null : Number(ttl)};
}

export function remoteCreateRequest(harness, message) {
  if (!hosts.has(harness) || typeof message !== "string" || !message.trim()) return null;
  return {harness, message};
}

function options(rows, selected) {
  return Array.from(rows, ([value, label]) =>
    `<option value="${value}"${selected === value ? " selected" : ""}>${label}</option>`).join("");
}

function showDialog({id, title, content, action, progress, errorId, submitId, request, submit, danger = false}) {
  const existing = document.querySelector(".access-dialog[open]");
  if (existing) return existing;
  const trigger = document.activeElement;
  const dialog = document.createElement("dialog");
  dialog.id = id;
  dialog.className = danger ? "access-dialog access-risk" : "access-dialog";
  dialog.setAttribute("aria-labelledby", id + "Title");
  if (danger) dialog.setAttribute("role", "alertdialog");
  dialog.innerHTML = `<form autocomplete="off">
    <header>
      <h2 id="${id}Title">${title}</h2>
      <button type="button" class="icon-btn" data-close aria-label="关闭"${danger ? " autofocus" : ""}>×</button>
    </header>
    ${content}
    <p role="alert" id="${errorId}"></p>
    <footer>
      <button type="button" class="btn" data-close>取消</button>
      <button type="submit" class="btn btn-primary" id="${submitId}" disabled>${action}</button>
    </footer>
  </form>`;
  const form = dialog.querySelector("form");
  const error = form.querySelector('[role="alert"]');
  const button = form.querySelector('[type="submit"]');
  let busy = false;
  function sync() {
    button.disabled = busy || !request(form.elements);
  }
  function setBusy(value) {
    busy = value;
    form.setAttribute("aria-busy", String(busy));
    for (const control of form.elements) control.disabled = busy;
    button.textContent = busy ? progress : action;
    sync();
  }
  form.addEventListener("input", sync);
  form.addEventListener("change", sync);
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (busy || !dialog.open) return;
    // Rebuild the payload here too. A synthetic submit must pass the same checks.
    const body = request(form.elements);
    if (!body) return;
    error.textContent = "";
    setBusy(true);
    try {
      await submit(body);
      dialog.close();
    } catch (err) {
      if (!dialog.open) return;
      setBusy(false);
      error.textContent = err?.message || "操作未完成，请重试。";
      button.focus();
    }
  });
  for (const cancel of form.querySelectorAll("[data-close]")) cancel.onclick = () => dialog.close();
  dialog.addEventListener("cancel", event => {
    if (busy) event.preventDefault();
  });
  dialog.addEventListener("close", () => {
    dialog.remove();
    if (trigger?.isConnected && document.activeElement === document.body) trigger.focus({preventScroll:true});
  }, {once:true});
  document.body.append(dialog);
  dialog.showModal();
  return dialog;
}

export function showGrantDialog(peer, submit) {
  const name = `<bdi>${esc(peer)}</bdi>`;
  return showDialog({
    id:"accessDialog", title:`<span aria-hidden="true">⚠</span> 向 ${name} 开放完全权限模式`,
    danger:true, action:"确认开放完全权限", progress:"正在开放…", errorId:"accessError", submitId:"accessConfirm",
    content:`<ul class="access-risks">
      <li>对方和对方的 Agent 可通过 4321 客户端浏览、读取你本机全部 5 个 Harness 的非隐私会话记录。</li>
      <li>对方可向任意非隐私会话发消息、派活、新建会话，还可通过你的 Super Agent 执行组网操作。</li>
      <li>你勾选的隐私会话、.env 和密钥等敏感文件仍受保护。<strong>请仅向自己的另一台设备或完全信任的核心搭档开放。</strong></li>
      <li>你可随时在本机一键撤销，立即生效。</li>
    </ul>
    <label class="access-duration" for="accessTtl">有效期
      <select id="accessTtl">${options(durations,"86400")}</select>
    </label>
    <label class="access-ack" for="accessRisk">
      <input type="checkbox" id="accessRisk" required>
      <span>我已了解风险，确认信任 ${name}</span>
    </label>
    <label class="access-field" for="accessPeer">
      <span>请输入对方账号 <strong>${name}</strong> 以确认</span>
      <input id="accessPeer" type="text" autocomplete="off" autocapitalize="off" spellcheck="false" required>
    </label>`,
    request:fields => grantRequest(peer,fields.accessRisk.checked,fields.accessPeer.value,fields.accessTtl.value),
    submit,
  });
}

export function showRemoteCreateDialog(peer, submit) {
  return showDialog({
    id:"remoteCreateDialog", title:"新建远程会话", action:"创建并发送", progress:"正在创建…",
    errorId:"remoteCreateError", submitId:"remoteCreateSubmit",
    content:`<div class="access-remote-target">将在 <strong><bdi>${esc(peer)}</bdi> 的主机</strong> 上创建会话</div>
    <label class="access-field" for="remoteHarness">宿主
      <select id="remoteHarness">${options(hosts,"codex")}</select>
    </label>
    <label class="access-field" for="remoteMessage">首条消息
      <textarea id="remoteMessage" rows="5" placeholder="输入任务或问题，仅支持文本" required autofocus></textarea>
    </label>`,
    request:fields => remoteCreateRequest(fields.remoteHarness.value,fields.remoteMessage.value),
    submit,
  });
}
