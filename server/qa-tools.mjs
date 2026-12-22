/**
 * QA, surgical extraction, and safe verification-triage tools for ollama-local MCP server (v1.8.0):
 *  - ollama_run_and_triage  (allowlisted execFile build/test/lint runner + auto log triage on failure)
 *  - ollama_extract         (line-cited Q&A extraction over large files without bloating cloud context)
 *  - ollama_review_changes  (pre-commit/PR git diff audit: 0-token checks + optional local LLM review)
 *
 * Security model:
 *  - ollama_run_and_triage is DISABLED unless OLLAMA_ALLOW_RUN=true (or 1).
 *  - When OLLAMA_ALLOWED_ROOTS is set, cwd must resolve inside one of those roots.
 *  - Strict executable allowlist (no shell, execFile only); dangerous eval/install/publish flags blocked.
 */

import fs from 'node:fs/promises';
import path from 'node:path';

const BASE_ALLOWED_COMMANDS = new Set([
  './gradlew', 'gradlew', './gradlew.bat',
  './mvnw', 'mvnw', 'mvn',
  'npm', 'npx', 'pnpm', 'yarn',
  'node',
  'pytest', 'python', 'python3', 'ruff', 'flake8', 'mypy',
  'cargo', 'go', 'flutter', 'dart', 'ktlint', 'eslint', 'tsc', 'swift', 'dotnet',
]);

const SAFE_PYTHON_MODULES = new Set([
  'pytest', 'unittest', 'py_compile', 'mypy', 'flake8', 'ruff', 'compileall',
]);

const BLOCKED_NODE_FLAGS = new Set([
  '-e', '--eval', '-p', '--print', '-r', '--require', '--import',
]);

const BLOCKED_PKG_SUBCOMMANDS = new Set([
  'publish', 'login', 'adduser', 'token', 'config', 'exec', 'dlx', 'init',
  'install', 'i', 'add', 'remove', 'rm', 'uninstall',
]);

