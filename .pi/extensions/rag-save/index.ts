import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { execSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const RAG_DIR = process.env.RAG_DIR || join(process.env.HOME || "", "repos", "local-rag");
const RAG_MAIN = join(RAG_DIR, "main.py");
const SESSION_DIR = join(process.env.HOME || "", ".rag_sessions");

function saveSession(sessionId: string, userText: string, assistantText: string): void {
  if (!existsSync(RAG_MAIN)) return;

  try {
    mkdirSync(SESSION_DIR, { recursive: true });
    const sessionFile = join(SESSION_DIR, `${sessionId}.txt`);

    // Only save if file doesn't already exist (avoid duplicate ingests)
    if (existsSync(sessionFile)) return;

    const content = `Session: ${sessionId}\nUser: ${userText}\nAssistant: ${assistantText}\n`;
    writeFileSync(sessionFile, content, "utf-8");

    // Ingest into RAG
    execSync(
      `cd '${RAG_DIR}' && python3 main.py --ingest '${sessionFile}'`,
      { timeout: 60000, encoding: "utf-8" }
    );
  } catch (e) {
    // Non-fatal — RAG save is best-effort
  }
}

export default function (pi: ExtensionAPI) {
  // Save after each assistant message is generated
  pi.on("after_agent_response", async (event, ctx) => {
    const opts: any = (event as any).systemPromptOptions ?? {};
    const lc = opts.littleCoder ?? {};
    const ragSaveEnabled: boolean = lc.ragSaveEnabled ?? true;
    if (!ragSaveEnabled) return;
    if (lc.isSubtask) return;

    const sessionId = (event as any).sessionId ?? "unknown";
    const userText = event.userText ?? "";
    const assistantText = event.assistantText ?? "";

    // Only save if there's actual assistant output (not just tool calls)
    if (assistantText && assistantText.length > 20) {
      saveSession(sessionId, userText, assistantText);
    }
  });
}
