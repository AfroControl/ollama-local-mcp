/**
 * Companion tool suite for ollama-local MCP server (v1.5.0):
 *  - ollama_repo_map        (deterministic AST-lite repo map + optional local summary)
 *  - ollama_fs_batch        (safe mkdir/move/copy batch with dry_run & reference check)
 *  - ollama_scaffold        (directory tree + static/local-LLM boilerplate generation)
 *  - ollama_i18n_translate  (Android XML / JSON incremental translation + placeholder check)
 *  - ollama_sanitize        (deterministic secret/PII redaction + optional local audit)
 *
 * Security model:
 *  - Write operations (dry_run: false in ollama_fs_batch / ollama_scaffold) are DISABLED
 *    unless OLLAMA_ALLOW_WRITE=true (or 1) is set.
 *  - When OLLAMA_ALLOWED_ROOTS is set, write root_dir must resolve inside one of those roots.
 *  - All paths are strictly confined inside root_dir with symlink-escape checks.
 *  - No destructive deletes and no overwrites unless overwrite: true is explicitly requested.
 */

import fs from 'node:fs/promises';
import path from 'node:path';

function parseAllowedRoots() {
  const raw = process.env.OLLAMA_ALLOWED_ROOTS || '';
  if (!raw.trim()) return [];
  const parts = raw
    .split(raw.includes(path.delimiter) ? path.delimiter : ',')
    .map((s) => s.trim())
    .filter(Boolean);
  return parts.map((p) => path.resolve(p));
}

function isWriteEnabled() {
  return process.env.OLLAMA_ALLOW_WRITE === 'true' || process.env.OLLAMA_ALLOW_WRITE === '1';
}

function clipTextLocal(str, max = 80) {
  if (typeof str !== 'string') return undefined;
  const cleaned = str.replace(/\s+/g, ' ').trim();
  if (!cleaned) return undefined;
  return cleaned.length > max ? `${cleaned.slice(0, max - 1)}…` : cleaned;
}

