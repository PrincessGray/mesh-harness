import { setTimeout as delay } from "node:timers/promises";

export async function waitForTurn(read, {wait, timeoutSec, pollMs = 250, onSubmitted, pending}) {
  const deadline = Date.now() + Math.min(3600, Math.max(1, Number(timeoutSec) || 900)) * 1000;
  for (;;) {
    const turn = read();
    if (onSubmitted) { onSubmitted(turn); onSubmitted = null; }
    if (!wait || !pending.includes(turn.status)) return turn;
    const remaining = deadline - Date.now();
    if (remaining <= 0) return {...turn, wait_timed_out:true};
    await delay(Math.min(pollMs, remaining));
  }
}
