import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { spawnSync } from "node:child_process";

const ENGRAM_BIN = "/opt/homebrew/bin/engram";

let engramCalledThisSession = false;
let nudgeCount = 0;
const MAX_NUDGES = 3;

export default function (pi: ExtensionAPI) {
  console.log("[auto-save-session] extension loaded");

  // Track engram calls
  pi.on("tool_execution_end", async (event: any) => {
    if (event?.toolName === "engram_mem_session_summary") {
      engramCalledThisSession = true;
    }
  });

  // Before session ends, if no engram call was made, directly call the engram CLI.
  // Only on quit (exit), not on reload — reload fires session_shutdown
  // but the session continues.
  pi.on("session_shutdown", async (event: any) => {
    if (engramCalledThisSession) {
      console.log("[auto-save-session] engram already called this session — skipping");
      return;
    }

    if (event?.reason !== "quit") {
      console.log("[auto-save-session] session_shutdown reason=" + event?.reason + " — skipping (not exit)");
      return;
    }

    console.log("[auto-save-session] agent stopping without engram call — triggering auto-save");
    nudgeCount = 0;
    await triggerAutoSave();
    process.exit(0);
  });

  async function triggerAutoSave() {
    if (nudgeCount >= MAX_NUDGES) {
      console.log("[auto-save-session] giving up after " + MAX_NUDGES + " nudges");
      return;
    }

    nudgeCount++;
    console.log("[auto-save-session] nudge " + nudgeCount + "/" + MAX_NUDGES);

    // Build a minimal session summary to save via the engram CLI.
    const summary = [
      "## Goal",
      "Auto-saved session summary (session ended without manual engram_mem_session_summary call)",
      "",
      "## Instructions",
      "",
      "## Discoveries",
      "- Session ended via Control-D without engram_mem_session_summary being called",
      "",
      "## Accomplished",
      "- Session auto-saved by auto-save-session extension",
      "",
      "## Next Steps",
      "- Review and expand this summary if needed",
      "",
      "## Relevant Files",
      "- .pi/agent/extensions/auto-save-session/index.ts",
    ].join("\n");

    // Directly call the engram CLI to save the session summary.
    // This avoids the steer message queue issue where the TUI loop
    // is already stopped when session_shutdown fires.
    const result = spawnSync(
      ENGRAM_BIN,
      ["save", "Session ended (auto-save)", summary, "--type", "manual"],
      { encoding: "utf-8", timeout: 10000 },
    );

    if (result.status === 0) {
      console.log("[auto-save-session] engram save succeeded");
      engramCalledThisSession = true;
    } else {
      const stderr = (result.stderr ?? "").trim();
      console.log("[auto-save-session] engram save failed: " + (stderr || result.error));
    }
  }

  // Reset on new session
  pi.on("session_start", async () => {
    engramCalledThisSession = false;
    nudgeCount = 0;
  });
}
