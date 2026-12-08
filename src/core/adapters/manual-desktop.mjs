import { statSync } from "node:fs";
import path from "node:path";
import { openDesktop } from "./codex-create.mjs";

export function manualDesktop(name, executable, website, launch = openDesktop, missingCliHint = "") {
  const installed = () => Boolean(executable && path.isAbsolute(executable) &&
    statSync(executable, { throwIfNoEntry: false })?.isFile());
  function unavailable() {
    const detail = missingCliHint || `${name} has no verified delivery transport. Open the client and send manually.`;
    throw Object.assign(Error(detail), {
      code: "TRANSPORT_UNAVAILABLE",
      ...(missingCliHint && { install_hint: missingCliHint, on_demand: true }),
    });
  }
  return {
    name, isAvailable: installed, transportOnline: () => false, send: unavailable,
    getTurnStatus: ({ turnId } = {}) => turnId ? null : { turns: [] },
    pendingReturns: () => [],
    async createThread({ message, open_desktop = false } = {}) {
      if (typeof message !== "string" || !message.trim()) throw Error("Missing first message");
      if (typeof open_desktop !== "boolean") throw Error("Invalid open_desktop");
      const local = installed();
      if (open_desktop) await launch(local ? executable : website);
      return { harness: name, status: "manual_required", delivered: false,
        desktop: { opened: open_desktop, target: local ? "application" : "product_page", website },
        ...(missingCliHint && { install_hint: missingCliHint, on_demand: true }),
        next_step: "Open the client, create the conversation, and enter the first message." };
    }
  };
}
