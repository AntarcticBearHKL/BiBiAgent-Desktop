'use strict';

/**
 * Self-test for electron/provider-runtime.cjs (Node built-ins only).
 *
 *   node scripts/provider-runtime-selftest.cjs
 *
 * Starts a local multi-protocol mock upstream and a provider runtime, then checks:
 *   - request/response translation for all 5 protocols (non-stream, stream, tools, usage)
 *   - the OpenAI-compatible engine gateway (streaming + non-streaming + errors)
 *   - provider state persistence, resolution and legacy fallback
 *   - /api/health, /api/state, /api/provider/summary, /api/provider/test,
 *     /api/provider/discover, /api/provider/chat and the static settings assets
 */

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

const runtimeModule = require('../electron/provider-runtime.cjs');
const { createProviderRuntime, loadActiveConfig, providerSummary, PROTOCOLS } = runtimeModule;

const ROOT = path.resolve(__dirname, '..');
const ASSETS_DIR = path.join(ROOT, 'assets', 'provider');
const TINY_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const TINY_DATA_URL = 'data:image/png;base64,' + TINY_PNG_B64;

const EXPECT = {
  'openai-chat': { text: 'Hello openai-chat', reasoning: 'think openai-chat', input: 11, output: 7, total: 18, cached: 3, cacheWrite: 0, reasoningTokens: 2, toolId: 'call_openai' },
  'openai-responses': { text: 'Hello openai-responses', reasoning: 'plan responses', input: 9, output: 6, total: 15, cached: 4, cacheWrite: 0, reasoningTokens: 3, toolId: 'call_resp' },
  'anthropic-messages': { text: 'Hello anthropic-messages', reasoning: 'plan anthropic', input: 10, output: 5, total: 18, cached: 2, cacheWrite: 1, reasoningTokens: 0, toolId: 'toolu_1' },
  'google-generative': { text: 'Hello google-generative', reasoning: 'plan gemini', input: 9, output: 4, total: 13, cached: 2, cacheWrite: 0, reasoningTokens: 1, toolId: 'call_100' },
  'google-interactions': { text: 'Hello google-interactions', reasoning: 'plan interactions', input: 12, output: 6, total: 18, cached: 3, cacheWrite: 0, reasoningTokens: 2, toolId: 'fc_1' },
};

const TOOL_SCHEMA = {
  type: 'object',
  properties: { ok: { type: 'string' } },
  required: ['ok'],
  additionalProperties: false,
};

const OPENAI_TOOLS = [{
  type: 'function',
  function: { name: 'ping_tool', description: 'Report a ping', parameters: TOOL_SCHEMA },
}];

// ---------------------------------------------------------------------------
// Mock upstream server (one server pretending to be all five provider APIs)
// ---------------------------------------------------------------------------

function sseData(obj) {
  return 'data: ' + JSON.stringify(obj) + '\n\n';
}

function sseEvent(event, obj) {
  return 'event: ' + event + '\ndata: ' + JSON.stringify(obj) + '\n\n';
}

function sendJson(res, status, obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(body.length),
  });
  res.end(body);
}

function sendSse(res, frames) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    'Transfer-Encoding': 'chunked',
  });
  for (const frame of frames) res.write(frame);
  res.end();
}

function bodyHasTools(body) {
  return !!(body && Array.isArray(body.tools) && body.tools.length > 0);
}

function mockOpenAiChat(res, body) {
  const e = EXPECT['openai-chat'];
  const hasTools = bodyHasTools(body);
  const stream = body.stream === true;
  const usage = {
    prompt_tokens: e.input,
    completion_tokens: e.output,
    total_tokens: e.total,
    prompt_tokens_details: { cached_tokens: e.cached },
    completion_tokens_details: { reasoning_tokens: e.reasoningTokens },
  };
  const base = { id: 'chatcmpl-mock', model: body.model };
  if (!stream) {
    if (hasTools) {
      sendJson(res, 200, {
        ...base, object: 'chat.completion',
        choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [{ id: 'call_openai', type: 'function', function: { name: 'ping_tool', arguments: '{"ok":"yes"}' } }] }, finish_reason: 'tool_calls' }],
        usage,
      });
    } else {
      sendJson(res, 200, {
        ...base, object: 'chat.completion',
        choices: [{ index: 0, message: { role: 'assistant', content: e.text, reasoning_content: e.reasoning }, finish_reason: 'stop' }],
        usage,
      });
    }
    return;
  }
  const frames = [];
  if (hasTools) {
    frames.push(sseData({ ...base, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call_openai', type: 'function', function: { name: 'ping_tool', arguments: '' } }] }, finish_reason: null }] }));
    frames.push(sseData({ ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '{"ok":' } }] }, finish_reason: null }] }));
    frames.push(sseData({ ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"yes"}' } }] }, finish_reason: null }] }));
    frames.push(sseData({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }));
  } else {
    frames.push(sseData({ ...base, choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: e.reasoning }, finish_reason: null }] }));
    frames.push(sseData({ ...base, choices: [{ index: 0, delta: { content: 'Hello ' }, finish_reason: null }] }));
    frames.push(sseData({ ...base, choices: [{ index: 0, delta: { content: 'openai-chat' }, finish_reason: null }] }));
    frames.push(sseData({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }));
  }
  frames.push(sseData({ ...base, choices: [], usage }));
  frames.push('data: [DONE]\n\n');
  sendSse(res, frames);
}

