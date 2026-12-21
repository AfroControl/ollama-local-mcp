#!/usr/bin/env node
/**
 * Zero-dependency Antigravity lifecycle hook -> Pixel Agents (v1.7.0+) bridge.
 *
 * Translates Antigravity camelCase hook events (SessionStart, PreToolUse, PostToolUse, Stop)
 * into Claude-compatible events posted to local Pixel Agents servers discovered in
 * ~/.pixel-agents/servers/*.json (or legacy ~/.pixel-agents/server.json).
 *
 * Protojson safety contract:
 *   - ALWAYS writes 0 bytes to stdout and exits 0.
 *   - Empty stdout means "no hook decision": neither Antigravity 2.0 nor Android Studio
 *     antigravity-acp treats it as a deny/unset decision, and normal permission prompts stay intact.
 *   - Compatible with Node.js >= 18.19.1 (system /usr/bin/node friendly).
 */

import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const PIXEL_DIR = path.join(os.homedir(), '.pixel-agents');
const SERVERS_DIR = path.join(PIXEL_DIR, 'servers');
const LEGACY_SERVER_JSON = path.join(PIXEL_DIR, 'server.json');
const CLOUD_ANCHOR_ROOT = path.join(PIXEL_DIR, 'ollama-anchors', 'cloud');
const HOOK_PATH = '/api/hooks/claude';
const REQUEST_TIMEOUT_MS = 800;
const IN_FLATPAK = fs.existsSync('/.flatpak-info');

const EDIT_TOOLS = new Set([
  'edit_file',
  'write_file',
  'replace_file_content',
  'multi_replace_file_content',
]);

const SEARCH_TOOLS = new Set([
  'grep_search',
  'find_by_name',
  'search_web',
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
          servers.push({ port: entry.port, token: entry.token });
        }
      } catch {
        // Ignore malformed server file.
      }
    }
  } catch {
    // Registry directory unavailable; check legacy server.json.
  }

  if (servers.length > 0) return servers;

  try {
    const legacy = JSON.parse(fs.readFileSync(LEGACY_SERVER_JSON, 'utf8'));
    if (isValidServerTarget(legacy) && isProcessAlive(legacy.pid)) {
      return [{ port: legacy.port, token: legacy.token }];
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
          resolve();
        }
      );
      req.on('error', () => resolve());
      req.on('timeout', () => {
        req.destroy();
        resolve();
      });
      req.end(bodyStr);
    } catch {
      resolve();
    }
  });
}

async function postHookEvent(servers, payload) {
  if (!servers.length) return;
  const bodyStr = JSON.stringify(payload);
  await Promise.all(servers.map((s) => postToServer(s, bodyStr)));
}

function safeDirName(name) {
  const cleaned = String(name || 'Antigravity').replace(/[/\\]+/g, '_').trim() || 'Antigravity';
  return process.platform === 'win32' ? cleaned.replace(/:/g, '-') : cleaned;
}

function ensureAnchorFile(workspaceName, sessionId) {
  const dir = path.join(CLOUD_ANCHOR_ROOT, safeDirName(workspaceName));
  const filePath = path.join(dir, `${sessionId}.jsonl`);
  let existed = false;
  try {
    fs.mkdirSync(dir, { recursive: true });
    existed = fs.existsSync(filePath);
    if (!existed) {
      fs.writeFileSync(filePath, '', 'utf8');
    }
  } catch {
    return { filePath: null, existed: true };
  }
  return { filePath, existed };
}

const MAX_ANCHOR_METADATA_READ_BYTES = 65536;
const MAX_ANCHOR_FORCE_APPEND_BYTES = 32768;
const MAX_MODEL_LABEL_LENGTH = 36;
const GENERIC_MODEL_NAMES = /^(auto|default|unknown)$/i;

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

function sanitizeModelLabel(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, MAX_MODEL_LABEL_LENGTH);
}

