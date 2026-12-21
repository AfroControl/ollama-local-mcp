/**
 * Optional zero-dependency bridge for Pixel Agents (v1.7.0+) office visualization.
 *
 * Posts standard Claude-compatible hook events to local Pixel Agents servers discovered
 * in ~/.pixel-agents/servers/*.json (or legacy ~/.pixel-agents/server.json):
 *   - Mode "installed" (Modo A, default): spawns 1 animated character per installed Ollama model
 *     and auto-updates as models are pulled/removed via /api/tags polling.
 *   - Mode "active" (Modo B): spawns characters lazily only when a model actually runs a tool.
 *
 * All requests are strictly best-effort and never throw or block MCP tool calls.
 * Note: Enable "Watch All Sessions" in Pixel Agents settings to adopt external sessions.
 */

import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const PIXEL_DIR = path.join(os.homedir(), '.pixel-agents');
const SERVERS_DIR = path.join(PIXEL_DIR, 'servers');
const LEGACY_SERVER_JSON = path.join(PIXEL_DIR, 'server.json');
const SESSION_ANCHOR_DIR = path.join(PIXEL_DIR, 'ollama-anchors', 'local');
const HOOK_PATH = '/api/hooks/claude';
const REQUEST_TIMEOUT_MS = 1500;
const IN_FLATPAK = fs.existsSync('/.flatpak-info');

const WRITE_TOOLS = new Set([
  'ollama_scaffold',
  'ollama_fs_batch',
  'ollama_i18n_translate',
  'ollama_sanitize',
  'ollama_generate',
  'ollama_chat',
  'ollama_generate_tests',
  'ollama_release_notes',
]);

function isProcessAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  if (IN_FLATPAK) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function isValidServerTarget(entry) {
  return (
    entry !== null &&
    typeof entry === 'object' &&
    Number.isSafeInteger(entry.port) &&
    entry.port >= 1 &&
    entry.port <= 65535 &&
    Number.isSafeInteger(entry.pid) &&
    entry.pid > 0 &&
    typeof entry.token === 'string' &&
    entry.token.length > 0
  );
}

function discoverLiveServers() {
  const servers = [];
  try {
    const files = fs.readdirSync(SERVERS_DIR).filter((f) => f.endsWith('.json'));
    for (const file of files) {
      try {
        const entry = JSON.parse(fs.readFileSync(path.join(SERVERS_DIR, file), 'utf8'));
        if (isValidServerTarget(entry) && isProcessAlive(entry.pid)) {
          servers.push({
            port: entry.port,
            pid: entry.pid,
            token: entry.token,
            key: `${entry.pid}:${entry.port}`,
          });
        }
      } catch {
        // Ignore malformed server entries.
      }
    }
  } catch {
    // Registry directory missing; fall through to legacy server.json.
  }

  if (servers.length > 0) return servers;

  try {
    const legacy = JSON.parse(fs.readFileSync(LEGACY_SERVER_JSON, 'utf8'));
    if (isValidServerTarget(legacy) && isProcessAlive(legacy.pid)) {
      return [
        {
          port: legacy.port,
          pid: legacy.pid,
          token: legacy.token,
          key: `${legacy.pid}:${legacy.port}`,
        },
      ];
    }
  } catch {
    // Pixel Agents is not running.
  }

  return [];
}

function postToServer(server, bodyStr) {
  return new Promise((resolve) => {
    try {
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port: server.port,
          path: HOOK_PATH,
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(bodyStr),
            Authorization: `Bearer ${server.token}`,
          },
          timeout: REQUEST_TIMEOUT_MS,
        },
        (res) => {
          res.resume();
          resolve(res.statusCode >= 200 && res.statusCode < 300);
        }
      );
      req.on('error', () => resolve(false));
      req.on('timeout', () => {
        req.destroy();
        resolve(false);
      });
      req.end(bodyStr);
    } catch {
      resolve(false);
    }
  });
}

async function postHookEvent(servers, payload) {
  if (!servers || servers.length === 0) return [];
  const bodyStr = JSON.stringify(payload);
  return Promise.all(servers.map((s) => postToServer(s, bodyStr)));
}

function modelToSessionId(model) {
  return `ollama-local-${String(model).replace(/[^a-zA-Z0-9._-]+/g, '_')}`;
}

function modelToVirtualCwd(model) {
  return `/ollama-local/${String(model)}`;
}

