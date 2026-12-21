#!/usr/bin/env node
/**
 * Zero-dependency stdio MCP server for local Ollama (defaulting to gemma4:e4b).
 * Features (v1.6.0):
 *  - Low-token file I/O (input_file / output_file)
 *  - Local self/cross-model verification (verify / verify_model)
 *  - Deterministic JSON validation (validate_json / format)
 *  - Ultra-compact classification & batch triage (ollama_classify / ollama_batch_classify)
 *  - Multimodal vision support (image_paths)
 *  - Top-level thinking toggle (think) & context size (num_ctx) & keep_alive
 *  - Log & git diff summarization (ollama_summarize_log / ollama_git_diff)
 *  - VRAM unloading (ollama_unload) & active model status (/api/ps)
 *  - Local token-usage tracking (ollama_stats) & per-call JSONL log (activity.jsonl)
 *  - Local embeddings (ollama_embed)
 *  - Read-only multi-step local tool-calling agent (ollama_agent)
 *  - Repo mapping, guarded fs batch/scaffold, i18n translation & sanitization (butler-tools.mjs)
 *  - Allowlisted run-and-triage, surgical extraction, pre-commit review & tool groups (qa-tools.mjs)
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { ADVANCED_TOOLS, createAdvancedHandlers, summarizeAdvancedInput } from './advanced-tools.mjs';
import { BUTLER_TOOLS, createButlerHandlers, summarizeButlerInput } from './butler-tools.mjs';
import { createPixelAgentsBridge } from './pixel-agents-bridge.mjs';
import { QA_TOOLS, createQaHandlers, summarizeQaInput } from './qa-tools.mjs';

const execFileAsync = promisify(execFile);

const OLLAMA_HOST = (process.env.OLLAMA_HOST || 'http://localhost:11434').replace(/\/+$/, '');
const DEFAULT_MODEL = process.env.OLLAMA_DEFAULT_MODEL || 'gemma4:e4b';
const DEFAULT_EMBED_MODEL = process.env.OLLAMA_EMBED_MODEL || 'nomic-embed-text';
const CODE_MODEL = process.env.OLLAMA_CODE_MODEL || DEFAULT_MODEL;
const VISION_MODEL = process.env.OLLAMA_VISION_MODEL || DEFAULT_MODEL;
const VERIFY_MODEL = process.env.OLLAMA_VERIFY_MODEL || '';
const DEFAULT_KEEP_ALIVE = process.env.OLLAMA_KEEP_ALIVE || undefined;
const parsedDefaultNumCtx = Number.parseInt(process.env.OLLAMA_DEFAULT_NUM_CTX || '', 10);
const DEFAULT_NUM_CTX =
  Number.isInteger(parsedDefaultNumCtx) && parsedDefaultNumCtx >= 2048
    ? Math.min(131072, parsedDefaultNumCtx)
    : 16384;

const CODE_TOOLS = new Set([
  'ollama_run_and_triage',
  'ollama_extract',
  'ollama_review_changes',
  'ollama_scaffold',
  'ollama_git_diff',
  'ollama_summarize_log',
  'ollama_repo_map',
]);

function hasImagesInArgs(toolName, args) {
  if (!args || typeof args !== 'object') return false;
  if (Array.isArray(args.image_paths) && args.image_paths.length > 0) return true;
  if (
    toolName === 'ollama_chat' &&
    Array.isArray(args.messages) &&
    args.messages.some((m) => Array.isArray(m?.image_paths) && m.image_paths.length > 0)
  ) {
    return true;
  }
  if (
    toolName === 'ollama_batch_classify' &&
    Array.isArray(args.items) &&
    args.items.some((item) => Array.isArray(item?.image_paths) && item.image_paths.length > 0)
  ) {
    return true;
  }
  return false;
}

function resolveToolModel(toolName, args) {
  if (typeof args?.model === 'string' && args.model.trim()) return args.model.trim();
  if (toolName === 'ollama_embed' || toolName === 'ollama_semantic_search') return DEFAULT_EMBED_MODEL;
  if (toolName === 'ollama_visual_audit' || hasImagesInArgs(toolName, args)) return VISION_MODEL;
  if (
    (toolName === 'ollama_review_changes' || toolName === 'ollama_release_notes') &&
    args?.deep === true
  ) {
    return VERIFY_MODEL || CODE_MODEL;
  }
  if (toolName === 'ollama_generate_tests' || toolName === 'ollama_release_notes') {
    return CODE_MODEL;
  }
  if (toolName === 'ollama_agent') {
    return args?.role === 'code' ? CODE_MODEL : DEFAULT_MODEL;
  }
  if (CODE_TOOLS.has(toolName)) return CODE_MODEL;
  return DEFAULT_MODEL;
}
const STATS_FILE =
  process.env.OLLAMA_STATS_FILE ||
  path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'stats.json');
const LOG_FILE =
  process.env.OLLAMA_LOG_FILE ||
  path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'activity.jsonl');
const LOG_ENABLED =
  process.env.OLLAMA_LOG_ENABLED !== 'false' && process.env.OLLAMA_LOG_ENABLED !== '0';
const callContext = new AsyncLocalStorage();

const SERVER_INFO = {
  name: 'ollama-local',
  version: '1.7.0',
};

const ALL_TOOLS = [
  {
    name: 'ollama_status',
    description:
      'Check whether the local Ollama server is running, its version, whether the default model (gemma4:e4b) is installed, and which models are currently loaded in memory/VRAM.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'ollama_list_models',
    description: 'List all models currently available in the local Ollama instance.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'ollama_generate',
    description:
      'Run single-prompt text or multimodal generation against a local Ollama model (defaults to gemma4:e4b). Supports input_file, output_file, image_paths, think toggle, num_ctx, keep_alive, deterministic JSON validation, and local verify pass.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: {
          type: 'string',
          description: 'The user prompt to send to the model.',
        },
        input_file: {
          type: 'string',
          description:
            'Optional absolute path to a local text file whose contents are appended to the prompt locally (keeps large text out of cloud context).',
        },
        output_file: {
          type: 'string',
          description:
            'Optional absolute path to write the generated output directly to disk, returning only compact metadata instead of the full text.',
        },
        image_paths: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Optional absolute paths to local image files to attach for multimodal vision models like gemma4:e4b.',
        },
        model: {
          type: 'string',
          description: `Ollama model tag (defaults to ${DEFAULT_MODEL}).`,
        },
        system: {
          type: 'string',
          description: 'Optional system prompt.',
        },
        format: {
          description:
            'Optional Ollama structured output format: "json" or a JSON Schema object.',
          oneOf: [{ type: 'string', enum: ['json'] }, { type: 'object' }],
        },
        validate_json: {
          type: 'boolean',
          description:
            'Deterministically parse output with JSON.parse (0 LLM tokens) and report validation status.',
        },
        verify: {
          type: 'boolean',
          description:
            'Run a second 100% local audit/refinement pass on the draft before returning or saving.',
        },
        verify_model: {
          type: 'string',
          description:
            'Optional Ollama model tag for the local verify pass (defaults to the generation model).',
        },
        verify_criteria: {
          type: 'string',
          description:
            'Optional checklist/criteria for the local verify pass.',
        },
        think: {
          type: 'boolean',
          description:
            'Top-level Ollama thinking control. Set false for faster responses on simple tasks; omit for model default.',
        },
        num_ctx: {
          type: 'integer',
          description: 'Optional context window size (maps to options.num_ctx).',
        },
        keep_alive: {
          description: 'Optional model keep-alive duration (e.g. "5m", "10m", or 0 to unload immediately).',
          oneOf: [{ type: 'string' }, { type: 'number' }],
        },
        temperature: {
          type: 'number',
          description: 'Sampling temperature (e.g. 0.0 to 1.0).',
        },
        max_tokens: {
          type: 'integer',
          description:
            'Maximum number of tokens to predict (maps to num_predict). Avoid low values (< 1024) on thinking models like gemma4:e4b unless think is false.',
        },
      },
      required: ['prompt'],
      additionalProperties: false,
    },
  },
  {
    name: 'ollama_chat',
    description:
      'Run multi-turn chat completion against a local Ollama model (defaults to gemma4:e4b). Supports per-message image_paths, format, think toggle, num_ctx, and keep_alive.',
    inputSchema: {
      type: 'object',
      properties: {
        messages: {
          type: 'array',
          description: 'Conversation messages in [{role, content, image_paths?}] format.',
          items: {
            type: 'object',
            properties: {
              role: {
                type: 'string',
                enum: ['system', 'user', 'assistant'],
              },
              content: {
                type: 'string',
              },
              image_paths: {
                type: 'array',
                items: { type: 'string' },
                description: 'Optional local image file paths for this message.',
              },
            },
            required: ['role', 'content'],
            additionalProperties: false,
          },
        },
        model: {
          type: 'string',
          description: `Ollama model tag (defaults to ${DEFAULT_MODEL}).`,
        },
        format: {
          description:
            'Optional Ollama structured output format: "json" or a JSON Schema object.',
          oneOf: [{ type: 'string', enum: ['json'] }, { type: 'object' }],
        },
        think: {
          type: 'boolean',
          description:
            'Top-level Ollama thinking control. Set false for faster responses on simple tasks; omit for model default.',
        },
        num_ctx: {
          type: 'integer',
          description: 'Optional context window size (maps to options.num_ctx).',
        },
        keep_alive: {
          description: 'Optional model keep-alive duration (e.g. "5m" or 0 to unload immediately).',
          oneOf: [{ type: 'string' }, { type: 'number' }],
        },
        temperature: {
          type: 'number',
          description: 'Sampling temperature (e.g. 0.0 to 1.0).',
        },
        max_tokens: {
          type: 'integer',
          description:
            'Maximum number of tokens to predict (maps to num_predict). Avoid low values (< 1024) on thinking models like gemma4:e4b unless think is false.',
        },
      },
      required: ['messages'],
      additionalProperties: false,
    },
  },
  {
    name: 'ollama_classify',
    description:
      'Ultra-low-token local classification or scoring via Ollama. Returns only a compact deterministic JSON result: yes/no, numeric score in a range, or a label from an allowed list. Supports text, input_file, and image_paths.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: {
          type: 'string',
          description: 'The question or evaluation criteria.',
        },
        text: {
          type: 'string',
          description: 'Optional inline text to evaluate.',
        },
        input_file: {
          type: 'string',
          description:
            'Optional absolute path to a local file to evaluate without loading it into cloud context.',
        },
        image_paths: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Optional absolute paths to local image files for multimodal classification.',
        },
        mode: {
          type: 'string',
          enum: ['yes_no', 'score', 'label'],
          description:
            'Output mode: "yes_no" (yes/no), "score" (integer in [min, max]), or "label" (one of labels).',
        },
        min: {
          type: 'integer',
          description: 'Minimum score when mode is "score" (default: 1).',
        },
        max: {
          type: 'integer',
          description: 'Maximum score when mode is "score" (default: 10).',
        },
        labels: {
          type: 'array',
          items: { type: 'string' },
          description: 'Allowed labels when mode is "label".',
        },
        include_reason: {
          type: 'boolean',
          description:
            'Include a 1-sentence reason (default: false for minimum token output).',
        },
        model: {
          type: 'string',
          description: `Ollama model tag (defaults to ${DEFAULT_MODEL}).`,
        },
        think: {
          type: 'boolean',
          description: 'Optional top-level thinking toggle.',
        },
        num_ctx: {
          type: 'integer',
          description: 'Optional context window size (maps to options.num_ctx).',
        },
        keep_alive: {
          description: 'Optional model keep-alive duration (e.g. "5m" or 0).',
          oneOf: [{ type: 'string' }, { type: 'number' }],
        },
      },
      required: ['prompt', 'mode'],
      additionalProperties: false,
    },
  },
  {
    name: 'ollama_batch_classify',
    description:
      'Classify or score multiple texts/files/images sequentially in one MCP call using Ollama, returning compact per-item results and an aggregate summary (or saving full results to output_file).',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: {
          type: 'string',
          description: 'Shared evaluation question or criteria applied to every item.',
        },
        mode: {
          type: 'string',
          enum: ['yes_no', 'score', 'label'],
          description: 'Classification mode applied to every item.',
        },
        items: {
          type: 'array',
          description: 'List of items to evaluate.',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'Optional identifier for the item.' },
              text: { type: 'string', description: 'Optional inline text.' },
              input_file: { type: 'string', description: 'Optional local file path.' },
              image_paths: {
                type: 'array',
                items: { type: 'string' },
                description: 'Optional local image paths.',
              },
            },
            additionalProperties: false,
          },
        },
        min: {
          type: 'integer',
          description: 'Minimum score when mode is "score" (default: 1).',
        },
        max: {
          type: 'integer',
          description: 'Maximum score when mode is "score" (default: 10).',
        },
        labels: {
          type: 'array',
          items: { type: 'string' },
          description: 'Allowed labels when mode is "label".',
        },
        include_reason: {
          type: 'boolean',
          description: 'Include a 1-sentence reason per item (default: false).',
        },
        model: {
          type: 'string',
          description: `Ollama model tag (defaults to ${DEFAULT_MODEL}).`,
        },
        think: {
          type: 'boolean',
          description: 'Optional top-level thinking toggle.',
        },
        num_ctx: {
          type: 'integer',
          description: 'Optional context window size (maps to options.num_ctx).',
        },
        keep_alive: {
          description: 'Optional model keep-alive duration (e.g. "5m" or 0).',
          oneOf: [{ type: 'string' }, { type: 'number' }],
        },
        output_file: {
          type: 'string',
          description:
            'Optional absolute path to write full batch results JSON to disk, returning only compact summary metadata.',
        },
      },
      required: ['prompt', 'mode', 'items'],
      additionalProperties: false,
    },
  },
  {
    name: 'ollama_summarize_log',
    description:
      'Deterministically trim a large build/test/crash log locally and summarize it into a compact structured JSON error report via Ollama (keeping huge logs out of cloud context).',
    inputSchema: {
      type: 'object',
      properties: {
        text: {
          type: 'string',
          description: 'Optional inline log text.',
        },
        input_file: {
          type: 'string',
          description: 'Optional absolute path to a local log file.',
        },
        focus: {
          type: 'string',
          description: 'Optional hint about what error or subsystem to focus on.',
        },
        max_chars: {
          type: 'integer',
          description: 'Maximum log characters sent to the local model after smart trimming (default: 40000).',
        },
        output_file: {
          type: 'string',
          description:
            'Optional absolute path to write the full JSON report to disk, returning compact error metadata.',
        },
        model: {
          type: 'string',
          description: `Ollama model tag (defaults to ${DEFAULT_MODEL}).`,
        },
        think: {
          type: 'boolean',
          description: 'Optional top-level thinking toggle.',
        },
        num_ctx: {
          type: 'integer',
          description: 'Optional context window size (maps to options.num_ctx).',
        },
        keep_alive: {
          description: 'Optional model keep-alive duration (e.g. "5m" or 0).',
          oneOf: [{ type: 'string' }, { type: 'number' }],
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'ollama_git_diff',
    description:
      'Read a git diff locally via execFile (safe, no shell) and summarize changes, draft a Conventional Commit message, or review risks using local Ollama.',
    inputSchema: {
      type: 'object',
      properties: {
        repo_path: {
          type: 'string',
          description: 'Absolute path to the git repository.',
        },
        staged: {
          type: 'boolean',
          description: 'Inspect staged changes only (default: false).',
        },
        base_ref: {
          type: 'string',
          description: 'Optional git base ref to diff against (e.g. "main" or "HEAD~1").',
        },
        task: {
          type: 'string',
          enum: ['summary', 'commit_message', 'review_risks'],
          description: 'Analysis task to perform (default: "summary").',
        },
        max_chars: {
          type: 'integer',
          description: 'Maximum diff characters sent to the local model (default: 32000).',
        },
        output_file: {
          type: 'string',
          description:
            'Optional absolute path to write the generated result to disk, returning only compact metadata.',
        },
        model: {
          type: 'string',
          description: `Ollama model tag (defaults to ${DEFAULT_MODEL}).`,
        },
        think: {
          type: 'boolean',
          description: 'Optional top-level thinking toggle.',
        },
        num_ctx: {
          type: 'integer',
          description: 'Optional context window size (maps to options.num_ctx).',
        },
        keep_alive: {
          description: 'Optional model keep-alive duration (e.g. "5m" or 0).',
          oneOf: [{ type: 'string' }, { type: 'number' }],
        },
      },
      required: ['repo_path'],
      additionalProperties: false,
    },
  },
  {
    name: 'ollama_unload',
    description:
      'Unload one or all currently loaded Ollama models from RAM/VRAM by sending keep_alive: 0.',
    inputSchema: {
      type: 'object',
      properties: {
        model: {
          type: 'string',
          description: 'Optional model tag to unload. Omit to unload all currently loaded models.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'ollama_stats',
    description:
      'Read (or reset) cumulative local Ollama token usage, today summary, and recent per-call activity.jsonl log entries tracked by this MCP server.',
    inputSchema: {
      type: 'object',
      properties: {
        reset: {
          type: 'boolean',
          description: 'Reset saved stats counters to zero (default: false).',
        },
        recent: {
          type: 'integer',
          description: 'Include the last N entries from activity.jsonl (0..100, default: 0).',
        },
        clear_log: {
          type: 'boolean',
          description: 'Clear the chronological activity.jsonl log file (default: false).',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'ollama_embed',
    description:
      'Generate local vector embeddings via Ollama /api/embed (defaults to nomic-embed-text or OLLAMA_EMBED_MODEL).',
    inputSchema: {
      type: 'object',
      properties: {
        input: {
          description: 'A single string or array of strings to embed.',
          oneOf: [
            { type: 'string' },
            { type: 'array', items: { type: 'string' } },
          ],
        },
        model: {
          type: 'string',
          description: `Embedding model tag (defaults to ${DEFAULT_EMBED_MODEL}).`,
        },
        num_ctx: {
          type: 'integer',
          description: 'Optional context window size (maps to options.num_ctx).',
        },
        keep_alive: {
          description: 'Optional model keep-alive duration (e.g. "5m" or 0).',
          oneOf: [{ type: 'string' }, { type: 'number' }],
        },
        output_file: {
          type: 'string',
          description:
            'Optional absolute path to write full embeddings JSON to disk, returning only compact metadata.',
        },
        include_vectors: {
          type: 'boolean',
          description:
            'Include embedding vectors in the response (defaults to true unless output_file is set).',
        },
      },
      required: ['input'],
      additionalProperties: false,
    },
  },
  {
    name: 'ollama_agent',
    description:
      'Run a safe, read-only multi-step local tool-calling agent powered by Ollama (defaults to gemma4:e4b) confined to root_dir. The local model can call list_files, read_file, search_text, git_status, and git_diff locally at 0 cloud tokens for intermediate steps, returning only the final report (or saving it to output_file).',
    inputSchema: {
      type: 'object',
      properties: {
        task: {
          type: 'string',
          description: 'The research, audit, or inspection goal for the local agent.',
        },
        root_dir: {
          type: 'string',
          description: 'Absolute path to the directory the local agent is strictly confined to (read-only).',
        },
        max_steps: {
          type: 'integer',
          description: 'Maximum tool-calling loop iterations (default: 6, clamped to 1..12).',
        },
        output_file: {
          type: 'string',
          description:
            'Optional absolute path to write the final answer directly to disk, returning only compact metadata.',
        },
        include_trace: {
          type: 'boolean',
          description: 'Include compact tool-call trace in the response (default: false to minimize tokens).',
        },
        role: {
          type: 'string',
          enum: ['code', 'general'],
          description: 'Model role: "general" uses OLLAMA_DEFAULT_MODEL (default), "code" uses OLLAMA_CODE_MODEL.',
        },
        model: {
          type: 'string',
          description: `Ollama model tag (defaults to ${DEFAULT_MODEL}).`,
        },
        think: {
          type: 'boolean',
          description: 'Optional top-level Ollama thinking toggle.',
        },
        num_ctx: {
          type: 'integer',
          description: 'Optional context window size (default: 16384 for multi-step agent runs).',
        },
        keep_alive: {
          description: 'Optional model keep-alive duration (e.g. "5m" or 0).',
          oneOf: [{ type: 'string' }, { type: 'number' }],
        },
      },
      required: ['task', 'root_dir'],
      additionalProperties: false,
    },
  },
  ...BUTLER_TOOLS,
  ...QA_TOOLS,
  ...ADVANCED_TOOLS,
];

const TOOL_GROUPS = {
  core: [
    'ollama_status',
    'ollama_list_models',
    'ollama_generate',
    'ollama_chat',
    'ollama_classify',
    'ollama_batch_classify',
    'ollama_summarize_log',
    'ollama_git_diff',
    'ollama_unload',
    'ollama_stats',
    'ollama_embed',
  ],
  agent: ['ollama_agent', 'ollama_repo_map', 'ollama_extract', 'ollama_semantic_search'],
  fs: ['ollama_fs_batch', 'ollama_scaffold'],
  i18n: ['ollama_i18n_translate'],
  qa: [
    'ollama_sanitize',
    'ollama_run_and_triage',
    'ollama_review_changes',
    'ollama_visual_audit',
    'ollama_generate_tests',
    'ollama_release_notes',
  ],
};

const ALL_TOOL_NAMES = new Set(ALL_TOOLS.map((t) => t.name));

function resolveEnabledGroups() {
  const raw = (process.env.OLLAMA_TOOL_GROUPS || '').trim().toLowerCase();
  if (!raw || raw === 'all') {
    return Object.keys(TOOL_GROUPS);
  }
  const requested = raw.split(',').map((s) => s.trim()).filter(Boolean);
  const valid = requested.filter((g) => Object.prototype.hasOwnProperty.call(TOOL_GROUPS, g));
  return valid.length > 0 ? Array.from(new Set(valid)) : Object.keys(TOOL_GROUPS);
}

const ENABLED_GROUPS = resolveEnabledGroups();
const ENABLED_TOOL_NAMES = new Set();
for (const g of ENABLED_GROUPS) {
  for (const name of TOOL_GROUPS[g]) ENABLED_TOOL_NAMES.add(name);
}
const TOOLS = ALL_TOOLS.filter((t) => ENABLED_TOOL_NAMES.has(t.name));

async function ollamaFetch(urlPath, options = {}) {
  const url = `${OLLAMA_HOST}${urlPath}`;
  let res;
  try {
    res = await fetch(url, {
      ...options,
      headers: {
        'Content-Type': 'application/json',
        ...(options.headers || {}),
      },
    });
  } catch (err) {
    const cause = err?.cause?.code || err?.message || String(err);
    throw new Error(
      `Cannot connect to Ollama at ${OLLAMA_HOST} (${cause}). Make sure Ollama is running (e.g. "ollama serve").`
    );
  }

  const text = await res.text();
  let data;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { raw: text };
  }

  if (!res.ok) {
    const msg = data?.error || text || `HTTP ${res.status}`;
    const err = new Error(`Ollama API error (${res.status}): ${msg}`);
    err.status = res.status;
    throw err;
  }
  return data;
}

function buildOptions(args) {
  const opts = {};
  if (typeof args.temperature === 'number') opts.temperature = args.temperature;
  if (typeof args.max_tokens === 'number') opts.num_predict = args.max_tokens;
  if (typeof args.num_ctx === 'number') opts.num_ctx = args.num_ctx;
  if (typeof args.repeat_penalty === 'number') opts.repeat_penalty = args.repeat_penalty;
  return Object.keys(opts).length > 0 ? opts : undefined;
}

function applyCommonTopLevel(body, args) {
  if (typeof args.think === 'boolean') body.think = args.think;
  if (args.keep_alive !== undefined) body.keep_alive = args.keep_alive;
  else if (DEFAULT_KEEP_ALIVE !== undefined) body.keep_alive = DEFAULT_KEEP_ALIVE;
}

async function loadImagesBase64(imagePaths) {
  if (!Array.isArray(imagePaths) || imagePaths.length === 0) return [];
  const images = [];
  for (const imgPath of imagePaths) {
    if (typeof imgPath !== 'string' || !imgPath.trim()) {
      throw new Error(`Invalid image path: ${JSON.stringify(imgPath)}`);
    }
    const buf = await fs.readFile(imgPath);
    images.push(buf.toString('base64'));
  }
  return images;
}

async function resolveInputText(inlineText, inputFile) {
  let content = inlineText || '';
  if (inputFile) {
    const fileContent = await fs.readFile(inputFile, 'utf8');
    content = content ? `${content}\n\n${fileContent}` : fileContent;
  }
  return content;
}

function stripMarkdownCodeFences(text) {
  const trimmed = String(text ?? '').trim();
  const match = trimmed.match(/^```(?:[a-zA-Z0-9_-]+)?\s*\n([\s\S]*?)\n```$/);
  return match ? match[1].trim() : text;
}

function validateJsonString(text) {
  try {
    const parsed = JSON.parse(text);
    return { valid: true, parsed };
  } catch (err) {
    return { valid: false, error: err?.message || String(err) };
  }
}

function createEmptyStats() {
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

async function loadStats() {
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

async function recordStats(toolName, model, ollamaData) {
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

function clipText(str, max = 80) {
  if (typeof str !== 'string') return undefined;
  const cleaned = str.replace(/\s+/g, ' ').trim();
  if (!cleaned) return undefined;
  return cleaned.length > max ? `${cleaned.slice(0, max - 1)}…` : cleaned;
}

function compactObject(obj) {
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

function summarizeToolInput(toolName, args = {}) {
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

async function appendActivityLog(entry) {
  if (!LOG_ENABLED) return;
  try {
    await fs.mkdir(path.dirname(LOG_FILE), { recursive: true });
    await fs.appendFile(LOG_FILE, `${JSON.stringify(entry)}\n`, 'utf8');
  } catch {
    // Best-effort activity logging; never fail the tool call.
  }
}

async function readActivityLog() {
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

function computeTodaySummary(entries) {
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

async function runGenerateRaw(body, toolName = 'ollama_generate') {
  const data = await ollamaFetch('/api/generate', {
    method: 'POST',
    body: JSON.stringify(body),
  });
  await recordStats(toolName, body.model, data);
  return data;
}

async function runChatRaw(body, toolName = 'ollama_chat') {
  const data = await ollamaFetch('/api/chat', {
    method: 'POST',
    body: JSON.stringify(body),
  });
  await recordStats(toolName, body.model, data);
  return data;
}

async function runEmbedRaw(body, toolName = 'ollama_embed') {
  let data;
  try {
    data = await ollamaFetch('/api/embed', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  } catch (err) {
    const msg = err?.message || String(err);
    if (err?.status === 404 || /not found/i.test(msg)) {
      throw new Error(
        `Embedding model "${body.model}" is not installed in Ollama. Pull it with "ollama pull ${body.model}" or pass an installed embedding model via the "model" parameter.`
      );
    }
    throw err;
  }
  await recordStats(toolName, body.model, data);
  return data;
}

async function runGenerateWithContextRetry(buildBody, initialLimit, toolName) {
  try {
    return await runGenerateRaw(buildBody(initialLimit), toolName);
  } catch (err) {
    if (/context length/i.test(err?.message || '')) {
      const shrunk = Math.max(1200, Math.floor(initialLimit * 0.5));
      return await runGenerateRaw(buildBody(shrunk), toolName);
    }
    throw err;
  }
}

const AGENT_IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  'build',
  '.gradle',
  'dist',
  'target',
  '.idea',
  '__pycache__',
  '.venv',
  '.next',
  'out',
]);

const AGENT_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'list_files',
      description: 'List files and directories inside root_dir (or a relative subdir), skipping build/vendor folders.',
      parameters: {
        type: 'object',
        properties: {
          subdir: { type: 'string', description: 'Optional relative subdirectory inside root_dir (default: ".").' },
          max_depth: { type: 'integer', description: 'Maximum recursion depth (default: 3).' },
          max_entries: { type: 'integer', description: 'Maximum number of entries to return (default: 150).' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Read a numbered line range from a text file inside root_dir (read-only).',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative path to the file inside root_dir.' },
          start_line: { type: 'integer', description: '1-based start line (default: 1).' },
          end_line: { type: 'integer', description: '1-based inclusive end line (default: 200, max 250 lines per call).' },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_text',
      description: 'Case-insensitive literal text search across files inside root_dir. Returns relative file paths and line numbers.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Literal text substring to search for (case-insensitive).' },
          subdir: { type: 'string', description: 'Optional relative subdirectory inside root_dir.' },
          file_extension: { type: 'string', description: 'Optional extension filter, e.g. ".kt" or "kt".' },
          max_matches: { type: 'integer', description: 'Maximum matches to return (default: 40).' },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'git_status',
      description: 'Check short git status inside root_dir.',
      parameters: {
        type: 'object',
        properties: {},
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'git_diff',
      description: 'Inspect git diff inside root_dir (optionally staged or filtered to a single relative file path).',
      parameters: {
        type: 'object',
        properties: {
          staged: { type: 'boolean', description: 'Show staged diff only (default: false).' },
          path: { type: 'string', description: 'Optional relative path inside root_dir to filter the diff.' },
        },
      },
    },
  },
];

async function resolveSafePath(rootDir, relPath = '.') {
  const rootReal = await fs.realpath(path.resolve(rootDir));
  const normalizedRel = typeof relPath === 'string' && relPath.trim() ? relPath : '.';
  const candidate = path.resolve(rootReal, normalizedRel);
  if (candidate !== rootReal && !candidate.startsWith(rootReal + path.sep)) {
    throw new Error('Access denied: path escapes root_dir');
  }
  const targetReal = await fs.realpath(candidate);
  if (targetReal !== rootReal && !targetReal.startsWith(rootReal + path.sep)) {
    throw new Error('Access denied: symlink escapes root_dir');
  }
  return { rootReal, targetReal };
}

async function isBinaryBuffer(filePath) {
  let fh;
  try {
    fh = await fs.open(filePath, 'r');
    const buf = Buffer.alloc(1024);
    const { bytesRead } = await fh.read(buf, 0, 1024, 0);
    for (let i = 0; i < bytesRead; i += 1) {
      if (buf[i] === 0) return true;
    }
    return false;
  } finally {
    if (fh) await fh.close();
  }
}

function capToolOutput(text, maxChars = 12000) {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n... [truncated; total length: ${text.length} chars]`;
}

const AGENT_TOOL_NAMES = new Set(AGENT_TOOLS.map((t) => t.function.name));

function parseFallbackToolCalls(content) {
  if (typeof content !== 'string') return [];
  const trimmed = content.trim();
  if (!trimmed) return [];

  const candidates = [];
  const tagRegex = /<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/gi;
  let match;
  while ((match = tagRegex.exec(trimmed)) !== null) {
    if (match[1]) candidates.push(match[1].trim());
  }
  if (candidates.length === 0) {
    const unfenced = stripMarkdownCodeFences(trimmed).trim();
    if (unfenced.startsWith('{') || unfenced.startsWith('[')) {
      candidates.push(unfenced);
    }
  }

  const parsedCalls = [];
  for (const raw of candidates) {
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      continue;
    }
    const items = Array.isArray(parsed) ? parsed : [parsed];
    for (const item of items) {
      if (
        item &&
        typeof item === 'object' &&
        typeof item.name === 'string' &&
        AGENT_TOOL_NAMES.has(item.name) &&
        item.arguments &&
        typeof item.arguments === 'object' &&
        !Array.isArray(item.arguments)
      ) {
        parsedCalls.push({
          function: {
            name: item.name,
            arguments: item.arguments,
          },
        });
      }
    }
  }
  return parsedCalls;
}

async function executeAgentTool(rootDir, fnName, rawArgs) {
  try {
    let fnArgs = {};
    if (typeof rawArgs === 'string') {
      fnArgs = rawArgs.trim() ? JSON.parse(rawArgs) : {};
    } else if (rawArgs && typeof rawArgs === 'object') {
      fnArgs = rawArgs;
    }

    switch (fnName) {
      case 'list_files': {
        const { rootReal, targetReal } = await resolveSafePath(rootDir, fnArgs.subdir || '.');
        const maxDepth = Math.max(0, Math.min(8, Number.isInteger(fnArgs.max_depth) ? fnArgs.max_depth : 3));
        const maxEntries = Math.max(1, Math.min(500, Number.isInteger(fnArgs.max_entries) ? fnArgs.max_entries : 150));
        const entries = [];
        let truncated = false;

        async function walk(dir, depth) {
          if (entries.length >= maxEntries) {
            truncated = true;
            return;
          }
          const items = await fs.readdir(dir, { withFileTypes: true });
          items.sort((a, b) => a.name.localeCompare(b.name));
          for (const item of items) {
            if (entries.length >= maxEntries) {
              truncated = true;
              return;
            }
            if (item.isDirectory() && AGENT_IGNORED_DIRS.has(item.name)) continue;
            const fullPath = path.join(dir, item.name);
            const rel = path.relative(rootReal, fullPath).replace(/\\/g, '/');
            if (item.isDirectory()) {
              entries.push(`${rel}/`);
              if (depth < maxDepth) {
                await walk(fullPath, depth + 1);
              }
            } else {
              entries.push(rel);
            }
          }
        }

        await walk(targetReal, 0);
        const out = entries.length > 0 ? entries.join('\n') : '(empty directory)';
        return {
          ok: true,
          output: capToolOutput(
            truncated ? `${out}\n... [truncated at ${maxEntries} entries]` : out
          ),
        };
      }

      case 'read_file': {
        if (!fnArgs.path || typeof fnArgs.path !== 'string') {
          throw new Error('Missing required "path" argument.');
        }
        const { targetReal } = await resolveSafePath(rootDir, fnArgs.path);
        const st = await fs.stat(targetReal);
        if (st.isDirectory()) {
          throw new Error(`Path "${fnArgs.path}" is a directory, not a file.`);
        }
        if (st.size > 2 * 1024 * 1024) {
          throw new Error(`File "${fnArgs.path}" exceeds 2 MB limit (${st.size} bytes).`);
        }
        if (await isBinaryBuffer(targetReal)) {
          throw new Error(`File "${fnArgs.path}" appears to be binary.`);
        }
        const content = await fs.readFile(targetReal, 'utf8');
        const allLines = content.split('\n');
        const totalLines = allLines.length;
        const startLine = Math.max(1, Number.isInteger(fnArgs.start_line) ? fnArgs.start_line : 1);
        const requestedEnd = Number.isInteger(fnArgs.end_line) ? fnArgs.end_line : startLine + 199;
        const endLine = Math.min(totalLines, Math.max(startLine, Math.min(requestedEnd, startLine + 249)));

        const numbered = [];
        for (let i = startLine; i <= endLine; i += 1) {
          numbered.push(`L${i}: ${allLines[i - 1]}`);
        }
        const header = `File: ${fnArgs.path} (showing lines ${startLine}-${endLine} of ${totalLines})`;
        return {
          ok: true,
          output: capToolOutput(`${header}\n${numbered.join('\n')}`, 14000),
        };
      }

      case 'search_text': {
        if (!fnArgs.query || typeof fnArgs.query !== 'string') {
          throw new Error('Missing required "query" argument.');
        }
        const { rootReal, targetReal } = await resolveSafePath(rootDir, fnArgs.subdir || '.');
        const needle = fnArgs.query.toLowerCase();
        const rawExt = typeof fnArgs.file_extension === 'string' ? fnArgs.file_extension.trim() : '';
        const extFilter = rawExt ? (rawExt.startsWith('.') ? rawExt.toLowerCase() : `.${rawExt.toLowerCase()}`) : '';
        const maxMatches = Math.max(1, Math.min(200, Number.isInteger(fnArgs.max_matches) ? fnArgs.max_matches : 40));

        const matches = [];
        let truncated = false;

        async function searchDir(dir) {
          if (matches.length >= maxMatches) {
            truncated = true;
            return;
          }
          const items = await fs.readdir(dir, { withFileTypes: true });
          items.sort((a, b) => a.name.localeCompare(b.name));
          for (const item of items) {
            if (matches.length >= maxMatches) {
              truncated = true;
              return;
            }
            const fullPath = path.join(dir, item.name);
            if (item.isDirectory()) {
              if (AGENT_IGNORED_DIRS.has(item.name)) continue;
              await searchDir(fullPath);
            } else if (item.isFile()) {
              if (extFilter && !item.name.toLowerCase().endsWith(extFilter)) continue;
              let st;
              try {
                st = await fs.stat(fullPath);
              } catch {
                continue;
              }
              if (st.size > 1 * 1024 * 1024) continue;
              try {
                if (await isBinaryBuffer(fullPath)) continue;
                const text = await fs.readFile(fullPath, 'utf8');
                const lines = text.split('\n');
                const rel = path.relative(rootReal, fullPath).replace(/\\/g, '/');
                for (let idx = 0; idx < lines.length; idx += 1) {
                  if (lines[idx].toLowerCase().includes(needle)) {
                    const snippet = lines[idx].trim().slice(0, 200);
                    matches.push(`${rel}:${idx + 1}: ${snippet}`);
                    if (matches.length >= maxMatches) {
                      truncated = true;
                      return;
                    }
                  }
                }
              } catch {
                // Skip unreadable files
              }
            }
          }
        }

        await searchDir(targetReal);
        if (matches.length === 0) {
          return { ok: true, output: `No matches found for "${fnArgs.query}".` };
        }
        const out = matches.join('\n');
        return {
          ok: true,
          output: capToolOutput(
            truncated ? `${out}\n... [truncated at ${maxMatches} matches]` : out
          ),
        };
      }

      case 'git_status': {
        const { rootReal } = await resolveSafePath(rootDir, '.');
        try {
          const { stdout } = await execFileAsync('git', ['-C', rootReal, 'status', '--short'], {
            maxBuffer: 2 * 1024 * 1024,
          });
          return {
            ok: true,
            output: capToolOutput(stdout.trim() || '(working tree clean)'),
          };
        } catch (err) {
          return {
            ok: false,
            output: `ERROR: git status failed (is root_dir a git repository?): ${err?.message || String(err)}`,
          };
        }
      }

      case 'git_diff': {
        const { rootReal } = await resolveSafePath(rootDir, '.');
        const diffArgs = [];
        if (fnArgs.staged) diffArgs.push('--staged');
        if (fnArgs.path && typeof fnArgs.path === 'string') {
          const { targetReal } = await resolveSafePath(rootDir, fnArgs.path);
          const relTarget = path.relative(rootReal, targetReal);
          diffArgs.push('--', relTarget);
        }
        try {
          const [{ stdout: statOut }, { stdout: diffOut }] = await Promise.all([
            execFileAsync('git', ['-C', rootReal, 'diff', '--stat', ...diffArgs], {
              maxBuffer: 2 * 1024 * 1024,
            }),
            execFileAsync('git', ['-C', rootReal, 'diff', ...diffArgs], {
              maxBuffer: 5 * 1024 * 1024,
            }),
          ]);
          if (!diffOut.trim()) {
            return { ok: true, output: '(no diff)' };
          }
          const combined = statOut.trim()
            ? `Stat:\n${statOut.trim()}\n\nDiff:\n${diffOut}`
            : diffOut;
          return {
            ok: true,
            output: capToolOutput(combined, 12000),
          };
        } catch (err) {
          return {
            ok: false,
            output: `ERROR: git diff failed: ${err?.message || String(err)}`,
          };
        }
      }

      default:
        return { ok: false, output: `ERROR: Unknown agent tool "${fnName}".` };
    }
  } catch (err) {
    return { ok: false, output: `ERROR: ${err?.message || String(err)}` };
  }
}

function trimLogDeterministically(text, maxChars = 40000) {
  if (text.length <= maxChars) return text;

  const headBudget = Math.floor(maxChars * 0.25);
  const tailBudget = Math.floor(maxChars * 0.45);
  const errorBudget = Math.max(0, maxChars - headBudget - tailBudget - 300);

  const head = text.slice(0, headBudget);
  const tail = text.slice(text.length - tailBudget);
  const middle = text.slice(headBudget, text.length - tailBudget);

  const errorPattern = /error|exception|fatal|fail|caused by|panic|traceback|at\s+\S+:\d+/i;
  const matchedLines = [];
  let used = 0;
  for (const line of middle.split('\n')) {
    if (errorPattern.test(line)) {
      const nextLen = line.length + 1;
      if (used + nextLen > errorBudget) break;
      matchedLines.push(line);
      used += nextLen;
    }
  }

  const parts = [
    head,
    `\n... [middle truncated; original length: ${text.length} chars] ...`,
  ];
  if (matchedLines.length > 0) {
    parts.push(`\n[extracted error/stack lines from middle]\n${matchedLines.join('\n')}`);
  }
  parts.push(`\n... [tail of log] ...\n${tail}`);
  return parts.join('\n');
}

async function classifySingle(args, toolName = 'ollama_classify') {
  const hasImages = Array.isArray(args.image_paths) && args.image_paths.length > 0;
  const model = args.model || (hasImages ? VISION_MODEL : DEFAULT_MODEL);
  const mode = args.mode;
  const includeReason = Boolean(args.include_reason);
  const content = await resolveInputText(args.text, args.input_file);
  const images = await loadImagesBase64(args.image_paths);

  let schema;
  let modeInstruction;

  if (mode === 'yes_no') {
    schema = {
      type: 'object',
      properties: {
        answer: { type: 'string', enum: ['yes', 'no'] },
        ...(includeReason ? { reason: { type: 'string' } } : {}),
      },
      required: includeReason ? ['answer', 'reason'] : ['answer'],
      additionalProperties: false,
    };
    modeInstruction = 'Answer strictly with "yes" or "no".';
  } else if (mode === 'score') {
    const min = typeof args.min === 'number' ? args.min : 1;
    const max = typeof args.max === 'number' ? args.max : 10;
    if (min >= max) {
      throw new Error(`Invalid score range: min (${min}) must be less than max (${max}).`);
    }
    schema = {
      type: 'object',
      properties: {
        score: { type: 'integer', minimum: min, maximum: max },
        ...(includeReason ? { reason: { type: 'string' } } : {}),
      },
      required: includeReason ? ['score', 'reason'] : ['score'],
      additionalProperties: false,
    };
    modeInstruction = `Return an integer score strictly between ${min} and ${max}.`;
  } else if (mode === 'label') {
    if (!Array.isArray(args.labels) || args.labels.length === 0) {
      throw new Error('Mode "label" requires a non-empty "labels" array.');
    }
    schema = {
      type: 'object',
      properties: {
        label: { type: 'string', enum: args.labels },
        ...(includeReason ? { reason: { type: 'string' } } : {}),
      },
      required: includeReason ? ['label', 'reason'] : ['label'],
      additionalProperties: false,
    };
    modeInstruction = `Choose strictly one label from: ${JSON.stringify(args.labels)}.`;
  } else {
    throw new Error(`Unsupported classify mode: ${mode}`);
  }

  const promptParts = [
    `Task: ${args.prompt}`,
    modeInstruction,
    includeReason ? 'Keep reason to one short sentence.' : 'Do not include any explanation.',
  ];
  if (content) {
    promptParts.push(`Content:\n---\n${content}\n---`);
  }

  const options = buildOptions({ ...args, temperature: 0 });
  const body = {
    model,
    system: 'You are a precise local classifier. Follow the JSON schema strictly.',
    prompt: promptParts.join('\n\n'),
    format: schema,
    options,
    stream: false,
  };
  applyCommonTopLevel(body, args);
  if (images.length > 0) body.images = images;

  const data = await runGenerateRaw(body, toolName);
  const raw = data.response ?? '';

  const check = validateJsonString(stripMarkdownCodeFences(raw));
  if (!check.valid) {
    throw new Error(`Classifier returned invalid JSON: ${check.error} (raw: ${raw})`);
  }

  const parsed = check.parsed;
  if (mode === 'yes_no' && !['yes', 'no'].includes(parsed.answer)) {
    throw new Error(`Invalid yes_no answer: ${JSON.stringify(parsed)}`);
  }
  if (mode === 'score') {
    const min = typeof args.min === 'number' ? args.min : 1;
    const max = typeof args.max === 'number' ? args.max : 10;
    if (!Number.isInteger(parsed.score) || parsed.score < min || parsed.score > max) {
      throw new Error(`Score out of range [${min}, ${max}]: ${JSON.stringify(parsed)}`);
    }
  }
  if (mode === 'label' && !args.labels.includes(parsed.label)) {
    throw new Error(`Label not in allowed list: ${JSON.stringify(parsed)}`);
  }

  return parsed;
}

async function handleToolCall(name, args = {}) {
  if (ALL_TOOL_NAMES.has(name) && !ENABLED_TOOL_NAMES.has(name)) {
    throw new Error(
      `Tool "${name}" is disabled by OLLAMA_TOOL_GROUPS. Enabled groups: ${ENABLED_GROUPS.join(', ')}`
    );
  }
  switch (name) {
    case 'ollama_status': {
      const [versionData, tagsData, psData] = await Promise.all([
        ollamaFetch('/api/version'),
        ollamaFetch('/api/tags'),
        ollamaFetch('/api/ps').catch(() => ({ models: [] })),
      ]);
      const models = (tagsData.models || []).map((m) => m.name);
      const hasDefault = models.some(
        (m) => m === DEFAULT_MODEL || m.startsWith(`${DEFAULT_MODEL}:`)
      );
      const loadedModels = (psData?.models || []).map((m) => ({
        name: m.name,
        size_vram: m.size_vram ?? 0,
        expires_at: m.expires_at,
      }));
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                status: 'running',
                host: OLLAMA_HOST,
                version: versionData.version || 'unknown',
                defaultModel: DEFAULT_MODEL,
                defaultModelInstalled: hasDefault,
                defaultNumCtx: DEFAULT_NUM_CTX,
                roleModels: {
                  default: DEFAULT_MODEL,
                  code: CODE_MODEL,
                  vision: VISION_MODEL,
                  verify: VERIFY_MODEL || DEFAULT_MODEL,
                  embed: DEFAULT_EMBED_MODEL,
                },
                installedModels: models,
                loadedModels,
                enabledToolGroups: ENABLED_GROUPS,
                enabledToolsCount: TOOLS.length,
              },
              null,
              2
            ),
          },
        ],
      };
    }

    case 'ollama_list_models': {
      const data = await ollamaFetch('/api/tags');
      const models = (data.models || []).map((m) => ({
        name: m.name,
        size: m.size,
        modified_at: m.modified_at,
        family: m.details?.family,
        parameter_size: m.details?.parameter_size,
        quantization_level: m.details?.quantization_level,
      }));
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({ host: OLLAMA_HOST, defaultModel: DEFAULT_MODEL, models }, null, 2),
          },
        ],
      };
    }

    case 'ollama_generate': {
      const hasImages = Array.isArray(args.image_paths) && args.image_paths.length > 0;
      const model = args.model || (hasImages ? VISION_MODEL : DEFAULT_MODEL);
      let fullPrompt = args.prompt;
      if (args.input_file) {
        const fileContent = await fs.readFile(args.input_file, 'utf8');
        fullPrompt = `${args.prompt}\n\n---\n${fileContent}`;
      }
      const images = await loadImagesBase64(args.image_paths);

      const body = {
        model,
        prompt: fullPrompt,
        stream: false,
      };
      if (args.system) body.system = args.system;
      if (args.format) body.format = args.format;
      const options = buildOptions(args);
      if (options) body.options = options;
      applyCommonTopLevel(body, args);
      if (images.length > 0) body.images = images;

      let output = (await runGenerateRaw(body, 'ollama_generate')).response ?? '';

      if (args.verify) {
        const verifyModel = args.verify_model || VERIFY_MODEL || model;
        const criteria =
          args.verify_criteria ||
          'Check accuracy, completeness, and formatting against the original instructions. Fix any errors and return ONLY the final corrected output with no extra commentary.';
        const verifyBody = {
          model: verifyModel,
          system:
            'You are a strict local auditor. Return ONLY the final corrected output, without explanations or preamble.',
          prompt: `Original instructions:\n${args.prompt}\n\nAudit criteria:\n${criteria}\n\nDraft to audit:\n${output}`,
          stream: false,
        };
        if (args.format) verifyBody.format = args.format;
        if (options) verifyBody.options = options;
        applyCommonTopLevel(verifyBody, args);
        const verifyPixelHandle =
          verifyModel !== model
            ? await pixelBridge.onModelActivityStart(verifyModel, 'ollama_generate', {
                ...args,
                model: verifyModel,
              })
            : null;
        let verifyOk = true;
        try {
          output = (await runGenerateRaw(verifyBody, 'ollama_generate_verify')).response ?? '';
        } catch (err) {
          verifyOk = false;
          throw err;
        } finally {
          await pixelBridge.onToolEnd(verifyPixelHandle, verifyOk);
        }
      }

      const shouldValidateJson = Boolean(args.validate_json || args.format);
      if (shouldValidateJson) {
        output = stripMarkdownCodeFences(output);
      }
      const jsonCheck = shouldValidateJson ? validateJsonString(output) : null;

      if (args.output_file) {
        await fs.mkdir(path.dirname(args.output_file), { recursive: true });
        await fs.writeFile(args.output_file, output, 'utf8');
        const summary = {
          ok: jsonCheck ? jsonCheck.valid : true,
          model,
          verified: Boolean(args.verify),
          output_file: args.output_file,
          bytes: Buffer.byteLength(output, 'utf8'),
          lines: output ? output.split('\n').length : 0,
        };
        if (jsonCheck) {
          summary.json_valid = jsonCheck.valid;
          if (!jsonCheck.valid) summary.json_error = jsonCheck.error;
        }
        return {
          content: [{ type: 'text', text: JSON.stringify(summary) }],
        };
      }

      if (args.validate_json && jsonCheck && !jsonCheck.valid) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                json_valid: false,
                json_error: jsonCheck.error,
                raw_output: output,
              }),
            },
          ],
        };
      }

      return {
        content: [{ type: 'text', text: output }],
      };
    }

    case 'ollama_chat': {
      const hasImages =
        Array.isArray(args.messages) &&
        args.messages.some((m) => Array.isArray(m?.image_paths) && m.image_paths.length > 0);
      const model = args.model || (hasImages ? VISION_MODEL : DEFAULT_MODEL);
      const messages = [];
      for (const msg of args.messages || []) {
        const outMsg = { role: msg.role, content: msg.content };
        if (Array.isArray(msg.image_paths) && msg.image_paths.length > 0) {
          outMsg.images = await loadImagesBase64(msg.image_paths);
        }
        messages.push(outMsg);
      }

      const body = {
        model,
        messages,
        stream: false,
      };
      if (args.format) body.format = args.format;
      const options = buildOptions(args);
      if (options) body.options = options;
      applyCommonTopLevel(body, args);

      const data = await runChatRaw(body, 'ollama_chat');
      return {
        content: [
          {
            type: 'text',
            text: data.message?.content ?? '',
          },
        ],
      };
    }

    case 'ollama_classify': {
      const parsed = await classifySingle(args, 'ollama_classify');
      return {
        content: [{ type: 'text', text: JSON.stringify(parsed) }],
      };
    }

    case 'ollama_batch_classify': {
      if (!Array.isArray(args.items)) {
        throw new Error('"items" must be an array.');
      }
      const mode = args.mode;
      const results = [];
      let errors = 0;

      for (let i = 0; i < args.items.length; i += 1) {
        const item = args.items[i] || {};
        const id = item.id !== undefined ? item.id : String(i);
        try {
          const parsed = await classifySingle(
            {
              prompt: args.prompt,
              mode,
              text: item.text,
              input_file: item.input_file,
              image_paths: item.image_paths,
              min: args.min,
              max: args.max,
              labels: args.labels,
              include_reason: args.include_reason,
              model: args.model,
              think: args.think,
              num_ctx: args.num_ctx,
              keep_alive: args.keep_alive,
            },
            'ollama_batch_classify'
          );
          results.push({ id, ...parsed });
        } catch (err) {
          errors += 1;
          results.push({ id, error: err?.message || String(err) });
        }
      }

      let summary;
      if (mode === 'yes_no') {
        let yes = 0;
        let no = 0;
        for (const r of results) {
          if (r.answer === 'yes') yes += 1;
          else if (r.answer === 'no') no += 1;
        }
        summary = { yes, no, errors };
      } else if (mode === 'score') {
        const scores = results
          .filter((r) => typeof r.score === 'number')
          .map((r) => r.score);
        if (scores.length > 0) {
          const minScore = Math.min(...scores);
          const maxScore = Math.max(...scores);
          const avg = Number((scores.reduce((a, b) => a + b, 0) / scores.length).toFixed(2));
          summary = { min: minScore, max: maxScore, avg, errors };
        } else {
          summary = { min: null, max: null, avg: null, errors };
        }
      } else {
        const counts = {};
        if (Array.isArray(args.labels)) {
          for (const lbl of args.labels) counts[lbl] = 0;
        }
        for (const r of results) {
          if (typeof r.label === 'string') {
            counts[r.label] = (counts[r.label] || 0) + 1;
          }
        }
        summary = { ...counts, errors };
      }

      const payload = {
        count: results.length,
        summary,
        results,
      };

      if (args.output_file) {
        await fs.mkdir(path.dirname(args.output_file), { recursive: true });
        await fs.writeFile(args.output_file, JSON.stringify(payload, null, 2), 'utf8');
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                ok: true,
                count: results.length,
                output_file: args.output_file,
                summary,
              }),
            },
          ],
        };
      }

      return {
        content: [{ type: 'text', text: JSON.stringify(payload) }],
      };
    }

    case 'ollama_summarize_log': {
      const content = await resolveInputText(args.text, args.input_file);
      if (!content.trim()) {
        throw new Error('Provide non-empty "text" or "input_file".');
      }
      const maxChars = typeof args.max_chars === 'number' && args.max_chars > 0 ? args.max_chars : 40000;
      const effectiveNumCtx = typeof args.num_ctx === 'number' ? args.num_ctx : DEFAULT_NUM_CTX;
      const safeMaxChars = Math.min(maxChars, Math.max(8000, Math.floor(effectiveNumCtx * 1.35)));
      const model = args.model || CODE_MODEL;

      const schema = {
        type: 'object',
        properties: {
          has_error: { type: 'boolean' },
          severity: { type: 'string', enum: ['critical', 'error', 'warning', 'info'] },
          primary_error: { type: 'string' },
          locations: { type: 'array', items: { type: 'string' } },
          summary: { type: 'string' },
          suggested_next_step: { type: 'string' },
        },
        required: [
          'has_error',
          'severity',
          'primary_error',
          'locations',
          'summary',
          'suggested_next_step',
        ],
        additionalProperties: false,
      };

      const options = buildOptions({ ...args, num_ctx: effectiveNumCtx, temperature: 0 });
      const buildBody = (limit) => {
        const trimmedLog = trimLogDeterministically(content, limit);
        const promptParts = [
          'Analyze this log and return a concise structured JSON error report.',
          args.focus ? `Focus especially on: ${args.focus}` : '',
          'Extract exact file:line locations if present. If no error exists, set has_error to false and severity to "info".',
          `Log:\n---\n${trimmedLog}\n---`,
        ].filter(Boolean);
        const b = {
          model,
          system: 'You are a concise log triage assistant. Follow the JSON schema strictly.',
          prompt: promptParts.join('\n\n'),
          format: schema,
          stream: false,
        };
        if (options) b.options = options;
        applyCommonTopLevel(b, args);
        return b;
      };

      const data = await runGenerateWithContextRetry(buildBody, safeMaxChars, 'ollama_summarize_log');
      const cleaned = stripMarkdownCodeFences(data.response ?? '');
      const check = validateJsonString(cleaned);

      if (!check.valid) {
        const fallback = { parse_warning: true, raw_summary: cleaned };
        if (args.output_file) {
          await fs.mkdir(path.dirname(args.output_file), { recursive: true });
          await fs.writeFile(args.output_file, JSON.stringify(fallback, null, 2), 'utf8');
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  ok: false,
                  parse_warning: true,
                  output_file: args.output_file,
                }),
              },
            ],
          };
        }
        return {
          content: [{ type: 'text', text: JSON.stringify(fallback) }],
        };
      }

      const report = check.parsed;
      if (args.output_file) {
        await fs.mkdir(path.dirname(args.output_file), { recursive: true });
        await fs.writeFile(args.output_file, JSON.stringify(report, null, 2), 'utf8');
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                ok: true,
                output_file: args.output_file,
                has_error: report.has_error,
                severity: report.severity,
                primary_error: report.primary_error,
              }),
            },
          ],
        };
      }

      return {
        content: [{ type: 'text', text: JSON.stringify(report) }],
      };
    }

    case 'ollama_git_diff': {
      const repoPath = args.repo_path;
      const diffArgs = [];
      if (args.staged) diffArgs.push('--staged');
      if (args.base_ref) diffArgs.push(args.base_ref);

      const execOpts = { maxBuffer: 10 * 1024 * 1024 };
      const [{ stdout: rawDiff }, { stdout: rawStat }] = await Promise.all([
        execFileAsync('git', ['-C', repoPath, 'diff', ...diffArgs], execOpts),
        execFileAsync('git', ['-C', repoPath, 'diff', '--stat', ...diffArgs], execOpts),
      ]);

      if (!rawDiff.trim()) {
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({ empty: true, message: 'No changes found.' }),
            },
          ],
        };
      }

      const maxChars = typeof args.max_chars === 'number' && args.max_chars > 0 ? args.max_chars : 32000;
      const effectiveNumCtx = typeof args.num_ctx === 'number' ? args.num_ctx : DEFAULT_NUM_CTX;
      const safeMaxChars = Math.min(maxChars, Math.max(8000, Math.floor(effectiveNumCtx * 1.35)));
      const truncated = rawDiff.length > safeMaxChars;
      const statTrimmed = capToolOutput(rawStat.trim(), 2000);

      const task = args.task || 'summary';
      let taskInstruction;
      if (task === 'commit_message') {
        taskInstruction =
          'Write a concise Conventional Commit message (type(scope): subject) plus up to 4 short bullet points if helpful. Output ONLY the commit message with no markdown fences or preamble.';
      } else if (task === 'review_risks') {
        taskInstruction =
          'List ONLY concrete bugs, security issues, edge cases, or regression risks visible in the diff. Keep it terse and bulleted (max 8 bullets). If none are apparent, state "No obvious risks found."';
      } else {
        taskInstruction =
          'Provide a concise structured summary of the changes grouped by area or file. Avoid filler.';
      }

      const model = args.model || CODE_MODEL;
      const options = buildOptions({ ...args, num_ctx: effectiveNumCtx });
      const buildBody = (limit) => {
        const diffText =
          rawDiff.length > limit
            ? `${rawDiff.slice(0, limit)}\n\n[truncated: diff exceeded ${limit} chars; full --stat is summarized above]`
            : rawDiff;
        const b = {
          model,
          system: 'You are a concise local git diff analyst. Return only the requested output with no preamble.',
          prompt: `${taskInstruction}\n\nDiff stat:\n${statTrimmed}\n\nDiff:\n${diffText}`,
          stream: false,
        };
        if (options) b.options = options;
        applyCommonTopLevel(b, args);
        return b;
      };

      const data = await runGenerateWithContextRetry(buildBody, safeMaxChars, 'ollama_git_diff');
      const output = (data.response ?? '').trim();

      if (args.output_file) {
        await fs.mkdir(path.dirname(args.output_file), { recursive: true });
        await fs.writeFile(args.output_file, output, 'utf8');
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                ok: true,
                task,
                truncated,
                output_file: args.output_file,
                bytes: Buffer.byteLength(output, 'utf8'),
                lines: output ? output.split('\n').length : 0,
              }),
            },
          ],
        };
      }

      return {
        content: [{ type: 'text', text: output }],
      };
    }

    case 'ollama_unload': {
      let targets = [];
      if (args.model) {
        targets = [args.model];
      } else {
        const psData = await ollamaFetch('/api/ps');
        targets = (psData.models || []).map((m) => m.name).filter(Boolean);
        if (targets.length === 0) {
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  ok: true,
                  unloaded: [],
                  message: 'No models currently loaded in memory.',
                }),
              },
            ],
          };
        }
      }

      const unloaded = [];
      for (const m of targets) {
        await ollamaFetch('/api/generate', {
          method: 'POST',
          body: JSON.stringify({
            model: m,
            prompt: '',
            keep_alive: 0,
            stream: false,
          }),
        });
        unloaded.push(m);
      }

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({ ok: true, unloaded }),
          },
        ],
      };
    }

    case 'ollama_stats': {
      const didReset = Boolean(args.reset);
      const didClearLog = Boolean(args.clear_log);

      let stats;
      if (didReset) {
        stats = createEmptyStats();
        await fs.mkdir(path.dirname(STATS_FILE), { recursive: true });
        await fs.writeFile(STATS_FILE, JSON.stringify(stats, null, 2), 'utf8');
      } else {
        stats = await loadStats();
      }

      if (didClearLog) {
        await fs.mkdir(path.dirname(LOG_FILE), { recursive: true });
        await fs.writeFile(LOG_FILE, '', 'utf8');
      }

      if (didReset || didClearLog) {
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  reset: didReset,
                  clear_log: didClearLog,
                  stats,
                  log_file: LOG_FILE,
                },
                null,
                2
              ),
            },
          ],
        };
      }

      const entries = await readActivityLog();
      const recentCount = Math.max(
        0,
        Math.min(100, Number.isInteger(args.recent) ? args.recent : 0)
      );
      const response = {
        ...stats,
        log_file: LOG_FILE,
        today: computeTodaySummary(entries),
        ...(recentCount > 0 ? { recent_activity: entries.slice(-recentCount) } : {}),
      };
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(response, null, 2),
          },
        ],
      };
    }

    case 'ollama_embed': {
      const model = args.model || DEFAULT_EMBED_MODEL;
      const body = {
        model,
        input: args.input,
      };
      const options = buildOptions(args);
      if (options) body.options = options;
      if (args.keep_alive !== undefined) body.keep_alive = args.keep_alive;
      else if (DEFAULT_KEEP_ALIVE !== undefined) body.keep_alive = DEFAULT_KEEP_ALIVE;

      const data = await runEmbedRaw(body, 'ollama_embed');

      const embeddings = Array.isArray(data.embeddings) ? data.embeddings : [];
      const count = embeddings.length;
      const dimensions = count > 0 && Array.isArray(embeddings[0]) ? embeddings[0].length : 0;

      if (args.output_file) {
        const fullPayload = { model, count, dimensions, embeddings };
        await fs.mkdir(path.dirname(args.output_file), { recursive: true });
        await fs.writeFile(args.output_file, JSON.stringify(fullPayload), 'utf8');
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                ok: true,
                model,
                count,
                dimensions,
                output_file: args.output_file,
              }),
            },
          ],
        };
      }

      const includeVectors =
        typeof args.include_vectors === 'boolean' ? args.include_vectors : true;
      const response = { model, count, dimensions };
      if (includeVectors) response.embeddings = embeddings;
      return {
        content: [{ type: 'text', text: JSON.stringify(response) }],
      };
    }

    case 'ollama_agent': {
      const rootDir = args.root_dir;
      const rootStat = await fs.stat(rootDir).catch(() => null);
      if (!rootStat || !rootStat.isDirectory()) {
        throw new Error(`"root_dir" does not exist or is not a directory: ${rootDir}`);
      }

      const maxSteps = Math.max(
        1,
        Math.min(12, Number.isInteger(args.max_steps) ? args.max_steps : 6)
      );
      const model = args.model || (args.role === 'code' ? CODE_MODEL : DEFAULT_MODEL);
      const options = buildOptions({
        ...args,
        num_ctx: typeof args.num_ctx === 'number' ? args.num_ctx : DEFAULT_NUM_CTX,
        temperature: 0.2,
        repeat_penalty: 1.1,
      });

      const messages = [
        {
          role: 'system',
          content:
            'You are a careful read-only local research agent confined to root_dir. Use the provided tools (list_files, read_file, search_text, git_status, git_diff) to inspect facts before answering. Never invent file paths or line numbers. Keep tool calls focused and efficient, and finish with a concise factual report citing exact relative paths and line numbers.',
        },
        {
          role: 'user',
          content: args.task,
        },
      ];

      const trace = [];
      let toolCallsCount = 0;
      let stepsUsed = 0;
      let finalAnswer = '';

      for (let step = 1; step <= maxSteps; step += 1) {
        stepsUsed = step;
        const body = {
          model,
          messages,
          tools: AGENT_TOOLS,
          stream: false,
          options,
        };
        applyCommonTopLevel(body, args);

        const data = await runChatRaw(body, 'ollama_agent');
        const msg = data.message || { role: 'assistant', content: '' };
        messages.push(msg);

        const nativeToolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
        const toolCalls =
          nativeToolCalls.length > 0 ? nativeToolCalls : parseFallbackToolCalls(msg.content);
        if (toolCalls.length === 0) {
          finalAnswer = (msg.content ?? '').trim();
          break;
        }

        for (const tc of toolCalls) {
          const fnName = tc.function?.name;
          const rawArgs = tc.function?.arguments;
          const res = await executeAgentTool(rootDir, fnName, rawArgs);
          toolCallsCount += 1;
          trace.push({
            step,
            tool: fnName,
            args: rawArgs,
            ok: res.ok,
            chars: res.output.length,
          });
          const toolMsg = {
            role: 'tool',
            tool_name: fnName,
            content: res.output,
          };
          if (tc.id) toolMsg.tool_call_id = tc.id;
          messages.push(toolMsg);
        }
      }

      if (!finalAnswer) {
        messages.push({
          role: 'user',
          content:
            'Tool budget reached. Provide your concise final answer now based strictly on the tool outputs gathered so far.',
        });
        const fallbackBody = {
          model,
          messages,
          stream: false,
          options,
        };
        applyCommonTopLevel(fallbackBody, args);
        const fallbackData = await runChatRaw(fallbackBody, 'ollama_agent');
        finalAnswer = (fallbackData.message?.content ?? '').trim();
      }

      if (args.output_file) {
        await fs.mkdir(path.dirname(args.output_file), { recursive: true });
        await fs.writeFile(args.output_file, finalAnswer, 'utf8');
        const meta = {
          ok: true,
          model,
          steps_used: stepsUsed,
          tool_calls_count: toolCallsCount,
          output_file: args.output_file,
          bytes: Buffer.byteLength(finalAnswer, 'utf8'),
          lines: finalAnswer ? finalAnswer.split('\n').length : 0,
        };
        if (args.include_trace) meta.trace = trace;
        return {
          content: [{ type: 'text', text: JSON.stringify(meta) }],
        };
      }

      const payload = {
        answer: finalAnswer,
        model,
        steps_used: stepsUsed,
        tool_calls_count: toolCallsCount,
      };
      if (args.include_trace) payload.trace = trace;
      return {
        content: [{ type: 'text', text: JSON.stringify(payload) }],
      };
    }

    default: {
      if (Object.prototype.hasOwnProperty.call(butlerHandlers, name)) {
        return await butlerHandlers[name](args);
      }
      if (Object.prototype.hasOwnProperty.call(qaHandlers, name)) {
        return await qaHandlers[name](args);
      }
      if (Object.prototype.hasOwnProperty.call(advancedHandlers, name)) {
        return await advancedHandlers[name](args);
      }
      throw new Error(`Unknown tool: ${name}`);
    }
  }
}

const butlerHandlers = createButlerHandlers({
  DEFAULT_MODEL,
  CODE_MODEL,
  AGENT_IGNORED_DIRS,
  isBinaryBuffer,
  capToolOutput,
  runGenerateRaw,
  buildOptions,
  applyCommonTopLevel,
  stripMarkdownCodeFences,
  validateJsonString,
  resolveInputText,
  execFileAsync,
});

const qaHandlers = createQaHandlers({
  DEFAULT_MODEL,
  CODE_MODEL,
  VERIFY_MODEL,
  DEFAULT_NUM_CTX,
  isBinaryBuffer,
  capToolOutput,
  trimLogDeterministically,
  runGenerateRaw,
  buildOptions,
  applyCommonTopLevel,
  stripMarkdownCodeFences,
  validateJsonString,
  execFileAsync,
});

const advancedHandlers = createAdvancedHandlers({
  DEFAULT_MODEL,
  CODE_MODEL,
  VISION_MODEL,
  VERIFY_MODEL,
  DEFAULT_EMBED_MODEL,
  DEFAULT_NUM_CTX,
  AGENT_IGNORED_DIRS,
  isBinaryBuffer,
  capToolOutput,
  loadImagesBase64,
  runGenerateRaw,
  runGenerateWithContextRetry,
  runEmbedRaw,
  buildOptions,
  applyCommonTopLevel,
  stripMarkdownCodeFences,
  validateJsonString,
  execFileAsync,
  qaHandlers,
});

const pixelBridge = createPixelAgentsBridge({
  ollamaFetch,
  defaultModel: DEFAULT_MODEL,
  defaultEmbedModel: DEFAULT_EMBED_MODEL,
  resolveModel: resolveToolModel,
});

function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function sendResult(id, result) {
  send({ jsonrpc: '2.0', id, result });
}

function sendError(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } });
}

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

rl.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;

  let req;
  try {
    req = JSON.parse(trimmed);
  } catch {
    sendError(null, -32700, 'Parse error');
    return;
  }

  const { id, method, params } = req;
  const isNotification = id === undefined || id === null;

  try {
    if (method === 'initialize') {
      pixelBridge.start();
      sendResult(id, {
        protocolVersion: params?.protocolVersion || '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      });
    } else if (method === 'notifications/initialized') {
      // No response required for notifications
    } else if (method === 'ping') {
      if (!isNotification) sendResult(id, {});
    } else if (method === 'tools/list') {
      sendResult(id, { tools: TOOLS });
    } else if (method === 'tools/call') {
      const toolName = params?.name || 'unknown';
      const toolArgs = params?.arguments;
      const startedAt = Date.now();
      const ts = new Date(startedAt).toISOString();
      const ctx = {
        llmCalls: 0,
        promptTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        ollamaDurationMs: 0,
        models: new Set(),
      };

      let result;
      let ok = true;
      let errorMsg;
      const rawProgressToken = params?._meta?.progressToken;
      const progressToken =
        typeof rawProgressToken === 'string' || typeof rawProgressToken === 'number'
          ? rawProgressToken
          : null;
      let progressStep = 0;
      let progressTimer = null;
      if (progressToken !== null) {
        progressTimer = setInterval(() => {
          progressStep += 1;
          const elapsedSec = Math.round((Date.now() - startedAt) / 1000);
          send({
            jsonrpc: '2.0',
            method: 'notifications/progress',
            params: {
              progressToken,
              progress: progressStep,
              message: `${toolName} running locally (${elapsedSec}s)...`,
            },
          });
        }, 10000);
        progressTimer.unref();
      }

      const pixelHandle = await pixelBridge.onToolStart(toolName, toolArgs);

      try {
        result = await callContext.run(ctx, async () => handleToolCall(toolName, toolArgs));
        if (result?.isError) {
          ok = false;
          errorMsg = result.content?.[0]?.text || 'Tool returned isError=true';
        }
      } catch (err) {
        ok = false;
        errorMsg = err?.message || String(err);
        result = {
          isError: true,
          content: [{ type: 'text', text: errorMsg }],
        };
      } finally {
        if (progressTimer) {
          clearInterval(progressTimer);
          progressTimer = null;
        }
      }

      await pixelBridge.onToolEnd(pixelHandle, ok);
      if (toolName === 'ollama_status' || toolName === 'ollama_list_models') {
        void pixelBridge.syncInstalledModels();
      }

      const skipLog =
        toolName === 'ollama_stats' && !toolArgs?.reset && !toolArgs?.clear_log && ok;
      if (!skipLog) {
        const modelStr =
          ctx.models.size > 0
            ? Array.from(ctx.models).join(',')
            : (typeof toolArgs?.model === 'string' && toolArgs.model ? toolArgs.model : undefined);
        const entry = compactObject({
          ts,
          tool: toolName,
          ok,
          model: modelStr,
          llm_calls: ctx.llmCalls,
          prompt_tokens: ctx.promptTokens,
          output_tokens: ctx.outputTokens,
          total_tokens: ctx.totalTokens,
          duration_ms: Date.now() - startedAt,
          meta: summarizeToolInput(toolName, toolArgs),
          error: !ok ? clipText(errorMsg, 200) : undefined,
        });
        await appendActivityLog(entry);
      }

      sendResult(id, result);
    } else if (!isNotification) {
      sendError(id, -32601, `Method not found: ${method}`);
    }
  } catch (err) {
    if (!isNotification) {
      sendError(id, -32603, err?.message || String(err));
    }
  }
});

let shuttingDown = false;
async function gracefulShutdown(exitCode = null) {
  if (shuttingDown) return;
  shuttingDown = true;
  await pixelBridge.shutdown();
  if (exitCode !== null) process.exit(exitCode);
}

rl.on('close', () => {
  void gracefulShutdown(0);
});
process.on('SIGINT', () => {
  void gracefulShutdown(0);
});
process.on('SIGTERM', () => {
  void gracefulShutdown(0);
});
