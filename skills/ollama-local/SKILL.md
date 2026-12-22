---
name: ollama-local
description: Use the local Ollama MCP server (defaulting to Gemma 4 E4B / gemma4:e4b at http://localhost:11434) for health/VRAM checks, text & multimodal generation/chat, low-token file I/O and local audit, yes/no/score/label & batch classification, log and git diff summarization, token stats, VRAM unloading, local embeddings, and read-only multi-step local tool-calling research via ollama_agent.
---

# Ollama Local (Gemma 4 E4B)

This skill pairs with the `ollama-local` MCP server (v1.8.0) to run inference against a local Ollama instance (`http://localhost:11434`), defaulting to `gemma4:e4b` with native HTTP timeouts (no 300s `undici` cap), progressive context retries, `ENOENT` path suggestions, and role-based routing (`OLLAMA_CODE_MODEL`, `OLLAMA_VISION_MODEL`, `OLLAMA_VERIFY_MODEL`, `OLLAMA_EMBED_MODEL`).

## Available MCP Tools (24 in 6 groups; lean default `core,agent,qa` = 18 tools)

- `ollama_status` — Verify Ollama daemon reachability, version, whether `gemma4:e4b` is installed, and currently loaded models in memory/VRAM (`loadedModels`).
- `ollama_list_models` — List all locally installed models with parameter size and quantization details.
- `ollama_generate` — Single-prompt text or multimodal completion (`prompt`, optional `model`, `system`, `image_paths`, `think`, `num_ctx`, `keep_alive`, `temperature`, `max_tokens`, `format`, `validate_json`, `input_file`, `output_file`, `verify`, `verify_model`, `verify_criteria`). Defaults to `gemma4:e4b`.
- `ollama_chat` — Multi-turn chat completion (`messages` array of `{role, content, image_paths?}`, optional `model`, `format`, `think`, `num_ctx`, `keep_alive`, `temperature`, `max_tokens`). Defaults to `gemma4:e4b`.
- `ollama_classify` — Ultra-low-token deterministic local classification (`prompt`, `mode`: `"yes_no"` | `"score"` | `"label"`, optional `text`, `input_file`, `image_paths`, `min`, `max`, `labels`, `include_reason`, `model`, `think`, `num_ctx`, `keep_alive`). Returns compact JSON (e.g. `{"answer":"yes"}`, `{"score":8}`, `{"label":"bug"}`).
- `ollama_batch_classify` — Evaluate an array of `items` (`[{id?, text?, input_file?, image_paths?}]`) in a single MCP call using `yes_no`, `score`, or `label`. Returns `{count, summary, results}` or writes full results to `output_file` and returns only compact summary metadata.
- `ollama_summarize_log` — Smartly trims large logs (`text` or `input_file`, default `max_chars: 40000`) keeping head, tail, and error/stack lines, then returns a structured JSON error report (`has_error`, `severity`, `primary_error`, `locations`, `summary`, `suggested_next_step`). Supports `output_file`, `focus`, `think`, `num_ctx`, `keep_alive`.
- `ollama_git_diff` — Runs `git diff` safely via `execFile` on `repo_path` (supports `staged`, `base_ref`, `max_chars`) and performs `task`: `"summary"` | `"commit_message"` | `"review_risks"`. Short-circuits empty diffs at 0 LLM tokens. Supports `output_file`, `think`, `num_ctx`, `keep_alive`.
- `ollama_unload` — Unload a specific `model` (or all loaded models if omitted) from RAM/VRAM (`keep_alive: 0`).
- `ollama_stats` — Read (or `reset: true`) cumulative local token usage and call counts recorded in `stats.json`, plus `today`'s UTC summary and optional `recent` entries (`0..100`) from the chronological `activity.jsonl` log (or `clear_log: true` to empty the log).
- `ollama_embed` — Generate local vector embeddings via `/api/embed` (`input`: string or string[], optional `model` defaulting to `nomic-embed-text`, `num_ctx`, `keep_alive`, `output_file`, `include_vectors`).
- `ollama_agent` — Safe, read-only multi-step local tool-calling agent confined to `root_dir` (`task`, `root_dir`, optional `role`: `"general"` | `"code"` | `"verify"`, `max_steps` default `6` clamped `1..12`, `output_file`, `include_trace`, `model`, `think`, `num_ctx`, `keep_alive`). Internal tools: `list_files`, `read_file`, `search_text`, `git_status`, `git_diff`. Includes raw-JSON / `<tool_call>` fallback parsing.
- `ollama_repo_map` — Compact deterministic code map (files, line counts, classes/functions/exports, optional imports) inside `root_dir` at 0 LLM tokens, with per-file `(path, mtime, size)` symbol cache and optional local summary (`summarize: true`).
- `ollama_fs_batch` — Safe batch `mkdir`/`move`/`copy` confined to `root_dir` (`dry_run: true` by default, no deletes, no overwrites unless `overwrite: true`, optional `use_git_mv`, and 0-token `check_references` for moved files). Applying changes (`dry_run: false`) requires `OLLAMA_ALLOW_WRITE=true`.
- `ollama_scaffold` — Create directories and static or locally generated boilerplate files inside `root_dir` (`dry_run: true` by default, optional `context_files` and `instructions`). Applying changes (`dry_run: false`) requires `OLLAMA_ALLOW_WRITE=true`.
- `ollama_i18n_translate` — Batch translate Android `strings.xml` or JSON locale files locally, preserving `translatable="false"` and keys from `existing_target_file`, and deterministically validating placeholders (`%1$s`, `%d`, `{name}`, `{{var}}`).
- `ollama_sanitize` — Deterministic secret/PII redaction (`emails`, `home_paths`, `api_keys`, `jwt`, `private_keys`, `ips`, `phones`, plus `custom_terms`) at 0 LLM tokens, with optional local `use_llm_audit: true` pass on already-redacted text.
- `ollama_run_and_triage` — Allowlisted build/test/lint runner via `execFile` (no shell, auto-360s timeout for heavy release/build tasks). Returns compact status at 0 LLM tokens on pass; immediate deterministic triage on timeout; auto-triages log locally into JSON on failure (`deep: true` uses `OLLAMA_VERIFY_MODEL`). Requires `OLLAMA_ALLOW_RUN=true`.
- `ollama_extract` — Surgical Q&A and line-cited excerpt extraction over 1..10 large local files without bloating cloud context, with in-memory LRU caching (`bypass_cache: true` to force refresh), `ENOENT` similar-file suggestions, and optional `deep: true` (`OLLAMA_VERIFY_MODEL`).
- `ollama_review_changes` — Pre-commit / pre-PR git diff audit combining 0-token deterministic checks (debug prints, TODO/FIXME, potential secrets/home paths) with optional local LLM risk review (auto-escalates to `OLLAMA_VERIFY_MODEL` on `staged: true`, high-severity deterministic findings, or large diffs >= `OLLAMA_AUTO_DEEP_MIN_LINES` / >= `OLLAMA_AUTO_DEEP_MIN_FILES` files; override with `deep: true/false`; when `OLLAMA_ENFORCE_LLM_REVIEW=true`, `include_llm_review: false` is overridden on staged, high-severity, or substantial diffs).
- `ollama_semantic_search` — Incremental local vector search (`OLLAMA_EMBED_MODEL`, e.g. `nomic-embed-text`) storing indexes outside git repos (`~/.cache/ollama-local-mcp/indexes/` or `OLLAMA_INDEX_DIR`), returning top-K `file:Lstart-Lend` snippets.
- `ollama_visual_audit` — Structured local UI/screenshot audit (`overall_score`, `summary`, `strengths`, severity-ranked `issues`) using `OLLAMA_VISION_MODEL`.
- `ollama_generate_tests` — Local unit test generator (defaults to `OLLAMA_VERIFY_MODEL` when configured, else `OLLAMA_CODE_MODEL`; `dry_run: true` by default; `dry_run: false` writes `output_file` with `OLLAMA_ALLOW_WRITE=true`; `run_after: true` executes tests via `ollama_run_and_triage` with up to 2 local fix attempts).
- `ollama_release_notes` — Keep-a-Changelog Markdown release notes generated locally from `git log` / `git diff --stat` (`deep: true` uses `OLLAMA_VERIFY_MODEL`).

*(Opt-in groups outside the lean `core,agent,qa` default: `fs` = `ollama_fs_batch`/`ollama_scaffold`, `i18n` = `ollama_i18n_translate`, `extra` = `ollama_chat`/`ollama_embed`/`ollama_git_diff`. Set `OLLAMA_TOOL_GROUPS=all` to expose all 24.)*

## Workflow & Low-Token Best Practices

1. **Check status first** if unsure whether Ollama is running or `gemma4:e4b` is pulled: call `ollama_status`.
2. **Control thinking (`think`) vs `max_tokens`**: `think` is a top-level field on Ollama `/api/generate` and `/api/chat`. Set `think: false` for fast, simple tasks (short summaries, commit messages, translations, batch triage). Leave `think` unset for complex reasoning or strict JSON schemas; when thinking is enabled, omit `max_tokens` or use `>= 1024`.
3. **Use `ollama_classify` & `ollama_batch_classify` for decisions/triage**: evaluate text, files, or screenshots locally in 1 MCP call instead of multiple cloud turns.
4. **Use `ollama_agent` for bounded multi-step read-only investigations**: when you need to search patterns across a folder, inspect git status/diff alongside related files, and compile a factual report without spending cloud tokens on intermediate tool calls, delegate to `ollama_agent` (confined to `root_dir`; pass `output_file` for long reports).
5. **Offload logs, git diffs, and images**:
   - Use `ollama_summarize_log` instead of reading multi-thousand-line crash/build logs into cloud context.
   - Use `ollama_git_diff` for summarizing large diffs, drafting Conventional Commits, or quick risk scans.
   - Pass `image_paths` on `ollama_generate`, `ollama_chat`, `ollama_classify`, or `ollama_batch_classify` to inspect UI screenshots locally with `gemma4:e4b`.
6. **Keep large texts out of cloud context**: pass `input_file` and/or `output_file` so large inputs/outputs stay on disk and only compact metadata returns.
7. **Audit locally at 0 cloud tokens**: use `format` + `validate_json: true` for deterministic JSON checks, and `verify: true` (optionally with `verify_model`, e.g. `qwen2.5-coder:14b` or `OLLAMA_VERIFY_MODEL`) for a local second-pass audit.
8. **Manage VRAM & track savings**: call `ollama_unload` when finishing heavy local work to free GPU VRAM, and `ollama_stats` (optionally with `recent: N`) to inspect cumulative totals, today's summary, and recent per-call activity in `activity.jsonl`.
9. **Embeddings**: if `ollama_embed` reports a missing model, suggest `ollama pull nomic-embed-text` (or pass another installed embedding model).
