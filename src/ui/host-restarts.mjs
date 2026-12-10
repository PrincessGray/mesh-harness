// Keep the local control plane usable even while any one host is restarting.
export function bindHostRestartBanner({$, api, notify}) {
  const banner = $("hostRestartBanner");
  const message = $("hostRestartMessage");
  const restart = $("restartHost");
  const later = $("dismissHostRestart");
  let pending = [];
  let action = null;
  let polling = false;
  let generation = 0;

  function paint() {
    const notice = pending[0];
    banner.hidden = !notice;
    const text = notice
      ? [notice.harness_label, "「" + notice.workspace_name + "」", notice.reason || "重启后即可在桌面端显示"].join(" ")
      : "";
    if (message.textContent !== text) {
      message.textContent = text;
      message.title = text;
    }
    restart.disabled = later.disabled = Boolean(action);
    restart.textContent = action === "restart" ? "正在重启…" : "立即重启";
  }

  async function refresh() {
    if (polling || action) return;
    polling = true;
    const version = generation;
    try {
      const result = await api("/api/host-restarts");
      if (version === generation && Array.isArray(result.pending)) {
        pending = result.pending;
        paint();
      }
    } catch {
      // Retain the last known recommendations until the next successful refresh.
    } finally {
      polling = false;
    }
  }

  async function respond(choice) {
    const notice = pending[0];
    if (!notice || action) return;
    const previous = pending;
    generation++;
    action = choice;
    if (choice === "dismiss") pending = pending.slice(1);
    paint();
    try {
      const path = "/api/host-restarts/" + encodeURIComponent(notice.harness) + "/" + choice;
      const result = await api(path, "POST", {created_at:notice.created_at});
      if (!Array.isArray(result.pending)) throw Error("未收到宿主重启状态，请稍后重试");
      pending = result.pending;
      if (choice === "restart" && result.applied !== false) notify(`已发送 ${notice.harness_label} 重启请求`);
    } catch (error) {
      pending = previous;
      notify(error.message || "操作失败，请重试");
    } finally {
      action = null;
      paint();
    }
  }

  restart.onclick = () => respond("restart");
  later.onclick = () => respond("dismiss");
  return refresh;
}
