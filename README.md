# ollama-local-mcp

Zero-dependency **stdio MCP server** (`Node.js >= 18`) that turns a local [Ollama](https://ollama.com/) instance into a **"local AI butler"** for cloud coding agents (Antigravity, Android Studio Gemini Agent Mode, Claude Code, Cursor, etc.).

Instead of spending cloud tokens reading huge build logs, large git diffs, full directory trees, screenshots, batch triage lists, i18n locale files, or multi-step read-only repo searches, your primary agent delegates those auxiliary tasks to a local model and keeps the cloud context focused on architecture, edits, and complex reasoning.

## Features — 24 MCP Tools in 6 Configurable Groups (`v1.8.0`)

Filter exposed tools via `OLLAMA_TOOL_GROUPS` (lean recommended default from `npm run setup`: `core,agent,qa` = **18 tools**) to keep cloud context light. Leaving `OLLAMA_TOOL_GROUPS` unset or set to `all` enables all 24 tools.

### `core` (8)

- **`ollama_status`** — Check server reachability, Ollama version, whether `OLLAMA_DEFAULT_MODEL` is installed, loaded VRAM (`/api/ps`), `requestTimeoutMs`, `autoDeepMinLines`, and active `enabledToolGroups` / `enabledToolsCount`.
- **`ollama_list_models`** — List all locally installed Ollama models with size and quantization details.
- **`ollama_generate`** — Single-prompt text/multimodal generation (`input_file`, `output_file`, `image_paths`, `think`, `num_ctx`, `keep_alive`, `format`, `validate_json`, and local second-pass `verify` / `verify_model`).
- **`ollama_classify`** — Ultra-low-token deterministic classification (`yes_no`, `score`, `label`) supporting inline text, `input_file`, and `image_paths`.
- **`ollama_batch_classify`** — Sequential batch classification/scoring across multiple items in one MCP call, returning an aggregate summary (or saving full results to `output_file`).
- **`ollama_summarize_log`** — Smart deterministic log trimming + structured JSON error report (`has_error`, `severity`, `primary_error`, `locations`, `summary`, `suggested_next_step`).
- **`ollama_unload`** — Unload one or all loaded models from RAM/VRAM (`keep_alive: 0`).
- **`ollama_stats`** — Read or reset cumulative local token usage (`stats.json`), see `today`'s UTC summary, and inspect or clear the chronological per-call log (`activity.jsonl` via `recent` / `clear_log`).

### `agent` (4)

- **`ollama_agent`** — Safe, read-only multi-step local tool-calling agent strictly confined to `root_dir` (`list_files`, `read_file`, `search_text`, `git_status`, `git_diff`), with `max_steps` (1–12), optional `role: "general" | "code" | "verify"` (includes raw-JSON / `<tool_call>` fallback parsing), `include_trace`, and `output_file`.
- **`ollama_repo_map`** — Compact deterministic code map (files, line counts, classes/functions/exports, optional imports) inside `root_dir` at 0 LLM tokens, with per-file `(path, mtime, size)` symbol caching (`cache_hits`) and optional local summary (`summarize: true`).
- **`ollama_extract`** — Surgical question-answering and line-cited excerpt extraction over 1..10 large local files without bloating cloud context, with in-memory LRU caching (`bypass_cache: true` to force re-read), `ENOENT` similar-file suggestions, optional `deep: true` (`OLLAMA_VERIFY_MODEL`), and anti-repetition tuning.
- **`ollama_semantic_search`** — Incremental local vector search powered by embeddings (`OLLAMA_EMBED_MODEL`, e.g. `nomic-embed-text`). Stores indexes outside the repo (`~/.cache/ollama-local-mcp/indexes/` or `OLLAMA_INDEX_DIR`), re-embeds only changed files by `mtime`/`size`, and returns top-K `file:Lstart-Lend` matches with snippets.

### `qa` (6)

- **`ollama_sanitize`** — Deterministically redact secrets and PII (`emails`, `home_paths`, `api_keys`, `jwt`, `private_keys`, non-loopback `ips`, `phones`, plus `custom_terms`) at 0 LLM tokens, with optional local `use_llm_audit: true` pass.
- **`ollama_run_and_triage`** — Allowlisted build/test/lint runner via `execFile` (no shell, auto-360s timeout for heavy release/build tasks, max `900s`). Returns compact status at 0 LLM tokens on pass; immediate deterministic triage on timeout; auto-triages log locally into JSON on failure (`deep: true` uses `OLLAMA_VERIFY_MODEL`). Requires `OLLAMA_ALLOW_RUN=true`.
- **`ollama_review_changes`** — Pre-commit / pre-PR git diff audit combining 0-token deterministic checks (debug prints, `TODO`/`FIXME`, potential secrets/home paths) with optional local LLM risk review (auto-escalates to `OLLAMA_VERIFY_MODEL` on `staged: true`, high-severity findings, or diffs `>= OLLAMA_AUTO_DEEP_MIN_LINES` / `>= 4` files; override with `deep: true/false`).
- **`ollama_visual_audit`** — Audit 1..4 UI screenshots or previews locally using `OLLAMA_VISION_MODEL` and return structured JSON findings (`overall_score`, `summary`, `strengths`, severity-ranked `issues`, and `suggestions`).
- **`ollama_generate_tests`** — Generate unit tests locally for a source file (defaults to `OLLAMA_VERIFY_MODEL` when configured, else `OLLAMA_CODE_MODEL`; `dry_run: true` by default). With `dry_run: false` (requires `OLLAMA_ALLOW_WRITE=true`) writes `output_file`, and with `run_after: true` (requires `OLLAMA_ALLOW_RUN=true`) executes tests via `ollama_run_and_triage` with up to 2 local fix attempts.
- **`ollama_release_notes`** — Generate Keep-a-Changelog Markdown release notes locally from `git log` and `git diff --stat` (`deep: true` uses `OLLAMA_VERIFY_MODEL`).

### Opt-in Groups (`fs`, `i18n`, `extra`)

- **`fs` (2):** `ollama_fs_batch` (safe batch `mkdir`/`move`/`copy`, `dry_run: true` default) and `ollama_scaffold` (boilerplate generation, `dry_run: true` default). Requires `OLLAMA_ALLOW_WRITE=true` when `dry_run: false`.
- **`i18n` (1):** `ollama_i18n_translate` (batch translate Android `strings.xml` or JSON locales with placeholder validation).
- **`extra` (3):** `ollama_chat` (raw multi-turn chat), `ollama_embed` (raw embedding vectors), and `ollama_git_diff` (raw diff summary/commit message). Enable via `OLLAMA_TOOL_GROUPS=core,agent,qa,fs,i18n,extra` or `all`.

## Quick Start (`setup` / `doctor` CLI)

1. **Node.js `>= 18`** (zero external dependencies — no `npm install` needed).
2. **Ollama** installed and running (`ollama serve`).
3. Run the auto-setup diagnostic to detect your OS, RAM, GPU, exact `node` binary path (`nvm`/`fnm`/Flatpak friendly), Ollama models, and print a ready-to-paste `mcp.json`:

   ```bash
   npm run setup
   # or target a specific IDE / lean tool subset:
   node cli/setup.mjs --client android-studio --groups core,agent,qa
   node cli/setup.mjs --json
   ```

## Reference Hardware & Tested Multi-Model Setup (Spec Sheet)

This project is actively developed and benchmarked on a modest laptop — **not** a workstation GPU:

- **OS:** Linux (x86_64)
- **CPU:** Intel Core i7 (11th Gen, 8 cores / 16 threads)
- **RAM:** 32 GB DDR4
- **GPU:** NVIDIA GeForce RTX 3050 Laptop (4 GB VRAM)
- **Recommended runtime settings for 4 GB VRAM:** `OLLAMA_DEFAULT_NUM_CTX=8192`, `OLLAMA_KEEP_ALIVE=30m`, plus `OLLAMA_FLASH_ATTENTION=1` and `OLLAMA_KV_CACHE_TYPE=q8_0` on the Ollama daemon. *(Keeps `qwen2.5-coder:7b` ~86% on GPU and well under 60 s IDE MCP timeouts; the server also emits MCP `notifications/progress` heartbeats every 10 s when a client provides a `progressToken`.)*

| Role (`env` var) | Tested Model | Disk Size | Measured Benchmark (Reference Laptop) |
| :--- | :--- | :---: | :--- |
| **`default`** (`OLLAMA_DEFAULT_MODEL`) | `gemma4:e4b` | ~6.6 GB | `ollama_agent` (`read_file` tool loop) ~12 s |
| **`code`** (`OLLAMA_CODE_MODEL`) | `qwen2.5-coder:7b` | ~4.7 GB | `ollama_extract` (43 KB file) **~24 s** (`0 ms` cached); `ollama_release_notes` **~4 s**; `ollama_generate_tests` (write + run + auto-fix) **~32 s** |
| **`vision`** (`OLLAMA_VISION_MODEL`) | `gemma4:e4b` | *(shared)* | `ollama_visual_audit` **~19.6 s** |
| **`verify`** (`OLLAMA_VERIFY_MODEL`) | `qwen2.5-coder:14b` | ~9.0 GB | `ollama_review_changes` (`deep: true`) **~36 s**; `ollama_release_notes` (`deep: true`) **~21 s** |
| **`embed`** (`OLLAMA_EMBED_MODEL`) | `nomic-embed-text` | ~274 MB | `ollama_semantic_search` **~1.1 s** warm (incremental cache) |

*(0-token deterministic tools such as `ollama_repo_map` run in **~1–5 ms** warm / **~200–600 ms** on large folders.)*

## Bring Your Own Models (1 Model vs. Multi-Model)

You do **not** need to install all 4 models above — the server is model-agnostic:

- **With 1 single model (`OLLAMA_DEFAULT_MODEL` only):** All optional role variables (`OLLAMA_CODE_MODEL`, `OLLAMA_VISION_MODEL`, `OLLAMA_VERIFY_MODEL`) automatically fall back to `OLLAMA_DEFAULT_MODEL`. Any Ollama model (`gemma3`, `gemma4`, `qwen2.5-coder`, `llama3`, `mistral`, `deepseek-r1`, etc.) works out of the box for **22 of 24 tools** (or **23 of 24** if multimodal).
- **Only 2 capability-specific exceptions:**
  - **Embeddings (`ollama_embed`, `ollama_semantic_search`):** require an embedding model (e.g. `nomic-embed-text`, `mxbai-embed-large`, or `bge-m3`). If missing, those 2 tools return a clear pull hint without affecting anything else.
  - **Vision (`ollama_visual_audit`, `image_paths`):** require a multimodal model (e.g. `gemma4:e4b`, `qwen2.5vl`, or `llama3.2-vision`).
- **Custom multi-model routing:** Run `npm run setup` to auto-detect the models you already have installed, or override any role directly in your MCP `env`:

```json
"env": {
  "OLLAMA_DEFAULT_MODEL": "gemma4:e4b",
  "OLLAMA_CODE_MODEL": "qwen2.5-coder:7b",
  "OLLAMA_VISION_MODEL": "gemma4:e4b",
  "OLLAMA_VERIFY_MODEL": "qwen2.5-coder:14b",
  "OLLAMA_EMBED_MODEL": "nomic-embed-text",
  "OLLAMA_DEFAULT_NUM_CTX": "8192",
  "OLLAMA_KEEP_ALIVE": "30m"
}
```

## Choosing a Model for Your Hardware

No code changes are required — just set `OLLAMA_DEFAULT_MODEL` (and `OLLAMA_HOST` if using a remote GPU) in your MCP config:

| Profile | Typical Machine | Suggested `OLLAMA_DEFAULT_MODEL` | Notes |
| :--- | :--- | :--- | :--- |
| **Lite** | 8–12 GB RAM (CPU or 4 GB VRAM) | `gemma3:4b` or `qwen2.5:3b` | Keep `max_steps` small on `ollama_agent`; skip vision if model is text-only. |
| **Balanced** *(default)* | 16 GB RAM / 6–8 GB VRAM | `gemma4:e4b` | Fast with `think: false`; supports multimodal vision and tool calling. |
| **Power** | 32+ GB RAM / 16+ GB VRAM | `gemma4:26b` or `qwen2.5-coder:14b`/`32b` | Can pair a larger model with `verify_model` for local double-pass audits. |
| **Remote (LAN)** | Weak laptop + home server/GPU | Any model on the remote host | Point `OLLAMA_HOST` to `http://<SERVER_IP>:11434`. |

### Performance Tip (4–8 GB VRAM Laptops)

On laptops with 4–8 GB VRAM and 16–32+ GB system RAM, enable Flash Attention and quantized KV cache on your **Ollama daemon** (e.g. `sudo systemctl edit ollama`) so more layers stay in fast VRAM instead of spilling to slower DDR4/DDR5 RAM:

```ini
[Service]
Environment="OLLAMA_FLASH_ATTENTION=1"
Environment="OLLAMA_KV_CACHE_TYPE=q8_0"
Environment="OLLAMA_KEEP_ALIVE=30m"
Environment="OLLAMA_MAX_LOADED_MODELS=2"
```

## Manual Configuration

Copy the server block from [`mcp_config.example.json`](./mcp_config.example.json) and replace `/ABSOLUTE/PATH/TO/ollama-local-mcp/server/index.mjs` with the actual path on your machine:

```json
{
  "mcpServers": {
    "ollama-local": {
      "command": "node",
      "args": [
        "/ABSOLUTE/PATH/TO/ollama-local-mcp/server/index.mjs"
      ],
      "env": {
        "OLLAMA_HOST": "http://localhost:11434",
        "OLLAMA_DEFAULT_MODEL": "gemma4:e4b",
        "OLLAMA_EMBED_MODEL": "nomic-embed-text",
        "OLLAMA_ALLOW_WRITE": "false",
        "OLLAMA_ALLOW_RUN": "false"
      }
    }
  }
}
```

> **Linux tip (`nvm` / `fnm` / Flatpak):** if your IDE cannot find `node` in its GUI `PATH` (for example Android Studio installed via Flatpak), replace `"command": "node"` with the absolute path returned by `which node` (or run `npm run setup`).

### Connecting by Client

- **Antigravity:** Place this repo inside your Antigravity plugins directory (e.g. `~/.gemini/config/plugins/ollama-local`) with your own `mcp_config.json`. It automatically picks up `plugin.json`, `rules/AGENTS.md`, and `skills/ollama-local/SKILL.md`.
- **Android Studio (Gemini Agent Mode):** Open **Settings > Tools > AI > MCP Servers**, enable MCP Servers, click **Add via JSON**, and paste the `ollama-local` block above. To add delegation rules, copy [`rules/AGENTS.md`](./rules/AGENTS.md) into **Settings > Tools > AI > Prompt Library > Rules** (IDE-wide) or into your project root as `AGENTS.md`.
  *(If your Android Studio version uses the Google Antigravity backend, it may already inherit the global Antigravity plugin — avoid duplicating it.)*
- **Claude Code:** Add the `ollama-local` block to your `.mcp.json` and include [`rules/AGENTS.md`](./rules/AGENTS.md) in your `CLAUDE.md`.
- **Cursor:** Add the `ollama-local` block to `~/.cursor/mcp.json` (or `.cursor/mcp.json`) and adapt [`rules/AGENTS.md`](./rules/AGENTS.md) as a rule file.

> **Security model:** `ollama_agent` is strictly read-only. Write tools (`ollama_fs_batch`, `ollama_scaffold`) default to `dry_run: true`, disable destructive deletes, guard against symlink escapes, and require `OLLAMA_ALLOW_WRITE=true` for disk changes. `ollama_run_and_triage` uses `execFile` (no shell) with a strict command allowlist and requires `OLLAMA_ALLOW_RUN=true`. Both write and run ops can be further restricted with `OLLAMA_ALLOWED_ROOTS`.

## Configuration (Environment Variables)

| Variable | Default | Purpose |
| :--- | :--- | :--- |
| `OLLAMA_HOST` | `http://localhost:11434` | Ollama base URL (local or LAN). |
| `OLLAMA_DEFAULT_MODEL` | `gemma4:e4b` | Default model tag for general tasks, triage, i18n, sanitization, and `ollama_agent` (`role: "general"`). |
| `OLLAMA_CODE_MODEL` | *(fallback: `OLLAMA_DEFAULT_MODEL`)* | Optional specialized coding model for `ollama_extract`, `ollama_review_changes`, `ollama_run_and_triage`, `ollama_scaffold`, `ollama_git_diff`, `ollama_summarize_log`, `ollama_repo_map`, `ollama_generate_tests`, `ollama_release_notes`, and `ollama_agent` (`role: "code"`). |
| `OLLAMA_VISION_MODEL` | *(fallback: `OLLAMA_DEFAULT_MODEL`)* | Optional multimodal model for `ollama_visual_audit` and any call with `image_paths`. |
| `OLLAMA_VERIFY_MODEL` | *(fallback: `OLLAMA_DEFAULT_MODEL`)* | Optional larger audit model auto-used by `ollama_generate_tests` (default `deep: true`) and `ollama_review_changes` (staged, high-severity, or large diffs), and explicitly via `deep: true` (`ollama_extract`, `ollama_release_notes`, `ollama_run_and_triage`), `role: "verify"` (`ollama_agent`), or `verify: true` (`ollama_generate`). |
| `OLLAMA_EMBED_MODEL` | `nomic-embed-text` | Default model tag for `ollama_embed` and `ollama_semantic_search`. |
| `OLLAMA_DEFAULT_NUM_CTX` | `16384` | Default `num_ctx` window (`2048..131072`). Set to `8192` on 4–6 GB VRAM laptops for faster GPU execution. |
| `OLLAMA_REQUEST_TIMEOUT_MS` | `600000` | Native `http`/`https` request timeout in ms (`15000..1800000`) for inference endpoints (avoids `undici` 300s `UND_ERR_HEADERS_TIMEOUT`). |
| `OLLAMA_FAST_TIMEOUT_MS` | `15000` | Timeout in ms (`1000..120000`) for fast metadata endpoints (`/api/version`, `/api/ps`, `/api/tags`). |
| `OLLAMA_PROGRESS_INTERVAL_MS` | `10000` | Interval in ms (`1000..60000`) between MCP `notifications/progress` heartbeats during long local calls. |
| `OLLAMA_AUTO_DEEP_MIN_LINES` | `120` | Changed-line threshold (`20..2000`) at which `ollama_review_changes` auto-escalates to `OLLAMA_VERIFY_MODEL`. |
| `OLLAMA_AUTO_DEEP_MIN_FILES` | `4` | Changed-file threshold (`1..50`) at which `ollama_review_changes` auto-escalates to `OLLAMA_VERIFY_MODEL`. |
| `OLLAMA_ENFORCE_LLM_REVIEW` | `false` | When `true` (or `1`), overrides `include_llm_review: false` on staged, high-severity, or substantial diffs in `ollama_review_changes`. |
| `OLLAMA_KEEP_ALIVE` | *(Ollama default)* | Optional default `keep_alive` (e.g. `30m`) sent when a call omits it, preventing frequent reloads. |
| `OLLAMA_INDEX_DIR` | `~/.cache/ollama-local-mcp/indexes` | Directory where `ollama_semantic_search` stores incremental vector indexes (outside git repos). |
| `OLLAMA_STATS_FILE` | `<repo_dir>/stats.json` | Path for cumulative JSON counters. |
| `OLLAMA_LOG_FILE` | `<repo_dir>/activity.jsonl` | Path for append-only per-call JSONL activity log. |
| `OLLAMA_LOG_ENABLED` | `true` | Set to `false` or `0` to disable per-call JSONL logging. |
| `OLLAMA_TOOL_GROUPS` | `all` *(setup emits `core,agent,qa`)* | Optional comma-separated filter (`core`, `agent`, `qa`, `fs`, `i18n`, `extra`). |
| `OLLAMA_ALLOW_WRITE` | `false` | Set to `true` (or `1`) to enable `dry_run: false` in `ollama_fs_batch`, `ollama_scaffold`, and `ollama_generate_tests`. |
| `OLLAMA_ALLOW_RUN` | `false` | Set to `true` (or `1`) to enable `ollama_run_and_triage` (and `run_after: true` in `ollama_generate_tests`). |
| `OLLAMA_EXTRA_COMMANDS` | *(empty)* | Optional comma-separated extra allowlisted command names for `ollama_run_and_triage`. |
| `OLLAMA_ALLOWED_ROOTS` | *(empty)* | Optional list of allowed absolute root directories for write/run ops (`:` separated on Linux/macOS, `;` on Windows). |
| `OLLAMA_PIXEL_AGENTS` | `false` | Set to `true` to show Ollama models as animated characters (`🟢 <model>`) in Pixel Agents (`v1.7+`; requires **Watch All Sessions**; Flatpak PID-namespace safe). |
| `OLLAMA_PIXEL_AGENTS_MODE` | `installed` | `installed` (1 character per installed model) or `active` (spawn lazily on first tool call). |
| `OLLAMA_PIXEL_AGENTS_POLL_MS` | `30000` | Optional `/api/tags` refresh interval (ms) in `installed` mode. |
| `OLLAMA_PIXEL_AGENTS_CLEANUP_ON_EXIT` | `false` | Keep the same Ollama avatars/desks across restarts (`false`) or remove them on MCP exit (`true`). |
| `OLLAMA_PIXEL_AGENTS_CLOUD_LABEL` | *(auto-detected)* | Optional label override for the Antigravity cloud avatar (`🔵 <label>`) in Pixel Agents. |

> **Antigravity cloud-agent hook:** to also show your Antigravity / Android Studio cloud agent (`🔵 <model>`) in Pixel Agents alongside local Ollama models (`🟢 <model>`), set `"enabled": true` in `hooks.json` (uses `sh ./hooks/run-pixel-agents-hook.sh`, which resolves `node` in `nvm`/`fnm`/Flatpak environments and always exits `0` with **0 bytes** on stdout so tool execution and permission prompts are never blocked).

## Measuring Real Work (`activity.jsonl` & CLI Report)

Every MCP tool call (except read-only `ollama_stats` checks) appends one compact, privacy-safe JSON line to `activity.jsonl` with timestamp, tool name, status, model, LLM call count, prompt/output/total tokens, duration, and truncated input metadata — **never** full file contents or base64 images.

```bash
# Summary report + last 15 calls
npm run report

# Only today (UTC)
npm run report:today

# Filter by tool and output JSON
node scripts/activity-report.mjs --tool ollama_agent --json

# Live watch while your cloud agent works
npm run report:follow
# or raw JSONL:
tail -f activity.jsonl
```

From any AI chat you can also call `ollama_stats` with `{ "recent": 10 }` (or `{ "clear_log": true }` to empty `activity.jsonl`, `{ "reset": true }` to zero `stats.json`).

## Smoke Testing

See [`tests/smoke-checklist.md`](./tests/smoke-checklist.md) for the smoke test checklist using the anonymized fixtures in `tests/fixtures/`.

## Status & Contributing

This is an early community-facing release (`v1.8.0`) benchmarked on a single laptop (i7-11th Gen, 32 GB RAM, RTX 3050 4 GB VRAM) with `gemma4:e4b`, `qwen2.5-coder:7b`/`14b`, and `nomic-embed-text`. Feedback, hardware compatibility reports, model recommendations for different RAM/VRAM tiers, and PRs are very welcome!

## License

[MIT](./LICENSE)