function isRunEnabled() {
  return process.env.OLLAMA_ALLOW_RUN === 'true' || process.env.OLLAMA_ALLOW_RUN === '1';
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

function getAllowedCommands() {
  const allowed = new Set(BASE_ALLOWED_COMMANDS);
  const extra = process.env.OLLAMA_EXTRA_COMMANDS || '';
  for (const item of extra.split(',')) {
    const trimmed = item.trim();
    if (trimmed && !trimmed.includes('/') && !trimmed.includes('\\')) {
      allowed.add(trimmed);
    }
  }
  return allowed;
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

export function summarizeQaInput(toolName, args = {}) {
  if (!args || typeof args !== 'object') return undefined;
  switch (toolName) {
    case 'ollama_run_and_triage':
      return compactObj({
        cwd: args.cwd ? path.basename(args.cwd) : undefined,
        cmd: args.command,
        args: Array.isArray(args.args) && args.args.length ? clipStr(args.args.join(' '), 60) : undefined,
        timeout_sec: Number.isInteger(args.timeout_sec) ? args.timeout_sec : 180,
      });
    case 'ollama_extract':
      return compactObj({
        files: Array.isArray(args.files) ? args.files.length : 0,
        question: clipStr(args.question),
        output_file: args.output_file ? path.basename(args.output_file) : undefined,
      });
    case 'ollama_review_changes':
      return compactObj({
        repo: args.repo_path ? path.basename(args.repo_path) : undefined,
        staged: args.staged ? true : undefined,
        base_ref: args.base_ref || undefined,
        llm_review: args.include_llm_review === false ? false : true,
        deep: args.deep ? true : undefined,
        output_file: args.output_file ? path.basename(args.output_file) : undefined,
      });
    default:
      return undefined;
  }
}

export const QA_TOOLS = [
  {
    name: 'ollama_run_and_triage',
    description:
      'Safely execute an allowlisted build/test/lint command via execFile (no shell) inside cwd. Returns compact status at 0 LLM tokens when exit code is 0; on failure, automatically triages the log locally with Ollama into structured JSON. Requires OLLAMA_ALLOW_RUN=true.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: {
          type: 'string',
          description: 'Absolute path to the working directory.',
        },
        command: {
          type: 'string',
          description: 'Allowlisted executable (e.g. "./gradlew", "npm", "node", "pytest", "cargo", "go", "eslint", "tsc").',
        },
        args: {
          type: 'array',
          items: { type: 'string' },
          description: 'Explicit argument array passed to execFile (no shell interpolation).',
        },
        timeout_sec: {
          type: 'integer',
          description: 'Timeout in seconds (default: 180, or 360 for heavy release/build tasks; clamped to 5..900).',
        },
        deep: {
          type: 'boolean',
          description: 'Use OLLAMA_VERIFY_MODEL for deeper triage of complex build/test failures (default: false).',
        },
        focus: {
          type: 'string',
          description: 'Optional hint for local error triage when the command fails.',
        },
        save_raw_log: {
          type: 'string',
          description: 'Optional absolute path to save full raw stdout+stderr output.',
        },
        max_chars: {
          type: 'integer',
          description: 'Maximum trimmed log characters sent to Ollama on failure (default: 40000).',
        },
        model: {
          type: 'string',
          description: 'Optional Ollama model tag for failure triage.',
        },
        think: {
          type: 'boolean',
          description: 'Optional top-level thinking toggle for failure triage.',
        },
        num_ctx: {
          type: 'integer',
          description: 'Optional context window size for failure triage.',
        },
        keep_alive: {
          description: 'Optional model keep-alive duration (e.g. "5m" or 0).',
          oneOf: [{ type: 'string' }, { type: 'number' }],
        },
      },
      required: ['cwd', 'command'],
      additionalProperties: false,
    },
  },
  {
    name: 'ollama_extract',
    description:
      'Perform surgical question-answering and line-cited excerpt extraction over 1..10 large local files using Ollama, keeping full file contents out of cloud context.',
    inputSchema: {
      type: 'object',
      properties: {
        question: {
          type: 'string',
          description: 'Specific question or detail to extract from the files.',
        },
        files: {
          type: 'array',
          items: { type: 'string' },
          description: '1..10 file paths (absolute, or relative to root_dir when root_dir is provided).',
        },
        root_dir: {
          type: 'string',
          description: 'Optional absolute root directory to strictly confine file reads to.',
        },
        max_chars_per_file: {
          type: 'integer',
          description: 'Maximum numbered characters sent per file after smart trimming (default: 24000, clamped to 1000..60000).',
        },
        output_file: {
          type: 'string',
          description: 'Optional absolute path to save the extraction JSON to disk.',
        },
        bypass_cache: {
          type: 'boolean',
          description: 'Skip in-memory extraction cache for unchanged files (default: false).',
        },
        deep: {
          type: 'boolean',
          description: 'Use OLLAMA_VERIFY_MODEL (e.g. 14B) for complex multi-file architectural extraction (default: false).',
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
      required: ['question', 'files'],
      additionalProperties: false,
    },
  },
  {
    name: 'ollama_review_changes',
    description:
      'Pre-commit / pre-PR audit over git diff combining 0-token deterministic checks (debug prints, TODO/FIXME, potential secrets/home paths) with an optional fast local Ollama risk review.',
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
        include_llm_review: {
          type: 'boolean',
          description:
            'Also run a structured local Ollama risk review over the diff (default: true). When OLLAMA_ENFORCE_LLM_REVIEW=true, false is overridden on staged, high-severity, or substantial diffs.',
        },
        deep: {
          type: 'boolean',
          description:
            'Use OLLAMA_VERIFY_MODEL (e.g. 14B) for a deeper local risk review. When omitted and OLLAMA_VERIFY_MODEL is configured, auto-scales to it for staged diffs, high-severity deterministic findings, or large diffs (>= OLLAMA_AUTO_DEEP_MIN_LINES lines or >= OLLAMA_AUTO_DEEP_MIN_FILES files).',
        },
        max_chars: {
          type: 'integer',
          description: 'Maximum diff characters sent to Ollama (default: 28000).',
        },
        output_file: {
          type: 'string',
          description: 'Optional absolute path to save the review report JSON to disk.',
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
      required: ['repo_path'],
      additionalProperties: false,
    },
  },
];

async function assertRunAllowed(cwdReal) {
  if (!isRunEnabled()) {
    throw new Error(
      'Command execution is disabled by default. Set OLLAMA_ALLOW_RUN=true in your MCP env config to enable ollama_run_and_triage.'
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
    if (cwdReal === resolvedAr || cwdReal.startsWith(resolvedAr + path.sep)) {
      return;
    }
  }
  throw new Error('Access denied: cwd is outside OLLAMA_ALLOWED_ROOTS');
}

async function validateAndResolveCommand(cwdReal, command, rawArgs) {
  if (typeof command !== 'string' || !command.trim()) {
    throw new Error('Missing required "command" argument.');
  }
  const cmd = command.trim();
  if (cmd.includes('\0')) throw new Error('Invalid command: contains NUL byte.');

  const args = Array.isArray(rawArgs) ? rawArgs : [];
  for (const a of args) {
    if (typeof a !== 'string' || a.includes('\0')) {
      throw new Error('All items in "args" must be strings without NUL bytes.');
    }
  }

  const allowed = getAllowedCommands();
  let resolvedCmd = cmd;

  if (cmd === './gradlew' || cmd === './gradlew.bat' || cmd === './mvnw') {
    if (!allowed.has(cmd)) {
      throw new Error(`Command "${cmd}" is not in the allowed command list.`);
    }
    const candidate = path.resolve(cwdReal, cmd);
    const real = await fs.realpath(candidate).catch(() => {
      throw new Error(`Wrapper executable not found inside cwd: ${cmd}`);
    });
    if (real !== cwdReal && !real.startsWith(cwdReal + path.sep)) {
      throw new Error(`Access denied: wrapper "${cmd}" escapes cwd.`);
    }
    resolvedCmd = real;
  } else {
    if (cmd.includes('/') || cmd.includes('\\')) {
      throw new Error(`Command "${cmd}" must be a bare allowlisted name (or ./gradlew / ./mvnw).`);
    }
    if (!allowed.has(cmd)) {
      throw new Error(
        `Command "${cmd}" is not allowed. Allowed commands: ${Array.from(allowed).sort().join(', ')}`
      );
    }
  }

  // Runtime-specific flag hardening
  if (cmd === 'node') {
    for (const a of args) {
      if (BLOCKED_NODE_FLAGS.has(a) || a.startsWith('--eval=') || a.startsWith('--print=')) {
        throw new Error(`Flag "${a}" is blocked for "node" in ollama_run_and_triage.`);
      }
    }
    const hasSafeFlag = args.some((a) => a === '--check' || a === '--test' || a === '--version' || a === '-v');
    const firstNonFlag = args.find((a) => !a.startsWith('-'));
    if (!hasSafeFlag && firstNonFlag) {
      if (path.isAbsolute(firstNonFlag)) {
        const real = await fs.realpath(firstNonFlag).catch(() => null);
        if (!real || (real !== cwdReal && !real.startsWith(cwdReal + path.sep))) {
          throw new Error(`Access denied: node script "${firstNonFlag}" is outside cwd.`);
        }
      } else {
        const resolved = path.resolve(cwdReal, firstNonFlag);
        if (resolved !== cwdReal && !resolved.startsWith(cwdReal + path.sep)) {
          throw new Error(`Access denied: node script "${firstNonFlag}" escapes cwd.`);
        }
      }
    }
  } else if (cmd === 'python' || cmd === 'python3') {
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i];
      if (a === '-c' || a === '-i' || a.startsWith('-c')) {
        throw new Error(`Flag "${a}" is blocked for "${cmd}" in ollama_run_and_triage.`);
      }
      if (a === '-m') {
        const mod = args[i + 1];
        if (!mod || !SAFE_PYTHON_MODULES.has(mod)) {
          throw new Error(`Python module "${mod || '(missing)'}" is not in the safe allowlist (${Array.from(SAFE_PYTHON_MODULES).join(', ')}).`);
        }
      }
    }
  } else if (cmd === 'npm' || cmd === 'pnpm' || cmd === 'yarn') {
    const sub = args.find((a) => !a.startsWith('-'));
    if (sub && BLOCKED_PKG_SUBCOMMANDS.has(sub.toLowerCase())) {
      throw new Error(`Subcommand "${cmd} ${sub}" is blocked in ollama_run_and_triage.`);
    }
  }

  return { resolvedCmd, cmdArgs: args };
}

