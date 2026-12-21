#!/usr/bin/env node
/**
 * Zero-dependency setup & doctor CLI for ollama-local-mcp (v1.6.0).
 *
 * Detects OS, RAM, GPU/VRAM, exact Node.js binary path (nvm/fnm/Flatpak friendly),
 * checks local/remote Ollama reachability, recommends a hardware-appropriate model,
 * and prints a ready-to-paste mcp.json configuration.
 */

import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_PATH = path.resolve(__dirname, '..', 'server', 'index.mjs');

function parseArgs(argv) {
  const opts = {
    client: 'generic',
    groups: null,
    allowWrite: false,
    allowRun: false,
    host: process.env.OLLAMA_HOST || 'http://localhost:11434',
    model: null,
    json: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--help' || a === '-h') opts.help = true;
    else if (a === '--json') opts.json = true;
    else if (a === '--allow-write') opts.allowWrite = true;
    else if (a === '--allow-run') opts.allowRun = true;
    else if (a === '--client' && argv[i + 1]) opts.client = argv[++i];
    else if (a.startsWith('--client=')) opts.client = a.slice('--client='.length);
    else if (a === '--groups' && argv[i + 1]) opts.groups = argv[++i];
    else if (a.startsWith('--groups=')) opts.groups = a.slice('--groups='.length);
    else if (a === '--host' && argv[i + 1]) opts.host = argv[++i];
    else if (a.startsWith('--host=')) opts.host = a.slice('--host='.length);
    else if (a === '--model' && argv[i + 1]) opts.model = argv[++i];
    else if (a.startsWith('--model=')) opts.model = a.slice('--model='.length);
  }
  return opts;
}

function detectGpu() {
  if (process.platform === 'darwin' && process.arch === 'arm64') {
    const totalGb = Math.round(os.totalmem() / 1024 ** 3);
    return { vendor: 'Apple Silicon', name: 'Unified Memory', vram_gb: totalGb };
  }
  try {
    const out = execFileSync(
      'nvidia-smi',
      ['--query-gpu=name,memory.total', '--format=csv,noheader,nounits'],
      { encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] }
    ).trim();
    if (out) {
      const firstLine = out.split('\n')[0];
      const [name, memMb] = firstLine.split(',').map((s) => s.trim());
      const vramGb = Math.round((Number(memMb) || 0) / 1024);
      return { vendor: 'NVIDIA', name: name || 'GPU', vram_gb: vramGb };
    }
  } catch {
    // nvidia-smi not present or unavailable.
  }
  return null;
}

function recommendProfile(ramGb, gpu) {
  const isApple = gpu?.vendor === 'Apple Silicon';
  const vramGb = gpu?.vram_gb || 0;

  if (vramGb >= 14 || (isApple && ramGb >= 32)) {
    return {
      tier: 'power',
      model: 'gemma4:26b',
      fallback_model: 'gemma4:e4b',
      reason: isApple
        ? `Apple Silicon with ${ramGb} GB unified memory`
        : `GPU with ${vramGb} GB VRAM`,
    };
  }
  if (vramGb >= 6 || ramGb >= 15) {
    return {
      tier: 'balanced',
      model: 'gemma4:e4b',
      fallback_model: 'gemma3:4b',
      reason: vramGb >= 6
        ? `GPU with ${vramGb} GB VRAM`
        : `${ramGb} GB system RAM`,
    };
  }
  return {
    tier: 'lite',
    model: 'gemma3:4b',
    fallback_model: 'qwen2.5:3b',
    reason: `${ramGb} GB RAM / no high-VRAM GPU detected`,
  };
}

