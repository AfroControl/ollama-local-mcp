/**
 * Advanced local-AI workflow tools for ollama-local MCP server (v1.8.0):
 *  - ollama_semantic_search  (incremental local vector search using OLLAMA_EMBED_MODEL)
 *  - ollama_visual_audit     (structured UI/screenshot audit using vision model)
 *  - ollama_generate_tests   (local unit-test generation + optional dry_run:false run/fix loop)
 *  - ollama_release_notes    (git log/diff -> Keep-a-Changelog Markdown notes)
 *
 * Zero external dependencies. All paths respect optional root_dir / OLLAMA_ALLOWED_ROOTS guardrails.
 */

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const DEFAULT_SEMANTIC_EXTENSIONS = new Set([
  '.kt', '.java', '.ts', '.tsx', '.js', '.mjs', '.cjs',
  '.py', '.go', '.rs', '.md', '.xml', '.json', '.yaml',
  '.yml', '.sql', '.sh', '.swift', '.dart', '.c', '.cpp', '.h',
]);

const MAX_SEMANTIC_FILE_BYTES = 512 * 1024;
const CHUNK_LINES = 60;
const CHUNK_OVERLAP = 10;
const CHUNK_MAX_CHARS = 1800;
const EMBED_BATCH_SIZE = 16;

function isWriteEnabled() {
  return process.env.OLLAMA_ALLOW_WRITE === 'true' || process.env.OLLAMA_ALLOW_WRITE === '1';
}

function parseAllowedRoots() {
  const raw = process.env.OLLAMA_ALLOWED_ROOTS || '';
  if (!raw.trim()) return [];
  const parts = raw
    .split(raw.includes(path.delimiter) ? path.delimiter : ',')
    .map((s) => s.trim())
    .filter(Boolean);
  return parts.map((p) => path.resolve(p));
}

async function assertWriteAllowed(targetPath) {
  if (!isWriteEnabled()) {
    throw new Error(
      'Write operations are disabled by default. Set OLLAMA_ALLOW_WRITE=true in your MCP env config to write test files.'
    );
  }
  const allowedRoots = parseAllowedRoots();
  if (allowedRoots.length === 0) return;

  const resolved = path.resolve(targetPath);
  const checkReal = async (p) => {
    try {
      return await fs.realpath(p);
    } catch {
      const parent = path.dirname(p);
      if (parent === p) return p;
      return path.join(await checkReal(parent), path.basename(p));
    }
  };
  const targetReal = await checkReal(resolved);
  for (const root of allowedRoots) {
    let rootReal = root;
    try {
      rootReal = await fs.realpath(root);
    } catch {
      // Keep resolved root.
    }
    if (targetReal === rootReal || targetReal.startsWith(rootReal + path.sep)) {
      return;
    }
  }
  throw new Error(`Access denied: "${targetPath}" is outside OLLAMA_ALLOWED_ROOTS.`);
}

