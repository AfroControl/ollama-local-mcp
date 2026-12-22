import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_DIR = path.resolve(__dirname, '..');
const SERVER_PATH = path.join(REPO_DIR, 'server', 'index.mjs');

class McpStdioClient {
  constructor(envOverrides = {}) {
    this.nextId = 1;
    this.pending = new Map();
    this.stderr = '';
    this.proc = spawn(process.execPath, [SERVER_PATH], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        ...envOverrides,
      },
    });
    this.rl = readline.createInterface({ input: this.proc.stdout });
    this.rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        return;
      }
      if (msg.id !== undefined && this.pending.has(msg.id)) {
        const { resolve, reject, timer } = this.pending.get(msg.id);
        clearTimeout(timer);
        this.pending.delete(msg.id);
        if (msg.error) {
          reject(new Error(`JSON-RPC error ${msg.error.code}: ${msg.error.message}`));
        } else {
          resolve(msg.result);
        }
      }
    });
    this.proc.stderr.on('data', (chunk) => {
      this.stderr += String(chunk);
    });
  }

  request(method, params = {}, timeoutMs = 180000) {
    const id = this.nextId++;
    const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP request "${method}" timed out after ${timeoutMs}ms. stderr=${this.stderr}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.proc.stdin.write(`${payload}\n`);
    });
  }

  notify(method, params = {}) {
    this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  }

  async initialize() {
    const res = await this.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'regression-test', version: '1.0.0' },
    });
    this.notify('notifications/initialized');
    return res;
  }

  async callTool(name, args = {}, timeoutMs = 180000) {
    return this.request('tools/call', { name, arguments: args }, timeoutMs);
  }

  async close() {
    this.rl.close();
    this.proc.kill('SIGTERM');
    await new Promise((resolve) => {
      const t = setTimeout(resolve, 1500);
      this.proc.once('exit', () => {
        clearTimeout(t);
        resolve();
      });
    });
  }
}