function mockOpenAiResponses(res, body) {
  const e = EXPECT['openai-responses'];
  const hasTools = bodyHasTools(body);
  const stream = body.stream === true;
  const usage = {
    input_tokens: e.input,
    output_tokens: e.output,
    total_tokens: e.total,
    input_tokens_details: { cached_tokens: e.cached },
    output_tokens_details: { reasoning_tokens: e.reasoningTokens },
  };
  if (!stream) {
    const output = hasTools
      ? [{ type: 'function_call', call_id: 'call_resp', name: 'ping_tool', arguments: '{"ok":"yes"}' }]
      : [
        { type: 'reasoning', summary: [{ type: 'summary_text', text: e.reasoning }] },
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: e.text }] },
      ];
    sendJson(res, 200, { id: 'resp_mock', object: 'response', status: 'completed', model: body.model, output, usage });
    return;
  }
  const frames = [];
  if (hasTools) {
    frames.push(sseEvent('response.output_item.added', { type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', call_id: 'call_resp', name: 'ping_tool', arguments: '' } }));
    frames.push(sseEvent('response.function_call_arguments.delta', { type: 'response.function_call_arguments.delta', item_id: 'call_resp', output_index: 0, delta: '{"ok":' }));
    frames.push(sseEvent('response.function_call_arguments.delta', { type: 'response.function_call_arguments.delta', item_id: 'call_resp', output_index: 0, delta: '"yes"}' }));
    frames.push(sseEvent('response.function_call_arguments.done', { type: 'response.function_call_arguments.done', item_id: 'call_resp', output_index: 0, arguments: '{"ok":"yes"}' }));
    frames.push(sseEvent('response.output_item.done', { type: 'response.output_item.done', output_index: 0, item: { type: 'function_call', call_id: 'call_resp', name: 'ping_tool', arguments: '{"ok":"yes"}' } }));
    frames.push(sseEvent('response.completed', { type: 'response.completed', response: { id: 'resp_mock', status: 'completed', output: [], usage } }));
  } else {
    frames.push(sseEvent('response.reasoning_summary_text.delta', { type: 'response.reasoning_summary_text.delta', delta: e.reasoning }));
    frames.push(sseEvent('response.output_text.delta', { type: 'response.output_text.delta', delta: 'Hello ' }));
    frames.push(sseEvent('response.output_text.delta', { type: 'response.output_text.delta', delta: 'openai-responses' }));
    frames.push(sseEvent('response.completed', { type: 'response.completed', response: { id: 'resp_mock', status: 'completed', output: [], usage } }));
  }
  sendSse(res, frames);
}

function mockAnthropic(res, body) {
  const e = EXPECT['anthropic-messages'];
  const hasTools = bodyHasTools(body);
  const stream = body.stream === true;
  const usage = {
    input_tokens: e.input,
    output_tokens: e.output,
    cache_read_input_tokens: e.cached,
    cache_creation_input_tokens: e.cacheWrite,
  };
  if (!stream) {
    const content = hasTools
      ? [{ type: 'tool_use', id: 'toolu_1', name: 'ping_tool', input: { ok: 'yes' } }]
      : [{ type: 'thinking', thinking: e.reasoning }, { type: 'text', text: e.text }];
    sendJson(res, 200, { id: 'msg_mock', type: 'message', role: 'assistant', model: body.model, content, stop_reason: hasTools ? 'tool_use' : 'end_turn', usage });
    return;
  }
  const frames = [];
  frames.push(sseEvent('message_start', { type: 'message_start', message: { id: 'msg_mock', type: 'message', role: 'assistant', model: body.model, content: [], usage: { input_tokens: e.input, output_tokens: 0, cache_read_input_tokens: e.cached, cache_creation_input_tokens: e.cacheWrite } } }));
  let idx = 0;
  if (hasTools) {
    frames.push(sseEvent('content_block_start', { type: 'content_block_start', index: idx, content_block: { type: 'tool_use', id: 'toolu_1', name: 'ping_tool', input: {} } }));
    frames.push(sseEvent('content_block_delta', { type: 'content_block_delta', index: idx, delta: { type: 'input_json_delta', partial_json: '{"ok":' } }));
    frames.push(sseEvent('content_block_delta', { type: 'content_block_delta', index: idx, delta: { type: 'input_json_delta', partial_json: '"yes"}' } }));
    frames.push(sseEvent('content_block_stop', { type: 'content_block_stop', index: idx }));
  } else {
    frames.push(sseEvent('content_block_start', { type: 'content_block_start', index: idx, content_block: { type: 'thinking', thinking: '' } }));
    frames.push(sseEvent('content_block_delta', { type: 'content_block_delta', index: idx, delta: { type: 'thinking_delta', thinking: e.reasoning } }));
    frames.push(sseEvent('content_block_stop', { type: 'content_block_stop', index: idx }));
    idx += 1;
    frames.push(sseEvent('content_block_start', { type: 'content_block_start', index: idx, content_block: { type: 'text', text: '' } }));
    frames.push(sseEvent('content_block_delta', { type: 'content_block_delta', index: idx, delta: { type: 'text_delta', text: 'Hello ' } }));
    frames.push(sseEvent('content_block_delta', { type: 'content_block_delta', index: idx, delta: { type: 'text_delta', text: 'anthropic-messages' } }));
    frames.push(sseEvent('content_block_stop', { type: 'content_block_stop', index: idx }));
  }
  frames.push(sseEvent('message_delta', { type: 'message_delta', delta: { stop_reason: hasTools ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: e.output } }));
  frames.push(sseEvent('message_stop', { type: 'message_stop' }));
  sendSse(res, frames);
}

function mockGemini(res, body, isStream) {
  const e = EXPECT['google-generative'];
  const hasTools = bodyHasTools(body);
  const usageMetadata = {
    promptTokenCount: e.input,
    candidatesTokenCount: e.output,
    totalTokenCount: e.total,
    cachedContentTokenCount: e.cached,
    thoughtsTokenCount: e.reasoningTokens,
  };
  if (!isStream) {
    const parts = hasTools
      ? [{ functionCall: { name: 'ping_tool', args: { ok: 'yes' } } }]
      : [{ text: e.reasoning, thought: true }, { text: e.text }];
    sendJson(res, 200, { candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP' }], usageMetadata });
    return;
  }
  const frames = [];
  if (hasTools) {
    frames.push(sseData({ candidates: [{ content: { role: 'model', parts: [{ functionCall: { name: 'ping_tool', args: { ok: 'yes' } } }] }, finishReason: 'STOP' }], usageMetadata }));
  } else {
    frames.push(sseData({ candidates: [{ content: { role: 'model', parts: [{ text: e.reasoning, thought: true }] } }] }));
    frames.push(sseData({ candidates: [{ content: { role: 'model', parts: [{ text: 'Hello ' }] } }] }));
    frames.push(sseData({ candidates: [{ content: { role: 'model', parts: [{ text: 'google-generative' }] }, finishReason: 'STOP' }], usageMetadata }));
  }
  sendSse(res, frames);
}

function mockInteractions(res, body) {
  const e = EXPECT['google-interactions'];
  const hasTools = bodyHasTools(body);
  const usage = {
    total_input_tokens: e.input,
    total_output_tokens: e.output,
    total_tokens: e.total,
    total_cached_tokens: e.cached,
    total_thought_tokens: e.reasoningTokens,
  };
  const frames = [];
  if (hasTools) {
    frames.push(sseData({ event_type: 'step.start', index: 0, step: { type: 'function_call', id: 'fc_1', name: 'ping_tool', arguments: {} } }));
    frames.push(sseData({ event_type: 'step.delta', index: 0, delta: { type: 'arguments_delta', arguments: '{"ok":"yes"}' } }));
    frames.push(sseData({ event_type: 'interaction.status_update', usage }));
    frames.push(sseData({ event_type: 'interaction.completed', interaction: { status: 'requires_action', usage } }));
  } else {
    frames.push(sseData({ event_type: 'step.start', index: 0, step: { type: 'thought', summary: [{ text: e.reasoning }] } }));
    frames.push(sseData({ event_type: 'step.start', index: 1, step: { type: 'model_output', content: [{ type: 'text', text: 'Hello ' }] } }));
    frames.push(sseData({ event_type: 'step.delta', index: 1, delta: { type: 'text', text: 'google-interactions' } }));
    frames.push(sseData({ event_type: 'interaction.status_update', usage }));
    frames.push(sseData({ event_type: 'interaction.completed', interaction: { status: 'completed', usage } }));
  }
  sendSse(res, frames);
}

function startMockUpstream() {
  const state = { requests: [], captured: {}, slowClosed: false };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      let url;
      try { url = new URL(req.url, 'http://127.0.0.1'); } catch (e) { res.writeHead(400); res.end('bad url'); return; }
      const pathname = url.pathname;
      const raw = Buffer.concat(chunks).toString('utf8');
      let body = null;
      if (raw) { try { body = JSON.parse(raw); } catch (e) { body = raw; } }
      state.requests.push({ method: req.method, path: pathname, search: url.search, headers: req.headers, body });
      state.captured[pathname] = body;
      try {
        const p = pathname;
        if (p === '/nostream/v1/chat/completions') {
          // Provider ignores stream=true and answers with a plain JSON body.
          sendJson(res, 200, {
            id: 'nostream', object: 'chat.completion', model: (body && body.model) || 'mock-model',
            choices: [{ index: 0, message: { role: 'assistant', content: 'Fallback text', reasoning_content: 'Fallback think' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 4, completion_tokens: 3, total_tokens: 7, prompt_tokens_details: { cached_tokens: 1 } },
          });
          return;
        }
        if (p === '/miderr/v1/chat/completions') {
          sendSse(res, [
            sseData({ id: 'mid', model: (body && body.model) || 'mock-model', choices: [{ index: 0, delta: { role: 'assistant', content: 'Partial ' }, finish_reason: null }] }),
            'data: ' + JSON.stringify({ error: { message: 'mid-stream boom', type: 'server_error' } }) + '\n\n',
            'data: [DONE]\n\n',
          ]);
          return;
        }
        if (p === '/slow/v1/chat/completions') {
          const model = (body && body.model) || 'mock-model';
          res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' });
          res.write(sseData({ id: 'slow', model, choices: [{ index: 0, delta: { role: 'assistant', content: 'Slow ' }, finish_reason: null }] }));
          const timer = setTimeout(() => {
            try {
              res.write(sseData({ id: 'slow', model, choices: [{ index: 0, delta: { content: 'done' }, finish_reason: null }] }));
              res.write(sseData({ id: 'slow', model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }));
              res.write('data: [DONE]\n\n');
              res.end();
            } catch (e) { /* ignore */ }
          }, 4000);
          res.on('close', () => {
            if (!res.writableEnded) {
              state.slowClosed = true;
              clearTimeout(timer);
            }
          });
          return;
        }
        if (p.startsWith('/fail401/')) {
          sendJson(res, 401, { error: { message: 'Invalid API key', code: 'invalid_api_key' } });
          return;
        }
        if (p === '/openai/v1/chat/completions') { mockOpenAiChat(res, body); return; }
        if (p === '/openai/v1/responses') { mockOpenAiResponses(res, body); return; }
        if (p === '/anthropic/v1/messages') { mockAnthropic(res, body); return; }
        if (p === '/interactions/v1/interactions') { mockInteractions(res, body); return; }
        if (p.startsWith('/gemini/v1beta/models/')) {
          const rest = p.slice('/gemini/v1beta/models/'.length);
          const isStream = rest.endsWith(':streamGenerateContent');
          mockGemini(res, body, isStream);
          return;
        }
        if (p === '/openai/v1/models' && req.method === 'GET') {
          sendJson(res, 200, { data: [
            { id: 'mock-chat', name: 'Mock Chat', context_window: 128000, max_output_tokens: 8192 },
            { id: 'mock-chat-2', display_name: 'Mock Chat 2' },
          ] });
          return;
        }
        if (p === '/anthropic/v1/models' && req.method === 'GET') {
          sendJson(res, 200, { data: [{ id: 'mock-claude', display_name: 'Mock Claude', limits: { context: 200000, output: 64000 } }] });
          return;
        }
        if (p === '/gemini/v1beta/models' && req.method === 'GET') {
          sendJson(res, 200, { models: [{ name: 'models/gemini-mock', displayName: 'Gemini Mock' }] });
          return;
        }
        sendJson(res, 404, { error: { message: 'mock: not found ' + p } });
      } catch (e) {
        try { sendJson(res, 500, { error: { message: String(e && e.stack ? e.stack : e) } }); } catch (e2) { /* ignore */ }
      }
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      resolve({
        server,
        baseUrl: 'http://127.0.0.1:' + port,
        state,
        close: () => new Promise((r) => { try { server.close(() => r()); } catch (e) { r(); } if (typeof server.closeAllConnections === 'function') { try { server.closeAllConnections(); } catch (e) { /* ignore */ } } }),
      });
    });
  });
}

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

function protocolBase(mockBase, protocol) {
  switch (protocol) {
    case 'openai-chat':
    case 'openai-responses':
      return mockBase + '/openai/v1';
    case 'anthropic-messages':
      return mockBase + '/anthropic';
    case 'google-generative':
      return mockBase + '/gemini/v1beta';
    case 'google-interactions':
      return mockBase + '/interactions/v1';
    default:
      throw new Error('unknown protocol ' + protocol);
  }
}

function buildState(mockBase, protocol, overrides) {
  const o = overrides || {};
  const providerId = o.providerId || ('mock-' + protocol);
  const baseURL = o.baseURL || protocolBase(mockBase, protocol);
  const modelId = o.modelId || 'mock-model';
  const provider = {
    id: providerId,
    catalogId: providerId,
    name: o.providerName || ('Mock ' + protocol),
    enabled: o.enabled !== false,
    baseUrl: baseURL,
    baseUrlCustomized: true,
    secret: o.secret !== undefined ? o.secret : 'sk-test',
    authNone: !!o.authNone,
    local: !!o.local,
    optionalKey: !!o.optionalKey,
    noKey: !!o.noKey,
    timeout: o.timeout || 30,
    retries: o.retries !== undefined ? o.retries : 0,
    envValues: o.envValues || {},
    extraSettings: o.extraSettings || {},
    models: [{
      id: modelId,
      name: o.modelName || ('Mock ' + protocol + ' Model'),
      enabled: true,
      protocol,
      caps: o.caps || ['tools', 'vision'],
      out: o.out || '8k',
      priceIn: 1,
      priceOut: 2,
    }],
  };
  return { v: 1, theme: 'light', providers: [provider] };
}

async function httpJson(url, options) {
  const res = await fetch(url, options);
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch (e) { json = null; }
  return { status: res.status, headers: res.headers, text, json };
}

async function postJson(url, body) {
  return httpJson(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function setState(baseUrl, state) {
  const r = await postJson(baseUrl + '/api/state', state);
  assert.strictEqual(r.status, 200, 'save state failed: ' + r.status + ' ' + r.text);
  assert.deepStrictEqual(r.json, { ok: true });
}

async function readSseResponse(resp) {
  const text = await resp.text();
  const events = [];
  let sawDone = false;
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (!line.startsWith('data:')) continue;
    const data = line.slice(5).trim();
    if (!data) continue;
    if (data === '[DONE]') { sawDone = true; continue; }
    events.push(JSON.parse(data));
  }
  return { events, sawDone, text };
}

function expectedChatUsage(protocol) {
  const e = EXPECT[protocol];
  const prompt = protocol === 'anthropic-messages' ? e.input + e.cached + e.cacheWrite : e.input;
  return {
    prompt_tokens: prompt,
    completion_tokens: e.output,
    total_tokens: e.total,
    prompt_tokens_details: { cached_tokens: e.cached },
    prompt_cache_hit_tokens: e.cached,
    completion_tokens_details: { reasoning_tokens: e.reasoningTokens },
  };
}

function expectedMappedUsage(protocol) {
  const e = EXPECT[protocol];
  return {
    inputTokens: e.input,
    outputTokens: e.output,
    totalTokens: e.total,
    cacheReadTokens: e.cached,
    cacheWriteTokens: e.cacheWrite > 0 ? e.cacheWrite : null,
    reasoningTokens: protocol === 'anthropic-messages' ? null : e.reasoningTokens,
  };
}

function sessionPayload(protocol, mockBase, extra) {
  return Object.assign({
    providerId: 'mock-' + protocol,
    providerName: 'Mock ' + protocol,
    modelId: 'mock-model',
    protocol,
    baseURL: protocolBase(mockBase, protocol),
    apiKey: 'sk-test',
    env: {},
    extraHeaders: {},
    modelMeta: { name: 'Mock ' + protocol + ' Model', caps: ['tools', 'vision'] },
    keyOptional: false,
    timeoutSec: 30,
    retries: 0,
  }, extra || {});
}

// ---------------------------------------------------------------------------
// Suite
// ---------------------------------------------------------------------------

const results = [];

async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log('  ok   ' + name);
  } catch (e) {
    const detail = e && e.stack ? e.stack.split('\n').slice(0, 8).join('\n       ') : String(e);
    results.push({ name, ok: false, error: e });
    console.log('  FAIL ' + name + '\n       ' + detail);
  }
}

function listTmpFiles(dir) {
  try { return fs.readdirSync(dir).filter((n) => n.includes('.tmp')); } catch (e) { return []; }
}

async function main() {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'bibi-provider-selftest-'));
  const dataRoot1 = path.join(tmpBase, 'root1');
  const dataRoot2 = path.join(tmpBase, 'root2');
  fs.mkdirSync(dataRoot1, { recursive: true });
  fs.mkdirSync(dataRoot2, { recursive: true });

  const mock = await startMockUpstream();
  const mockBase = mock.baseUrl;
  let theme = 'dark';
  const rt = createProviderRuntime({
    dataRoot: dataRoot1,
    assetsDir: ASSETS_DIR,
    getTheme: () => theme,
    getLegacyAi: () => null,
  });

  console.log('provider-runtime self-test');
  console.log('  assets: ' + ASSETS_DIR);
  console.log('  data:   ' + dataRoot1);
  console.log('  mock:   ' + mockBase);
  console.log('');

  let info = null;
  let rt2 = null;

  try {
    info = await rt.start();
    const base = info.baseUrl;

    await test('start() returns loopback URLs and ephemeral port', async () => {
      assert.ok(info.port > 0 && info.port < 65536);
      assert.strictEqual(info.baseUrl, 'http://127.0.0.1:' + info.port);
      assert.strictEqual(info.gatewayBaseUrl, info.baseUrl + '/gateway/v1');
      assert.strictEqual(rt.getStatePath(), path.join(dataRoot1, 'provider.json'));
      assert.strictEqual(rt.statePath, path.join(dataRoot1, 'provider.json'));
      const again = await rt.start();
      assert.deepStrictEqual(again, info);
    });

    // ------------------------------------------------------------------ routes

    await test('/api/health, /, index.html, catalog-data.js, favicon, 404/405/OPTIONS', async () => {
      const health = await httpJson(base + '/api/health');
      assert.strictEqual(health.status, 200);
      assert.deepStrictEqual(health.json, {
        ok: true,
        runtime: 'biibiagent-provider',
        version: '1.0',
        package: 'com.biibiagent.app',
        protocols: ['openai-chat', 'openai-responses', 'anthropic-messages', 'google-generative', 'google-interactions'],
        catalogProviders: 336,
      });
      assert.deepStrictEqual(PROTOCOLS, health.json.protocols);

      const redir = await fetch(base + '/', { redirect: 'manual' });
      assert.strictEqual(redir.status, 302);
      assert.strictEqual(redir.headers.get('location'), '/index.html');

      const index = await fetch(base + '/index.html');
      assert.strictEqual(index.status, 200);
      assert.ok((index.headers.get('content-type') || '').includes('text/html'));
      assert.strictEqual(index.headers.get('cache-control'), 'no-store');
      assert.strictEqual(index.headers.get('x-content-type-options'), 'nosniff');
      const html = await index.text();
      assert.ok(html.includes('window.__APP_STATE__ = null;'), 'state marker not replaced');
      assert.ok(html.includes('window.__LEGACY_AI__ = null;'), 'legacy marker not replaced');
      assert.ok(html.includes('window.__APP_THEME__ = "dark";'), 'theme marker not replaced');
      assert.ok(!html.includes('/*__APP_STATE__*/'), 'raw state marker remains');
      assert.ok(!html.includes('/*__LEGACY_AI__*/'), 'raw legacy marker remains');
      assert.ok(!html.includes('/*__APP_THEME__*/'), 'raw theme marker remains');

      const head = await fetch(base + '/index.html', { method: 'HEAD' });
      assert.strictEqual(head.status, 200);
      assert.strictEqual((await head.text()).length, 0);
      const headLen = Number(head.headers.get('content-length'));
      assert.strictEqual(headLen, Buffer.byteLength(html, 'utf8'));

      const catalog = await fetch(base + '/catalog-data.js');
      assert.strictEqual(catalog.status, 200);
      assert.strictEqual(catalog.headers.get('content-type'), 'text/javascript; charset=utf-8');
      const catText = await catalog.text();
      assert.ok(catText.startsWith('window.__PROVIDER_CATALOG__ = '));
      assert.ok(catText.length > 1000000);

      const fav = await fetch(base + '/favicon.ico');
      assert.strictEqual(fav.status, 204);
      assert.strictEqual((await fav.text()).length, 0);

      const notFound = await httpJson(base + '/nope');
      assert.strictEqual(notFound.status, 404);
      assert.deepStrictEqual(notFound.json, { ok: false, error: { message: 'Not found', code: 'not_found' } });
      const notFoundPost = await postJson(base + '/nope', {});
      assert.strictEqual(notFoundPost.status, 404);
      assert.strictEqual(notFoundPost.json.error.code, 'not_found');

      const badMethod = await fetch(base + '/api/health', { method: 'DELETE' });
      assert.strictEqual(badMethod.status, 405);
      assert.strictEqual(await badMethod.text(), 'Method Not Allowed');

      const options = await fetch(base + '/api/health', { method: 'OPTIONS' });
      assert.strictEqual(options.status, 204);
      assert.strictEqual(options.headers.get('access-control-allow-origin'), '*');

      const state = await httpJson(base + '/api/state');
      assert.deepStrictEqual(state.json, { ok: true, state: null });
      const summary = await httpJson(base + '/api/provider/summary');
      assert.deepStrictEqual(summary.json, {
        ok: true, configured: false, providerName: '', modelName: '', protocol: '', baseURL: '', hasKey: false,
      });
      assert.strictEqual(rt.activeConfig(), null);
      assert.strictEqual(rt.reloadFromDisk(), null);
    });

    await test('/api/state validation and atomic persistence', async () => {
      const invalid1 = await postJson(base + '/api/state', { providers: 'nope' });
      assert.strictEqual(invalid1.status, 400);
      assert.deepStrictEqual(invalid1.json, { ok: false, error: 'invalid state' });
      const invalid2 = await postJson(base + '/api/state', { v: 1 });
      assert.strictEqual(invalid2.status, 400);
      assert.deepStrictEqual(invalid2.json, { ok: false, error: 'invalid state' });
      const invalidJson = await httpJson(base + '/api/state', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{not json',
      });
      assert.strictEqual(invalidJson.status, 400);
      assert.strictEqual(invalidJson.json.ok, false);
      assert.strictEqual(invalidJson.json.error.code, 'bad_request');
      assert.ok(!fs.existsSync(path.join(dataRoot1, 'provider.json')), 'invalid state must not be persisted');

      // Request body over 16 MB is rejected with 413 before touching the state file.
      const huge = '{"providers":[],"pad":"' + 'x'.repeat(16 * 1024 * 1024 + 16) + '"}';
      const tooLarge = await httpJson(base + '/api/state', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: huge,
      });
      assert.strictEqual(tooLarge.status, 413);
      assert.deepStrictEqual(tooLarge.json, { ok: false, error: { message: '请求体过大', code: 'too_large' } });
      assert.ok(!fs.existsSync(path.join(dataRoot1, 'provider.json')), 'oversized body must not be persisted');

      // Special characters must be escaped inside the inline <script> block.
      const evilState = buildState(mockBase, 'openai-chat', {
        modelName: 'Evil </script>\u2028line\u2029end',
      });
      await setState(base, evilState);
      const savedFile = path.join(dataRoot1, 'provider.json');
      assert.ok(fs.existsSync(savedFile));
      assert.deepStrictEqual(JSON.parse(fs.readFileSync(savedFile, 'utf8')), evilState);
      assert.deepStrictEqual(listTmpFiles(dataRoot1), []);

      const state = await httpJson(base + '/api/state');
      assert.deepStrictEqual(state.json, { ok: true, state: evilState });

      const html = await (await fetch(base + '/index.html')).text();
      assert.ok(html.includes('window.__APP_STATE__ = {'), 'state not injected');
      assert.ok(html.includes('Evil \\u003c/script>'), 'script-close was not escaped');
      assert.ok(!html.includes('Evil </script>'), 'raw </script> leaked into inline script');
      assert.ok(html.includes('\\u2028line\\u2029end'), 'U+2028/U+2029 not escaped');
      assert.ok(html.includes('window.__LEGACY_AI__ = null;'));

      // Overwrite with a clean state for the following tests.
      const clean = buildState(mockBase, 'openai-chat');
      await setState(base, clean);
      assert.deepStrictEqual(JSON.parse(fs.readFileSync(savedFile, 'utf8')), clean);
      assert.deepStrictEqual(listTmpFiles(dataRoot1), []);
    });

    await test('activeConfig/summary resolution mirrors ProviderStore', async () => {
      const state = buildState(mockBase, 'openai-chat');
      await setState(base, state);
      const cfg = rt.activeConfig();
      assert.strictEqual(cfg.providerId, 'mock-openai-chat');
      assert.strictEqual(cfg.providerName, 'Mock openai-chat');
      assert.strictEqual(cfg.modelId, 'mock-model');
      assert.strictEqual(cfg.modelName, 'Mock openai-chat Model');
      assert.strictEqual(cfg.protocol, 'openai-chat');
      assert.strictEqual(cfg.baseURL, mockBase + '/openai/v1');
      assert.strictEqual(cfg.apiKey, 'sk-test');
      assert.strictEqual(cfg.keyOptional, false);
      assert.strictEqual(cfg.timeoutSec, 30);
      assert.strictEqual(cfg.retries, 0);
      assert.deepStrictEqual(cfg.env, {});
      assert.deepStrictEqual(cfg.extraHeaders, {});
      assert.deepStrictEqual(cfg.caps, ['tools', 'vision']);
      assert.strictEqual(cfg.priceIn, 1);
      assert.strictEqual(cfg.priceOut, 2);
      assert.strictEqual(cfg.priceUnknown, false);
      assert.strictEqual(cfg.priceLocal, false);
      assert.strictEqual(cfg.maxOutputTokens, 8000);
      assert.strictEqual(cfg.usable, true);

      const sum = rt.summary();
      assert.deepStrictEqual(sum, {
        configured: true,
        providerName: 'Mock openai-chat',
        modelName: 'Mock openai-chat Model',
        protocol: 'openai-chat',
        baseURL: mockBase + '/openai/v1',
        hasKey: true,
      });
      const apiSum = await httpJson(base + '/api/provider/summary');
      assert.deepStrictEqual(apiSum.json, Object.assign({ ok: true }, sum));

      // Env substitution, keyFromEnv, api->protocol fallback, clamping, out parsing.
      const tricky = {
        v: 1,
        providers: [{
          id: 'p1', presetId: 'preset-x', name: 'Tricky', enabled: true, custom: true,
          baseUrl: 'http://127.0.0.1:9/${REGION}/v1', envValues: { REGION: 'us', MY_API_KEY: 'env-key' },
          timeout: 2, retries: 99, secret: '',
          models: [
            { id: 'first', enabled: false },
            { id: 'second', enabled: false, name: 'Second', api: 'messages', out: '1m', caps: ['tools'], priceIn: 0.5, baseUrl: '${REGION}' },
          ],
          _activeModelId: 'second',
        }],
      };
      await setState(base, tricky);
      const tcfg = rt.activeConfig();
      assert.strictEqual(tcfg.providerId, 'preset-x');
      assert.strictEqual(tcfg.modelId, 'second');
      assert.strictEqual(tcfg.modelName, 'Second');
      assert.strictEqual(tcfg.protocol, 'anthropic-messages');
      assert.strictEqual(tcfg.baseURL, 'http://127.0.0.1:9/us/v1');
      assert.strictEqual(tcfg.apiKey, 'env-key');
      assert.strictEqual(tcfg.timeoutSec, 5);
      assert.strictEqual(tcfg.retries, 5);
      assert.strictEqual(tcfg.maxOutputTokens, 1000000);
      assert.strictEqual(tcfg.priceIn, 0.5);
      assert.strictEqual(tcfg.priceOut, -1);
      assert.strictEqual(tcfg.priceUnknown, false);
      assert.strictEqual(tcfg.usable, true);
      assert.strictEqual(tcfg.authNone, false);
      assert.strictEqual(tcfg.local, false);

      // No enabled models -> falls back to the first model; no enabled provider -> configured false.
      const firstModel = {
        v: 1,
        providers: [{
          id: 'p2', enabled: true, custom: true, baseUrl: 'http://127.0.0.1:9/v1', secret: 'k',
          models: [{ id: 'm0', enabled: false, out: 2048 }, { id: 'm1', enabled: false, out: 10 }],
        }],
      };
      await setState(base, firstModel);
      assert.strictEqual(rt.activeConfig().modelId, 'm0');
      assert.strictEqual(rt.activeConfig().maxOutputTokens, 2048);
      assert.strictEqual(rt.activeConfig().providerId, 'p2');
      assert.strictEqual(rt.activeConfig().priceUnknown, true);

      // Auth-none provider: no key required, configured true, hasKey false.
      await setState(base, buildState(mockBase, 'openai-chat', { secret: '', authNone: true, providerId: 'local-p', providerName: 'Local P' }));
      const localCfg = rt.activeConfig();
      assert.strictEqual(localCfg.apiKey, '');
      assert.strictEqual(localCfg.usable, true);
      assert.strictEqual(localCfg.keyOptional, true);
      assert.strictEqual(rt.summary().configured, true);
      assert.strictEqual(rt.summary().hasKey, false);

      // Disabled provider -> activeConfig null, summary.configured false.
      await setState(base, buildState(mockBase, 'openai-chat', { enabled: false }));
      assert.strictEqual(rt.activeConfig(), null);
      assert.strictEqual(rt.summary().configured, false);
      assert.strictEqual(rt.summary().providerName, '');

      // reloadFromDisk picks up external edits.
      const external = buildState(mockBase, 'openai-chat', { modelName: 'Externally Edited' });
      fs.writeFileSync(path.join(dataRoot1, 'provider.json'), JSON.stringify(external), 'utf8');
      const reloaded = rt.reloadFromDisk();
      assert.strictEqual(reloaded.providers[0].models[0].name, 'Externally Edited');
      assert.strictEqual(rt.summary().modelName, 'Externally Edited');
      assert.strictEqual(loadActiveConfig(dataRoot1).modelId, 'mock-model');
      assert.strictEqual(providerSummary(dataRoot1).configured, true);
    });

    // ------------------------------------------------------------------ legacy

    await test('legacy AI fallback when provider.json is absent', async () => {
      rt2 = createProviderRuntime({
        dataRoot: dataRoot2,
        assetsDir: ASSETS_DIR,
        getTheme: () => 'light',
        getLegacyAi: () => ({ key: 'sk-legacy', model: 'legacy-model', endpoint: mockBase + '/openai/v1/chat/completions' }),
      });
      const expectedBase = mockBase + '/openai/v1';
      assert.deepStrictEqual(rt2.summary(), {
        configured: true,
        providerName: 'OpenCode Go',
        modelName: 'legacy-model',
        protocol: 'openai-chat',
        baseURL: expectedBase,
        hasKey: true,
      });
      const cfg = rt2.activeConfig();
      assert.strictEqual(cfg.providerId, 'opencode-go');
      assert.strictEqual(cfg.retries, 1);
      assert.strictEqual(cfg.timeoutSec, 300);
      assert.deepStrictEqual(cfg.caps, ['tools', 'vision', 'reasoning']);
      assert.strictEqual(cfg.maxOutputTokens, -1);
      assert.strictEqual(cfg.usable, true);

      const info2 = await rt2.start();
      const html = await (await fetch(info2.baseUrl + '/index.html')).text();
      assert.ok(html.includes('window.__APP_STATE__ = null;'));
      assert.ok(html.includes('window.__LEGACY_AI__ = {"key":"sk-legacy","model":"legacy-model","baseUrl":"' + expectedBase + '"}'));
      assert.ok(html.includes('window.__APP_THEME__ = "light";'));

      assert.strictEqual(loadActiveConfig(dataRoot2, () => ({ key: 'sk-l', model: 'lm', baseUrl: 'https://example.test/v1/' })).baseURL, 'https://example.test/v1');
      assert.strictEqual(providerSummary(dataRoot2, () => ({ key: 'sk-l', model: 'lm', endpoint: 'https://example.test/chat/completions' })).baseURL, 'https://example.test');
      assert.deepStrictEqual(providerSummary(dataRoot2, () => null), {
        configured: false, providerName: '', modelName: '', protocol: '', baseURL: '', hasKey: false,
      });

      // A saved state with no enabled provider suppresses the legacy fallback.
      await setState(info2.baseUrl, { v: 1, providers: [{ id: 'off', enabled: false, models: [{ id: 'm', enabled: true }] }] });
      assert.strictEqual(rt2.activeConfig(), null);
      assert.strictEqual(rt2.summary().configured, false);
      const html2 = await (await fetch(info2.baseUrl + '/index.html')).text();
      assert.ok(html2.includes('window.__APP_STATE__ = {'));
      assert.ok(html2.includes('window.__LEGACY_AI__ = null;'));
    });

    // ------------------------------------------------------------------ discover

    await test('/api/provider/discover flows', async () => {
      const before = mock.state.requests.length;
      const openai = await postJson(base + '/api/provider/discover', {
        providerId: 'custom', protocol: 'openai-chat', baseURL: mockBase + '/openai/v1', apiKey: 'sk-disc',
      });
      assert.strictEqual(openai.status, 200);
      assert.deepStrictEqual(openai.json, {
        ok: true,
        models: [
          { id: 'mock-chat', name: 'Mock Chat', contextWindow: 128000, maxOutputTokens: 8192 },
          { id: 'mock-chat-2', name: 'Mock Chat 2' },
        ],
      });
      const req1 = mock.state.requests.slice(before).find((r) => r.path === '/openai/v1/models');
      assert.ok(req1, 'discover did not GET /openai/v1/models');
      assert.strictEqual(req1.method, 'GET');
      assert.strictEqual(req1.headers.authorization, 'Bearer sk-disc');
      assert.strictEqual(req1.headers.accept, 'application/json');

      const anth = await postJson(base + '/api/provider/discover', {
        protocol: 'anthropic-messages', baseURL: mockBase + '/anthropic', apiKey: 'sk-anth',
      });
      assert.deepStrictEqual(anth.json, {
        ok: true,
        models: [{ id: 'mock-claude', name: 'Mock Claude', contextWindow: 200000, maxOutputTokens: 64000 }],
      });
      const req2 = mock.state.requests.find((r) => r.path === '/anthropic/v1/models');
      assert.ok(req2);
      assert.strictEqual(req2.headers['x-api-key'], 'sk-anth');
      assert.strictEqual(req2.headers['anthropic-version'], '2023-06-01');
      assert.strictEqual(req2.headers.authorization, undefined);

      const gem = await postJson(base + '/api/provider/discover', {
        protocol: 'google-generative', baseURL: mockBase + '/gemini/v1beta', apiKey: 'sk-gem',
      });
      assert.strictEqual(gem.json.ok, true);
      assert.strictEqual(gem.json.models[0].id, 'models/gemini-mock');
      const req3 = mock.state.requests.find((r) => r.path === '/gemini/v1beta/models');
      assert.ok(req3);
      assert.strictEqual(req3.headers['x-goog-api-key'], 'sk-gem');

      const noKey = await postJson(base + '/api/provider/discover', {
        protocol: 'openai-chat', baseURL: mockBase + '/openai/v1', apiKey: '',
      });
      assert.deepStrictEqual(noKey.json, {
        ok: false,
        error: { code: 'missing_key', status: null, message: '缺少 API Key', retryable: false },
      });

      // Empty body baseURL falls back to the active provider's baseURL.
      await setState(base, buildState(mockBase, 'openai-chat'));
      const fallback = await postJson(base + '/api/provider/discover', {
        protocol: 'openai-chat', baseURL: '', apiKey: 'sk-fallback',
      });
      assert.strictEqual(fallback.json.ok, true);
      assert.strictEqual(fallback.json.models.length, 2);

      const unauth = await postJson(base + '/api/provider/discover', {
        protocol: 'openai-chat', baseURL: mockBase + '/fail401/v1', apiKey: 'sk-bad',
      });
      assert.deepStrictEqual(unauth.json, {
        ok: false,
        status: 401,
        error: { code: 'http_401', status: 401, message: 'Invalid API key（HTTP 401）', retryable: false },
      });

      const unsupported = await postJson(base + '/api/provider/discover', {
        protocol: 'bedrock-converse', baseURL: 'http://127.0.0.1:1', apiKey: 'k',
      });
      assert.strictEqual(unsupported.json.ok, false);
      assert.strictEqual(unsupported.json.error.code, 'unsupported_protocol');
    });

    // ------------------------------------------------------------------ protocols

    for (const protocol of PROTOCOLS) {
      const e = EXPECT[protocol];

      await test('[' + protocol + '] /api/provider/test full connection test', async () => {
        await setState(base, buildState(mockBase, protocol));
        const payload = sessionPayload(protocol, mockBase, { options: { stream: true, tools: true, vision: true } });
        const r = await postJson(base + '/api/provider/test', payload);
        assert.strictEqual(r.status, 200);
        const rep = r.json;
        assert.strictEqual(rep.ok, true, 'report failed: ' + JSON.stringify(rep.result) + ' steps=' + JSON.stringify(rep.steps));
        assert.deepStrictEqual(rep.steps.map((s) => s.id), ['endpoint', 'auth', 'model', 'stream', 'tools', 'vision']);
        for (const s of rep.steps) {
          assert.strictEqual(s.status, 'pass', 'step ' + s.id + ' not pass: ' + JSON.stringify(s));
          assert.ok(s.title && s.message, 'step missing title/message: ' + JSON.stringify(s));
        }
        assert.strictEqual(rep.steps[0].latencyMs, 0);
        assert.strictEqual(typeof rep.steps[1].latencyMs, 'number');
        assert.strictEqual(typeof rep.steps[2].latencyMs, 'number');
        assert.strictEqual(typeof rep.steps[3].latencyMs, 'number');
        assert.strictEqual(rep.steps[4].message, '模型返回 tool_calls：ping_tool');
        assert.strictEqual(rep.result.title, '连接成功');
        assert.strictEqual(rep.result.code, null);
        assert.strictEqual(rep.result.suggestion, '');
        assert.ok(rep.result.desc.includes('Mock ' + protocol + ' Model'));
        assert.ok(rep.result.desc.includes('BiiBiiAgent 内置直连运行时'));
        assert.ok(rep.result.desc.includes('输出 ' + (e.output - e.reasoningTokens) + ' tokens'));

        assert.strictEqual(rep.meta.providerId, 'mock-' + protocol);
        assert.strictEqual(rep.meta.providerName, 'Mock ' + protocol);
        assert.strictEqual(rep.meta.modelId, 'mock-model');
        assert.strictEqual(rep.meta.modelName, 'Mock ' + protocol + ' Model');
        assert.strictEqual(rep.meta.protocol, protocol);
        assert.strictEqual(rep.meta.baseURL, protocolBase(mockBase, protocol));
        assert.strictEqual(rep.meta.runtime, 'biibiagent-direct');
        assert.strictEqual(rep.meta.package, 'com.biibiagent.app');
        assert.strictEqual(rep.meta.retries, 0);
        assert.strictEqual(rep.meta.usage.totalTokens, e.total);

        assert.strictEqual(rep.raw.gen.ok, true);
        assert.strictEqual(rep.raw.gen.text, e.text);
        assert.strictEqual(rep.raw.gen.reasoning, e.reasoning);
        assert.strictEqual(rep.raw.gen.finish, protocol === 'google-interactions' ? 'stop' : (protocol === 'openai-responses' ? 'completed' : 'stop'));
        assert.deepStrictEqual(rep.raw.gen.usage, expectedMappedUsage(protocol));
        assert.strictEqual(rep.raw.gen.attempts, 1);
        assert.ok(Array.isArray(rep.raw.gen.toolCalls));

        assert.strictEqual(rep.raw.stream.ok, true);
        assert.strictEqual(rep.raw.stream.text, e.text);
        assert.strictEqual(rep.raw.stream.reasoning, e.reasoning);
        assert.ok(typeof rep.raw.stream.firstTextMs === 'number' && rep.raw.stream.firstTextMs >= 0);
        assert.ok(typeof rep.raw.stream.tokensPerSecond === 'number' && rep.raw.stream.tokensPerSecond > 0);
        assert.strictEqual(rep.raw.stream.textTokens, e.output - e.reasoningTokens);
        assert.strictEqual(rep.raw.stream.outputTokens, e.output);
        assert.strictEqual(rep.raw.stream.estimated, false);
        for (const k of ['firstTokenMs', 'generationMs', 'decodeMs', 'durationMs', 'textChars', 'textChunks', 'reasoningChunks']) {
          assert.ok(Object.prototype.hasOwnProperty.call(rep.raw.stream, k), 'raw.stream missing ' + k);
        }
        assert.ok(typeof rep.meta.stream.firstTextMs === 'number' && rep.meta.stream.firstTextMs >= 0);
        assert.strictEqual(rep.meta.stream.outputTokens, e.output);

        assert.strictEqual(rep.raw.tools.ok, true);
        assert.strictEqual(rep.raw.tools.called, true);
        assert.strictEqual(rep.raw.tools.toolCalls.length, 1);
        assert.strictEqual(rep.raw.tools.toolCalls[0].name, 'ping_tool');

        assert.strictEqual(rep.raw.vision.ok, true);
        assert.strictEqual(rep.raw.vision.text, e.text);
      });

      await test('[' + protocol + '] /api/provider/chat SSE debug events', async () => {
        const payload = sessionPayload(protocol, mockBase, {
          messages: [{ role: 'user', content: 'hello' }, { role: 'assistant', content: 'hi' }, { role: 'user', content: 'again' }],
          maxTokens: 128,
        });
        const resp = await fetch(base + '/api/provider/chat', {
          method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' }, body: JSON.stringify(payload),
        });
        assert.strictEqual(resp.status, 200);
        assert.ok((resp.headers.get('content-type') || '').includes('text/event-stream'));
        const { events, sawDone } = await readSseResponse(resp);
        assert.strictEqual(sawDone, true, 'missing [DONE]');
        assert.strictEqual(events[0].type, 'start');
        assert.deepStrictEqual(events[0].meta, {
          runtime: 'biibiagent-direct',
          package: 'com.biibiagent.app',
          protocol,
          baseURL: protocolBase(mockBase, protocol),
          modelName: 'Mock ' + protocol + ' Model',
        });
        const deltas = events.filter((ev) => ev.type === 'delta');
        assert.ok(deltas.length >= 2, 'expected streamed deltas');
        assert.strictEqual(deltas.filter((d) => d.channel === 'text').map((d) => d.text).join(''), e.text);
        assert.strictEqual(deltas.filter((d) => d.channel === 'reasoning').map((d) => d.text).join(''), e.reasoning);
        assert.ok(deltas.every((d) => d.channel === 'text' || d.channel === 'reasoning'));
        const last = events[events.length - 1];
        assert.strictEqual(last.type, 'done');
        assert.strictEqual(last.content, e.text);
        assert.strictEqual(last.reasoning, e.reasoning);
        assert.deepStrictEqual(last.message, { role: 'assistant', content: e.text, reasoning: e.reasoning });
        assert.strictEqual(last.finish, protocol === 'openai-responses' ? 'completed' : 'stop');
        assert.ok(typeof last.durationMs === 'number' && last.durationMs >= 0);
        assert.deepStrictEqual(last.usage, expectedMappedUsage(protocol));
        assert.deepStrictEqual(last.meta, events[0].meta);
      });
    }

    // ------------------------------------------------------------------ gateway

    const richMessages = [
      { role: 'system', content: 'You are helpful.' },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Look at this' },
          { type: 'image_url', image_url: { url: TINY_DATA_URL } },
        ],
      },
      {
        role: 'assistant',
        content: '',
        tool_calls: [{ id: 'call_a', type: 'function', function: { name: 'ping_tool', arguments: '{"ok":"prev"}' } }],
      },
      { role: 'tool', tool_call_id: 'call_a', content: '{"result":"pong"}' },
      { role: 'user', content: 'Now answer' },
    ];

    for (const protocol of PROTOCOLS) {
      const e = EXPECT[protocol];
      const gbase = info.gatewayBaseUrl;

      await test('[' + protocol + '] gateway non-stream translation + usage', async () => {
        await setState(base, buildState(mockBase, protocol, { envValues: { CLOUDFLARE_GATEWAY_ID: '' } }));
        const before = mock.state.requests.length;
        const r = await postJson(gbase + '/chat/completions', {
          model: 'requested-model', messages: richMessages, temperature: 0.5, max_tokens: 256,
          stream: false, thinking: { type: 'disabled' },
        });
        assert.strictEqual(r.status, 200, 'gateway error: ' + r.text);
        const j = r.json;
        assert.ok(/^chatcmpl-/.test(j.id));
        assert.strictEqual(j.object, 'chat.completion');
        assert.ok(typeof j.created === 'number' && j.created > 1600000000);
        assert.strictEqual(j.model, 'mock-model');
        assert.strictEqual(j.choices.length, 1);
        assert.strictEqual(j.choices[0].index, 0);
        assert.deepStrictEqual(j.choices[0].message, { role: 'assistant', content: e.text, reasoning_content: e.reasoning });
        assert.strictEqual(j.choices[0].finish_reason, 'stop');
        assert.deepStrictEqual(j.usage, expectedChatUsage(protocol));

        // ---- inspect what was actually sent upstream
        const upstream = mock.state.requests.slice(before).filter((q) => q.method === 'POST');
        assert.strictEqual(upstream.length, 1, 'expected exactly one upstream request');
        const up = upstream[0];
        const b = up.body;
        assert.strictEqual(b.thinking, undefined, 'thinking field must not be forwarded');
        assert.strictEqual(b.stream, protocol === 'google-interactions' ? true : undefined);

        if (protocol === 'openai-chat') {
          assert.strictEqual(up.path, '/openai/v1/chat/completions');
          assert.strictEqual(up.headers.authorization, 'Bearer sk-test');
          assert.strictEqual(b.model, 'mock-model');
          assert.strictEqual(b.max_tokens, 256);
          assert.strictEqual(b.temperature, 0.5);
          assert.strictEqual(b.messages.length, 5);
          assert.deepStrictEqual(b.messages[0], { role: 'system', content: 'You are helpful.' });
          assert.deepStrictEqual(b.messages[1], { role: 'user', content: richMessages[1].content });
          assert.strictEqual(b.messages[2].role, 'assistant');
          assert.deepStrictEqual(b.messages[2].tool_calls, richMessages[2].tool_calls);
          assert.deepStrictEqual(b.messages[3], { role: 'tool', content: '{"result":"pong"}', tool_call_id: 'call_a' });
          assert.deepStrictEqual(b.messages[4], { role: 'user', content: 'Now answer' });
        } else if (protocol === 'openai-responses') {
          assert.strictEqual(up.path, '/openai/v1/responses');
          assert.strictEqual(up.headers.authorization, 'Bearer sk-test');
          assert.strictEqual(b.model, 'mock-model');
          assert.strictEqual(b.max_output_tokens, 256);
          assert.strictEqual(b.temperature, 0.5);
          assert.strictEqual(b.store, false);
          assert.deepStrictEqual(b.input, [
            { role: 'developer', content: 'You are helpful.' },
            { role: 'user', content: [{ type: 'input_text', text: 'Look at this' }, { type: 'input_image', image_url: TINY_DATA_URL }] },
            { type: 'function_call', call_id: 'call_a', name: 'ping_tool', arguments: '{"ok":"prev"}' },
            { type: 'function_call_output', call_id: 'call_a', output: '{"result":"pong"}' },
            { role: 'user', content: 'Now answer' },
          ]);
        } else if (protocol === 'anthropic-messages') {
          assert.strictEqual(up.path, '/anthropic/v1/messages');
          assert.strictEqual(up.headers['x-api-key'], 'sk-test');
          assert.strictEqual(up.headers['anthropic-version'], '2023-06-01');
          assert.strictEqual(b.model, 'mock-model');
          assert.strictEqual(b.max_tokens, 256);
          assert.strictEqual(b.temperature, 0.5);
          assert.strictEqual(b.system, 'You are helpful.');
          assert.deepStrictEqual(b.messages, [
            { role: 'user', content: [
              { type: 'text', text: 'Look at this' },
              { type: 'image', source: { type: 'base64', media_type: 'image/png', data: TINY_PNG_B64 } },
            ] },
            { role: 'assistant', content: [
              { type: 'tool_use', id: 'call_a', name: 'ping_tool', input: { ok: 'prev' } },
            ] },
            { role: 'user', content: [
              { type: 'tool_result', tool_use_id: 'call_a', content: '{"result":"pong"}' },
              { type: 'text', text: 'Now answer' },
            ] },
          ]);
        } else if (protocol === 'google-generative') {
          assert.strictEqual(up.path, '/gemini/v1beta/models/mock-model:generateContent');
          assert.strictEqual(up.headers['x-goog-api-key'], 'sk-test');
          assert.deepStrictEqual(b.systemInstruction, { parts: [{ text: 'You are helpful.' }] });
          assert.deepStrictEqual(b.generationConfig, { maxOutputTokens: 256, temperature: 0.5 });
          assert.deepStrictEqual(b.contents, [
            { role: 'user', parts: [{ text: 'Look at this' }, { inlineData: { mimeType: 'image/png', data: TINY_PNG_B64 } }] },
            { role: 'model', parts: [{ functionCall: { name: 'ping_tool', args: { ok: 'prev' } } }] },
            { role: 'user', parts: [{ functionResponse: { name: 'ping_tool', response: { result: 'pong' } } }] },
            { role: 'user', parts: [{ text: 'Now answer' }] },
          ]);
        } else if (protocol === 'google-interactions') {
          assert.strictEqual(up.path, '/interactions/v1/interactions');
          assert.strictEqual(up.headers['x-goog-api-key'], 'sk-test');
          assert.strictEqual(b.model, 'mock-model');
          assert.strictEqual(b.store, false);
          assert.strictEqual(b.system_instruction, 'You are helpful.');
          assert.deepStrictEqual(b.generation_config, { max_output_tokens: 256, temperature: 0.5 });
          assert.deepStrictEqual(b.input, [
            { type: 'user_input', content: [
              { type: 'text', text: 'Look at this' },
              { type: 'image', data: TINY_PNG_B64, mime_type: 'image/png' },
            ] },
            { type: 'function_call', id: 'call_a', name: 'ping_tool', arguments: { ok: 'prev' }, signature: 'skip_thought_signature_validator' },
            { type: 'function_result', call_id: 'call_a', name: 'ping_tool', result: { result: 'pong' } },
            { type: 'user_input', content: [{ type: 'text', text: 'Now answer' }] },
          ]);
        }
      });

      await test('[' + protocol + '] gateway streaming text + reasoning + usage', async () => {
        await setState(base, buildState(mockBase, protocol));
        const before = mock.state.requests.length;
        const resp = await fetch(gbase + '/chat/completions', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
            model: 'requested-model', messages: [{ role: 'user', content: 'hi' }], stream: true, max_tokens: 128, temperature: 0.2,
          }),
        });
        if (resp.status !== 200) {
          const errText = await resp.text();
          assert.fail('gateway stream error: HTTP ' + resp.status + ' ' + errText);
        }
        assert.ok((resp.headers.get('content-type') || '').includes('text/event-stream'));
        const { events: chunks, sawDone } = await readSseResponse(resp);
        assert.strictEqual(sawDone, true, 'missing [DONE]');
        assert.ok(chunks.length >= 3);
        const id0 = chunks[0].id;
        for (const c of chunks) {
          assert.strictEqual(c.id, id0);
          assert.strictEqual(c.object, 'chat.completion.chunk');
          assert.strictEqual(c.created, chunks[0].created);
          assert.strictEqual(c.model, 'mock-model');
          assert.strictEqual(c.choices[0].index, 0);
        }
        const deltaChunks = chunks.filter((c) => c.choices[0].finish_reason === null);
        assert.strictEqual(deltaChunks[0].choices[0].delta.role, 'assistant');
        const content = deltaChunks.map((c) => c.choices[0].delta.content || '').join('');
        const reasoning = deltaChunks.map((c) => c.choices[0].delta.reasoning_content || '').join('');
        assert.strictEqual(content, e.text);
        assert.strictEqual(reasoning, e.reasoning);
        const last = chunks[chunks.length - 1];
        assert.deepStrictEqual(last.choices[0].delta, {});
        assert.strictEqual(last.choices[0].finish_reason, 'stop');
        assert.deepStrictEqual(last.usage, expectedChatUsage(protocol));
        assert.ok(chunks.slice(0, -1).every((c) => !Object.prototype.hasOwnProperty.call(c, 'usage')));

        const up = mock.state.requests.slice(before).find((q) => q.method === 'POST');
        assert.ok(up);
        if (protocol === 'google-generative') {
          assert.ok(up.path.endsWith(':streamGenerateContent'));
          assert.strictEqual(up.search, '?alt=sse');
          assert.strictEqual(up.body.stream, undefined);
        } else {
          assert.strictEqual(up.body.stream, true);
        }
        if (protocol === 'openai-chat') {
          assert.deepStrictEqual(up.body.stream_options, { include_usage: true });
        }
        if (protocol === 'anthropic-messages') {
          assert.strictEqual(up.body.stream, true);
          assert.ok(up.body.messages[0].content[0].text === 'hi');
        }
      });

      await test('[' + protocol + '] gateway tool calls (non-stream + stream)', async () => {
        await setState(base, buildState(mockBase, protocol));

        // non-stream tool call
        const before1 = mock.state.requests.length;
        const r = await postJson(gbase + '/chat/completions', {
          model: 'requested-model', messages: [{ role: 'user', content: 'call tool' }],
          tools: OPENAI_TOOLS, tool_choice: 'auto', stream: false, max_tokens: 128,
        });
        assert.strictEqual(r.status, 200, 'gateway tool error: ' + r.text);
        const j = r.json;
        assert.strictEqual(j.choices[0].finish_reason, 'tool_calls');
        assert.strictEqual(j.choices[0].message.content, null);
        assert.strictEqual(j.choices[0].message.tool_calls.length, 1);
        const tc = j.choices[0].message.tool_calls[0];
        assert.strictEqual(tc.id, e.toolId);
        assert.strictEqual(tc.type, 'function');
        assert.strictEqual(tc.function.name, 'ping_tool');
        assert.strictEqual(typeof tc.function.arguments, 'string');
        assert.deepStrictEqual(JSON.parse(tc.function.arguments), { ok: 'yes' });
        assert.deepStrictEqual(j.usage, expectedChatUsage(protocol));
        const up1 = mock.state.requests.slice(before1).find((q) => q.method === 'POST');
        assert.ok(up1);
        const ub = up1.body;
        if (protocol === 'openai-chat') {
          assert.deepStrictEqual(ub.tools, OPENAI_TOOLS);
          assert.strictEqual(ub.tool_choice, 'auto');
        } else if (protocol === 'openai-responses') {
          assert.deepStrictEqual(ub.tools, [{ type: 'function', name: 'ping_tool', description: 'Report a ping', parameters: TOOL_SCHEMA }]);
          assert.strictEqual(ub.tool_choice, 'auto');
        } else if (protocol === 'anthropic-messages') {
          assert.deepStrictEqual(ub.tools, [{ name: 'ping_tool', description: 'Report a ping', input_schema: TOOL_SCHEMA }]);
          assert.deepStrictEqual(ub.tool_choice, { type: 'auto' });
        } else if (protocol === 'google-generative') {
          assert.deepStrictEqual(ub.tools, [{ functionDeclarations: [{ name: 'ping_tool', description: 'Report a ping', parametersJsonSchema: TOOL_SCHEMA }] }]);
        } else if (protocol === 'google-interactions') {
          assert.deepStrictEqual(ub.tools, [{ type: 'function', name: 'ping_tool', description: 'Report a ping', parameters: TOOL_SCHEMA }]);
          assert.strictEqual(ub.generation_config.tool_choice, 'auto');
        }

        // streaming tool call
        const before2 = mock.state.requests.length;
        const resp = await fetch(gbase + '/chat/completions', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
            model: 'requested-model', messages: [{ role: 'user', content: 'call tool' }],
            tools: OPENAI_TOOLS, tool_choice: 'auto', stream: true, max_tokens: 128,
          }),
        });
        if (resp.status !== 200) {
          const errText = await resp.text();
          assert.fail('gateway tool stream error: HTTP ' + resp.status + ' ' + errText);
        }
        const { events: chunks, sawDone } = await readSseResponse(resp);
        assert.strictEqual(sawDone, true);
        const calls = new Map();
        let finishReason = null;
        let usage = null;
        let contentText = '';
        for (let i = 0; i < chunks.length; i += 1) {
          const c = chunks[i];
          assert.strictEqual(c.object, 'chat.completion.chunk');
          const ch = c.choices[0];
          assert.strictEqual(ch.index, 0);
          const d = ch.delta;
          if (typeof d.content === 'string') contentText += d.content;
          if (Array.isArray(d.tool_calls)) {
            for (const part of d.tool_calls) {
              assert.strictEqual(ch.finish_reason, null, 'tool_calls delta must arrive before the finish chunk');
              const idx = part.index;
              if (!calls.has(idx)) calls.set(idx, { id: '', name: '', arguments: '' });
              const slot = calls.get(idx);
              if (part.id) slot.id = part.id;
              if (part.function && part.function.name) slot.name += part.function.name;
              if (part.function && part.function.arguments) slot.arguments += part.function.arguments;
            }
          }
          if (ch.finish_reason !== null) {
            assert.strictEqual(i, chunks.length - 1, 'finish chunk must be last before [DONE]');
            assert.deepStrictEqual(d, {});
            finishReason = ch.finish_reason;
            usage = c.usage;
          }
        }
        assert.strictEqual(finishReason, 'tool_calls');
        assert.strictEqual(contentText, '');
        assert.strictEqual(calls.size, 1);
        const sc = calls.get(0);
        assert.strictEqual(sc.id, e.toolId);
        assert.strictEqual(sc.name, 'ping_tool');
        assert.deepStrictEqual(JSON.parse(sc.arguments), { ok: 'yes' });
        assert.deepStrictEqual(usage, expectedChatUsage(protocol));
        const up2 = mock.state.requests.slice(before2).find((q) => q.method === 'POST');
        assert.ok(up2);
        if (protocol === 'google-generative') assert.ok(up2.path.endsWith(':streamGenerateContent'));
        else assert.strictEqual(up2.body.stream, true);
      });
    }

    await test('gateway json_object response_format, concurrency and error handling', async () => {
      await setState(base, buildState(mockBase, 'openai-chat'));

      // response_format json_object -> response_format passed to openai-chat upstream
      const before = mock.state.requests.length;
      const jr = await postJson(info.gatewayBaseUrl + '/chat/completions', {
        model: 'x', messages: [{ role: 'user', content: 'json please' }], response_format: { type: 'json_object' }, stream: false, max_tokens: 64,
      });
      assert.strictEqual(jr.status, 200);
      const up = mock.state.requests.slice(before).find((q) => q.method === 'POST');
      assert.deepStrictEqual(up.body.response_format, { type: 'json_object' });

      // tool_choice passthrough for openai-chat
      const beforeTc = mock.state.requests.length;
      const tcRes = await postJson(info.gatewayBaseUrl + '/chat/completions', {
        model: 'x', messages: [{ role: 'user', content: 'go' }], tools: OPENAI_TOOLS, tool_choice: 'required', stream: false, max_tokens: 64,
      });
      assert.strictEqual(tcRes.status, 200);
      const upTc = mock.state.requests.slice(beforeTc).find((q) => q.method === 'POST');
      assert.strictEqual(upTc.body.tool_choice, 'required');

      // concurrent non-streaming requests
      const parallel = await Promise.all([1, 2, 3, 4].map((n) => postJson(info.gatewayBaseUrl + '/chat/completions', {
        model: 'x', messages: [{ role: 'user', content: 'parallel ' + n }], stream: false, max_tokens: 64,
      })));
      for (const p of parallel) {
        assert.strictEqual(p.status, 200);
        assert.strictEqual(p.json.choices[0].message.content, EXPECT['openai-chat'].text);
      }

      // invalid messages
      const bad = await postJson(info.gatewayBaseUrl + '/chat/completions', { model: 'x' });
      assert.strictEqual(bad.status, 400);
      assert.strictEqual(bad.json.error.code, 'invalid_request');

      // upstream 401: non-stream and stream both return HTTP 401 (headers not started yet)
      await setState(base, buildState(mockBase, 'openai-chat', { baseURL: mockBase + '/fail401/v1', providerId: 'fail-openai' }));
      const up401 = await postJson(info.gatewayBaseUrl + '/chat/completions', {
        model: 'x', messages: [{ role: 'user', content: 'hi' }], stream: false,
      });
      assert.strictEqual(up401.status, 401);
      assert.deepStrictEqual(up401.json, {
        error: { message: 'Invalid API key（HTTP 401）', type: 'upstream_error', code: 'invalid_api_key' },
      });
      const up401s = await postJson(info.gatewayBaseUrl + '/chat/completions', {
        model: 'x', messages: [{ role: 'user', content: 'hi' }], stream: true,
      });
      assert.strictEqual(up401s.status, 401);
      assert.ok((up401s.headers.get('content-type') || '').includes('application/json'));
      assert.strictEqual(up401s.json.error.code, 'invalid_api_key');

      // missing/unusable active provider: stream and non-stream both 400, no SSE 200
      await setState(base, { v: 1, providers: [] });
      for (const stream of [false, true]) {
        const missing = await postJson(info.gatewayBaseUrl + '/chat/completions', {
          model: 'x', messages: [{ role: 'user', content: 'hi' }], stream,
        });
        assert.strictEqual(missing.status, 400);
        assert.strictEqual(missing.json.error.code, 'provider_not_configured');
        assert.ok((missing.headers.get('content-type') || '').includes('application/json'));
      }

      // provider requiring a key but state has none -> unusable -> 400
      await setState(base, buildState(mockBase, 'openai-chat', { secret: '', providerId: 'nokey' }));
      const noKey = await postJson(info.gatewayBaseUrl + '/chat/completions', {
        model: 'x', messages: [{ role: 'user', content: 'hi' }], stream: false,
      });
      assert.strictEqual(noKey.status, 400);
      assert.strictEqual(noKey.json.error.code, 'provider_not_configured');
    });

    await test('/api/provider/test failure report shapes + /api/provider/chat bad request', async () => {
      const missingBase = await postJson(base + '/api/provider/test', { protocol: 'openai-chat', modelId: 'm', apiKey: 'k' });
      assert.strictEqual(missingBase.status, 200);
      assert.strictEqual(missingBase.json.ok, false);
      assert.strictEqual(missingBase.json.steps[0].id, 'endpoint');
      assert.strictEqual(missingBase.json.steps[0].status, 'fail');
      assert.strictEqual(missingBase.json.steps[0].code, 'missing_base_url');
      assert.deepStrictEqual(missingBase.json.steps.slice(1).map((s) => s.status), ['skip', 'skip', 'skip', 'skip']);
      assert.strictEqual(missingBase.json.result.title, '连接失败');
      assert.strictEqual(missingBase.json.result.code, 'missing_base_url');
      assert.strictEqual(missingBase.json.result.suggestion, '请填写有效的 Base URL。');
      assert.ok(missingBase.json.result.desc.startsWith('验证未通过 · 总耗时 '));

      const missingKey = await postJson(base + '/api/provider/test', {
        providerId: 'x', modelId: 'm', protocol: 'openai-chat', baseURL: mockBase + '/openai/v1', apiKey: '', keyOptional: false, options: { stream: true, tools: true },
      });
      assert.strictEqual(missingKey.json.ok, false);
      assert.deepStrictEqual(missingKey.json.steps.slice(0, 2).map((s) => [s.id, s.status, s.code]),
        [['endpoint', 'pass', undefined], ['auth', 'fail', 'missing_key']]);
      assert.strictEqual(missingKey.json.result.code, 'missing_key');
      assert.strictEqual(missingKey.json.result.suggestion, 'API Key 无效、缺失或无权限。');

      // 401 from upstream on model ping -> auth fail + model fail
      const authFail = await postJson(base + '/api/provider/test', {
        providerId: 'x', modelId: 'm', protocol: 'openai-chat', baseURL: mockBase + '/fail401/v1', apiKey: 'bad', options: { stream: false, tools: false },
      });
      assert.strictEqual(authFail.json.ok, false);
      const authStep = authFail.json.steps.find((s) => s.id === 'auth');
      assert.strictEqual(authStep.status, 'fail');
      assert.strictEqual(authStep.code, 'invalid_api_key');
      assert.ok(authStep.message.includes('Invalid API key（HTTP 401）'));
      assert.strictEqual(authFail.json.raw.gen.ok, false);
      assert.strictEqual(authFail.json.raw.gen.error.code, 'invalid_api_key');

      // unsupported protocol
      const badProto = await postJson(base + '/api/provider/test', { protocol: 'nope', modelId: 'm', baseURL: 'http://127.0.0.1:1', apiKey: 'k' });
      assert.strictEqual(badProto.json.steps[0].code, 'unsupported_protocol');
      assert.strictEqual(badProto.json.result.code, 'unsupported_protocol');

      // /api/provider/chat invalid JSON -> SSE 200 with error event + [DONE]
      const badChat = await fetch(base + '/api/provider/chat', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{broken',
      });
      assert.strictEqual(badChat.status, 200);
      assert.ok((badChat.headers.get('content-type') || '').includes('text/event-stream'));
      const parsedBad = await readSseResponse(badChat);
      assert.strictEqual(parsedBad.sawDone, true);
      assert.strictEqual(parsedBad.events.length, 1);
      assert.strictEqual(parsedBad.events[0].type, 'error');
      assert.strictEqual(parsedBad.events[0].error.code, 'bad_request');
      assert.strictEqual(parsedBad.events[0].suggestion, '');
      assert.strictEqual(parsedBad.events[0].durationMs, 0);

      // /api/provider/chat missing key -> error event from engine
      const noKeyResp = await fetch(base + '/api/provider/chat', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(sessionPayload('openai-chat', mockBase, { apiKey: '' })),
      });
      assert.strictEqual(noKeyResp.status, 200);
      const parsedNoKey = await readSseResponse(noKeyResp);
      assert.strictEqual(parsedNoKey.sawDone, true);
      const errEv = parsedNoKey.events.find((e) => e.type === 'error');
      assert.ok(errEv);
      assert.strictEqual(errEv.error.code, 'missing_key');
      assert.deepStrictEqual(errEv.meta, { protocol: 'openai-chat', baseURL: mockBase + '/openai/v1' });
    });

    await test('gateway stream replays a plain-JSON provider answer as SSE chunks', async () => {
      await setState(base, buildState(mockBase, 'openai-chat', { baseURL: mockBase + '/nostream/v1', providerId: 'nostream-openai' }));
      const resp = await fetch(info.gatewayBaseUrl + '/chat/completions', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
          model: 'requested', messages: [{ role: 'user', content: 'hi' }], stream: true,
        }),
      });
      assert.strictEqual(resp.status, 200);
      assert.ok((resp.headers.get('content-type') || '').includes('text/event-stream'));
      const { events: chunks, sawDone } = await readSseResponse(resp);
      assert.strictEqual(sawDone, true);
      const deltas = chunks.filter((c) => c.choices[0].finish_reason === null);
      assert.strictEqual(deltas[0].choices[0].delta.role, 'assistant');
      assert.strictEqual(deltas.map((c) => c.choices[0].delta.reasoning_content || '').join(''), 'Fallback think');
      assert.strictEqual(deltas.map((c) => c.choices[0].delta.content || '').join(''), 'Fallback text');
      const last = chunks[chunks.length - 1];
      assert.strictEqual(last.choices[0].finish_reason, 'stop');
      assert.deepStrictEqual(last.usage, {
        prompt_tokens: 4,
        completion_tokens: 3,
        total_tokens: 7,
        prompt_tokens_details: { cached_tokens: 1 },
        prompt_cache_hit_tokens: 1,
        completion_tokens_details: { reasoning_tokens: 0 },
      });
    });

    await test('gateway mid-stream upstream error -> SSE error chunk after deltas', async () => {
      await setState(base, buildState(mockBase, 'openai-chat', { baseURL: mockBase + '/miderr/v1', providerId: 'mid-openai' }));
      const resp = await fetch(info.gatewayBaseUrl + '/chat/completions', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
          model: 'x', messages: [{ role: 'user', content: 'hi' }], stream: true,
        }),
      });
      assert.strictEqual(resp.status, 200);
      const { events, sawDone } = await readSseResponse(resp);
      assert.strictEqual(sawDone, true);
      const contentChunk = events.find((ev) => ev.choices && ev.choices[0] && ev.choices[0].delta && ev.choices[0].delta.content === 'Partial ');
      assert.ok(contentChunk, 'expected the first partial content chunk');
      const errChunk = events.find((ev) => ev.error);
      assert.ok(errChunk, 'expected an error chunk');
      assert.ok(errChunk.error.message.includes('mid-stream boom'));
      assert.strictEqual(errChunk.error.code, 'stream_error');
      assert.ok(!events.some((ev) => ev.choices && ev.choices[0] && ev.choices[0].finish_reason), 'no finish chunk expected after an error');
    });

    await test('gateway client disconnect aborts the upstream stream', async () => {
      await setState(base, buildState(mockBase, 'openai-chat', { baseURL: mockBase + '/slow/v1', providerId: 'slow-openai', timeout: 30 }));
      mock.state.slowClosed = false;
      const controller = new AbortController();
      const resp = await fetch(info.gatewayBaseUrl + '/chat/completions', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: controller.signal,
        body: JSON.stringify({ model: 'x', messages: [{ role: 'user', content: 'slow' }], stream: true }),
      });
      assert.strictEqual(resp.status, 200);
      const reader = resp.body.getReader();
      const decoder = new TextDecoder();
      let first = '';
      while (!first.includes('Slow ')) {
        const chunk = await reader.read();
        if (chunk.done) break;
        first += decoder.decode(chunk.value, { stream: true });
      }
      assert.ok(first.includes('Slow '), 'did not receive the first slow delta');
      controller.abort();
      try { await reader.cancel(); } catch (e) { /* aborted */ }
      const deadline = Date.now() + 2500;
      while (!mock.state.slowClosed && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
      assert.strictEqual(mock.state.slowClosed, true, 'upstream connection was not aborted after client disconnect');
      const health = await httpJson(base + '/api/health');
      assert.strictEqual(health.json.ok, true);
    });

    // Restore a valid state for persistence sanity
    await test('final state persists across a fresh runtime instance', async () => {
      const state = buildState(mockBase, 'anthropic-messages');
      await setState(base, state);
      assert.strictEqual(rt.summary().configured, true);
      assert.strictEqual(rt.summary().protocol, 'anthropic-messages');
      const reader = createProviderRuntime({ dataRoot: dataRoot1, assetsDir: ASSETS_DIR });
      const cfg = reader.activeConfig();
      assert.strictEqual(cfg.protocol, 'anthropic-messages');
      assert.strictEqual(cfg.baseURL, mockBase + '/anthropic');
      assert.strictEqual(cfg.apiKey, 'sk-test');
      assert.strictEqual(reader.summary().providerName, 'Mock anthropic-messages');
    });
  } finally {
    if (rt2) { try { await rt2.stop(); } catch (e) { /* ignore */ } }
    try { await rt.stop(); } catch (e) { /* ignore */ }
    try { await mock.close(); } catch (e) { /* ignore */ }
    try { fs.rmSync(tmpBase, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  }

  const failed = results.filter((r) => !r.ok);
  console.log('');
  console.log('self-test summary: ' + (results.length - failed.length) + '/' + results.length + ' passed');
  if (failed.length > 0) {
    for (const f of failed) console.log('  FAILED: ' + f.name);
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('self-test crashed:', err);
  process.exitCode = 1;
});
