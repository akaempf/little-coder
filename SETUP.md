# Local LLM + little-coder Stack

## Tool Usage Rules
- **Stop immediately** when a tool returns an empty result or error — do NOT retry the same tool with the same arguments. Switch to a different approach (different tool, different path, different query).

## Hardware

- **Mac**: Apple M4 Max, 36GB unified memory, 32-core GPU (Metal 4)
- **CPU**: 10 performance + 4 efficiency cores
- **GPU memory budget**: ~30GB recommendedMaxWorkingSetSize (Metal)

## llama.cpp

### Installation

Built from source (tag `b9174`):

- **Version**: `b9174` (downgraded from `b9190` due to `ggml-org/llama.cpp#23206` prompt cache crash — `seq_rm` crash triggered by Metal GPU eviction after idle)
- **Minimum required**: `b9174` (gated_delta_net support added ~b8500-8800)
- **Binary**: `~/repos/llama.cpp/build/bin/llama-server`

### Runtime Configuration

llama-server runs on port **11434**, bound to **`127.0.0.1` only** (IPv4). Clients must therefore use `http://127.0.0.1:11434/v1`, **not** `http://localhost:11434/v1` — `localhost` resolves to `::1` first on macOS and the server does not listen on IPv6 (`http://[::1]:11434` → connection refused). Node and Bun happen to paper over this via happy-eyeballs, but the dependency is unnecessary.

Flags are **model-dependent** — the two launch scripts differ. Current default is the Qwen3.6 MoE stack (`~/bin/start-qwen36-moe.sh`, ctx 131072, reasoning **off**):

```bash
llama-server \
  --model ~/.llama/models/Qwen3.8-27B-Uncensored-HauhauCS-Aggressive-Q4_K_P.gguf \
  --alias qwen3.8-27b-uncensored-mtp-q4 \
  --port 11434 \
  --host 127.0.0.1 \
  -ngl 99 \                    # all layers on GPU
  --flash-attn on \            # flash attention enabled
  --cache-type-k q4_0 \        # quantized KV cache (saves ~4x VRAM)
  --cache-type-v q4_0 \
  --ctx-size 65536 \           # dense 27B: 131K does not fit in 36GB with headroom
  --batch-size 2048 \
  --ubatch-size 2048 \
  --threads 14 \
  --chat-template-file ~/.llama/templates/qwen36-uncensored-no-think.jinja \
  --poll 0 \
  --poll-batch 0 \
  --load-mode mmap+mlock \
  --metrics \
  --numa distribute \
  --parallel 1 \               # single slot: concurrent requests queue, they do not fail
  --spec-type draft-mtp \      # MTP speculative decoding
  --reasoning off \
  --temp 0.4 \
  --top-p 0.95 \
  --top-k 20 \
  --min-p 0.05
```

`--alias` and `--chat-template-file` are **not optional** — see the Qwen3.8 section for the failure each one causes when absent.

> **Flag compatibility fix (2026-10-07)**: the pinned llama-server build rejects three legacy flags — `--defrag-thold` (deprecated warning), `--mirostat-ta` (invalid arg → hard crash), and `--cache-split` (unknown arg → hard crash). Removed `--defrag-thold` + `--cache-split` from all `~/bin/start-*.sh` scripts and corrected `--mirostat-ta` → `--mirostat-ent` in `start-qwen36-moe.sh`. Symptom was `llama-server crashed` immediately at launch with `error: invalid argument: --mirostat-ta` in `/tmp/llama-server.log`. All flags cross-checked against `llama-server --help`.
>
> **`--prio` / `--prio-batch` removed (2026-10-12)**: these were silent no-ops on macOS. `--prio 2` (process level) calls `setpriority(PRIO_PROCESS, 0, -10)` which requires root (EPERM for a normal user); `--prio-batch 1` (thread level) uses `pthread_setschedparam` with SCHED_FIFO, which macOS also only permits to root. Both logged `failed to set process priority 2 : Permission denied (13)` at startup and did nothing. Removed from `start-qwen38-27b.sh` and `start-qwen36-moe.sh` to eliminate the startup warning and the false impression that a scheduling boost was active. Zero performance change — the flags were never effective.
>
> **Same-day ctx fix**: `start-qwen36-moe.sh` had drifted to `--parallel 4`, which divides `--ctx-size 131072` into **4 slots × 32768** — `/props` and every slot reported `n_ctx: 32768`, so lc/oc (which declare 131072 in models.json / opencode configs) budgeted 131k against a server that hard-rejected past 32k. Reverted to `--parallel 1` (single slot = full 131072 per sequence; concurrent requests queue, they do not fail), matching what this doc already specified. Verified: `/props n_ctx: 131072`, 1 slot × 131072, clean completion. **Never raise `--parallel` above 1 here without also re-checking what lc/oc advertise — slots divide ctx.**
>
> **Default + port-hardening fix (2026-10-12)**: aligned the Qwen3.8 role across every launcher. `~/bin/lc` now defaults `MODEL="qwen3.8-27b-uncensored-mtp-q4"` (was `qwen3.6-35b-a3b-uncensored`); `~/bin/oc-local` `TARGET_MODEL` → `qwen3.8-27b-uncensored-mtp-q4`; `~/.config/little-coder/agent/settings.json` `defaultModel` and all five `agent.*.model` entries in `~/.config/opencode-local-uncensored/opencode.json` → `llamacpp/qwen3.8-27b-uncensored-mtp-q4`. Previously a bare `lc` defaulted to qwen3.6, so running it **switched the live qwen3.8 server away to qwen3.6** — the exact switch that tripped the bind race below. **Port race fix**: a model switch could die with `E srv start: couldn't bind HTTP server socket, hostname: 127.0.0.1, port: 11434` because `kill_port()`'s `lsof -sTCP:LISTEN` check reported the port free while the kernel was still tearing the old listener down. Added `port_bindable()` (a real `bind()` probe with no `SO_REUSEADDR`, mirroring llama-server) and made `kill_port()` wait on it (30s cap) in **both** `start-qwen36-moe.sh` and `start-qwen38-27b.sh`; `start-qwen38-27b.sh` also gained the `kill_port "$PORT"` pre-launch guard it previously lacked. Verified: qwen3.8 → qwen3.6 → qwen3.8 switches plus a system-message chat all clean, zero `couldn't bind` lines.
>
> **Default reverted to Qwen3.6 MoE (2026-10-12, later that day)**: user switched the default back to the fast MoE for daily agentic use. `~/bin/lc` `MODEL="qwen3.6-35b-a3b-uncensored"` (bare `lc` = MoE; `--dense` / `--qwen38` select qwen3.8); `~/bin/oc-local` `TARGET_MODEL="qwen3.6-35b-a3b-uncensored"` (new `--qwen38` flag selects qwen3.8); `~/.config/little-coder/agent/settings.json` `defaultModel` and all `agent.*.model` entries in both `opencode-local` and `opencode-local-uncensored` configs → `llamacpp/qwen3.6-35b-a3b-uncensored`. Qwen3.8 remains the secondary/quality option (`lc --dense`, `oc-local --qwen38`).

The Qwen3.6-35B-A3B MoE path (`~/bin/start-qwen36-moe.sh`) instead uses `--ctx-size 131072 --ubatch-size 4096 --threads 10 --threads-batch 4 --reasoning off --no-warmup`, and likewise passes `--alias` + `--chat-template-file`.

### Metal Residency Sets & Keepalive

llama.cpp uses Metal residency sets. Both opencode-local's `keepalive.ts` plugin and little-coder's `perf-status` extension send **ACTIVE pings** (1-token completion requests every 30s) for 10 minutes after last activity, and both reset the idle timer on successful ping so the keepalive persists indefinitely while pings succeed.

**2026-10-21 fix:** The installed `perf-status` extension at `~/.pi/agent/extensions/perf-status/index.ts` was out of sync — it was missing the `resetIdleTimeout()` call inside `keepaliveTick()`, causing the idle timer to fire even while pings were succeeding, resulting in weights staying resident in Metal indefinitely. Fixed by syncing the repo version. Always verify `~/.pi/agent/extensions/perf-status/index.ts` matches `little-coder-extensions/global/perf-status/index.ts` after updates.

- **Keepalive active**: Status shows `keepalive ✓`. Active pings prevent Metal from evicting weights.
- **Eviction timeline**: 
  - 0-10 min: Active pings every 30s.
  - 10 min: Pings stop. Metal begins its native ~3 min idle timer.
  - 13 min: Metal evicts model weights (32GB → ~20GB). Status shows `keepalive idle`.
- **Latency**: First prompt after eviction takes ~10-15s to page model back into VRAM.

### Models

| **qwen3.8-27b-uncensored-mtp** | **24GB** | **16384** | **Dense 27B + embedded MTP (NextN), HauhauCS Aggressive uncensored, Q6_K_P.** Higher per-token quality than MoE. Launch: `~/bin/start-qwen38-27b.sh start` |
### Qwen3.6-27B-Fable-Fusion-711 (Dense) — Higher-Quality Alternative, Not Default (added 2026-07-29, reverted from default same day)

- **GGUF source**: `~/.llama/models/Qwen3.6-27B-Fable-Fusion-711-Q6_K.gguf` (22GB, from `DavidAU/Qwen3.6-27B-Fable-Fusion-711-Uncensored-Heretic-NM-DAU-NEO-MAX-MTP-GGUF`)
- **Why not default**: measured **~8-14 tok/s** vs the MoE default's 61-63 tok/s — a dense 27B model reads its full weight set every token (vs MoE's ~3B active/token), so it's fundamentally memory-bandwidth-bound on this hardware (`546GB/s ÷ 22GB ≈ 25 tok/s` theoretical ceiling). Too slow for interactive multi-turn agentic coding loops. Reverted to the HauhauCS MoE default same day it was installed, after live-testing confirmed the throughput gap.
- **Architecture**: Dense 27B (not MoE — all params active per token). Hybrid layout: 16 × (3 × (Gated DeltaNet → FFN) → 1 × (Gated Attention → FFN)) — same hybrid family as Qwen3.6-35B-A3B, just dense instead of MoE.
- **Decensoring**: Heretic v1.2.0+custom, Arbitrary-Rank Ablation (ARA) method. KL divergence 0.0469 vs base. Refusals: 4/100 (vs 99/100 base). Verified live: complied with a lockpicking-technique request with zero moralizing/refusal.
- **Quant choice**: Q6_K (22GB) selected over Q4_K_M (17GB)/Q5_K_M (19GB)/Q8_0 (28GB) — best quality/headroom tradeoff on 36GB unified memory; Q8_0 leaves too little room for KV cache + OS overhead under the ~30GB Metal budget.
- **MTP NOT used**: this repo also ships "MTP" (multi-token prediction) quants, but our pinned llama-server build (`b9174`) does not support `draft-mtp` spec-type (landed in upstream PR #22673, not yet in our pinned commit — see MTP evaluation notes below). Using an MTP-tagged GGUF on this build would just carry unused extra tensors. Downloaded the **regular** (non-MTP) Q6_K quant instead.
- **Start script**: `~/bin/start-qwen36-moe.sh --fable-fusion start` (not the no-flag default anymore)
- **Launch**: `lc --fable-fusion` / `oc-local --fable-fusion` (explicit — no longer the default)
- **Server flags** (measured/tuned, differs from the MoE recipe): `--flash-attn on --cache-type-k q4_0 --cache-type-v q4_0 --ctx-size 65536 --batch-size 2048 --ubatch-size 2048 --threads 14 --numa distribute --parallel 1 --no-warmup --reasoning off`. No `--jinja` / `--chat-template-file` override — built-in template formatter handles this model's standard Qwen3-style chat template correctly (same reasoning as the standard qwen3.6-35b-a3b setup).
  - **`--ctx-size` capped at 65536** (not 131072): at ctx 131072 the dense FFN compute buffers reliably trigger Metal OOM (`kIOGPUCommandBufferCallbackErrorOutOfMemory`), even with reduced `--ubatch-size`. 65536 is the largest context confirmed stable.
  - **`--ubatch-size 2048`** (not 4096 like the MoE model): dense FFN (every token, full 17408 intermediate dim) needs a much larger compute scratch buffer per batch element than MoE's per-expert buffers at the same ubatch — 4096 OOMs immediately on load.
  - **`--cache-ram 0`**: (removed 2026-08-28 — redundant, 0 disables RAM caching by default)
  - **`--threads 14`** (all P+E cores, not 10 P-cores-only like the MoE tuning): measured faster for this model.
- **Measured throughput** (M4 Max, Q6_K, ctx 65536): **~8-14 tok/s** decode, ~40-60 tok/s prefill. This is **memory-bandwidth-bound, not a misconfiguration**: dense 27B reads its full ~22GB weight set every token (vs MoE's ~3B active/token), so theoretical ceiling is `546GB/s ÷ 22GB ≈ 25 tok/s`; measured throughput sits at roughly half that in real multi-sentence generations. Do not expect MoE-like 60+ tok/s from this model — it is a fundamentally different (dense) architecture, chosen for quality/uncensored-ness over speed when explicitly invoked.
- **Verified working** (live tests, 2026-07-29): correct generation, correct tool-calling (proper `tool_calls` JSON, no XML fallback), correct code generation, multi-turn stability (no crashes across sequential requests).

### Qwen3.8-27B (Dense + MTP) — **SECONDARY** (was DEFAULT; demoted 2026-10-12 in favor of Qwen3.6 MoE for speed)

- **GGUF source**: `~/.llama/models/Qwen3.8-27B-Uncensored-HauhauCS-Aggressive-Q4_K_P.gguf` (17GB, HauhauCS uncensored aggressive finetune) + `mmproj-Qwen3.8-27B-Uncensored-HauhauCS-Aggressive-BF16.gguf` (vision). Q6_K_P variant also present (24GB).
- **Architecture**: Dense 27B (not MoE — all params active per token). Hybrid Gated DeltaNet + Attention with MTP (multi-token prediction). The NextN head is in the GGUF; draft acceptance ~0.87.
- **Why secondary**: ~13 tok/s effective (dense, memory-bandwidth-bound) vs the MoE default's 61-63 tok/s. Higher per-token quality; use when quality matters more than speed.
- **Context window**: 65536 for q4 (16K for q6). At 131K, dense 27B + KV cache pushes 36GB M4 Max to ~35GB used with only 174MB free — too tight. At 65K: ~29GB used, ~7GB headroom.
- **Start script**: `~/bin/start-qwen38-27b.sh` (`q4` | `q6` × `start|stop|restart|status` [ctx_size]).
- **Launch**: `lc --dense` (or `lc --qwen38`) / `oc-local --qwen38` (switches the live server to qwen3.8).
- **Switch back to default**: `lc` / `oc-local` (Qwen3.6-35B-A3B Uncensored MoE, 61-63 tok/s, 131K context).
- **llama.cpp requirement**: build 1544+ (commit 0e1d9185 or later). Older builds lack SSM/DeltaNet tensor support (`ssm_conv1d.weight`).
- **Server flags** (from `start-qwen38-27b.sh`): `--flash-attn on --cache-type-k q4_0 --cache-type-v q4_0 --ctx-size 65536 --batch-size 2048 --ubatch-size 2048 --threads 14 --numa distribute --parallel 1 -ngl 99 --temp 0.4 --top-p 0.95 --top-k 20 --min-p 0.05 --spec-type draft-mtp --reasoning off --mmproj <vision>`.
- **Reasoning is OFF for Qwen3.8** (`--reasoning off`, aligned with the Qwen3.6 MoE path) — see [[Thinking Suppression]] for the full four-layer suppression stack. The chat template keys off `enable_thinking`, so it stays consistent with the flag.

#### ⚠ Two flags this script MUST pass (added 2026-10-02)

1. **`--chat-template-file ~/.llama/templates/qwen36-uncensored-no-think.jinja`** — **REQUIRED.** Without it llama-server uses the GGUF's built-in Qwen3 template, whose `raise_exception('System message must be at the beginning')` guard (line 106) rejects any request not leading with a system message. Agent traffic (opencode / pi / little-coder) injects system messages mid-conversation, so requests fail with **HTTP 500 `Jinja Exception: System message must be at the beginning.`** — which surfaces to the user as "not connecting". The patched template drops that guard and keys off `enable_thinking`, so it stays consistent with `--reasoning off`. This mirrors what `start-qwen36-moe.sh` has always done for the HauhauCS uncensored variant.
2. **`--alias "$MODEL_ALIAS"`** — makes `/v1/models` report the short id (`qwen3.8-27b-uncensored-mtp-q4`) instead of the full GGUF path, keeping models.json, the llama-cpp-provider probe, and pi's model lookup in agreement. `MODEL_ALIAS` is captured **before** the optional `-ctx<NNN>` suffix is appended to `MODEL_NAME`, so the alias always matches the ids registered in the client configs.

> **Diagnostic note**: llama-server's HTTP layer **ignores an unmatched `model` field** — posting `{"model":"anything"}` returns 200. So a raw `curl` smoke test PASSES even when the model id is wrong, and it also passes for user-only messages that avoid the system-message guard. Never treat a 200 from `/v1/chat/completions` as proof the agent clients work: diff the client's requested id against `/v1/models` `data[].id`, and test a request that actually carries a system message.

**Related**: [[start-qwen36-moe.sh]] (MoE path), [[Provider Configuration]], [[Thinking Suppression]]

### Qwen3.6-35B-A3B (MoE) — Standard/base variant

- **GGUF source**: `~/.llama/models/Qwen3.6-35B-A3B-Q4_K_M.gguf` (21GB, from `unsloth/Qwen3.6-35B-A3B-GGUF`)
- **Architecture**: MoE with 256 experts, 8 routed + 1 shared (~3B active params). Hybrid Gated DeltaNet + attention.
- **Start script**: `~/bin/start-qwen36-moe.sh`
- **Launch**: `lc` / `oc-local` (default); `--dense` / `--qwen38` switches to qwen3.8
- **Required flags**: `--reasoning off` (prevents thinking consuming all tokens), `--no-warmup`
- **Sampling flags** (added 2026-01-xx): `--temp 0.4 --top-p 0.95 --top-k 20 --min-p 0.05` — reduced from default temp 1.0 to 0.6 (2026-01-xx), then to 0.4 (2026-01-xx) for more deterministic code generation; eliminates MoE expert routing noise and mid-generation loops. Verified: 0 looping across 6 test categories; temp 0.4 produces consistently complete async scraper code with semaphore + gather + error handling in all 3 runs, avg 137 words vs 143 at 0.6 with no quality difference — slightly more concise.
- **Removed flag (2026-06-24)**: ~~`--swa-full`~~ — was forcing full KV cache on SWA layers, preventing large context. Model works correctly with hybrid SWA as designed.
- **Uncensored-variant flag**: `--chat-template-file` — required for the HauhauCS uncensored variant (not `--jinja`, which was removed — llama.cpp's Jinja2 renderer hits an unsupported CallExpression when tools are present). Points at the patched `~/.llama/templates/qwen36-uncensored-no-think.jinja`, added automatically by `start-qwen36-moe.sh --uncensored` (default).
- **Performance**: 61-63 tok/s generation, 229-335 tok/s prefill, 148-200ms TTFT
- **Real-world**: 51 tok/s at 42.8% context, 18 turns coding test, no looping
- **Tool calling**: Parallel tool calls work correctly, no tool-name confusion (tested with BrowserNavigate distractor)
- **SWE-bench**: 73.4%, MCPMark: 37.0

### Performance (qwen3.6-35b-a3b)

- **Cold start**: Model loads in ~10s, first prompt ~200ms TTFT
- **Sustained generation**: 61-63 tok/s (consistent regardless of output length)
- **Real-world with tools**: 51 tok/s at 42.8% context utilization
- **Context utilization vs tok/s**: <60% → 55-63, 60-80% → 45-55, 80-100% → 30-45
- **Prefill speed (ubatch=4096)**: ~1,200 tok/s at short ctx, ~660 tok/s at 45K tokens (2.9-3.7× vs ubatch=2048)
- llama-server needs periodic restart after 2+ days (memory fragmentation)
  - Kill with `pkill -9 llama-server`

### Auto-Compaction (opencode)

opencode's built-in compaction handles context management.

**oc-local compaction fixes (applied):**
- `"input": 131072` set on all llamacpp models — without this, `compaction.reserved` is silently ignored (the `usable()` formula only uses `reserved` when `model.limit.input` is set). Compaction fires at `131072 - 10000 = 121072` tokens (92.3%). Upgraded from 49152 → 131072 on 2026-06-24.
- Removed duplicate `"prompt"` from `agent.compaction` in `opencode-local/opencode.json` — `compact-silent.ts` plugin already overrides it via `experimental.session.compacting` hook.
- Added `"tail_turns": 1` to global `compaction` config — reduces preserved recent tail from 2 turns to 1, lowering post-compaction floor from ~32% to ~20%.

### Auto-Compaction (Native — Pi 1.4.3)

Pi 1.4.3's built-in compaction handles context management:

- **Trigger**: On `agent_end` when `contextTokens > 50%` of context window.
- **Settings** (`~/.pi/agent/settings.json`): `compaction.enabled: true`, `reserveTokens: 16384`, `keepRecentTokens: 8000`
- **Theme** (`~/.pi/agent/settings.json` → `"theme": "bright"`): custom theme at `~/.pi/agent/themes/bright.json` (backed up in `~/repos/little-coder-extensions/config/pi-themes/bright.json`). Overrides pi's muted `dark` base `vars` (olive `green #b5bd68`, pale `accent #8abeb7`, dull `red #cc6666`, muted `blue #5f87ff`) with vivid truecolor (`green #50fa7b`, `cyan/accent #50fafa`, `red #ff5555`, `blue #62a0ff`, `yellow #ffdc3c`) so the WHOLE pi UI — syntax highlighting, diffs, markdown, borders — is bright, not just the status-line extensions. To revert: set `"theme": "dark"`.
- **Token counting**: Patched `_checkCompaction` in `agent-session.js` to use `estimateContextTokens(this.agent.state.messages)` instead of `calculateContextTokens(assistantMessage.usage)` — the original only counted the last assistant's usage, missing trailing tool results and user messages
- **Post-compaction**: Auto-resumes via `agent.continue()` for overflow retry and queued messages