function compactObj(obj) {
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

export function summarizeButlerInput(toolName, args = {}) {
  if (!args || typeof args !== 'object') return undefined;
  switch (toolName) {
    case 'ollama_repo_map':
      return compactObj({
        root: args.root_dir ? path.basename(args.root_dir) : undefined,
        subdir: args.subdir || undefined,
        max_files: Number.isInteger(args.max_files) ? args.max_files : 80,
        summarize: args.summarize ? true : undefined,
        output_file: args.output_file ? path.basename(args.output_file) : undefined,
      });
    case 'ollama_fs_batch':
      return compactObj({
        root: args.root_dir ? path.basename(args.root_dir) : undefined,
        ops: Array.isArray(args.operations) ? args.operations.length : 0,
        dry_run: args.dry_run === false ? false : true,
        use_git_mv: args.use_git_mv ? true : undefined,
      });
    case 'ollama_scaffold':
      return compactObj({
        root: args.root_dir ? path.basename(args.root_dir) : undefined,
        dirs: Array.isArray(args.directories) ? args.directories.length : 0,
        files: Array.isArray(args.files) ? args.files.length : 0,
        dry_run: args.dry_run === false ? false : true,
      });
    case 'ollama_i18n_translate':
      return compactObj({
        format: args.format || 'auto',
        target: args.target_language,
        input_file: args.input_file ? path.basename(args.input_file) : undefined,
        output_file: args.output_file ? path.basename(args.output_file) : undefined,
      });
    case 'ollama_sanitize':
      return compactObj({
        input_file: args.input_file ? path.basename(args.input_file) : undefined,
        output_file: args.output_file ? path.basename(args.output_file) : undefined,
        text_chars: typeof args.text === 'string' && args.text.length ? args.text.length : undefined,
        llm_audit: args.use_llm_audit ? true : undefined,
        custom_terms: Array.isArray(args.custom_terms) && args.custom_terms.length ? args.custom_terms.length : undefined,
      });
    default:
      return undefined;
  }
}

export const BUTLER_TOOLS = [
  {
    name: 'ollama_repo_map',
    description:
      'Generate a compact deterministic code map (files, line counts, classes/functions/exports, optional imports) inside root_dir at 0 LLM tokens. Optionally summarize architecture locally with Ollama.',
    inputSchema: {
      type: 'object',
      properties: {
        root_dir: {
          type: 'string',
          description: 'Absolute path to the directory to map.',
        },
        subdir: {
          type: 'string',
          description: 'Optional relative subdirectory inside root_dir.',
        },
        extensions: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional list of file extensions to include (e.g. [".kt", ".ts"]).',
        },
        max_files: {
          type: 'integer',
          description: 'Maximum files to include (default: 80, clamped to 1..300).',
        },
        max_depth: {
          type: 'integer',
          description: 'Maximum directory depth (default: 5, clamped to 0..10).',
        },
        include_imports: {
          type: 'boolean',
          description: 'Include import/package lines per file (default: false).',
        },
        summarize: {
          type: 'boolean',
          description: 'Run a local Ollama summary over the generated map (default: false, 0 LLM tokens).',
        },
        focus: {
          type: 'string',
          description: 'Optional focus hint when summarize is true.',
        },
        output_file: {
          type: 'string',
          description: 'Optional absolute path to save the map/summary to disk.',
        },
        model: {
          type: 'string',
          description: 'Optional Ollama model tag when summarize is true.',
        },
        think: {
          type: 'boolean',
          description: 'Optional top-level thinking toggle when summarize is true.',
        },
        num_ctx: {
          type: 'integer',
          description: 'Optional context window size when summarize is true.',
        },
        keep_alive: {
          description: 'Optional model keep-alive duration (e.g. "5m" or 0).',
          oneOf: [{ type: 'string' }, { type: 'number' }],
        },
      },
      required: ['root_dir'],
      additionalProperties: false,
    },
  },
  {
    name: 'ollama_fs_batch',
    description:
      'Safely plan or execute batch mkdir/move/copy operations strictly confined to root_dir, with dry_run: true by default, no deletes, no overwrites unless overwrite: true, and 0-token reference scanning for moved files. Requires OLLAMA_ALLOW_WRITE=true when dry_run is false.',
    inputSchema: {
      type: 'object',
      properties: {
        root_dir: {
          type: 'string',
          description: 'Absolute path to the root directory all operations are confined to.',
        },
        operations: {
          type: 'array',
          description: 'Up to 100 filesystem operations to validate/apply.',
          items: {
            type: 'object',
            properties: {
              op: {
                type: 'string',
                enum: ['mkdir', 'move', 'copy'],
                description: 'Operation type.',
              },
              path: {
                type: 'string',
                description: 'Relative directory path for op="mkdir".',
              },
              from: {
                type: 'string',
                description: 'Relative source path for op="move" or op="copy".',
              },
              to: {
                type: 'string',
                description: 'Relative destination path for op="move" or op="copy".',
              },
            },
            required: ['op'],
            additionalProperties: false,
          },
        },
        dry_run: {
          type: 'boolean',
          description: 'Preview operations and reference scan without touching disk (default: true).',
        },
        overwrite: {
          type: 'boolean',
          description: 'Allow overwriting existing targets (default: false).',
        },
        use_git_mv: {
          type: 'boolean',
          description: 'Use "git mv" for move operations when inside a git repo (default: false).',
        },
        check_references: {
          type: 'boolean',
          description: 'Scan text files under root_dir for references to moved files (default: true).',
        },
      },
      required: ['root_dir', 'operations'],
      additionalProperties: false,
    },
  },
  {
    name: 'ollama_scaffold',
    description:
      'Create a directory structure and write static or locally generated boilerplate files strictly inside root_dir (dry_run: true by default). Requires OLLAMA_ALLOW_WRITE=true when dry_run is false.',
    inputSchema: {
      type: 'object',
      properties: {
        root_dir: {
          type: 'string',
          description: 'Absolute path to the root directory all created dirs/files are confined to.',
        },
        directories: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional relative directory paths to create.',
        },
        files: {
          type: 'array',
          description: 'Optional files to create with static content or a local-LLM prompt.',
          items: {
            type: 'object',
            properties: {
              path: {
                type: 'string',
                description: 'Relative file path inside root_dir.',
              },
              content: {
                type: 'string',
                description: 'Static file content (0 LLM tokens).',
              },
              prompt: {
                type: 'string',
                description: 'Prompt for local Ollama to generate the file content.',
              },
            },
            required: ['path'],
            additionalProperties: false,
          },
        },
        context_files: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional relative paths inside root_dir read as style reference for LLM-generated files (capped at 12,000 chars total).',
        },
        instructions: {
          type: 'string',
          description: 'Optional shared conventions applied to all LLM-generated files.',
        },
        dry_run: {
          type: 'boolean',
          description: 'Preview directories and files without writing to disk (default: true).',
        },
        generate_in_dry_run: {
          type: 'boolean',
          description: 'Also invoke Ollama to preview generated content during dry_run (default: false).',
        },
        overwrite: {
          type: 'boolean',
          description: 'Allow overwriting existing files (default: false).',
        },
        model: {
          type: 'string',
          description: 'Optional Ollama model tag for prompted files.',
        },
        think: {
          type: 'boolean',
          description: 'Optional top-level thinking toggle.',
        },
        num_ctx: {
          type: 'integer',
          description: 'Optional context window size.',
        },
        keep_alive: {
          description: 'Optional model keep-alive duration (e.g. "5m" or 0).',
          oneOf: [{ type: 'string' }, { type: 'number' }],
        },
      },
      required: ['root_dir'],
      additionalProperties: false,
    },
  },
  {
    name: 'ollama_i18n_translate',
    description:
      'Translate Android strings.xml or JSON locale files locally with Ollama in batches, skipping translatable="false" and already-translated keys (via existing_target_file), and deterministically validating placeholders (%1$s, %d, {name}, {{var}}).',
    inputSchema: {
      type: 'object',
      properties: {
        target_language: {
          type: 'string',
          description: 'Target language name or locale code (e.g. "English", "es-MX", "fr").',
        },
        format: {
          type: 'string',
          enum: ['auto', 'android_xml', 'json'],
          description: 'Input format (default: "auto").',
        },
        input_file: {
          type: 'string',
          description: 'Optional absolute path to the source strings.xml or JSON file.',
        },
        text: {
          type: 'string',
          description: 'Optional inline XML or JSON content to translate.',
        },
        source_language: {
          type: 'string',
          description: 'Optional source language hint.',
        },
        context: {
          type: 'string',
          description: 'Optional product/domain tone or glossary hint.',
        },
        existing_target_file: {
          type: 'string',
          description: 'Optional absolute path to an existing translated file; matching keys are preserved and not re-translated.',
        },
        output_file: {
          type: 'string',
          description: 'Optional absolute path to write the translated file directly to disk.',
        },
        batch_size: {
          type: 'integer',
          description: 'Keys per Ollama batch call (default: 25, clamped to 1..100).',
        },
        model: {
          type: 'string',
          description: 'Optional Ollama model tag.',
        },
        think: {
          type: 'boolean',
          description: 'Optional top-level thinking toggle.',
        },
        num_ctx: {
          type: 'integer',
          description: 'Optional context window size.',
        },
        keep_alive: {
          description: 'Optional model keep-alive duration (e.g. "5m" or 0).',
          oneOf: [{ type: 'string' }, { type: 'number' }],
        },
      },
      required: ['target_language'],
      additionalProperties: false,
    },
  },
  {
    name: 'ollama_sanitize',
    description:
      'Deterministically redact secrets and PII (emails, home paths, API keys, JWTs, private keys, non-loopback IPs, phones, custom terms) at 0 LLM tokens, with optional local Ollama second-pass audit for subtle private names/domains.',
    inputSchema: {
      type: 'object',
      properties: {
        text: {
          type: 'string',
          description: 'Optional inline text to sanitize.',
        },
        input_file: {
          type: 'string',
          description: 'Optional absolute path to a local file to sanitize.',
        },
        output_file: {
          type: 'string',
          description: 'Optional absolute path to write the sanitized text directly to disk.',
        },
        categories: {
          type: 'array',
          items: {
            type: 'string',
            enum: ['emails', 'home_paths', 'api_keys', 'jwt', 'private_keys', 'ips', 'phones'],
          },
          description: 'Categories to redact (defaults to all 7).',
        },
        custom_terms: {
          type: 'array',
          description: 'Optional custom literal or regex terms to redact.',
          items: {
            type: 'object',
            properties: {
              pattern: { type: 'string', description: 'Literal string or regex pattern.' },
              replacement: { type: 'string', description: 'Replacement text (default: "[REDACTED_CUSTOM]").' },
              is_regex: { type: 'boolean', description: 'Treat pattern as regex (default: false).' },
            },
            required: ['pattern'],
            additionalProperties: false,
          },
        },
        use_llm_audit: {
          type: 'boolean',
          description: 'Run a local Ollama audit on the already-redacted text to flag subtle private names/packages/domains (default: false).',
        },
        model: {
          type: 'string',
          description: 'Optional Ollama model tag when use_llm_audit is true.',
        },
        think: {
          type: 'boolean',
          description: 'Optional top-level thinking toggle when use_llm_audit is true.',
        },
        num_ctx: {
          type: 'integer',
          description: 'Optional context window size when use_llm_audit is true.',
        },
        keep_alive: {
          description: 'Optional model keep-alive duration (e.g. "5m" or 0).',
          oneOf: [{ type: 'string' }, { type: 'number' }],
        },
      },
      additionalProperties: false,
    },
  },
];

