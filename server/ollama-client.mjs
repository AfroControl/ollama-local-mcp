/**
 * Native HTTP/HTTPS Ollama transport, request runners, and shared text/file utilities
 * for ollama-local MCP server.
 */

import fs from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import {
  DEFAULT_KEEP_ALIVE,
  OLLAMA_FAST_TIMEOUT_MS,
  OLLAMA_HOST,
  OLLAMA_REQUEST_TIMEOUT_MS,
} from './config.mjs';

export async function ollamaFetch(urlPath, options = {}) {
  const urlObj = new URL(urlPath, `${OLLAMA_HOST}/`);
  const transport = urlObj.protocol === 'https:' ? https : http;
  const isFastEndpoint =
    urlPath === '/api/version' || urlPath === '/api/ps' || urlPath === '/api/tags';
  const timeoutMs =
    typeof options.timeoutMs === 'number' && options.timeoutMs > 0
      ? options.timeoutMs
      : isFastEndpoint
        ? OLLAMA_FAST_TIMEOUT_MS
        : OLLAMA_REQUEST_TIMEOUT_MS;

  const bodyBuf =
    options.body !== undefined && options.body !== null
      ? Buffer.isBuffer(options.body)
        ? options.body
        : Buffer.from(String(options.body), 'utf8')
      : null;

  const headers = {
    'Content-Type': 'application/json',
    ...(options.headers || {}),
  };
  if (bodyBuf) {
    headers['Content-Length'] = bodyBuf.length;
  }

  let statusCode;
  let text;
  try {
    ({ statusCode, text } = await new Promise((resolve, reject) => {
      const req = transport.request(
        {
          protocol: urlObj.protocol,
          hostname: urlObj.hostname,
          port: urlObj.port || (urlObj.protocol === 'https:' ? 443 : 80),
          path: `${urlObj.pathname}${urlObj.search}`,
          method: options.method || 'GET',
          headers,
        },
        (res) => {
          const chunks = [];
          res.on('data', (chunk) => chunks.push(chunk));
          res.on('end', () => {
            resolve({
              statusCode: res.statusCode || 0,
              text: Buffer.concat(chunks).toString('utf8'),
            });
          });
          res.on('error', reject);
        }
      );

      req.setTimeout(timeoutMs, () => {
        const timeoutErr = new Error(`Request timed out after ${timeoutMs}ms`);
        timeoutErr.code = 'OLLAMA_TIMEOUT';
        req.destroy(timeoutErr);
      });

      req.on('error', reject);
      if (bodyBuf) {
        req.write(bodyBuf);
      }
      req.end();
    }));
  } catch (err) {
    if (err?.code === 'OLLAMA_TIMEOUT') {
      throw new Error(
        `Ollama request to ${urlPath} timed out after ${Math.round(timeoutMs / 1000)}s. Increase OLLAMA_REQUEST_TIMEOUT_MS or reduce input size.`
      );
    }
    const cause = err?.code || err?.cause?.code || err?.message || String(err);
    throw new Error(
      `Cannot connect to Ollama at ${OLLAMA_HOST} (${cause}). Make sure Ollama is running (e.g. "ollama serve").`
    );
  }

  let data;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { raw: text };
  }

  if (statusCode < 200 || statusCode >= 300) {
    const msg = data?.error || text || `HTTP ${statusCode}`;
    const err = new Error(`Ollama API error (${statusCode}): ${msg}`);
    err.status = statusCode;
    throw err;
  }
  return data;
}

export function buildOptions(args = {}) {
  const opts = {};
  if (typeof args.temperature === 'number') opts.temperature = args.temperature;
  if (typeof args.max_tokens === 'number') opts.num_predict = args.max_tokens;
  if (typeof args.num_ctx === 'number') opts.num_ctx = args.num_ctx;
  if (typeof args.repeat_penalty === 'number') opts.repeat_penalty = args.repeat_penalty;
  return Object.keys(opts).length > 0 ? opts : undefined;
}

export function applyCommonTopLevel(body, args = {}) {
  if (typeof args.think === 'boolean') body.think = args.think;
  if (args.keep_alive !== undefined) body.keep_alive = args.keep_alive;
  else if (DEFAULT_KEEP_ALIVE !== undefined) body.keep_alive = DEFAULT_KEEP_ALIVE;
}

export async function loadImagesBase64(imagePaths) {
  if (!Array.isArray(imagePaths) || imagePaths.length === 0) return [];
  const images = [];
  for (const imgPath of imagePaths) {
    if (typeof imgPath !== 'string' || !imgPath.trim()) {
      throw new Error(`Invalid image path: ${JSON.stringify(imgPath)}`);
    }
    const buf = await fs.readFile(imgPath);
    images.push(buf.toString('base64'));
  }
  return images;
}