async function checkOllama(host) {
  const base = host.replace(/\/+$/, '');
  try {
    const [verRes, tagsRes, psRes] = await Promise.all([
      fetch(`${base}/api/version`, { signal: AbortSignal.timeout(3000) }),
      fetch(`${base}/api/tags`, { signal: AbortSignal.timeout(3000) }),
      fetch(`${base}/api/ps`, { signal: AbortSignal.timeout(3000) }).catch(() => null),
    ]);
    if (!verRes.ok || !tagsRes.ok) {
      return { reachable: false, host: base, error: `HTTP ${verRes.status}/${tagsRes.status}` };
    }
    const ver = await verRes.json();
    const tags = await tagsRes.json();
    const ps = psRes && psRes.ok ? await psRes.json() : { models: [] };
    return {
      reachable: true,
      host: base,
      version: ver.version || 'unknown',
      installed_models: (tags.models || []).map((m) => m.name),
      loaded_models: (ps.models || []).map((m) => m.name),
    };
  } catch (err) {
    return {
      reachable: false,
      host: base,
      error: err?.cause?.code || err?.message || String(err),
    };
  }
}

function clientHint(client) {
  switch (client) {
    case 'android-studio':
      return 'Android Studio: Settings > Tools > AI > MCP Servers > Enable MCP Servers > Add via JSON. Absolute node path prevents nvm/fnm/Flatpak PATH issues.';
    case 'antigravity':
      return 'Antigravity: Save this block as mcp_config.json inside ~/.gemini/config/plugins/ollama-local/ and restart Antigravity.';
    case 'claude-code':
      return 'Claude Code: Add this block to .mcp.json in your project root and copy rules/AGENTS.md into CLAUDE.md.';
    case 'cursor':
      return 'Cursor: Add this block to ~/.cursor/mcp.json (or .cursor/mcp.json) and adapt rules/AGENTS.md as a rule file.';
    default:
      return 'Paste the mcpServers block below into your MCP client configuration and restart the client.';
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(
      [
        'Usage: node cli/setup.mjs [options]',
        '',
        'Options:',
        '  --client <name>   generic | antigravity | android-studio | claude-code | cursor',
        '  --groups <csv>    Optional OLLAMA_TOOL_GROUPS filter (e.g. core,agent,qa)',
        '  --allow-write     Set OLLAMA_ALLOW_WRITE="true" in generated config',
        '  --allow-run       Set OLLAMA_ALLOW_RUN="true" in generated config',
        '  --host <url>      Ollama host URL (default: http://localhost:11434)',
        '  --model <tag>     Override recommended OLLAMA_DEFAULT_MODEL',
        '  --json            Output full diagnostic report as JSON',
        '  --help, -h        Show this help',
      ].join('\n')
    );
    return;
  }

  const nodeVersion = process.version;
  const nodeMajor = Number.parseInt(nodeVersion.replace(/^v/, '').split('.')[0], 10);
  const nodePath = process.execPath;
  const usesVersionManager = /[\\/.](nvm|fnm|asdf|volta)[\\/]/i.test(nodePath);

  const ramGb = Math.round(os.totalmem() / 1024 ** 3);
  const cpuCores = os.cpus().length;
  const gpu = detectGpu();
  const recommendation = recommendProfile(ramGb, gpu);
  const selectedModel = opts.model || recommendation.model;
  const vramTuningTip =
    gpu && gpu.vendor === 'NVIDIA' && gpu.vram_gb > 0 && gpu.vram_gb <= 8
      ? {
          reason: `Detected ${gpu.name} (${gpu.vram_gb} GB VRAM) with ${ramGb} GB RAM`,
          ollama_env: {
            OLLAMA_FLASH_ATTENTION: '1',
            OLLAMA_KV_CACHE_TYPE: 'q8_0',
            ...(ramGb >= 16 ? { OLLAMA_KEEP_ALIVE: '30m', OLLAMA_MAX_LOADED_MODELS: '2' } : {}),
          },
          note: 'Enable flash attention + q8_0 KV cache on the Ollama service so more layers fit in VRAM instead of slower system RAM.',
        }
      : null;

  const ollama = await checkOllama(opts.host);
  const hasModel =
    ollama.reachable &&
    ollama.installed_models.some((m) => m === selectedModel || m.startsWith(`${selectedModel}:`));
  const hasEmbed =
    ollama.reachable &&
    ollama.installed_models.some((m) => m === 'nomic-embed-text' || m.startsWith('nomic-embed-text:'));

  const env = {
    OLLAMA_HOST: opts.host.replace(/\/+$/, ''),
    OLLAMA_DEFAULT_MODEL: selectedModel,
    OLLAMA_EMBED_MODEL: 'nomic-embed-text',
    OLLAMA_ALLOW_WRITE: opts.allowWrite ? 'true' : 'false',
    OLLAMA_ALLOW_RUN: opts.allowRun ? 'true' : 'false',
  };
  if (opts.groups) env.OLLAMA_TOOL_GROUPS = opts.groups;

  const mcpConfig = {
    mcpServers: {
      'ollama-local': {
        command: nodePath,
        args: [SERVER_PATH],
        env,
      },
    },
  };

  const pullCommands = [];
  if (!hasModel) pullCommands.push(`ollama pull ${selectedModel}`);
  if (!hasEmbed) pullCommands.push('ollama pull nomic-embed-text');

  const report = {
    node: {
      version: nodeVersion,
      supported: nodeMajor >= 18,
      path: nodePath,
      uses_version_manager: usesVersionManager,
    },
    hardware: {
      platform: `${process.platform} ${process.arch}`,
      cpu_cores: cpuCores,
      ram_gb: ramGb,
      gpu,
    },
    recommendation,
    selected_model: selectedModel,
    vram_tuning_tip: vramTuningTip,
    ollama,
    pull_commands: pullCommands,
    client: opts.client,
    client_hint: clientHint(opts.client),
    mcp_config: mcpConfig,
  };

  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  console.log('ollama-local-mcp Setup & Doctor (v1.6.0)');
  console.log('----------------------------------------');
  console.log(`Node.js:  ${nodeVersion} (${nodeMajor >= 18 ? 'OK' : 'UPGRADE TO >=18!'}) — ${nodePath}`);
  if (usesVersionManager) {
    console.log('          Note: version manager detected (nvm/fnm/asdf/volta); absolute path is set below for GUI/Flatpak IDEs.');
  }
  console.log(`System:   ${process.platform} ${process.arch} | ${cpuCores} CPUs | ${ramGb} GB RAM`);
  console.log(`GPU:      ${gpu ? `${gpu.vendor} ${gpu.name} (${gpu.vram_gb} GB)` : 'none detected (CPU mode)'}`);
  console.log(`Profile:  ${recommendation.tier} -> recommended "${recommendation.model}" (${recommendation.reason})`);
  console.log(`Ollama:   ${ollama.reachable ? `running v${ollama.version} at ${ollama.host}` : `UNREACHABLE at ${ollama.host} (${ollama.error})`}`);
  if (ollama.reachable) {
    console.log(`Models:   ${ollama.installed_models.length ? ollama.installed_models.join(', ') : '(none)'}`);
    console.log(`Target:   ${selectedModel} (${hasModel ? 'installed' : 'NOT installed'}) | nomic-embed-text (${hasEmbed ? 'installed' : 'optional, not installed'})`);
  }
  if (pullCommands.length > 0) {
    console.log('\nSuggested pull commands:');
    for (const cmd of pullCommands) console.log(`  ${cmd}`);
  }
  if (vramTuningTip) {
    const envPairs = Object.entries(vramTuningTip.ollama_env)
      .map(([k, v]) => `${k}=${v}`)
      .join(' ');
    console.log(`\nPerformance tip (${vramTuningTip.reason}):`);
    console.log(`  ${vramTuningTip.note}`);
    console.log(`  Recommended Ollama daemon env: ${envPairs}`);
  }
  console.log(`\n${clientHint(opts.client)}`);
  console.log('\nReady-to-paste mcp.json:');
  console.log(JSON.stringify(mcpConfig, null, 2));
}

main().catch((err) => {
  console.error(`Error: ${err?.message || String(err)}`);
  process.exit(1);
});
