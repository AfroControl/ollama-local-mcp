/**
 * Centralized configuration, dynamic version loading, and model/group routing
 * for ollama-local MCP server.
 */

import fsSync from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SERVER_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SERVER_DIR, '..');

function parseClampedInt(rawValue, defaultValue, min, max) {
  const parsed = Number.parseInt(rawValue || '', 10);
  if (!Number.isInteger(parsed) || parsed < min) return defaultValue;
  return Math.min(max, parsed);
}

function readPackageVersion() {
  for (const rel of ['package.json', 'plugin.json']) {
    try {
      const raw = fsSync.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
      const parsed = JSON.parse(raw);
      if (typeof parsed?.version === 'string' && parsed.version.trim()) {
        return parsed.version.trim();
      }
    } catch {
      // Try next metadata file
    }
  }
  return '1.8.0';
}

export const SERVER_INFO = {
  name: 'ollama-local',
  version: readPackageVersion(),
};

export const OLLAMA_HOST = (process.env.OLLAMA_HOST || 'http://localhost:11434').replace(/\/+$/, '');
export const DEFAULT_MODEL = process.env.OLLAMA_DEFAULT_MODEL || 'gemma4:e4b';
export const DEFAULT_EMBED_MODEL = process.env.OLLAMA_EMBED_MODEL || 'nomic-embed-text';
export const CODE_MODEL = process.env.OLLAMA_CODE_MODEL || DEFAULT_MODEL;
export const VISION_MODEL = process.env.OLLAMA_VISION_MODEL || DEFAULT_MODEL;
export const VERIFY_MODEL = process.env.OLLAMA_VERIFY_MODEL || '';
export const DEFAULT_KEEP_ALIVE = process.env.OLLAMA_KEEP_ALIVE || undefined;

export const DEFAULT_NUM_CTX = parseClampedInt(process.env.OLLAMA_DEFAULT_NUM_CTX, 16384, 2048, 131072);
export const OLLAMA_REQUEST_TIMEOUT_MS = parseClampedInt(
  process.env.OLLAMA_REQUEST_TIMEOUT_MS,
  600000,
  15000,
  1800000
);
export const OLLAMA_FAST_TIMEOUT_MS = parseClampedInt(
  process.env.OLLAMA_FAST_TIMEOUT_MS,
  15000,
  1000,
  120000
);
export const OLLAMA_PROGRESS_INTERVAL_MS = parseClampedInt(
  process.env.OLLAMA_PROGRESS_INTERVAL_MS,
  10000,
  1000,
  60000
);
export const AUTO_DEEP_MIN_LINES = parseClampedInt(
  process.env.OLLAMA_AUTO_DEEP_MIN_LINES,
  120,
  20,
  2000
);
export const AUTO_DEEP_MIN_FILES = parseClampedInt(
  process.env.OLLAMA_AUTO_DEEP_MIN_FILES,
  4,
  1,
  50
);
export const ENFORCE_LLM_REVIEW =
  process.env.OLLAMA_ENFORCE_LLM_REVIEW === 'true' ||
  process.env.OLLAMA_ENFORCE_LLM_REVIEW === '1';

export const STATS_FILE = process.env.OLLAMA_STATS_FILE || path.join(REPO_ROOT, 'stats.json');
export const LOG_FILE = process.env.OLLAMA_LOG_FILE || path.join(REPO_ROOT, 'activity.jsonl');
export const LOG_ENABLED =
  process.env.OLLAMA_LOG_ENABLED !== 'false' && process.env.OLLAMA_LOG_ENABLED !== '0';

export const AGENT_IGNORED_DIRS = new Set([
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

export const CODE_TOOLS = new Set([
  'ollama_run_and_triage',
  'ollama_extract',
  'ollama_review_changes',
  'ollama_scaffold',
  'ollama_git_diff',
  'ollama_summarize_log',
  'ollama_repo_map',
]);

export const TOOL_GROUPS = {
  core: [
    'ollama_status',
    'ollama_list_models',
    'ollama_generate',
    'ollama_classify',
    'ollama_batch_classify',
    'ollama_summarize_log',
    'ollama_unload',
    'ollama_stats',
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
  extra: ['ollama_chat', 'ollama_embed', 'ollama_git_diff'],
};

export function hasImagesInArgs(toolName, args) {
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

export function resolveToolModel(toolName, args) {
  if (typeof args?.model === 'string' && args.model.trim()) return args.model.trim();
  if (toolName === 'ollama_embed' || toolName === 'ollama_semantic_search') return DEFAULT_EMBED_MODEL;
  if (toolName === 'ollama_visual_audit' || hasImagesInArgs(toolName, args)) return VISION_MODEL;
  if (
    toolName === 'ollama_review_changes' &&
    VERIFY_MODEL &&
    args?.deep !== false &&
    args?.staged === true &&
    (args?.include_llm_review !== false || ENFORCE_LLM_REVIEW)
  ) {
    return VERIFY_MODEL || CODE_MODEL;
  }
  if (
    (toolName === 'ollama_review_changes' ||
      toolName === 'ollama_release_notes' ||
      toolName === 'ollama_extract' ||
      toolName === 'ollama_run_and_triage') &&
    args?.deep === true
  ) {
    return VERIFY_MODEL || CODE_MODEL;
  }
  if (toolName === 'ollama_generate_tests') {
    return args?.deep !== false && VERIFY_MODEL ? VERIFY_MODEL : CODE_MODEL;
  }
  if (toolName === 'ollama_release_notes') {
    return CODE_MODEL;
  }
  if (toolName === 'ollama_agent') {
    if (args?.role === 'verify') return VERIFY_MODEL || CODE_MODEL;
    return args?.role === 'code' ? CODE_MODEL : DEFAULT_MODEL;
  }
  if (CODE_TOOLS.has(toolName)) return CODE_MODEL;
  return DEFAULT_MODEL;
}

export function resolveEnabledGroups() {
  const raw = (process.env.OLLAMA_TOOL_GROUPS || '').trim().toLowerCase();
  if (!raw || raw === 'all') {
    return Object.keys(TOOL_GROUPS);
  }
  const requested = raw.split(',').map((s) => s.trim()).filter(Boolean);
  const valid = requested.filter((g) => Object.prototype.hasOwnProperty.call(TOOL_GROUPS, g));
  return valid.length > 0 ? Array.from(new Set(valid)) : Object.keys(TOOL_GROUPS);
}

export const ENABLED_GROUPS = resolveEnabledGroups();
export const ENABLED_TOOL_NAMES = new Set();
for (const g of ENABLED_GROUPS) {
  for (const name of TOOL_GROUPS[g]) ENABLED_TOOL_NAMES.add(name);
}

export const RUNTIME_CONFIG = {
  SERVER_INFO,
  OLLAMA_HOST,
  DEFAULT_MODEL,
  DEFAULT_EMBED_MODEL,
  CODE_MODEL,
  VISION_MODEL,
  VERIFY_MODEL,
  DEFAULT_KEEP_ALIVE,
  DEFAULT_NUM_CTX,
  OLLAMA_REQUEST_TIMEOUT_MS,
  OLLAMA_FAST_TIMEOUT_MS,
  OLLAMA_PROGRESS_INTERVAL_MS,
  AUTO_DEEP_MIN_LINES,
  AUTO_DEEP_MIN_FILES,
  ENFORCE_LLM_REVIEW,
  STATS_FILE,
  LOG_FILE,
  LOG_ENABLED,
  AGENT_IGNORED_DIRS,
  ENABLED_GROUPS,
  ENABLED_TOOL_NAMES,
};