function clipStr(str, max = 80) {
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

export function summarizeAdvancedInput(toolName, args = {}) {
  if (!args || typeof args !== 'object') return undefined;
  switch (toolName) {
    case 'ollama_semantic_search':
      return compactObj({
        root: args.root_dir ? path.basename(args.root_dir) : undefined,
        subdir: args.subdir || undefined,
        query: clipStr(args.query),
        top_k: Number.isInteger(args.top_k) ? args.top_k : 6,
        rebuild: args.rebuild ? true : undefined,
      });
    case 'ollama_visual_audit':
      return compactObj({
        images: Array.isArray(args.image_paths) ? args.image_paths.length : 0,
        focus: clipStr(args.focus),
        output_file: args.output_file ? path.basename(args.output_file) : undefined,
      });
    case 'ollama_generate_tests':
      return compactObj({
        source: args.source_file ? path.basename(args.source_file) : undefined,
        dry_run: args.dry_run === false ? false : true,
        run_after: args.run_after ? true : undefined,
        framework: args.framework || undefined,
      });
    case 'ollama_release_notes':
      return compactObj({
        repo: args.repo_path ? path.basename(args.repo_path) : undefined,
        from_ref: args.from_ref || undefined,
        to_ref: args.to_ref || undefined,
        deep: args.deep ? true : undefined,
        version: args.version || undefined,
      });
    default:
      return undefined;
  }
}

export function buildAdvancedToolSchemas(config = {}) {
  const embedModel = config.DEFAULT_EMBED_MODEL || 'OLLAMA_EMBED_MODEL';
  const visionModel = config.VISION_MODEL || 'OLLAMA_VISION_MODEL';

  return [
  {
    name: 'ollama_semantic_search',
    description:
      `Incremental local semantic code/doc search powered by embeddings (defaults to ${embedModel}). Indexes files by mtime/size outside the repo and returns top-K file:Lstart-Lend matches with snippets.`,
    inputSchema: {
      type: 'object',
      properties: {
        root_dir: {
          type: 'string',
          description: 'Absolute path to the project root directory to index and search.',
        },
        query: {
          type: 'string',
          description: 'Natural-language or concept search query.',
        },
        subdir: {
          type: 'string',
          description: 'Optional relative subdirectory inside root_dir to restrict search results.',
        },
        extensions: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional list of file extensions to index (e.g. [".kt", ".xml"]).',
        },
        top_k: {
          type: 'integer',
          description: 'Number of top matching chunks to return (default: 6, clamped to 1..20).',
        },
        max_files: {
          type: 'integer',
          description: 'Maximum number of files to index (default: 250, clamped to 1..500).',
        },
        max_depth: {
          type: 'integer',
          description: 'Maximum directory recursion depth (default: 8, clamped to 0..12).',
        },
        rebuild: {
          type: 'boolean',
          description: 'Force full re-embedding ignoring cached mtime/size entries (default: false).',
        },
        output_file: {
          type: 'string',
          description: 'Optional absolute path to write full search JSON to disk.',
        },
        model: {
          type: 'string',
          description: 'Optional embedding model override (defaults to OLLAMA_EMBED_MODEL).',
        },
        keep_alive: {
          description: 'Optional model keep-alive duration (e.g. "5m" or 0).',
          oneOf: [{ type: 'string' }, { type: 'number' }],
        },
      },
      required: ['root_dir', 'query'],
      additionalProperties: false,
    },
  },
  {
    name: 'ollama_visual_audit',
    description:
      `Audit 1..4 UI screenshots or previews locally using the vision model (defaults to ${visionModel}) and return structured JSON findings (score, strengths, severity-ranked issues, suggestions).`,
    inputSchema: {
      type: 'object',
      properties: {
        image_paths: {
          type: 'array',
          items: { type: 'string' },
          description: '1..4 image file paths (absolute, or relative to root_dir when provided).',
        },
        root_dir: {
          type: 'string',
          description: 'Optional absolute root directory to confine image reads to.',
        },
        focus: {
          type: 'string',
          description: 'Optional specific focus area or question (e.g. "dark mode contrast on header").',
        },
        criteria: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional audit criteria list.',
        },
        output_file: {
          type: 'string',
          description: 'Optional absolute path to write audit report JSON to disk.',
        },
        model: {
          type: 'string',
          description: 'Optional vision model override (defaults to OLLAMA_VISION_MODEL).',
        },
        think: {
          type: 'boolean',
          description: 'Optional top-level thinking toggle (default: false for fast visual audits).',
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
      required: ['image_paths'],
      additionalProperties: false,
    },
  },
  {
    name: 'ollama_generate_tests',
    description:
      'Generate unit tests locally for a source file (defaults to OLLAMA_VERIFY_MODEL when deep/configured, else OLLAMA_CODE_MODEL). Defaults to dry_run: true; when dry_run: false (requires OLLAMA_ALLOW_WRITE=true), writes output_file and optionally runs tests via ollama_run_and_triage (requires OLLAMA_ALLOW_RUN=true) with up to 2 local fix attempts.',
    inputSchema: {
      type: 'object',
      properties: {
        source_file: {
          type: 'string',
          description: 'Absolute path to the source file to write unit tests for.',
        },
        output_file: {
          type: 'string',
          description: 'Absolute path where the generated test file should be written (required when dry_run: false).',
        },
        reference_test_file: {
          type: 'string',
          description: 'Optional absolute path to an existing test file whose style/framework should be matched.',
        },
        framework: {
          type: 'string',
          description: 'Optional test framework name (auto-inferred from extension if omitted).',
        },
        instructions: {
          type: 'string',
          description: 'Optional extra testing requirements or edge cases to cover.',
        },
        dry_run: {
          type: 'boolean',
          description: 'Preview generated tests without writing to disk (default: true).',
        },
        overwrite: {
          type: 'boolean',
          description: 'Allow overwriting an existing output_file when dry_run: false (default: false).',
        },
        run_after: {
          type: 'boolean',
          description: 'Run tests via ollama_run_and_triage after writing (requires dry_run: false, OLLAMA_ALLOW_RUN=true, and test_command).',
        },
        cwd: {
          type: 'string',
          description: 'Working directory for test_command (defaults to dirname of source_file).',
        },
        test_command: {
          type: 'string',
          description: 'Allowlisted executable to run tests (e.g. "node", "./gradlew", "pytest").',
        },
        test_args: {
          type: 'array',
          items: { type: 'string' },
          description: 'Arguments passed to test_command.',
        },
        max_fix_attempts: {
          type: 'integer',
          description: 'Local fix-and-rerun iterations on test failure (default: 1, clamped to 0..2).',
        },
        deep: {
          type: 'boolean',
          description:
            'Use OLLAMA_VERIFY_MODEL (e.g. 14B) for higher-accuracy test generation (defaults to true when OLLAMA_VERIFY_MODEL is configured).',
        },
        model: {
          type: 'string',
          description: 'Optional Ollama model override (defaults to OLLAMA_VERIFY_MODEL when deep, else OLLAMA_CODE_MODEL).',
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
      required: ['source_file'],
      additionalProperties: false,
    },
  },
  {
    name: 'ollama_release_notes',
    description:
      'Generate structured Keep-a-Changelog Markdown release notes locally from git log and diff --stat (defaults to OLLAMA_CODE_MODEL; deep: true uses OLLAMA_VERIFY_MODEL).',
    inputSchema: {
      type: 'object',
      properties: {
        repo_path: {
          type: 'string',
          description: 'Absolute path to the git repository.',
        },
        from_ref: {
          type: 'string',
          description: 'Optional starting git ref/tag (exclusive).',
        },
        to_ref: {
          type: 'string',
          description: 'Optional ending git ref (default: "HEAD").',
        },
        max_commits: {
          type: 'integer',
          description: 'Maximum commits to include (default: 50, clamped to 1..200).',
        },
        include_uncommitted: {
          type: 'boolean',
          description: 'Include current uncommitted status/diff stat (default: false).',
        },
        version: {
          type: 'string',
          description: 'Optional release version heading (e.g. "v1.8.0").',
        },
        language: {
          type: 'string',
          description: 'Output language (default: "English").',
        },
        deep: {
          type: 'boolean',
          description: 'Use OLLAMA_VERIFY_MODEL for higher-quality synthesis (default: false).',
        },
        output_file: {
          type: 'string',
          description: 'Optional absolute path to write Markdown notes to disk.',
        },
        model: {
          type: 'string',
          description: 'Optional Ollama model override.',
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
      required: ['repo_path'],
      additionalProperties: false,
    },
  },
  ];
}

export const ADVANCED_TOOLS = buildAdvancedToolSchemas();

function getIndexBaseDir() {
  if (process.env.OLLAMA_INDEX_DIR && process.env.OLLAMA_INDEX_DIR.trim()) {
    return path.resolve(process.env.OLLAMA_INDEX_DIR.trim());
  }
  return path.join(os.homedir(), '.cache', 'ollama-local-mcp', 'indexes');
}

async function resolveIndexPath(rootReal, model) {
  const hash = crypto
    .createHash('sha256')
    .update(`${rootReal}|${model}`)
    .digest('hex')
    .slice(0, 16);
  const preferredDir = getIndexBaseDir();
  try {
    await fs.mkdir(preferredDir, { recursive: true });
    return path.join(preferredDir, `${hash}.json`);
  } catch {
    const fallbackDir = path.join(os.tmpdir(), 'ollama-local-mcp-indexes');
    await fs.mkdir(fallbackDir, { recursive: true });
    return path.join(fallbackDir, `${hash}.json`);
  }
}

async function loadIndex(indexPath) {
  try {
    const parsed = JSON.parse(await fs.readFile(indexPath, 'utf8'));
    if (parsed && typeof parsed === 'object' && parsed.files && typeof parsed.files === 'object') {
      return parsed;
    }
  } catch {
    // No existing index.
  }
  return { version: 1, files: {} };
}

async function saveIndexAtomic(indexPath, indexData) {
  await fs.mkdir(path.dirname(indexPath), { recursive: true });
  const tmpPath = `${indexPath}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmpPath, JSON.stringify(indexData), 'utf8');
  await fs.rename(tmpPath, indexPath);
}

function chunkTextByLines(relPath, text) {
  const lines = text.split('\n');
  const chunks = [];
  if (lines.length === 0) return chunks;

  const step = Math.max(1, CHUNK_LINES - CHUNK_OVERLAP);
  for (let startIdx = 0; startIdx < lines.length; startIdx += step) {
    const endIdx = Math.min(lines.length, startIdx + CHUNK_LINES);
    const slice = lines.slice(startIdx, endIdx).join('\n');
    const trimmed = slice.trim();
    if (trimmed) {
      const startLine = startIdx + 1;
      const endLine = endIdx;
      const body =
        trimmed.length > CHUNK_MAX_CHARS ? trimmed.slice(0, CHUNK_MAX_CHARS) : trimmed;
      chunks.push({
        startLine,
        endLine,
        snippet: trimmed.length > 450 ? `${trimmed.slice(0, 447)}...` : trimmed,
        embedText: `File: ${relPath} (L${startLine}-L${endLine})\n${body}`,
      });
    }
    if (endIdx >= lines.length) break;
  }
  return chunks;
}

function cosineSimilarity(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length === 0 || a.length !== b.length) {
    return 0;
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    const av = a[i];
    const bv = b[i];
    dot += av * bv;
    normA += av * av;
    normB += bv * bv;
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

function inferTestFramework(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case '.kt':
    case '.java':
      return 'JUnit';
    case '.js':
    case '.mjs':
    case '.cjs':
      return 'node:test';
    case '.ts':
    case '.tsx':
      return 'Vitest/Jest';
    case '.py':
      return 'pytest';
    case '.go':
      return 'go test';
    case '.rs':
      return 'cargo test';
    default:
      return 'standard unit testing framework';
  }
}

export function createAdvancedHandlers(deps) {
  const {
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
  } = deps;

  const effectiveCodeModel = CODE_MODEL || DEFAULT_MODEL;
  const effectiveVisionModel = VISION_MODEL || DEFAULT_MODEL;
  const effectiveVerifyModel = VERIFY_MODEL || effectiveCodeModel;
  const effectiveDefaultNumCtx =
    Number.isInteger(DEFAULT_NUM_CTX) && DEFAULT_NUM_CTX >= 2048 ? DEFAULT_NUM_CTX : 16384;

  return {
    async ollama_semantic_search(args = {}) {
      if (typeof args.root_dir !== 'string' || !args.root_dir.trim()) {
        throw new Error('Missing required "root_dir" argument.');
      }
      if (typeof args.query !== 'string' || !args.query.trim()) {
        throw new Error('Missing required "query" argument.');
      }

      const rootReal = await fs.realpath(path.resolve(args.root_dir));
      const rootStat = await fs.stat(rootReal);
      if (!rootStat.isDirectory()) {
        throw new Error(`"root_dir" is not a directory: ${args.root_dir}`);
      }

      let subdirPrefix = '';
      if (args.subdir && typeof args.subdir === 'string' && args.subdir.trim()) {
        const subResolved = path.resolve(rootReal, args.subdir.trim());
        if (subResolved !== rootReal && !subResolved.startsWith(rootReal + path.sep)) {
          throw new Error(`Access denied: subdir "${args.subdir}" escapes root_dir.`);
        }
        const subReal = await fs.realpath(subResolved);
        if (subReal !== rootReal && !subReal.startsWith(rootReal + path.sep)) {
          throw new Error(`Access denied: symlink subdir "${args.subdir}" escapes root_dir.`);
        }
        subdirPrefix = path.relative(rootReal, subReal).replace(/\\/g, '/');
        if (subdirPrefix && !subdirPrefix.endsWith('/')) subdirPrefix += '/';
      }

      const model = args.model || DEFAULT_EMBED_MODEL;
      const topK = Math.max(1, Math.min(20, Number.isInteger(args.top_k) ? args.top_k : 6));
      const maxFiles = Math.max(1, Math.min(500, Number.isInteger(args.max_files) ? args.max_files : 250));
      const maxDepth = Math.max(0, Math.min(12, Number.isInteger(args.max_depth) ? args.max_depth : 8));
      const extSet =
        Array.isArray(args.extensions) && args.extensions.length > 0
          ? new Set(
              args.extensions.map((e) => (e.startsWith('.') ? e.toLowerCase() : `.${e.toLowerCase()}`))
            )
          : DEFAULT_SEMANTIC_EXTENSIONS;

      const discovered = [];
      let truncated = false;

      async function walk(dir, depth) {
        if (discovered.length >= maxFiles) {
          truncated = true;
          return;
        }
        const items = await fs.readdir(dir, { withFileTypes: true });
        items.sort((a, b) => a.name.localeCompare(b.name));
        for (const item of items) {
          if (discovered.length >= maxFiles) {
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
            if (!st || st.size === 0 || st.size > MAX_SEMANTIC_FILE_BYTES) continue;
            const rel = path.relative(rootReal, full).replace(/\\/g, '/');
            discovered.push({ full, rel, mtimeMs: st.mtimeMs, size: st.size });
          }
        }
      }

      await walk(rootReal, 0);

      const indexPath = await resolveIndexPath(rootReal, model);
      const indexData = args.rebuild ? { version: 1, model, root: rootReal, files: {} } : await loadIndex(indexPath);
      const activeRels = new Set(discovered.map((d) => d.rel));
      let indexDirty = Boolean(args.rebuild);

      // Prune deleted files
      for (const existingRel of Object.keys(indexData.files)) {
        if (!activeRels.has(existingRel)) {
          delete indexData.files[existingRel];
          indexDirty = true;
        }
      }

      let cachedFiles = 0;
      let reindexedFiles = 0;
      const pendingEmbeds = [];

      for (const entry of discovered) {
        const prev = indexData.files[entry.rel];
        if (!args.rebuild && prev && prev.mtimeMs === entry.mtimeMs && prev.size === entry.size && Array.isArray(prev.chunks)) {
          cachedFiles += 1;
          continue;
        }
        if (await isBinaryBuffer(entry.full).catch(() => true)) continue;
        const text = await fs.readFile(entry.full, 'utf8').catch(() => null);
        if (!text || !text.trim()) continue;

        const chunks = chunkTextByLines(entry.rel, text);
        if (chunks.length === 0) continue;

        indexData.files[entry.rel] = {
          mtimeMs: entry.mtimeMs,
          size: entry.size,
          chunks: [],
        };
        reindexedFiles += 1;
        indexDirty = true;

        for (const ch of chunks) {
          pendingEmbeds.push({ rel: entry.rel, chunk: ch });
        }
      }

      const embedCommon = {};
      if (args.keep_alive !== undefined) embedCommon.keep_alive = args.keep_alive;

      for (let i = 0; i < pendingEmbeds.length; i += EMBED_BATCH_SIZE) {
        const batch = pendingEmbeds.slice(i, i + EMBED_BATCH_SIZE);
        const body = {
          model,
          input: batch.map((b) => b.chunk.embedText),
          ...embedCommon,
        };
        const res = await runEmbedRaw(body, 'ollama_semantic_search');
        const vectors = Array.isArray(res?.embeddings) ? res.embeddings : [];
        for (let j = 0; j < batch.length; j += 1) {
          if (!Array.isArray(vectors[j])) continue;
          indexData.files[batch[j].rel].chunks.push({
            startLine: batch[j].chunk.startLine,
            endLine: batch[j].chunk.endLine,
            snippet: batch[j].chunk.snippet,
            vector: vectors[j],
          });
        }
      }

      if (indexDirty) {
        indexData.version = 1;
        indexData.model = model;
        indexData.root = rootReal;
        await saveIndexAtomic(indexPath, indexData);
      }

      const queryRes = await runEmbedRaw(
        {
          model,
          input: args.query,
          ...embedCommon,
        },
        'ollama_semantic_search'
      );
      const queryVec = Array.isArray(queryRes?.embeddings?.[0]) ? queryRes.embeddings[0] : [];

      const scored = [];
      let totalChunks = 0;
      for (const [rel, fileObj] of Object.entries(indexData.files)) {
        const chunks = Array.isArray(fileObj?.chunks) ? fileObj.chunks : [];
        totalChunks += chunks.length;
        if (subdirPrefix && !rel.startsWith(subdirPrefix)) continue;
        for (const ch of chunks) {
          const sim = cosineSimilarity(queryVec, ch.vector);
          scored.push({
            file: rel,
            lines: `L${ch.startLine}-L${ch.endLine}`,
            score: Number(sim.toFixed(4)),
            snippet: ch.snippet,
          });
        }
      }

      scored.sort((a, b) => b.score - a.score);
      const results = scored.slice(0, topK);

      const payload = {
        root_dir: rootReal,
        model,
        indexed_files: Object.keys(indexData.files).length,
        cached_files: cachedFiles,
        reindexed_files: reindexedFiles,
        total_chunks: totalChunks,
        truncated,
        results,
      };

      if (args.output_file) {
        await fs.mkdir(path.dirname(args.output_file), { recursive: true });
        await fs.writeFile(args.output_file, JSON.stringify(payload, null, 2), 'utf8');
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  ok: true,
                  model,
                  results_count: results.length,
                  cached_files: cachedFiles,
                  reindexed_files: reindexedFiles,
                  output_file: args.output_file,
                },
                null,
                2
              ),
            },
          ],
        };
      }

      return {
        content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
      };
    },

    async ollama_visual_audit(args = {}) {
      if (!Array.isArray(args.image_paths) || args.image_paths.length === 0) {
        throw new Error('"image_paths" must be a non-empty array of 1..4 image paths.');
      }
      if (args.image_paths.length > 4) {
        throw new Error('"image_paths" exceeds maximum limit of 4 images per audit.');
      }

      let rootReal = null;
      if (args.root_dir) {
        rootReal = await fs.realpath(path.resolve(args.root_dir));
      }

      const resolvedImages = [];
      for (const p of args.image_paths) {
        if (typeof p !== 'string' || !p.trim()) {
          throw new Error(`Invalid image path: ${JSON.stringify(p)}`);
        }
        const candidate = rootReal ? path.resolve(rootReal, p) : path.resolve(p);
        if (rootReal && candidate !== rootReal && !candidate.startsWith(rootReal + path.sep)) {
          throw new Error(`Access denied: image "${p}" escapes root_dir.`);
        }
        const real = await fs.realpath(candidate);
        if (rootReal && real !== rootReal && !real.startsWith(rootReal + path.sep)) {
          throw new Error(`Access denied: symlink image "${p}" escapes root_dir.`);
        }
        resolvedImages.push(real);
      }

      const images = await loadImagesBase64(resolvedImages);
      const model = args.model || effectiveVisionModel;
      const think = typeof args.think === 'boolean' ? args.think : false;
      const criteria =
        Array.isArray(args.criteria) && args.criteria.length > 0
          ? args.criteria
          : [
              'visual_hierarchy',
              'contrast_readability',
              'spacing_alignment',
              'clipping_overlap',
              'visual_density',
            ];

      const schema = {
        type: 'object',
        properties: {
          overall_score: { type: 'integer', minimum: 1, maximum: 10 },
          summary: { type: 'string' },
          strengths: { type: 'array', items: { type: 'string' } },
          issues: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                severity: { type: 'string', enum: ['high', 'medium', 'low'] },
                category: { type: 'string' },
                area: { type: 'string' },
                description: { type: 'string' },
                suggestion: { type: 'string' },
              },
              required: ['severity', 'category', 'area', 'description', 'suggestion'],
              additionalProperties: false,
            },
          },
        },
        required: ['overall_score', 'summary', 'strengths', 'issues'],
        additionalProperties: false,
      };

      const promptParts = [
        'Audit the attached UI screenshot(s) or visual artifact(s) and return a structured JSON report.',
        `Evaluate these criteria: ${criteria.join(', ')}.`,
        args.focus ? `Specific focus: ${args.focus}` : '',
        'Be objective, concise, and cite concrete visual regions.',
      ].filter(Boolean);

      const options = buildOptions({
        ...args,
        num_ctx: typeof args.num_ctx === 'number' ? args.num_ctx : effectiveDefaultNumCtx,
        temperature: typeof args.temperature === 'number' ? args.temperature : 0.1,
        repeat_penalty: 1.15,
        ...(think === false && typeof args.max_tokens !== 'number' ? { max_tokens: 1024 } : {}),
      });

      const body = {
        model,
        system: 'You are a concise, strict UI/UX visual auditor. Follow the JSON schema strictly.',
        prompt: promptParts.join('\n\n'),
        images,
        format: schema,
        stream: false,
      };
      if (options) body.options = options;
      applyCommonTopLevel(body, { ...args, think });

      const data = await runGenerateRaw(body, 'ollama_visual_audit');
      const cleaned = stripMarkdownCodeFences(data.response ?? '');
      const check = validateJsonString(cleaned);
      const report = check.valid ? check.parsed : { parse_warning: true, raw_output: cleaned };

      if (args.output_file) {
        await fs.mkdir(path.dirname(args.output_file), { recursive: true });
        await fs.writeFile(args.output_file, JSON.stringify(report, null, 2), 'utf8');
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  ok: check.valid,
                  model,
                  overall_score: report.overall_score,
                  issues_count: Array.isArray(report.issues) ? report.issues.length : 0,
                  output_file: args.output_file,
                },
                null,
                2
              ),
            },
          ],
        };
      }

      return {
        content: [{ type: 'text', text: JSON.stringify(report, null, 2) }],
      };
    },

    async ollama_generate_tests(args = {}) {
      if (typeof args.source_file !== 'string' || !args.source_file.trim()) {
        throw new Error('Missing required "source_file" argument.');
      }
      const dryRun = args.dry_run !== false;
      if (!dryRun) {
        if (typeof args.output_file !== 'string' || !args.output_file.trim()) {
          throw new Error('"output_file" is required when dry_run is false.');
        }
        await assertWriteAllowed(args.output_file);
        if (!args.overwrite) {
          const exists = await fs.access(args.output_file).then(() => true).catch(() => false);
          if (exists) {
            throw new Error(
              `Refusing to overwrite existing "${args.output_file}". Pass overwrite: true if intended.`
            );
          }
        }
      }
      if (args.run_after) {
        if (dryRun) {
          throw new Error('"run_after: true" requires "dry_run: false".');
        }
        if (typeof args.test_command !== 'string' || !args.test_command.trim()) {
          throw new Error('"test_command" is required when run_after is true.');
        }
      }

      const sourceReal = await fs.realpath(path.resolve(args.source_file));
      const sourceText = await fs.readFile(sourceReal, 'utf8');
      let refText = '';
      if (args.reference_test_file) {
        const refReal = await fs.realpath(path.resolve(args.reference_test_file));
        refText = await fs.readFile(refReal, 'utf8');
      }

      const effectiveNumCtx = typeof args.num_ctx === 'number' ? args.num_ctx : effectiveDefaultNumCtx;
      const safeMaxChars = Math.max(6000, Math.floor(effectiveNumCtx * 1.25));
      const framework = args.framework || inferTestFramework(sourceReal);
      const useDeep = typeof args.deep === 'boolean' ? args.deep : Boolean(VERIFY_MODEL);
      const model = args.model || (useDeep ? effectiveVerifyModel : effectiveCodeModel);
      const options = buildOptions({
        ...args,
        num_ctx: effectiveNumCtx,
        temperature: typeof args.temperature === 'number' ? args.temperature : 0.1,
        repeat_penalty: 1.1,
      });

      const importHint =
        args.output_file && path.dirname(path.resolve(args.output_file))
          ? `Relative import path from test file to source file: ${path
              .relative(path.dirname(path.resolve(args.output_file)), sourceReal)
              .replace(/\\/g, '/')}`
          : '';

      const buildGenBody = (limit) => {
        const sourcePart = capToolOutput(sourceText, Math.floor(limit * (refText ? 0.65 : 0.9)));
        const refPart = refText ? capToolOutput(refText, Math.floor(limit * 0.3)) : '';
        const promptParts = [
          `Write complete, runnable unit tests using ${framework} for the source file below.`,
          importHint,
          args.instructions ? `Additional instructions:\n${args.instructions}` : '',
          `Source file (${path.basename(sourceReal)}):\n---\n${sourcePart}\n---`,
          refPart ? `Reference test style:\n---\n${refPart}\n---` : '',
          'Return ONLY raw test source code with no markdown fences or explanation.',
        ].filter(Boolean);
        const b = {
          model,
          system:
            'You are a precise unit test generator. Output ONLY valid, complete, runnable test code with zero commentary or markdown fences.',
          prompt: promptParts.join('\n\n'),
          stream: false,
        };
        if (options) b.options = options;
        applyCommonTopLevel(b, args);
        return b;
      };

      const genData = await runGenerateWithContextRetry(buildGenBody, safeMaxChars, 'ollama_generate_tests');
      let testCode = `${stripMarkdownCodeFences(genData.response ?? '').trim()}\n`;

      if (dryRun) {
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  dry_run: true,
                  model,
                  deep: useDeep,
                  framework,
                  source_file: sourceReal,
                  ...(args.output_file ? { output_file: args.output_file } : {}),
                  lines: testCode.split('\n').length,
                  bytes: Buffer.byteLength(testCode, 'utf8'),
                  test_code: testCode,
                },
                null,
                2
              ),
            },
          ],
        };
      }

      const outPath = path.resolve(args.output_file);
      await fs.mkdir(path.dirname(outPath), { recursive: true });
      await fs.writeFile(outPath, testCode, 'utf8');

      if (!args.run_after) {
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  ok: true,
                  dry_run: false,
                  model,
                  deep: useDeep,
                  framework,
                  output_file: outPath,
                  lines: testCode.split('\n').length,
                  bytes: Buffer.byteLength(testCode, 'utf8'),
                },
                null,
                2
              ),
            },
          ],
        };
      }

      const cwd = args.cwd ? path.resolve(args.cwd) : path.dirname(sourceReal);
      const maxFixes = Math.max(
        0,
        Math.min(2, Number.isInteger(args.max_fix_attempts) ? args.max_fix_attempts : 1)
      );

      let attempts = 0;
      let lastRun = null;

      while (attempts <= maxFixes) {
        attempts += 1;
        const runRes = await qaHandlers.ollama_run_and_triage({
          cwd,
          command: args.test_command,
          args: Array.isArray(args.test_args) ? args.test_args : [],
          think: args.think,
          num_ctx: args.num_ctx,
          keep_alive: args.keep_alive,
        });
        try {
          lastRun = JSON.parse(runRes.content[0].text);
        } catch {
          lastRun = { ok: false, raw: runRes.content?.[0]?.text || '' };
        }
        if (lastRun.ok === true) {
          break;
        }
        if (attempts > maxFixes) {
          break;
        }
        const errorContext = JSON.stringify(lastRun, null, 2).slice(0, 6000);
        const buildFixBody = (limit) => {
          const b = {
            model,
            system:
              'You are a precise unit test fixer. Return ONLY the complete corrected test file with zero commentary or markdown fences.',
            prompt: [
              `Fix the failing ${framework} test file below so it passes against the source file.`,
              importHint,
              `Failure report:\n${errorContext}`,
              `Source file (${path.basename(sourceReal)}):\n---\n${capToolOutput(sourceText, Math.floor(limit * 0.45))}\n---`,
              `Current test file:\n---\n${capToolOutput(testCode, Math.floor(limit * 0.45))}\n---`,
            ]
              .filter(Boolean)
              .join('\n\n'),
            stream: false,
          };
          if (options) b.options = options;
          applyCommonTopLevel(b, args);
          return b;
        };
        const fixData = await runGenerateWithContextRetry(buildFixBody, safeMaxChars, 'ollama_generate_tests');
        testCode = `${stripMarkdownCodeFences(fixData.response ?? '').trim()}\n`;
        await fs.writeFile(outPath, testCode, 'utf8');
      }

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                ok: Boolean(lastRun?.ok),
                dry_run: false,
                model,
                deep: useDeep,
                framework,
                output_file: outPath,
                attempts,
                test_run: lastRun,
              },
              null,
              2
            ),
          },
        ],
      };
    },

    async ollama_release_notes(args = {}) {
      if (typeof args.repo_path !== 'string' || !args.repo_path.trim()) {
        throw new Error('Missing required "repo_path" argument.');
      }
      const repoPath = args.repo_path;
      const maxCommits = Math.max(
        1,
        Math.min(200, Number.isInteger(args.max_commits) ? args.max_commits : 50)
      );
      const toRef = typeof args.to_ref === 'string' && args.to_ref.trim() ? args.to_ref.trim() : 'HEAD';
      const range = args.from_ref && typeof args.from_ref === 'string' && args.from_ref.trim()
        ? `${args.from_ref.trim()}..${toRef}`
        : toRef;
      const execOpts = { maxBuffer: 10 * 1024 * 1024 };

      const { stdout: rawLog } = await execFileAsync(
        'git',
        ['-C', repoPath, 'log', range, '--no-merges', `-n`, String(maxCommits), '--pretty=format:%h | %as | %s'],
        execOpts
      );

      let diffStat = '';
      if (args.from_ref && typeof args.from_ref === 'string' && args.from_ref.trim()) {
        const res = await execFileAsync('git', ['-C', repoPath, 'diff', '--stat', range], execOpts).catch(() => ({ stdout: '' }));
        diffStat = res.stdout || '';
      }

      let uncommittedBlock = '';
      if (args.include_uncommitted) {
        const [{ stdout: statusOut }, { stdout: uDiffStat }] = await Promise.all([
          execFileAsync('git', ['-C', repoPath, 'status', '--short'], execOpts),
          execFileAsync('git', ['-C', repoPath, 'diff', '--stat'], execOpts),
        ]);
        if (statusOut.trim() || uDiffStat.trim()) {
          uncommittedBlock = `Uncommitted status:\n${statusOut.trim()}\n\nUncommitted diff stat:\n${uDiffStat.trim()}`;
        }
      }

      if (!rawLog.trim() && !uncommittedBlock.trim()) {
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                { empty: true, message: 'No commits or changes found in the specified range.' },
                null,
                2
              ),
            },
          ],
        };
      }

      const effectiveNumCtx = typeof args.num_ctx === 'number' ? args.num_ctx : effectiveDefaultNumCtx;
      const safeMaxChars = Math.max(6000, Math.floor(effectiveNumCtx * 1.25));
      const model = args.model || (args.deep ? effectiveVerifyModel : effectiveCodeModel);
      const language = typeof args.language === 'string' && args.language.trim() ? args.language.trim() : 'English';
      const versionHeader =
        typeof args.version === 'string' && args.version.trim()
          ? `Use heading "## ${args.version.trim()}".`
          : 'Use an appropriate "## Release Notes" heading.';

      const options = buildOptions({
        ...args,
        num_ctx: effectiveNumCtx,
        temperature: typeof args.temperature === 'number' ? args.temperature : 0.1,
        repeat_penalty: 1.15,
      });

      const buildBody = (limit) => {
        const logPart = capToolOutput(rawLog.trim(), Math.floor(limit * 0.65));
        const statPart = diffStat ? capToolOutput(diffStat.trim(), 2000) : '';
        const uncommPart = uncommittedBlock ? capToolOutput(uncommittedBlock, 2000) : '';
        const promptParts = [
          `Write concise Keep-a-Changelog Markdown release notes in ${language}.`,
          versionHeader,
          'Group items ONLY into applicable sections: Added, Changed, Fixed, Breaking/Security. Avoid filler and do not invent changes not supported by the git data.',
          logPart ? `Commits:\n${logPart}` : '',
          statPart ? `Diff stat:\n${statPart}` : '',
          uncommPart,
        ].filter(Boolean);
        const b = {
          model,
          system: 'You are a concise release notes writer. Output ONLY clean Markdown release notes with no preamble.',
          prompt: promptParts.join('\n\n'),
          stream: false,
        };
        if (options) b.options = options;
        applyCommonTopLevel(b, args);
        return b;
      };

      const data = await runGenerateWithContextRetry(buildBody, safeMaxChars, 'ollama_release_notes');
      const markdown = `${(data.response ?? '').trim()}\n`;
      const commitCount = rawLog.trim() ? rawLog.trim().split('\n').length : 0;

      if (args.output_file) {
        await fs.mkdir(path.dirname(args.output_file), { recursive: true });
        await fs.writeFile(args.output_file, markdown, 'utf8');
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  ok: true,
                  model,
                  commits: commitCount,
                  output_file: args.output_file,
                  bytes: Buffer.byteLength(markdown, 'utf8'),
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
            text: JSON.stringify({ ok: true, model, commits: commitCount, markdown }, null, 2),
          },
        ],
      };
    },
  };
}