function smartTrimNumberedFile(content, question, maxChars) {
  const lines = content.split('\n');
  const numbered = lines.map((l, i) => `L${i + 1}: ${l}`).join('\n');
  if (numbered.length <= maxChars) return numbered;

  const headBudget = Math.floor(maxChars * 0.25);
  const tailBudget = Math.floor(maxChars * 0.25);
  const midHeader = `\n... [middle truncated; original numbered length: ${numbered.length} chars] ...`;
  const matchHeader = '\n[lines matching question keywords]\n';
  const tailHeader = '\n... [tail of file] ...\n';
  const overhead = midHeader.length + matchHeader.length + tailHeader.length + 16;
  const midBudget = Math.max(0, maxChars - headBudget - tailBudget - overhead);

  const head = numbered.slice(0, headBudget);
  const tail = numbered.slice(numbered.length - tailBudget);
  const middle = numbered.slice(headBudget, numbered.length - tailBudget);

  const stopWords = new Set([
    'the', 'and', 'for', 'with', 'that', 'this', 'from', 'where', 'what', 'which', 'how',
    'file', 'files', 'line', 'lines', 'code', 'value', 'show', 'list', 'find', 'set',
    'exact', 'number', 'numbers',
    'que', 'con', 'para', 'por', 'los', 'las', 'una', 'uno', 'donde', 'como', 'cual', 'esta', 'este',
    'archivo', 'archivos', 'linea', 'lineas', 'numero', 'numeros', 'muestra', 'indica', 'lista', 'busca', 'tiene', 'exactos',
  ]);
  const keywords = Array.from(
    new Set(
      String(question || '')
        .toLowerCase()
        .split(/[^a-z0-9_]+/)
        .filter((w) => w.length >= 3 && !stopWords.has(w))
    )
  );

  const matched = [];
  if (keywords.length > 0 && midBudget > 0) {
    const scored = [];
    const midLines = middle.split('\n');
    for (let idx = 0; idx < midLines.length; idx += 1) {
      const line = midLines[idx];
      const lower = line.toLowerCase();
      let score = 0;
      for (const kw of keywords) {
        if (lower.includes(kw)) {
          score += kw.includes('_') ? 4 : kw.length >= 6 ? 2 : 1;
        }
      }
      if (score > 0) scored.push({ idx, line, score });
    }
    scored.sort((a, b) => (b.score - a.score) || (a.idx - b.idx));
    const chosen = [];
    let used = 0;
    for (const item of scored) {
      const nextLen = item.line.length + 1;
      if (used + nextLen > midBudget) break;
      chosen.push(item);
      used += nextLen;
    }
    chosen.sort((a, b) => a.idx - b.idx);
    for (const item of chosen) matched.push(item.line);
  }

  const parts = [head, midHeader];
  if (matched.length > 0) {
    parts.push(`${matchHeader}${matched.join('\n')}`);
  }
  parts.push(`${tailHeader}${tail}`);
  let result = parts.join('\n');
  if (result.length > maxChars) {
    if (matched.length > 0) {
      const matchedBlock = `${matchHeader}${matched.join('\n')}`;
      const remain = Math.max(0, maxChars - matchedBlock.length - midHeader.length - tailHeader.length - 8);
      const half = Math.floor(remain / 2);
      result = [head.slice(0, half), midHeader, matchedBlock, tailHeader, tail.slice(tail.length - half)].join('\n');
    }
    if (result.length > maxChars) {
      result = result.slice(0, maxChars);
    }
  }
  return result;
}

