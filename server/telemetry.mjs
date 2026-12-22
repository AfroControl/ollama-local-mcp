/**
 * Local token-usage counters (stats.json), chronological activity log (activity.jsonl),
 * and AsyncLocalStorage call context for ollama-local MCP server.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs/promises';
import path from 'node:path';
import { summarizeAdvancedInput } from './advanced-tools.mjs';
import { summarizeButlerInput } from './butler-tools.mjs';
import { LOG_ENABLED, LOG_FILE, STATS_FILE } from './config.mjs';
import { summarizeQaInput } from './qa-tools.mjs';

export const callContext = new AsyncLocalStorage();

export function createEmptyStats() {
  const now = new Date().toISOString();
  return {
    since: now,
    last_updated: now,
    total_calls: 0,
    total_prompt_tokens: 0,
    total_output_tokens: 0,
    total_tokens: 0,
    total_duration_ms: 0,
    by_tool: {},
    by_model: {},
  };
}

export async function loadStats() {
  try {
    const raw = await fs.readFile(STATS_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    return {
      ...createEmptyStats(),
      ...parsed,
      by_tool: parsed.by_tool && typeof parsed.by_tool === 'object' ? parsed.by_tool : {},
      by_model: parsed.by_model && typeof parsed.by_model === 'object' ? parsed.by_model : {},
    };
  } catch {
    return createEmptyStats();
  }
}

export async function recordStats(toolName, model, ollamaData) {
  try {
    const promptTokens = Number(ollamaData?.prompt_eval_count) || 0;
    const outputTokens = Number(ollamaData?.eval_count) || 0;
    const totalTokens = promptTokens + outputTokens;
    const durationMs = Math.round((Number(ollamaData?.total_duration) || 0) / 1e6);

    const ctx = callContext.getStore();
    if (ctx) {
      ctx.llmCalls += 1;
      ctx.promptTokens += promptTokens;
      ctx.outputTokens += outputTokens;
      ctx.totalTokens += totalTokens;
      ctx.ollamaDurationMs += durationMs;
      if (model) ctx.models.add(model);
    }

    const stats = await loadStats();

    stats.last_updated = new Date().toISOString();
    stats.total_calls += 1;
    stats.total_prompt_tokens += promptTokens;
    stats.total_output_tokens += outputTokens;
    stats.total_tokens += totalTokens;
    stats.total_duration_ms += durationMs;

    if (!stats.by_tool[toolName]) {
      stats.by_tool[toolName] = { calls: 0, tokens: 0 };
    }
    stats.by_tool[toolName].calls += 1;
    stats.by_tool[toolName].tokens += totalTokens;

    if (!stats.by_model[model]) {
      stats.by_model[model] = { calls: 0, tokens: 0 };
    }
    stats.by_model[model].calls += 1;
    stats.by_model[model].tokens += totalTokens;

    await fs.mkdir(path.dirname(STATS_FILE), { recursive: true });
    await fs.writeFile(STATS_FILE, JSON.stringify(stats, null, 2), 'utf8');
  } catch {
    // Best-effort stats persistence; never fail the tool call.
  }
}

export function clipText(str, max = 80) {
  if (typeof str !== 'string') return undefined;
  const cleaned = str.replace(/\s+/g, ' ').trim();
  if (!cleaned) return undefined;
  return cleaned.length > max ? `${cleaned.slice(0, max - 1)}…` : cleaned;
}

export function compactObject(obj) {
  const out = {};
  let hasKeys = false;
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) {
      out[k] = v;
      hasKeys = true;
    }
  }
  return hasKeys ? out : undefined;
}

export function summarizeToolInput(toolName, args = {}) {
  if (!args || typeof args !== 'object') return undefined;
  switch (toolName) {
    case 'ollama_generate':
      return compactObject({
        prompt: clipText(args.prompt),
        input_file: args.input_file ? path.basename(args.input_file) : undefined,
        output_file: args.output_file ? path.basename(args.output_file) : undefined,
        images: Array.isArray(args.image_paths) && args.image_paths.length ? args.image_paths.length : undefined,
        think: typeof args.think === 'boolean' ? args.think : undefined,
        verify: args.verify ? true : undefined,
      });
    case 'ollama_chat': {
      const msgs = Array.isArray(args.messages) ? args.messages : [];
      const lastMsg = msgs.slice().reverse().find((m) => m?.content)?.content;
      return compactObject({
        messages: msgs.length,
        last_msg: clipText(lastMsg),
        think: typeof args.think === 'boolean' ? args.think : undefined,
      });
    }
    case 'ollama_classify':
      return compactObject({
        mode: args.mode,
        prompt: clipText(args.prompt),
        input_file: args.input_file ? path.basename(args.input_file) : undefined,
        images: Array.isArray(args.image_paths) && args.image_paths.length ? args.image_paths.length : undefined,
        think: typeof args.think === 'boolean' ? args.think : undefined,
      });
    case 'ollama_batch_classify':
      return compactObject({
        mode: args.mode,
        items: Array.isArray(args.items) ? args.items.length : 0,
        prompt: clipText(args.prompt),
        output_file: args.output_file ? path.basename(args.output_file) : undefined,
        think: typeof args.think === 'boolean' ? args.think : undefined,
      });
    case 'ollama_summarize_log':
      return compactObject({
        input_file: args.input_file ? path.basename(args.input_file) : undefined,
        text_chars: typeof args.text === 'string' && args.text.length ? args.text.length : undefined,
        focus: clipText(args.focus, 50),
        output_file: args.output_file ? path.basename(args.output_file) : undefined,
      });
    case 'ollama_git_diff':
      return compactObject({
        repo: args.repo_path ? path.basename(args.repo_path) : undefined,
        task: args.task || 'summary',
        staged: args.staged ? true : undefined,
        base_ref: args.base_ref || undefined,
        output_file: args.output_file ? path.basename(args.output_file) : undefined,
      });
    case 'ollama_agent':
      return compactObject({
        root: args.root_dir ? path.basename(args.root_dir) : undefined,
        max_steps: Number.isInteger(args.max_steps) ? args.max_steps : 6,
        task: clipText(args.task),
        output_file: args.output_file ? path.basename(args.output_file) : undefined,
      });
    case 'ollama_embed':
      return compactObject({
        inputs: Array.isArray(args.input) ? args.input.length : (args.input ? 1 : 0),
        output_file: args.output_file ? path.basename(args.output_file) : undefined,
      });
    case 'ollama_unload':
      return compactObject({
        target: args.model || 'all',
      });
    case 'ollama_stats':
      return compactObject({
        reset: args.reset ? true : undefined,
        clear_log: args.clear_log ? true : undefined,
      });
    default:
      return (
        summarizeButlerInput(toolName, args) ||
        summarizeQaInput(toolName, args) ||
        summarizeAdvancedInput(toolName, args)
      );
  }
}

export async function appendActivityLog(entry) {
  if (!LOG_ENABLED) return;
  try {
    await fs.mkdir(path.dirname(LOG_FILE), { recursive: true });
    await fs.appendFile(LOG_FILE, `${JSON.stringify(entry)}\n`, 'utf8');
  } catch {
    // Best-effort activity logging; never fail the tool call.
  }
}

export async function readActivityLog() {
  try {
    const raw = await fs.readFile(LOG_FILE, 'utf8');
    const entries = [];
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        entries.push(JSON.parse(trimmed));
      } catch {
        // Skip malformed lines safely.
      }
    }
    return entries;
  } catch {
    return [];
  }
}

export function computeTodaySummary(entries) {
  const todayPrefix = new Date().toISOString().slice(0, 10);
  let calls = 0;
  let ok = 0;
  let errors = 0;
  let totalTokens = 0;
  let durationMs = 0;
  const byTool = {};

  for (const e of entries) {
    if (typeof e?.ts !== 'string' || !e.ts.startsWith(todayPrefix)) continue;
    calls += 1;
    if (e.ok) ok += 1;
    else errors += 1;
    const tok = Number(e.total_tokens) || 0;
    const dur = Number(e.duration_ms) || 0;
    totalTokens += tok;
    durationMs += dur;
    const tool = e.tool || 'unknown';
    if (!byTool[tool]) byTool[tool] = { calls: 0, tokens: 0 };
    byTool[tool].calls += 1;
    byTool[tool].tokens += tok;
  }

  return {
    date: todayPrefix,
    calls,
    ok,
    errors,
    total_tokens: totalTokens,
    duration_ms: durationMs,
    by_tool: byTool,
  };
}