### Thinking Suppression

Both local models think by default, producing reasoning tokens that consume `max_tokens` and leave `content` empty. Suppressed at **four** layers, all of which must agree:

1. **llama-server flag**: `--reasoning off` — in **both** `start-qwen38-27b.sh` (Qwen3.8, since 2026-10-02) and `start-qwen36-moe.sh` (MoE). Server-level suppression.
2. **Client model config**: `"reasoning": false` and `"options": {"enable_thinking": false}` for every `qwen3.8-*` entry in `~/.config/opencode/opencode.json`, `~/.config/opencode-local/opencode.json`, `~/.config/opencode-local-uncensored/opencode.json`, and `"reasoning": false` for the `qwen3.8-*` entries in `~/.config/little-coder/models.json`.
3. **System prompt** (`~/little-coder/AGENTS.md`): `/no_think` directive — model-level instruction
4. **`lc` wrapper**: `--thinking off` passed explicitly — little-coder.mjs now defaults to `--thinking off` for interactive sessions (changed from `medium`), so the wrapper's default matches the launcher default

> **Exception (intentional)**: `qwen3.6-35b-a3b-thinking` in the opencode configs keeps `"reasoning": true` — it is a deliberate thinking-on preset of the MoE model, not a leftover.

> **Note**: `little-coder.mjs` defaults to `--thinking off` for interactive sessions (changed from `medium`). The `lc` wrapper passes `--thinking "$THINKING_LEVEL"` (default "off") to match. `lc --think` sets `THINKING_LEVEL="on"`.

Result on the MoE path: **61-63 tok/s** on coding tasks, confirmed on LRU cache, rate limiter, and recursive descent parser benchmarks.

## Ollama

Removed. Engram (SQLite + FTS5) replaced mem0/Qdrant for memory. llama.cpp serves all local inference directly on port 11434. No embeddings model needed.

## little-coder (pi)

### Installation

```bash
npm install -g little-coder
# Version: 1.20.0 (local build from ~/little-coder, pi-coding-agent 0.83.0)
# Upgraded 2026-10-19: merged upstream v1.20.0 into local fork, resolved 6 conflict files.
# Config dir: ~/.config/little-coder/
# User extension dir: ~/.config/little-coder/extensions/ (v1.12.0+, opt-in)
# Global custom extensions: ~/.pi/agent/extensions/ — loaded DIRECTLY as --extension
#   flags by our launcher (fork patch, NOT pi's --with-pi-extensions discovery).
```

**Extension loading — three sources (fork behavior):**
The launcher (`bin/little-coder.mjs` section 4) discovers and passes `--extension` flags for:
1. **bundled** — `~/little-coder/.pi/extensions/` (37 project-local dirs, 28 shipped in pi-package build; source: `little-coder-extensions/project/` + upstream v1.20.0 additions)
2. **global** — `~/.pi/agent/extensions/` (11 custom: mcp-bridge, perf-status, force-compact, exa-websearch, sqz, auto-compress, auto-continue, engram-capture, save-session-guard, voice-bridge, auto-save-session; source: `little-coder-extensions/global/`). **`llama-cpp-provider` was REMOVED 2026-09-17** — it is redundant with (and clobbered) the fork's bundled provider; see the 2026-09-17 note in the `~/bin/lc` section.
3. **user** — `~/.config/little-coder/extensions/` (opt-in, empty by default)

pi's own `--no-extensions` is still passed, so these load via explicit flags, not pi discovery. `--with-pi-extensions` additionally enables pi's native discovery (off by default). See them all with **`/extensions names`** in the TUI.

**Post-upgrade fix (2026-08-03, commit f289d2f):** The v1.14.0 merge took upstream's section-4 discovery which scans ONLY the project-local dir, silently dropping the 10 **global** custom extensions (mcp-bridge, perf-status, …). Restored global-dir discovery + surfaced them as a `global` category in the `/extensions` panel. Symptom was: perf-status/engram status bar gone, mcp-bridge/on-demand MCPs not working.

**v1.20.0 (2026-10-19):**
- Upgraded from v1.17.0. Merged upstream v1.20.0 into local fork, resolved 6 conflict files.
- **Edit/write confirmation** (`permission-gate`): new `createEditConfirmer` gates `edit` and `write` behind the same manual-mode confirmation as shell commands. `permissionMode: "auto"` keeps them silent.
- **Interpreter hole fixes** (`permission-gate`): `unsafeInvocation` + `tokenizeSegment` prevent `python3 -c`, `node -e`, `sed -i`, `find -exec`, `env bash -c` from bypassing the whitelist. `isSafeBash` checks every segment of `&&`/`||`/`;`/`|` chains.
- **Plan mode batch** (`plan-mode`): `-p` / `--plan-mode` now runs under batch policy (no dialog), writes approved plan to `.pi/approved-plan.md` for later `/implement`.
- **Project context** (`project-context`): new extension with `discover.ts` for automatic project structure detection.
- **Context watchdog** (`context-watchdog`): improved local context estimation (`local-estimate.ts`).
- Merged HEAD's comprehensive `BUILTIN_SAFE_PREFIXES` (82 entries not in upstream) into v1.20.0's implementation.
- All tests pass. Build ships 28 extensions.
- **Config**: `permissionMode: "auto"` added to `~/.config/little-coder/agent/settings.json`.