function scanDiffDeterministically(rawDiff, maxFindings = 40) {
  const findings = [];
  let currentFile = 'unknown';
  let newLineNum = 0;

  const secretRegexes = [
    /\bAIza[0-9A-Za-z_-]{30,}\b/,
    /\bsk-(?:proj-|ant-)?[0-9A-Za-z_-]{20,}\b/,
    /\bgh[pousr]_[0-9A-Za-z]{20,}\b/,
    /\bAKIA[0-9A-Z]{16}\b/,
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
    /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}/,
    /\/(?:home|Users)\/(?!\[USER\])[^/\s'"`:;,)\]}]+\//,
  ];
  const debugRegex = /\b(?:console\.log|Log\.[dv]|println|debugger)\b/;
  const todoRegex = /\b(?:TODO|FIXME|HACK|XXX)\b/;

  for (const line of rawDiff.split('\n')) {
    if (findings.length >= maxFindings) break;
    if (line.startsWith('+++ b/')) {
      currentFile = line.slice(6).trim();
      continue;
    }
    if (line.startsWith('@@')) {
      const m = line.match(/\+(\d+)(?:,\d+)?/);
      if (m) newLineNum = Number.parseInt(m[1], 10);
      continue;
    }
    if (line.startsWith('+') && !line.startsWith('+++')) {
      const content = line.slice(1);
      const lineNo = newLineNum;
      newLineNum += 1;

      if (secretRegexes.some((re) => re.test(content))) {
        findings.push({
          type: 'potential_secret',
          severity: 'high',
          file: currentFile,
          line: lineNo,
          snippet: content.trim().slice(0, 120),
        });
      } else if (debugRegex.test(content)) {
        findings.push({
          type: 'debug_print',
          severity: 'low',
          file: currentFile,
          line: lineNo,
          snippet: content.trim().slice(0, 120),
        });
      } else if (todoRegex.test(content)) {
        findings.push({
          type: 'todo_fixme',
          severity: 'info',
          file: currentFile,
          line: lineNo,
          snippet: content.trim().slice(0, 120),
        });
      }
    } else if (!line.startsWith('-') && !line.startsWith('\\') && newLineNum > 0) {
      newLineNum += 1;
    }
  }

  return findings;
}

function countDiffMetrics(rawDiff) {
  let changedFiles = 0;
  let changedLines = 0;
  for (const line of String(rawDiff || '').split('\n')) {
    if (line.startsWith('diff --git ')) {
      changedFiles += 1;
    } else if (
      (line.startsWith('+') && !line.startsWith('+++')) ||
      (line.startsWith('-') && !line.startsWith('---'))
    ) {
      changedLines += 1;
    }
  }
  return { changedFiles, changedLines };
}

