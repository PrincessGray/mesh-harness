import { escapeHtml as esc } from "./markdown.mjs";
import { friendRelation } from "./friends.mjs";

function button(action, peer, text) {
  return `<button type="button" class="access-action" data-access-action="${action}" data-peer="${esc(peer)}">${text}</button>`;
}

function expiry(grant) {
  if (!grant.expires_at) return "长期有效";
  const date = new Date(grant.expires_at);
  if (!Number.isFinite(date.getTime())) return "有效期待确认";
  return date.toLocaleString("zh-CN", { dateStyle: "short", timeStyle: "short" }) + " 到期";
}

function grantsFor(peer, access) {
  return {
    sent: access.granted_to?.find(row => row.peer_account_id === peer && row.local_enabled !== false),
    received: access.granted_by?.find(row => row.peer_account_id === peer),
  };
}

function peerRows(peer, { sent, received }, showExpiry) {
  const rows = [];
  if (sent) rows.push(`<div class="access-line"><span class="access-badge">⚠ 已开放完全权限</span>${button("revoke", peer, "立即撤销")}${showExpiry ? `<span class="access-expiry">${expiry(sent)}</span>` : ""}</div>`);
  if (received) rows.push(`<div class="access-line"><span>对方已开放完全权限</span>${button("enter", peer, "进入对方主机")}</div>`);
  return rows.join("");
}

export function directAccessMarkup(peer, access) {
  if (!access?.supported) return "";
  const rows = peerRows(peer, grantsFor(peer, access), false);
  return rows ? `<div class="access-panel access-direct">${rows}</div>` : "";
}

export function contactAccessMarkup(peer, directory, access) {
  if (!access?.supported) return "";
  const grants = grantsFor(peer, access);
  let rows = peerRows(peer, grants, true);
  if (!grants.sent && friendRelation(directory, peer) === "friend") {
    rows = `<div class="access-line"><strong>完全权限模式</strong>${button("grant", peer, "开放完全权限…")}</div>` + rows;
  }
  if (!rows) return '<small class="access-hint">加为好友后可按需开放完全权限</small>';
  return `<div class="access-panel access-contact">${rows}</div>`;
}

export function settingsAccessMarkup(access) {
  if (!access?.supported) return "";
  const sent = (access.granted_to ?? []).filter(row => row.local_enabled !== false);
  const received = access.granted_by ?? [];
  if (!sent.length && !received.length) return "";
  function row(grant, outgoing) {
    const peer = grant.peer_account_id;
    const status = grant.online == null ? "在线状态未知" : grant.online ? "在线" : "离线";
    const actions = outgoing ? button("revoke", peer, "立即撤销")
      : button("enter", peer, "进入主机") + button("decline", peer, "放弃权限");
    return `<div class="access-line"><span class="access-identity"><bdi>${esc(peer)}</bdi><small>${outgoing ? expiry(grant) : status}</small></span>${actions}</div>`;
  }
  return `<section class="access-panel access-settings"><h3 class="access-badge">⚠ 完全权限授权</h3>
    ${sent.length ? `<strong>我已向以下账号开放</strong>${sent.map(item => row(item, true)).join("")}` : ""}
    ${received.length ? `<strong>向我开放的账号</strong>${received.map(item => row(item, false)).join("")}` : ""}</section>`;
}
