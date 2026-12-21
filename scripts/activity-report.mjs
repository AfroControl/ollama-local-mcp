#!/usr/bin/env node
/**
 * Zero-dependency CLI viewer for ollama-local activity.jsonl logs.
 *
 * Usage:
 *   node scripts/activity-report.mjs [options]
 *
 * Options:
 *   --file <path>   Path to activity.jsonl (defaults to OLLAMA_LOG_FILE or ../activity.jsonl)
 *   --tail <N>      Number of recent calls to show (default: 15)
 *   --today         Filter entries to today's UTC date (YYYY-MM-DD)
 *   --tool <name>   Filter entries by exact tool name
 *   --follow, -f    Watch activity.jsonl and print new entries live
 *   --json          Print computed summary as JSON
 *   --help, -h      Show this help message
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_LOG_FILE =
  process.env.OLLAMA_LOG_FILE ||
  path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'activity.jsonl');

function parseArgs(argv) {
  const opts = {
    file: DEFAULT_LOG_FILE,
    tail: 15,
    today: false,
    tool: null,
    follow: false,
    json: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--today') {
      opts.today = true;
    } else if (arg === '--follow' || arg === '-f') {
      opts.follow = true;
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--file' && argv[i + 1]) {
      opts.file = argv[++i];
    } else if (arg.startsWith('--file=')) {
      opts.file = arg.slice('--file='.length);
    } else if (arg === '--tail' && argv[i + 1]) {
      opts.tail = Math.max(0, Number.parseInt(argv[++i], 10) || 0);
    } else if (arg.startsWith('--tail=')) {
      opts.tail = Math.max(0, Number.parseInt(arg.slice('--tail='.length), 10) || 0);
    } else if (arg === '--tool' && argv[i + 1]) {
      opts.tool = argv[++i];
    } else if (arg.startsWith('--tool=')) {
      opts.tool = arg.slice('--tool='.length);
    }
  }
  return opts;
}

function formatDuration(ms) {
  const n = Number(ms) || 0;
  if (n < 1000) return `${n}ms`;
  return `${(n / 1000).toFixed(1)}s`;
}

function formatMeta(entry) {
  if (!entry || typeof entry !== 'object') return '';
  if (!entry.ok && entry.error) return `ERR: ${entry.error}`;
  const meta = entry.meta;
  if (!meta || typeof meta !== 'object') return '';
  const parts = [];
  for (const [k, v] of Object.entries(meta)) {
    if (v === undefined || v === null) continue;
    parts.push(`${k}=${typeof v === 'string' ? JSON.stringify(v) : v}`);
  }
  return parts.join(' ');
}

function formatEntryLine(entry) {
  const time = typeof entry.ts === 'string' && entry.ts.length >= 19
    ? entry.ts.slice(11, 19)
    : '??:??:??';
  const status = entry.ok ? 'OK ' : 'ERR';
  const model = entry.model ? ` (${entry.model})` : '';
  const tokens = `${entry.total_tokens ?? 0} tok`;
  const dur = formatDuration(entry.duration_ms);
  const meta = formatMeta(entry);
  return `[${time}] ${status} ${entry.tool || 'unknown'}${model} | ${tokens} | ${dur}${meta ? ` | ${meta}` : ''}`;
}

function parseJsonl(raw) {
  const entries = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      entries.push(JSON.parse(trimmed));
    } catch {
      // Skip malformed lines.
    }
  }
  return entries;
}

function filterEntries(entries, opts) {
  const todayPrefix = new Date().toISOString().slice(0, 10);
  return entries.filter((e) => {
    if (opts.today && (typeof e?.ts !== 'string' || !e.ts.startsWith(todayPrefix))) {
      return false;
    }
    if (opts.tool && e?.tool !== opts.tool) {
      return false;
    }
    return true;
  });
}

function buildSummary(entries, opts) {
  let ok = 0;
  let errors = 0;
  let llmCalls = 0;
  let promptTokens = 0;
  let outputTokens = 0;
  let totalTokens = 0;
  let totalDurationMs = 0;
  let firstTs = null;
  let lastTs = null;
  const byTool = {};
  const byModel = {};

  for (const e of entries) {
    if (e.ok) ok += 1;
    else errors += 1;
    llmCalls += Number(e.llm_calls) || 0;
    const pt = Number(e.prompt_tokens) || 0;
    const ot = Number(e.output_tokens) || 0;
    const tt = Number(e.total_tokens) || 0;
    const dur = Number(e.duration_ms) || 0;
    promptTokens += pt;
    outputTokens += ot;
    totalTokens += tt;
    totalDurationMs += dur;

    if (typeof e.ts === 'string') {
      if (!firstTs || e.ts < firstTs) firstTs = e.ts;
      if (!lastTs || e.ts > lastTs) lastTs = e.ts;
    }

    const tool = e.tool || 'unknown';
    if (!byTool[tool]) byTool[tool] = { calls: 0, errors: 0, tokens: 0, duration_ms: 0 };
    byTool[tool].calls += 1;
    if (!e.ok) byTool[tool].errors += 1;
    byTool[tool].tokens += tt;
    byTool[tool].duration_ms += dur;

    if (e.model) {
      if (!byModel[e.model]) byModel[e.model] = { calls: 0, tokens: 0 };
      byModel[e.model].calls += 1;
      byModel[e.model].tokens += tt;
    }
  }

  for (const stats of Object.values(byTool)) {
    stats.avg_ms = stats.calls > 0 ? Math.round(stats.duration_ms / stats.calls) : 0;
  }

  return {
    file: opts.file,
    filter: {
      today: opts.today ? new Date().toISOString().slice(0, 10) : false,
      tool: opts.tool,
    },
    date_range: { first: firstTs, last: lastTs },
    total_calls: entries.length,
    ok,
    errors,
    llm_calls: llmCalls,
    prompt_tokens: promptTokens,
    output_tokens: outputTokens,
    total_tokens: totalTokens,
    avg_tokens_per_call: entries.length > 0 ? Math.round(totalTokens / entries.length) : 0,
    total_duration_ms: totalDurationMs,
    by_tool: byTool,
    by_model: byModel,
    recent: opts.tail > 0 ? entries.slice(-opts.tail) : [],
  };
}

function printReport(summary, opts) {
  console.log(`ollama-local Activity Report`);
  console.log(`File:   ${summary.file}`);
  const filters = [];
  if (summary.filter.today) filters.push(`today=${summary.filter.today} (UTC)`);
  if (summary.filter.tool) filters.push(`tool=${summary.filter.tool}`);
  if (filters.length > 0) console.log(`Filter: ${filters.join(', ')}`);
  if (summary.date_range.first) {
    console.log(`Range:  ${summary.date_range.first} -> ${summary.date_range.last}`);
  }
  console.log(
    `Calls:  ${summary.total_calls} (${summary.ok} ok, ${summary.errors} err) | LLM calls: ${summary.llm_calls}`
  );
  console.log(
    `Tokens: ${summary.total_tokens} (${summary.prompt_tokens} prompt + ${summary.output_tokens} output) | Avg/call: ${summary.avg_tokens_per_call}`
  );
  console.log(`Time:   ${formatDuration(summary.total_duration_ms)}`);

  const toolNames = Object.keys(summary.by_tool).sort(
    (a, b) => summary.by_tool[b].tokens - summary.by_tool[a].tokens
  );
  if (toolNames.length > 0) {
    console.log('\nBy tool:');
    for (const name of toolNames) {
      const s = summary.by_tool[name];
      const errPart = s.errors > 0 ? `, ${s.errors} err` : '';
      console.log(
        `  ${name.padEnd(24)} ${String(s.calls).padStart(4)} calls${errPart} | ${String(s.tokens).padStart(7)} tok | avg ${formatDuration(s.avg_ms)}`
      );
    }
  }

  const modelNames = Object.keys(summary.by_model);
  if (modelNames.length > 0) {
    console.log('\nBy model:');
    for (const name of modelNames) {
      const s = summary.by_model[name];
      console.log(
        `  ${name.padEnd(24)} ${String(s.calls).padStart(4)} calls | ${String(s.tokens).padStart(7)} tok`
      );
    }
  }

  if (opts.tail > 0 && summary.recent.length > 0) {
    console.log(`\nLast ${summary.recent.length} call(s):`);
    for (const e of summary.recent) {
      console.log(`  ${formatEntryLine(e)}`);
    }
  }
}

async function followLog(opts) {
  let offset = 0;
  let partial = '';

  try {
    const st = await fsp.stat(opts.file);
    if (opts.tail > 0) {
      const raw = await fsp.readFile(opts.file, 'utf8');
      const filtered = filterEntries(parseJsonl(raw), opts);
      for (const e of filtered.slice(-opts.tail)) {
        console.log(formatEntryLine(e));
      }
    }
    offset = st.size;
  } catch {
    console.log(`Waiting for log file to be created: ${opts.file}`);
  }

  console.log(`Watching ${opts.file} (Ctrl+C to stop)...`);

  let reading = false;
  async function readNew() {
    if (reading) return;
    reading = true;
    try {
      const st = await fsp.stat(opts.file).catch(() => null);
      if (!st) {
        offset = 0;
        partial = '';
        return;
      }
      if (st.size < offset) {
        offset = 0;
        partial = '';
      }
      if (st.size === offset) return;

      const fh = await fsp.open(opts.file, 'r');
      try {
        const len = st.size - offset;
        const buf = Buffer.alloc(len);
        const { bytesRead } = await fh.read(buf, 0, len, offset);
        offset += bytesRead;
        partial += buf.subarray(0, bytesRead).toString('utf8');
        const lines = partial.split('\n');
        partial = lines.pop() ?? '';
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          try {
            const entry = JSON.parse(trimmed);
            const matched = filterEntries([entry], opts);
            if (matched.length > 0) {
              console.log(formatEntryLine(entry));
            }
          } catch {
            // Skip malformed line.
          }
        }
      } finally {
        await fh.close();
      }
    } finally {
      reading = false;
    }
  }

  const interval = setInterval(() => {
    void readNew();
  }, 500);

  let watcher = null;
  try {
    const dir = path.dirname(opts.file);
    const base = path.basename(opts.file);
    fs.mkdirSync(dir, { recursive: true });
    watcher = fs.watch(dir, (_event, filename) => {
      if (!filename || filename === base) {
        void readNew();
      }
    });
  } catch {
    // Polling fallback handles environments where fs.watch is unavailable.
  }

  process.on('SIGINT', () => {
    clearInterval(interval);
    if (watcher) watcher.close();
    process.exit(0);
  });
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(
      [
        'Usage: node scripts/activity-report.mjs [options]',
        '',
        'Options:',
        '  --file <path>   Path to activity.jsonl (default: OLLAMA_LOG_FILE or ../activity.jsonl)',
        '  --tail <N>      Number of recent calls to display (default: 15)',
        '  --today         Filter entries to today (UTC YYYY-MM-DD)',
        '  --tool <name>   Filter entries by exact tool name',
        '  --follow, -f    Watch the log file live until Ctrl+C',
        '  --json          Output summary as JSON',
        '  --help, -h      Show this help',
      ].join('\n')
    );
    return;
  }

  if (opts.follow) {
    await followLog(opts);
    return;
  }

  let raw;
  try {
    raw = await fsp.readFile(opts.file, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') {
      const msg = `No activity log found yet at: ${opts.file}\nRun an ollama-local MCP tool first to start recording entries.`;
      if (opts.json) {
        console.log(JSON.stringify({ file: opts.file, total_calls: 0, message: 'No activity log found yet.' }, null, 2));
      } else {
        console.log(msg);
      }
      return;
    }
    throw err;
  }

  const allEntries = parseJsonl(raw);
  const filtered = filterEntries(allEntries, opts);
  if (filtered.length === 0) {
    if (opts.json) {
      console.log(JSON.stringify(buildSummary([], opts), null, 2));
    } else {
      console.log(`No matching activity entries in: ${opts.file}`);
    }
    return;
  }

  const summary = buildSummary(filtered, opts);
  if (opts.json) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    printReport(summary, opts);
  }
}

main().catch((err) => {
  console.error(`Error: ${err?.message || String(err)}`);
  process.exit(1);
});
