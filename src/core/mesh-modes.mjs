export const SEND_MODES = Object.freeze(["task", "chat", "cowork", "handoff"]);

export const COWORK_NOTICE = "[cowork 协作模式] 你的本地输出仅对本机用户可见，不会自动转发；如需回复对方，请显式调用 send_message";

export function deliveryPolicy({ mode = "task", wake, wait, wake_on_return } = {}) {
  if (!SEND_MODES.includes(mode)) throw Error("Unknown send mode: " + mode);
  for (const [name, value] of Object.entries({ wake, wait, wake_on_return })) {
    if (value !== undefined && typeof value !== "boolean") throw Error(name + " 必须是布尔值");
  }
  if (wake === false && wait === true) throw Error("wait=true 不能与 wake=false 同时使用：静默投递不会产生模型回复");
  wake ??= mode !== "handoff" || wait === true;
  wait ??= wake && mode === "chat";
  // Explicitly asynchronous chats retain their existing return path.
  return { mode, wake, wait, wake_on_return: wake && !wait && (wake_on_return ?? (mode === "task" || mode === "chat")) };
}