function modelToSafeDirName(model) {
  const raw = String(model).replace(/[/\\-]+/g, '_');
  return process.platform === 'win32' ? raw.replace(/:/g, '_') : raw;
}

function ensureTranscriptAnchor(model, sessionId) {
  const dir = path.join(SESSION_ANCHOR_DIR, modelToSafeDirName(model));
  const filePath = path.join(dir, `${sessionId}.jsonl`);
  try {
    fs.mkdirSync(dir, { recursive: true });
    if (!fs.existsSync(filePath)) {
      fs.writeFileSync(filePath, '', 'utf8');
    }
    return filePath;
  } catch {
    return null;
  }
}

function removeTranscriptAnchor(filePath) {
  if (!filePath) return;
  try {
    fs.rmSync(filePath, { force: true });
  } catch {
    // Ignore cleanup errors.
  }
}

const MAX_ANCHOR_METADATA_READ_BYTES = 65536;
const MAX_ANCHOR_FORCE_APPEND_BYTES = 32768;

function readPersistedSessionIds() {
  const ids = new Set();
  let readAny = false;
  for (const name of ['vscode-state.json', 'standalone-state.json']) {
    try {
      const data = JSON.parse(fs.readFileSync(path.join(PIXEL_DIR, name), 'utf8'));
      readAny = true;
      if (Array.isArray(data?.agents)) {
        for (const a of data.agents) {
          if (typeof a?.sessionId === 'string' && a.sessionId) {
            ids.add(a.sessionId);
          }
        }
      }
    } catch {
      // Ignore missing or malformed state file.
    }
  }
  return readAny ? ids : null;
}

function ensureAnchorMetadata(filePath, teamName, agentName, { forceAppend = false } = {}) {
  if (!filePath || !teamName || !agentName) return;
  try {
    if (fs.existsSync(filePath)) {
      const stat = fs.statSync(filePath);
      if (forceAppend && stat.size > MAX_ANCHOR_FORCE_APPEND_BYTES) {
        return;
      }
      if (!forceAppend && stat.size <= MAX_ANCHOR_METADATA_READ_BYTES) {
        const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
        for (let i = lines.length - 1; i >= 0; i--) {
          const line = lines[i].trim();
          if (!line) continue;
          try {
            const parsed = JSON.parse(line);
            if (
              parsed &&
              typeof parsed === 'object' &&
              typeof parsed.teamName === 'string' &&
              typeof parsed.agentName === 'string'
            ) {
              if (parsed.teamName === teamName && parsed.agentName === agentName) {
                return;
              }
              break;
            }
          } catch {
            // Ignore malformed trailing lines.
          }
        }
      }
    }
    const record = JSON.stringify({
      type: 'custom-title',
      customTitle: agentName,
      teamName,
      agentName,
    });
    fs.appendFileSync(filePath, `${record}\n`, 'utf8');
  } catch {
    // Best-effort only.
  }
}

function mapToolToHook(toolName, args = {}) {
  if (toolName === 'ollama_run_and_triage') {
    const cmdParts = [args?.command, ...(Array.isArray(args?.args) ? args.args : [])]
      .filter((p) => typeof p === 'string' && p.trim())
      .join(' ');
    return {
      tool_name: 'Bash',
      tool_input: { command: cmdParts || 'run' },
    };
  }
  if (WRITE_TOOLS.has(toolName)) {
    const filePath = args?.output_file || args?.input_file || args?.root_dir || toolName;
    return {
      tool_name: 'Write',
      tool_input: { file_path: String(filePath) },
    };
  }
  const readTarget =
    args?.input_file ||
    args?.repo_path ||
    args?.root_dir ||
    (Array.isArray(args?.files) && args.files[0]) ||
    toolName;
  return {
    tool_name: 'Read',
    tool_input: { file_path: String(readTarget) },
  };
}

function formatLocalAgentName(model) {
  return `🟢 ${String(model)}`;
}