async function assertWriteAllowed(rootReal) {
  if (!isWriteEnabled()) {
    throw new Error(
      'Write operations are disabled by default. Set OLLAMA_ALLOW_WRITE=true in your MCP env config (or pass dry_run: true to preview).'
    );
  }
  const allowedRoots = parseAllowedRoots();
  if (allowedRoots.length === 0) return;

  for (const ar of allowedRoots) {
    let resolvedAr;
    try {
      resolvedAr = await fs.realpath(ar);
    } catch {
      resolvedAr = ar;
    }
    if (rootReal === resolvedAr || rootReal.startsWith(resolvedAr + path.sep)) {
      return;
    }
  }
  throw new Error('Access denied: root_dir is outside OLLAMA_ALLOWED_ROOTS');
}

async function resolveRootDir(rootDir) {
  if (typeof rootDir !== 'string' || !rootDir.trim()) {
    throw new Error('Missing required "root_dir" argument.');
  }
  const rootReal = await fs.realpath(path.resolve(rootDir));
  const st = await fs.stat(rootReal);
  if (!st.isDirectory()) {
    throw new Error(`"root_dir" is not a directory: ${rootDir}`);
  }
  return rootReal;
}

async function resolveSafeTargetPath(rootDir, relPath, { allowNonExistent = false } = {}) {
  const rootReal = await resolveRootDir(rootDir);
  if (typeof relPath !== 'string' || !relPath.trim()) {
    throw new Error('Path must be a non-empty relative string.');
  }
  if (relPath.includes('\0')) {
    throw new Error('Invalid path: contains NUL byte.');
  }
  if (path.isAbsolute(relPath)) {
    throw new Error(`Access denied: absolute paths are not allowed ("${relPath}"). Use a path relative to root_dir.`);
  }
  const candidate = path.resolve(rootReal, relPath);
  if (candidate !== rootReal && !candidate.startsWith(rootReal + path.sep)) {
    throw new Error('Access denied: path escapes root_dir');
  }

  if (!allowNonExistent) {
    const targetReal = await fs.realpath(candidate);
    if (targetReal !== rootReal && !targetReal.startsWith(rootReal + path.sep)) {
      throw new Error('Access denied: symlink escapes root_dir');
    }
    return { rootReal, targetPath: targetReal };
  }

  // Walk up ancestors until an existing path is found to guard against symlink escapes on creation.
  let probe = candidate;
  for (;;) {
    try {
      const probeReal = await fs.realpath(probe);
      if (probeReal !== rootReal && !probeReal.startsWith(rootReal + path.sep)) {
        throw new Error('Access denied: symlink escapes root_dir');
      }
      break;
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
      const parent = path.dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
  }
  return { rootReal, targetPath: candidate };
}

async function pathExists(p) {
  try {
    await fs.lstat(p);
    return true;
  } catch {
    return false;
  }
}

const DEFAULT_CODE_EXTENSIONS = new Set([
  '.kt', '.kts', '.java',
  '.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx',
  '.py',
  '.go', '.rs', '.swift', '.dart',
  '.xml', '.gradle',
]);

function extractSymbolsFromText(ext, text, includeImports = false) {
  const lines = text.split('\n');
  const symbols = [];
  const imports = [];
  const seen = new Set();

  const addSym = (label) => {
    const clean = label.replace(/\s+/g, ' ').trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    symbols.push(clean);
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('//') || line.startsWith('*') || line.startsWith('/*')) continue;

    if (ext === '.kt' || ext === '.kts' || ext === '.java') {
      if (includeImports && (/^package\s+/.test(line) || /^import\s+/.test(line))) {
        imports.push(line.replace(/;$/, ''));
      }
      let m = line.match(/^(?:(?:public|private|protected|internal|open|abstract|final|sealed|data|enum|value|annotation|inline)\s+)*(class|interface|object|enum\s+class|data\s+class|sealed\s+class|sealed\s+interface|record)\s+([A-Za-z_]\w*)/);
      if (m) addSym(`${m[1]} ${m[2]}`);
      m = line.match(/^(?:(?:public|private|protected|internal|override|suspend|inline|operator|infix|open|abstract)\s+)*fun\s+(?:<[^>]+>\s*)?(?:[A-Za-z_][\w.]*\.)?([A-Za-z_]\w*)\s*\(/);
      if (m) addSym(`fun ${m[1]}()`);
      if (ext === '.java') {
        m = line.match(/^(?:public|protected|private|static|final|synchronized|abstract)\s+(?:<[^>]+>\s*)?[\w<>[\]]+\s+([A-Za-z_]\w*)\s*\([^;]*\)\s*(?:throws\s+[\w,\s]+)?\{?$/);
        if (m && !['if', 'for', 'while', 'switch', 'catch'].includes(m[1])) {
          addSym(`${m[1]}()`);
        }
      }
    } else if (['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx'].includes(ext)) {
      if (includeImports && /^import\s+/.test(line)) imports.push(line.slice(0, 120));
      let m = line.match(/^export\s+(?:default\s+)?(?:async\s+)?(class|function|const|let|interface|type|enum)\s+([A-Za-z_$][\w$]*)/);
      if (m) addSym(`export ${m[1]} ${m[2]}`);
      m = line.match(/^(?:async\s+)?(class|function)\s+([A-Za-z_$][\w$]*)/);
      if (m) addSym(`${m[1]} ${m[2]}`);
    } else if (ext === '.py') {
      if (includeImports && (/^import\s+/.test(line) || /^from\s+\S+\s+import\s+/.test(line))) {
        imports.push(line.slice(0, 120));
      }
      const m = rawLine.match(/^(class|async\s+def|def)\s+([A-Za-z_]\w*)/);
      if (m) addSym(`${m[1]} ${m[2]}`);
    } else if (['.go', '.rs', '.swift', '.dart'].includes(ext)) {
      if (includeImports && /^(import|use)\s+/.test(line)) imports.push(line.slice(0, 120));
      let m = line.match(/^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(struct|enum|trait|impl|type|func|fn|class|mixin|extension|protocol)\s+([A-Za-z_]\w*)/);
      if (m) addSym(`${m[1]} ${m[2]}`);
    } else if (ext === '.xml') {
      const m = line.match(/<string\s+name="([^"]+)"/);
      if (m) addSym(`string:${m[1]}`);
    }

    if (symbols.length >= 20) break;
  }

  return {
    lineCount: lines.length,
    symbols,
    imports: includeImports ? imports.slice(0, 12) : undefined,
  };
}

function escapeXmlText(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/(?<!\\)'/g, "\\'");
}

function unescapeXmlText(str) {
  return String(str)
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function extractPlaceholders(str) {
  const s = String(str ?? '').replace(/%%/g, '');
  const found = [];
  const patterns = [
    /%(\d+\$)?[+#0 -]*(\d+)?(\.\d+)?[sdfxXgecb]/g,
    /\{\{[^}]+\}\}/g,
    /\{[a-zA-Z0-9_.-]+\}/g,
  ];
  for (const re of patterns) {
    let m;
    while ((m = re.exec(s)) !== null) {
      found.push(m[0]);
    }
  }
  return found.sort();
}

function placeholdersEqual(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function parseAndroidStringsXml(xmlText) {
  const entries = [];
  const re = /<string\s+([^>]*?)>([\s\S]*?)<\/string>/g;
  let m;
  while ((m = re.exec(xmlText)) !== null) {
    const attrs = m[1];
    const nameMatch = attrs.match(/\bname="([^"]+)"/);
    if (!nameMatch) continue;
    const translatable = !/\btranslatable="false"/.test(attrs);
    entries.push({
      key: nameMatch[1],
      attrs: attrs.trim(),
      value: unescapeXmlText(m[2]),
      rawValue: m[2],
      translatable,
    });
  }
  return entries;
}

function flattenJsonStrings(obj, prefix = '', out = {}) {
  if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
    for (const [k, v] of Object.entries(obj)) {
      const key = prefix ? `${prefix}.${k}` : k;
      if (typeof v === 'string') {
        out[key] = v;
      } else if (v && typeof v === 'object' && !Array.isArray(v)) {
        flattenJsonStrings(v, key, out);
      }
    }
  }
  return out;
}

function applyJsonTranslations(obj, map, prefix = '') {
  if (Array.isArray(obj)) return obj;
  if (!obj || typeof obj !== 'object') return obj;
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (typeof v === 'string') {
      out[k] = Object.prototype.hasOwnProperty.call(map, key) ? map[key] : v;
    } else if (v && typeof v === 'object' && !Array.isArray(v)) {
      out[k] = applyJsonTranslations(v, map, key);
    } else {
      out[k] = v;
    }
  }
  return out;
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function countAndReplace(text, regex, replacer) {
  let count = 0;
  const next = text.replace(regex, (...args) => {
    count += 1;
    return typeof replacer === 'function' ? replacer(...args) : replacer;
  });
  return { text: next, count };
}

export function createButlerHandlers(deps) {
  const {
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
  } = deps;
  const effectiveCodeModel = CODE_MODEL || DEFAULT_MODEL;
  const MAX_SYMBOL_CACHE = 2000;
  const repoMapSymbolCache = new Map();

  async function translateInBatches(keyValueMap, { targetLanguage, sourceLanguage, context, batchSize, args }) {
    const keys = Object.keys(keyValueMap);
    const translated = {};
    const warnings = [];
    const model = args.model || DEFAULT_MODEL;
    const options = buildOptions({ ...args, temperature: 0 });

    for (let i = 0; i < keys.length; i += batchSize) {
      const chunkKeys = keys.slice(i, i + batchSize);
      const chunkObj = {};
      const properties = {};
      for (const k of chunkKeys) {
        chunkObj[k] = keyValueMap[k];
        properties[k] = { type: 'string' };
      }

      const schema = {
        type: 'object',
        properties,
        required: chunkKeys,
        additionalProperties: false,
      };

      const promptParts = [
        `Translate all string values in the JSON object below${sourceLanguage ? ` from ${sourceLanguage}` : ''} into ${targetLanguage}.`,
        'Rules:',
        '- Preserve ALL keys exactly as given.',
        '- Preserve ALL placeholders exactly (e.g. %1$s, %2$d, %s, %d, {name}, {{var}}).',
        '- Keep concise UI tone and do not add extra commentary.',
        context ? `Domain/style context: ${context}` : '',
        `Input JSON:\n${JSON.stringify(chunkObj, null, 2)}`,
      ].filter(Boolean);

      const body = {
        model,
        system: 'You are a precise software localization translator. Output strictly valid JSON matching the schema.',
        prompt: promptParts.join('\n\n'),
        format: schema,
        stream: false,
      };
      if (options) body.options = options;
      applyCommonTopLevel(body, args);

      const data = await runGenerateRaw(body, 'ollama_i18n_translate');
      const cleaned = stripMarkdownCodeFences(data.response ?? '');
      const check = validateJsonString(cleaned);
      if (!check.valid || !check.parsed || typeof check.parsed !== 'object') {
        throw new Error(`Translator returned invalid JSON for batch starting at key "${chunkKeys[0]}": ${check.error || 'not an object'}`);
      }

      for (const k of chunkKeys) {
        const srcVal = chunkObj[k];
        const dstVal = typeof check.parsed[k] === 'string' ? check.parsed[k] : srcVal;
        translated[k] = dstVal;
        const srcPh = extractPlaceholders(srcVal);
        const dstPh = extractPlaceholders(dstVal);
        if (!placeholdersEqual(srcPh, dstPh)) {
          warnings.push({ key: k, expected: srcPh, got: dstPh });
        }
      }
    }

    return { translated, warnings };
  }

  async function scanReferences(rootReal, needles, maxMatches = 60) {
    const matches = [];
    const uniqueNeedles = Array.from(new Set(needles.filter((n) => n && n.length >= 4)));
    if (uniqueNeedles.length === 0) return matches;
    const lowerNeedles = uniqueNeedles.map((n) => n.toLowerCase());

    async function walk(dir) {
      if (matches.length >= maxMatches) return;
      const items = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
      items.sort((a, b) => a.name.localeCompare(b.name));
      for (const item of items) {
        if (matches.length >= maxMatches) return;
        const full = path.join(dir, item.name);
        if (item.isDirectory()) {
          if (AGENT_IGNORED_DIRS.has(item.name)) continue;
          await walk(full);
        } else if (item.isFile()) {
          const st = await fs.stat(full).catch(() => null);
          if (!st || st.size > 1024 * 1024) continue;
          if (await isBinaryBuffer(full).catch(() => true)) continue;
          const content = await fs.readFile(full, 'utf8').catch(() => null);
          if (!content) continue;
          const rel = path.relative(rootReal, full).replace(/\\/g, '/');
          const lines = content.split('\n');
          for (let i = 0; i < lines.length; i += 1) {
            const lineLower = lines[i].toLowerCase();
            if (lowerNeedles.some((n) => lineLower.includes(n))) {
              matches.push(`${rel}:${i + 1}: ${lines[i].trim().slice(0, 160)}`);
              if (matches.length >= maxMatches) return;
            }
          }
        }
      }
    }

    await walk(rootReal);
    return matches;
  }

  return {
    async ollama_repo_map(args = {}) {
      const { rootReal, targetPath: startDir } = args.subdir
        ? await resolveSafeTargetPath(args.root_dir, args.subdir, { allowNonExistent: false })
        : { rootReal: await resolveRootDir(args.root_dir), targetPath: await resolveRootDir(args.root_dir) };

      const maxFiles = Math.max(1, Math.min(300, Number.isInteger(args.max_files) ? args.max_files : 80));
      const maxDepth = Math.max(0, Math.min(10, Number.isInteger(args.max_depth) ? args.max_depth : 5));
      const includeImports = Boolean(args.include_imports);

      const extSet =
        Array.isArray(args.extensions) && args.extensions.length > 0
          ? new Set(args.extensions.map((e) => (e.startsWith('.') ? e.toLowerCase() : `.${e.toLowerCase()}`)))
          : DEFAULT_CODE_EXTENSIONS;

      const entries = [];
      let truncated = false;
      let cacheHits = 0;

      async function walk(dir, depth) {
        if (entries.length >= maxFiles) {
          truncated = true;
          return;
        }
        const items = await fs.readdir(dir, { withFileTypes: true });
        items.sort((a, b) => a.name.localeCompare(b.name));
        for (const item of items) {
          if (entries.length >= maxFiles) {
            truncated = true;
            return;
          }
          const full = path.join(dir, item.name);
          if (item.isDirectory()) {
            if (AGENT_IGNORED_DIRS.has(item.name)) continue;
            if (depth < maxDepth) await walk(full, depth + 1);
          } else if (item.isFile()) {
            const ext = path.extname(item.name).toLowerCase();
            if (!extSet.has(ext)) continue;
            const st = await fs.stat(full).catch(() => null);
            if (!st || st.size > 1024 * 1024) continue;
            const cacheKey = `${full}|${includeImports ? '1' : '0'}`;
            const cached = repoMapSymbolCache.get(cacheKey);
            let info;
            if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
              info = cached.info;
              cacheHits += 1;
            } else {
              if (await isBinaryBuffer(full).catch(() => true)) continue;
              const text = await fs.readFile(full, 'utf8').catch(() => null);
              if (text === null) continue;
              info = extractSymbolsFromText(ext, text, includeImports);
              if (repoMapSymbolCache.size >= MAX_SYMBOL_CACHE) {
                const oldestKey = repoMapSymbolCache.keys().next().value;
                repoMapSymbolCache.delete(oldestKey);
              }
              repoMapSymbolCache.set(cacheKey, { mtimeMs: st.mtimeMs, size: st.size, info });
            }
            const rel = path.relative(rootReal, full).replace(/\\/g, '/');
            entries.push({ path: rel, lines: info.lineCount, symbols: info.symbols, ...(info.imports ? { imports: info.imports } : {}) });
          }
        }
      }

      await walk(startDir, 0);

      const mapLines = entries.map((e) => {
        const symPart = e.symbols.length > 0 ? e.symbols.join(', ') : '(no top-level symbols)';
        let line = `${e.path} (${e.lines}L): ${symPart}`;
        if (includeImports && e.imports && e.imports.length > 0) {
          line += `\n  imports: ${e.imports.join(' | ')}`;
        }
        return line;
      });
      if (truncated) {
        mapLines.push(`... [truncated at max_files=${maxFiles}]`);
      }
      const mapText = mapLines.length > 0 ? mapLines.join('\n') : '(no matching source files found)';

      let summaryText;
      if (args.summarize && entries.length > 0) {
        const model = args.model || effectiveCodeModel;
        const promptParts = [
          'Summarize the architecture and key responsibilities of this repository map concisely (max 12 bullet points).',
          args.focus ? `Focus especially on: ${args.focus}` : '',
          `Repo map:\n---\n${capToolOutput(mapText, 24000)}\n---`,
        ].filter(Boolean);
        const body = {
          model,
          system: 'You are a concise software architecture analyst. Cite exact relative paths from the map.',
          prompt: promptParts.join('\n\n'),
          stream: false,
        };
        const options = buildOptions(args);
        if (options) body.options = options;
        applyCommonTopLevel(body, args);
        const data = await runGenerateRaw(body, 'ollama_repo_map');
        summaryText = (data.response ?? '').trim();
      }

      const payload = {
        root_dir: rootReal,
        files_mapped: entries.length,
        truncated,
        ...(cacheHits > 0 ? { cache_hits: cacheHits } : {}),
        map: mapText,
        ...(summaryText !== undefined ? { summary: summaryText } : {}),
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
                files_mapped: entries.length,
                truncated,
                ...(cacheHits > 0 ? { cache_hits: cacheHits } : {}),
                summarized: Boolean(summaryText),
                output_file: args.output_file,
                bytes: Buffer.byteLength(JSON.stringify(payload, null, 2), 'utf8'),
              }),
            },
          ],
        };
      }

      return {
        content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
      };
    },

    async ollama_fs_batch(args = {}) {
      const rootReal = await resolveRootDir(args.root_dir);
      const ops = args.operations;
      if (!Array.isArray(ops) || ops.length === 0) {
        throw new Error('"operations" must be a non-empty array.');
      }
      if (ops.length > 100) {
        throw new Error('"operations" exceeds maximum limit of 100 per call.');
      }

      const dryRun = args.dry_run !== false;
      const overwrite = Boolean(args.overwrite);
      const useGitMv = Boolean(args.use_git_mv);
      const checkReferences = args.check_references !== false;

      if (!dryRun) {
        await assertWriteAllowed(rootReal);
      }

      const validated = [];
      const moveReferenceQueries = [];
      const virtualFiles = new Set();
      const virtualDirs = new Set();
      const removedPaths = new Set();

      for (let i = 0; i < ops.length; i += 1) {
        const op = ops[i];
        if (!op || typeof op !== 'object') {
          throw new Error(`Operation at index ${i} must be an object.`);
        }
        if (op.op === 'mkdir') {
          const { targetPath } = await resolveSafeTargetPath(rootReal, op.path, { allowNonExistent: true });
          const exists = ((await pathExists(targetPath)) && !removedPaths.has(targetPath)) || virtualDirs.has(targetPath);
          removedPaths.delete(targetPath);
          virtualDirs.add(targetPath);
          validated.push({ op: 'mkdir', path: op.path, targetPath, already_exists: exists });
        } else if (op.op === 'move' || op.op === 'copy') {
          const { targetPath: fromCandidate } = await resolveSafeTargetPath(rootReal, op.from, { allowNonExistent: true });
          if (removedPaths.has(fromCandidate)) {
            throw new Error(`Source "${op.from}" was already moved earlier in this batch.`);
          }
          let fromPath = fromCandidate;
          let fromIsDir;
          if (virtualDirs.has(fromCandidate)) {
            fromIsDir = true;
          } else if (virtualFiles.has(fromCandidate)) {
            fromIsDir = false;
          } else {
            const resolvedFrom = await resolveSafeTargetPath(rootReal, op.from, { allowNonExistent: false });
            fromPath = resolvedFrom.targetPath;
            const fromStat = await fs.stat(fromPath);
            fromIsDir = fromStat.isDirectory();
          }

          const { targetPath: toPath } = await resolveSafeTargetPath(rootReal, op.to, { allowNonExistent: true });
          if (op.op === 'move' && fromIsDir) {
            if (toPath === fromPath || toPath.startsWith(fromPath + path.sep)) {
              throw new Error(`Invalid move: destination "${op.to}" is inside source directory "${op.from}".`);
            }
          }
          const destExists =
            ((await pathExists(toPath)) && !removedPaths.has(toPath)) ||
            virtualFiles.has(toPath) ||
            virtualDirs.has(toPath);
          if (destExists && !overwrite) {
            throw new Error(`Destination already exists ("${op.to}"). Pass overwrite: true to replace.`);
          }

          if (op.op === 'move') {
            virtualFiles.delete(fromPath);
            virtualDirs.delete(fromPath);
            removedPaths.add(fromPath);
          }
          removedPaths.delete(toPath);
          if (fromIsDir) virtualDirs.add(toPath);
          else virtualFiles.add(toPath);

          validated.push({
            op: op.op,
            from: op.from,
            to: op.to,
            fromPath,
            toPath,
            dest_exists: destExists,
          });
          if (op.op === 'move' && checkReferences) {
            const relFrom = path.relative(rootReal, fromPath).replace(/\\/g, '/');
            const stem = path.basename(fromPath, path.extname(fromPath));
            moveReferenceQueries.push({ from: relFrom, needles: [relFrom, stem] });
          }
        } else {
          throw new Error(`Unsupported operation "${op.op}" at index ${i}.`);
        }
      }

      const references = [];
      for (const q of moveReferenceQueries) {
        const matches = await scanReferences(rootReal, q.needles, 60);
        if (matches.length > 0) {
          references.push({ from: q.from, matches });
        }
      }

      if (dryRun) {
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  dry_run: true,
                  root_dir: rootReal,
                  operations_count: validated.length,
                  applied: 0,
                  plan: validated.map((v) =>
                    v.op === 'mkdir'
                      ? { op: v.op, path: v.path, already_exists: v.already_exists }
                      : { op: v.op, from: v.from, to: v.to, dest_exists: v.dest_exists }
                  ),
                  references,
                },
                null,
                2
              ),
            },
          ],
        };
      }

      const results = [];
      let applied = 0;
      for (const v of validated) {
        if (v.op === 'mkdir') {
          await fs.mkdir(v.targetPath, { recursive: true });
          results.push({ op: 'mkdir', path: v.path, ok: true });
          applied += 1;
        } else if (v.op === 'move') {
          await fs.mkdir(path.dirname(v.toPath), { recursive: true });
          if (useGitMv) {
            const relFrom = path.relative(rootReal, v.fromPath);
            const relTo = path.relative(rootReal, v.toPath);
            const mvArgs = ['-C', rootReal, 'mv'];
            if (overwrite) mvArgs.push('-f');
            mvArgs.push(relFrom, relTo);
            await execFileAsync('git', mvArgs);
          } else {
            await fs.rename(v.fromPath, v.toPath);
          }
          results.push({ op: 'move', from: v.from, to: v.to, ok: true, used_git_mv: useGitMv });
          applied += 1;
        } else if (v.op === 'copy') {
          await fs.mkdir(path.dirname(v.toPath), { recursive: true });
          await fs.cp(v.fromPath, v.toPath, { recursive: true, force: overwrite, errorOnExist: !overwrite });
          results.push({ op: 'copy', from: v.from, to: v.to, ok: true });
          applied += 1;
        }
      }

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                dry_run: false,
                root_dir: rootReal,
                operations_count: validated.length,
                applied,
                results,
                references,
              },
              null,
              2
            ),
          },
        ],
      };
    },

    async ollama_scaffold(args = {}) {
      const rootReal = await resolveRootDir(args.root_dir);
      const directories = Array.isArray(args.directories) ? args.directories : [];
      const files = Array.isArray(args.files) ? args.files : [];
      if (directories.length === 0 && files.length === 0) {
        throw new Error('Provide at least one entry in "directories" or "files".');
      }

      const dryRun = args.dry_run !== false;
      const generateInDryRun = Boolean(args.generate_in_dry_run);
      const overwrite = Boolean(args.overwrite);

      if (!dryRun) {
        await assertWriteAllowed(rootReal);
      }

      const dirPlan = [];
      for (const d of directories) {
        const { targetPath } = await resolveSafeTargetPath(rootReal, d, { allowNonExistent: true });
        dirPlan.push({ path: d, targetPath, already_exists: await pathExists(targetPath) });
      }

      const filePlan = [];
      for (const f of files) {
        if (!f || typeof f !== 'object' || !f.path) {
          throw new Error('Each item in "files" must include a relative "path".');
        }
        const { targetPath } = await resolveSafeTargetPath(rootReal, f.path, { allowNonExistent: true });
        const exists = await pathExists(targetPath);
        if (exists && !overwrite) {
          throw new Error(`Target file already exists ("${f.path}"). Pass overwrite: true to replace.`);
        }
        if (f.content === undefined && !f.prompt) {
          throw new Error(`File "${f.path}" must specify either "content" or "prompt".`);
        }
        filePlan.push({
          path: f.path,
          targetPath,
          content: f.content,
          prompt: f.prompt,
          already_exists: exists,
        });
      }

      // Load optional reference context files inside root_dir (capped at 12,000 chars total).
      let contextBlock = '';
      if (Array.isArray(args.context_files) && args.context_files.length > 0) {
        const parts = [];
        let used = 0;
        for (const cf of args.context_files) {
          const { targetPath } = await resolveSafeTargetPath(rootReal, cf, { allowNonExistent: false });
          const text = await fs.readFile(targetPath, 'utf8');
          const remain = Math.max(0, 12000 - used);
          if (remain === 0) break;
          const slice = text.slice(0, remain);
          parts.push(`Reference file (${cf}):\n---\n${slice}\n---`);
          used += slice.length;
        }
        contextBlock = parts.join('\n\n');
      }

      if (!dryRun) {
        for (const d of dirPlan) {
          await fs.mkdir(d.targetPath, { recursive: true });
        }
      }

      const fileResults = [];
      const model = args.model || effectiveCodeModel;
      const options = buildOptions(args);

      for (const f of filePlan) {
        let finalContent = null;
        let source = 'static';

        if (f.content !== undefined) {
          finalContent = String(f.content);
        } else if (dryRun && !generateInDryRun) {
          fileResults.push({
            path: f.path,
            status: 'planned_generate',
            source: 'ollama',
            already_exists: f.already_exists,
          });
          continue;
        } else {
          source = 'ollama';
          const promptParts = [
            `Generate the complete content for the file: ${f.path}`,
            args.instructions ? `Shared project conventions:\n${args.instructions}` : '',
            contextBlock ? `Style/architecture reference files:\n${contextBlock}` : '',
            `Requirements:\n${f.prompt}`,
            'Output ONLY the raw file content with no explanation or surrounding commentary.',
          ].filter(Boolean);

          const body = {
            model,
            system: 'You are a precise code scaffolding assistant. Return ONLY raw file contents with no preamble.',
            prompt: promptParts.join('\n\n'),
            stream: false,
          };
          if (options) body.options = options;
          applyCommonTopLevel(body, args);
          const data = await runGenerateRaw(body, 'ollama_scaffold');
          finalContent = stripMarkdownCodeFences(data.response ?? '');
        }

        const bytes = Buffer.byteLength(finalContent, 'utf8');
        const lines = finalContent ? finalContent.split('\n').length : 0;

        if (!dryRun) {
          await fs.mkdir(path.dirname(f.targetPath), { recursive: true });
          await fs.writeFile(f.targetPath, finalContent, 'utf8');
          fileResults.push({
            path: f.path,
            status: 'written',
            source,
            bytes,
            lines,
          });
        } else {
          fileResults.push({
            path: f.path,
            status: 'planned',
            source,
            bytes,
            lines,
            preview: clipTextLocal(finalContent, 200),
          });
        }
      }

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                dry_run: dryRun,
                root_dir: rootReal,
                directories: dirPlan.map((d) => ({
                  path: d.path,
                  status: dryRun ? (d.already_exists ? 'exists' : 'planned') : 'created',
                })),
                files: fileResults,
              },
              null,
              2
            ),
          },
        ],
      };
    },

    async ollama_i18n_translate(args = {}) {
      const targetLanguage = args.target_language;
      if (!targetLanguage || typeof targetLanguage !== 'string') {
        throw new Error('Missing required "target_language" argument.');
      }
      const sourceText = await resolveInputText(args.text, args.input_file);
      if (!sourceText.trim()) {
        throw new Error('Provide non-empty "text" or "input_file".');
      }

      let fmt = args.format || 'auto';
      if (fmt === 'auto') {
        const isXml =
          (typeof args.input_file === 'string' && args.input_file.toLowerCase().endsWith('.xml')) ||
          /<resources\b/i.test(sourceText) ||
          /<string\s+name=/i.test(sourceText);
        fmt = isXml ? 'android_xml' : 'json';
      }

      const batchSize = Math.max(
        1,
        Math.min(100, Number.isInteger(args.batch_size) ? args.batch_size : 25)
      );

      let existingText = '';
      if (args.existing_target_file) {
        try {
          existingText = await fs.readFile(args.existing_target_file, 'utf8');
        } catch {
          existingText = '';
        }
      }

      let outputContent = '';
      let translatedKeys = 0;
      let skippedKeys = 0;
      let placeholderWarnings = [];

      if (fmt === 'android_xml') {
        const entries = parseAndroidStringsXml(sourceText);
        if (entries.length === 0) {
          throw new Error('No <string name="..."> entries found in Android XML input.');
        }

        const existingMap = {};
        if (existingText) {
          for (const e of parseAndroidStringsXml(existingText)) {
            existingMap[e.key] = e.rawValue;
          }
        }

        const toTranslate = {};
        for (const e of entries) {
          if (!e.translatable || Object.prototype.hasOwnProperty.call(existingMap, e.key)) {
            skippedKeys += 1;
          } else {
            toTranslate[e.key] = e.value;
          }
        }

        let translatedMap = {};
        if (Object.keys(toTranslate).length > 0) {
          const res = await translateInBatches(toTranslate, {
            targetLanguage,
            sourceLanguage: args.source_language,
            context: args.context,
            batchSize,
            args,
          });
          translatedMap = res.translated;
          placeholderWarnings = res.warnings;
          translatedKeys = Object.keys(translatedMap).length;
        }

        const xmlLines = ['<?xml version="1.0" encoding="utf-8"?>', '<resources>'];
        for (const e of entries) {
          if (!e.translatable) {
            xmlLines.push(`    <string ${e.attrs}>${e.rawValue}</string>`);
          } else if (Object.prototype.hasOwnProperty.call(existingMap, e.key)) {
            xmlLines.push(`    <string ${e.attrs}>${existingMap[e.key]}</string>`);
          } else {
            xmlLines.push(`    <string ${e.attrs}>${escapeXmlText(translatedMap[e.key] ?? e.value)}</string>`);
          }
        }
        xmlLines.push('</resources>');
        outputContent = `${xmlLines.join('\n')}\n`;
      } else if (fmt === 'json') {
        const sourceJson = JSON.parse(sourceText);
        const flatSource = flattenJsonStrings(sourceJson);
        const existingFlat = existingText ? flattenJsonStrings(JSON.parse(existingText)) : {};

        const toTranslate = {};
        for (const [k, v] of Object.entries(flatSource)) {
          if (Object.prototype.hasOwnProperty.call(existingFlat, k)) {
            skippedKeys += 1;
          } else {
            toTranslate[k] = v;
          }
        }

        let translatedMap = {};
        if (Object.keys(toTranslate).length > 0) {
          const res = await translateInBatches(toTranslate, {
            targetLanguage,
            sourceLanguage: args.source_language,
            context: args.context,
            batchSize,
            args,
          });
          translatedMap = res.translated;
          placeholderWarnings = res.warnings;
          translatedKeys = Object.keys(translatedMap).length;
        }

        const mergedMap = { ...existingFlat, ...translatedMap };
        outputContent = `${JSON.stringify(applyJsonTranslations(sourceJson, mergedMap), null, 2)}\n`;
      } else {
        throw new Error(`Unsupported i18n format: "${fmt}"`);
      }

      const bytes = Buffer.byteLength(outputContent, 'utf8');
      if (args.output_file) {
        await fs.mkdir(path.dirname(args.output_file), { recursive: true });
        await fs.writeFile(args.output_file, outputContent, 'utf8');
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  ok: true,
                  format: fmt,
                  target_language: targetLanguage,
                  translated_keys: translatedKeys,
                  skipped_keys: skippedKeys,
                  placeholder_warnings: placeholderWarnings,
                  output_file: args.output_file,
                  bytes,
                },
                null,
                2
              ),
            },
          ],
        };
      }

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                ok: true,
                format: fmt,
                target_language: targetLanguage,
                translated_keys: translatedKeys,
                skipped_keys: skippedKeys,
                placeholder_warnings: placeholderWarnings,
                content: outputContent,
              },
              null,
              2
            ),
          },
        ],
      };
    },

    async ollama_sanitize(args = {}) {
      const input = await resolveInputText(args.text, args.input_file);
      if (!input) {
        throw new Error('Provide non-empty "text" or "input_file".');
      }

      const allCategories = ['private_keys', 'jwt', 'api_keys', 'emails', 'home_paths', 'ips', 'phones'];
      const enabled = new Set(
        Array.isArray(args.categories) && args.categories.length > 0
          ? args.categories
          : allCategories
      );

      let text = input;
      const counts = {};
      const addCount = (cat, n) => {
        if (n > 0) counts[cat] = (counts[cat] || 0) + n;
      };

      // Order matters: redact multi-line keys, JWTs, and secrets before looser patterns.
      if (enabled.has('private_keys')) {
        const r = countAndReplace(
          text,
          /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
          '[REDACTED_PRIVATE_KEY]'
        );
        text = r.text;
        addCount('private_keys', r.count);
      }

      if (enabled.has('jwt')) {
        const r = countAndReplace(
          text,
          /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
          '[REDACTED_JWT]'
        );
        text = r.text;
        addCount('jwt', r.count);
      }

      if (enabled.has('api_keys')) {
        const secretPatterns = [
          /\bAIza[0-9A-Za-z_-]{30,}\b/g,
          /\bsk-(?:proj-|ant-)?[0-9A-Za-z_-]{20,}\b/g,
          /\bgh[pousr]_[0-9A-Za-z]{20,}\b/g,
          /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g,
          /\bAKIA[0-9A-Z]{16}\b/g,
          /(\bBearer\s+)[A-Za-z0-9._~+/=-]{16,}/gi,
        ];
        for (const re of secretPatterns) {
          const r = countAndReplace(text, re, (match, p1) =>
            typeof p1 === 'string' && /^bearer\s+/i.test(p1) ? `${p1}[REDACTED_SECRET]` : '[REDACTED_SECRET]'
          );
          text = r.text;
          addCount('api_keys', r.count);
        }
        const kv = countAndReplace(
          text,
          /\b(api[_-]?key|access[_-]?token|auth[_-]?token|secret|password)(\s*[:=]\s*["']?)([^\s"',;}\]]{8,})/gi,
          '$1$2[REDACTED_SECRET]'
        );
        text = kv.text;
        addCount('api_keys', kv.count);
      }

      if (enabled.has('emails')) {
        const r = countAndReplace(
          text,
          /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
          '[REDACTED_EMAIL]'
        );
        text = r.text;
        addCount('emails', r.count);
      }

      if (enabled.has('home_paths')) {
        let total = 0;
        let r = countAndReplace(text, /\/home\/(?!\[USER\])[^/\s'"`:;,)\]}]+/g, '/home/[USER]');
        text = r.text; total += r.count;
        r = countAndReplace(text, /\/Users\/(?!\[USER\])[^/\s'"`:;,)\]}]+/g, '/Users/[USER]');
        text = r.text; total += r.count;
        r = countAndReplace(text, /[A-Za-z]:\\Users\\(?!\[USER\])[^\\\s'"`:;,)\]}]+/g, (m) => {
          const drive = m.slice(0, 2);
          return `${drive}\\Users\\[USER]`;
        });
        text = r.text; total += r.count;
        addCount('home_paths', total);
      }

      if (enabled.has('ips')) {
        let ipCount = 0;
        const r = countAndReplace(
          text,
          /\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/g,
          (ip) => {
            if (ip === '127.0.0.1' || ip === '0.0.0.0') return ip;
            ipCount += 1;
            return '[REDACTED_IP]';
          }
        );
        text = r.text;
        addCount('ips', ipCount);
      }

      if (enabled.has('phones')) {
        const r = countAndReplace(
          text,
          /(?<!\w)(?:\+\d{1,3}[\s.-]?)?\(?\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}(?!\w)/g,
          '[REDACTED_PHONE]'
        );
        text = r.text;
        addCount('phones', r.count);
      }

      if (Array.isArray(args.custom_terms)) {
        for (const term of args.custom_terms) {
          if (!term || typeof term.pattern !== 'string' || !term.pattern) continue;
          const repl = typeof term.replacement === 'string' ? term.replacement : '[REDACTED_CUSTOM]';
          const re = term.is_regex
            ? new RegExp(term.pattern, 'gi')
            : new RegExp(escapeRegExp(term.pattern), 'gi');
          const r = countAndReplace(text, re, repl);
          text = r.text;
          addCount('custom_terms', r.count);
        }
      }

      const redactionsTotal = Object.values(counts).reduce((a, b) => a + b, 0);

      let llmFindings;
      if (args.use_llm_audit) {
        const model = args.model || DEFAULT_MODEL;
        const schema = {
          type: 'object',
          properties: {
            findings: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  snippet: { type: 'string' },
                  reason: { type: 'string' },
                },
                required: ['snippet', 'reason'],
                additionalProperties: false,
              },
            },
          },
          required: ['findings'],
          additionalProperties: false,
        };
        const body = {
          model,
          system: 'You are a privacy auditor. Identify any remaining private names, company domains, package names, or identifiers in already-redacted text. Follow the JSON schema strictly.',
          prompt: `Inspect this already-redacted text and list any subtle private identifiers that should also be sanitized (return empty findings if none):\n---\n${capToolOutput(text, 24000)}\n---`,
          format: schema,
          stream: false,
        };
        const options = buildOptions({ ...args, temperature: 0 });
        if (options) body.options = options;
        applyCommonTopLevel(body, args);
        const data = await runGenerateRaw(body, 'ollama_sanitize');
        const cleaned = stripMarkdownCodeFences(data.response ?? '');
        const check = validateJsonString(cleaned);
        llmFindings = check.valid && Array.isArray(check.parsed?.findings) ? check.parsed.findings : [];
      }

      if (args.output_file) {
        await fs.mkdir(path.dirname(args.output_file), { recursive: true });
        await fs.writeFile(args.output_file, text, 'utf8');
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  ok: true,
                  redactions_total: redactionsTotal,
                  counts_by_category: counts,
                  output_file: args.output_file,
                  bytes: Buffer.byteLength(text, 'utf8'),
                  ...(llmFindings !== undefined ? { llm_findings: llmFindings } : {}),
                },
                null,
                2
              ),
            },
          ],
        };
      }

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                ok: true,
                redactions_total: redactionsTotal,
                counts_by_category: counts,
                sanitized_text: text,
                ...(llmFindings !== undefined ? { llm_findings: llmFindings } : {}),
              },
              null,
              2
            ),
          },
        ],
      };
    },
  };
}
