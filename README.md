# ollama-local-mcp

Zero-dependency **stdio MCP server** (`Node.js >= 18`) that turns a local [Ollama](https://ollama.com/) instance into a **"local AI butler"** for cloud coding agents (Antigravity, Android Studio Gemini Agent Mode, Claude Code, Cursor, etc.).

Instead of spending cloud tokens reading huge build logs, large git diffs, full directory trees, screenshots, batch triage lists, i18n locale files, or multi-step read-only repo searches, your primary agent delegates those auxiliary tasks to a local model and keeps the cloud context focused on architecture, edits, and complex reasoning.

## Features — 20 MCP Tools in 5 Configurable Groups (`v1.6.0`)

Filter exposed tools via `OLLAMA_TOOL_GROUPS` (e.g. `core,agent,qa`) to keep cloud context lean. By default, all 5 groups are enabled.

### `core` (11)

- **`ollama_status`** — Check server reachability, Ollama version, whether `OLLAMA_DEFAULT_MODEL` is installed, loaded VRAM (`/api/ps`), and active `enabledToolGroups` / `enabledToolsCount`.
- **`ollama_list_models`** — List all locally installed Ollama models with size and quantization details.
- **`ollama_generate`** — Single-prompt text/multimodal generation (`input_file`, `output_file`, `image_paths`, `think`, `num_ctx`, `keep_alive`, `format`, `validate_json`, and local second-pass `verify` / `verify_model`).
- **`ollama_chat`** — Multi-turn chat completion (supports per-message `image_paths`, `format`, `think`, `num_ctx`, `keep_alive`).
- **`ollama_classify`** — Ultra-low-token deterministic classification (`yes_no`, `score`, `label`) supporting inline text, `input_file`, and `image_paths`.
- **`ollama_batch_classify`** — Sequential batch classification/scoring across multiple items in one MCP call, returning an aggregate summary (or saving full results to `output_file`).
- **`ollama_summarize_log`** — Smart deterministic log trimming + structured JSON error report (`has_error`, `severity`, `primary_error`, `locations`, `summary`, `suggested_next_step`).
- **`ollama_git_diff`** — Safe `execFile`-based local `git diff` reader (no shell) for `summary`, `commit_message`, or `review_risks` (zero LLM tokens on empty diffs).
- **`ollama_unload`** — Unload one or all loaded models from RAM/VRAM (`keep_alive: 0`).
- **`ollama_stats`** — Read or reset cumulative local token usage (`stats.json`), see `today`'s UTC summary, and inspect or clear the chronological per-call log (`activity.jsonl` via `recent` / `clear_log`).
- **`ollama_embed`** — Generate local vector embeddings via `/api/embed` (defaults to `nomic-embed-text`).

### `agent` (3)

- **`ollama_agent`** — Safe, read-only multi-step local tool-calling agent strictly confined to `root_dir` (`list_files`, `read_file`, `search_text`, `git_status`, `git_diff`), with `max_steps` (1–12), optional `include_trace`, and `output_file`.
- **`ollama_repo_map`** — Compact deterministic code map (files, line counts, classes/functions/exports, optional imports) inside `root_dir` at 0 LLM tokens, with optional local summary (`summarize: true`).
- **`ollama_extract`** — Surgical question-answering and line-cited excerpt extraction over 1..10 large local files without bloating cloud context.

### `fs` (2)

- **`ollama_fs_batch`** — Safe batch `mkdir` / `move` / `copy` strictly confined to `root_dir` (`dry_run: true` by default, no deletes, no overwrites unless `overwrite: true`, chained ops supported, optional `use_git_mv`, and 0-token `check_references`). Requires `OLLAMA_ALLOW_WRITE=true` when `dry_run: false`.
- **`ollama_scaffold`** — Create folder structures and static or locally generated boilerplate files inside `root_dir` (`dry_run: true` by default, optional `context_files` and `instructions`). Requires `OLLAMA_ALLOW_WRITE=true` when `dry_run: false`.

### `i18n` (1)

- **`ollama_i18n_translate`** — Batch translate Android `strings.xml` or JSON locale files locally, preserving `translatable="false"` and already-translated keys (`existing_target_file`), and deterministically validating placeholders (`%1$s`, `%2$d`, `{name}`, `{{var}}`).

### `qa` (3)

- **`ollama_sanitize`** — Deterministically redact secrets and PII (`emails`, `home_paths`, `api_keys`, `jwt`, `private_keys`, non-loopback `ips`, `phones`, plus `custom_terms`) at 0 LLM tokens, with optional local `use_llm_audit: true` pass.
- **`ollama_run_and_triage`** — Allowlisted build/test/lint runner via `execFile` (no shell). Returns compact status at 0 LLM tokens on pass; auto-triages log locally into JSON on failure. Requires `OLLAMA_ALLOW_RUN=true`.
- **`ollama_review_changes`** — Pre-commit / pre-PR git diff audit combining 0-token deterministic checks (debug prints, `TODO`/`FIXME`, potential secrets/home paths) with optional local LLM risk review.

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
| `OLLAMA_DEFAULT_MODEL` | `gemma4:e4b` | Default model tag for generation, chat, triage, logs, diffs, scaffolding, i18n, review, and agent runs. |
| `OLLAMA_EMBED_MODEL` | `nomic-embed-text` | Default model tag for `ollama_embed`. |
| `OLLAMA_KEEP_ALIVE` | *(Ollama default)* | Optional default `keep_alive` (e.g. `30m`) sent when a call omits it, preventing frequent reloads. |
| `OLLAMA_STATS_FILE` | `<repo_dir>/stats.json` | Path for cumulative JSON counters. |
| `OLLAMA_LOG_FILE` | `<repo_dir>/activity.jsonl` | Path for append-only per-call JSONL activity log. |
| `OLLAMA_LOG_ENABLED` | `true` | Set to `false` or `0` to disable per-call JSONL logging. |
| `OLLAMA_TOOL_GROUPS` | `all` | Optional comma-separated filter (`core`, `agent`, `fs`, `i18n`, `qa`). |
| `OLLAMA_ALLOW_WRITE` | `false` | Set to `true` (or `1`) to enable `dry_run: false` in `ollama_fs_batch` and `ollama_scaffold`. |
| `OLLAMA_ALLOW_RUN` | `false` | Set to `true` (or `1`) to enable `ollama_run_and_triage`. |
| `OLLAMA_EXTRA_COMMANDS` | *(empty)* | Optional comma-separated extra allowlisted command names for `ollama_run_and_triage`. |
| `OLLAMA_ALLOWED_ROOTS` | *(empty)* | Optional list of allowed absolute root directories for write/run ops (`:` separated on Linux/macOS, `;` on Windows). |
| `OLLAMA_PIXEL_AGENTS` | `false` | Set to `true` to show Ollama models as animated characters in Pixel Agents (`v1.7+`; requires **Watch All Sessions**). |
| `OLLAMA_PIXEL_AGENTS_MODE` | `installed` | `installed` (1 character per installed model) or `active` (spawn lazily on first tool call). |
| `OLLAMA_PIXEL_AGENTS_POLL_MS` | `30000` | Optional `/api/tags` refresh interval (ms) in `installed` mode. |
| `OLLAMA_PIXEL_AGENTS_CLEANUP_ON_EXIT` | `false` | Keep the same Ollama avatars/desks across restarts (`false`) or remove them on MCP exit (`true`). |

> **Antigravity cloud-agent hook:** to also show your Antigravity cloud agent in Pixel Agents alongside local Ollama models, set `"enabled": true` in `hooks.json` (uses `hooks/pixel-agents-hook.mjs`, always emits `{}` so permission prompts are never bypassed).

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
tail -F l
```

From any AI chat you can also call `ollama_stats` with `{ "recent": 10 }` (or `{ "clear_log": true }` to empty `l`, `{ "reset": true }` to zero `stats.json`).

## Smoke Testing

See [`tests/smoke-checklist.md`](./tests/smoke-checklist.md) for the 18-point smoke test covering all 20 tools using the anonymized fixtures in `tests/fixtures/`.

## Status & Contributing

This is an early community-facing release (`v1.6.0`) tested primarily on a single laptop with `gemma4:e4b`. Feedback, hardware compatibility reports, model recommendations for different RAM/VRAM tiers, and PRs are very welcome!

## License

[MIT](./LICENSE)
