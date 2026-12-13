import {escapeHtml as esc} from "./markdown.mjs";

const empty = () => ({supported:false, granted_to:[], granted_by:[]});
const live = row => row?.peer_account_id && (row.expires_at == null || Date.parse(row.expires_at) > Date.now());
const stale = () => new DOMException("已切换主机或账号", "AbortError");

export function effectiveGrants(data) {
  if (data?.supported !== true) return empty();
  return {
    supported:true,
    granted_to:data.granted_to.filter(row => row.local_enabled === true && live(row)),
    granted_by:data.granted_by.filter(live),
  };
}

// Grants and host selection are deliberately memory-only. Invalidate both pending
// reads and their results on every account/host switch, including A → B → A.
export function createAccess({api, changed, switched, notify}) {
  let state = empty(), enabled = false, revision = 0, expiry;
  let host = "", session = new AbortController(), account = new AbortController();
  const changing = new Set();
  const received = peer => state.granted_by.find(row => row.peer_account_id === peer && live(row));

  function choose(peer) {
    if (peer) {
      const grant = received(peer);
      if (!grant) throw Error("未获得该主机的完全权限");
      if (grant.online === false) throw Error("对方主机当前离线，请稍后再试");
    }
    if (peer === host) return;
    session.abort();
    session = new AbortController();
    host = peer;
    switched(host);
  }

  function publish(next, reason) {
    clearTimeout(expiry);
    state = effectiveGrants(next);
    if (host && !received(host)) {
      choose("");
      if (reason) notify(reason);
    }
    const times = [...state.granted_to, ...state.granted_by].filter(row => row.expires_at)
      .map(row => Date.parse(row.expires_at));
    if (times.length) expiry = setTimeout(() => {
      publish(state, "完全权限已到期，已返回本机");
    }, Math.min(2147483647, Math.max(1, Math.min(...times) - Date.now())));
    changed(state);
  }

  function reset() {
    account.abort();
    account = new AbortController();
    revision++;
    enabled = false;
    changing.clear();
    publish(empty());
  }

  async function refresh() {
    if (!enabled) return;
    const ticket = ++revision;
    try {
      const next = await api("/api/full-access","GET",undefined,account.signal);
      if (ticket === revision) publish(next, "对方已撤销完全权限，已返回本机");
    } catch (error) {
      if (ticket !== revision) return;
      if ([401,403,404].includes(error.status)) publish(empty(), "授权已失效，已返回本机");
      // Keep the revocation controls accessible during transient outages.
    }
  }

  function configure(config) {
    enabled = config?.capabilities?.full_access === true;
    if (!enabled) return reset();
    if (!state.supported && config.fullAccessPeers?.length) {
      publish({supported:true, granted_by:[], granted_to:config.fullAccessPeers.map(row => ({...row, local_enabled:true}))});
    }
    return refresh();
  }

  async function change(action, peer, body) {
    if (!state.supported || !peer || !["grant","revoke","decline"].includes(action)) throw Error("完全权限功能不可用");
    if (action === "grant" && body?.confirm !== true) throw Error("请先确认完全权限风险");
    if (changing.has(peer)) throw Error("该账号的授权正在更新");
    const {signal} = account;
    const direction = action === "decline" ? "granted_by" : "granted_to";
    const url = "/api/full-access/" + encodeURIComponent(peer) + (action === "decline" ? "?direction=received" : "");
    changing.add(peer);
    try {
      const grant = await api(url,action === "grant" ? "POST" : "DELETE",body,signal);
      if (signal.aborted) throw stale();
      const rows = state[direction].filter(row => row.peer_account_id !== peer);
      if (action === "grant" && grant.peer_account_id === peer) rows.push(grant);
      publish({...state,[direction]:rows});
    } finally {
      if (!signal.aborted) {
        changing.delete(peer);
        void refresh();
      }
    }
  }

  async function rpc(peer, path, method = "GET", body, signal = session.signal) {
    if (!peer || peer !== host || signal !== session.signal || signal.aborted) throw stale();
    if (!received(peer)) {
      publish(state, "完全权限已到期，已返回本机");
      throw stale();
    }
    try {
      const result = await api("/api/remote/" + encodeURIComponent(peer) + path, method, body, signal);
      if (signal.aborted || !received(peer)) throw stale();
      return result;
    } catch (error) {
      if (signal.aborted) throw stale();
      if (error.status === 403) {
        publish({...state, granted_by:state.granted_by.filter(row => row.peer_account_id !== peer)},
          "完全权限已撤销或会话不再可访问，已返回本机");
        void refresh();
      } else if (error.status === 503) {
        choose("");
        notify("对方主机当前离线，已返回本机");
        void refresh();
      }
      throw error;
    }
  }
  return {get state(){return state;}, get host(){return host;}, get signal(){return session.signal;},
    reset, configure, refresh, change, choose, rpc};
}

export function hostPickerMarkup(grants, selected) {
  if (!grants.length) return "";
  return '<button type="button" data-host="" aria-pressed="'+(!selected)+'">本机</button>' +
    grants.map(({peer_account_id:peer,online}) => {
      const title = esc(peer) + ' 的主机';
      const status = online === true ? "在线" : online === false ? "离线" : "状态未知";
      return '<button type="button" data-host="'+esc(peer)+'" aria-pressed="'+(selected === peer)+
        '" title="'+title+' · '+status+'"><i class="'+(online ? 'online' : '')+
        '" aria-hidden="true"></i><span>'+title+'</span><span class="sr-only">'+status+'</span></button>';
    }).join("");
}

export function hostBannerMarkup(peer, create = false) {
  if (!peer) return "";
  return '<strong>正在操作 '+esc(peer)+' 的主机（完全权限）</strong><div>' +
    '<button type="button" data-host="">返回本机</button>' +
    '<button type="button" data-access-action="decline" data-peer="'+esc(peer)+'">放弃权限</button></div>' +
    (create ? '<button type="button" id="newRemoteThread">＋ 新建远程会话</button>' : "");
}