test('ollama-local-mcp v1.8.0 regression suite', { timeout: 300000 }, async (t) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ollama-mcp-reg-'));
  const timeoutScriptPath = path.join(tmpDir, 'sleep-10s.mjs');
  await fs.writeFile(timeoutScriptPath, 'setTimeout(() => {}, 10000);\n', 'utf8');

  const client = new McpStdioClient({
    OLLAMA_HOST: process.env.OLLAMA_HOST || 'http://localhost:11434',
    OLLAMA_TOOL_GROUPS: 'core,agent,qa',
    OLLAMA_ALLOW_RUN: 'true',
    OLLAMA_ALLOWED_ROOTS: `${REPO_DIR}${path.delimiter}${tmpDir}`,
    OLLAMA_DEFAULT_MODEL: 'gemma4:e4b',
    OLLAMA_CODE_MODEL: 'qwen2.5-coder:7b',
    OLLAMA_VISION_MODEL: 'gemma4:e4b',
    OLLAMA_VERIFY_MODEL: 'qwen2.5-coder:14b',
    OLLAMA_EMBED_MODEL: 'nomic-embed-text',
    OLLAMA_DEFAULT_NUM_CTX: '4096',
    OLLAMA_KEEP_ALIVE: '10m',
    OLLAMA_REQUEST_TIMEOUT_MS: '600000',
    OLLAMA_LOG_ENABLED: 'false',
    OLLAMA_STATS_FILE: path.join(tmpDir, 'stats.json'),
    OLLAMA_LOG_FILE: path.join(tmpDir, 'activity.jsonl'),
    OLLAMA_INDEX_DIR: path.join(tmpDir, 'indexes'),
    OLLAMA_PIXEL_AGENTS: 'false',
  });

  t.after(async () => {
    await client.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  const init = await client.initialize();
  assert.equal(init.serverInfo.version, '1.8.0');

  await t.test('1. tools/list exposes exactly 18 lean tools (core,agent,qa)', async () => {
    const res = await client.request('tools/list');
    const names = res.tools.map((tool) => tool.name);
    assert.equal(names.length, 18, `Expected 18 tools, got ${names.length}: ${names.join(', ')}`);

    for (const disabled of [
      'ollama_chat',
      'ollama_embed',
      'ollama_git_diff',
      'ollama_fs_batch',
      'ollama_scaffold',
      'ollama_i18n_translate',
    ]) {
      assert.ok(!names.includes(disabled), `Tool "${disabled}" should be excluded from core,agent,qa`);
    }
    for (const expected of [
      'ollama_status',
      'ollama_semantic_search',
      'ollama_extract',
      'ollama_run_and_triage',
      'ollama_review_changes',
      'ollama_generate_tests',
      'ollama_visual_audit',
      'ollama_release_notes',
    ]) {
      assert.ok(names.includes(expected), `Expected tool "${expected}" to be exposed`);
    }
  });

  await t.test('2. disabled tool ollama_chat returns OLLAMA_TOOL_GROUPS error', async () => {
    const res = await client.callTool('ollama_chat', {
      messages: [{ role: 'user', content: 'hi' }],
    });
    assert.equal(res.isError, true);
    assert.match(res.content[0].text, /disabled by OLLAMA_TOOL_GROUPS/i);
  });

  await t.test('3. ollama_extract suggests similar files on ENOENT', async () => {
    const res = await client.callTool('ollama_extract', {
      root_dir: REPO_DIR,
      files: ['server/qa-tool.mjs'],
      question: 'What does this file export?',
    });
    assert.equal(res.isError, true);
    const msg = res.content[0].text;
    assert.match(msg, /File not found/i);
    assert.match(msg, /Did you mean:/i);
    assert.match(msg, /server\/qa-tools\.mjs/);
  });

  await t.test('4. ollama_run_and_triage returns deterministic triage immediately on timeout', async () => {
    const started = Date.now();
    const res = await client.callTool('ollama_run_and_triage', {
      cwd: tmpDir,
      command: 'node',
      args: [timeoutScriptPath],
      timeout_sec: 5,
    });
    const elapsedMs = Date.now() - started;
    assert.equal(res.isError ?? false, false);
    const payload = JSON.parse(res.content[0].text);
    assert.equal(payload.ok, false);
    assert.equal(payload.timed_out, true);
    assert.equal(payload.timeout_sec, 5);
    assert.match(payload.triage.primary_error, /timed out after 5s/i);
    assert.ok(elapsedMs < 9500, `Expected immediate deterministic return (<9.5s), took ${elapsedMs}ms`);
  });

  await t.test('5. ollama_semantic_search finds ollamaFetch in server/ollama-client.mjs via nomic-embed-text', async () => {
    const res = await client.callTool('ollama_semantic_search', {
      root_dir: REPO_DIR,
      subdir: 'server',
      query: 'HTTP timeout ollamaFetch',
      top_k: 5,
    });
    assert.equal(res.isError ?? false, false, res.content?.[0]?.text);
    const payload = JSON.parse(res.content[0].text);
    assert.ok(Array.isArray(payload.results) && payload.results.length > 0, 'Expected non-empty semantic results');
    assert.ok(
      payload.results.some((r) => String(r.file).includes('server/ollama-client.mjs')),
      `Expected server/ollama-client.mjs in results, got: ${payload.results.map((r) => r.file).join(', ')}`
    );
  });

  await t.test('6. ollama_extract with deep:true uses qwen2.5-coder:14b successfully', async () => {
    const res = await client.callTool('ollama_extract', {
      root_dir: REPO_DIR,
      files: ['tests/fixtures/sample_code.kt'],
      question: 'List the class name and function names defined in this file.',
      deep: true,
      think: false,
      num_ctx: 4096,
    }, 240000);
    assert.equal(res.isError ?? false, false, res.content?.[0]?.text);
    const payload = JSON.parse(res.content[0].text);
    assert.equal(payload.model, 'qwen2.5-coder:14b');
    assert.equal(payload.found, true);
    assert.ok(typeof payload.answer === 'string' && payload.answer.length > 0);
  });

  await t.test('7. tool descriptions and serverInfo.version come dynamically from config & package.json', async () => {
    const pkg = JSON.parse(await fs.readFile(path.join(REPO_DIR, 'package.json'), 'utf8'));
    const customClient = new McpStdioClient({
      OLLAMA_DEFAULT_MODEL: 'custom-model:latest',
      OLLAMA_VISION_MODEL: 'custom-vision:latest',
      OLLAMA_EMBED_MODEL: 'custom-embed:latest',
      OLLAMA_DEFAULT_NUM_CTX: '4096',
      OLLAMA_TOOL_GROUPS: 'all',
      OLLAMA_LOG_ENABLED: 'false',
      OLLAMA_STATS_FILE: path.join(tmpDir, 'custom-stats.json'),
      OLLAMA_LOG_FILE: path.join(tmpDir, 'custom-activity.jsonl'),
      OLLAMA_PIXEL_AGENTS: 'false',
    });
    try {
      const customInit = await customClient.initialize();
      assert.equal(customInit.serverInfo.version, pkg.version);
      const list = await customClient.request('tools/list');
      assert.equal(list.tools.length, 24);
      const serialized = JSON.stringify(list.tools);
      assert.ok(serialized.includes('custom-model:latest'), 'Expected custom-model:latest in tool schemas');
      assert.ok(serialized.includes('custom-vision:latest'), 'Expected custom-vision:latest in tool schemas');
      assert.ok(serialized.includes('custom-embed:latest'), 'Expected custom-embed:latest in tool schemas');
      assert.ok(serialized.includes('4096'), 'Expected 4096 in tool schemas');
      assert.ok(!serialized.includes('gemma4:e4b'), 'Did not expect hardcoded gemma4:e4b in tool schemas');
      assert.ok(!serialized.includes('nomic-embed-text'), 'Did not expect hardcoded nomic-embed-text in tool schemas');
      assert.ok(!serialized.includes('16384'), 'Did not expect hardcoded 16384 in tool schemas');
    } finally {
      await customClient.close();
    }
  });

  await t.test('8. core,agent,qa,fs exposes 20 tools and OLLAMA_ENFORCE_LLM_REVIEW forces 14B review on 2-file diff', async () => {
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const execFileAsync = promisify(execFile);

    const repoDir = path.join(tmpDir, 'review-repo');
    await fs.mkdir(repoDir, { recursive: true });
    await execFileAsync('git', ['init'], { cwd: repoDir });
    await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
    await execFileAsync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir });
    await fs.writeFile(path.join(repoDir, 'a.js'), 'export function add(a, b) {\n  return a + b;\n}\n', 'utf8');
    await fs.writeFile(path.join(repoDir, 'b.js'), 'export function sub(a, b) {\n  return a - b;\n}\n', 'utf8');
    await execFileAsync('git', ['add', '.'], { cwd: repoDir });
    await execFileAsync('git', ['commit', '-m', 'init'], { cwd: repoDir });

    await fs.writeFile(path.join(repoDir, 'a.js'), 'export function add(a, b) {\n  return Number(a) + Number(b);\n}\n', 'utf8');
    await fs.writeFile(path.join(repoDir, 'b.js'), 'export function sub(a, b) {\n  return Number(a) - Number(b);\n}\n', 'utf8');

    const enforceClient = new McpStdioClient({
      OLLAMA_HOST: process.env.OLLAMA_HOST || 'http://localhost:11434',
      OLLAMA_TOOL_GROUPS: 'core,agent,qa,fs',
      OLLAMA_ALLOW_RUN: 'true',
      OLLAMA_ALLOW_WRITE: 'true',
      OLLAMA_ALLOWED_ROOTS: `${REPO_DIR}${path.delimiter}${tmpDir}`,
      OLLAMA_DEFAULT_MODEL: 'gemma4:e4b',
      OLLAMA_CODE_MODEL: 'qwen2.5-coder:7b',
      OLLAMA_VISION_MODEL: 'gemma4:e4b',
      OLLAMA_VERIFY_MODEL: 'qwen2.5-coder:14b',
      OLLAMA_EMBED_MODEL: 'nomic-embed-text',
      OLLAMA_DEFAULT_NUM_CTX: '4096',
      OLLAMA_AUTO_DEEP_MIN_LINES: '60',
      OLLAMA_AUTO_DEEP_MIN_FILES: '2',
      OLLAMA_ENFORCE_LLM_REVIEW: 'true',
      OLLAMA_KEEP_ALIVE: '10m',
      OLLAMA_REQUEST_TIMEOUT_MS: '600000',
      OLLAMA_LOG_ENABLED: 'false',
      OLLAMA_STATS_FILE: path.join(tmpDir, 'enforce-stats.json'),
      OLLAMA_LOG_FILE: path.join(tmpDir, 'enforce-activity.jsonl'),
      OLLAMA_INDEX_DIR: path.join(tmpDir, 'enforce-indexes'),
      OLLAMA_PIXEL_AGENTS: 'false',
    });
    try {
      await enforceClient.initialize();
      const list = await enforceClient.request('tools/list');
      const names = list.tools.map((tool) => tool.name);
      assert.equal(names.length, 20, `Expected 20 tools, got ${names.length}: ${names.join(', ')}`);
      assert.ok(names.includes('ollama_fs_batch'), 'Expected ollama_fs_batch');
      assert.ok(names.includes('ollama_scaffold'), 'Expected ollama_scaffold');

      const statusRes = await enforceClient.callTool('ollama_status', {});
      assert.equal(statusRes.isError ?? false, false, statusRes.content?.[0]?.text);
      const status = JSON.parse(statusRes.content[0].text);
      assert.equal(status.autoDeepMinLines, 60);
      assert.equal(status.autoDeepMinFiles, 2);
      assert.equal(status.enforceLlmReview, true);
      assert.equal(status.enabledToolsCount, 20);

      const reviewRes = await enforceClient.callTool(
        'ollama_review_changes',
        {
          repo_path: repoDir,
          include_llm_review: false,
          num_ctx: 4096,
          think: false,
        },
        240000
      );
      assert.equal(reviewRes.isError ?? false, false, reviewRes.content?.[0]?.text);
      const payload = JSON.parse(reviewRes.content[0].text);
      assert.equal(payload.enforced_llm_review, true);
      assert.equal(payload.auto_deep, true);
      assert.equal(payload.deep, true);
      assert.equal(payload.model, 'qwen2.5-coder:14b');
      assert.ok(payload.llm_review !== undefined, 'Expected llm_review to be populated');
    } finally {
      await enforceClient.close();
    }
  });
});