async function resolveNearestExistingDir(targetPath) {
  let dir = path.dirname(path.resolve(targetPath));
  const allowedRoots = parseAllowedRoots();
  for (let i = 0; i < 12; i += 1) {
    try {
      const st = await fs.stat(dir);
      if (st.isDirectory()) {
        if (allowedRoots.length > 0) {
          const dirReal = await fs.realpath(dir).catch(() => dir);
          const inAllowed = allowedRoots.some((ar) => dirReal === ar || dirReal.startsWith(ar + path.sep));
          if (!inAllowed) return null;
        }
        return dir;
      }
    } catch {
      // Keep walking upward
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

async function findSimilarFiles(searchRoot, missingInput, ignoredDirs, maxResults = 5) {
  if (!searchRoot) return [];
  let rootReal;
  try {
    rootReal = await fs.realpath(searchRoot);
  } catch {
    return [];
  }

  const baseName = path.basename(missingInput).toLowerCase();
  const ext = path.extname(baseName);
  const stem = ext ? baseName.slice(0, -ext.length) : baseName;
  const tokens = stem
    .split(/[^a-z0-9]+/i)
    .map((t) => t.toLowerCase())
    .filter((t) => t.length >= 3);

  const candidates = [];
  const queue = [{ dir: rootReal, depth: 0 }];
  let visited = 0;
  const maxDepth = 8;
  const maxVisited = 2500;
  const ignored = ignoredDirs instanceof Set ? ignoredDirs : new Set(['.git', 'node_modules', 'build', '.gradle', 'dist']);

  while (queue.length > 0 && visited < maxVisited) {
    const { dir, depth } = queue.shift();
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      visited += 1;
      if (visited > maxVisited) break;
      if (entry.isDirectory()) {
        if (depth < maxDepth && !ignored.has(entry.name)) {
          queue.push({ dir: path.join(dir, entry.name), depth: depth + 1 });
        }
        continue;
      }
      if (!entry.isFile()) continue;

      const candName = entry.name.toLowerCase();
      const candExt = path.extname(candName);
      const candStem = candExt ? candName.slice(0, -candExt.length) : candName;
      let score = 0;

      if (candName === baseName) score += 100;
      else if (candStem === stem) score += 80;
      else if (stem.length >= 4 && (candStem.includes(stem) || stem.includes(candStem))) score += 50;

      if (tokens.length > 0) {
        let tokenHits = 0;
        for (const tok of tokens) {
          if (candStem.includes(tok)) tokenHits += 1;
        }
        score += tokenHits * 12;
      }

      if (ext && candExt === ext && score > 0) score += 5;

      if (score >= 15) {
        const rel = path.relative(rootReal, path.join(dir, entry.name)).replace(/\\/g, '/');
        candidates.push({ rel, score });
      }
    }
  }

  candidates.sort((a, b) => b.score - a.score || a.rel.length - b.rel.length);
  return candidates.slice(0, maxResults).map((c) => c.rel);
}

export function createQaHandlers(deps) {
  const {
    DEFAULT_MODEL,
    CODE_MODEL,
    VERIFY_MODEL,
    DEFAULT_NUM_CTX,
    AUTO_DEEP_MIN_LINES,
    AUTO_DEEP_MIN_FILES,
    ENFORCE_LLM_REVIEW,
    AGENT_IGNORED_DIRS,
    isBinaryBuffer,
    capToolOutput,
    trimLogDeterministically,
    runGenerateRaw,
    runGenerateWithContextRetry,
    buildOptions,
    applyCommonTopLevel,
    stripMarkdownCodeFences,
    validateJsonString,
    execFileAsync,
    pixelBridge,
  } = deps;
  const effectiveCodeModel = CODE_MODEL || DEFAULT_MODEL;
  const effectiveVerifyModel = VERIFY_MODEL || effectiveCodeModel;
  const effectiveDefaultNumCtx =
    Number.isInteger(DEFAULT_NUM_CTX) && DEFAULT_NUM_CTX >= 2048 ? DEFAULT_NUM_CTX : 16384;
  const effectiveAutoDeepMinLines =
    Number.isInteger(AUTO_DEEP_MIN_LINES) && AUTO_DEEP_MIN_LINES >= 20 ? AUTO_DEEP_MIN_LINES : 120;
  const effectiveAutoDeepMinFiles =
    Number.isInteger(AUTO_DEEP_MIN_FILES) && AUTO_DEEP_MIN_FILES >= 1 ? AUTO_DEEP_MIN_FILES : 4;
  const effectiveEnforceLlmReview = Boolean(ENFORCE_LLM_REVIEW);
  const MAX_EXTRACT_CACHE = 40;
  const extractCache = new Map();

  const runWithRetry =
    typeof runGenerateWithContextRetry === 'function'
      ? runGenerateWithContextRetry
      : async (buildBody, initialLimit, toolName) => runGenerateRaw(buildBody(initialLimit), toolName);

  return {
    async ollama_run_and_triage(args = {}) {
      if (typeof args.cwd !== 'string' || !args.cwd.trim()) {
        throw new Error('Missing required "cwd" argument.');
      }
      const cwdReal = await fs.realpath(path.resolve(args.cwd));
      const st = await fs.stat(cwdReal);
      if (!st.isDirectory()) {
        throw new Error(`"cwd" is not a directory: ${args.cwd}`);
      }

      await assertRunAllowed(cwdReal);
      const { resolvedCmd, cmdArgs } = await validateAndResolveCommand(cwdReal, args.command, args.args);
      const isHeavyBuild = /(assembleRelease|bundleRelease|\bbuild\b|connectedAndroidTest)/i.test(
        cmdArgs.join(' ')
      );
      const defaultTimeoutSec = isHeavyBuild ? 360 : 180;
      const timeoutSec = Math.max(
        5,
        Math.min(900, Number.isInteger(args.timeout_sec) ? args.timeout_sec : defaultTimeoutSec)
      );
      const maxChars = typeof args.max_chars === 'number' && args.max_chars > 0 ? args.max_chars : 40000;

      const started = Date.now();
      let exitCode = 0;
      let timedOut = false;
      let stdout = '';
      let stderr = '';
      let execErrorMsg = '';

      try {
        const res = await execFileAsync(resolvedCmd, cmdArgs, {
          cwd: cwdReal,
          timeout: timeoutSec * 1000,
          maxBuffer: 20 * 1024 * 1024,
        });
        stdout = String(res.stdout ?? '');
        stderr = String(res.stderr ?? '');
      } catch (err) {
        timedOut = Boolean(err?.killed && err?.signal === 'SIGTERM');
        exitCode = typeof err?.code === 'number' ? err.code : 1;
        stdout = String(err?.stdout ?? '');
        stderr = String(err?.stderr ?? '');
        execErrorMsg = err?.message || String(err);
      }

      const durationMs = Date.now() - started;
      const combined = [stdout, stderr].filter((s) => s.trim()).join('\n') || execErrorMsg;

      if (args.save_raw_log) {
        await fs.mkdir(path.dirname(args.save_raw_log), { recursive: true });
        await fs.writeFile(args.save_raw_log, combined, 'utf8');
      }

      if (exitCode === 0 && !timedOut) {
        const nonEmpty = combined.split('\n').filter((l) => l.trim());
        const tailRaw = nonEmpty.slice(-15).join('\n');
        const tail = tailRaw.length > 1200 ? tailRaw.slice(tailRaw.length - 1200) : tailRaw;
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  ok: true,
                  exit_code: 0,
                  duration_ms: durationMs,
                  raw_chars: combined.length,
                  tail,
                  ...(args.save_raw_log ? { raw_log_file: args.save_raw_log } : {}),
                },
                null,
                2
              ),
            },
          ],
        };
      }

      if (timedOut) {
        const nonEmpty = combined.split('\n').filter((l) => l.trim());
        const tailRaw = nonEmpty.slice(-25).join('\n');
        const tail = tailRaw.length > 1800 ? tailRaw.slice(tailRaw.length - 1800) : tailRaw;
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  ok: false,
                  exit_code: exitCode,
                  timed_out: true,
                  timeout_sec: timeoutSec,
                  duration_ms: durationMs,
                  raw_chars: combined.length,
                  tail,
                  triage: {
                    has_error: true,
                    severity: 'error',
                    primary_error: `Command timed out after ${timeoutSec}s`,
                    locations: [],
                    summary: `Command "${args.command} ${cmdArgs.join(' ')}" exceeded timeout_sec=${timeoutSec}s and was terminated (LLM triage skipped to avoid extra delay).`,
                    suggested_next_step: `Re-run with a larger timeout_sec (up to 900s) or split the task into smaller commands (e.g. run assembleDebug and assembleRelease separately).`,
                  },
                  ...(args.save_raw_log ? { raw_log_file: args.save_raw_log } : {}),
                },
                null,
                2
              ),
            },
          ],
        };
      }

      const effectiveNumCtx = typeof args.num_ctx === 'number' ? args.num_ctx : effectiveDefaultNumCtx;
      const safeMaxChars = Math.min(maxChars, Math.max(6000, Math.floor(effectiveNumCtx * 1.25)));
      const model = args.model || (args.deep ? effectiveVerifyModel : effectiveCodeModel);
      const effectiveThink = typeof args.think === 'boolean' ? args.think : false;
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
        required: ['has_error', 'severity', 'primary_error', 'locations', 'summary', 'suggested_next_step'],
        additionalProperties: false,
      };

      const options = buildOptions({
        ...args,
        num_ctx: effectiveNumCtx,
        temperature: typeof args.temperature === 'number' ? args.temperature : 0.1,
        repeat_penalty: 1.1,
        ...(effectiveThink === false && typeof args.max_tokens !== 'number' ? { max_tokens: 1024 } : {}),
      });
      const buildBody = (limit) => {
        const trimmedLog = trimLogDeterministically(combined, limit);
        const promptParts = [
          `Analyze this failed command output (${args.command} ${cmdArgs.join(' ')}, exit code ${exitCode}) and return a concise structured JSON error report.`,
          args.focus ? `Focus especially on: ${args.focus}` : '',
          'Extract exact file:line locations if present.',
          `Output:\n---\n${trimmedLog}\n---`,
        ].filter(Boolean);
        const b = {
          model,
          system: 'You are a concise build/test triage assistant. Follow the JSON schema strictly.',
          prompt: promptParts.join('\n\n'),
          format: schema,
          stream: false,
        };
        if (options) b.options = options;
        applyCommonTopLevel(b, { ...args, think: effectiveThink });
        return b;
      };

      const data = await runWithRetry(buildBody, safeMaxChars, 'ollama_run_and_triage');
      const cleaned = stripMarkdownCodeFences(data.response ?? '');
      const check = validateJsonString(cleaned);
      const triage = check.valid ? check.parsed : { parse_warning: true, raw_summary: cleaned };

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                ok: false,
                exit_code: exitCode,
                timed_out: false,
                model,
                duration_ms: durationMs,
                raw_chars: combined.length,
                triage,
                ...(args.save_raw_log ? { raw_log_file: args.save_raw_log } : {}),
              },
              null,
              2
            ),
          },
        ],
      };
    },

    async ollama_extract(args = {}) {
      if (typeof args.question !== 'string' || !args.question.trim()) {
        throw new Error('Missing required "question" argument.');
      }
      if (!Array.isArray(args.files) || args.files.length === 0) {
        throw new Error('"files" must be a non-empty array of file paths.');
      }
      if (args.files.length > 10) {
        throw new Error('"files" exceeds maximum limit of 10 per call.');
      }

      const maxPerFile = Math.max(
        1000,
        Math.min(60000, Number.isInteger(args.max_chars_per_file) ? args.max_chars_per_file : 24000)
      );
      const effectiveNumCtx = typeof args.num_ctx === 'number' ? args.num_ctx : effectiveDefaultNumCtx;
      const maxTotalChars = Math.max(6000, Math.min(48000, Math.floor(effectiveNumCtx * 1.25)));
      const effectivePerFile = Math.min(
        maxPerFile,
        Math.max(800, Math.floor(maxTotalChars / args.files.length))
      );

      let rootReal = null;
      if (args.root_dir) {
        rootReal = await fs.realpath(path.resolve(args.root_dir));
        const rst = await fs.stat(rootReal);
        if (!rst.isDirectory()) {
          throw new Error(`"root_dir" is not a directory: ${args.root_dir}`);
        }
      }

      const fileMeta = [];
      const resolvedFiles = [];
      for (const fp of args.files) {
        if (typeof fp !== 'string' || !fp.trim()) {
          throw new Error(`Invalid file path: ${JSON.stringify(fp)}`);
        }
        const resolved = rootReal ? path.resolve(rootReal, fp) : path.resolve(fp);
        if (rootReal && resolved !== rootReal && !resolved.startsWith(rootReal + path.sep)) {
          throw new Error(`Access denied: file "${fp}" escapes root_dir.`);
        }
        let real;
        try {
          real = await fs.realpath(resolved);
        } catch (err) {
          if (err?.code === 'ENOENT') {
            const searchRoot = rootReal || (await resolveNearestExistingDir(resolved));
            const suggestions = await findSimilarFiles(searchRoot, fp, AGENT_IGNORED_DIRS, 5);
            const hint =
              suggestions.length > 0
                ? ` Did you mean: ${suggestions.join(', ')}?`
                : '';
            throw new Error(
              `File not found: "${fp}".${hint} (Tip: use ollama_repo_map or ollama_semantic_search to locate paths first.)`
            );
          }
          throw err;
        }
        if (rootReal && real !== rootReal && !real.startsWith(rootReal + path.sep)) {
          throw new Error(`Access denied: symlink "${fp}" escapes root_dir.`);
        }
        const st = await fs.stat(real);
        if (st.isDirectory()) {
          throw new Error(`Path "${fp}" is a directory, not a file.`);
        }
        if (st.size > 2 * 1024 * 1024) {
          throw new Error(`File "${fp}" exceeds 2 MB limit (${st.size} bytes).`);
        }
        const label = rootReal ? path.relative(rootReal, real).replace(/\\/g, '/') : fp;
        fileMeta.push({ real, mtimeMs: st.mtimeMs, size: st.size });
        resolvedFiles.push({ real, label, fp });
      }

      const useDeep = args.deep === true;
      const model = args.model || (useDeep ? effectiveVerifyModel : effectiveCodeModel);
      const effectiveThink = typeof args.think === 'boolean' ? args.think : (useDeep ? undefined : false);
      const cacheKey = JSON.stringify({
        files: fileMeta,
        question: args.question,
        model,
        deep: useDeep,
        effectiveNumCtx,
        effectivePerFile,
        think: effectiveThink ?? null,
      });

      if (!args.bypass_cache && extractCache.has(cacheKey)) {
        const cachedObj = extractCache.get(cacheKey);
        extractCache.delete(cacheKey);
        extractCache.set(cacheKey, cachedObj);
        if (args.output_file) {
          await fs.mkdir(path.dirname(args.output_file), { recursive: true });
          await fs.writeFile(args.output_file, JSON.stringify(cachedObj, null, 2), 'utf8');
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify(
                  {
                    ok: true,
                    cached: true,
                    found: cachedObj.found,
                    excerpts_count: Array.isArray(cachedObj.excerpts) ? cachedObj.excerpts.length : 0,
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
          content: [{ type: 'text', text: JSON.stringify({ ...cachedObj, model, cached: true }, null, 2) }],
        };
      }

      const loadedFiles = [];
      for (const { real, label, fp } of resolvedFiles) {
        if (await isBinaryBuffer(real)) {
          throw new Error(`File "${fp}" appears to be binary.`);
        }
        const text = await fs.readFile(real, 'utf8');
        loadedFiles.push({ label, text });
      }

      const buildBlocks = (perFileLimit) =>
        loadedFiles.map(({ label, text }) => {
          const trimmed = smartTrimNumberedFile(text, args.question, perFileLimit);
          return `File: ${label}\n---\n${trimmed}\n---`;
        });

      const schema = {
        type: 'object',
        properties: {
          found: { type: 'boolean' },
          answer: { type: 'string' },
          excerpts: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                file: { type: 'string' },
                lines: { type: 'string' },
                relevance: { type: 'string' },
              },
              required: ['file', 'lines', 'relevance'],
              additionalProperties: false,
            },
          },
        },
        required: ['found', 'answer', 'excerpts'],
        additionalProperties: false,
      };

      const options = buildOptions({
        ...args,
        num_ctx: effectiveNumCtx,
        temperature: typeof args.temperature === 'number' ? args.temperature : 0.1,
        repeat_penalty: 1.15,
        ...(effectiveThink === false && typeof args.max_tokens !== 'number' ? { max_tokens: 1280 } : {}),
      });

      const buildBody = (perFileLimit) => {
        const b = {
          model,
          system:
            'You are a surgical code and document extractor. Answer ONLY from the provided numbered files, be concise and direct, cite exact line ranges (e.g. "L42-L55"), avoid repeating large code blocks, and never invent facts.',
          prompt: `Question: ${args.question}\n\n${buildBlocks(perFileLimit).join('\n\n')}`,
          format: schema,
          stream: false,
        };
        if (options) b.options = options;
        applyCommonTopLevel(b, { ...args, ...(effectiveThink !== undefined ? { think: effectiveThink } : {}) });
        return b;
      };

      const data = await runWithRetry(buildBody, effectivePerFile, 'ollama_extract');
      const cleaned = stripMarkdownCodeFences(data.response ?? '');
      const check = validateJsonString(cleaned);
      const resultObj = check.valid ? check.parsed : { parse_warning: true, raw_output: cleaned };

      if (check.valid && !resultObj.parse_warning) {
        if (extractCache.size >= MAX_EXTRACT_CACHE) {
          const oldestKey = extractCache.keys().next().value;
          extractCache.delete(oldestKey);
        }
        extractCache.set(cacheKey, resultObj);
      }

      if (args.output_file) {
        await fs.mkdir(path.dirname(args.output_file), { recursive: true });
        await fs.writeFile(args.output_file, JSON.stringify(resultObj, null, 2), 'utf8');
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  ok: check.valid,
                  found: resultObj.found,
                  excerpts_count: Array.isArray(resultObj.excerpts) ? resultObj.excerpts.length : 0,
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
        content: [{ type: 'text', text: JSON.stringify({ ...resultObj, model }, null, 2) }],
      };
    },

    async ollama_review_changes(args = {}) {
      const repoPath = args.repo_path;
      if (typeof repoPath !== 'string' || !repoPath.trim()) {
        throw new Error('Missing required "repo_path" argument.');
      }

      const diffArgs = [];
      if (args.staged) diffArgs.push('--staged');
      if (args.base_ref) diffArgs.push(args.base_ref);

      const execOpts = { maxBuffer: 10 * 1024 * 1024 };
      const [{ stdout: statusOut }, { stdout: statOut }, { stdout: rawDiff }] = await Promise.all([
        execFileAsync('git', ['-C', repoPath, 'status', '--short'], execOpts),
        execFileAsync('git', ['-C', repoPath, 'diff', '--stat', ...diffArgs], execOpts),
        execFileAsync('git', ['-C', repoPath, 'diff', ...diffArgs], execOpts),
      ]);

      if (!rawDiff.trim()) {
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  empty: true,
                  message: 'No changes found.',
                  status: statusOut.trim(),
                  deterministic_findings: [],
                },
                null,
                2
              ),
            },
          ],
        };
      }

      const deterministicFindings = scanDiffDeterministically(rawDiff, 40);
      const { changedFiles, changedLines } = countDiffMetrics(rawDiff);
      const hasHighDeterministic = deterministicFindings.some((f) => f.severity === 'high');
      const effectiveNumCtx = typeof args.num_ctx === 'number' ? args.num_ctx : effectiveDefaultNumCtx;
      const maxChars = typeof args.max_chars === 'number' && args.max_chars > 0 ? args.max_chars : 28000;
      const safeMaxChars = Math.min(maxChars, Math.max(6000, Math.floor(effectiveNumCtx * 1.25)));
      const truncated = rawDiff.length > safeMaxChars;
      const statusTrimmed = capToolOutput(statusOut.trim() || '(clean)', 1500);
      const statTrimmed = capToolOutput(statOut.trim(), 2000);

      let llmReview;
      let model;
      let useDeep = false;
      let autoDeepEligible = false;
      const isSubstantialDiff =
        Boolean(args.staged) ||
        hasHighDeterministic ||
        changedLines >= effectiveAutoDeepMinLines ||
        changedFiles >= effectiveAutoDeepMinFiles;
      const enforcedLlmReview =
        args.include_llm_review === false && effectiveEnforceLlmReview && isSubstantialDiff;
      const shouldRunLlmReview = args.include_llm_review !== false || enforcedLlmReview;
      if (shouldRunLlmReview) {
        autoDeepEligible =
          Boolean(VERIFY_MODEL) &&
          !args.model &&
          args.deep === undefined &&
          isSubstantialDiff;
        useDeep = args.deep === true || autoDeepEligible;
        model = args.model || (useDeep ? effectiveVerifyModel : effectiveCodeModel);
        const effectiveThink = typeof args.think === 'boolean' ? args.think : (useDeep ? undefined : false);
        const schema = {
          type: 'object',
          properties: {
            risk_level: { type: 'string', enum: ['low', 'medium', 'high'] },
            summary: { type: 'string' },
            findings: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  severity: { type: 'string', enum: ['high', 'medium', 'low'] },
                  file: { type: 'string' },
                  issue: { type: 'string' },
                  suggestion: { type: 'string' },
                },
                required: ['severity', 'file', 'issue', 'suggestion'],
                additionalProperties: false,
              },
            },
          },
          required: ['risk_level', 'summary', 'findings'],
          additionalProperties: false,
        };

        const options = buildOptions({
          ...args,
          num_ctx: effectiveNumCtx,
          temperature: typeof args.temperature === 'number' ? args.temperature : 0.1,
          repeat_penalty: 1.1,
          ...(effectiveThink === false && typeof args.max_tokens !== 'number' ? { max_tokens: 1536 } : {}),
        });
        const buildBody = (limit) => {
          const diffForModel = rawDiff.length > limit ? capToolOutput(rawDiff, limit) : rawDiff;
          const b = {
            model,
            system: 'You are a concise pre-commit code reviewer. Focus only on concrete bugs, security issues, regressions, and edge cases visible in the diff. Follow the JSON schema strictly.',
            prompt: `Review these changes and report concrete risks only.\n\nGit status:\n${statusTrimmed}\n\nDiff stat:\n${statTrimmed}\n\nDiff:\n${diffForModel}`,
            format: schema,
            stream: false,
          };
          if (options) b.options = options;
          applyCommonTopLevel(b, { ...args, ...(effectiveThink !== undefined ? { think: effectiveThink } : {}) });
          return b;
        };

        let deepPixelHandle = null;
        let deepReviewOk = false;
        if (
          autoDeepEligible &&
          model === effectiveVerifyModel &&
          !args.staged &&
          pixelBridge &&
          typeof pixelBridge.onModelActivityStart === 'function'
        ) {
          deepPixelHandle = await pixelBridge.onModelActivityStart(model, 'ollama_review_changes', args);
        }
        let data;
        try {
          data = await runWithRetry(buildBody, safeMaxChars, 'ollama_review_changes');
          deepReviewOk = true;
        } finally {
          if (deepPixelHandle && typeof pixelBridge.onToolEnd === 'function') {
            await pixelBridge.onToolEnd(deepPixelHandle, deepReviewOk);
          }
        }
        const cleaned = stripMarkdownCodeFences(data.response ?? '');
        const check = validateJsonString(cleaned);
        llmReview = check.valid ? check.parsed : { parse_warning: true, raw_output: cleaned };
      }

      const payload = {
        empty: false,
        repo_path: repoPath,
        staged: Boolean(args.staged),
        truncated,
        changed_files: changedFiles,
        changed_lines: changedLines,
        ...(model ? { model, deep: useDeep, auto_deep: autoDeepEligible } : {}),
        ...(enforcedLlmReview ? { enforced_llm_review: true } : {}),
        deterministic_findings: deterministicFindings,
        ...(llmReview !== undefined ? { llm_review: llmReview } : {}),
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
                  deterministic_count: deterministicFindings.length,
                  risk_level: llmReview?.risk_level,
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
  };
}