export async function resolveInputText(inlineText, inputFile) {
  let content = inlineText || '';
  if (inputFile) {
    const fileContent = await fs.readFile(inputFile, 'utf8');
    content = content ? `${content}\n\n${fileContent}` : fileContent;
  }
  return content;
}

export function stripMarkdownCodeFences(text) {
  const trimmed = String(text ?? '').trim();
  const match = trimmed.match(/^```(?:[a-zA-Z0-9_-]+)?\s*\n([\s\S]*?)\n```$/);
  return match ? match[1].trim() : text;
}

export function validateJsonString(text) {
  try {
    const parsed = JSON.parse(text);
    return { valid: true, parsed };
  } catch (err) {
    return { valid: false, error: err?.message || String(err) };
  }
}

export async function isBinaryBuffer(filePath) {
  let fh;
  try {
    fh = await fs.open(filePath, 'r');
    const buf = Buffer.alloc(1024);
    const { bytesRead } = await fh.read(buf, 0, 1024, 0);
    for (let i = 0; i < bytesRead; i += 1) {
      if (buf[i] === 0) return true;
    }
    return false;
  } finally {
    if (fh) await fh.close();
  }
}

export function capToolOutput(text, maxChars = 12000) {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n... [truncated; total length: ${text.length} chars]`;
}

export function trimLogDeterministically(text, maxChars = 40000) {
  if (text.length <= maxChars) return text;

  const headBudget = Math.floor(maxChars * 0.25);
  const tailBudget = Math.floor(maxChars * 0.45);
  const errorBudget = Math.max(0, maxChars - headBudget - tailBudget - 300);

  const head = text.slice(0, headBudget);
  const tail = text.slice(text.length - tailBudget);
  const middle = text.slice(headBudget, text.length - tailBudget);

  const errorPattern = /error|exception|fatal|fail|caused by|panic|traceback|at\s+\S+:\d+/i;
  const matchedLines = [];
  let used = 0;
  for (const line of middle.split('\n')) {
    if (errorPattern.test(line)) {
      const nextLen = line.length + 1;
      if (used + nextLen > errorBudget) break;
      matchedLines.push(line);
      used += nextLen;
    }
  }

  const parts = [
    head,
    `\n... [middle truncated; original length: ${text.length} chars] ...`,
  ];
  if (matchedLines.length > 0) {
    parts.push(`\n[extracted error/stack lines from middle]\n${matchedLines.join('\n')}`);
  }
  parts.push(`\n... [tail of log] ...\n${tail}`);
  return parts.join('\n');
}

export function createOllamaRunners({ recordStats }) {
  async function runGenerateRaw(body, toolName = 'ollama_generate') {
    const data = await ollamaFetch('/api/generate', {
      method: 'POST',
      body: JSON.stringify(body),
    });
    await recordStats(toolName, body.model, data);
    return data;
  }

  async function runChatRaw(body, toolName = 'ollama_chat') {
    const data = await ollamaFetch('/api/chat', {
      method: 'POST',
      body: JSON.stringify(body),
    });
    await recordStats(toolName, body.model, data);
    return data;
  }

  async function runEmbedRaw(body, toolName = 'ollama_embed') {
    let data;
    try {
      data = await ollamaFetch('/api/embed', {
        method: 'POST',
        body: JSON.stringify(body),
      });
    } catch (err) {
      const msg = err?.message || String(err);
      if (err?.status === 404 || /not found/i.test(msg)) {
        throw new Error(
          `Embedding model "${body.model}" is not installed in Ollama. Pull it with "ollama pull ${body.model}" or pass an installed embedding model via the "model" parameter.`
        );
      }
      throw err;
    }
    await recordStats(toolName, body.model, data);
    return data;
  }

  async function runGenerateWithContextRetry(buildBody, initialLimit, toolName) {
    const factors = [1.0, 0.6, 0.35, 0.2];
    const limits = [];
    for (const factor of factors) {
      const candidate = Math.max(1000, Math.floor(initialLimit * factor));
      if (limits.length === 0 || candidate < limits[limits.length - 1]) {
        limits.push(candidate);
      }
    }
    let lastErr;
    for (let i = 0; i < limits.length; i += 1) {
      try {
        return await runGenerateRaw(buildBody(limits[i]), toolName);
      } catch (err) {
        lastErr = err;
        const isContextOverflow = /context length|exceeds.*context|too long/i.test(err?.message || '');
        if (!isContextOverflow || i === limits.length - 1) {
          throw err;
        }
      }
    }
    throw lastErr;
  }

  return {
    runGenerateRaw,
    runChatRaw,
    runEmbedRaw,
    runGenerateWithContextRetry,
  };
}
