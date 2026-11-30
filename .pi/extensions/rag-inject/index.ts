import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { execSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { injectionResult } from "../_shared/inject";

const RAG_DIR = process.env.RAG_DIR || join(process.env.HOME || "", "repos", "local-rag");
const RAG_DB = join(RAG_DIR, "my_knowledge_db");
const RAG_MAIN = join(RAG_DIR, "main.py");

function queryRAG(prompt: string): string {
  if (!existsSync(RAG_DB) || !existsSync(RAG_MAIN)) {
    return "";
  }
  try {
    const escaped = prompt.replace(/'/g, "'\\''");
    const result = execSync(
      `cd '${RAG_DIR}' && python3 main.py --query '${escaped}'`,
      { timeout: 30000, encoding: "utf-8" }
    );

    // Extract the response between the --- RESPONSE --- markers
    const match = result.match(/--- RESPONSE ---\n([\s\S]*?)\n-----------------/);
    if (match) {
      const response = match[1].trim();
      // Only inject if the RAG found something meaningful
      if (response && !response.includes("I don't know") && response.length > 5) {
        return response;
      }
    }
    return "";
  } catch {
    return "";
  }
}

export default function (pi: ExtensionAPI) {
  pi.on("before_agent_start", async (event, ctx) => {
    const opts: any = (event as any).systemPromptOptions ?? {};
    const lc = opts.littleCoder ?? {};
    const budget: number = lc.ragTokenBudget ?? 1000;
    if (budget <= 0) return;
    if (lc.isSubtask) return;

    const prompt = event.userText ?? "";
    if (!prompt || prompt.length < 10) return;

    const ragContext = queryRAG(prompt);
    if (!ragContext) return;

    // Check token budget
    const ragTokens = Math.ceil(ragContext.length / 3.5);
    if (ragTokens > budget) return;

    return injectionResult("lc-rag", ragContext, event.systemPrompt ?? "");
  });
}