function resolveCloudModelLabel(data) {
  const envLabel = sanitizeModelLabel(process.env.OLLAMA_PIXEL_AGENTS_CLOUD_LABEL);
  if (envLabel) return envLabel;

  for (const candidate of [data?.modelName, data?.model]) {
    const cleaned = sanitizeModelLabel(candidate);
    if (cleaned && !GENERIC_MODEL_NAMES.test(cleaned)) {
      return cleaned;
    }
  }

  return 'Antigravity Cloud';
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

function mapTool(toolCall) {
  const name = typeof toolCall?.name === 'string' ? toolCall.name : 'tool';
  const args = toolCall && typeof toolCall.args === 'object' && toolCall.args !== null ? toolCall.args : {};

  if (name === 'run_command') {
    return {
      tool_name: 'Bash',
      tool_input: { command: String(args.CommandLine || 'command') },
    };
  }
  if (EDIT_TOOLS.has(name)) {
    return {
      tool_name: 'Edit',
      tool_input: { file_path: String(args.Path || args.TargetFile || 'file') },
    };
  }
  if (SEARCH_TOOLS.has(name)) {
    return {
      tool_name: 'Grep',
      tool_input: { pattern: String(args.Query || args.query || 'search') },
    };
  }
  if (name === 'call_mcp_tool') {
    // Never map to Task so MCP calls do not spawn fake subagents.
    const mcpName = typeof args.ToolName === 'string' ? args.ToolName : 'tool';
    return {
      tool_name: 'Read',
      tool_input: { file_path: `mcp:${mcpName}` },
    };
  }
  return {
    tool_name: 'Read',
    tool_input: { file_path: String(args.Path || name) },
  };
}

function readStdin() {
  return new Promise((resolve) => {
    let raw = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      raw += chunk;
    });
    process.stdin.on('end', () => resolve(raw));
    process.stdin.on('error', () => resolve(''));
  });
}

async function main() {
  const servers = discoverLiveServers();
  if (servers.length === 0) return;

  const raw = await readStdin();
  if (!raw.trim()) return;

  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    return;
  }

  const eventName = data?.hookEventName;
  if (typeof eventName !== 'string') return;

  const convId = typeof data.conversationId === 'string' && data.conversationId ? data.conversationId : 'default';
  const sessionId = `antigravity-${convId.replace(/[^a-zA-Z0-9._-]+/g, '_')}`;
  const cwd =
    (typeof data.cwd === 'string' && data.cwd) ||
    (Array.isArray(data.workspacePaths) && typeof data.workspacePaths[0] === 'string' && data.workspacePaths[0]) ||
    process.cwd();
  const workspaceName = path.basename(cwd) || 'Antigravity';
  const modelLabel = resolveCloudModelLabel(data);
  const displayLabel = `🔵 ${modelLabel}`;
  const teamName = `antigravity:v2:${modelLabel}`;

  if (eventName === 'SessionStart') {
    const { filePath } = ensureAnchorFile(workspaceName, sessionId);
    await postHookEvent(servers, {
      hook_event_name: 'SessionStart',
      session_id: sessionId,
      source: 'resume',
      cwd,
      ...(filePath ? { transcript_path: filePath } : {}),
    });
    await postHookEvent(servers, {
      hook_event_name: 'Stop',
      session_id: sessionId,
    });
    ensureAnchorMetadata(filePath, teamName, displayLabel, { forceAppend: true });
  } else if (eventName === 'PreToolUse') {
    const { filePath, existed } = ensureAnchorFile(workspaceName, sessionId);
    const persistedIds = readPersistedSessionIds();
    const needsAdoption = persistedIds === null ? !existed : !persistedIds.has(sessionId);

    // Always send SessionStart before PreToolUse (no-op when seated; ensures adoption after restart).
    await postHookEvent(servers, {
      hook_event_name: 'SessionStart',
      session_id: sessionId,
      source: 'resume',
      cwd,
      ...(filePath ? { transcript_path: filePath } : {}),
    });
    const mapped = mapTool(data.toolCall);
    const toolUseId =
      typeof data.toolCall?.id === 'string' && data.toolCall.id
        ? data.toolCall.id
        : `agy-${Date.now()}`;
    await postHookEvent(servers, {
      hook_event_name: 'PreToolUse',
      session_id: sessionId,
      tool_use_id: toolUseId,
      tool_name: mapped.tool_name,
      tool_input: mapped.tool_input,
      cwd,
      ...(filePath ? { transcript_path: filePath } : {}),
    });
    ensureAnchorMetadata(filePath, teamName, displayLabel, { forceAppend: needsAdoption });
  } else if (eventName === 'PostToolUse') {
    const toolUseId =
      typeof data.toolCall?.id === 'string' && data.toolCall.id
        ? data.toolCall.id
        : 'current';
    await postHookEvent(servers, {
      hook_event_name: data.error ? 'PostToolUseFailure' : 'PostToolUse',
      session_id: sessionId,
      tool_use_id: toolUseId,
    });
  } else if (eventName === 'Stop') {
    await postHookEvent(servers, {
      hook_event_name: 'Stop',
      session_id: sessionId,
    });
  }
}

main()
  .catch(() => {
    // Fail open silently.
  })
  .finally(() => {
    process.exit(0);
  });
