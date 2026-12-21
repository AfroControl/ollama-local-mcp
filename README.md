# ollama-local-mcp

Zero-dependency **stdio MCP server** (`Node.js >= 18`) that turns a local [Ollama](https://ollama.com/) instance into a **"local AI butler"** for cloud coding agents (Antigravity, Android Studio Gemini Agent Mode, Claude Code, Cursor, etc.).

Instead of spending cloud tokens reading huge build logs, large git diffs, screenshots, batch triage lists, or multi-step read-only repo searches, your primary agent delegates those auxiliary tasks to a local model and keeps the cloud context focused on architecture, edits, and complex reasoning.

## Features — 12 MCP Tools (`v1.4.0`)

- **`ollama_status`** — Check server reachability, Ollama version, whether `OLLAMA_DEFAULT_MODEL` is installed, and currently loaded models in memory/VRAM (`/api/ps`).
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
- **`ollama_agent`** — Safe, read-only multi-step local tool-calling agent strictly confined to `root_dir` (`list_files`, `read_file`, `search_text`, `git_status`, `git_diff`), with `max_steps` (1–12), optional `include_trace`, and `output_file`.

## Prerequisites

1. **Node.js `>= 18`** (no `npm install` needed — zero external dependencies).
2. **Ollama** installed and running locally (or on a LAN machine):
   ```bash
   ollama serve
   ```
3. Pull a model suited to your machine (default is `gemma4:e4b`):
   ```bash
   ollama pull gemma4:e4b
   ```
4. *(Optional)* Pull an embedding model if you want to use `ollama_embed`:
   ```bash
   ollama pull nomic-embed-text
   ```

## Choosing a Model for Your Hardware

No code changes are required — just set `OLLAMA_DEFAULT_MODEL` (and `OLLAMA_HOST` if using a remote GPU) in your MCP config:

| Profile | Typical Machine | Suggested `OLLAMA_DEFAULT_MODEL` | Notes |
| :--- | :--- | :--- | :--- |
| **Lite** | 8–12 GB RAM (CPU or 4 GB VRAM) | `qwen2.5:3b` or `gemma3:4b` | Keep `max_steps` small on `ollama_agent`; skip vision if model is text-only. |
| **Balanced** *(default)* | 16 GB RAM / 6–8 GB VRAM | `gemma4:e4b` | Fast with `think: false`; supports multimodal vision and tool calling. |
| **Power** | 32+ GB RAM / 16+ GB VRAM | `gemma4:26b` or `qwen2.5-coder:14b`/`32b` | Can pair a larger model with `verify_model` for local double-pass audits. |
| **Remote (LAN)** | Weak laptop + home server/GPU | Any model on the remote host | Point `OLLAMA_HOST` to `http://<SERVER_IP>:11434`. |

## Quick Setup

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
        "OLLAMA_EMBED_MODEL": "nomic-embed-text"
      }
    }
  }
}
```

> **Linux tip (`nvm` / `fnm`):** if your IDE cannot find `node` in its GUI `PATH`, replace `"command": "node"` with the absolute path returned by `which node`.

### Connecting by Client

- **Antigravity:** Place this repo inside your Antigravity plugins directory (e.g. `~/.gemini/config/plugins/ollama-local`) with your own `mcp_config.json`. It automatically picks up `plugin.json`, `rules/AGENTS.md`, and `skills/ollama-local/SKILL.md`.
- **Android Studio (Gemini Agent Mode):** Open **Settings > Tools > AI > MCP Servers**, enable MCP Servers, click **Add via JSON**, and paste the `ollama-local` block above. To add delegation rules, copy [`rules/AGENTS.md`](./rules/AGENTS.md) into **Settings > Tools > AI > Prompt Library > Rules** (IDE-wide) or into your project root as `AGENTS.md`.
  *(If your Android Studio version uses the Google Antigravity backend, it may already inherit the global Antigravity plugin — avoid duplicating it.)*
- **Claude Code:** Add the `ollama-local` block to your `.mcp.json` and include [`rules/AGENTS.md`](./rules/AGENTS.md) in your `CLAUDE.md`.
- **Cursor:** Add the `ollama-local` block to `~/.cursor/mcp.json` (or `.cursor/mcp.json`) and adapt [`rules/AGENTS.md`](./rules/AGENTS.md) as a rule file.

> **Security note:** `ollama_agent` is strictly read-only and confines all file operations (including symlinks) inside `root_dir`. `ollama_git_diff` uses `execFile` without a shell.

## Configuration (Environment Variables)

| Variable | Default | Purpose |
| :--- | :--- | :--- |
| `OLLAMA_HOST` | `http://localhost:11434` | Ollama base URL (local or LAN). |
| `OLLAMA_DEFAULT_MODEL` | `gemma4:e4b` | Default model tag for generation, chat, triage, logs, diffs, and agent runs. |
| `OLLAMA_EMBED_MODEL` | `nomic-embed-text` | Default model tag for `ollama_embed`. |
| `OLLAMA_STATS_FILE` | `<repo_dir>/stats.json` | Path for cumulative JSON counters. |
| `OLLAMA_LOG_FILE` | `<repo_dir>/activity.jsonl` | Path for append-only per-call JSONL activity log. |
| `OLLAMA_LOG_ENABLED` | `true` | Set to `false` or `0` to disable per-call JSONL logging. |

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

See [`tests/smoke-checklist.md`](./tests/smoke-checklist.md) for the 10-point smoke test covering all 12 tools using the anonymized fixtures in `tests/fixtures/`.

## Status & Contributing

This is an early community-facing release (`v1.4.0`) tested primarily on a single laptop with `gemma4:e4b`. Feedback, hardware compatibility reports, model recommendations for different RAM/VRAM tiers, and PRs are very welcome!

## License

[MIT](./LICENSE)