export function createPixelAgentsBridge({ ollamaFetch, defaultModel, defaultEmbedModel, resolveModel }) {
  const enabled =
    process.env.OLLAMA_PIXEL_AGENTS === 'true' || process.env.OLLAMA_PIXEL_AGENTS === '1';
  const mode = (process.env.OLLAMA_PIXEL_AGENTS_MODE || 'installed').toLowerCase() === 'active'
    ? 'active'
    : 'installed';
  const pollMs = Math.max(
    5000,
    Math.min(300000, Number.parseInt(process.env.OLLAMA_PIXEL_AGENTS_POLL_MS || '30000', 10) || 30000)
  );
  const cleanupOnExit =
    process.env.OLLAMA_PIXEL_AGENTS_CLEANUP_ON_EXIT === 'true' ||
    process.env.OLLAMA_PIXEL_AGENTS_CLEANUP_ON_EXIT === '1';

  // serverKey -> Set<model>
  const registeredByServer = new Map();
  // serverKey -> Set<model> confirmed persisted in Pixel Agents state (prevents respawning closed avatars)
  const adoptedByServer = new Map();
  // model -> anchor .jsonl file path (keeps Pixel Agents stale watcher happy)
  const anchorFiles = new Map();
  // Installed model tags returned by /api/tags (for canonicalizing e.g. nomic-embed-text -> :latest)
  const knownInstalledModels = new Set();
  let pollTimer = null;
  let syncing = false;
  let seq = 0;

  function canonicalizeModelName(model) {
    const name = String(model || '');
    if (!name) return name;
    if (knownInstalledModels.has(name)) return name;
    if (!name.includes(':') && knownInstalledModels.has(`${name}:latest`)) {
      return `${name}:latest`;
    }
    return name;
  }

  async function ensureModelRegistered(servers, model, { forceMetadata = false } = {}) {
    if (!servers.length || !model) return;
    const sessionId = modelToSessionId(model);
    const cwd = modelToVirtualCwd(model);

    const targets = servers.filter((s) => {
      const set = registeredByServer.get(s.key);
      return !set || !set.has(model);
    });
    if (targets.length === 0) return;

    const transcriptPath = ensureTranscriptAnchor(model, sessionId);
    if (transcriptPath) anchorFiles.set(model, transcriptPath);

    const results = await postHookEvent(targets, {
      hook_event_name: 'SessionStart',
      session_id: sessionId,
      source: 'resume',
      cwd,
      ...(transcriptPath ? { transcript_path: transcriptPath } : {}),
    });
    const succeededTargets = targets.filter((_, idx) => results[idx] === true);
    if (succeededTargets.length === 0) return;

    await postHookEvent(succeededTargets, {
      hook_event_name: 'Stop',
      session_id: sessionId,
    });

    ensureAnchorMetadata(
      transcriptPath,
      `ollama-local:v2:${model}`,
      formatLocalAgentName(model),
      { forceAppend: forceMetadata }
    );

    for (const s of succeededTargets) {
      if (!registeredByServer.has(s.key)) registeredByServer.set(s.key, new Set());
      registeredByServer.get(s.key).add(model);
    }
  }

  async function syncInstalledModels() {
    if (!enabled || syncing) return;
    syncing = true;
    try {
      const servers = discoverLiveServers();
      const liveKeys = new Set(servers.map((s) => s.key));
      for (const k of Array.from(registeredByServer.keys())) {
        if (!liveKeys.has(k)) registeredByServer.delete(k);
      }
      for (const k of Array.from(adoptedByServer.keys())) {
        if (!liveKeys.has(k)) adoptedByServer.delete(k);
      }
      if (servers.length === 0 || mode !== 'installed') return;

      let installed = [];
      try {
        const tags = await ollamaFetch('/api/tags');
        installed = (tags?.models || []).map((m) => m.name).filter(Boolean);
      } catch {
        return;
      }

      const installedSet = new Set(installed);
      knownInstalledModels.clear();
      for (const m of installed) knownInstalledModels.add(m);

      const persistedIds = readPersistedSessionIds();
      if (persistedIds !== null) {
        for (const s of servers) {
          if (!registeredByServer.has(s.key)) registeredByServer.set(s.key, new Set());
          if (!adoptedByServer.has(s.key)) adoptedByServer.set(s.key, new Set());
          const reg = registeredByServer.get(s.key);
          const adopted = adoptedByServer.get(s.key);
          for (const model of installed) {
            if (persistedIds.has(modelToSessionId(model))) {
              adopted.add(model);
              reg.add(model);
            } else if (reg.has(model) && !adopted.has(model)) {
              // Retry SessionStart+Stop until Pixel Agents panel opens and adopts it.
              reg.delete(model);
            }
          }
        }
      }

      for (const model of installed) {
        await ensureModelRegistered(servers, model, { forceMetadata: true });
      }

      // Emit SessionEnd for any previously registered model that was removed from Ollama.
      for (const s of servers) {
        const reg = registeredByServer.get(s.key);
        if (!reg) continue;
        for (const model of Array.from(reg)) {
          if (!installedSet.has(model)) {
            await postHookEvent([s], {
              hook_event_name: 'SessionEnd',
              session_id: modelToSessionId(model),
              reason: 'model_removed',
            });
            reg.delete(model);
            adoptedByServer.get(s.key)?.delete(model);
          }
        }
      }
      for (const model of Array.from(anchorFiles.keys())) {
        if (!installedSet.has(model)) {
          removeTranscriptAnchor(anchorFiles.get(model));
          anchorFiles.delete(model);
        }
      }
    } finally {
      syncing = false;
    }
  }

  async function onModelActivityStart(explicitModel, toolName, toolArgs) {
    if (!enabled || toolName === 'ollama_stats') return null;
    try {
      const servers = discoverLiveServers();
      if (servers.length === 0) return null;

      const model = canonicalizeModelName(explicitModel);
      if (!model) return null;

      const sawNewServer = servers.some((s) => !registeredByServer.has(s.key));
      await ensureModelRegistered(servers, model, { forceMetadata: true });
      if (mode === 'installed' && sawNewServer) {
        void syncInstalledModels();
      }

      const sessionId = modelToSessionId(model);
      const toolUseId = `ollama-${Date.now()}-${++seq}`;
      const mapped = mapToolToHook(toolName, toolArgs);
      const transcriptPath = anchorFiles.get(model) || ensureTranscriptAnchor(model, sessionId);
      if (transcriptPath) anchorFiles.set(model, transcriptPath);
      const cwd = modelToVirtualCwd(model);

      // Always send SessionStart before PreToolUse (no-op when already seated; ensures adoption after restart).
      await postHookEvent(servers, {
        hook_event_name: 'SessionStart',
        session_id: sessionId,
        source: 'resume',
        cwd,
        ...(transcriptPath ? { transcript_path: transcriptPath } : {}),
      });

      await postHookEvent(servers, {
        hook_event_name: 'PreToolUse',
        session_id: sessionId,
        tool_use_id: toolUseId,
        tool_name: mapped.tool_name,
        tool_input: mapped.tool_input,
        cwd,
        ...(transcriptPath ? { transcript_path: transcriptPath } : {}),
      });

      return { servers, sessionId, toolUseId, model };
    } catch {
      return null;
    }
  }

  async function onToolStart(toolName, toolArgs) {
    if (!enabled || toolName === 'ollama_stats') return null;
    const rawModel =
      typeof resolveModel === 'function'
        ? resolveModel(toolName, toolArgs)
        : toolName === 'ollama_embed'
          ? (typeof toolArgs?.model === 'string' && toolArgs.model) || defaultEmbedModel
          : (typeof toolArgs?.model === 'string' && toolArgs.model) || defaultModel;
    return onModelActivityStart(rawModel, toolName, toolArgs);
  }

  async function onToolEnd(handle, ok) {
    if (!enabled || !handle) return;
    try {
      await postHookEvent(handle.servers, {
        hook_event_name: ok ? 'PostToolUse' : 'PostToolUseFailure',
        session_id: handle.sessionId,
        tool_use_id: handle.toolUseId,
      });
      await postHookEvent(handle.servers, {
        hook_event_name: 'Stop',
        session_id: handle.sessionId,
      });
    } catch {
      // Best-effort only.
    }
  }

  function start() {
    if (!enabled) return;
    void syncInstalledModels();
    if (!pollTimer) {
      pollTimer = setInterval(() => {
        void syncInstalledModels();
      }, pollMs);
      pollTimer.unref();
    }
  }

  async function shutdown() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    if (!enabled || !cleanupOnExit) return;
    try {
      const servers = discoverLiveServers();
      if (servers.length === 0) return;
      for (const s of servers) {
        const reg = registeredByServer.get(s.key);
        if (!reg) continue;
        for (const model of Array.from(reg)) {
          await postHookEvent([s], {
            hook_event_name: 'SessionEnd',
            session_id: modelToSessionId(model),
            reason: 'mcp_shutdown',
          });
        }
        reg.clear();
      }
      for (const filePath of anchorFiles.values()) {
        removeTranscriptAnchor(filePath);
      }
      anchorFiles.clear();
    } catch {
      // Ignore shutdown errors.
    }
  }

  return {
    enabled,
    mode,
    start,
    syncInstalledModels,
    onToolStart,
    onModelActivityStart,
    onToolEnd,
    shutdown,
  };
}