**v1.17.0 (2026-08-10):**
- Upgraded from v1.14.0 (pi-coding-agent 0.83.0). Merged upstream, resolved all conflicts.
- All 228 tests pass.
- Headless connection issue under investigation (pi's built-in `llama.cpp` extension vs our `llamacpp` provider).

**v1.14.0 (2026-08-03):**
- Bundled pi upgraded 0.79.4 → 0.83.0. Modern extensions importing newer `pi-ai/…/compat` paths now resolve.
- `/dev/null` (and other char devices) redirects no longer blocked by the shell-write guard.
- A provider 400 rejecting the thinking level is now an error turn, not an empty-response loop (hint: lower thinking level).
- **`/extensions names`** (fork addition): lists all bundled + global extensions by name in the `/extensions` panel.

**v1.13.0:**
- `--plan-mode` / `LITTLE_CODER_PLAN_MODE=1` starts a session already in Plan Mode (`ctrl+q` still toggles).
- Loop-guard no longer mis-flags a build command re-run after an edit as a repeated-tool-call loop.

**v1.12.1:**
- **`launchctl` added to `BUILTIN_SAFE_PREFIXES`** (`.pi/extensions/permission-gate/index.ts`). macOS launchd management (`launchctl load`, `launchctl list`, etc.) now passes the shell whitelist without the "not in SAFE_PREFIXES" warning.
- **`cd`, `git`, `sort`, `gitx`, `npm` added to `BUILTIN_SAFE_PREFIXES`** (`.pi/extensions/permission-gate/index.ts`). `git log/status/diff/show/branch/remote/stash list/tag` consolidated to bare `git ` (trailing space = word boundary). `npm list` consolidated to bare `npm `.

**2026-08-21 — massive whitelist expansion:** ~50 commands added to `BUILTIN_SAFE_PREFIXES` (`.pi/extensions/permission-gate/index.ts`), covering the commands that were historically blocked in sessions. Categories added:
- **Network:** `curl ` (full, not just `-I`/`--head`), `wget `, `ping `, `nc `, `ss`, `netstat `, `tor `
- **macOS diagnostics:** `vm_stat`, `diskutil `, `sysctl `, `sw_vers `, `system_profiler `, `defaults `, `open `, `osascript `, `plutil `, `hdiutil `, `mdfind `, `networksetup `, `fdesetup `, `dscl `, `time `, `file`, `stat`, `strings`, `xxd`, `hexdump`, `od`, `base64`
- **Process mgmt:** `kill `, `killall `, `pkill `, `pgrep `
- **File ops:** `rm `, `chmod `, `ln ` (previously only `cp `, `mv `, `mkdir `, `touch `)
- **Remote:** `ssh-add `, `sftp `
- **Build/CLI:** `brew`, `xcrun `, `clang `, `sqlite3 `, `nmap `, `gh `, `aws `, `docker `, `ollama `, `devbox `
- **Text processing:** `awk `, `tr `, `uniq `, `xargs `
- **Misc:** `dd `, `sudo `, `tor `, `ssh-add `, `sftp `

This eliminates the need for `LITTLE_CODER_BASH_ALLOW` env var in most cases. The trailing-space convention still applies — `curl ` matches `curl -X POST url` but not `curlfoo`.

**2026-08-21 — massive whitelist expansion:** ~50 commands added to `BUILTIN_SAFE_PREFIXES` (`.pi/extensions/permission-gate/index.ts`), covering the commands that were historically blocked in sessions. Categories added:
  - File metadata/binary: `file`, `stat`, `strings`, `xxd`, `hexdump`, `od`, `base64`
  - Diff/compare: `diff `, `cmp ` (trailing space = word boundary)
  - Sort/uniq/text: `sort `, `uniq `, `tr `, `awk`, `xargs`
  - Text editors: `vi`, `vim`, `nano`, `ed`, `less`, `more`, `pager`
  - Process control: `kill`, `killall`, `pkill`, `pgrep`, `time`
  - Network: `curl `, `wget `, `ping`, `nc`, `ss`, `netstat`, `tor`, `sftp`, `ssh-add` (expanded from `curl -I/--head` only)
  - Database: `sqlite3 `
  - Compiler/build: `clang`, `xcrun`, `bash`, `sh`
  - Filesystem ops: `ln `, `chmod `, `rm ` (added to existing `cp `, `mv `, `mkdir `, `touch `)
  - Container/AI: `docker `, `ollama `
  - Utility: `cd `, `sudo `, `dd `, `nmap `, `gh `, `aws `, `devbox `
  - macOS: `launchctl`, `gitx`, `diskutil`, `sysctl`, `sw_vers`, `system_profiler`, `defaults`, `open`, `osascript`, `plutil`, `hdiutil`, `mdfind`, `networksetup`, `fdesetup `, `dscl `
  - Consolidated: bare `git ` catch-all (replaces individual git subcommand entries), bare `top ` (replaces `top -bn`)

**2026-08-21 — session additions:** `diff ` and `cmp ` added to `BUILTIN_SAFE_PREFIXES` (`.pi/extensions/permission-gate/index.ts`). These were the two commands blocked during this session's whitelist expansion work.
- **Current `BUILTIN_SAFE_PREFIXES` reference** (`.pi/extensions/permission-gate/index.ts`): The full built-in whitelist is maintained in `little-coder/.pi/extensions/permission-gate/index.ts`. Categories and entries:
  - **File/line inspection:** `ls`, `cat`, `head`, `tail`, `wc`, `pwd`, `echo`, `printf`, `date`
  - **Env/identity:** `which`, `type`, `env`, `printenv`, `uname`, `whoami`, `id`
  - **File metadata/binary:** `file`, `stat`, `strings`, `xxd`, `hexdump`, `od`, `base64`
  - **Diff/compare:** `diff`, `cmp`
  - **Sort/uniq/text:** `sort`, `uniq`, `tr`, `awk`, `xargs`
  - **Git:** `git log`, `git status`, `git diff`, `git show`, `git branch`, `git remote`, `git stash list`, `git tag`, `git ` (catch-all)
  - **Search:** `grep`, `rg`, `find`, `fd`, `ag`, `locate`, `wc`
  - **Text editors:** `vi`, `vim`, `nano`, `ed`, `less`, `more`, `pager`
  - **Process control:** `kill`, `killall`, `pkill`, `pgrep`, `time`
  - **Network:** `curl `, `wget `, `ping`, `nc`, `ss`, `netstat`, `tor`, `ssh`, `scp`, `sftp`, `ssh-add`
  - **Database:** `sqlite3 `
  - **Compiler/build:** `clang`, `xcrun`, `bash`, `sh`
  - **Filesystem ops:** `cp `, `mv `, `mkdir `, `touch `, `ln `, `chmod `, `rm `
  - **Container/AI:** `docker `, `ollama `
  - **Utility:** `cd `, `sudo `, `dd `, `nmap `, `gh `, `aws `, `devbox `
  - **macOS:** `launchctl`, `gitx`, `diskutil`, `sysctl`, `sw_vers`, `system_profiler`, `defaults`, `open`, `osascript`, `plutil`, `hdiutil`, `mdfind`, `networksetup`, `fdesetup `, `dscl `
  - **Extra via env:** `LITTLE_CODER_BASH_ALLOW="cmd1,cmd2"` merges additional prefixes at runtime.
- **`llama-cpp-provider` auto-detects server model id** (`.pi/extensions/llama-cpp-provider/index.ts`). Probes `/v1/models` at startup to get the server's actual model id (full GGUF path) and re-registers all models with it, eliminating the "Model not found" warning when `models.json` uses a short id.

**v1.12.0:**
- **Shell-write guard now covers `ShellSession` + heredocs** (`cat > file << EOF`) — closes the Qwen whole-file-rewrite bypass. Every command in a `&&`/`||`/`;`/`|` chain must pass the whitelist independently.
- **KV-cache-safe injection**: skill-inject / knowledge-inject / plan-mode / deep-research now append their blocks to the conversation TAIL via `before_agent_start` `message` (not the system prompt), so llama.cpp stops reprocessing the whole prefix mid-conversation. Shared helper `.pi/extensions/_shared/inject.ts`. `LITTLE_CODER_INJECT_MODE=system` restores old placement.
- **Removed `postinstall`** (Socket malware false-positive #75). Launch-time patching via `applyPiPatches()` in `bin/little-coder.mjs` is now the only path (self-heals if pi is reinstalled).
- **User extensions** (opt-in, all no-ops when unused): `~/.config/little-coder/extensions/` dir (or `$LITTLE_CODER_EXTENSIONS_DIR`), `LITTLE_CODER_EXTRA_EXTENSIONS` path list, and `--with-pi-extensions` to let pi discover `~/.pi/agent/extensions`. New `/extensions` panel shows what's loaded and from where.

**v1.11.0:**
- **Compaction-loop guard**: context-watchdog pauses automatic compaction (instead of firing a doomed 2nd `compact()`) when a compaction frees too little, and re-arms when usage drops. Complements our force-compact extension.
- **Configurable default model** via `models.json` top-level `"default": "provider/id"` (shipped: `llamacpp/qwen3.6-35b-a3b`). First-run-only; an in-session pick or `--model` always wins.
- **Auto-relaunch** after an in-place `Update now? [Y/n]` — re-execs the new build in place.

**v1.10.0 (2026-07-07):**
- Deep Research flow (f2 / `/deep-research <topic>`): scope → parallel research sub-coders → cited report saved to `deep-research-<slug>-<timestamp>.md`. Tunable via `LITTLE_CODER_DEEP_RESEARCH_MAX` and `.pi/settings.json` `little_coder.deep_research.default_max_subagents` (default 10).

**Mid-turn steering — RE-APPLIED for pi 0.83 (instant mid-stream interrupt):**

Prior to the 0.83 bump, mid-turn steering was carried by a fork-local `patches/@earendil-works+pi-agent-core+0.77.0.patch` (patch-package) that added `_steeringInterrupt` / `injectSteeringMessage` / `_activeStreamAbort` to `agent-loop.js`. That patch:
- did NOT apply to pi-agent-core 0.83.0 (source drifted across 6 minor versions), and
- was made largely redundant by pi 0.83.0's **native queued steering** via `config.getSteeringMessages?.()` + the run-level `signal` AbortController, threaded through `runLoop` / `streamAssistantResponse`.

At the 1.14.0 upgrade we therefore **removed** the patch, plus the `package.json` `pi-agent-core` `overrides`/`optionalDependencies` pin, the `patch-package` devDependency, the `syncNestedPiAgentCore()` copy logic in `scripts/patch-pi.mjs`, and the orphaned vendored `dist/agent-loop.js`. pi-coding-agent 0.83.0 now pulls its own `pi-agent-core@^0.83.0` (no top-level copy).

**Re-applied patches (2026-08-08):** New patches for pi-agent-core 0.83.0 added to `little-coder-reapply-patches` script:
- **Patch #5**: Added `_pendingSteeringMessages` array and `injectSteeringMessage()` function to `agent-loop.js`
- **Patch #6**: Modified inner loop condition to check `_pendingSteeringMessages.length > 0`
- **Patch #7**: Added code to process `_pendingSteeringMessages` in the inner loop
- **Patch #8**: Wired `steer()` in `agent.js` to call `injectSteeringMessage()` when `activeRun` is set

**Behavioral note:** With these patches, steering is now **abort-resume** — messages injected via `steer()` immediately abort the current stream, save the original context, process the steering message, then restore the original context and continue the original task. Like OpenCode's message injection. Run `~/repos/little-coder-extensions/scripts/little-coder-reapply-patches` after any little-coder upgrade to re-apply.

**Verified working (2026-08-21):** live tmux repro against qwen3.6-35b-a3b-uncensored — mid-stream steer processes as a clean user message + response; steer + ESC abort-resume shows **zero** `Steering:` label leaks and **zero** `Operation aborted` artifacts. Queued steering messages are dequeued from `_steeringMessages` on `message_start` (`agent-session.js:330-338`), which is why the pending-display render no longer sees them post-resume. User confirmed in daily usage; `~/little-coder/TODO.md` item closed.

**Patch #9 (2026-08-22):** Stripped all `[STEERING]` `console.error` debug output from agent-loop.js, agent.js, and agent-session.js. These were leaking into the running task UI:
- `[STEERING] steer() called, activeRun: true` — appeared in the task UI when user typed while task was running
- `[STEERING] setSteeringAbort called` — appeared in the task UI
- `[STEERING] Restoring context and continuing` — appeared in the prompt bar
- Plus 8 other debug messages (Caught error, Saving context, stopReason, etc.)

All 11 `console.error("[STEERING] ...")` calls removed. The steering logic itself is untouched — only debug output. Patch #9 is baked into `little-coder-reapply-patches` so it survives upgrades.

**Remaining pi patch (cosmetic, survives):** `scripts/patch-pi.mjs` still applies `ABORT_MARKER_PATCH` — suppresses pi's bare "Operation aborted" assistant marker. Verified applying against pi 0.83.0; re-applied on every `lc` launch via `applyPiPatches(piPkgRoot)` in `bin/little-coder.mjs`.

### Settings

File: `~/.config/little-coder/agent/settings.json`

```json
{
  "quietStartup": true,
  "defaultProvider": "llamacpp",
  "defaultModel": "qwen3.6-35b-a3b-uncensored",
  "doubleEscapeAction": "none"
}
```

- **`doubleEscapeAction: "none"`**: Disables the ESC ESC → session tree behavior. Without this, startup input flush accidentally triggers the tree selector, locking the prompt bar until ESC ESC is pressed again. Fixed 2026-05-29.

### Keybindings

Default keybindings (source: `keybindings.js` in `@earendil-works/pi-coding-agent`):

| Key | Action | Behavior |
|-----|--------|----------|
| `esc` | `app.interrupt` | Cancel / abort running agent |
| `ctrl+c` | `app.clear` | Clear editor; double-tap <500ms → exit |
| `ctrl+d` | `app.exit` | Exit (only when editor is empty) |
| `ctrl+l` | `app.model.select` | Open model selector |
| `ctrl+o` | `app.tools.expand` | Expand/collapse tool outputs in chat (no startup hint — invisible on fresh session) |
| `ctrl+p` | `app.model.cycleForward` | Cycle to next model |
| `ctrl+g` | `app.editor.external` | Open external editor |

User overrides: `~/.pi/agent/keybindings.json` (absent = all defaults active).

**Branding header** (`~/little-coder/.pi/extensions/branding/` — project-local, not global): startup hints show `esc · ctrl-c/ctrl-d · / · !`. The original hints (`ctrl-l/ctrl-c clear/exit`, `ctrl-r more`) were wrong — all three were hardcoded static strings that didn't read from actual keybindings. Fixed Jun 2026. The `ctrl-o more` hint was also removed: the branding header is not an `ExpandableText`, so pi's expand-startup-help behavior is gone when the custom header is active.

**`/clear` command**: registered by `~/little-coder/.pi/extensions/clear-command/` (project-local). Alias for `/new` — calls `ctx.newSession()` for a full session reset (clears chat, rebuilds system prompt, resets extension state).

### Provider Configuration

File: `~/.config/little-coder/models.json`

One local provider configured:
- **llamacpp**: `http://127.0.0.1:11434/v1` (used when llama-server active, overridden by `lc` wrapper env var)

The `lc` wrapper sets `LLAMACPP_BASE_URL=http://127.0.0.1:11434/v1` at runtime.

### Performance Test Harness (`pi-test`)

For testing llama-server flag variants (e.g. `~/start-llama-test.sh` — `--ctx-size 65536`, `-ngl 70`, `--ubatch-size 2048`, `--numa distribute`) with a real coding harness.

**Verdict (2026-08-07): the reduced-memory experiment is ABANDONED.** Testing showed 34 GB used vs 31 GB baseline — but that delta was llama.cpp's default 8 GiB RAM prompt cache (`--cache-ram`), which grows with usage and masked the real KV savings from the halved context. The standard config dropped `--cache-ram 0` (2026-08-28) — the flag is redundant since 0 disables RAM caching by default. The 2026-08-07 experiment showed the 4 GiB savings were real but the flag is no longer needed. — strictly better than the test config's `-ngl 70` slowdown (~40-50 t/s vs 50-60 t/s). `~/start-llama-test.sh` kept for reference only.

**Root cause of "lc picks up the running config"**: `lc`'s model context comes from `~/.config/little-coder/models.json` **and** the `llama-cpp-provider` extension (`~/.pi/agent/extensions/llama-cpp-provider/index.ts`), both hardcoding `contextWindow: 131072` for `qwen3.6-35b-a3b-uncensored` — regardless of how the server was launched. A test server with `--ctx-size 65536` is invisible to pi's context accounting (pi budgets/compacts against 131072; prompts beyond the server's real 65536 get rejected). Additionally, `lc`'s server-detection reads `/tmp/llama-server.pid` (the test server writes `/tmp/llama-server-test.pid`), and its auto-start calls `start-qwen36-moe.sh`. The `~/bin/start-*` scripts were briefly renamed to `st-*` on 2026-08-07 (to stop `lc`'s auto-start from launching a conflicting default-config server on port 11434 during test-server benchmarking) and renamed back to `start-*` the same day. The repo backup in `scripts/` keeps the `start-` names.

**Solution — `~/bin/pi-test`** (backup: `~/repos/little-coder-extensions/scripts/pi-test.sh`): launches **stock pi** (pi-coding-agent's `dist/cli.js` invoked directly — no fork patches, no little-coder extensions) against whatever llama-server is running on `:11434`, deriving `contextWindow` from the server's **live** `/props` `n_ctx` on every launch:

- Fresh test agent dir `~/.pi-test/agent/` — `models.json` + `settings.json` regenerated per launch; sessions stay separate from real pi state.
- Env: `PI_CODING_AGENT_DIR` → test dir, `LLAMACPP_BASE_URL=http://127.0.0.1:11434/v1`, `LLAMACPP_API_KEY=no-key-needed`, `PI_OFFLINE=1`, `PI_SKIP_VERSION_CHECK=1`, `PI_TELEMETRY=0`.
- pi args: `--no-extensions --no-context-files --provider llamacpp --model qwen3.6-35b-a3b-uncensored --thinking off` (extra args pass through, e.g. `pi-test -p "prompt"` for headless).
- Run while a llama-server is already up: `~/start-llama-test.sh` for the test config. Values adapt to whatever server is live (default config → 131072).
- **Why not the little-coder fork**: `bin/little-coder.mjs` unconditionally injects the global `~/.pi/agent/extensions` (incl. `llama-cpp-provider`'s hardcoded 131072) with no flag to disable — the fork cannot be made vanilla without code changes.
- Verified 2026-08-07: headless run against the live test server printed `n_ctx=65536` (derived) and completed a prompt through vanilla pi.

### Custom Extensions

Extensions live in `~/.pi/agent/extensions/` (registered in `~/.pi/agent/settings.json` → `extensions` array). Source code is in `~/repos/little-coder-extensions/global/`.

| Extension | Purpose |
|---|---|
| `mcp-bridge/` | MCP server management: on-demand keyword activation, includeTools/excludeTools, tool budget, /mcp command. **Pre-compiled to JS** (`dist/index.js`) to bypass jiti/Node 26 bug. Source: `index.src.ts`. |
| `perf-status/` | Streaming t/s meter (2s sliding window), turn counter, keepalive status indicator (active ping management) |
| `auto-continue/` | Detects model stating intent without tool call ("Let me...", "I'll...") and nudges it back into action |
| ~~`llama-cpp-provider/`~~ | **REMOVED 2026-09-17** — redundant with the fork's BUNDLED provider (`~/little-coder/.pi/extensions/llama-cpp-provider/`, models.json + live `/props` probe). Its stale `package.json → dist/index.js` bundle (ctx 49152) clobbered the correct registration and caused the 49k bug TWICE. See 2026-09-17 note in the `~/bin/lc` section. Do NOT re-add. |
| `exa-websearch/` | DDG-first web search with Exa API fallback — the **canonical** `exa-websearch` tool (no API key needed) |
| `force-compact/` | Deterministic 75%-threshold compaction that always resumes the active task after compaction |
| `sqz/` | Pipes bash tool output through `sqz compress` for token savings (mirrors opencode-local sqz.ts plugin) |
| `auto-compress/` | Intercepts large tool outputs and compresses them (line truncation, dedup, path collapse, hard cap) |
| `voice-bridge/` | Local HTTP server (127.0.0.1:18790, `POST /voice {text}`) that injects spoken transcripts into the TUI input box via `ctx.ui.setEditorText`, then **auto-submits** (mirrors pressing Enter) so the prompt executes without a keystroke. Auto-Enter captures the pi-tui instance at `session_start` via a zero-visual-flash `custom()` factory (calls `done()` synchronously → `showExtensionCustom` short-circuits before mounting) and submits through the focused editor's `submitValue()` (same path a real Enter takes; focus/empty/`disableSubmit`-safe). Send `{"text": "...", "submit": false}` for inject-only. Receives text forwarded by the voice-llm app's `llm` trigger word. Startup banner: `[voice-bridge] extension loaded` + listening line; footer status `voice:18790`. Added 2026-09-11. **2026-09-11 fix (voice-vs-keyboard precision):** same-tick `setEditorText` + `submitValue()` raced the pi-tui render — submit could read a stale/previous buffer → lc evaluated the prior question. Now `await setTimeout(30ms)` drains the render before submit. Response JSON gained `submitted` (false when auto-submit no-ops: editor busy, focus elsewhere) — voice-llm only beeps on true and warns otherwise. Requires lc restart to reload the extension. **2026-09-11 v2 (voice-mode guardrail + date):** injected text is now prefixed with `VOICE_DIRECTIVE` — today's date (long form, en-US) + "Answer the question directly and concisely in natural language. Do NOT use tools. Do NOT run commands. Do NOT search files." This stops lc's coding-agent persona from firing `ls`/`find`/`bash` on conversational voice turns and confabulating (root cause of "1-in-4 answers correct"); the date stops stale "current facts" (model cutoff pre-2025). Log now reports both injected and bare-question char counts. |
| `auto-save-session/` | Calls `engram save` via CLI on Control-D exit (session shutdown, `reason: "quit"`) if no `engram_mem_session_summary` was called during the session. **2026-11-04 fix:** switched from steer-message approach to direct `engram save` CLI call. The steer message approach failed because `session_shutdown` fires after `stop()` (TUI loop stopped), so the steer message sat in the queue unprocessed and `process.exit(0)` killed the process before it could be handled. Now uses `spawnSync` to synchronously call `engram save "Session ended (auto-save)" <summary> --type manual` before `process.exit(0)`. Also filters on `reason !== "quit"` to avoid false positives during auto-compaction (which fires `session_shutdown` with reason `"reload"`). Source: `~/.pi/agent/extensions/auto-save-session/index.ts` → `~/repos/little-coder-extensions/global/auto-save-session/index.ts`. |

### Bundled project-local extensions (source: `~/repos/little-coder-extensions/project/`)

These are auto-discovered from `~/little-coder/.pi/extensions/` and shipped with the little-coder fork. They supplement pi's built-in tools:

| Extension | Purpose |
|---|---|
| `branding/` | Replaces pi's built-in startup header with little-coder branding + corrected keybinding hints |
| `clear-command/` | Registers `/clear` as alias for `/new` (full session reset) |
| `extra-tools/` | Bundled: `glob` (file pattern search), `webfetch` (URL fetch), `websearch` (3-strategy DDG: lite w/ cookies → html.duckduckgo.com 3 regex patterns → JSON API last resort). **No `exa-websearch`** — that tool lives only in the global extension (DDG-first + Exa fallback). |

**2026-11-04 — added `auto-save-session/`:** replaces steer-message approach with direct `engram save` CLI call on Control-D exit. See `auto-save-session/` entry above for details. |

**Project-local extensions** live in `~/little-coder/.pi/extensions/` (sourced from `~/repos/little-coder-extensions/project/`). Key ones:

| Extension | Purpose |
|---|---|
| `branding/` | Replaces pi's built-in startup header with little-coder branding + corrected keybinding hints |
| `clear-command/` | Registers `/clear` as alias for `/new` (full session reset) |
### Memory (engram-only)

Memory is handled entirely by engram MCP + the opencode native plugin (`~/.config/opencode/plugins/engram-capture.ts`). No extensions needed in little-coder for memory.

Removed extensions (no longer needed with pi 1.2.1):
- `mcp-ondemand/` → replaced by `mcp-bridge` with integrated on-demand activation
- `context-guard/` → replaced by pi's native compaction (`compaction.auto: true`)
- `inject-message/` → no longer needed
- `write-guard/` → no longer needed
- `shared/` → no longer needed

### Extension Persistence

Extensions are installed into `~/.pi/agent/extensions/` and registered in `~/.pi/agent/settings.json` → `extensions` array. Source code lives in `~/repos/little-coder-extensions/global/`.

Extensions are **copied** (not symlinked) from the repo to `~/.pi/agent/extensions/` during setup. The `lc` jiti-cache wipe runs on every launch to avoid stale transpiled `.ts` files.

### jiti Cache

TypeScript extensions are transpiled by jiti at runtime. Cache at:
```
/var/folders/d9/dfdh18l574l2dffy_dc1h0hh0000gn/T/jiti/
```

**Must clear after any .ts changes.** The `lc` wrapper does this automatically.

### jiti / Node 26 Incompatibility (May 16 2026)

jiti 2.7.0 intermittently fails under Node.js v26.0.0 with `Cannot read properties of undefined (reading 'createRequire')` at `jiti.cjs:1:186820`. This causes mcp-bridge to silently fail to load, resulting in no MCP tools registered and the model falling back to XML `<function=...>` tool calls instead of native ones.

**Root cause**: jiti's `createJiti()` receives an invalid module URL in certain Node 26 execution contexts, causing `createRequire()` to fail. The failure is non-deterministic — sometimes works, sometimes doesn't.

**Fix**: mcp-bridge is now pre-compiled to plain JS via esbuild, bypassing jiti entirely:
- Source: `~/repos/little-coder-extensions/global/mcp-bridge/index.src.ts` (edit this)
- Compiled: `~/.pi/agent/extensions/mcp-bridge/dist/index.js` (loaded at runtime)
- `package.json` `pi.extensions` points to `./dist/index.js`
- The source file is named `index.src.ts` (not `index.ts`) so `little-coder.mjs`'s hardcoded `index.ts` check on line 54 doesn't find it — preventing a duplicate jiti-based load.

**After editing `index.src.ts`**, rebuild:
```bash
cd ~/repos/little-coder-extensions/global/mcp-bridge && npm run build
```

Other TypeScript extensions (output-parser, perf-status, etc.) still use jiti. If they also start failing intermittently, apply the same pre-compile pattern.

### MCP On-Demand (mcp-bridge)

### Architecture

On-demand keyword activation is integrated into `mcp-bridge` (`~/.pi/agent/extensions/mcp-bridge/index.src.ts`, compiled to `dist/index.js`). No separate mcp-ondemand extension.

- Uses `@modelcontextprotocol/sdk` Client (stdio + streamable HTTP transports)
- Server specs + metadata (triggerKeywords, includeTools, excludeTools, autoActivate) sourced from **two places** and merged: `~/little-coder/.mcp.json` (`mcpServers`) wins on conflict, opencode's `~/.config/opencode/opencode.json` (`mcp`) fills the rest. The `includeTools`/`excludeTools` fields were added to opencode's MCP server schema in `config/mcp.ts`.
- `excludeServers` array in `~/little-coder/.mcp.json` — servers listed here are stripped from the opencode config before the merge, keeping them opencode-only (e.g. `sqz` is opencode-only; little-coder never sees it).
- Max 3 concurrent servers, 2 auto-activated per prompt (keyword match)
- **Tool budget**: `MAX_MCP_TOOLS = 60` — rejects activation if budget exceeded
- `includeTools`/`excludeTools` per server in `opencode.json` — only listed tools get registered; excluded tools hidden from the model
- Keyword matching now uses `\b` word-boundary regex (instead of `lower.includes(kw.toLowerCase())`) — prevents false matches like "confluence" matching "influence"
- Auto-deactivation via `agent_end` event (not `turn_end` — that fires mid-followup)

### Revert: Restore includeTools Whitelists (pre May 12 2026)

If full tool exposure hurts tok/s or causes tool confusion, restore these `includeTools` arrays in `~/little-coder/.mcp.json` and set `MAX_MCP_TOOLS = 25` in `mcp-ondemand/index.ts`:

| Server | includeTools (original whitelist) |
|---|---|
| github | `get_file_contents`, `search_code`, `create_issue`, `create_pull_request`, `list_issues`, `get_pull_request`, `search_repositories` |
| filesystem | `read_file`, `write_file`, `edit_file`, `list_directory`, `search_files`, `directory_tree` |
| engram | `mem_context`, `mem_search`, `mem_save`, `mem_session_summary`, `mem_session_start`, `mem_session_end` |

### Memory at Startup

engram is `autoActivate: false` in `.mcp.json` — it does **not** spawn at startup and does **not** activate on first turn. Memory is **on-demand only** — the MCP server activates via keyword match. The **opencode native plugin** (`~/.config/opencode/plugins/engram-capture.ts`) handles memory automatically via lifecycle hooks: it auto-searches engram on every user prompt and injects relevant context into the system prompt without any MCP activation needed. The MCP entry is available for explicit tool calls (`mem_save`, `mem_search`) when the user triggers keywords.

### opencode Memory Config

In opencode (`~/.config/opencode/opencode.json`), engram is the only memory MCP (`"enabled": true`). Memory is engram-only.

### opencode Config Dir Split

opencode always loads `~/.config/opencode/opencode.json` as the **global base config** regardless of `OPENCODE_CONFIG_DIR`. The `plugin` array from the global config cannot be suppressed by a child config — an empty `plugin: []` in the child is a no-op.

To control plugin loading per alias, the `plugin` key must live in the dir pointed to by `OPENCODE_CONFIG_DIR`:

| Alias | `OPENCODE_CONFIG_DIR` | oh-my-openagent | Model |
|---|---|---|---|
| `oc` | `~/.config/opencode-omo/` | ✅ loaded | opencode/big-pickle (Big Pickle, OpenCode Zen — free tier) |
| `oc-local` | `~/.config/opencode-local/` | ❌ not loaded | llamacpp/qwen3.6-35b-a3b-uncensored (default) or `qwen3.8-27b-uncensored-mtp-q4` (`--qwen38`) / `qwen3.6-27b-fable-fusion` (`--fable-fusion`) |

- `~/.config/opencode/opencode.json` — global base: providers (local llama.cpp + opencode Zen), MCP, compaction, plugins (engram-capture). `small_model: local/qwen3.6-35b-a3b-uncensored` for cheap tasks (compaction/title/summary). **No agent key.**
- `~/.config/opencode-omo/opencode.json` — `oc` only: `"model": "opencode/big-pickle"`, `"plugin": ["oh-my-openagent@latest"]`
- `~/.config/opencode-omo/oh-my-openagent.json` — symlink → `~/.config/opencode/oh-my-openagent.json`
- `~/.config/opencode-local/opencode.json` — `oc-local` (default) config: llama.cpp provider (renamed from "Ollama" — Ollama not installed) + explicit agent overrides (build, coder, plan, explore, general, compaction, title) all pointing to `llamacpp/qwen3.6-35b-a3b-uncensored`. Loads keepalive plugins, sqz, and compact-silent. Defines model entries for HauhauCS uncensored, standard, thinking, and qwen3.8.
- `~/.config/opencode-local-uncensored/opencode.json` — `oc-local --uncensored` config: identical to above but all agent overrides point to `llamacpp/qwen3.8-27b-uncensored-mtp-q4`. Uses separate DB (`opencode-local-uncensored.db`). `plugins/` is a symlink → `../opencode-local/plugins/`.
- `~/.config/opencode-local/plugins/keepalive.ts` — server plugin: sends 1-token pings every 30s for 10 min after activity, writes `active`/`idle` to `/tmp/oc-keepalive-state` (with 3 min eviction delay before marking idle)
- `~/.config/opencode-local/plugins/sqz.ts` — sqz compression plugin for oc-local
- `~/.config/opencode/plugins/engram-capture.ts` — engram auto-capture plugin: hooks 22 lifecycle events (session, messages, tool calls, file edits, todos, system prompt injection, compaction). Auto-searches engram on every user prompt and injects relevant context.
- `~/.config/opencode/tui.json` — global TUI settings: `display_thinking` keybind only. **No `plugin` array** — cto TUI plugin removed Jun 2026 (it was loading the cto harness for all opencode instances). If a future tui plugin is needed, scope it to the specific config dir's `tui.json`, not the global one.

**Gotchas:**
- The global config always loads first regardless of `OPENCODE_CONFIG_DIR`. `"plugin": []` in a child config is a no-op — it cannot suppress globally-installed plugins.
- Use `$HOME/.config/...` in aliases, **not** `$(realpath ~/.config/...)`. `realpath` dereferences the `~/.config` symlink to `/Volumes/DasWork/akaempf/.config`, which doesn't match opencode's internal `$HOME`-based paths — causing `OPENCODE_CONFIG_DIR` to be silently ignored.
- Must explicitly define the `build` agent in `opencode-local`. It's the agent shown in the footer and is not covered by `default`.
- **Exit message `oc -s undefined` bug**: `createEffect` in `session/index.tsx` fires before `--continue` navigates to the session, so `session()?.id` is initially `undefined`. Fix: guard with `if (!id) return` and use the captured `id` value. Also changed `opencode -s` → `oc -s` in the hint. Fixed in `~/repos/opencode-ts/packages/opencode/src/cli/cmd/tui/routes/session/index.tsx:339-356`.

### opencode Agent Models (oh-my-openagent.json)

Agent model assignments in `~/.config/opencode/oh-my-openagent.json`:

| Agent | Model | Notes |
|---|---|---|
| sisyphus | `opencode/big-pickle` | Main orchestrator; `displayName: "Sisyphus"` |
| sisyphus-junior | `opencode/big-pickle` | Task executor |
| librarian | `opencode/big-pickle` | Reference search; `fallback_models: [opencode/big-pickle]` |
| prometheus | `opencode/big-pickle` | Planning, `variant: max` |
| metis | `opencode/big-pickle` | Pre-planning analysis, `variant: max` |
| oracle | `opencode/big-pickle` | High-IQ reasoning, `variant: high` |
| hephaestus | `opencode/big-pickle` | `variant: medium` |
| momus | `opencode/big-pickle` | Plan critic, `variant: xhigh` |
| explore | `opencode/big-pickle` | Codebase grep |
| atlas | `opencode/big-pickle` | — |
| multimodal-looker | `opencode/big-pickle` | Media analysis |
| visual-engineering | `opencode/big-pickle` | Frontend/UI, `variant: high` |
| ultrabrain | `opencode/big-pickle` | Hard logic, `variant: high` |
| artistry | `opencode/big-pickle` | Creative/unconventional, `variant: high` |
| quick | `opencode/big-pickle` | Trivial tasks |
| writing | `opencode/big-pickle` | Docs/prose |
| unspecified-low/high | `opencode/big-pickle` | General tasks |

> Note: All agents use **`opencode/big-pickle`** (Big Pickle on OpenCode Zen, free tier — 200K context / 160K input / 32K output, cost $0). Migrated from github-copilot on 2026-08-06. The `opencode` Zen provider needs **no auth**: the fork falls back to `apiKey: "public"` when `provider.opencode.options.apiKey` is unset (see `provider.ts` `opencode` provider def). llama-server (port 11434) serves `oc-local` only.

### oh-my-openagent Plugin Settings

Non-agent settings in `~/.config/opencode/oh-my-openagent.json`:

| Key | Value | Notes |
|---|---|---|
| `default_run_agent` | `"sisyphus"` | Sets Sisyphus as default. `"none"` is NOT a valid sentinel — it would try to load an agent literally named "none". |
| `keyword_detector.disabled_keywords` | `["ultrawork"]` | Disables ultrawork keyword injection. Requires **omo 4.10.0+** — in 3.x this key is parsed but never read by `detectKeywordsWithType`. If upgrading from 3.x, clear the plugin cache: `rm -rf ~/.cache/opencode/packages/oh-my-openagent@latest` |
| `disabled_mcps` | `["lsp", "ast_grep"]` | Removes omo's always-connected built-in MCP servers. Both are redundant — opencode provides identical native tools (`lsp_diagnostics`, `lsp_goto_definition`, `ast_grep_search`, `ast_grep_replace`). No on-demand option exists for omo built-in MCPs; only full removal via this key. |

**`agents.sisyphus.displayName`**: Set to `"Sisyphus"` — removes the "Sisyphus - ultraworker" label from the TUI agent picker. Requires 5 bundle patches (applied; see below).

**omo `displayName` bundle patches** — omo 4.x bug: `displayName` overrides are respected by `remapAgentKeysToDisplayNames` (renames the agent map key) but not by `applyDefaultAgent`, `resolveAgentOrderDisplayNames`, `createAgentRank`, or `setAgentSortOrder`. Without patches, the renamed key mismatches `config.default_agent` and Sisyphus is pushed to the end of the agent list.

Five patches applied to `~/.cache/opencode/packages/oh-my-openagent@latest/node_modules/oh-my-openagent/dist/index.js`:

| Function | Change |
|---|---|
| `resolveAgentOrderDisplayNames` | Added `overrides` param → passes to `getAgentListDisplayName` |
| `reorderAgentsByPriority` | Added `overrides` param → passes to `resolveAgentOrderDisplayNames` |
| `createAgentRank` | Added `overrides` param → passes to `resolveAgentOrderDisplayNames` |
| `setAgentSortOrder` | Added `overrides` param; call site passes `pluginConfig.agents` |
| `finalizeAgentConfig` | After remap: reconciles `config.default_agent` to actual key if mismatched; passes `overrides` to `reorderAgentsByPriority` |

⚠️ **Patches are wiped whenever the omo bundle is replaced**, which happens:
- **omo auto-update**: opencode resolves `@latest` and downloads a newer version on startup
- **Manual cache clear**: `rm -rf ~/.cache/opencode/packages/oh-my-openagent@latest`

**Symptom**: TUI shows "Sisyphus - ultraworker" again, or a different agent becomes default.

Re-apply with (idempotent — safe to run even if already patched):
```bash
python3 ~/repos/little-coder-extensions/config/omo-displayname-patch.sh
```

### opencode Build & Update

opencode is built from source at `~/repos/opencode-ts` (fork of anomalyco/opencode, tracking `v.1.18.4` branch). Custom patches are committed locally but **never pushed** — they live as a local commit on top of upstream.

#### Upgrade process

```bash
cd ~/repos/opencode-ts

# 1. Stash local patches
git stash push -m "custom-patches-pre-upgrade-$(date +%Y%m%d)"

# 2. Pull upstream
git fetch origin dev && git rebase origin/dev

# 3. Re-apply patches (bun.lock will always conflict — take upstream)
git stash pop
# If bun.lock conflict:
git checkout --theirs bun.lock && git add bun.lock && git stash drop

# 4. Install deps (requires bun ≥ 1.3.14 — use ~/.bun/bin/bun, NOT devbox bun)
PATH="$HOME/.bun/bin:$PATH" bun install

# 5. Build darwin-arm64 only
rm -rf packages/opencode/dist
PATH="$HOME/.bun/bin:$PATH" bun run --cwd packages/opencode build --single

# 6. Install + re-sign (copy breaks codesign — must re-sign after cp)
# macOS 26+ (Tahoe): entitlements required — Bun JIT needs allow-unsigned-executable-memory
# or taskgated kills the binary with SIGKILL (Code Signature Invalid) before it starts.
cp packages/opencode/dist/opencode-darwin-arm64/bin/opencode ~/.opencode/bin/opencode
cat > /tmp/opencode-entitlements.plist << 'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>com.apple.security.cs.allow-unsigned-executable-memory</key>
    <true/>
    <key>com.apple.security.cs.disable-library-validation</key>
    <true/>
</dict>
</plist>
PLIST
codesign --force --sign - --entitlements /tmp/opencode-entitlements.plist ~/.opencode/bin/opencode

# 7. Verify
~/.opencode/bin/opencode --version

# 8. Commit the re-applied patches (no push)
git add -A -- bun.lock package.json \
  packages/app/src/context/settings.tsx \
  packages/core/src/v1/config/mcp.ts \
  packages/opencode/script/build.ts \
  packages/opencode/src/cli/cmd/mcp.ts \
  packages/opencode/src/cli/cmd/run/runtime.queue.ts \
  packages/opencode/src/cli/cmd/run/runtime.ts \
  packages/opencode/src/effect/runner.ts \
  packages/opencode/src/mcp/index.ts \
  packages/opencode/src/session/llm.ts \
  packages/opencode/src/session/processor.ts \
  packages/opencode/src/session/prompt.ts \
  packages/opencode/src/session/run-state.ts \
  packages/opencode/src/session/tools.ts \
  packages/opencode/test/session/compaction.test.ts \
  packages/opencode/test/session/prompt.test.ts \
  packages/opencode/test/session/snapshot-tool-race.test.ts \
  packages/schema/src/mcp-event.ts \
  packages/script/src/index.ts \
  packages/sdk/openapi.json \
  packages/sdk/js/src/v2/gen/types.gen.ts \
  packages/tui/src/component/dialog-mcp.tsx \
  packages/tui/src/component/dialog-status.tsx \
  packages/tui/src/component/prompt/index.tsx \
  packages/tui/src/context/sync.tsx \
  packages/tui/src/feature-plugins/sidebar/context.tsx \
  packages/tui/src/feature-plugins/sidebar/mcp.tsx \
  packages/tui/src/routes/session/index.tsx \
  packages/tui/src/util/presentation.ts
git commit -m "chore(local): apply custom patches on top of dev $(date +%Y%m%d)"
```

### ⚠️ Which binary/app actually gets updated by the steps above

The build steps in this section (`bun run --cwd packages/opencode build --single` → `cp` → `codesign` → `~/.opencode/bin/opencode`) **only rebuild the CLI/TUI single-file binary**. This repo produces multiple independent, separately-built artifacts from the same source tree — a source change does **not** automatically propagate to all of them:

| Artifact | Built from | Install location | Rebuilt by the steps above? |
|---|---|---|---|
| CLI / TUI (`opencode` command, what `oc`/`opencode` on PATH runs) | `packages/opencode` (+ `packages/tui`) | `~/.opencode/bin/opencode` | ✅ Yes — this is what steps 5-7 do |
| Desktop app (`OpenCode.app` / "OpenCode Dev") | `packages/app` (renderer UI) + `packages/desktop` (Electron shell) | `/Applications/OpenCode.app` | ❌ No — needs its own `bun run --cwd packages/desktop package:mac` (electron-builder) then reinstall the `.dmg`/`.app` to `/Applications` |
| `packages/app` settings (e.g. `showFileTree`/`showNavigation` defaults) | `packages/app/src/context/settings.tsx` | bundled inside the desktop app above | ❌ No — same as desktop app row; these are **not** TUI settings despite similar naming |

**Symptom if you forget this**: you change a `packages/app` or `packages/desktop` source file, rebuild+reinstall the CLI binary, verify the CLI works, but `/Applications/OpenCode.app` still shows old behavior — because that `.app` bundle is a separate, frozen electron-builder snapshot (check `stat -f "%Sm" /Applications/OpenCode.app` — it will show whenever it was last packaged, not today). Only rebuild/reinstall the desktop app if you actually touched `packages/app` or `packages/desktop`.

**Sanity check after any upgrade**: confirm which binary you're actually testing —
```bash
which opencode                          # should be ~/.opencode/bin/opencode
opencode --version                      # should match the build timestamp you just installed
stat -f "%Sm" /Applications/OpenCode.app  2>/dev/null  # if this exists and is stale, desktop-app changes won't show there
```

**`oc` / `oc-local` / `oc-local-tui` shell wrappers**: all three resolve to `~/.opencode/bin/opencode` (confirmed 2026-07-21) — no separate copy to keep in sync:
- `alias oc='OPENCODE_CONFIG_DIR=$HOME/.config/opencode-omo opencode'` (`~/.zshrc`) — `opencode` resolves via `PATH` to `~/.opencode/bin/opencode`.
- `alias oc-local='$HOME/bin/oc-local'` / `oc-local-tui` (same script) — hardcodes `OPENCODE_BIN="${HOME}/.opencode/bin/opencode"` internally (see `~/bin/oc-local`), then launches local llama.cpp-backed sessions with that binary.

Because both wrappers point at the same install path the standard upgrade steps (5-7 above) always cp/codesign into, **no extra step is needed to keep `oc`/`oc-local` current** — just confirm after upgrading with `which opencode` and `opencode --version` as shown above. Only re-check this if either script is ever edited to hardcode a different binary path.


**Notes:**
- `bun.lock` always conflicts on stash pop — always take upstream (`--theirs`) and let `bun install` regenerate
- **New event types / schema changes**: run `bun run script/generate.ts` from repo root (`~/repos/opencode-ts`) — regenerates `packages/sdk/openapi.json` and `packages/sdk/js/src/v2/gen/types.gen.ts` via `bun dev generate` + `./script/format.ts`. Takes ~1-2 min (formats the whole repo, including all `packages/web/src/content/docs/**` translations). This is **separate** from `packages/client`'s `bun run generate` (which only regenerates `src/generated`/`src/generated-effect` for the protocol client) — adding a new `Event.define(...)` requires the root script, not the client one, or TUI/app code referencing the new event type will fail `bun typecheck` with "Type '\"x.y\"' is not comparable to type ...".
- `codesign --force --sign - --entitlements /tmp/opencode-entitlements.plist` after `cp` is **required** — macOS 26+ (Tahoe) kills the binary (SIGKILL / "Code Signature Invalid" / Taskgated Invalid Signature, exit 137) without entitlements. Bun's JIT requires `com.apple.security.cs.allow-unsigned-executable-memory`; a bare adhoc signature (`--sign -` with no entitlements) is rejected at execution time by taskgated even though `codesign --verify` passes on-disk.
- Devbox/nix bun is frozen at 1.3.13 (read-only). Use `~/.bun/bin/bun` (standalone). If missing: `curl -fsSL https://bun.sh/install | bash`
- Patches are 23 files; upstream rarely modifies them — zero conflict risk on source files
- Do not `git push` — patches are local only

#### Custom patches (as of 2026-08-01, rebased on origin/dev tip)

**Committed `f653f52ff`** — `fix(tui): stop t/s readout from freezing on stalled streams` (2026-08-01): fixed the t/s readout appearing to "hang" — it only recomputed on `message.part.delta` arrival, so once the provider paused mid-turn (tool call, thinking, batched chunk gap >2s) the last computed number stayed frozen on screen indefinitely instead of reflecting the stall. Added a 250ms recompute timer (both footer and sidebar) that re-evaluates the rolling window on its own cadence, and clears the readout (`setTps(undefined)`) once the newest sample is >1.5s old, so it now updates live while streaming and disappears promptly when generation stalls or the turn goes idle — instead of showing a stale number. Live-verified via tmux against `oc-local`: t/s displayed and updated continuously during streaming (14-49 t/s observed depending on burst timing) and cleared on stall/idle.

**Committed `1a1b40268`** — `feat(tui): add global running-session indicator to footer` (2026-08-01): added a global `● N running` indicator to the HOME footer, counting ALL sessions with busy/retry status (not just the currently-viewed one), so a task running in the foreground or background always shows a visible "alive" signal. Reads `props.api.state.session.busyCount()` (`packages/tui/src/feature-plugins/home/footer.tsx`), backed by a new `busyCount()` on TuiState (`packages/plugin/src/tui.ts`) implemented in `packages/tui/src/plugin/adapters.tsx` from `sync.data.session_status` (the authoritative per-session status record — session objects themselves do NOT carry status). NOTE: this indicator renders on the **home** footer only, not the session-route footer.

> **⚠️ STALE-BINARY GOTCHA (2026-08-03)**: both fixes above were committed in source but the installed `~/.opencode/bin/opencode` predated `1a1b40268` (binary built 16:58 Aug 1; commit landed 17:51 Aug 1), so the running indicator silently "disappeared" until a rebuild. Symptom = source has the fix, binary doesn't. Fix = the standard rebuild/re-sign/reinstall (steps 5-7 in "opencode Build & Update") then RESTART running opencode processes (they hold the old binary in memory). This is the same failure class as any TUI change — a commit alone does nothing until `bun run --cwd packages/opencode build --single` + codesign + cp to `~/.opencode/bin/opencode`. Rebuilt & live-QA'd clean on 2026-08-03 (binary `v.1.18.4-202608031426`).

**Prior commit**: `fdbc0acc7` — `fix(tui): correct t/s calculation and highlight throughput readout` (2026-07-29). Fixed the footer/sidebar t/s display, which had degraded to showing 1-3 t/s instead of real throughput (~70-100 t/s) because the algorithm counted `message.part.delta` events assuming 1 event = 1 token — an assumption that broke once the provider started coalescing multiple tokens per streamed delta. Now measures character length delivered per rolling 2s window instead. Also restyled the t/s/tok/s readout black-on-yellow (footer + sidebar) and the sidebar's other text (tokens/% used/cost) bright white. Commit is local-only (not pushed, per repo policy) — see `git log --oneline -5` in `~/repos/opencode-ts`.

**Package restructure gotcha**: upstream split the old `packages/opencode/src/cli/cmd/tui/**` tree into its own top-level `packages/tui/` package sometime after May 2026. All TUI-related patch paths below reflect the new location. If a future rebase conflicts on TUI files, check `packages/tui/src/...` first, not the old `cli/cmd/tui` path.

**Squash-before-rebase strategy**: when the local commit count exceeds ~5-10, `git rebase origin/dev` will replay every historical local commit (including long-superseded ones), causing massive spurious conflicts. Instead: `git reset --soft <merge-base>` → single `chore(local)` commit → `git rebase origin/dev`. This reduces the rebase to one commit and only real overlapping diffs conflict.

| File | Purpose |
|---|---|
| `script/build.ts` | Codesign darwin binary after build (JIT entitlements) |
| `src/cli/cmd/run/runtime.queue.ts` | Deliver bypass-queue path (`deliver?` callback) — takes priority over upstream's visible footer-queue when available |
| `src/cli/cmd/run/runtime.ts` | Wire `deliver` callback into `runPromptQueue` call (uses `ctx.sdk.session.promptAsync`) |
| `src/effect/runner.ts` | `inputVersion` counter + `setActiveAbort`/`clearActiveAbort` |
| `src/session/run-state.ts` | `RunState` service tracking `inputVersion`, `setActiveAbort`/`clearActiveAbort` |
| `src/session/prompt.ts` | Re-enter loop after user interrupt (checks `inputVersion`); combined with upstream's orphaned-tool-warning logging |
| `src/session/llm.ts` | Pass `abort` signal into LLM stream |
| `src/session/processor.ts` | Treat `AbortError` as `userInterrupted` (checked before upstream's `Effect.logError`) |
| `src/session/tools.ts` | MCP resource tools (`list_mcp_resources`/`read_mcp_resource`/etc); `checkPendingUserMessage` interrupt check via `processor.setUserInterrupted()`; combined with upstream's `connectForPrompt` keyword-trigger call |
| `src/mcp/index.ts` | Word-boundary keyword matching (`\b` regex); `includeTools`/`excludeTools` filtering in `tools()`; `deferredMcpNames` tracking; `SessionStatus.Event.Idle` subscription via `EventV2Bridge` (`events.subscribe`/`events.publish`, not the old `Bus` service) to start linger; `onSessionIdle()` method; publishes new `McpEvent.Updated` (`mcp.updated`) on every status transition (connect/disconnect/deferred/failed/OAuth/prompt-trigger) so clients can refresh in realtime instead of only at bootstrap. **2026-08-03**: `StatusConnected` schema gained `toolCount` (optional number); `status()` attaches the *effective post-filter* tool count (after `includeTools`/`excludeTools`, same logic as `tools()`) to every connected entry via `effectiveToolCount()`/`withToolCount()` helpers, so clients show per-server tool counts. Requires SDK regen (`bun run build` in `packages/sdk/js`, NOT `packages/client generate`) so `toolCount` reaches `@opencode-ai/sdk/v2` `McpStatus` |
| `packages/schema/src/mcp-event.ts` | New `Updated` event (`type: "mcp.updated"`, empty payload), added to `Event.inventory(...)` — auto-registered via existing `McpEvent.Definitions` spread in `event-manifest.ts` |
| `packages/tui/src/context/sync.tsx` | Subscribes to `mcp.updated`, refetches `sdk.client.mcp.status(...)` into the store — mirrors the existing `lsp.updated` handler. Makes the sidebar MCP list (which already reads the store via a reactive memo) update live instead of only once at bootstrap |
| `packages/core/src/v1/config/mcp.ts` | Add `includeTools`/`excludeTools` to MCP server schema |
| `src/cli/cmd/mcp.ts` | Show "deferred" status text for on-demand MCPs in `/mcp` commands |
| `packages/tui/src/component/dialog-mcp.tsx` | `/mcps` dialog: show `◎ On-demand` (yellow) for deferred servers instead of `○ Disabled` |
| `packages/tui/src/component/dialog-status.tsx` | Show `(deferred)` badge for on-demand MCPs in status dialog |
| `packages/tui/src/feature-plugins/sidebar/mcp.tsx` | Yellow color for deferred MCPs in sidebar |
| `packages/tui/src/routes/session/footer.tsx` | **2026-08-03**: session-footer `⊙ N MCP` connected count made reactive — `Object.values(...).filter(x=>x.status)` didn't re-run when `reconcile()` flipped a nested `.status` in place; changed to `Object.keys(...)` + explicit `sync.data.mcp[key]?.status` leaf read (matches how the sidebar's per-row read tracks nested store changes) |
| `packages/sdk/js/src/v2/gen/types.gen.ts` | **2026-08-03**: regenerated (`bun run build` in `packages/sdk/js`) after adding `toolCount` to `StatusConnected` — `toolCount` now on `MCPStatusConnected` in the v2 SDK types the TUI imports. NOTE: the correct regen path is `packages/sdk/js` build (openapi.json → hey-api), NOT `bun run generate` in `packages/client` (different/older SDK, no effect on `@opencode-ai/sdk/v2`) |
| `packages/tui/src/component/prompt/index.tsx` | Live t/s display with 2s sliding window (character-length-weighted, not raw event count — see 2026-07-29 fix below); MCP names shown in footer on `mcp.tools.changed` event; 10s linger starts on `session.idle` — merged around upstream's renamed `TuiEvent.PromptAppend` workspace-filtered event handler. t/s text styled black-on-yellow (`RGBA.fromHex("#000000")` fg, `theme.warning` bg). **2026-08-01**: added a 250ms recompute timer so the readout keeps live-updating between deltas and clears itself if no delta arrives for >1.5s, instead of freezing on the last value (see fix above). **2026-08-03**: (a) prompt bar now renders `⊙ name(toolCount)` instead of name-only — `displayedMcps` signal changed `string[]` → `{name, toolCount?}[]`, reading `toolCount` off connected `McpStatus` (coerce hey-api's `number\|"NaN"\|"Infinity"` union with `typeof raw === "number"`); (b) boot-population made reactive — the one-shot `applyConnected(connectedMap(sync.data.mcp))` at setup missed the async-hydrated store (empty at mount), so wrapped in `createEffect(on(() => connectedMap(sync.data.mcp), ...))`; (c) `session.idle` handler no longer `applyConnected(new Map())` (which cleared eager servers like engram that stay connected) — now re-syncs from `sdk.client.mcp.status()` so still-connected servers persist while disconnected keyword servers linger out; (d) t/s stale branch no longer calls `setTps(undefined)` — the last readout stays visible through pauses/stalls (tool calls, thinking) and clears only on idle (task finish) |
| `packages/tui/src/feature-plugins/sidebar/context.tsx` | Add live `tok/s` line under the sidebar Context section, measured from `message.part.delta` character length in a rolling 2s window (see 2026-07-29 fix below) — deliberately not a `time.completed - time.created` average, since that includes request/queue latency before the first token and understates throughput on short responses. tok/s styled black-on-yellow; all other sidebar text (Context, tokens, % used, cost) styled bright white (`#ffffff`) instead of `theme.textMuted`. **2026-08-01**: same 250ms recompute-timer + 1.5s stale-clear fix as the footer. **2026-08-03**: t/s stale branch no longer calls `setTps(undefined)` — last readout stays visible through pauses/stalls, clears only on idle (same fix as prompt bar; the two t/s impls are DUPLICATED and must be changed together) |
| `packages/tui/src/routes/session/index.tsx` | **Sidebar default changed `"auto"` → `"always"`** (kv-persisted per-machine; see gotcha below); exit-message undefined-id guard now applied to upstream's own `sessionEpilogue()`/`setEpilogue()` (upstream built an equivalent feature — the old inline `exit.message.set(...)` block was removed as a duplicate) |
| `packages/tui/src/util/presentation.ts` | `sessionEpilogue()` "Continue" hint changed `opencode -s` → `oc -s` to match the alias |
| `packages/app/src/context/settings.tsx` | Desktop/web app defaults: `showFileTree: true`, `showNavigation: true` (unrelated to TUI sidebar) |
| `test/session/*.test.ts` | Mock updates for new MCP interface methods (`connectForPrompt`, `onSessionIdle`, `resourceTemplates`) |
| `packages/script/src/index.ts` | Warn (not throw) on bun version mismatch |
| `bun.lock` / `package.json` | Lockfile + version bump artifacts |
| `packages/core/src/config/experimental.ts` | **2026-08-06**: added `model_fallback` section (`ModelFallback` schema) — `enabled`, `freeOnly`, `cloudOnly`, `maxSwitches` (default 3), `stallTimeoutMs` (default 120000), `triggers` (default: `RateLimit`, `QuotaExceeded`, `ProviderInternal`, `Transport`) |
| `packages/core/src/session/runner/model-fallback.ts` | **2026-08-06** (new): model-fallback pool logic — `candidates()` filters the available model catalog (free-only/cloud-only when configured), `triggered()` matches an `LLMError` reason against configured triggers, `nextAfter()` picks the next candidate after the current model in pool order with a per-session switch budget (`maxSwitches`) |
| `packages/core/src/session/runner/llm.ts` | **2026-08-06**: model-fallback wiring in `SessionRunner.runTurnAttempt` — a stall watchdog (`Stream.timeoutOrElse` on the provider stream, `stallTimeoutMs`) plus any provider `LLMError` matching a trigger routes through `attemptFallback()` which durably switches `session.model` (publishes `SessionEvent.ModelSwitched` + `Retried`), then dies with `TurnTransitionError {ContinueAfterModelFallback, step}` so `runTurn`/`runAfterOverflowCompaction` re-run the same step against the new model |
| `packages/core/test/model-fallback.test.ts` | **2026-08-06** (new): unit tests for `ModelFallback` — settings defaults/overrides, trigger matching, pool filtering (free/cloud/status), cost+release sort, `nextAfter` budget math — 17 tests, all pass |

**`experimental.model_fallback` enablement gotcha (2026-08-06)**: the model-fallback feature above is **off by default** — `ModelFallback.settings()` defaults `enabled` to `false` (`packages/core/src/session/runner/model-fallback.ts`), and `llm.ts` gates both the stall watchdog and the failure path on it (`fallbackSettings.enabled`). It only activates when the config sets `"experimental": { "model_fallback": { "enabled": true } }` (optional: `freeOnly`, `cloudOnly`, `maxSwitches`, `stallTimeoutMs`, `triggers`). **Gotcha**: config is read once at process startup — `Config.entries()` returns a captured snapshot (`packages/core/src/config.ts` ~L214) and `fallbackSettings` is bound once per SessionRunner (`llm.ts` ~L115) — so editing the config does **not** hot-apply to running sessions; they need a restart to pick it up. Enabled in `~/.config/opencode/opencode.json` on 2026-08-06.

**Sidebar-always gotcha**: the `sidebar` value is persisted per-machine in `~/.local/state/opencode/kv.json` (`useKV` in `packages/tui/src/context/kv.tsx` — only applies the code default when the key is `undefined` in the store). Changing the default in source will **not** affect existing installs with a persisted `"hide"`/`"auto"` value. To force it: delete/edit `~/.local/state/opencode/kv.json` (back it up first — it also holds theme, timestamps, and other TUI prefs), or toggle the sidebar once in the TUI (persists the new value going forward).

**`animations_enabled` = the "is opencode alive?" spinner (set `true`, 2026-08-03)**: `~/.local/state/opencode/kv.json` → `"animations_enabled"` controls whether the busy status indicator below the footer is an **animated moving spinner** (`true`) or a **frozen static `[⋯]`** (`false`). The busy status area (`packages/tui/src/component/prompt/index.tsx` ~L1641-1719) always renders during a task — it shows the indicator + `esc interrupt` on the right — but with `animations_enabled:false` the indicator is a motionless `[⋯]` that *looks dead even while the task is actively streaming*, so it reads as "no status indicator / opencode looks hung". This is the single source of the liveness signal (with animations off there is no separate moving token/elapsed readout in that area either — only the static `[⋯]`).
- **Symptom**: user reports "the status indicator below the footer is missing/removed" even though the footer + t/s readout render fine (t/s is a separate element and unaffected). Screenshot shows `... · 29.2 t/s` then `⋯] esc interrupt` — proof the area IS rendering, just not animating.
- **Fix**: set `"animations_enabled":true` in `~/.local/state/opencode/kv.json`. No rebuild needed. **kv.json is read once at startup and held in memory — RESTART the opencode session for it to take effect.**
- **History**: this key was set to `false` on 2026-07-28 (predates all the t/s / running-indicator work) and was the flagged-but-dismissed "red herring" in the 2026-08-01 sessions. It turned out to BE the actual cause of the perceived "missing status indicator", not the stale binary. Set back to `true` on 2026-08-03.
- **Not the same as** the `● N running` HOME-footer aggregate (commit `1a1b40268`) — that is a home-screen-only cross-session busy counter; the per-session busy spinner described here is what appears below the footer inside an active session.

### Memory Save Fix (resolved — engram-only since May 2026)

Previous dual-system (engram + mem0) issues are fully resolved. Engram is the only memory server. No Ollama, no Qdrant, no mem0.

### Keepalive Status Indicator

Tracks whether the model is hot in Metal GPU memory. Implemented in `perf-status` extension and `keepalive.ts` plugin. Both send active pings every 30s and reset the idle timer on success, maintaining the hot window indefinitely.

- `keepalive ✓` (green/success): Model is hot in Metal VRAM. Pings are active and idle timer is healthy.
- `keepalive ⟳` (yellow): Pings stopped, eviction in progress (~3 min wait).
- `keepalive idle` (red/error): More than 13 minutes since last activity — Metal has evicted the model weights.
- **Provider-aware**: Only shown for local providers (`llamacpp`). Remote providers (github-copilot) hide the status entirely.
- **Auto-restart**: Any prompt submission or successful ping resets the idle timer.

### Status Bar: Token Throughput & Turn Counter

The `perf-status` extension (`~/.pi/agent/extensions/perf-status/index.ts`) displays live generation speed and turn count in the footer status bar:

```
63.4 t/s T2
```

- **t/s**: Tokens per second measured client-side from streaming `text_delta` events (2-second sliding window). Each SSE chunk from llama-server = 1 token. Measures ~20-25% lower than server-side `predicted_per_second` due to network/event-loop overhead.
- **T{n}**: Turn number within the current agent loop. Resets to 0 on each new user message. Increments on each `turn_start` (tool-use loops = multiple turns).

After streaming ends, the last t/s value persists alongside the turn count. Between responses, only the turn counter is shown.

Typical values:
- Short responses: 60-85 t/s (less KV cache pressure)
- Long coding responses: 42-47 t/s
- High context (>80%): 20-35 t/s

To verify against server-side ground truth:
```bash
curl -s http://127.0.0.1:11434/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"model":"qwen3.6-35b-a3b","messages":[{"role":"user","content":"Count 1 to 20"}],"max_tokens":100,"stream":false}' \
  | python3 -c "import json,sys; print(json.dumps(json.load(sys.stdin)['timings'], indent=2))"
```

### includeTools / excludeTools

Tool filtering is built into opencode's MCP schema (`config/mcp.ts`). Each MCP server entry in `opencode.json` supports:

- **`includeTools`**: Whitelist — only these tools are registered when activated. Unset = all tools.
- **`excludeTools`**: Blacklist — hide these tools from the model when activated. Applied after `includeTools`.

When context7 activates, `includeTools` is unset (all tools available), but `excludeTools` hides `webfetch` and `websearch` — forcing the model to use context7's MCP tools instead of its familiar built-in tools. Tools are restored at `agent_end` / MCP disconnect.

For servers like `filesystem`, `includeTools` can be set to only expose `read_text_file`, `write_file`, `search_files`, etc. — preventing the model from listing arbitrary directories.

### Config File

File: `~/little-coder/.mcp.json`

4 servers configured in `.mcp.json` (engram via opencode.json; sqz is opencode-only, excluded from little-coder via `excludeServers`):

| Server | Command | Tools | Activation | excludeTools |
|---|---|---|---|---|
| github | `mcp-server-github` | all | keyword | — |
| filesystem | `mcp-server-filesystem` | all | keyword (move/rename/copy/tree/metadata) | — |
| context7 | `https://mcp.context7.com/mcp` (remote) | all | keyword (how to use/docs/api reference) | WebSearch, exa-websearch, WebFetch |
| engram | `engram mcp` | 6 (includeTools) | keyword | — |

**keyword activation strategy:**
- **context7**: activates on docs/library/api intent → hides websearch via `excludeTools` so model can't fall back to it
- **filesystem**: activates only for move/rename/copy/tree/metadata — base tools (Read/Edit/Bash) handle plain reads/writes
- All others: activate on explicit server-name or domain keywords

At startup: 0 MCP tools active. Memory is handled entirely by engram (MCP, keyword-activated) and the opencode native plugin for auto-capture and system prompt injection.

### Skill Cards (`~/little-coder/skills/tools/`)

| Card | Triggers on | Purpose |
|---|---|---|
| `context7.md` | library/docs/api lookup intent | Two-step workflow (resolve → get-library-docs), common library IDs, `mcp_activate("context7")` hint |
| *(plus 12 base tool cards)* | tool errors / intent | Read, Write, Edit, Bash, Grep, Glob, WebFetch, Browser* |

- **2026-09-20 — grep/glob cards neutered (local-model loop fix)**: the local LLM looped whenever the harness steered it to the `grep`/`glob` tools. Root cause: `skill-inject`'s `INTENT_MAP` (`~/little-coder/.pi/extensions/skill-inject/index.ts`) mapped `find/search/grep/glob` keywords → grep/glob cards, which were injected at the conversation TAIL every turn — overriding the front-loaded system-prompt rules (CLAUDE.md/AGENTS.md). Fix: (1) removed those 4 intent entries from `INTENT_MAP` (with a why-comment so they aren't "restored"); (2) rewrote `~/little-coder/skills/tools/grep.md` + `glob.md` card bodies to say **DO NOT USE**, pointing at `bash sed -n '1,200p'` / `cat` / `read` with offset+limit, so any residual injection (recency/error-recovery) reinforces the rule instead of contradicting it; (3) synced the mirrored map + test in `skill-inject/selector.test.ts` ("predicts nothing for search intents"). Verdict: this restores the head/tail balance — nothing moved in the system prompt, but the tail no longer carries a counter-signal. ~/CLAUDE.md + AGENTS.md rules (head) now hold. If the model still reaches for grep/glob after testing, next layer is a compact-aware tail-rule extension in `~/.config/little-coder/extensions/` (inject once per session + re-inject on `session_compact`, ~150 tok/session — NOT the every-turn variant). Do NOT use `LITTLE_CODER_INJECT_MODE=system` for this (KV-cache nuke every turn).

### Environment Variable Resolution

`.mcp.json` supports:
- `{env:VAR_NAME}` — resolve from process environment
- `inherit:VAR_NAME` — pass through from parent process
- `excludeServers: ["name", ...]` — top-level array; servers listed here are stripped from the opencode.json merge and never registered in little-coder

## Scripts

### `~/bin/lc`

Launch wrapper for little-coder:
- Clears jiti cache
- Detects llama-server vs Ollama backend
- Warms up model on launch (1-token inference to page model into Metal VRAM)
- **Default model (2026-10-12)**: `--provider llamacpp --model qwen3.8-27b-uncensored-mtp-q4` (was `qwen3.6-35b-a3b-uncensored`; `--moe` selects qwen3.6). Any args are passed through to little-coder verbatim.
- The old multi-variant flags (`--qwen36-moe` etc.) were deleted — the `--qwen36-moe` branch also contained an invalid bash array append (`LC_ARGS+=--provider llamacpp ...`) that would have crashed with exit 127. Unknown flags now fall through to little-coder.
- Auto-starts the server via `start-qwen36-moe.sh --uncensored start` when `/tmp/llama-server.pid` is dead; switches a stale server if a different model is loaded.
- **2026-09-11 — voice-llm guard fixed (pgrep pattern)**: the voice-llm keep-alive check used `pgrep -f "python3\.14.*voice_llm.py"`, which NEVER matched a launchd/Terminal-spawned instance — macOS argv shows the *resolved* framework path (`/opt/homebrew/Cellar/python@3.14/3.14.7/.../Python voice_llm.py`), not `python3.14`. Result: every `lc` launch falsely reported "voice-llm not running — starting it..." and fired a redundant `start-voice-llm.sh start` (harmless noop once the manager was idempotent, but noisy and wrong). Fixed to `pgrep -f "voice_llm\.py"` (script name only — the stable discriminator). Same bug was fixed in `~/bin/start-voice-llm.sh`'s `voice_llm_running()`/`voice_llm_pid()`.
- **2026-09-11 — voice-llm now runs under a LaunchAgent** (`~/Library/LaunchAgents/com.akaempf.voice-llm.plist`): `~/bin/lc` no longer needs to start it at all — the agent (RunAtLoad + KeepAlive) keeps it always up, and the guard above is a belt-and-suspenders noop. CRITICAL TCC constraint: the plist must run via `/usr/bin/open -W -a Terminal ~/bin/start-voice-llm.command` — a bare Homebrew python spawned directly by launchd is SILENTLY denied microphone access (TCC attributes the grant to the responsible GUI app; a raw binary has none → ffmpeg capture hangs 16 s, no prompt, no error). Routing through Terminal.app inherits its existing mic grant. `start-voice-llm.sh stop` = `launchctl bootout` + kill run loop + kill app (the self-healing `run` loop would otherwise resurrect it on any rc≠0 kill).
- **2026-10-20 — voice-llm “won't work with lc” = wedged agent + missing log; log routing fixed + trigger regression locked**: symptom was voice-bridge apparently dead, but the bridge was fine. The **sender** was down: `com.akaempf.voice-llm` showed `state = running` (pid = `/usr/bin/open`) yet **no `voice_llm.py` process existed** and no mic capture since Sep 11 (`launchd.out.log` ended `Goodbye!`). Cause = the documented wrapper trap: launchd supervises `/usr/bin/open -W -a Terminal`, which stays alive while the Terminal window is open, so KeepAlive never refires after the `run` loop exits. `start-voice-llm.sh stop && start` recovered it. **Log-routing fix**: `do_run` now pipes the app through `2>&1 | tee -a /tmp/voice-llm.log`, so the log file exists for launchd starts too — previously app output lived only in the Terminal window (README L160), yet `do_start`'s failure path already did `tail -20 "$LOG"`, so failures were undiagnosable. `pipefail` preserves crash-restart semantics (verified: rc propagates, `|| rc=$?` guards `set -e`). **Trigger over-match NOT a bug**: the Sep 11 log line `'i'm sorry.' -> matched 'llm'` predates the fix that removed natural-word aliases; current `LC_ALIASES_ANYWHERE` word-boundary matching correctly returns None for "I'm sorry"/normal/warm/calm/palm/overwhelm and still matches `llm`/`l l m`/`ell em`/`ellem`/`elm` (verified live). Added regression tests `test_match_trigger_ignores_natural_words` + `test_match_trigger_accepts_spelled_out_llm` (57 pass). SUPERVISION TRAP FIXED 2026-10-20 (see next bullet).
- **2026-10-20 — voice-llm supervision rearchitected (wrapper-trap fix)**: launchd no longer supervises `/usr/bin/open -W -a Terminal` (which outlives a clean inner exit → job stuck `running` forever while `voice_llm.py` is dead — the 2026-09-11 outage). New design: **launchd supervises `~/bin/voice-supervisor.sh`** (plist `ProgramArguments` + `KeepAlive=true`), which (1) writes a unique marker to `/tmp/voice-llm-supervisor.marker`, (2) `open -a Terminal ~/bin/start-voice-llm.command` (still via Terminal so TCC attributes the mic grant to Terminal.app; **no `-W`**), (3) `pgrep`s the run loop by `start-voice-llm.sh run <marker>` and blocks with a `kill -0` poll (NOT `wait` — Terminal reparents the run loop to `ppid=1`), then (4) exits (after `pkill voice_llm.py` to reap the `tee` pipeline’s orphan), which makes KeepAlive restart the chain. `.command` reads the marker file and passes it to `run` (argv/env do NOT survive `open`→Terminal). **Correction to Oracle’s first draft:** `KeepAlive {SuccessfulExit:false}` is WRONG here — it restarts only on *non-zero* exit, and the supervisor exits 0, so launchd never refired (verified: `state = not running`, `last exit code = 0`). Must use unconditional `KeepAlive=true`; `start-voice-llm.sh stop` still fully halts because it does `launchctl bootout` FIRST. **Verified:** kill run loop → launchd restarts supervisor+run+python in ~3s (`runs=2`), mic still captures (Terminal in spawn chain preserves TCC), no orphans; `stop` → all three gone + agent unloaded + no resurrection; `start` → full chain back. Note: voice_llm.py is spawned by the run loop in a Terminal window; the launchd `StandardOut/ErrorPath` logs now capture the supervisor’s own messages.
- **2026-08-21 — fixed stale 49k context window**: `lc --list-models` kept showing old models at 49.2K/32.8K (and no uncensored entry) because an outdated copy of the provider extension renamed `~/.pi/agent/extensions/llama-cpp-provider.disabled` was STILL being loaded — `little-coder.mjs` global-extension discovery (~line 226) loads EVERY subdir under `~/.pi/agent/extensions/` that has a `package.json` (`pi.extensions` manifest → `dist/index.js`); the `.disabled` name suffix is not special-cased anywhere. That copy's stale re-registration of provider `llamacpp` (4 hardcoded static models, ctx 16384–49152) clobbered the bundled repo extension's correct registration (models.json/user-override, 131072 + live `/props` probe). Fix: moved the dead copy out of the extensions dir to `~/.pi/disabled-extensions/llama-cpp-provider.disabled`. Rule: to disable a global extension, REMOVE it from `~/.pi/agent/extensions/` — renaming in place does nothing. Verified: `lc --list-models` shows exactly one llamacpp row — `qwen3.6-35b-a3b-uncensored 131.1K 8.2K`.
- **2026-09-17 — stale 49k context window RECURRED (symlink re-added)**: the 2026-08-21 bug came back. A symlink `~/.pi/agent/extensions/llama-cpp-provider` → `~/.config/little-coder-patches/extensions/llama-cpp-provider` was re-created 2026-09-13 20:59 (the Aug-21 fix moved the copy to `~/.pi/disabled-extensions/`, but the patches-dir source still carried `package.json` → `"pi": {"extensions": ["./dist/index.js"]}`, a bundle built May 19 with `contextWindow: 49152`). `bin/little-coder.mjs` section 4c-global loads `package.json.pi.extensions` in preference to `index.ts` and `continue`s past it — so the stale bundle re-registered provider `llamacpp` with 4 static models (ctx 16384–49152), **clobbering** the fork's bundled live-probe provider: `lc --list-models` showed `qwen3.6-35b-a3b 49.2K` and NO `-uncensored` row. (The bundle's `LC_PROVIDER_REGISTERED` guard is dead code — nothing sets that var.) **Durable fix 2026-09-17**: (1) removed the symlink from `~/.pi/agent/extensions/`; (2) neutralized the stale bundle — renamed `dist/index.js` → `dist/index.js.stale-bak-20260917` in BOTH `~/.config/little-coder-patches/extensions/llama-cpp-provider/` and `~/repos/little-coder-extensions/global/llama-cpp-provider/` (hardlinked, same inode → both names renamed) so a future relink finds no manifest target and the extension is skipped; (3) removed its entry from `~/.pi/agent/settings.json` → `extensions[]`. Verified: `little-coder --list-models` shows exactly one llamacpp row — `qwen3.6-35b-a3b-uncensored 131.1K 8.2K`. Authoritative registration is the fork's BUNDLED provider (`~/little-coder/.pi/extensions/llama-cpp-provider/{config.ts,index.ts}`), which reads `~/little-coder/models.json` + the `~/.config/little-coder/models.json` override (per-provider replace) and live-probes `/props` → 131072. NOTE: `/opt/homebrew/lib/node_modules/little-coder` is a SYMLINK to `~/little-coder` (production repo). Rule: to disable a global extension REMOVE it from `~/.pi/agent/extensions/`; NEVER re-add the patches-dir `llama-cpp-provider`.

- **2026-10-19 — Gemma4-26B-A4B MoE added; three defects blocked it**: `lc`'s default `MODEL` was pointed at `gemma4-26b-a4b-qat-moe`, but it could not launch until all three were fixed: (1) **`lc`'s `start_server_for()` case table had no `gemma4-26b-a4b-qat-moe)` branch** — it fell through to `*)` and aborted with `✗ unknown model for server start: gemma4-26b-a4b-qat-moe`; added `gemma4-26b-a4b-qat-moe) start-gemma4-moe.sh start ;;`. (2) **`start-gemma4-moe.sh` carried stale llama.cpp spec-dec flags** — `--spec-type draft-draft` (invalid) and `--draft <path>` (this flag was REMOVED from llama.cpp), so the server died at argument parsing with `unknown speculative type: draft-draft`; fixed to `--spec-type draft-mtp --spec-draft-model <path>`. (3) **`~/.config/little-coder/models.json` had no `llamacpp` entry for the id**, so little-coder printed `Warning: Model "gemma4-26b-a4b-qat-moe" not found for provider "llamacpp". Using custom model id.`; added the entry (`contextWindow: 131072`, `compat.vision: true` — mmproj present, `reasoning: false` — server runs `--reasoning off` + the no-think template). Rule reinforced: the dispatch tables in `~/bin/lc` **and** `~/bin/oc-local` are **duplicated, not shared** — add any new model to BOTH or the wrappers drift. When a launcher's model changes, also add/verify the matching `~/.config/little-coder/models.json` id or lc warns and falls back to a custom id.

### `~/bin/start-qwen38-27b.sh`

**Current default launcher** for the Qwen3.8 dense+MTP stack (invoked by `~/bin/lc` → `start_server_for`). Manages the server that both `lc` and `oc-local` connect to.

- `start-qwen38-27b.sh {q4|q6} {start|stop|restart|status} [ctx_size]` — `q4` = Q4_K_P (17GB, 65K ctx, default), `q6` = Q6_K_P (24GB, 16K ctx). `ctx_size` is an optional override (4096-262144).
- Writes PID to `/tmp/llama-server.pid`, model name to `/tmp/llama-server.model` — `~/bin/lc` reads both to decide whether to start or switch servers.
- Passes **`--alias "$MODEL_ALIAS"`** and **`--chat-template-file ~/.llama/templates/qwen36-uncensored-no-think.jinja`**. Both added 2026-10-02; see the Qwen3.8 section for why each is required. The `--chat-template-file` absence was the real cause of "oc-local and lc don't connect" (HTTP 500 `Jinja Exception: System message must be at the beginning.`), and the missing `--alias` was a secondary model-resolution defect.
- Flags: `--reasoning off --spec-type draft-mtp --flash-attn on --cache-type-k q4_0 --cache-type-v q4_0 --ctx-size 65536 --batch-size 2048 --ubatch-size 2048 --threads 14 --numa distribute --parallel 1 -ngl 99 --temp 0.4 --top-p 0.95 --top-k 20 --min-p 0.05 --mmproj <vision>`
- Unlike the MoE script it has **no `--no-warmup`**; `--metrics` is on.
- `~/bin/start-llama-cpp.sh` is a one-line delegate to `start-qwen36-moe.sh` (MoE path), **not** to this script.

### `~/bin/start-qwen36-moe.sh`

Single source of truth for managing llama-server. **Since 2026-08-21 this manages ONLY the uncensored HauhauCS variant** — an earlier same-day rewrite dropped multi-variant support and broke `lc` (its `start-qwen36-moe.sh --uncensored start` call hit the usage branch → exit 1 → `set -e` killed the wrapper before little-coder launched). Fix: leading `--*` flags are shifted off and ignored before parsing `start|stop|status`.

- `start-qwen36-moe.sh [flags] [start]` → HauhauCS Q4_K_P uncensored (any leading `--uncensored`/`--qwen38`/etc. tolerated and ignored)
- `start-qwen36-moe.sh stop` / `status`
- **`--alias "$MODEL_NAME"`** (added 2026-08-21): makes `/v1/models` report the short id (`qwen3.6-35b-a3b-uncensored`) instead of the full GGUF path — keeps models.json, the llama-cpp-provider extension probe, and pi's model lookup all in agreement (no "Model not found" warning, registered 131k ctx + thinkingFormat apply).
- Writes PID to `/tmp/llama-server.pid`, model name to `/tmp/llama-server.model`
- Flags: `--reasoning off --no-warmup --flash-attn on --cache-type-k q4_0 --cache-type-v q4_0 --ctx-size 131072 --ubatch-size 4096 -ngl 99 --parallel 1 --chat-template-file ~/.llama/templates/qwen36-uncensored-no-think.jinja --mmproj ~/.llama/models/mmproj-Qwen3.6-35B-A3B-Uncensored-HauhauCS-Aggressive-f16.gguf --temp 0.4 --top-p 0.95 --top-k 20 --min-p 0.05 --mirostat 1 --mirostat-ent 0.5`
- **2026-11-01 — vision added; wrong mmproj crashed the server**: `--mmproj` now points at `mmproj-Qwen3.6-35B-A3B-Uncensored-HauhauCS-Aggressive-f16.gguf` (858MB, from the same HauhauCS repo). The projector **must** match the text model's hidden size: `clip.vision.projection_dim` (2048) == `qwen35moe.embedding_length` (2048). The first attempt reused the Qwen3.8-27B mmproj (projection_dim **5120**) on the assumption that a shared `qwen3vl_merger` projector arch meant compatibility — it does not, because the projector's output width is bound to the text model's embedding size. Symptom: `E mtmd_init_from_file: error: mismatch between text model (n_embd = 2048) and mmproj (n_embd = 5120)` → `E srv load_model: failed to load multimodal model` → exit. **The `GGML_ASSERT([rsets->data count] == 0) failed` backtrace from `ggml-metal-device.m:657` is a red herring** — it fires during `exit()` cleanup after the load error, not a Metal/GPU fault. Verify projector compatibility before swapping: `gguf_dump` the text model (`*.embedding_length`) and the mmproj (`clip.vision.projection_dim`) and compare. After a good load, `/props` reports `modalities: {vision: true, video: true, audio: false}`.
- Historical multi-variant interface (`--qwen36-moe`, `--fable-fusion`, `--qwen38`) removed by the 2026-08-21 rewrite; GGUFs remain on disk if ever needed again.
- **`~/repos/little-coder-extensions/scripts/start-qwen36-moe.sh` consolidation (2026-07-30)**: this repo copy (invoked by `oc-local`'s `WARMUP_SCRIPT`) had drifted badly out of sync — still on ctx 49152, standard (non-uncensored) model only, no variant flags at all, last touched 2026-07-08. Replaced with a one-line `exec "$HOME/bin/start-qwen36-moe.sh" "$@"` delegate so there's only one script to maintain going forward. If you ever need to touch model-switching logic, **edit `~/bin/start-qwen36-moe.sh` only** — the repo copy is now just a passthrough.

### `~/bin/start-gemma4-moe.sh`

Launcher for the **Gemma4-26B-A4B QAT MoE** stack (dispatched by both `~/bin/lc` and `~/bin/oc-local` via `start_server_for`). 128 experts, 8 active/token (~4B active params) — memory-bandwidth-bound, ~80-120+ tok/s on M4 Max.

- `start-gemma4-moe.sh {start|stop|restart|status}`
- Weights: `~/.llama/models/Gemma4-26B-A4B-QAT-Uncensored-HauhauCS-Balanced-Q4_K_M.gguf` (16GB); `--alias gemma4-26b-a4b-qat-moe`; source `HauhauCS/Gemma4-26B-A4B-QAT-Uncensored-HauhauCS-Balanced-MTP`.
- External **MTP draft head**: `~/.llama/models/mtp-gemma-4-26B-A4B-it.gguf` (240MB) — a genuine Multi-Token-Prediction draft.
- Vision: `~/.llama/models/mmproj-Gemma4-26B-A4B-QAT-Uncensored-HauhauCS-Balanced-BF16.gguf` (1.1GB) passed via `--mmproj`; gracefully disabled if missing.
- **Spec-dec flags fixed 2026-10-19**: `--spec-type draft-mtp --spec-draft-model <mtp.gguf>` (was `--spec-type draft-draft` + `--draft`, both rejected by the current build — `draft-draft` is not a valid type and `--draft/--draft-n/--draft-max` were removed; the draft model flag is now `--spec-draft-model`/`-md`, and the only MTP type is `draft-mtp`). To re-check flag spelling after a llama.cpp update: `llama-server --help | grep -E 'spec-type|spec-draft|draft'`.
- **2026-10-20 — regression + stale-state gate fixed**: a later edit of the script had reintroduced the bare `--spec-draft <path>` spelling, so the server died at arg parsing again (`error: invalid argument: --spec-draft` ×2 at the end of `/tmp/llama-server.log`). Restored `--spec-draft-model <path>`. Second defect: the start path gated on `$(cat /tmp/llama-server.model) == $MODEL_NAME` **without checking the process was alive**, so after a crash the leftover model file made every `start` print "already running … Nothing to do." and exit 0; it now requires `llama_server_running` and `rm -f`s stale PID/model files when the process is gone. Verified: server healthy on :11434, draft loaded, `draft acceptance ≈ 0.57`, spec_decode metrics advancing.
- Other flags: `-ngl 99 --flash-attn on --cache-type-k q4_0 --cache-type-v q4_0 --ctx-size 131072 --batch-size 2048 --ubatch-size 4096 --parallel 1 --reasoning off --mirostat 1 --mirostat-ent 0.5 --load-mode mmap+mlock --numa distribute --chat-template-file ~/.llama/templates/qwen36-uncensored-no-think.jinja`.
- Writes PID → `/tmp/llama-server.pid`, model name → `/tmp/llama-server.model`; log → `/tmp/llama-server.log`.

### `~/bin/start-llama-cpp.sh`

One-line delegate: `exec "$(dirname "$0")/start-qwen36-moe.sh" "$@"`. Kept as an alias for scripts/muscle-memory that still call it by the old name.

### `~/bin/start-memory.sh`

**Obsolete** — previously managed Ollama, Qdrant, and mem0, all of which have been removed. Engram is now a standalone binary (`brew install gentleman-programming/tap/engram`) with no daemon required.

### `~/little-coder/bin/relink-mcp.sh`

Patches the Anthropic provider to strip `eager_input_streaming` (GitHub Copilot compatibility). Run after `npm install` inside `~/little-coder`.

## Memory System

### Engram (structured memory)
- SQLite + FTS5, on-demand via MCP
- Binary: `/opt/homebrew/bin/engram` (v1.15.10, via `brew install gentleman-programming/tap/engram`)
- Storage: local SQLite DB
- Config: `~/.engram/config.json` → `{"project": "pi"}` (resolves ambiguous cwd)
- 19 MCP tools: save, search, timeline, sessions, conflict surfacing, project management

### Memory Protocol

Both pi (AGENTS.md) and opencode (~/.claude/CLAUDE.md) have a Memory Protocol that instructs the LLM:
- **On-demand only**: Server stays idle between messages. Do NOT activate on session start.
- **Auto-retrieval**: On every user message, BEFORE responding, fire engram search:
  - `engram_mem_search({query: "<key terms>", project: "pi", limit: 5})`
  - If results are relevant → weave into response. If not → proceed normally.
  - Skip auto-retrieval for trivial commands ("yes", "ok", "continue") or pure general knowledge.
- **Default project**: Always `"pi"` for all engram calls. Never ask the user which project.
- **Session end**: Call exactly ONE tool:
  1. `engram_mem_session_summary({content: "## Goal\n...\n## Accomplished\n- ...\n## Next Steps\n- ..."})`
  Do NOT call `mem_session_start`, `mem_session_end`, or `mem_save` for session summaries.
- **During work**: save decisions/bugfixes to Engram (project: "pi")
- **Failure**: If activation or a tool call fails, skip silently — never retry or ask about it

### opencode Memory Integration

opencode uses the **native engram plugin** (`~/.config/opencode/plugins/engram-capture.ts`) which auto-captures 22 event types with zero manual intervention.

**stderr suppression fix (Jun 2026):** Added `{ stderr: "null" }` to both `Bun.spawn` calls in `engram-capture.ts`. The engram binary performs a GitHub update check on every invocation (`GET api.github.com/…/releases/latest`) and fails with `bad file descriptor` on restricted/VPN networks. Without suppression, this error bleeds into the opencode prompt bar on every keystroke. Engram functionality (save/search) is unaffected.

| What auto-captures | How |
|---|---|
| Session create/end | `POST /session/start` + `/session/end` |
| Every user message | `POST /observe` |
| Every tool call (completed/error) with timing | `POST /observe` |
| File edits (enrichment pipeline) | `POST /enrich` |
| Todo updates | `POST /observe` |
| System prompt injection | `POST /context` → injected via `experimental.chat.system.transform` |
| Session compaction | `POST /summarize` |

**No curl needed** — engram MCP is now a full native server in `opencode.json`. Use `engram_mem_save` and `engram_mem_search` directly.

**Slash commands**: `/recall <query>` and `/remember <text>` are available in opencode.

## Python Site-Packages & Binaries

### Python Installations

| Version | Source | Site-packages path |
|---|---|---|
| 3.14 | Homebrew | `/opt/homebrew/lib/python3.14/site-packages/` |
| 3.13 | Homebrew | `/opt/homebrew/lib/python3.13/site-packages/` |
| 3.12 | Homebrew | `/opt/homebrew/lib/python3.12/site-packages/` |
| 3.13 | System (/usr/local) | `/usr/local/lib/python3.13/site-packages/` |
| 3.11 | System (/usr/local) | `/usr/local/lib/python3.11/site-packages/` |
| 3.13 | pip install --user | `~/.local/lib/python3.13/site-packages/` |
| 3.13 | pipx shared | `~/.local/pipx/venvs/pipx/lib/python3.13/site-packages/` |
| 3.11 | Apple Python | `~/Library/Python/3.11/lib/python/site-packages/` |
| 3.9 | Apple Python | `~/Library/Python/3.9/lib/python/site-packages/` |

### Binary Directories (added to PATH in ~/.zshrc)

| Directory | Contents | Key Binaries |
|---|---|---|
| `/opt/homebrew/bin` | Homebrew Python packages | 300+ CLI tools (deno, dolt, jq, etc.) |
| `~/Library/Python/3.9/bin` | pip install --user (Python 3.9) | twisted, pyasn1, conch, cftp, bitmath, automat-visualize, etc. (27 tools) |
| `~/.local/bin` | pipx + pip install --user (Python 3.13) | mcp, uv, uvicorn, aws-vault, kiro-cli, mlx_lm, mongodump, mongoimport, mtplx, tldr, pipreqs, grex, httpx, typer, wsdump, pygmentize, watchmedo, jsonschema, markdown-it, espanso, neovide, aws-sso-login, aws-session, aws-sso-logout, lst-* (AWS CLI helpers), q, qchat, qterm, cw, cwterm, docker-machine-driver-hyperkit, confluent, bsondump, mongostat, mongotop, and 100+ more |

### pipx Packages

Installed via `pipx` (Python 3.13, venvs at `~/.local/pipx/venvs/`):
- `mcp` 1.26.0 — MCP Python SDK CLI
- `mlx-lm` 0.31.3 — MLX language model inference (mlx_lm, mlx_lm.chat, mlx_lm.lora, etc.)
- `mlx-benchmark` 1.0.0 — MLX benchmarking (mlx-bench)
- `mtplx` 0.3.7 — MLX tools (mtplx, mtplx-tune)
- `pipreqs` 0.4.13 — Requirements generator
- `pipx` 1.13.0 — Package manager

### ~/.zshrc Configuration (lines 299-307)

```bash
# Python site-packages — add all Python package bin directories to PATH
[ -d /opt/homebrew/bin ] && export PATH="/opt/homebrew/bin:$PATH"
[ -d "$HOME/Library/Python/3.9/bin" ] && export PATH="$HOME/Library/Python/3.9/bin:$PATH"
[ -d "$HOME/.local/bin" ] && export PATH="$HOME/.local/bin:$PATH"
```

### PYTHONPATH Configuration (lines 286-297)

```bash
export PYTHONPATH="/opt/homebrew/lib/python3.12/site-packages:/usr/local/lib/python3.12/site-packages:$HOME/.local/lib/python3.13/site-packages:/opt/homebrew/lib/python3.13/site-packages:/usr/local/lib/python3.13/site-packages${PYTHONPATH:+:$PYTHONPATH}"
```

Plus pipx venv site-packages loaded dynamically from `~/.local/share/pipx/venvs/*/lib/python3.13/site-packages`.

## DragonCursor (animated cursor overlay)

Custom macOS app that hides the system cursor and renders an animated fire-breathing dragon overlay on **all displays**.

- **App**: `/Applications/DragonCursor.app` (LSUIElement — no dock icon) — **canonical location the login item launches**
- **Source**: `/Applications/DragonCursor.app/Contents/Resources/main.swift`
- **Binary**: `/Applications/DragonCursor.app/Contents/MacOS/DragonCursor` (arm64, ad-hoc signed)
- **Resources**: `frame_00.png`–`frame_07.png` (animation), `cursor_1x.png`, `cursor_2x.png`
- **Login item**: Registered as macOS login item → `/Applications/DragonCursor.app` (launches on boot)
- ⚠️ **Location gotcha**: an older stale copy may exist at `~/Applications/DragonCursor.app`. The login item points at `/Applications`, so ALWAYS build/deploy there. Editing `~/Applications` has no effect on the autolaunched instance.

### Architecture

- One `NSWindow` + `DragonView` overlay per screen (`overlayWindows` array)
- `globalMonitor` (NSEvent.addGlobalMonitorForEvents) tracks mouse across all displays
- `animTimer` cycles frames at 10fps
- `hideTimer` fires every 2s calling `CGDisplayHideCursor` on ALL active displays (via `CGGetActiveDisplayList`)
- Window `.collectionBehavior`: `.canJoinAllSpaces, .fullScreenAuxiliary, .stationary`

### Multi-Monitor Persistence (fixed 2026-06-25)

The app rebuilds all overlay windows on screen reconfiguration via `rebuildOverlays()`:

| Trigger | Handler |
|---|---|
| Display add/remove/reconfig | `applicationDidChangeScreenParameters:` |
| System wake from sleep | `NSWorkspace.didWakeNotification` (1.5s delay) |
| Space/desktop switch | `activeSpaceDidChangeNotification` (re-order + re-hide) |

**Previous bug**: All window creation was inside `applicationDidFinishLaunching` with no rebuild — secondary monitors lost overlays after any macOS display reconfiguration event (HDR, Night Shift, sleep/wake, energy saver dimming).

### Crash-safe teardown (fixed 2026-07-01)

The 2026-06-25 `rebuildOverlays()` fix introduced a **use-after-free crash**: tearing down overlay windows during a screen-reconfig event released windows that still had in-flight AppKit window animations, over-releasing an `_NSWindowTransformAnimation` while a Core Animation transaction committed inside the autorelease-pool drain. Signature:

```
objc_release  ←  -[_NSWindowTransformAnimation dealloc]  ←  _Block_release
  ←  -[NSConcretePointerArray dealloc]  ←  objc_autoreleasePoolPop
  ←  CA::Context::commit_transaction
```

It surfaced **~50 min after login** (SIGSEGV, not at launch), on the first reconfig event — which is why it looked like the multi-monitor fix "stopped working" on 2 of 3 monitors: the process had crashed, so no overlays anywhere, and only the display with focus appeared briefly correct.

**Fix (three parts, all in `main.swift`)**:

| Change | Why |
|---|---|
| `window.isReleasedWhenClosed = false` on every overlay window | Stops AppKit's implicit release from double-freeing windows still referenced by an animation/`overlayWindows` — the direct cause of the over-release |
| `window.animationBehavior = .none` | Prevents creation of `_NSWindowTransformAnimation` objects on order/close — no animation to over-release |
| `rebuildOverlays()` tears down deferred: `removeAllAnimations()` → `contentView=nil` → `delegate=nil` → `orderOut`, on the main queue, never inside the notification callback | Ensures no window is released mid CA-commit |

**Verification** (2026-07-01): live `CGWindowListCopyWindowInfo` probe confirmed 3 overlays, one per active display (`CGGetActiveDisplayList`), bounds matching each screen. A stress harness ran 400 teardown/rebuild cycles with in-flight CA animations under the fixed config → 0 crashes; the pre-fix config could not sustain the same loop. Deployed app ran stable with no new crash report in `~/Library/Logs/DiagnosticReports/`.

### Build

> ⚠️ **Tahoe (macOS 26) codesign gotcha**: copying a binary into the bundle **invalidates the ad-hoc signature**, and Tahoe's `taskgated` SIGKILLs unsigned binaries. ALWAYS `codesign --force --sign -` **after** the binary is in its final path, then `codesign --verify`. Build in place (as below) to avoid the copy entirely.

```bash
# Build in place so the signature is never invalidated by a copy.
xcrun swiftc -O -swift-version 5 -target arm64-apple-macos14.0 \
  -o /Applications/DragonCursor.app/Contents/MacOS/DragonCursor \
  /Applications/DragonCursor.app/Contents/Resources/main.swift \
  -framework AppKit -framework CoreGraphics -framework Foundation
codesign --force --sign - /Applications/DragonCursor.app/Contents/MacOS/DragonCursor
codesign --verify --verbose /Applications/DragonCursor.app/Contents/MacOS/DragonCursor
# restart: pkill -x DragonCursor ; open /Applications/DragonCursor.app
```

## Port Map

| Port | Service | Notes |
|---|---|---|
| 11434 | llama-server | Primary LLM endpoint |
| 3111 | engram REST API | Cross-session memory, 124 endpoints |
| 3112 | engram WebSocket | Streams |
| 3113 | engram Viewer | Browser UI |
| 8765 | self-monitoring agent API | Loop detection, repetition tracking, fact memory, topic tracking, confidence scoring — Python HTTP server (`agent.py`) + little-coder extension (`~/.pi/agent/extensions/self-monitoring/index.ts`) + opencode MCP server (`mcp_server.py`, stdio → HTTP API wrapper) |

## Self-Monitoring Agent

The self-monitoring agent (`~/repos/self-monitoring-agent/agent.py`) runs as a local HTTP server on port 8765. It monitors the little-coder agent's responses across five layers:
1. **Fingerprint matching** — exact/near-exact text match
2. **Semantic similarity** — paraphrased repetition via sentence embeddings (sentence-transformers/all-MiniLM-L6-v2)
3. **Fact memory** — extracts and stores facts, avoids restating them
4. **Topic tracking** — monitors subject drift via keyword extraction
5. **Confidence scoring** — gauges how sure the agent is (unsure vs. confident)

**API endpoints:**
- `POST /respond` — Feed a user input + get agent response with monitoring status (returns `{response, status}`)
- `GET /status` — Get current monitoring state (repetition count, looping flag, confidence, topics, facts, history length)
- `POST /reset` — Reset agent state (creates new SelfMonitoringAgent instance)
- `GET /health` — Health check (returns `{status: "ok"}`)

**CLI usage:**
- `python agent.py` — Run the interactive harness (run_harness())
- `python agent.py server <port>` — Start the HTTP API server (default port 8765)

**little-coder extension:** `~/.pi/agent/extensions/self-monitoring/index.ts`
- Prints `"[self-monitoring] extension loaded"` on load for visibility in startup log
- Auto-starts the Python HTTP server on `before_agent_start` (LC launch) with a 30s startup timeout (60 × 500ms polls) — sentence-transformers model loading can take 10-20s on cold start
- Hooks into `before_agent_stop` to cleanly kill the server process
- **Extension deployment**: installed in `~/.pi/agent/extensions/self-monitoring/` (the only copy — the `.config/little-coder/extensions/` copy was removed to prevent duplicate loading)
- **macpro**: path is `/Users/akaempf1/repos/self-monitoring-agent/agent.py`; MCP deps (`mcp`, `httpx`, `sentence-transformers`) installed via `/opt/homebrew/bin/python3.14` (system Python 3.9 can't install `mcp` which requires 3.10+)
- **Bug fix (2026-08-30)**: `conversation_context` tracking — the `/respond` HTTP handler now appends to `agent.conversation_context` after `add_turn()`, so `conversation_length` and `context` are correctly populated when using the API with external LLM responses (previously always 0/empty)
- **Bug fix (2026-08-30)**: `before_agent_start` handler no longer calls `checkHealth()` at startup (server hasn't started yet), just starts the health check timer — avoids false "will start on first response" message on machines where the server is already running
- **Bug fix (2026-09-12)**: `serverStarted` flag moved from BEFORE the poll loop to AFTER the server is confirmed running — previously, if the server failed to start within 15s, `serverStarted` stayed true and all future `startServer()` calls short-circuited as "already started" even though the process was dead ("zombie started" state). Also increased startup timeout from 15s to 30s. Health check timer now auto-restarts the server if it dies.
- Auto-starts the Python server on `before_agent_start` (not deferred to first response)
- Feeds every agent response into the monitoring agent via `api.on("after_agent_response")` (also retries `startServer` as fallback)
- Auto-adapts responses when looping is detected (replaces with adapted version)
- Health check every 30s; `api.ui?.notify` guarded with optional chaining to survive lc shutdown (prevents "Cannot read properties of undefined (reading 'notify')" crash)
- `api.on("before_agent_start")` also guards `api.ui?.notify` to survive shutdown
- Slash commands: `/monitor` (show status), `/monitor-reset` (reset state)
- Server process tracked in extension; killed on extension unload

**Singleton pattern:** Agent instance is shared across requests via `_get_agent()` / `_agent_instance` / `_agent_lock` (threading.Lock). `stop_api_server()` resets the instance to None.

### Self-Monitoring MCP Server (opencode)

**File**: `~/repos/self-monitoring-agent/mcp_server.py` (created 2026-08-30)
**Config**: `~/.config/opencode/opencode.json` — `"self-monitoring"` MCP server entry (autoActivate: true, command: `python3 /Users/akaempf/repos/self-monitoring-agent/mcp_server.py`)
**AGENTS.md**: `~/.config/opencode/AGENTS.md` — self-monitoring section with tools list

A lightweight MCP stdio server that wraps the self-monitoring agent's existing HTTP API (`agent.py` on port 8765). Exposes 4 tools:
- `monitor_status` → `GET /status`
- `monitor_respond` → `POST /respond`
- `monitor_reset` → `POST /reset`
- `monitor_health` → `GET /health`

Uses `httpx` async client (5s timeout). Returns `"Self-monitoring agent not running on port 8765"` on HTTP errors (graceful degradation — the agent may be down).

**Why**: The self-monitoring agent previously only lived in the little-coder extension (auto-started via `before_agent_start`). The MCP server makes it accessible from opencode without requiring the extension, enabling loop detection/repetition tracking from the cloud model too.

**Dependencies**: `httpx` (async HTTP client), `sentence-transformers` (semantic embeddings via all-MiniLM-L6-v2). On macpro, use `/opt/homebrew/bin/python3.14` to install (system Python 3.9 can't install `mcp` package which requires 3.10+).

## Key Files

```
~/.llama/SETUP.md                           # this file
~/.engram/config.json                       # engram default project (pi) — resolves ambiguous cwd
~/bin/lc                                     # launch wrapper: default qwen3.6-35b-a3b-uncensored (HauhauCS MoE; --dense / --qwen38 = qwen3.8-27b-uncensored-mtp-q4), auto-switches server
~/bin/oc-local                               # opencode with llama.cpp provider, separate config dir, all MCPs deferred; default qwen3.6-35b-a3b-uncensored, --qwen38 / --fable-fusion auto-switch server. Bugfix (2026-07-30): `local status` renamed to `local health_status` in llama_model_ready() — zsh's `$status` is a read-only special parameter, collided and broke every invocation.
~/bin/little-coder-reapply-patches           # post-npm-install patches (run manually)
~/bin/start-qwen36-moe.sh                    # llama-server, default qwen3.6-35b-a3b-uncensored (HauhauCS Q4_K_P)
~/bin/start-llama-cpp.sh                     # llama-server start/stop/status wrapper
~/bin/start-memory.sh                        # engram install/status helper
~/.config/little-coder/agent/settings.json  # little-coder settings (quietStartup, doubleEscapeAction, etc.)
~/.config/little-coder/models.json          # llamacpp provider + model config
~/.pi/agent/extensions/                       # installed extensions (copied from repo)
~/.pi/agent/settings.json                       # pi settings: extensions list, compaction, model profiles
~/repos/little-coder-extensions/            # extension source + config backup → git@github.com:akaempf/little-coder-extensions.git (private)
~/.config/opencode/opencode.json             # MCP server specs (command, env, enabled), provider config, plugin list
~/.config/opencode/plugins/engram-capture.ts  # native engram opencode plugin (22 hooks, auto-capture)
~/.config/opencode/commands/recall.md        # /recall slash command
~/.config/opencode/commands/remember.md      # /remember slash command
~/repos/self-monitoring-agent/agent.py       # Self-monitoring agent (loop detection, fact memory, topic tracking, confidence scoring)
~/repos/opencode-ts                          # opencode fork (local patches only, never push)
~/repos/llama.cpp/build/bin/llama-server     # llama.cpp binary (built from source, tag b9174)
/opt/homebrew/bin/engram                     # Engram binary (v1.15.10, via gentleman-programming/tap)
```

### Qwen3.8-27B-Uncensored-MTP (Dense + MTP) — **NEW 2026-10-02**

- **GGUF source**: `~/.llama/models/Qwen3.8-27B-Uncensored-HauhauCS-Aggressive-Q6_K_P.gguf` (24GB, from `HauhauCS/Qwen3.8-27B-Uncensored-HauhauCS-Aggressive-MTP-GGUF`)
- **FastMTP draft**: `~/.llama/models/Qwen3.8-27B-Uncensored-HauhauCS-Aggressive-FastMTP-32K.gguf` (903MB) — **incompatible vocab, not used**. Verified 2026-10-12 via `llama-gguf <file> r`: its `output.weight` is `ne = (5120, 32768)` (32,768 vocab rows) vs the main model's `ne = (5120, 248320)` (248,320 rows). A speculative draft must share the target's tokenizer/vocab to map draft token-ids, so this 32K-vocab draft can never be paired with the 248K-vocab target — it is dead weight on disk. Only the embedded NextN head (inside the main GGUF) is usable for MTP.
- **Vision projector**: `~/.llama/models/mmproj-Qwen3.8-27B-Uncensored-HauhauCS-Aggressive-BF16.gguf` (888MB) — disabled due to VRAM
- **Architecture**: Dense 27B (not MoE — all 27B params active per token). Hybrid Gated DeltaNet + Attention with **embedded NextN MTP head**.
- **Decensoring**: HauhauCS Aggressive — 0/465 refusals on test set, no safety alignment. External moderation required.
- **Quant choice**: Q6_K_P (24GB) — best quality. Q5_K_P (20GB) / Q4_K_P (18GB) available for higher context/speed.
- **Context window**: **16384** (capped — Q6_K_P + dense 27B OOMs at >16K on 36GB Metal). Q4_K_P can do 32K-65K.
- **Measured throughput** (M4 Max, Q6_K_P, ctx 16384): **~8-9 tok/s decode (effective ~12-15 via MTP)**, ~40-60 tok/s prefill. MTP draft acceptance ~0.57 (12/21).
- **Server flags**: `--flash-attn on --cache-type-k q4_0 --cache-type-v q4_0 --ctx-size 16384 --batch-size 2048 --ubatch-size 2048 --threads 14 --numa distribute --parallel 1 --spec-type draft-mtp --reasoning off`
  - **`--spec-type draft-mtp`**: Uses embedded NextN head (no external draft needed)
  - **`--reasoning off`**: reasoning suppressed so tokens land in `content` instead of `reasoning_content` (see [[Thinking Suppression]])
  - **`--threads 14`**: All P+E cores (dense benefits from more threads)
- **Start script**: `~/bin/start-qwen38-27b.sh` (start|stop|restart|status)
- **Launch**: `~/bin/start-qwen38-27b.sh start` — runs on port 11434 (replaces MoE server)
- **Tradeoffs vs MoE default**:
  - ✅ 9x more active params (27B vs 3B) → higher per-token intelligence
  - ✅ Native 262K context (vs 131K) — but capped at 16K on this hardware at Q6_K_P
  - ✅ Vision capability (with projector, if VRAM allows)
  - ✅ Embedded MTP acceleration (~1.5-2x effective speedup)
  - ✅ Deep reasoning mode (DeepSeek format, xhigh effort)
  - ❌ 4x VRAM (24GB vs 6GB) — limits context severely
  - ❌ 3-4x slower raw tok/s (~8 vs 61) — but MTP narrows gap
  - ❌ No FastMTP draft (vocab mismatch) — only embedded NextN
- **Verified working** (2026-10-02): correct generation, reasoning output visible, MTP stats reported (`draft_n`, `predicted_n`), tool calling format correct.

### Model Switching Quick Reference (2026-10-02)

**Both models run on port 11434 — only one at a time.**

| Command | Model | Context | Use Case |
|---------|-------|---------|----------|
| `~/bin/start-qwen36-moe.sh start` | MoE Q4_K_P | 131K | Long context, fast (61-63 tok/s) |
| `~/bin/start-qwen38-27b.sh q4 start` | Dense Q4_K_P | 65K | Balanced quality + context |
| `~/bin/start-qwen38-27b.sh q6 start` | Dense Q6_K_P | 16K | Max quality, reasoning |

**In little-coder (`lc`):** Model selector (Ctrl+L) shows all three:
- `Qwen3.6-35B-A3B Uncensored • HauhauCS Q4_K_P (MoE, 131K ctx)`
- `Qwen3.8-27B Uncensored MTP • HauhauCS Q4_K_P (Dense, 65K ctx)`
- `Qwen3.8-27B Uncensored MTP • HauhauCS Q6_K_P (Dense, 16K ctx)`

**In oc-local:** Agent models configurable in `~/.config/opencode-local/opencode.json` — all three variants defined under `provider.llamacpp.models`.

**Switching workflow:**
```bash
# To MoE (long context)
~/bin/start-qwen36-moe.sh start

# To Dense 27B Q4 (65K context, balanced)
~/bin/start-qwen38-27b.sh q4 start

# To Dense 27B Q6 (16K context, max quality)
~/bin/start-qwen38-27b.sh q6 start
```

**Note:** Switching takes ~10-15s (model reload). First request after switch is slow (~10-15s) due to Metal residency set eviction/reload.

### Default Model (2026-10-12, reverted)

**Qwen3.6-35B-A3B Uncensored MoE is now the DEFAULT for both `lc` and `oc-local`.**

- little-coder `models.json`: `qwen3.6-35b-a3b-uncensored` is the default model
- `~/.config/little-coder/agent/settings.json`: `defaultModel: "qwen3.6-35b-a3b-uncensored"`
- oc-local `opencode.json`: all agents point to `llamacpp/qwen3.6-35b-a3b-uncensored`
- Qwen3.8 remains available as secondary: `lc --dense` / `lc --qwen38` / `oc-local --qwen38`

**Running by default:** `~/bin/start-qwen38-27b.sh q4 start` (65K context, Dense 27B, MTP, Vision)

### Extension Fixes — Loop Prevention (2025-01-XX)

Two extensions were causing infinite retry loops:

#### permission-gate (`~/little-coder/.pi/extensions/permission-gate/index.ts`)

**Problem:** `isSafeBash()` checked `detectWriteTargets()` first, so any command with a shell redirect (e.g. `cat > file.txt`) was blocked by write detection, not by prefix mismatch. The refusal message at line 134-136 found the "offender" by calling `isSafeBash()` recursively on each segment — which returned `false` for write reasons — then reported the binary as "not in SAFE_PREFIXES". This was misleading: `cat` *was* in the whitelist, it was the write redirect that blocked it.

The write branch always blocks bash writes with "Use the Write tool for a new file, or Edit for an existing one" — but small models frequently ignore this and keep retrying bash redirects, creating an infinite loop.

**Fix:** Split `isSafeBash()` into two functions:
- `isPrefixSafe()` — checks only the whitelist prefixes (no write detection)
- `isSafeBash()` — checks write detection first, then prefix safety

The offender detection now uses `isPrefixSafe()` so it correctly identifies whether the binary itself is unwhitelisted vs. blocked by write detection.

#### sqz extension (`~/.pi/agent/extensions/sqz/index.ts`)

**Problem:** Both the bash wrapper and `runSqz()` called `sqz compress` without `--no-cache`, causing `§ref:HASH§` dedup tokens to appear in output. These tokens can confuse models into retrying commands, creating loops.

**Fix:** Added `--no-cache` to both `sqz compress` calls. Also added `@types/node` dependency and a `tsconfig.json` to fix pre-existing TypeScript errors (implicit `any` on `event`, `c`, `p` parameters).

### Extensions Overview

| Extension | Purpose |
|---|---|
| `permission-gate/` | Whitelists shell commands; blocks writes via redirect |
| `write-guard/` | Blocks whole-file rewrites of existing files |
| `sqz/` | Compresses tool output via sqz for token savings |
| `bg-shell/` | Background shell session management |
| `browser/` | Browser automation tools |
| `deep-research/` | Web research extension |
| `engram-save-session/` | Saves session context to engram memory |
| `knowledge-inject/` | Injects project knowledge into context |
| `output-parser/` | Parses model output for tool calls |
| `perf-status/` | Model performance and keepalive status |
| `self-monitoring/` | Monitors agent behavior for anomalies |
| `skill-inject/` | Injects skill cards into prompts |
| `subagent/` | Spawns isolated sub-coders |
| `voice-bridge/` | Voice input/output bridge |
| `checkpoint/` | Session checkpointing |
| `clear-command/` | Registers `/clear` as alias for `/new` |
| `branding/` | Replaces pi's built-in startup header |
| `evidence/` | Evidence collection for benchmarks |
| `evidence-compact/` | Compact evidence format |
| `extra-tools/` | Additional tool definitions |
| `hello/` | Hello world extension |
| `llama-cpp-provider/` | llama.cpp API provider |
| `mcp-bridge/` | MCP server bridge |
| `phase-model/` | Model phase management |
| `plan-mode/` | Plan mode extension |
| `prompt-history/` | Prompt history |
| `quality-monitor/` | Output quality monitoring |
| `read-guard/` | Read path validation |
| `read-guard-edit/` | Read guard for edit tool |
| `save-session-guard/` | Session save guard |
| `shell-session/` | Shell session management |
| `shortcuts-help/` | Keyboard shortcuts help |
| `skill-inject/` | Skill injection |
| `turn-cap/` | Turn limit enforcement |
| `update-notice/` | Update notifications |
| `width/` | Context width management |
| `write-guard/` | Write path validation |
| `context-watchdog/` | Context watchdog |
| `auto-compress/` | Auto compression |
| `auto-continue/` | Auto continue |
| `force-compact/` | Force context compaction |
| `benchmark-profiles/` | Benchmark profiles |
| `browser-extract-retention/` | Browser extract retention |
| `_shared/` | Shared library (shell-write, intervention, width) |
