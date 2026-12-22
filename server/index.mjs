#!/usr/bin/env node
/**
 * Zero-dependency stdio MCP server entrypoint for local Ollama.
 * Wires centralized config, telemetry, HTTP transport, tool modules, and JSON-RPC loop.
 */

import { execFile } from 'node:child_process';
import readline from 'node:readline';
import { promisify } from 'node:util';
import { buildAdvancedToolSchemas, createAdvancedHandlers } from './advanced-tools.mjs';
import { BUTLER_TOOLS, createButlerHandlers } from './butler-tools.mjs';
import {
  AGENT_IGNORED_DIRS,
  AUTO_DEEP_MIN_FILES,
  AUTO_DEEP_MIN_LINES,
  CODE_MODEL,
  DEFAULT_EMBED_MODEL,
  DEFAULT_KEEP_ALIVE,
  DEFAULT_MODEL,
  DEFAULT_NUM_CTX,
  ENABLED_GROUPS,
  ENABLED_TOOL_NAMES,
  ENFORCE_LLM_REVIEW,
  LOG_FILE,
  OLLAMA_HOST,
  OLLAMA_PROGRESS_INTERVAL_MS,
  OLLAMA_REQUEST_TIMEOUT_MS,
  RUNTIME_CONFIG,
  SERVER_INFO,
  STATS_FILE,
  VERIFY_MODEL,
  VISION_MODEL,
  resolveToolModel,
} from './config.mjs';
import { buildCoreToolSchemas, createCoreHandlers } from './core-tools.mjs';
import {
  applyCommonTopLevel,
  buildOptions,
  capToolOutput,
  createOllamaRunners,
  isBinaryBuffer,
  loadImagesBase64,
  ollamaFetch,
  resolveInputText,
  stripMarkdownCodeFences,
  trimLogDeterministically,
  validateJsonString,
} from './ollama-client.mjs';
import { createPixelAgentsBridge } from './pixel-agents-bridge.mjs';
import { QA_TOOLS, createQaHandlers } from './qa-tools.mjs';
import {
  appendActivityLog,
  callContext,
  clipText,
  compactObject,
  computeTodaySummary,
  createEmptyStats,
  loadStats,
  readActivityLog,
  recordStats,
  summarizeToolInput,
} from './telemetry.mjs';

const execFileAsync = promisify(execFile);

const ALL_TOOLS = [
  ...buildCoreToolSchemas(RUNTIME_CONFIG),
  ...BUTLER_TOOLS,
  ...QA_TOOLS,
  ...buildAdvancedToolSchemas(RUNTIME_CONFIG),
];
const ALL_TOOL_NAMES = new Set(ALL_TOOLS.map((t) => t.name));
const TOOLS = ALL_TOOLS.filter((t) => ENABLED_TOOL_NAMES.has(t.name));

const { runGenerateRaw, runChatRaw, runEmbedRaw, runGenerateWithContextRetry } =
  createOllamaRunners({ recordStats });

const pixelBridge = createPixelAgentsBridge({
  ollamaFetch,
  defaultModel: DEFAULT_MODEL,
  defaultEmbedModel: DEFAULT_EMBED_MODEL,
  resolveModel: resolveToolModel,
});

const coreHandlers = createCoreHandlers({
  OLLAMA_HOST,
  DEFAULT_MODEL,
  DEFAULT_EMBED_MODEL,
  CODE_MODEL,
  VISION_MODEL,
  VERIFY_MODEL,
  DEFAULT_KEEP_ALIVE,
  DEFAULT_NUM_CTX,
  OLLAMA_REQUEST_TIMEOUT_MS,
  AUTO_DEEP_MIN_LINES,
  AUTO_DEEP_MIN_FILES,
  ENFORCE_LLM_REVIEW,
  STATS_FILE,
  LOG_FILE,
  ENABLED_GROUPS,
  enabledToolsCount: () => TOOLS.length,
  AGENT_IGNORED_DIRS,
  ollamaFetch,
  buildOptions,
  applyCommonTopLevel,
  loadImagesBase64,
  resolveInputText,
  stripMarkdownCodeFences,
  validateJsonString,
  isBinaryBuffer,
  capToolOutput,
  trimLogDeterministically,
  runGenerateRaw,
  runChatRaw,
  runEmbedRaw,
  runGenerateWithContextRetry,
  createEmptyStats,
  loadStats,
  readActivityLog,
  computeTodaySummary,
  execFileAsync,
  pixelBridge,
});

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

const HANDLER_REGISTRY = [coreHandlers, butlerHandlers, qaHandlers, advancedHandlers];

async function handleToolCall(name, args = {}) {
  if (ALL_TOOL_NAMES.has(name) && !ENABLED_TOOL_NAMES.has(name)) {
    throw new Error(
      `Tool "${name}" is disabled by OLLAMA_TOOL_GROUPS. Enabled groups: ${ENABLED_GROUPS.join(', ')}`
    );
  }
  for (const handlers of HANDLER_REGISTRY) {
    if (Object.prototype.hasOwnProperty.call(handlers, name)) {
      return await handlers[name](args);
    }
  }
  throw new Error(`Unknown tool: ${name}`);
}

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
        }, OLLAMA_PROGRESS_INTERVAL_MS);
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
            : typeof toolArgs?.model === 'string' && toolArgs.model
              ? toolArgs.model
              : undefined;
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
