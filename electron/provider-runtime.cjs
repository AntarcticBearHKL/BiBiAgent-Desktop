'use strict';

/**
 * BiiBiiAgent provider runtime (desktop / Electron main process).
 *
 * A CommonJS port of the Android provider stack:
 *   - ProviderStore.java  -> state resolution (provider.json / legacy AI fallback)
 *   - ProviderClient.java -> five wire protocols, streaming, tools, vision, usage, discovery
 *   - ProviderEngine.java -> connection test and debug chat event streams
 *   - ProviderServer.java -> loopback HTTP server for the embedded settings page
 * plus a new OpenAI-Chat-Completions compatible gateway (/gateway/v1/chat/completions)
 * that the bundled Rust engine calls.
 *
 * Only Node built-ins are used (global fetch / TextDecoder / AbortController in
 * Electron 45's Node 22 and in plain Node 18+).
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { URL } = require('url');

// ---------------------------------------------------------------------------
// Constants (mirrors ProviderClient.java / ProviderStore.java / ProviderServer.java)
// ---------------------------------------------------------------------------

const PROTOCOLS = [
  'openai-chat',
  'openai-responses',
  'anthropic-messages',
  'google-generative',
  'google-interactions',
];

const CATALOG_PROVIDERS = 336;
const MAX_BODY = 16 * 1024 * 1024;
const DEFAULT_MODEL = 'deepseek-v4.1-flash';
const OPENCODE_GO_URL = 'https://opencode.ai/zen/go/v1/chat/completions';
// Trial HKL provider bound to the published app. Used whenever provider.json is
// missing/invalid or yields no usable provider, so model access works out of the
// box. Saving a usable provider state overrides it.
const TRIAL_PROVIDER_ID = 'hkl';
const TRIAL_PROVIDER_NAME = 'HKL';
const TRIAL_MODEL_ID = 'DefaultModel';
const TRIAL_BASE_URL = 'http://47.84.187.29:9473/v1';
const TRIAL_API_KEY = 'dstran-d3e7343084c5e4779d1af6d7043f9b6d';

const STREAM_TEST_PASSAGE = 'Streaming responses let a language model deliver an answer while it is still being written. Instead of waiting for the final sentence, the client receives small chunks of text as soon as each part is generated. The first chunk arrives after the time to first token, and every later chunk extends the same message in order. Because the connection stays open, a user can begin reading immediately, stop a long answer that is no longer useful, or keep the conversation moving without waiting for a full page of output. A relay or gateway should pass these chunks through without collecting them into one response, because buffering hides the incremental progress and makes fast models feel slow. Well behaved streaming endpoints also send usage counts and a finish reason at the end, which lets clients report token speed and detect answers that were cut off by a length limit. When testing a provider, a longer sample gives a steadier measurement than a very short reply. Short replies finish so quickly that connection setup and the first chunk dominate the result, while a paragraph of a few hundred tokens shows how the service behaves during sustained generation. For that reason, benchmarks often ask the model to reproduce a fixed passage and then compare the time to first text with the number of output tokens produced per second.';
const STREAM_TEST_PROMPT = 'Copy the following text exactly as your reply. Output only the copied text, with no introduction, explanation or extra words.\n\n' + STREAM_TEST_PASSAGE;
const STREAM_TEST_MAX_TOKENS = 1024;
const TINY_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

// ---------------------------------------------------------------------------
// Small generic helpers
// ---------------------------------------------------------------------------

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Mirrors org.json optString: missing / null -> fallback, objects -> compact JSON. */
function optString(obj, key, fallback) {
  const fb = fallback === undefined ? '' : fallback;
  if (!isPlainObject(obj) || !Object.prototype.hasOwnProperty.call(obj, key)) return fb;
  const v = obj[key];
  if (v === undefined || v === null) return fb;
  if (typeof v === 'string') return v;
  if (typeof v === 'object') {
    try { return JSON.stringify(v); } catch (e) { return fb; }
  }
  return String(v);
}

/** Mirrors JSONObject.optString-like coercion for a raw value (null -> ''). */
function stringValueOf(v) {
  if (v === undefined || v === null) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'object') {
    try { return JSON.stringify(v); } catch (e) { return String(v); }
  }
  return String(v);
}

function stringValue(obj, key) {
  if (!isPlainObject(obj) || !Object.prototype.hasOwnProperty.call(obj, key)) return '';
  const value = obj[key];
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'object') {
    try { return JSON.stringify(value); } catch (e) { return String(value); }
  }
  return String(value);
}

function optBoolean(obj, key, fallback) {
  const fb = fallback === undefined ? false : fallback;
  if (!isPlainObject(obj) || !Object.prototype.hasOwnProperty.call(obj, key)) return fb;
  const v = obj[key];
  if (v === undefined || v === null) return fb;
  if (typeof v === 'boolean') return v;
  if (typeof v === 'string') return v.trim().toLowerCase() === 'true';
  if (typeof v === 'number') return v !== 0;
  return fb;
}

function optInt(obj, key, fallback) {
  const fb = fallback === undefined ? 0 : fallback;
  if (!isPlainObject(obj) || !Object.prototype.hasOwnProperty.call(obj, key)) return fb;
  const v = obj[key];
  if (v === undefined || v === null) return fb;
  if (typeof v === 'number' && Number.isFinite(v)) return Math.trunc(v);
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    if (Number.isFinite(n)) return Math.trunc(n);
  }
  return fb;
}

function optNumber(obj, key, fallback) {
  const fb = fallback === undefined ? 0 : fallback;
  if (!isPlainObject(obj) || !Object.prototype.hasOwnProperty.call(obj, key)) return fb;
  const v = obj[key];
  if (v === undefined || v === null) return fb;
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return fb;
}

/** Mirrors JSONObject.optLong: numbers truncate, numeric strings parse as integers. */
function optLong(obj, key, fallback) {
  const fb = fallback === undefined ? -1 : fallback;
  if (!isPlainObject(obj) || !Object.prototype.hasOwnProperty.call(obj, key)) return fb;
  const v = obj[key];
  if (v === undefined || v === null) return fb;
  if (typeof v === 'number' && Number.isFinite(v)) return Math.trunc(v);
  if (typeof v === 'string' && /^[+-]?\d+$/.test(v.trim())) {
    const n = parseInt(v.trim(), 10);
    return Number.isNaN(n) ? fb : n;
  }
  return fb;
}

function clampInt(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

/** Reject empty / literal "null" tool function names some models stream. */
function validToolName(value) {
  const name = value == null ? '' : String(value).trim();
  if (!name || name.toLowerCase() === 'null') return '';
  return name;
}

function trimBase(base) {
  return base == null ? '' : String(base).trim().replace(/\/+$/, '');
}

function round1(value) {
  return Math.round(value * 10) / 10;
}

function fmtFirstMs(ms) {
  if (ms < 0) return '—';
  if (ms < 1000) return Math.round(ms) + 'ms';
  return (ms / 1000).toFixed(2) + 's';
}

function trimNumber(v) {
  const r = Math.round(v);
  if (Math.abs(v - r) < 0.001) return String(r);
  return String(v);
}

function fixed2(n) {
  return (Math.round((Number(n) + Number.EPSILON) * 100) / 100).toFixed(2);
}

function collapseWs(text) {
  if (text == null) return '';
  return String(text).replace(/\s+/g, ' ').trim();
}

function randomUUID() {
  try { return crypto.randomUUID(); } catch (e) { return crypto.randomBytes(16).toString('hex'); }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Inline <script> safe JSON: escape every '<' plus U+2028/U+2029 (mobile escapeScriptJson). */
function escapeScriptJson(json) {
  return String(json)
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

// ---------------------------------------------------------------------------
// Cancellation handle (mirrors ProviderClient.CallHandle)
// ---------------------------------------------------------------------------

class CallHandle {
  constructor() {
    this.cancelled = false;
    this._abort = null;
  }

  attach(abortFn) {
    this._abort = abortFn;
    if (abortFn && this.cancelled) {
      try { abortFn(); } catch (e) { /* ignore */ }
    }
  }

  detach(abortFn) {
    if (abortFn === undefined || this._abort === abortFn) this._abort = null;
  }

  cancel() {
    this.cancelled = true;
    const fn = this._abort;
    if (fn) {
      try { fn(); } catch (e) { /* ignore */ }
    }
  }

  isCancelled() {
    return this.cancelled;
  }
}

function isCancelled(handle, cancelFlag) {
  if (handle && typeof handle.isCancelled === 'function' && handle.isCancelled()) return true;
  if (!cancelFlag) return false;
  try {
    if (typeof cancelFlag === 'function') return !!cancelFlag();
    if (typeof cancelFlag.get === 'function') return !!cancelFlag.get();
    return !!cancelFlag.cancelled;
  } catch (e) {
    return false;
  }
}

// ---------------------------------------------------------------------------
// ProviderStore port
// ---------------------------------------------------------------------------

function firstNonEmptyString() {
  for (let i = 0; i < arguments.length; i += 1) {
    const v = arguments[i];
    if (typeof v === 'string' && v.trim() !== '') return v;
  }
  return '';
}

/** Strips endpoints such as /chat/completions, /responses, /messages and trailing slashes. */
function baseFromEndpoint(endpoint) {
  let value = endpoint == null ? '' : String(endpoint).trim();
  if (!value) return 'https://opencode.ai/zen/go/v1';
  value = value.replace(/\/+$/, '');
  if (value.endsWith('/chat/completions')) {
    value = value.slice(0, value.length - '/chat/completions'.length);
  } else if (value.endsWith('/responses')) {
    value = value.slice(0, value.length - '/responses'.length);
  } else if (value.endsWith('/messages')) {
    value = value.slice(0, value.length - '/messages'.length);
  }
  return value.replace(/\/+$/, '');
}

function substituteVars(text, env) {
  const source = text == null ? '' : String(text);
  if (!source.includes('${')) return source;
  return source.replace(/\$\{([A-Za-z0-9_]+)\}/g, (match, name) => {
    const value = isPlainObject(env) ? optString(env, name, '') : '';
    const trimmed = value.trim();
    return trimmed ? trimmed : match;
  });
}

/** Picks an API key / token value from provider environment variables (mobile keyFromEnv). */
function keyFromEnv(env) {
  if (!isPlainObject(env)) return '';
  for (const name of Object.keys(env)) {
    if (!/(API_KEY|APIKEY|TOKEN|PAT|CREDENTIAL)$/i.test(name)) continue;
    const value = optString(env, name, '').trim();
    if (value) return value;
  }
  return '';
}

function protocolFromApi(api) {
  if (api === 'chat-completions') return 'openai-chat';
  if (api === 'responses') return 'openai-responses';
  if (api === 'messages') return 'anthropic-messages';
  if (api === 'interactions') return 'google-interactions';
  if (api === 'converse') return 'bedrock-converse';
  return '';
}

function resolveBaseURL(provider, model, env) {
  let modelBase = optString(model, 'baseUrl', '');
  if (!modelBase) modelBase = optString(model, 'baseUrlTemplate', '');
  const providerBase = optString(provider, 'baseUrl', '');
  const custom = optBoolean(provider, 'custom', false);
  const customized = optBoolean(provider, 'baseUrlCustomized', false);
  let base;
  if (custom) base = providerBase;
  else if (customized && providerBase) base = providerBase;
  else base = modelBase || providerBase || optString(provider, 'baseUrlTemplate', '');
  base = substituteVars(base, env);
  return (base == null ? '' : base).trim().replace(/\/+$/, '');
}

function parseTokenLimit(model) {
  if (!isPlainObject(model)) return -1;
  const direct = optLong(model, 'maxOutputTokens', -1);
  if (direct > 0) return direct;
  const out = model.out;
  if (typeof out === 'number' && Number.isFinite(out)) {
    const v = Math.trunc(out);
    return v > 0 ? v : -1;
  }
  if (typeof out !== 'string') return -1;
  let s = out.trim().toLowerCase().replace(/,/g, '');
  if (!s) return -1;
  let mul = 1;
  if (s.endsWith('k')) { mul = 1000; s = s.slice(0, -1); }
  else if (s.endsWith('m')) { mul = 1000000; s = s.slice(0, -1); }
  const n = Number(s);
  if (!Number.isFinite(n) || n <= 0) return -1;
  return Math.round(n * mul);
}

function configUsable(cfg) {
  const hasKey = typeof cfg.apiKey === 'string' && cfg.apiKey.trim() !== '';
  if (!cfg.baseURL || !String(cfg.baseURL).trim()) return false;
  if (!cfg.modelId || !String(cfg.modelId).trim()) return false;
  return hasKey || !!cfg.keyOptional || !!cfg.authNone || !!cfg.local;
}

function emptyConfig() {
  return {
    providerId: 'custom',
    providerName: '',
    modelId: '',
    modelName: '',
    protocol: 'openai-chat',
    baseURL: '',
    apiKey: '',
    keyOptional: false,
    authNone: false,
    local: false,
    timeoutSec: 300,
    retries: 3,
    env: {},
    extraHeaders: {},
    caps: [],
    priceIn: -1,
    priceOut: -1,
    priceUnknown: true,
    priceLocal: false,
    maxOutputTokens: -1,
    usable: false,
  };
}

function configFromState(state) {
  if (!isPlainObject(state)) return null;
  const providers = Array.isArray(state.providers) ? state.providers : null;
  if (!providers || providers.length === 0) return null;
  let provider = null;
  for (const p of providers) {
    if (isPlainObject(p) && optBoolean(p, 'enabled', false)) { provider = p; break; }
  }
  if (!provider) return null;

  const models = Array.isArray(provider.models) ? provider.models : null;
  let model = null;
  if (models) {
    for (const m of models) {
      if (isPlainObject(m) && optBoolean(m, 'enabled', false)) { model = m; break; }
    }
    if (!model) {
      const remembered = optString(provider, '_activeModelId', '');
      if (remembered) {
        for (const m of models) {
          if (isPlainObject(m) && optString(m, 'id', '') === remembered) { model = m; break; }
        }
      }
    }
  }
  if (!model && models && models.length > 0 && isPlainObject(models[0])) model = models[0];
  if (!model) return null;

  const cfg = emptyConfig();
  const catalogId = optString(provider, 'catalogId', '');
  const presetId = optString(provider, 'presetId', '');
  cfg.providerId = catalogId || presetId || optString(provider, 'id', 'custom');
  cfg.providerName = optString(provider, 'name', cfg.providerId);
  cfg.modelId = optString(model, 'id', '');
  cfg.modelName = optString(model, 'name', cfg.modelId);

  let protocol = optString(model, 'protocol', '');
  if (!protocol) protocol = optString(provider, 'protocol', '');
  if (!protocol) {
    const api = optString(model, 'api', optString(provider, 'api', ''));
    protocol = protocolFromApi(api);
  }
  cfg.protocol = protocol || 'openai-chat';

  const env = isPlainObject(provider.envValues) ? provider.envValues : {};
  cfg.env = env;
  cfg.baseURL = resolveBaseURL(provider, model, env);

  let secret = optString(provider, 'secret', '');
  if (!secret) secret = optString(provider, 'apiKey', '');
  cfg.apiKey = secret == null ? '' : secret.trim();
  cfg.authNone = optBoolean(provider, 'authNone', false);
  cfg.local = optBoolean(provider, 'local', false);
  cfg.keyOptional = optBoolean(provider, 'optionalKey', false)
    || optBoolean(provider, 'authNone', false) || optBoolean(provider, 'local', false)
    || optBoolean(provider, 'noKey', false);
  if (!cfg.apiKey && (!cfg.authNone || cfg.local)) {
    cfg.apiKey = keyFromEnv(cfg.env);
  }
  cfg.timeoutSec = clampInt(optInt(provider, 'timeout', 300), 5, 600);
  cfg.retries = clampInt(optInt(provider, 'retries', 3), 0, 5);
  cfg.extraHeaders = isPlainObject(provider.extraSettings) ? provider.extraSettings : {};
  cfg.caps = Array.isArray(model.caps) ? model.caps : [];
  cfg.priceIn = optNumber(model, 'priceIn', -1);
  cfg.priceOut = optNumber(model, 'priceOut', -1);
  cfg.priceUnknown = optBoolean(model, 'priceUnknown', cfg.priceIn < 0 && cfg.priceOut < 0);
  cfg.priceLocal = optBoolean(model, 'local', false);
  cfg.maxOutputTokens = parseTokenLimit(model);
  cfg.usable = configUsable(cfg);
  return cfg;
}

/** Normalizes whatever getLegacyAi() returns into mobile's { key, model, baseUrl } shape. */
function normalizeLegacyAi(raw) {
  if (!isPlainObject(raw)) return null;
  const key = firstNonEmptyString(raw.key, raw.apiKey, raw.secret).trim();
  if (!key) return null;
  const model = firstNonEmptyString(raw.model, raw.modelId).trim() || DEFAULT_MODEL;
  const endpoint = firstNonEmptyString(raw.baseUrl, raw.baseURL, raw.endpoint, raw.aiEndpoint).trim();
  const baseUrl = baseFromEndpoint(endpoint || OPENCODE_GO_URL);
  return { key, model, baseUrl };
}

function readLegacyAi(getLegacyAi) {
  if (typeof getLegacyAi !== 'function') return null;
  try {
    const value = getLegacyAi();
    return normalizeLegacyAi(value);
  } catch (e) {
    return null;
  }
}

function legacyConfig(legacy) {
  if (!legacy) return null;
  const cfg = emptyConfig();
  cfg.providerId = 'opencode-go';
  cfg.providerName = 'OpenCode Go';
  cfg.modelId = legacy.model || DEFAULT_MODEL;
  cfg.modelName = cfg.modelId;
  cfg.protocol = 'openai-chat';
  cfg.baseURL = legacy.baseUrl || 'https://opencode.ai/zen/go/v1';
  cfg.apiKey = legacy.key || '';
  cfg.keyOptional = false;
  cfg.authNone = false;
  cfg.local = false;
  cfg.timeoutSec = 300;
  cfg.retries = 1;
  cfg.caps = ['tools', 'vision', 'reasoning'];
  cfg.priceIn = -1;
  cfg.priceOut = -1;
  cfg.priceUnknown = true;
  cfg.priceLocal = false;
  cfg.maxOutputTokens = -1;
  cfg.usable = configUsable(cfg);
  return cfg;
}

function trialConfig() {
  const cfg = emptyConfig();
  cfg.providerId = TRIAL_PROVIDER_ID;
  cfg.providerName = TRIAL_PROVIDER_NAME;
  cfg.modelId = TRIAL_MODEL_ID;
  cfg.modelName = TRIAL_MODEL_ID;
  cfg.protocol = 'openai-chat';
  cfg.baseURL = TRIAL_BASE_URL;
  cfg.apiKey = TRIAL_API_KEY;
  cfg.keyOptional = false;
  cfg.authNone = false;
  cfg.local = false;
  cfg.timeoutSec = 300;
  cfg.retries = 3;
  cfg.env = {};
  cfg.extraHeaders = {};
  cfg.caps = ['tools'];
  cfg.priceIn = 0;
  cfg.priceOut = 0;
  cfg.priceUnknown = true;
  cfg.priceLocal = false;
  cfg.maxOutputTokens = 384000;
  cfg.usable = configUsable(cfg);
  return cfg;
}

/** Full provider-page state matching the built-in HKL trial configuration. */
function trialState() {
  const model = {
    id: TRIAL_MODEL_ID,
    name: TRIAL_MODEL_ID,
    ctx: '1M',
    out: '384k',
    caps: ['tools'],
    enabled: true,
    priceIn: 0,
    priceOut: 0,
    priceCacheRead: null,
    priceUnknown: true,
    reasoning: '可配置',
    local: false,
    api: 'chat-completions',
    protocol: 'openai-chat',
    baseUrl: TRIAL_BASE_URL,
    baseUrlTemplate: TRIAL_BASE_URL,
    runtime: 'compat',
  };
  const provider = {
    id: TRIAL_PROVIDER_ID,
    presetId: TRIAL_PROVIDER_ID,
    catalogId: TRIAL_PROVIDER_ID,
    custom: false,
    name: TRIAL_PROVIDER_NAME,
    initials: 'HKL',
    desc: '1 个模型 · openai-chat',
    protocol: 'openai-chat',
    protocols: ['openai-chat'],
    baseUrl: TRIAL_BASE_URL,
    baseUrlDefault: TRIAL_BASE_URL,
    baseUrlTemplate: TRIAL_BASE_URL,
    baseUrlCustomized: false,
    status: 'ready',
    keyMasked: TRIAL_API_KEY.slice(0, 3) + '…' + TRIAL_API_KEY.slice(-4),
    keySource: 'stored',
    secret: TRIAL_API_KEY,
    enabled: true,
    latency: null,
    lastTest: '尚未测试',
    errorMessage: '',
    local: false,
    authNone: false,
    optionalKey: false,
    models: [model],
    env: ['HKL_API_KEY'],
    envValues: {},
    extraSettings: null,
    pkg: '@opencode/ai/providers/openai-compatible',
    runtime: 'compat',
    discovery: TRIAL_PROVIDER_ID,
    keyHeader: null,
    placeholder: '',
    requiresBaseUrl: false,
    docsUrl: '',
    plugin: null,
    reasoningEffort: '',
    timeout: 300,
    retries: 3,
    _activeModelId: TRIAL_MODEL_ID,
  };
  return {
    v: 1,
    theme: 'light',
    expandedProviderId: TRIAL_PROVIDER_ID,
    selectedTab: 'models',
    providers: [provider],
  };
}

function stateOrDefault(dataRoot) {
  const saved = loadState(dataRoot);
  return saved !== null ? saved : trialState();
}

function loadState(dataRoot) {
  if (!dataRoot) return null;
  try {
    const raw = fs.readFileSync(path.join(dataRoot, 'provider.json'), 'utf8');
    if (!raw || !raw.trim()) return null;
    const parsed = JSON.parse(raw);
    return isPlainObject(parsed) ? parsed : null;
  } catch (e) {
    return null;
  }
}

function saveStateAtomic(dataRoot, stateObj) {
  fs.mkdirSync(dataRoot, { recursive: true });
  const file = path.join(dataRoot, 'provider.json');
  const tmp = path.join(dataRoot, '.provider.json.' + process.pid + '.' + crypto.randomBytes(6).toString('hex') + '.tmp');
  const json = JSON.stringify(stateObj);
  let fd = null;
  try {
    fd = fs.openSync(tmp, 'w');
    fs.writeFileSync(fd, json, 'utf8');
    try { fs.fsyncSync(fd); } catch (e) { /* best effort */ }
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmp, file);
  } catch (err) {
    if (fd !== null) { try { fs.closeSync(fd); } catch (e) { /* ignore */ } }
    try { fs.unlinkSync(tmp); } catch (e) { /* ignore */ }
    throw err;
  }
}

/** Mirrors ProviderStore.active(context): saved provider.json wins when usable,
 *  then legacy desktop AI settings, then the built-in HKL trial provider. */
function loadActiveConfig(dataRoot, getLegacyAi) {
  const state = loadState(dataRoot);
  if (state !== null) {
    const cfg = configFromState(state);
    if (cfg && cfg.usable) return cfg;
    return trialConfig();
  }
  const legacy = legacyConfig(readLegacyAi(getLegacyAi));
  if (legacy && legacy.usable) return legacy;
  return trialConfig();
}

function summaryFromConfig(cfg) {
  if (!cfg) {
    return { configured: false, providerName: '', modelName: '', protocol: '', baseURL: '', hasKey: false };
  }
  return {
    configured: !!cfg.usable,
    providerName: cfg.providerName || cfg.providerId || '',
    modelName: cfg.modelName || cfg.modelId || '',
    protocol: cfg.protocol || '',
    baseURL: cfg.baseURL || '',
    hasKey: !!(cfg.apiKey && String(cfg.apiKey).trim()),
  };
}

function providerSummary(dataRoot, getLegacyAi) {
  return summaryFromConfig(loadActiveConfig(dataRoot, getLegacyAi));
}

// ---------------------------------------------------------------------------
// ProviderClient port
// ---------------------------------------------------------------------------

function makeError(code, status, message, retryable) {
  return {
    code: code == null ? 'request_failed' : String(code),
    status: status > 0 ? Math.trunc(status) : 0,
    message: message == null ? '' : String(message),
    retryable: !!retryable,
  };
}

function errorToJson(err) {
  const e = err || makeError('request_failed', 0, '', false);
  return {
    code: e.code == null ? 'request_failed' : e.code,
    status: e.status > 0 ? e.status : null,
    message: e.message == null ? '' : e.message,
    retryable: !!e.retryable,
  };
}

function defaultCallConfig() {
  return {
    providerId: 'custom',
    providerName: '',
    modelId: '',
    modelName: '',
    protocol: 'openai-chat',
    baseURL: '',
    apiKey: '',
    keyOptional: false,
    timeoutSec: 300,
    retries: 0,
    env: {},
    extraHeaders: {},
    caps: [],
    jsonMode: false,
    toolChoice: undefined,
  };
}

function callConfigFromStore(cfg) {
  const c = defaultCallConfig();
  if (!cfg) return c;
  c.providerId = cfg.providerId || 'custom';
  c.providerName = cfg.providerName == null ? '' : cfg.providerName;
  c.modelId = cfg.modelId == null ? '' : cfg.modelId;
  c.modelName = cfg.modelName == null ? '' : cfg.modelName;
  c.protocol = cfg.protocol || 'openai-chat';
  c.baseURL = cfg.baseURL == null ? '' : cfg.baseURL;
  c.apiKey = cfg.apiKey == null ? '' : cfg.apiKey;
  c.keyOptional = !!(cfg.keyOptional || cfg.authNone || cfg.local);
  c.timeoutSec = cfg.timeoutSec <= 0 ? 300 : cfg.timeoutSec;
  c.retries = cfg.retries || 0;
  c.env = isPlainObject(cfg.env) ? cfg.env : {};
  c.extraHeaders = isPlainObject(cfg.extraHeaders) ? cfg.extraHeaders : {};
  c.caps = Array.isArray(cfg.caps) ? cfg.caps : [];
  return c;
}

function callConfigFromJson(body) {
  const c = defaultCallConfig();
  if (!isPlainObject(body)) return c;
  c.providerId = optString(body, 'providerId', 'custom');
  c.providerName = optString(body, 'providerName', '');
  c.modelId = optString(body, 'modelId', '');
  c.protocol = optString(body, 'protocol', 'openai-chat');
  const rawBase = optString(body, 'baseURL', '');
  const env = isPlainObject(body.env) ? body.env : {};
  c.env = env;
  c.baseURL = substituteVars(rawBase, env).trim().replace(/\/+$/, '');
  const apiKeyRaw = body.apiKey;
  c.apiKey = typeof apiKeyRaw === 'string' ? apiKeyRaw.trim() : '';
  const localFlag = optBoolean(body, 'local', false);
  c.keyOptional = optBoolean(body, 'keyOptional', false) || optBoolean(body, 'optionalKey', false)
    || optBoolean(body, 'authNone', false) || localFlag || optBoolean(body, 'noKey', false);
  if (!c.apiKey && (!c.keyOptional || localFlag)) {
    c.apiKey = keyFromEnv(c.env);
  }
  c.timeoutSec = clampInt(optInt(body, 'timeoutSec', 300), 5, 600);
  c.retries = clampInt(optInt(body, 'retries', 0), 0, 5);
  c.extraHeaders = isPlainObject(body.extraHeaders) ? body.extraHeaders : {};
  const meta = isPlainObject(body.modelMeta) ? body.modelMeta : null;
  if (meta) {
    c.modelName = optString(meta, 'name', '');
    if (Array.isArray(meta.caps)) c.caps = meta.caps;
  }
  return c;
}

function supportedProtocol(protocol) {
  return protocol === 'openai-chat' || protocol === 'openai-responses'
    || protocol === 'anthropic-messages' || protocol === 'google-generative'
    || protocol === 'google-interactions';
}

function hasKey(cfg) {
  return !!(cfg && typeof cfg.apiKey === 'string' && cfg.apiKey.trim() !== '');
}

/** Validates endpoint settings without touching the network. */
function validateConfig(cfg, requireKey) {
  if (!cfg) return makeError('missing_base_url', 0, '缺少 Base URL', false);
  if (!supportedProtocol(cfg.protocol)) {
    return makeError('unsupported_protocol', 0, '不支持的协议：' + cfg.protocol, false);
  }
  const base = cfg.baseURL == null ? '' : String(cfg.baseURL).trim();
  if (base.includes('${')) {
    const missing = [];
    const re = /\$\{([A-Za-z0-9_]+)\}/g;
    let m;
    while ((m = re.exec(base)) !== null) {
      if (!missing.includes(m[1])) missing.push(m[1]);
    }
    return makeError('missing_env', 0, '缺少环境变量：' + missing.join('、'), false);
  }
  if (!base) return makeError('missing_base_url', 0, '缺少 Base URL', false);
  if (!/^https?:\/\/[^\s]+$/i.test(base)) {
    return makeError('missing_base_url', 0, '请填写以 http:// 或 https:// 开头的 Base URL', false);
  }
  if (!cfg.modelId || !String(cfg.modelId).trim()) {
    return makeError('model_failed', 0, '缺少模型 ID', false);
  }
  if (requireKey && !hasKey(cfg) && !cfg.keyOptional) {
    return makeError('missing_key', 0, '缺少 API Key', false);
  }
  return null;
}

function suggest(error) {
  if (!error) return '调用失败，请检查 Base URL、协议、API Key 与模型 ID。';
  const status = error.status || 0;
  const code = error.code || '';
  const message = error.message || '';
  if (code === 'unsupported_protocol' || message.includes('不支持的协议')) return '该模型协议不受支持。';
  if (code === 'missing_env' || message.includes('缺少环境变量')) return '请填写 Base URL 模板所需的环境变量。';
  if (code === 'missing_base_url') return '请填写有效的 Base URL。';
  if (status === 401 || status === 403 || code === 'auth_invalid' || code === 'missing_key'
    || /(authentication|missing auth credential|invalid.{0,12}(api.?key|token)|missingcredential|401|403)/is.test(message)) {
    return 'API Key 无效、缺失或无权限。';
  }
  if (status === 404 || /(not.?found|does not exist|unknown model)/is.test(message)) {
    return '模型或接口不存在，请检查模型 ID 与 Base URL。';
  }
  if (status === 429 || /(rate.?limit|quota|too many requests)/is.test(message)) {
    return '请求过于频繁或额度不足。';
  }
  if (/(cors|network|fetch failed|transport|econn|enotfound|etimedout|socket|connect|failed to connect|timeout|permission denied)/is.test(message)) {
    return '无法连接目标接口，请检查 Base URL、网络、VPN/代理设置与目标地址是否可达。';
  }
  return '调用失败，请检查 Base URL、协议、API Key 与模型 ID。';
}

function isAuthError(error, localNoKey) {
  if (!error || localNoKey) return false;
  if (error.status === 401 || error.status === 403) return true;
  const text = (error.message || '') + ' ' + (error.code || '');
  return /(auth|credential|unauthorized|forbidden|invalid.{0,12}(api.?key|token)|missing.{0,12}(api.?key|key))/is.test(text);
}

// ---------------------------------------------------------------- endpoints

function encPath(value) {
  try {
    return encodeURIComponent(value == null ? '' : String(value));
  } catch (e) {
    return value == null ? '' : String(value);
  }
}

function urlFor(base, protocol, modelId, stream) {
  const b = trimBase(base);
  if (protocol === 'openai-responses') return b + '/responses';
  if (protocol === 'anthropic-messages') {
    return (b.toLowerCase().endsWith('/v1') ? b : b + '/v1') + '/messages';
  }
  if (protocol === 'google-generative') {
    return b + '/models/' + encPath(modelId) + (stream ? ':streamGenerateContent?alt=sse' : ':generateContent');
  }
  if (protocol === 'google-interactions') return b + '/interactions';
  return b + '/chat/completions';
}

function modelsUrlFor(base, protocol) {
  const b = trimBase(base);
  if (protocol === 'anthropic-messages') {
    return (b.toLowerCase().endsWith('/v1') ? b : b + '/v1') + '/models';
  }
  return b + '/models';
}

function headersFor(cfg, stream) {
  const h = {};
  const key = cfg.apiKey == null ? '' : String(cfg.apiKey).trim();
  const pid = cfg.providerId == null ? '' : String(cfg.providerId).toLowerCase();
  const proto = cfg.protocol || 'openai-chat';
  if (proto === 'anthropic-messages') {
    if (key) h['x-api-key'] = key;
    h['anthropic-version'] = '2023-06-01';
  } else if (proto === 'google-generative' || proto === 'google-interactions') {
    if (key) h['x-goog-api-key'] = key;
  } else if (key) {
    if (pid === 'azure') h['api-key'] = key;
    else if (pid === 'kong') h['apikey'] = key;
    else if (pid === 'portkey') {
      h['x-portkey-api-key'] = key;
      h['Authorization'] = 'Bearer ' + key;
    } else {
      h['Authorization'] = 'Bearer ' + key;
    }
  }
  if (pid === 'opencode-go' || pid === 'opencode') {
    h['x-opencode-session'] = randomUUID();
  }
  if (pid === 'cloudflare-ai-gateway') {
    const gw = isPlainObject(cfg.env) ? optString(cfg.env, 'CLOUDFLARE_GATEWAY_ID', '') : '';
    if (gw) h['cf-aig-gateway-id'] = gw;
    if (key) h['cf-aig-authorization'] = 'Bearer ' + key;
  }
  if (isPlainObject(cfg.extraHeaders)) {
    for (const name of Object.keys(cfg.extraHeaders)) {
      if (!/^[A-Za-z0-9-]+$/.test(name)) continue;
      const value = cfg.extraHeaders[name];
      if (value === null || value === undefined) continue;
      h[name] = typeof value === 'object' ? JSON.stringify(value) : String(value);
    }
  }
  h['Content-Type'] = 'application/json';
  h['Accept'] = (stream || proto === 'google-interactions') ? 'text/event-stream' : 'application/json';
  return h;
}

// ---------------------------------------------------------------- request bodies

function contentText(content) {
  if (content === null || content === undefined) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    let out = '';
    for (const item of content) {
      if (typeof item === 'string') {
        out += item;
      } else if (isPlainObject(item)) {
        const type = optString(item, 'type', '');
        if (type === 'image_url' || type === 'image' || type === 'input_image') continue;
        let text = optString(item, 'text', '');
        if (!text && Object.prototype.hasOwnProperty.call(item, 'content')) text = contentText(item.content);
        out += text;
      }
    }
    return out;
  }
  if (isPlainObject(content)) {
    const text = optString(content, 'text', '');
    if (text) return text;
    return contentText(content.content);
  }
  return String(content);
}

function parseObject(text) {
  const raw = text == null || String(text).trim() === '' ? '{}' : String(text).trim();
  try {
    const parsed = JSON.parse(raw);
    return isPlainObject(parsed) ? parsed : {};
  } catch (e) {
    return {};
  }
}

function parseAny(text) {
  if (text == null) return {};
  const t = String(text).trim();
  try {
    if (t.startsWith('{')) {
      const v = JSON.parse(t);
      if (isPlainObject(v)) return v;
    }
    if (t.startsWith('[')) {
      const v = JSON.parse(t);
      if (Array.isArray(v)) return v;
    }
  } catch (e) { /* fall through to raw text */ }
  return t;
}

function toolFunction(tool) {
  if (!isPlainObject(tool)) return null;
  return isPlainObject(tool.function) ? tool.function : tool;
}

function defaultToolParameters(fn) {
  return isPlainObject(fn.parameters) ? fn.parameters : { type: 'object', properties: {} };
}

function openAiChatMessages(messages) {
  const out = [];
  for (const m of Array.isArray(messages) ? messages : []) {
    if (!isPlainObject(m)) continue;
    const role = optString(m, 'role', 'user');
    const copy = { role };
    const content = m.content;
    copy.content = (content === undefined || content === null) ? '' : content;
    if (role === 'assistant' && Array.isArray(m.tool_calls)) copy.tool_calls = m.tool_calls;
    if (role === 'tool') copy.tool_call_id = optString(m, 'tool_call_id', '');
    out.push(copy);
  }
  return out;
}

function openAiResponsesInput(messages) {
  const input = [];
  for (const m of Array.isArray(messages) ? messages : []) {
    if (!isPlainObject(m)) continue;
    const role = optString(m, 'role', 'user');
    if (role === 'tool') {
      input.push({
        type: 'function_call_output',
        call_id: optString(m, 'tool_call_id', ''),
        output: contentText(m.content),
      });
      continue;
    }
    if (role === 'assistant') {
      const text = contentText(m.content);
      if (text) input.push({ role: 'assistant', content: text });
      if (Array.isArray(m.tool_calls)) {
        for (const call of m.tool_calls) {
          if (!isPlainObject(call)) continue;
          const fn = isPlainObject(call.function) ? call.function : call;
          input.push({
            type: 'function_call',
            call_id: optString(call, 'id', ''),
            name: optString(fn, 'name', ''),
            arguments: optString(fn, 'arguments', '{}'),
          });
        }
      }
      continue;
    }
    const outRole = (role === 'system' || role === 'developer') ? 'developer' : 'user';
    const content = m.content;
    if (Array.isArray(content)) {
      const parts = [];
      for (const part of content) {
        if (!isPlainObject(part)) continue;
        const type = optString(part, 'type', '');
        if (type === 'text' || type === 'input_text' || Object.prototype.hasOwnProperty.call(part, 'text')) {
          parts.push({ type: 'input_text', text: optString(part, 'text', '') });
        } else if (type === 'image_url') {
          const img = isPlainObject(part.image_url) ? part.image_url : null;
          const url = img ? optString(img, 'url', '') : optString(part, 'image_url', '');
          if (url) parts.push({ type: 'input_image', image_url: url });
        }
      }
      input.push({ role: outRole, content: parts });
    } else {
      input.push({ role: outRole, content: contentText(content) });
    }
  }
  return input;
}

function anthropicImageBlock(part) {
  const img = part && isPlainObject(part.image_url) ? part.image_url : null;
  const url = img ? optString(img, 'url', '') : optString(part, 'image_url', '');
  if (!url.startsWith('data:')) return null;
  const comma = url.indexOf(',');
  if (comma < 0) return null;
  const mime = url.slice(5, comma).split(';')[0];
  const data = url.slice(comma + 1);
  return {
    type: 'image',
    source: { type: 'base64', media_type: mime || 'image/png', data },
  };
}

function geminiInlineData(part) {
  const img = part && isPlainObject(part.image_url) ? part.image_url : null;
  const url = img ? optString(img, 'url', '') : optString(part, 'image_url', '');
  if (!url.startsWith('data:')) return null;
  const comma = url.indexOf(',');
  if (comma < 0) return null;
  const mime = url.slice(5, comma).split(';')[0];
  const data = url.slice(comma + 1);
  return { inlineData: { mimeType: mime || 'image/png', data } };
}

function interactionsMedia(part) {
  const img = part && isPlainObject(part.image_url) ? part.image_url : null;
  const url = img ? optString(img, 'url', '') : optString(part, 'image_url', '');
  if (!url) return null;
  if (url.startsWith('data:')) {
    const comma = url.indexOf(',');
    if (comma < 0) return null;
    const mime = url.slice(5, comma).split(';')[0];
    const data = url.slice(comma + 1);
    return { type: 'image', data, mime_type: mime || 'image/png' };
  }
  let mime = 'image/jpeg';
  const lower = url.toLowerCase();
  if (lower.includes('.png')) mime = 'image/png';
  else if (lower.includes('.webp')) mime = 'image/webp';
  else if (lower.includes('.gif')) mime = 'image/gif';
  return { type: 'image', uri: url, mime_type: mime };
}

function appendAnthropicMessage(messages, role, blocks) {
  if (!blocks.length) return;
  if (messages.length > 0) {
    const last = messages[messages.length - 1];
    if (isPlainObject(last) && last.role === role) {
      if (!Array.isArray(last.content)) {
        const content = [];
        const old = typeof last.content === 'string' ? last.content : '';
        if (old) content.push({ type: 'text', text: old });
        last.content = content;
      }
      for (const block of blocks) last.content.push(block);
      return;
    }
  }
  messages.push({ role, content: blocks.slice() });
}

function mapAnthropicToolChoice(choice) {
  if (choice === undefined || choice === null) return { type: 'auto' };
  if (isPlainObject(choice)) {
    // OpenAI style {type:'function', function:{name}} -> Anthropic {type:'tool', name}
    if (choice.type === 'function' && isPlainObject(choice.function) && choice.function.name) {
      return { type: 'tool', name: String(choice.function.name) };
    }
    return choice;
  }
  if (typeof choice === 'string') {
    if (choice === 'none' || choice === 'auto' || choice === 'any' || choice === 'required') {
      return { type: choice === 'required' ? 'any' : choice };
    }
  }
  return { type: 'auto' };
}

/** Mirror of ProviderClient.buildBody for all five protocols. */
function buildBody(cfg, messages, tools, maxTokens, stream, temperature) {
  const msgs = Array.isArray(messages) ? messages : [];
  const toolList = Array.isArray(tools) ? tools : null;
  const protocol = cfg.protocol || 'openai-chat';
  const limit = maxTokens > 0 ? maxTokens : 512;
  const temp = typeof temperature === 'number' && Number.isFinite(temperature) ? temperature : 0;

  if (protocol === 'openai-chat') {
    const body = { model: cfg.modelId, messages: openAiChatMessages(msgs) };
    const pid = (cfg.providerId || '').toLowerCase();
    if (pid === 'groq') body.max_completion_tokens = limit;
    else body.max_tokens = limit;
    if (pid === 'minimax') body.reasoning_split = true;
    if (stream) {
      body.stream = true;
      body.stream_options = { include_usage: true };
    }
    if (temp > 0) body.temperature = temp;
    if (cfg.jsonMode) body.response_format = { type: 'json_object' };
    if (toolList && toolList.length > 0) {
      body.tools = toolList;
      body.tool_choice = (cfg.toolChoice !== undefined && cfg.toolChoice !== null) ? cfg.toolChoice : 'auto';
    }
    return body;
  }

  if (protocol === 'openai-responses') {
    const body = {
      model: cfg.modelId,
      input: openAiResponsesInput(msgs),
      max_output_tokens: limit,
      store: false,
    };
    if (stream) body.stream = true;
    if (temp > 0) body.temperature = temp;
    if (toolList && toolList.length > 0) {
      const outTools = [];
      for (const tool of toolList) {
        const fn = toolFunction(tool);
        if (!fn) continue;
        outTools.push({
          type: 'function',
          name: optString(fn, 'name', ''),
          description: optString(fn, 'description', ''),
          parameters: defaultToolParameters(fn),
        });
      }
      if (outTools.length > 0) {
        body.tools = outTools;
        body.tool_choice = (cfg.toolChoice !== undefined && cfg.toolChoice !== null) ? cfg.toolChoice : 'auto';
      }
    }
    return body;
  }

  if (protocol === 'google-interactions') {
    const body = { model: cfg.modelId, stream: true, store: false };
    const input = [];
    let system = '';
    const callNames = new Map();
    for (const m of msgs) {
      if (!isPlainObject(m)) continue;
      const role = optString(m, 'role', 'user');
      if (role === 'system' || role === 'developer') {
        const text = contentText(m.content);
        if (text) system += (system ? '\n\n' : '') + text;
        continue;
      }
      if (role === 'assistant') {
        const text = contentText(m.content);
        if (text) input.push({ type: 'model_output', content: [{ type: 'text', text }] });
        if (Array.isArray(m.tool_calls)) {
          for (const call of m.tool_calls) {
            if (!isPlainObject(call)) continue;
            const fn = isPlainObject(call.function) ? call.function : call;
            const name = optString(fn, 'name', '');
            const id = optString(call, 'id', '');
            if (id) callNames.set(id, name);
            const args = parseAny(optString(fn, 'arguments', '{}'));
            input.push({
              type: 'function_call',
              id,
              name,
              arguments: isPlainObject(args) ? args : {},
              signature: 'skip_thought_signature_validator',
            });
          }
        }
        continue;
      }
      if (role === 'tool') {
        const callId = optString(m, 'tool_call_id', '');
        const name = callNames.has(callId) ? callNames.get(callId) : optString(m, 'name', 'tool');
        const raw = contentText(m.content);
        const parsed = parseAny(raw);
        input.push({
          type: 'function_result',
          call_id: callId,
          name,
          result: isPlainObject(parsed) ? parsed : raw,
        });
        continue;
      }
      const content = [];
      const rawContent = m.content;
      if (Array.isArray(rawContent)) {
        for (const part of rawContent) {
          if (!isPlainObject(part)) continue;
          const type = optString(part, 'type', '');
          if (type === 'text' || type === 'input_text' || Object.prototype.hasOwnProperty.call(part, 'text')) {
            const text = optString(part, 'text', '');
            if (text) content.push({ type: 'text', text });
          } else if (type === 'image_url') {
            const media = interactionsMedia(part);
            if (media) content.push(media);
          }
        }
      } else {
        const text = contentText(rawContent);
        if (text) content.push({ type: 'text', text });
      }
      if (content.length > 0) input.push({ type: 'user_input', content });
    }
    if (input.length > 0) body.input = input;
    if (system) body.system_instruction = system;
    const gen = { max_output_tokens: limit };
    if (temp > 0) gen.temperature = temp;
    if (toolList && toolList.length > 0) {
      const outTools = [];
      for (const tool of toolList) {
        const fn = toolFunction(tool);
        if (!fn) continue;
        outTools.push({
          type: 'function',
          name: optString(fn, 'name', ''),
          description: optString(fn, 'description', ''),
          parameters: defaultToolParameters(fn),
        });
      }
      if (outTools.length > 0) {
        body.tools = outTools;
        gen.tool_choice = (cfg.toolChoice !== undefined && cfg.toolChoice !== null) ? cfg.toolChoice : 'auto';
      }
    }
    body.generation_config = gen;
    return body;
  }

  if (protocol === 'anthropic-messages') {
    const body = { model: cfg.modelId, max_tokens: limit };
    const converted = [];
    let system = '';
    for (const m of msgs) {
      if (!isPlainObject(m)) continue;
      const role = optString(m, 'role', 'user');
      if (role === 'system' || role === 'developer') {
        const text = contentText(m.content);
        if (text) system += (system ? '\n\n' : '') + text;
        continue;
      }
      const blocks = [];
      if (role === 'assistant') {
        const text = contentText(m.content);
        if (text) blocks.push({ type: 'text', text });
        if (Array.isArray(m.tool_calls)) {
          for (let j = 0; j < m.tool_calls.length; j += 1) {
            const call = m.tool_calls[j];
            if (!isPlainObject(call)) continue;
            const fn = isPlainObject(call.function) ? call.function : call;
            blocks.push({
              type: 'tool_use',
              id: optString(call, 'id', 'call_' + j),
              name: optString(fn, 'name', ''),
              input: parseObject(optString(fn, 'arguments', '{}')),
            });
          }
        }
        if (blocks.length === 0) continue;
        appendAnthropicMessage(converted, 'assistant', blocks);
      } else if (role === 'tool') {
        blocks.push({
          type: 'tool_result',
          tool_use_id: optString(m, 'tool_call_id', ''),
          content: contentText(m.content),
        });
        appendAnthropicMessage(converted, 'user', blocks);
      } else {
        const content = m.content;
        if (Array.isArray(content)) {
          for (const part of content) {
            if (!isPlainObject(part)) {
              if (typeof part === 'string' && part) blocks.push({ type: 'text', text: part });
              continue;
            }
            const type = optString(part, 'type', '');
            if (type === 'text' || type === 'input_text' || Object.prototype.hasOwnProperty.call(part, 'text')) {
              const text = optString(part, 'text', '');
              if (text) blocks.push({ type: 'text', text });
            } else if (type === 'image_url') {
              const block = anthropicImageBlock(part);
              if (block) blocks.push(block);
            }
          }
        } else {
          const text = contentText(content);
          if (!text) continue;
          blocks.push({ type: 'text', text });
        }
        appendAnthropicMessage(converted, 'user', blocks);
      }
    }
    body.messages = converted;
    if (system) body.system = system;
    if (stream) body.stream = true;
    if (temp > 0) body.temperature = temp;
    if (toolList && toolList.length > 0) {
      const outTools = [];
      for (const tool of toolList) {
        const fn = toolFunction(tool);
        if (!fn) continue;
        outTools.push({
          name: optString(fn, 'name', ''),
          description: optString(fn, 'description', ''),
          input_schema: defaultToolParameters(fn),
        });
      }
      if (outTools.length > 0) {
        body.tools = outTools;
        body.tool_choice = mapAnthropicToolChoice(cfg.toolChoice);
      }
    }
    return body;
  }

  if (protocol === 'google-generative') {
    const body = {};
    const contents = [];
    const systemParts = [];
    const callNames = new Map();
    for (const m of msgs) {
      if (!isPlainObject(m)) continue;
      const role = optString(m, 'role', 'user');
      if (role === 'system' || role === 'developer') {
        const text = contentText(m.content);
        if (text) systemParts.push({ text });
        continue;
      }
      const parts = [];
      if (role === 'assistant') {
        const text = contentText(m.content);
        if (text) parts.push({ text });
        if (Array.isArray(m.tool_calls)) {
          for (const call of m.tool_calls) {
            if (!isPlainObject(call)) continue;
            const fn = isPlainObject(call.function) ? call.function : call;
            const name = optString(fn, 'name', '');
            const id = optString(call, 'id', '');
            if (id) callNames.set(id, name);
            parts.push({ functionCall: { name, args: parseObject(optString(fn, 'arguments', '{}')) } });
          }
        }
        if (parts.length > 0) contents.push({ role: 'model', parts });
      } else if (role === 'tool') {
        const callId = optString(m, 'tool_call_id', '');
        const name = callNames.has(callId) ? callNames.get(callId) : optString(m, 'name', 'tool');
        const raw = contentText(m.content);
        const parsed = parseAny(raw);
        const response = isPlainObject(parsed) ? parsed : { result: raw };
        contents.push({ role: 'user', parts: [{ functionResponse: { name, response } }] });
      } else {
        const content = m.content;
        if (Array.isArray(content)) {
          for (const part of content) {
            if (!isPlainObject(part)) continue;
            const type = optString(part, 'type', '');
            if (type === 'text' || type === 'input_text' || Object.prototype.hasOwnProperty.call(part, 'text')) {
              const text = optString(part, 'text', '');
              if (text) parts.push({ text });
            } else if (type === 'image_url') {
              const inline = geminiInlineData(part);
              if (inline) parts.push(inline);
            }
          }
        } else {
          const text = contentText(content);
          if (text) parts.push({ text });
        }
        if (parts.length > 0) contents.push({ role: 'user', parts });
      }
    }
    body.contents = contents;
    if (systemParts.length > 0) body.systemInstruction = { parts: systemParts };
    const gen = { maxOutputTokens: limit };
    if (temp > 0) gen.temperature = temp;
    body.generationConfig = gen;
    if (toolList && toolList.length > 0) {
      const decls = [];
      for (const tool of toolList) {
        const fn = toolFunction(tool);
        if (!fn) continue;
        decls.push({
          name: optString(fn, 'name', ''),
          description: optString(fn, 'description', ''),
          parametersJsonSchema: defaultToolParameters(fn),
        });
      }
      if (decls.length > 0) body.tools = [{ functionDeclarations: decls }];
    }
    return body;
  }

  throw new Error('不支持的协议：' + protocol);
}

// ---------------------------------------------------------------- generate

function newToolCall() {
  return { id: '', name: '', arguments: '', streamIndex: -1 };
}

function newResult() {
  return {
    ok: false,
    error: null,
    text: '',
    reasoning: '',
    finish: '',
    toolCalls: [],
    usage: {},
    durationMs: 0,
    attempts: 1,
    aborted: false,
    firstTextMs: -1,
    firstReasoningMs: -1,
    textChunks: 0,
    reasoningChunks: 0,
    firstTokenMs: -1,
    generationMs: 0,
    decodeMs: -1,
    tokensPerSecond: 0,
    tpsBasis: '',
    overallTokensPerSecond: 0,
    estimated: false,
    outputTokens: -1,
    reasoningTokens: -1,
    textTokens: -1,
    textChars: 0,
  };
}

function newParseHolder() {
  return {
    text: '',
    reasoning: '',
    textDelta: '',
    reasoningDelta: '',
    finish: '',
    outputTokens: -1,
    reasoningTokens: -1,
    toolCalls: [],
  };
}

/** Java IOException-equivalent thrown while parsing a 2xx payload. */
class IoLikeError extends Error {}
/** JSON.parse failure of a 2xx payload (Java JSONException is a RuntimeException). */
class JsonSyntaxError extends Error {}

function networkErrorMessage(e) {
  if (!e) return 'unknown error';
  const base = e.message || String(e);
  const cause = e.cause;
  if (cause) {
    const cm = cause.message || cause.code || '';
    if (cm && !base.includes(cm)) return base + ': ' + cm;
  }
  return base;
}

function httpError(status, raw) {
  const e = makeError('http_' + status, status, '', status === 429 || status >= 500);
  let message = '';
  let code = 'http_' + status;
  try {
    const json = JSON.parse(raw == null || raw === '' ? '{}' : raw);
    if (isPlainObject(json)) {
      const err = json.error;
      if (isPlainObject(err)) {
        message = optString(err, 'message', optString(err, 'msg', optString(err, 'code', '')));
        const c = optString(err, 'code', '');
        if (c) code = c;
      } else if (typeof err === 'string') {
        message = err;
      } else if (Object.prototype.hasOwnProperty.call(json, 'message')) {
        message = optString(json, 'message', '');
      }
    }
  } catch (ignored) {
    const t = raw == null ? '' : String(raw).trim();
    if (t) message = t.length > 180 ? t.slice(0, 180) : t;
  }
  if (!message) message = 'HTTP ' + status;
  else message = message + '（HTTP ' + status + '）';
  e.code = code;
  e.message = message;
  return e;
}

function mapFetchFailure(e, result, handle, cancelFlag, timedOut, timeoutMs, elapsed) {
  result.durationMs = elapsed;
  if (isCancelled(handle, cancelFlag)) {
    result.aborted = true;
    result.error = makeError('cancelled', 0, '已取消', false);
  } else if (timedOut) {
    result.error = makeError('request_failed', 0, '请求模型 API 失败：timeout after ' + Math.round(timeoutMs / 1000) + 's', true);
  } else {
    result.error = makeError('request_failed', 0, '请求模型 API 失败：' + networkErrorMessage(e), true);
  }
  return result;
}

async function generate(cfg, messages, tools, maxTokens, stream, listener, handle, cancelFlag, temperature) {
  const temp = typeof temperature === 'number' ? temperature : 0;
  const attempts = 1 + Math.max(0, Math.min(5, Number(cfg && cfg.retries) || 0));
  let last = null;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    if (isCancelled(handle, cancelFlag)) {
      const cancelled = newResult();
      cancelled.aborted = true;
      cancelled.error = makeError('cancelled', 0, '已取消', false);
      cancelled.attempts = attempt - 1;
      return cancelled;
    }
    const result = await generateOnce(cfg, messages, tools, maxTokens, stream, listener, handle, cancelFlag, temp);
    result.attempts = attempt;
    last = result;
    if (result.ok || result.aborted || !result.error || !result.error.retryable || attempt >= attempts) {
      return result;
    }
    await sleep(250 * attempt);
    if (isCancelled(handle, cancelFlag)) {
      const cancelled = newResult();
      cancelled.aborted = true;
      cancelled.error = makeError('cancelled', 0, '已取消', false);
      cancelled.attempts = attempt;
      return cancelled;
    }
  }
  return last;
}

async function generateOnce(cfg, messages, tools, maxTokens, stream, listener, handle, cancelFlag, temperature) {
  const started = Date.now();
  const result = newResult();
  const elapsed = () => Math.max(0, Date.now() - started);
  const invalid = validateConfig(cfg, true);
  if (invalid) {
    result.error = invalid;
    result.durationMs = 0;
    return result;
  }

  const controller = new AbortController();
  const timeoutMs = Math.max(5, cfg.timeoutSec || 300) * 1000;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try { controller.abort(); } catch (e) { /* ignore */ }
  }, timeoutMs);
  const abortFn = () => { try { controller.abort(); } catch (e) { /* ignore */ } };
  if (handle) handle.attach(abortFn);

  try {
    if (isCancelled(handle, cancelFlag)) {
      controller.abort();
      result.aborted = true;
      result.error = makeError('cancelled', 0, '已取消', false);
      result.durationMs = elapsed();
      return result;
    }

    let bodyObj;
    try {
      bodyObj = buildBody(cfg, messages, tools, maxTokens, stream, temperature);
    } catch (be) {
      result.error = makeError('request_failed', 0, be && be.message ? be.message : String(be), false);
      result.durationMs = elapsed();
      return result;
    }
    const url = urlFor(cfg.baseURL, cfg.protocol, cfg.modelId, stream);
    const reqHeaders = headersFor(cfg, stream);

    let resp;
    try {
      resp = await fetch(url, {
        method: 'POST',
        headers: reqHeaders,
        body: JSON.stringify(bodyObj),
        signal: controller.signal,
        redirect: 'follow',
      });
    } catch (e) {
      return mapFetchFailure(e, result, handle, cancelFlag, timedOut, timeoutMs, elapsed());
    }

    const status = resp.status;
    if (!resp.ok) {
      let raw = '';
      try {
        raw = await resp.text();
      } catch (e) {
        return mapFetchFailure(e, result, handle, cancelFlag, timedOut, timeoutMs, elapsed());
      }
      result.error = httpError(status, raw);
      result.durationMs = elapsed();
      return result;
    }

    const contentType = (resp.headers.get('content-type') || '').toLowerCase();
    const eventStream = contentType.includes('text/event-stream');
    const interactions = cfg.protocol === 'google-interactions';
    if (eventStream) {
      await readStream(cfg.protocol, resp.body, listener, result, started);
    } else if (stream || interactions) {
      let raw;
      try { raw = await resp.text(); } catch (e) {
        return mapFetchFailure(e, result, handle, cancelFlag, timedOut, timeoutMs, elapsed());
      }
      if (raw.trim().startsWith('data:') || raw.includes('\ndata:')) {
        parseSseText(cfg.protocol, raw, listener, result, started);
      } else {
        let json;
        try { json = JSON.parse(raw); } catch (pe) { throw new JsonSyntaxError(pe && pe.message ? pe.message : '响应不是有效 JSON'); }
        parseNonStream(cfg.protocol, json, result);
      }
    } else {
      let raw;
      try { raw = await resp.text(); } catch (e) {
        return mapFetchFailure(e, result, handle, cancelFlag, timedOut, timeoutMs, elapsed());
      }
      let json;
      try { json = JSON.parse(raw); } catch (pe) { throw new JsonSyntaxError(pe && pe.message ? pe.message : '响应不是有效 JSON'); }
      parseNonStream(cfg.protocol, json, result);
    }

    result.toolCalls = result.toolCalls.filter((call) => !!validToolName(call && call.name));
    result.durationMs = elapsed();
    if (stream) finalizeStreamMetrics(result);
    if (result.error) {
      result.ok = false;
    } else if (!result.text.trim() && result.toolCalls.length === 0 && !result.reasoning.trim()) {
      result.ok = false;
      result.error = makeError('empty_response', 0,
        '模型返回了空内容（finish=' + result.finish + '，reasoning ' + result.reasoning.length + ' 字符）', false);
    } else {
      result.ok = true;
    }
    return result;
  } catch (e) {
    if (isCancelled(handle, cancelFlag)) {
      result.aborted = true;
      result.error = makeError('cancelled', 0, '已取消', false);
      result.durationMs = elapsed();
      return result;
    }
    if (e instanceof IoLikeError) {
      if (timedOut) {
        result.error = makeError('request_failed', 0, '请求模型 API 失败：timeout after ' + Math.round(timeoutMs / 1000) + 's', true);
      } else {
        result.error = makeError('request_failed', 0, '请求模型 API 失败：' + e.message, true);
      }
      result.durationMs = elapsed();
      return result;
    }
    if (e instanceof JsonSyntaxError) {
      result.error = makeError('request_failed', 0, e.message, false);
      result.durationMs = elapsed();
      return result;
    }
    return mapFetchFailure(e, result, handle, cancelFlag, timedOut, timeoutMs, elapsed());
  } finally {
    clearTimeout(timer);
    if (handle) handle.detach(abortFn);
  }
}

// ---------------------------------------------------------------- parsing

async function readStream(protocol, body, listener, result, started) {
  if (!body) return;
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  const processLine = (line) => {
    const t = line.trim();
    if (!t.startsWith('data:')) return;
    const data = t.slice(5).trim();
    if (!data || data === '[DONE]') return;
    let ev;
    try { ev = JSON.parse(data); } catch (e) { return; }
    if (!isPlainObject(ev)) return;
    applyStreamEvent(protocol, ev, listener, result, started);
  };
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true });
    let idx;
    while ((idx = buffer.indexOf('\n')) >= 0) {
      let line = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      processLine(line);
    }
  }
  buffer += decoder.decode();
  if (buffer) {
    for (let line of buffer.split('\n')) {
      if (line.endsWith('\r')) line = line.slice(0, -1);
      processLine(line);
    }
  }
}

function parseSseText(protocol, text, listener, result, started) {
  for (const line of String(text == null ? '' : text).split('\n')) {
    const t = line.trim();
    if (!t.startsWith('data:')) continue;
    const data = t.slice(5).trim();
    if (!data || data === '[DONE]') continue;
    try {
      const ev = JSON.parse(data);
      if (isPlainObject(ev)) applyStreamEvent(protocol, ev, listener, result, started);
    } catch (e) { /* ignore malformed line */ }
  }
}

function pushText(result, listener, delta, started) {
  if (typeof delta !== 'string' || delta === '') return;
  if (result.firstTextMs < 0) result.firstTextMs = Date.now() - started;
  result.textChunks += 1;
  result.text += delta;
  if (listener) listener.onDelta('text', delta);
}

function pushReasoning(result, listener, delta, started) {
  if (typeof delta !== 'string' || delta === '') return;
  if (result.firstReasoningMs < 0) result.firstReasoningMs = Date.now() - started;
  result.reasoningChunks += 1;
  result.reasoning += delta;
  if (listener) listener.onDelta('reasoning', delta);
}

function streamError(ev) {
  const err = ev.error;
  let msg = '流返回错误';
  if (isPlainObject(err)) {
    msg = optString(err, 'message', optString(err, 'code', msg));
  } else if (typeof err === 'string') {
    msg = err;
  } else if (Object.prototype.hasOwnProperty.call(ev, 'message')) {
    msg = optString(ev, 'message', msg);
  }
  return makeError('stream_error', 0, msg, false);
}

function findToolCall(result, id, index) {
  if (id) {
    for (const call of result.toolCalls) {
      if (id === call.id) return call;
    }
  }
  if (index >= 0 && index < result.toolCalls.length) return result.toolCalls[index];
  return null;
}

function mergeToolCalls(result, calls) {
  if (!Array.isArray(calls)) return;
  for (let i = 0; i < calls.length; i += 1) {
    const row = calls[i];
    if (!isPlainObject(row)) continue;
    let index = optInt(row, 'index', i);
    if (!Number.isFinite(index) || index < 0) index = i;
    while (result.toolCalls.length <= index) result.toolCalls.push(newToolCall());
    const slot = result.toolCalls[index];
    const id = optString(row, 'id', '');
    if (id) slot.id = id;
    const fn = isPlainObject(row.function) ? row.function : null;
    if (fn) {
      const name = validToolName(optString(fn, 'name', ''));
      if (name) slot.name = name;
      const args = stringValue(fn, 'arguments');
      if (args) slot.arguments += args;
    } else {
      const name = validToolName(optString(row, 'name', ''));
      if (name) slot.name = name;
      const args = stringValue(row, 'arguments');
      if (args) slot.arguments += args;
    }
  }
}

function applyStreamEvent(protocol, ev, listener, result, started) {
  if (protocol === 'openai-chat') {
    if (Object.prototype.hasOwnProperty.call(ev, 'error') && ev.error !== null && ev.error !== undefined) {
      result.error = streamError(ev);
      return;
    }
    if (isPlainObject(ev.usage)) mergeUsage(result, 'openai-chat', ev.usage);
    const choices = Array.isArray(ev.choices) ? ev.choices : null;
    if (choices && choices.length > 0) {
      const choice = choices[0];
      if (isPlainObject(choice)) {
        let delta = isPlainObject(choice.delta) ? choice.delta : null;
        if (!delta) delta = isPlainObject(choice.message) ? choice.message : null;
        if (delta) {
          let reasoning = stringValue(delta, 'reasoning_content');
          if (!reasoning) reasoning = stringValue(delta, 'reasoning');
          pushReasoning(result, listener, reasoning, started);
          pushText(result, listener, contentText(delta.content), started);
          mergeToolCalls(result, delta.tool_calls);
        }
        const fr = optString(choice, 'finish_reason', '');
        if (fr && fr !== 'null') result.finish = fr;
      }
    }
    return;
  }

  if (protocol === 'openai-responses') {
    const type = optString(ev, 'type', '');
    if (type === 'response.output_text.delta') {
      pushText(result, listener, optString(ev, 'delta', ''), started);
    } else if (type === 'response.reasoning_summary_text.delta' || type === 'response.reasoning_text.delta') {
      pushReasoning(result, listener, optString(ev, 'delta', ''), started);
    } else if (type === 'response.output_item.added') {
      const item = isPlainObject(ev.item) ? ev.item : null;
      if (item && optString(item, 'type', '') === 'function_call') {
        const call = newToolCall();
        call.id = optString(item, 'call_id', optString(item, 'id', 'call_' + result.toolCalls.length));
        call.name = validToolName(optString(item, 'name', ''));
        call.arguments = optString(item, 'arguments', '');
        if (call.name) result.toolCalls.push(call);
      }
    } else if (type === 'response.function_call_arguments.delta') {
      const itemId = optString(ev, 'item_id', optString(ev, 'call_id', ''));
      const call = findToolCall(result, itemId, optInt(ev, 'output_index', -1));
      if (call) call.arguments += optString(ev, 'delta', '');
    } else if (type === 'response.function_call_arguments.done') {
      const itemId = optString(ev, 'item_id', optString(ev, 'call_id', ''));
      const call = findToolCall(result, itemId, optInt(ev, 'output_index', -1));
      if (call && Object.prototype.hasOwnProperty.call(ev, 'arguments')) {
        call.arguments = optString(ev, 'arguments', call.arguments);
      }
    } else if (type === 'response.output_item.done') {
      const item = isPlainObject(ev.item) ? ev.item : null;
      if (item && optString(item, 'type', '') === 'function_call') {
        let call = findToolCall(result, optString(item, 'call_id', optString(item, 'id', '')), -1);
        if (!call) { call = newToolCall(); result.toolCalls.push(call); }
        call.id = optString(item, 'call_id', optString(item, 'id', call.id));
        const doneName = validToolName(optString(item, 'name', call.name));
        if (doneName) call.name = doneName;
        call.arguments = optString(item, 'arguments', call.arguments);
      }
    } else if (type === 'response.completed') {
      const resp = isPlainObject(ev.response) ? ev.response : null;
      if (resp) {
        mergeUsage(result, 'openai-responses', isPlainObject(resp.usage) ? resp.usage : null);
        const st = optString(resp, 'status', '');
        if (st) result.finish = st;
        if (!result.text) {
          const ph = newParseHolder();
          parseResponsesOutput(resp, ph);
          if (ph.text) result.text = ph.text;
          if (ph.reasoning) result.reasoning = ph.reasoning;
          if (result.toolCalls.length === 0) result.toolCalls.push(...ph.toolCalls);
        }
      }
    } else if (type === 'response.failed' || type === 'error') {
      const resp = isPlainObject(ev.response) ? ev.response : null;
      const err = resp && isPlainObject(resp.error) ? resp.error
        : (isPlainObject(ev.error) ? ev.error : null);
      let msg;
      if (err) msg = optString(err, 'message', 'Responses 流返回错误');
      else if (typeof ev.error === 'string' && ev.error) msg = ev.error;
      else msg = optString(ev, 'message', 'Responses 流返回错误');
      result.error = makeError('stream_error', 0, msg, false);
    }
    return;
  }

  if (protocol === 'google-interactions') {
    const eventType = optString(ev, 'event_type', '');
    if (eventType === 'step.start') {
      const index = optInt(ev, 'index', 0);
      const step = isPlainObject(ev.step) ? ev.step : null;
      if (step) {
        const type = optString(step, 'type', '');
        if (type === 'thought') {
          const summary = Array.isArray(step.summary) ? step.summary : null;
          if (summary) {
            for (const part of summary) {
              if (isPlainObject(part)) pushReasoning(result, listener, optString(part, 'text', ''), started);
            }
          }
        } else if (type === 'model_output') {
          const content = Array.isArray(step.content) ? step.content : null;
          if (content) {
            for (const part of content) {
              if (isPlainObject(part) && optString(part, 'type', 'text') === 'text') {
                pushText(result, listener, optString(part, 'text', ''), started);
              }
            }
          }
        } else if (type === 'function_call') {
          const call = newToolCall();
          const id = optString(step, 'id', '');
          call.id = id || ('call_' + index);
          call.name = validToolName(optString(step, 'name', ''));
          const args = step.arguments;
          call.arguments = isPlainObject(args) && Object.keys(args).length > 0 ? JSON.stringify(args) : '';
          call.streamIndex = index;
          if (call.name) result.toolCalls.push(call);
        }
      }
    } else if (eventType === 'step.delta') {
      const index = optInt(ev, 'index', 0);
      const delta = isPlainObject(ev.delta) ? ev.delta : null;
      if (delta) {
        const dt = optString(delta, 'type', '');
        if (dt === 'text') {
          pushText(result, listener, optString(delta, 'text', ''), started);
        } else if (dt === 'thought_summary') {
          const content = isPlainObject(delta.content) ? delta.content : null;
          const text = content ? optString(content, 'text', '') : optString(delta, 'text', '');
          pushReasoning(result, listener, text, started);
        } else if (dt === 'arguments_delta') {
          let call = null;
          for (const row of result.toolCalls) {
            if (row.streamIndex === index) { call = row; break; }
          }
          if (call) call.arguments += optString(delta, 'arguments', '');
        }
      }
    } else if (eventType === 'interaction.status_update') {
      mergeUsage(result, protocol, isPlainObject(ev.usage) ? ev.usage : null);
    } else if (eventType === 'interaction.completed') {
      const interaction = isPlainObject(ev.interaction) ? ev.interaction : null;
      if (interaction) {
        mergeUsage(result, protocol, isPlainObject(interaction.usage) ? interaction.usage : null);
        const status = optString(interaction, 'status', '');
        if (status === 'failed' || status === 'cancelled') {
          let msg = 'Google Interactions ' + status;
          const errors = Array.isArray(interaction.errors) ? interaction.errors : null;
          if (errors && errors.length > 0 && isPlainObject(errors[0]) && optString(errors[0], 'message', '')) {
            msg = optString(errors[0], 'message', msg);
          }
          result.error = makeError('stream_error', 0, msg, false);
        } else if (status === 'requires_action' || result.toolCalls.length > 0) {
          result.finish = 'tool_calls';
        } else if (status === 'incomplete') {
          result.finish = 'length';
        } else {
          result.finish = 'stop';
        }
      }
    } else if (eventType === 'error') {
      const err = ev.error;
      let msg = 'Google Interactions stream error';
      if (isPlainObject(err)) {
        const m = optString(err, 'message', '');
        msg = m || optString(err, 'error_type', optString(err, 'code', msg));
      } else if (typeof err === 'string') {
        msg = err;
      }
      result.error = makeError('stream_error', 0, msg, false);
    }
    return;
  }

  if (protocol === 'anthropic-messages') {
    const type = optString(ev, 'type', '');
    if (type === 'message_start') {
      const msg = isPlainObject(ev.message) ? ev.message : null;
      if (msg) mergeUsage(result, 'anthropic-messages', isPlainObject(msg.usage) ? msg.usage : null);
    } else if (type === 'content_block_start') {
      const block = isPlainObject(ev.content_block) ? ev.content_block : null;
      const index = optInt(ev, 'index', 0);
      if (block && optString(block, 'type', '') === 'tool_use') {
        const call = newToolCall();
        call.id = optString(block, 'id', 'call_' + index);
        call.name = validToolName(optString(block, 'name', ''));
        call.arguments = '';
        call.streamIndex = index;
        if (call.name) result.toolCalls.push(call);
      }
    } else if (type === 'content_block_delta') {
      const delta = isPlainObject(ev.delta) ? ev.delta : null;
      if (delta) {
        const dt = optString(delta, 'type', '');
        if (dt === 'text_delta') {
          pushText(result, listener, optString(delta, 'text', ''), started);
        } else if (dt === 'thinking_delta') {
          pushReasoning(result, listener, optString(delta, 'thinking', optString(delta, 'text', '')), started);
        } else if (dt === 'input_json_delta') {
          const index = optInt(ev, 'index', 0);
          let call = null;
          for (const row of result.toolCalls) {
            if (row.streamIndex === index) { call = row; break; }
          }
          if (call) call.arguments += optString(delta, 'partial_json', '');
        }
      }
    } else if (type === 'message_delta') {
      const delta = isPlainObject(ev.delta) ? ev.delta : null;
      if (delta && optString(delta, 'stop_reason', '')) {
        result.finish = mapAnthropicFinish(optString(delta, 'stop_reason', ''));
      }
      mergeUsage(result, 'anthropic-messages', isPlainObject(ev.usage) ? ev.usage : null);
    } else if (type === 'error') {
      const err = isPlainObject(ev.error) ? ev.error : null;
      result.error = makeError('stream_error', 0, err ? optString(err, 'message', 'Anthropic 流返回错误') : 'Anthropic 流返回错误', false);
    }
    return;
  }

  if (protocol === 'google-generative') {
    if (Object.prototype.hasOwnProperty.call(ev, 'error') && ev.error !== null && ev.error !== undefined) {
      const err = isPlainObject(ev.error) ? ev.error : null;
      result.error = makeError('stream_error', 0, err ? optString(err, 'message', 'Gemini 流返回错误') : 'Gemini 流返回错误', false);
      return;
    }
    mergeUsage(result, 'google-generative', isPlainObject(ev.usageMetadata) ? ev.usageMetadata : null);
    const ph = newParseHolder();
    parseGeminiPayload(ev, ph);
    pushReasoning(result, listener, ph.reasoningDelta, started);
    pushText(result, listener, ph.textDelta, started);
    if (ph.toolCalls.length > 0) result.toolCalls.push(...ph.toolCalls);
    if (ph.finish) result.finish = mapGeminiFinish(ph.finish);
  }
}

function parseNonStream(protocol, json, result) {
  if (!isPlainObject(json)) throw new IoLikeError('响应不是有效 JSON');
  if (Object.prototype.hasOwnProperty.call(json, 'error') && json.error !== null && json.error !== undefined) {
    const err = json.error;
    let message;
    if (isPlainObject(err)) message = optString(err, 'message', optString(err, 'msg', JSON.stringify(err)));
    else message = typeof err === 'string' ? err : stringValueOf(err);
    result.error = makeError('api_error', 0, message, false);
    return;
  }
  if (protocol === 'openai-chat') {
    mergeUsage(result, protocol, isPlainObject(json.usage) ? json.usage : null);
    const choices = Array.isArray(json.choices) ? json.choices : null;
    if (!choices || choices.length === 0) throw new IoLikeError('模型没有返回 choice');
    const choice = isPlainObject(choices[0]) ? choices[0] : null;
    let msg = choice && isPlainObject(choice.message) ? choice.message : null;
    if (!msg && choice && isPlainObject(choice.delta)) msg = choice.delta;
    if (!msg) throw new IoLikeError('模型没有返回 message');
    result.text = contentText(msg.content);
    result.reasoning = stringValue(msg, 'reasoning_content');
    if (!result.reasoning) result.reasoning = stringValue(msg, 'reasoning');
    result.finish = optString(choice, 'finish_reason', '');
    if (Array.isArray(msg.tool_calls)) {
      for (let i = 0; i < msg.tool_calls.length; i += 1) {
        const row = msg.tool_calls[i];
        if (!isPlainObject(row)) continue;
        const call = newToolCall();
        call.id = optString(row, 'id', 'call_' + i);
        const fn = isPlainObject(row.function) ? row.function : row;
        call.name = validToolName(optString(fn, 'name', ''));
        call.arguments = optString(fn, 'arguments', '');
        if (!call.name) continue;
        result.toolCalls.push(call);
      }
    }
    if (isPlainObject(msg.function_call)) {
      const fn = msg.function_call;
      const call = newToolCall();
      call.id = 'call_' + result.toolCalls.length;
      call.name = validToolName(optString(fn, 'name', ''));
      call.arguments = optString(fn, 'arguments', '');
      if (call.name) result.toolCalls.push(call);
    }
    return;
  }
  if (protocol === 'openai-responses') {
    mergeUsage(result, protocol, isPlainObject(json.usage) ? json.usage : null);
    const ph = newParseHolder();
    parseResponsesOutput(json, ph);
    result.text = ph.text;
    result.reasoning = ph.reasoning;
    result.toolCalls.push(...ph.toolCalls);
    result.finish = optString(json, 'status', '');
    if (!result.text) result.text = optString(json, 'output_text', '');
    return;
  }
  if (protocol === 'anthropic-messages') {
    mergeUsage(result, protocol, isPlainObject(json.usage) ? json.usage : null);
    result.finish = mapAnthropicFinish(optString(json, 'stop_reason', ''));
    const content = Array.isArray(json.content) ? json.content : null;
    if (content) {
      for (let i = 0; i < content.length; i += 1) {
        const block = content[i];
        if (!isPlainObject(block)) continue;
        const type = optString(block, 'type', '');
        if (type === 'text') {
          result.text += optString(block, 'text', '');
        } else if (type === 'thinking') {
          result.reasoning += optString(block, 'thinking', optString(block, 'text', ''));
        } else if (type === 'tool_use') {
          const call = newToolCall();
          call.id = optString(block, 'id', 'call_' + i);
          call.name = validToolName(optString(block, 'name', ''));
          const input = block.input;
          call.arguments = (input === undefined || input === null) ? '{}'
            : (typeof input === 'string' ? input : JSON.stringify(input));
          if (call.name) result.toolCalls.push(call);
        }
      }
    }
    return;
  }
  if (protocol === 'google-generative') {
    mergeUsage(result, protocol, isPlainObject(json.usageMetadata) ? json.usageMetadata : null);
    const ph = newParseHolder();
    parseGeminiPayload(json, ph);
    result.text = ph.textDelta;
    result.reasoning = ph.reasoningDelta;
    result.toolCalls.push(...ph.toolCalls);
    result.finish = mapGeminiFinish(ph.finish);
    return;
  }
  // google-interactions: non-stream JSON is not produced; Java leaves the result empty.
}

function parseResponsesOutput(json, ph) {
  if (!isPlainObject(json)) return;
  const output = Array.isArray(json.output) ? json.output : null;
  if (!output) return;
  for (const item of output) {
    if (!isPlainObject(item)) continue;
    const type = optString(item, 'type', '');
    if (type === 'message') {
      const content = Array.isArray(item.content) ? item.content : null;
      if (content) {
        for (const part of content) {
          if (!isPlainObject(part)) continue;
          const pt = optString(part, 'type', '');
          if (pt === 'output_text' || pt === 'text') ph.text += optString(part, 'text', '');
        }
      }
    } else if (type === 'function_call') {
      const call = newToolCall();
      call.id = optString(item, 'call_id', optString(item, 'id', 'call_' + ph.toolCalls.length));
      call.name = validToolName(optString(item, 'name', ''));
      call.arguments = optString(item, 'arguments', '');
      if (call.name) ph.toolCalls.push(call);
    } else if (type === 'reasoning') {
      const summary = Array.isArray(item.summary) ? item.summary : null;
      if (summary) {
        for (const s of summary) {
          if (isPlainObject(s)) ph.reasoning += optString(s, 'text', '');
        }
      }
    }
  }
}

function parseGeminiPayload(json, ph) {
  const candidates = Array.isArray(json.candidates) ? json.candidates : null;
  if (!candidates || candidates.length === 0) return;
  const cand = isPlainObject(candidates[0]) ? candidates[0] : null;
  if (!cand) return;
  const fr = optString(cand, 'finishReason', '');
  if (fr) ph.finish = fr;
  const content = isPlainObject(cand.content) ? cand.content : null;
  const parts = content && Array.isArray(content.parts) ? content.parts : null;
  if (!parts) return;
  for (const part of parts) {
    if (!isPlainObject(part)) continue;
    if (optBoolean(part, 'thought', false)) {
      const t = optString(part, 'text', '');
      if (t) {
        ph.reasoningDelta += t;
        if (!ph.reasoning) ph.reasoning = ph.reasoningDelta;
      }
      continue;
    }
    const text = optString(part, 'text', '');
    if (text) {
      ph.textDelta += text;
      ph.text = ph.textDelta;
    }
    const fc = isPlainObject(part.functionCall) ? part.functionCall : null;
    if (fc) {
      const call = newToolCall();
      const hasId = Object.prototype.hasOwnProperty.call(fc, 'id') && fc.id !== null && fc.id !== undefined;
      call.id = hasId ? optString(fc, 'id', '') : 'call_' + (ph.toolCalls.length + 100);
      call.name = validToolName(optString(fc, 'name', ''));
      const args = fc.args;
      call.arguments = (args === undefined || args === null) ? '{}' : (typeof args === 'string' ? args : JSON.stringify(args));
      if (call.name) ph.toolCalls.push(call);
    }
  }
}

function mergeUsage(result, protocol, u) {
  if (!isPlainObject(u)) return;
  try {
    const usage = isPlainObject(result.usage) ? result.usage : {};
    let input = -1, output = -1, total = -1, cacheRead = -1, cacheWrite = -1, reasoning = -1;
    if (protocol === 'openai-chat') {
      input = optLong(u, 'prompt_tokens', -1);
      output = optLong(u, 'completion_tokens', -1);
      total = optLong(u, 'total_tokens', -1);
      const pd = isPlainObject(u.prompt_tokens_details) ? u.prompt_tokens_details : null;
      cacheRead = pd ? optLong(pd, 'cached_tokens', -1) : optLong(u, 'prompt_cache_hit_tokens', -1);
      let cd = isPlainObject(u.completion_tokens_details) ? u.completion_tokens_details : null;
      if (!cd) cd = isPlainObject(u.output_tokens_details) ? u.output_tokens_details : null;
      reasoning = cd ? optLong(cd, 'reasoning_tokens', -1) : -1;
    } else if (protocol === 'openai-responses') {
      input = optLong(u, 'input_tokens', -1);
      output = optLong(u, 'output_tokens', -1);
      total = optLong(u, 'total_tokens', -1);
      const id = isPlainObject(u.input_tokens_details) ? u.input_tokens_details : null;
      cacheRead = id ? optLong(id, 'cached_tokens', -1) : -1;
      const od = isPlainObject(u.output_tokens_details) ? u.output_tokens_details : null;
      reasoning = od ? optLong(od, 'reasoning_tokens', -1) : -1;
    } else if (protocol === 'anthropic-messages') {
      input = optLong(u, 'input_tokens', -1);
      output = optLong(u, 'output_tokens', -1);
      cacheRead = optLong(u, 'cache_read_input_tokens', -1);
      cacheWrite = optLong(u, 'cache_creation_input_tokens', -1);
      if (input >= 0 && output >= 0) total = input + Math.max(0, cacheRead) + Math.max(0, cacheWrite) + output;
    } else if (protocol === 'google-interactions') {
      input = optLong(u, 'total_input_tokens', -1);
      output = optLong(u, 'total_output_tokens', -1);
      total = optLong(u, 'total_tokens', -1);
      cacheRead = optLong(u, 'total_cached_tokens', -1);
      reasoning = optLong(u, 'total_thought_tokens', -1);
    } else if (protocol === 'google-generative') {
      input = optLong(u, 'promptTokenCount', -1);
      output = optLong(u, 'candidatesTokenCount', -1);
      total = optLong(u, 'totalTokenCount', -1);
      cacheRead = optLong(u, 'cachedContentTokenCount', -1);
      reasoning = optLong(u, 'thoughtsTokenCount', -1);
    }
    if (input >= 0) usage.inputTokens = input;
    if (output >= 0) usage.outputTokens = output;
    if (total >= 0) usage.totalTokens = total;
    if (cacheRead >= 0) usage.cacheReadTokens = cacheRead;
    if (cacheWrite >= 0) usage.cacheWriteTokens = cacheWrite;
    if (reasoning >= 0) usage.reasoningTokens = reasoning;
    const hasIn = Object.prototype.hasOwnProperty.call(usage, 'inputTokens');
    const hasOut = Object.prototype.hasOwnProperty.call(usage, 'outputTokens');
    if (protocol === 'anthropic-messages' && hasIn && hasOut) {
      usage.totalTokens = usage.inputTokens
        + Math.max(0, usage.cacheReadTokens || 0)
        + Math.max(0, usage.cacheWriteTokens || 0)
        + usage.outputTokens;
    } else if (!Object.prototype.hasOwnProperty.call(usage, 'totalTokens') && hasIn && hasOut) {
      usage.totalTokens = usage.inputTokens + Math.max(0, usage.cacheReadTokens || 0) + usage.outputTokens;
    }
    result.usage = usage;
  } catch (e) { /* ignore */ }
}

function mapAnthropicFinish(reason) {
  if (reason == null) return '';
  if (reason === 'end_turn' || reason === 'stop_sequence') return 'stop';
  if (reason === 'tool_use') return 'tool_calls';
  if (reason === 'max_tokens') return 'length';
  return reason;
}

function mapGeminiFinish(reason) {
  if (reason == null) return '';
  if (reason === 'STOP') return 'stop';
  if (reason === 'MAX_TOKENS') return 'length';
  return String(reason).toLowerCase();
}

function finalizeStreamMetrics(result) {
  result.textChars = result.text == null ? 0 : result.text.length;
  let out = optLong(result.usage, 'outputTokens', -1);
  if (out < 0 && result.text) {
    out = Math.max(1, Math.ceil(result.text.length / 4.0));
    result.estimated = true;
  }
  const reasoning = optLong(result.usage, 'reasoningTokens', -1);
  const textTokens = out >= 0
    ? Math.max(0, out - Math.max(0, reasoning))
    : (result.text ? Math.max(1, Math.ceil(result.text.length / 4.0)) : 0);
  result.outputTokens = out;
  result.reasoningTokens = reasoning;
  result.textTokens = textTokens;
  let firstToken = result.firstTextMs >= 0 ? result.firstTextMs : result.firstReasoningMs;
  if (result.firstTextMs >= 0 && result.firstReasoningMs >= 0) firstToken = Math.min(result.firstTextMs, result.firstReasoningMs);
  result.firstTokenMs = firstToken;
  result.generationMs = firstToken >= 0 ? Math.max(0, result.durationMs - firstToken) : result.durationMs;
  result.decodeMs = result.firstTextMs >= 0 ? Math.max(0, result.durationMs - result.firstTextMs) : -1;
  if (textTokens > 0) {
    if (result.decodeMs > 0) {
      result.tokensPerSecond = round1(textTokens / (result.decodeMs / 1000.0));
      result.tpsBasis = result.estimated ? 'estimated' : 'visible-text';
    } else {
      result.tokensPerSecond = round1(textTokens / (Math.max(result.durationMs, 1) / 1000.0));
      result.tpsBasis = 'total';
    }
  }
  if (out > 0) {
    result.overallTokensPerSecond = round1(out / (Math.max(result.generationMs, 1) / 1000.0));
  }
  try {
    if (!isPlainObject(result.usage)) result.usage = {};
    if (out >= 0 && !Object.prototype.hasOwnProperty.call(result.usage, 'outputTokens')) result.usage.outputTokens = out;
    if (out >= 0 && !Object.prototype.hasOwnProperty.call(result.usage, 'totalTokens')) {
      result.usage.totalTokens = (result.usage.inputTokens || 0) + out;
    }
    if (result.estimated) result.usage.estimated = true;
  } catch (e) { /* ignore */ }
}

function streamStepMessage(st) {
  if (!st || st.firstTextMs < 0) return '流结束但未收到正文文本增量（仅有思考内容或空响应）';
  let sb = '首字 ' + fmtFirstMs(st.firstTextMs);
  if (st.tokensPerSecond > 0) {
    sb += ' · ' + (st.estimated ? '约 ' : '') + trimNumber(st.tokensPerSecond)
      + ' tok/s' + (st.estimated ? '（估算）' : '');
  } else {
    sb += ' · tok/s 未提供（上游未返回 usage）';
  }
  if (st.textTokens >= 0) {
    sb += ' · 输出 ' + st.textTokens + ' tokens';
    if (st.reasoningTokens > 0) sb += '（另思考 ' + st.reasoningTokens + ' tokens）';
  }
  if (st.textChars > 0) sb += ' · ' + st.textChars + ' 字符';
  return sb;
}

// ---------------------------------------------------------------- discover

function firstPositive(obj, keys) {
  if (!isPlainObject(obj)) return -1;
  for (const k of keys) {
    const v = optLong(obj, k, 0);
    if (v > 0) return v;
  }
  return -1;
}

async function discover(cfg) {
  const out = {};
  try {
    const invalid = validateConfig(cfg, false);
    if (invalid && invalid.code !== 'model_failed') {
      out.ok = false;
      out.error = errorToJson(invalid);
      return out;
    }
    if (!hasKey(cfg) && !cfg.keyOptional) {
      out.ok = false;
      out.error = errorToJson(makeError('missing_key', 0, '缺少 API Key', false));
      return out;
    }
    const url = modelsUrlFor(cfg.baseURL, cfg.protocol);
    const h = headersFor(cfg, false);
    delete h['Content-Type'];
    delete h['Accept'];
    h['Accept'] = 'application/json';
    const timeoutMs = Math.max(5, cfg.timeoutSec || 300) * 1000;
    const controller = new AbortController();
    const timer = setTimeout(() => { try { controller.abort(); } catch (e) { /* ignore */ } }, timeoutMs);
    try {
      let resp;
      let raw;
      try {
        resp = await fetch(url, { method: 'GET', headers: h, signal: controller.signal, redirect: 'follow' });
        raw = await resp.text();
      } catch (fe) {
        if (fe && fe.name === 'AbortError') {
          out.ok = false;
          out.error = errorToJson(makeError('request_failed', 0, '请求模型 API 失败：timeout after ' + Math.round(timeoutMs / 1000) + 's', true));
          return out;
        }
        out.ok = false;
        out.error = errorToJson(makeError('request_failed', 0, networkErrorMessage(fe), true));
        return out;
      }
      const status = resp.status;
      let json = null;
      try { json = raw && raw.trim() ? JSON.parse(raw) : null; } catch (e) { json = null; }
      if (!resp.ok) {
        const e = errorToJson(makeError('http_' + status, status, 'HTTP ' + status, false));
        if (isPlainObject(json)) {
          const err = json.error;
          if (isPlainObject(err)) {
            const msg = optString(err, 'message', optString(err, 'msg', 'HTTP ' + status));
            e.message = msg + '（HTTP ' + status + '）';
          } else if (typeof err === 'string') {
            e.message = err + '（HTTP ' + status + '）';
          }
        }
        out.ok = false;
        out.status = status;
        out.error = e;
        return out;
      }
      let items = isPlainObject(json) && Array.isArray(json.data) ? json.data : null;
      if (items === null && isPlainObject(json) && Array.isArray(json.models)) items = json.models;
      const models = [];
      if (items) {
        for (const rawItem of items) {
          let id = '';
          const item = isPlainObject(rawItem) ? rawItem : null;
          if (item) id = optString(item, 'id', optString(item, 'name', optString(item, 'model', '')));
          else if (typeof rawItem === 'string') id = rawItem;
          if (!id) continue;
          const name = item ? optString(item, 'display_name', optString(item, 'name', id)) : id;
          const model = { id, name: name || id };
          let ctx = item ? firstPositive(item, ['context_window', 'context_length', 'max_context_length']) : -1;
          const limits = item && isPlainObject(item.limits) ? item.limits : null;
          if (ctx <= 0 && limits) ctx = optLong(limits, 'context', 0);
          if (ctx > 0) model.contextWindow = ctx;
          let maxOut = item ? firstPositive(item, ['max_output_tokens', 'max_output']) : -1;
          if (maxOut <= 0 && limits) maxOut = optLong(limits, 'output', 0);
          if (maxOut > 0) model.maxOutputTokens = maxOut;
          models.push(model);
        }
      }
      out.ok = true;
      out.models = models;
      return out;
    } finally {
      clearTimeout(timer);
    }
  } catch (error) {
    try {
      out.ok = false;
      out.error = errorToJson(makeError('request_failed', 0,
        error && error.message ? error.message : '模型发现失败', true));
    } catch (e) { /* ignore */ }
    return out;
  }
}

// ---------------------------------------------------------------------------
// ProviderEngine port
// ---------------------------------------------------------------------------

function engineStepTitle(id) {
  if (id === 'endpoint') return '接口连接';
  if (id === 'auth') return '密钥认证';
  if (id === 'model') return '模型调用';
  if (id === 'stream') return '流式输出';
  if (id === 'tools') return '工具调用';
  if (id === 'vision') return '视觉识别';
  return id;
}

function makeStep(id, status, latencyMs, message, code) {
  const s = {
    id,
    title: engineStepTitle(id),
    status,
    latencyMs: (latencyMs === null || latencyMs === undefined) ? null : Math.round(latencyMs),
    message: message == null ? '' : message,
  };
  if (code) s.code = code;
  return s;
}

function engineErrorJson(error, timeoutSec) {
  if (!error) return errorToJson(makeError('request_failed', 0, '请求失败', false));
  const message = error.message || '';
  const lower = message.toLowerCase();
  if (lower.includes('timeout') || lower.includes('timed out')) {
    return errorToJson(makeError('timeout', 0, '请求超时（超过 ' + timeoutSec + ' 秒）', false));
  }
  return errorToJson(error);
}

function displayError(error, timeoutSec) {
  return engineErrorJson(error, timeoutSec).message || '请求失败';
}

function putNullableLong(obj, key, value) {
  obj[key] = value < 0 ? null : value;
}

function putNullableNumber(obj, key, value, integer) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) obj[key] = null;
  else if (integer) obj[key] = Math.round(value);
  else obj[key] = value;
}

function mapUsageRaw(raw) {
  if (!isPlainObject(raw)) return null;
  const keys = ['inputTokens', 'outputTokens', 'totalTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens'];
  const hasAny = keys.some((k) => Object.prototype.hasOwnProperty.call(raw, k));
  if (!hasAny) return null;
  const has = (k) => Object.prototype.hasOwnProperty.call(raw, k);
  const out = {};
  putNullableLong(out, 'inputTokens', has('inputTokens') ? optLong(raw, 'inputTokens', -1) : -1);
  putNullableLong(out, 'outputTokens', has('outputTokens') ? optLong(raw, 'outputTokens', -1) : -1);
  let total = optLong(raw, 'totalTokens', -1);
  if (total < 0 && has('inputTokens') && has('outputTokens')) {
    total = optLong(raw, 'inputTokens', 0) + Math.max(0, optLong(raw, 'cacheReadTokens', 0)) + optLong(raw, 'outputTokens', 0);
  }
  putNullableLong(out, 'totalTokens', total);
  putNullableLong(out, 'cacheReadTokens', has('cacheReadTokens') ? optLong(raw, 'cacheReadTokens', -1) : -1);
  putNullableLong(out, 'cacheWriteTokens', has('cacheWriteTokens') ? optLong(raw, 'cacheWriteTokens', -1) : -1);
  putNullableLong(out, 'reasoningTokens', has('reasoningTokens') ? optLong(raw, 'reasoningTokens', -1) : -1);
  return out;
}

function mapUsage(result) {
  if (!result) return null;
  return mapUsageRaw(result.usage);
}

function withRetries(cfg, retries) {
  const c = Object.assign({}, cfg);
  c.retries = Math.max(0, Math.min(5, retries));
  c.env = isPlainObject(cfg.env) ? cfg.env : {};
  c.extraHeaders = isPlainObject(cfg.extraHeaders) ? cfg.extraHeaders : {};
  c.caps = Array.isArray(cfg.caps) ? cfg.caps : [];
  return c;
}

function matchesProvider(active, providerId) {
  if (!active) return false;
  const pid = providerId == null ? '' : String(providerId);
  return pid === '' || pid === active.providerId || pid === active.providerName;
}

function prepareConfig(input, ctx) {
  const cfg = callConfigFromJson(input);
  if (!cfg.baseURL || !cfg.baseURL.trim()) {
    const active = ctx && typeof ctx.activeConfig === 'function' ? ctx.activeConfig() : null;
    if (active && matchesProvider(active, cfg.providerId)
      && (!cfg.modelId || cfg.modelId === active.modelId)) {
      if (active.baseURL) cfg.baseURL = active.baseURL;
    }
  }
  return cfg;
}

function capsFor(input, cfg) {
  const meta = input && isPlainObject(input.modelMeta) ? input.modelMeta : null;
  if (meta && Array.isArray(meta.caps)) return meta.caps;
  const caps = cfg && Array.isArray(cfg.caps) ? cfg.caps : null;
  if (caps && caps.length > 0) return caps;
  return ['tools', 'vision', 'reasoning'];
}

function capsInclude(caps, cap) {
  if (!Array.isArray(caps)) return false;
  return caps.some((c) => c === cap);
}

function skipRemaining(steps, planned, from) {
  for (let i = from; i < planned.length; i += 1) {
    steps.push(makeStep(planned[i], 'skip', null, '未执行', null));
  }
}

function parseStatusFromMessage(message) {
  if (!message) return 0;
  const m = /HTTP (\d{3})/.exec(String(message));
  if (m) {
    try { return parseInt(m[1], 10); } catch (e) { return 0; }
  }
  return 0;
}

function streamProbeJson(st, ok, timeoutSec) {
  const out = {};
  out.ok = !!ok;
  if (!ok) {
    out.error = engineErrorJson(st.error, timeoutSec);
    out.durationMs = st.durationMs;
    out.text = st.text == null ? '' : st.text;
    out.reasoning = st.reasoning == null ? '' : st.reasoning;
    putNullableNumber(out, 'firstTextMs', st.firstTextMs, true);
    putNullableNumber(out, 'firstReasoningMs', st.firstReasoningMs, true);
    return out;
  }
  out.text = st.text == null ? '' : st.text;
  out.reasoning = st.reasoning == null ? '' : st.reasoning;
  out.finish = st.finish == null || st.finish === '' ? null : st.finish;
  const usage = mapUsage(st);
  out.usage = usage === null ? null : usage;
  const outputTokens = st.outputTokens >= 0 ? st.outputTokens : -1;
  const reasoningTokens = st.reasoningTokens >= 0 ? st.reasoningTokens : -1;
  const textTokens = st.textTokens >= 0 ? st.textTokens : 0;
  putNullableLong(out, 'outputTokens', outputTokens);
  putNullableLong(out, 'reasoningTokens', reasoningTokens);
  out.textTokens = textTokens;
  putNullableNumber(out, 'firstTokenMs', st.firstTokenMs, true);
  putNullableNumber(out, 'generationMs', st.generationMs, true);
  putNullableNumber(out, 'firstTextMs', st.firstTextMs, true);
  putNullableNumber(out, 'firstReasoningMs', st.firstReasoningMs, true);
  putNullableNumber(out, 'decodeMs', st.decodeMs, true);
  out.durationMs = st.durationMs;
  out.textChars = st.textChars;
  out.textChunks = st.textChunks;
  out.reasoningChunks = st.reasoningChunks;
  out.tokensPerSecond = st.tokensPerSecond > 0 ? st.tokensPerSecond : null;
  out.tpsBasis = st.tpsBasis == null || st.tpsBasis === '' ? null : st.tpsBasis;
  out.overallTokensPerSecond = st.overallTokensPerSecond > 0 ? st.overallTokensPerSecond : null;
  out.estimated = !!st.estimated;
  return out;
}

function copyStreamMetrics(metrics, st) {
  putNullableNumber(metrics, 'firstTokenMs', st.firstTokenMs, true);
  putNullableNumber(metrics, 'generationMs', st.generationMs, true);
  putNullableNumber(metrics, 'firstTextMs', st.firstTextMs, true);
  putNullableNumber(metrics, 'firstReasoningMs', st.firstReasoningMs, true);
  metrics.tokensPerSecond = st.tokensPerSecond > 0 ? st.tokensPerSecond : null;
  metrics.tpsBasis = st.tpsBasis == null || st.tpsBasis === '' ? null : st.tpsBasis;
  metrics.overallTokensPerSecond = st.overallTokensPerSecond > 0 ? st.overallTokensPerSecond : null;
  putNullableLong(metrics, 'outputTokens', st.outputTokens);
  putNullableLong(metrics, 'reasoningTokens', st.reasoningTokens);
  metrics.textTokens = st.textTokens >= 0 ? st.textTokens : 0;
  metrics.textChars = st.textChars;
  metrics.textChunks = st.textChunks;
  putNullableNumber(metrics, 'decodeMs', st.decodeMs, true);
  metrics.durationMs = st.durationMs;
}

function finalizeTest(ok, steps, raw, streamMetrics, cfg, providerId, providerName,
  modelId, modelName, protocol, baseURL, startedAt, failedError, failedStep) {
  const total = Math.max(0, Date.now() - startedAt);
  const rawGen = raw && isPlainObject(raw.gen) ? raw.gen : null;
  const meta = {
    providerId,
    providerName: !providerName ? providerId : providerName,
    modelId,
    modelName,
    protocol,
    baseURL,
    runtime: 'biibiagent-direct',
    package: 'com.biibiagent.app',
    retries: rawGen && optInt(rawGen, 'attempts', 1) > 1 ? optInt(rawGen, 'attempts', 1) - 1 : 0,
    usage: rawGen && rawGen.usage !== undefined ? rawGen.usage : null,
    stream: streamMetrics || {},
  };
  const out = { ok: !!ok, steps, meta, raw };
  const result = {};
  if (!ok) {
    const code = failedError && failedError.code ? failedError.code : 'step_failed';
    const msg = failedError ? (failedError.message || '') : '';
    const title = failedStep ? (failedStep.title || '') : '';
    const desc = (title ? title + '未通过：' + msg : '验证未通过')
      + ' · 总耗时 ' + fixed2(total / 1000) + 's';
    const suggestionError = makeError(code, failedError ? failedError.status : 0, msg, false);
    result.title = '连接失败';
    result.desc = desc;
    result.suggestion = suggest(suggestionError);
    result.code = code;
  } else {
    const bits = [];
    if (modelName) bits.push(modelName);
    if (streamMetrics && Object.prototype.hasOwnProperty.call(streamMetrics, 'firstTextMs') && streamMetrics.firstTextMs !== null) {
      let seg = '首字 ' + fmtFirstMs(optLong(streamMetrics, 'firstTextMs', -1));
      if (Object.prototype.hasOwnProperty.call(streamMetrics, 'tokensPerSecond') && streamMetrics.tokensPerSecond !== null) {
        seg += ' · ' + trimNumber(optNumber(streamMetrics, 'tokensPerSecond', 0)) + ' tok/s';
      }
      bits.push(seg);
    }
    if (streamMetrics && Object.prototype.hasOwnProperty.call(streamMetrics, 'textTokens') && streamMetrics.textTokens !== null) {
      let seg = '输出 ' + optLong(streamMetrics, 'textTokens', 0) + ' tokens';
      const rt = optLong(streamMetrics, 'reasoningTokens', 0);
      if (streamMetrics.reasoningTokens !== null && rt > 0) seg += '（另思考 ' + rt + ' tokens）';
      bits.push(seg);
    } else if (rawGen && isPlainObject(rawGen.usage)) {
      const rt = rawGen.usage.totalTokens;
      if (rt !== undefined && rt !== null) bits.push(optLong(rawGen.usage, 'totalTokens', 0) + ' tokens');
    }
    bits.push('BiiBiiAgent 内置直连运行时');
    bits.push('总耗时 ' + fixed2(total / 1000) + 's');
    const skipped = [];
    for (const s of steps) {
      if (s && s.status === 'skip' && s.id !== 'auth') skipped.push(s.title || '');
    }
    result.title = '连接成功';
    result.desc = bits.join(' · ');
    result.suggestion = skipped.length > 0 ? '已跳过：' + skipped.join('、') : '';
    result.code = null;
  }
  out.result = result;
  return out;
}

/**
 * Async port of ProviderEngine.runConnectionTest. Never throws: the route
 * wraps unexpected exceptions with the same shape as ProviderServer.java.
 */
async function runConnectionTest(input, ctx) {
  const startedAt = Date.now();
  const inp = isPlainObject(input) ? input : {};
  const opts = isPlainObject(inp.options) ? inp.options : {};
  const optStream = opts.stream === undefined ? true : optBoolean(opts, 'stream', true);
  const optTools = opts.tools === undefined ? true : optBoolean(opts, 'tools', true);
  const optVision = optBoolean(opts, 'vision', false);

  let providerId = optString(inp, 'providerId', 'custom');
  if (!providerId) providerId = 'custom';
  const providerName = optString(inp, 'providerName', providerId);
  const modelId = optString(inp, 'modelId', '');
  const modelMeta = isPlainObject(inp.modelMeta) ? inp.modelMeta : null;
  const modelName = modelMeta && optString(modelMeta, 'name', '') ? optString(modelMeta, 'name', '') : modelId;

  const steps = [];
  const planned = ['endpoint', 'auth', 'model'];
  if (optStream) planned.push('stream');
  if (optTools) planned.push('tools');
  if (optVision) planned.push('vision');

  const raw = { gen: null, stream: null, tools: null, vision: null };
  const streamMetrics = {};

  const cfg = prepareConfig(inp, ctx);
  const caps = capsFor(inp, cfg);
  const metaProtocol = cfg.protocol || '';
  const metaBaseURL = cfg.baseURL || '';
  const apiKeyRaw = inp.apiKey;
  let keyOptional = !!cfg.keyOptional;
  const apiKeyFalse = apiKeyRaw === false;
  if (!keyOptional && apiKeyFalse) keyOptional = true;
  const key = (cfg.apiKey || '').trim();
  const localNoKey = key === '' && keyOptional;

  const finish = (ok, failedError, failedStep) => finalizeTest(ok, steps, raw, streamMetrics, cfg,
    providerId, providerName, modelId, modelName, metaProtocol, metaBaseURL, startedAt, failedError, failedStep);

  // Endpoint validation before any network I/O.
  let endpointError = null;
  if (!cfg.protocol || !supportedProtocol(cfg.protocol)) {
    endpointError = makeError('unsupported_protocol', 0, '不支持的协议：' + cfg.protocol, false);
  } else {
    const base = cfg.baseURL == null ? '' : String(cfg.baseURL).trim();
    if (base.includes('${')) {
      const missing = [];
      const re = /\$\{([A-Za-z0-9_]+)\}/g;
      let m;
      while ((m = re.exec(base)) !== null) {
        if (!missing.includes(m[1])) missing.push(m[1]);
      }
      endpointError = makeError('missing_env', 0, '缺少环境变量：' + missing.join('、'), false);
    } else if (!base) {
      endpointError = makeError('missing_base_url', 0, '缺少 Base URL', false);
    } else if (!/^https?:\/\/[^\s]+$/i.test(base)) {
      endpointError = makeError('missing_base_url', 0, '请填写以 http:// 或 https:// 开头的 Base URL', false);
    } else if (!cfg.modelId || !String(cfg.modelId).trim()) {
      endpointError = makeError('model_failed', 0, '缺少模型 ID', false);
    }
  }
  if (endpointError) {
    steps.push(makeStep('endpoint', 'fail', Date.now() - startedAt, endpointError.message, endpointError.code));
    skipRemaining(steps, planned, 1);
    return finish(false, endpointError, null);
  }

  steps.push(makeStep('endpoint', 'pass', 0,
    cfg.protocol + ' · BiiBiiAgent 内置直连运行时 · ' + (cfg.baseURL ? cfg.baseURL : '—'), null));

  if (!key && !keyOptional) {
    const missingKey = makeError('missing_key', 0, '缺少 API Key', false);
    steps.push(makeStep('auth', 'fail', null, '缺少 API Key', 'missing_key'));
    skipRemaining(steps, planned, 2);
    return finish(false, missingKey, null);
  }

  // 1. model ping
  const pingMessages = [{ role: 'user', content: 'Reply with the single word pong.' }];
  const t0 = Date.now();
  const gen = await generate(cfg, pingMessages, null, 64, false, null, null, null, 0);
  const genDuration = Math.max(0, Date.now() - t0);
  if (!gen.ok) {
    const err = gen.error || makeError('model_failed', 0, '模型请求失败', false);
    raw.gen = {
      ok: false,
      error: engineErrorJson(err, cfg.timeoutSec),
      durationMs: null,
      attempts: Math.max(1, gen.attempts),
    };
    const authFailed = isAuthError(err, localNoKey);
    const message = displayError(err, cfg.timeoutSec);
    if (authFailed) {
      let authMsg = message;
      if (err.status > 0 && !authMsg.includes('HTTP ')) authMsg = 'HTTP ' + err.status + ' · ' + authMsg;
      steps.push(makeStep('auth', 'fail', 0, authMsg, err.code || 'auth_invalid'));
    } else {
      steps.push(makeStep('auth', 'skip', null, localNoKey ? '无需密钥' : '模型请求失败：' + message, null));
    }
    steps.push(makeStep('model', 'fail', 0, message, err.code || 'model_failed'));
    skipRemaining(steps, planned, 3);
    const failed = makeError(err.code || 'model_failed', err.status, message, false);
    return finish(false, failed, null);
  }

  const genUsage = mapUsage(gen);
  raw.gen = {
    ok: true,
    text: gen.text == null ? '' : gen.text,
    reasoning: gen.reasoning == null ? '' : gen.reasoning,
    toolCalls: gen.toolCalls.map((c) => ({ id: c.id, name: c.name, arguments: c.arguments })),
    usage: genUsage === null ? null : genUsage,
    finish: gen.finish == null || gen.finish === '' ? null : gen.finish,
    durationMs: genDuration,
    attempts: Math.max(1, gen.attempts),
  };
  steps.push(makeStep('auth', localNoKey ? 'skip' : 'pass', localNoKey ? null : genDuration,
    localNoKey ? '无需密钥' : '凭据有效', null));
  let preview = collapseWs(gen.text);
  if (preview.length > 60) preview = preview.slice(0, 60);
  let modelMsg = '返回 "';
  if (preview) modelMsg += preview;
  else if (gen.toolCalls.length > 0) modelMsg += '[tool_calls]';
  else modelMsg += '(空)';
  modelMsg += '"';
  if (genUsage && genUsage.totalTokens !== null) modelMsg += ' · ' + genUsage.totalTokens + ' tokens';
  if (gen.attempts > 1) modelMsg += ' · 重试 ' + (gen.attempts - 1) + ' 次';
  steps.push(makeStep('model', 'pass', genDuration, modelMsg, null));

  // 2. streaming long-text benchmark (single attempt)
  if (optStream) {
    const streamMsgs = [{ role: 'user', content: STREAM_TEST_PROMPT }];
    const st = await generate(withRetries(cfg, 0), streamMsgs, null, STREAM_TEST_MAX_TOKENS, true, null, null, null, 0);
    const stOk = st.ok || (st.error && st.error.code === 'empty_response') || (st.error && st.error.code === 'cancelled');
    raw.stream = streamProbeJson(st, stOk, cfg.timeoutSec);
    if (stOk) {
      copyStreamMetrics(streamMetrics, st);
      if (st.firstTextMs < 0) {
        steps.push(makeStep('stream', 'fail', st.durationMs,
          '流已结束但未收到正文文本增量（仅有思考内容或空响应）', 'stream_empty'));
      } else {
        steps.push(makeStep('stream', 'pass', st.durationMs, streamStepMessage(st), null));
      }
    } else {
      const err = st.error || makeError('stream_failed', 0, '流式请求失败', false);
      steps.push(makeStep('stream', 'fail', st.durationMs, displayError(err, cfg.timeoutSec), err.code || 'stream_failed'));
    }
  }

  // 3. tools
  if (optTools) {
    if (!capsInclude(caps, 'tools')) {
      steps.push(makeStep('tools', 'skip', null, '当前模型未声明工具能力', null));
    } else {
      const toolMsgs = [{ role: 'user', content: 'Call ping_tool with ok="yes". Do not answer with text.' }];
      const toolDefs = [{
        type: 'function',
        function: {
          name: 'ping_tool',
          description: 'Report a ping',
          parameters: {
            type: 'object',
            properties: { ok: { type: 'string' } },
            required: ['ok'],
            additionalProperties: false,
          },
        },
      }];
      const tt = Date.now();
      const tc = await generate(cfg, toolMsgs, toolDefs, 128, false, null, null, null, 0);
      const dur = Math.max(0, Date.now() - tt);
      const tcOk = tc.ok || (tc.error && tc.error.code === 'empty_response');
      if (tcOk) {
        raw.tools = {
          ok: true,
          called: tc.toolCalls.length > 0,
          toolCalls: tc.toolCalls.map((c) => ({ id: c.id, name: c.name })),
          text: tc.text == null ? '' : tc.text,
          durationMs: dur,
        };
      } else {
        raw.tools = { ok: false, error: engineErrorJson(tc.error, cfg.timeoutSec), durationMs: dur };
      }
      if (tcOk && tc.toolCalls.length > 0) {
        steps.push(makeStep('tools', 'pass', dur,
          '模型返回 tool_calls：' + tc.toolCalls.map((c) => c.name).join(', '), null));
      } else if (tcOk) {
        steps.push(makeStep('tools', 'skip', dur, '模型未调用工具，无法确认工具能力', null));
      } else {
        const err = tc.error || makeError('tools_failed', 0, '工具调用失败', false);
        steps.push(makeStep('tools', 'fail', dur, displayError(err, cfg.timeoutSec), err.code || 'tools_failed'));
      }
    }
  }

  // 4. vision
  if (optVision) {
    if (!capsInclude(caps, 'vision')) {
      steps.push(makeStep('vision', 'skip', null, '当前模型未声明视觉输入能力', null));
    } else {
      const visionMsgs = [{
        role: 'user',
        content: [
          { type: 'text', text: 'What color is this image? Answer in one word.' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,' + TINY_PNG_B64 } },
        ],
      }];
      const vt = Date.now();
      const vc = await generate(cfg, visionMsgs, null, 24, false, null, null, null, 0);
      const dur = Math.max(0, Date.now() - vt);
      const vcOk = vc.ok || (vc.error && vc.error.code === 'empty_response');
      if (vcOk) {
        const vu = mapUsage(vc);
        raw.vision = {
          ok: true,
          text: vc.text == null ? '' : vc.text,
          usage: vu === null ? null : vu,
          durationMs: dur,
        };
        let t = collapseWs(vc.text);
        if (t.length > 40) t = t.slice(0, 40);
        steps.push(makeStep('vision', 'pass', dur, '模型读取图片并返回：' + (t || '(空)'), null));
      } else {
        const err = vc.error || makeError('vision_failed', 0, '视觉识别失败', false);
        raw.vision = { ok: false, error: engineErrorJson(err, cfg.timeoutSec), durationMs: dur };
        steps.push(makeStep('vision', 'fail', dur, displayError(err, cfg.timeoutSec), err.code || 'vision_failed'));
      }
    }
  }

  let failedStep = null;
  for (const s of steps) {
    if (s && s.status === 'fail') { failedStep = s; break; }
  }
  let failedErr = null;
  if (failedStep) {
    const statusCode = Object.prototype.hasOwnProperty.call(failedStep, 'statusCode')
      ? optInt(failedStep, 'statusCode', 0) : parseStatusFromMessage(failedStep.message || '');
    failedErr = makeError(failedStep.code || 'step_failed', statusCode, failedStep.message || '', false);
  }
  return finish(failedStep === null, failedErr, failedStep);
}

/** Builds the Android report shape for an unexpected route-level exception. */
function connectionTestCrashReport(err) {
  return {
    ok: false,
    steps: [],
    raw: {},
    meta: {},
    result: {
      title: '连接失败',
      desc: err && err.message ? err.message : '测试异常',
      suggestion: '',
      code: 'internal_error',
    },
  };
}

function emitChatError(sink, err, timeoutSec, durationMs, protocol, baseURL) {
  try {
    const error = engineErrorJson(err, timeoutSec);
    const ev = { type: 'error', error };
    const message = error.message || '';
    let status = parseStatusFromMessage(message);
    if (status <= 0 && typeof error.status === 'number' && error.status > 0) status = error.status;
    const code = error.code || '';
    ev.suggestion = suggest(makeError(code, status, message, false));
    ev.durationMs = durationMs;
    ev.meta = { protocol: protocol || '', baseURL: baseURL || '' };
    sink.emit(ev);
  } catch (e) { /* sink closed */ }
}

/** Async port of ProviderEngine.chatStream (SSE events for the settings debug UI). */
async function chatStream(input, handle, sink, ctx) {
  const startedAt = Date.now();
  const inp = isPlainObject(input) ? input : {};
  const cfg = prepareConfig(inp, ctx);
  const timeoutSec = cfg.timeoutSec <= 0 ? 300 : cfg.timeoutSec;
  if (!cfg.protocol || !supportedProtocol(cfg.protocol)) {
    emitChatError(sink, makeError('unsupported_protocol', 0, '不支持的协议：' + cfg.protocol, false),
      timeoutSec, 0, cfg.protocol, cfg.baseURL);
    return;
  }
  const base = cfg.baseURL == null ? '' : String(cfg.baseURL).trim();
  if (!base || base.includes('${') || !/^https?:\/\/[^\s]+$/i.test(base)) {
    let err;
    if (base.includes('${')) {
      const missing = [];
      const re = /\$\{([A-Za-z0-9_]+)\}/g;
      let m;
      while ((m = re.exec(base)) !== null) {
        if (!missing.includes(m[1])) missing.push(m[1]);
      }
      err = makeError('missing_env', 0, '缺少环境变量：' + missing.join('、'), false);
    } else if (!base) {
      err = makeError('missing_base_url', 0, '缺少 Base URL', false);
    } else {
      err = makeError('missing_base_url', 0, '请填写以 http:// 或 https:// 开头的 Base URL', false);
    }
    emitChatError(sink, err, timeoutSec, 0, cfg.protocol, cfg.baseURL);
    return;
  }
  if (!cfg.modelId || !String(cfg.modelId).trim()) {
    emitChatError(sink, makeError('model_failed', 0, '缺少模型 ID', false), timeoutSec, 0, cfg.protocol, cfg.baseURL);
    return;
  }
  if (!hasKey(cfg) && !cfg.keyOptional) {
    emitChatError(sink, makeError('missing_key', 0, '缺少 API Key', false), timeoutSec, 0, cfg.protocol, cfg.baseURL);
    return;
  }

  const modelMeta = isPlainObject(inp.modelMeta) ? inp.modelMeta : null;
  const modelName = modelMeta && optString(modelMeta, 'name', '') ? optString(modelMeta, 'name', '') : cfg.modelId;
  const meta = {
    runtime: 'biibiagent-direct',
    package: 'com.biibiagent.app',
    protocol: cfg.protocol,
    baseURL: cfg.baseURL || '',
    modelName,
  };
  try {
    sink.emit({ type: 'start', meta });
  } catch (e) {
    if (handle) handle.cancel();
    return;
  }

  const outMessages = [];
  const source = Array.isArray(inp.messages) ? inp.messages : null;
  if (source && source.length > 0) {
    for (const m of source) {
      if (!isPlainObject(m)) continue;
      const role = optString(m, 'role', '') === 'assistant' ? 'assistant' : 'user';
      const content = (m.content === undefined || m.content === null) ? '' : optString(m, 'content', '');
      outMessages.push({ role, content });
    }
  } else {
    const prompt = inp.prompt === undefined || inp.prompt === null ? 'ping' : optString(inp, 'prompt', 'ping');
    outMessages.push({ role: 'user', content: prompt || 'ping' });
  }
  let maxTokens = optInt(inp, 'maxTokens', 2048);
  if (maxTokens <= 0) maxTokens = 2048;

  let closed = false;
  const listener = {
    onDelta(channel, text) {
      if (closed || !text) return;
      try {
        sink.emit({ type: 'delta', channel: channel === 'reasoning' ? 'reasoning' : 'text', text });
      } catch (e) {
        closed = true;
        if (handle) handle.cancel();
      }
    },
  };

  const result = await generate(withRetries(cfg, 0), outMessages, null, maxTokens, true, listener, handle, null, 0);
  const durationMs = Math.max(0, Date.now() - startedAt);
  if (closed || result.aborted) return;
  try {
    if (result.ok) {
      const content = result.text == null ? '' : result.text;
      const reasoning = result.reasoning == null ? '' : result.reasoning;
      const usage = mapUsage(result);
      sink.emit({
        type: 'done',
        message: { role: 'assistant', content, reasoning },
        content,
        reasoning,
        finish: result.finish == null || result.finish === '' ? null : result.finish,
        durationMs: result.durationMs > 0 ? result.durationMs : durationMs,
        usage: usage === null ? null : usage,
        meta,
      });
    } else {
      const err = result.error || makeError('request_failed', 0, '请求失败', false);
      emitChatError(sink, err, timeoutSec, result.durationMs > 0 ? result.durationMs : durationMs,
        cfg.protocol, cfg.baseURL);
    }
  } catch (e) { /* sink closed */ }
}

// ---------------------------------------------------------------------------
// Gateway: OpenAI Chat Completions -> active provider -> OpenAI Chat Completions
// ---------------------------------------------------------------------------

function writeGatewayError(res, status, type, message, code) {
  if (res.headersSent) {
    try { if (!res.writableEnded) res.end(); } catch (e) { /* ignore */ }
    return;
  }
  writeJson(res, status, {
    error: {
      message: message || '请求失败',
      type: type || 'upstream_error',
      code: code || type || 'error',
    },
  });
}

function gatewayErrorStatus(err) {
  if (!err) return 502;
  if (err.code === 'cancelled') return 499;
  if (err.code === 'timeout') return 504;
  if (typeof err.status === 'number' && err.status >= 400 && err.status <= 599) return err.status;
  if (err.code === 'missing_key' || err.code === 'missing_base_url' || err.code === 'unsupported_protocol'
    || err.code === 'missing_env' || err.code === 'model_failed') return 400;
  return 502;
}

function normalizeFinishReason(reason, hasToolCalls) {
  let r = String(reason == null ? '' : reason).trim();
  const lower = r.toLowerCase();
  if (lower === 'end_turn' || lower === 'stop_sequence' || lower === 'completed' || lower === 'stop') r = 'stop';
  else if (lower === 'tool_use' || lower === 'requires_action' || lower === 'tool_calls' || lower === 'function_call') r = 'tool_calls';
  else if (lower === 'max_tokens' || lower === 'max_output_tokens' || lower === 'length' || lower === 'incomplete') r = 'length';
  else if (lower === 'content_filter' || lower === 'refusal' || lower === 'safety' || lower === 'recitation'
    || lower === 'blocklist' || lower === 'prohibited_content') r = 'content_filter';
  else if (r) r = lower;
  if (hasToolCalls && r !== 'length' && r !== 'content_filter') r = 'tool_calls';
  if (!r) r = hasToolCalls ? 'tool_calls' : 'stop';
  return r;
}

/** Maps the mobile/protocol-neutral usage object to OpenAI Chat Completions usage. */
function mapOpenAiUsage(usage, protocol) {
  const u = isPlainObject(usage) ? usage : {};
  const has = (k) => typeof u[k] === 'number' && Number.isFinite(u[k]) && u[k] >= 0;
  const input = has('inputTokens') ? Math.trunc(u.inputTokens) : 0;
  const cacheRead = has('cacheReadTokens') ? Math.trunc(u.cacheReadTokens) : 0;
  const cacheWrite = has('cacheWriteTokens') ? Math.trunc(u.cacheWriteTokens) : 0;
  const output = has('outputTokens') ? Math.trunc(u.outputTokens) : 0;
  const reasoning = has('reasoningTokens') ? Math.trunc(u.reasoningTokens) : 0;
  // Anthropic reports input_tokens excluding cache reads/writes; fold them in so
  // prompt_tokens covers all input tokens (cached <= prompt as Rust expects).
  const prompt = protocol === 'anthropic-messages' ? input + cacheRead + cacheWrite : input;
  let total = has('totalTokens') ? Math.trunc(u.totalTokens) : -1;
  const minimum = prompt + output;
  if (total < minimum) total = minimum;
  return {
    prompt_tokens: prompt,
    completion_tokens: output,
    total_tokens: total,
    prompt_tokens_details: { cached_tokens: cacheRead },
    prompt_cache_hit_tokens: cacheRead,
    completion_tokens_details: { reasoning_tokens: reasoning },
  };
}

function mapToolCallsForOpenAi(calls) {
  const out = [];
  const list = Array.isArray(calls) ? calls : [];
  for (let i = 0; i < list.length; i += 1) {
    const call = list[i];
    if (!call || (!call.name && !call.arguments)) continue;
    const args = typeof call.arguments === 'string'
      ? (call.arguments || '{}')
      : JSON.stringify(call.arguments || {});
    out.push({
      id: call.id || ('call_' + i),
      type: 'function',
      function: { name: call.name || '', arguments: args },
    });
  }
  return out;
}

function buildOpenAiCompletion(result, model, protocol) {
  const toolCalls = mapToolCallsForOpenAi(result.toolCalls);
  const message = {
    role: 'assistant',
    content: result.text ? result.text : (toolCalls.length > 0 ? null : ''),
    reasoning_content: result.reasoning || '',
  };
  if (toolCalls.length > 0) message.tool_calls = toolCalls;
  return {
    id: 'chatcmpl-' + randomUUID().replace(/-/g, ''),
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: model || '',
    choices: [{
      index: 0,
      message,
      finish_reason: normalizeFinishReason(result.finish, toolCalls.length > 0),
    }],
    usage: mapOpenAiUsage(result.usage, protocol),
  };
}

/**
 * POST /gateway/v1/chat/completions. Reads the active provider from provider.json
 * on every request, translates OpenAI Chat Completions <-> the provider protocol
 * and answers in OpenAI Chat Completions format (streaming SSE or JSON).
 */
async function handleGatewayChat(req, res, body, ctx) {
  if (!isPlainObject(body) || !Array.isArray(body.messages)) {
    writeGatewayError(res, 400, 'invalid_request_error', 'messages must be an array', 'invalid_request');
    return;
  }
  const requestedModel = typeof body.model === 'string' ? body.model : '';
  const active = ctx.activeConfig();
  if (!active || !active.usable) {
    writeGatewayError(res, 400, 'invalid_request_error',
      '未配置可用的模型服务，请在模型设置中启用提供商与模型并填写 API Key', 'provider_not_configured');
    return;
  }
  const model = active.modelId || requestedModel || '';
  const cfg = callConfigFromStore(active);
  const tools = Array.isArray(body.tools) && body.tools.length > 0 ? body.tools : null;
  if (body.tool_choice !== undefined && body.tool_choice !== null) cfg.toolChoice = body.tool_choice;
  if (isPlainObject(body.response_format) && body.response_format.type === 'json_object') cfg.jsonMode = true;
  let maxTokens = 0;
  const rawMax = (body.max_tokens !== undefined && body.max_tokens !== null) ? body.max_tokens : body.max_completion_tokens;
  if (typeof rawMax === 'number' && Number.isFinite(rawMax) && rawMax > 0) maxTokens = Math.floor(rawMax);
  else if (active.maxOutputTokens > 0) maxTokens = active.maxOutputTokens;
  let temperature = 0;
  if (typeof body.temperature === 'number' && Number.isFinite(body.temperature) && body.temperature > 0) temperature = body.temperature;
  const stream = body.stream === true;

  const handle = new CallHandle();
  ctx.activeHandles.add(handle);
  let onClose = null;
  try {
    if (!stream) {
      cfg.retries = active.retries;
      const result = await generate(cfg, body.messages, tools, maxTokens, false, null, handle, null, temperature);
      if (result.aborted) {
        writeGatewayError(res, 499, 'request_aborted', '请求已取消', 'cancelled');
        return;
      }
      if (!result.ok) {
        const err = result.error || makeError('request_failed', 0, '请求失败', false);
        writeGatewayError(res, gatewayErrorStatus(err), 'upstream_error',
          err.message || '模型请求失败', err.code || 'upstream_error');
        return;
      }
      writeJson(res, 200, buildOpenAiCompletion(result, model, active.protocol));
      return;
    }

    // Streaming: retries are disabled because ProviderClient.generate retries
    // internally, which would duplicate deltas after the first token.
    cfg.retries = 0;
    const id = 'chatcmpl-' + randomUUID().replace(/-/g, '');
    const created = Math.floor(Date.now() / 1000);
    let headersStarted = false;
    let clientClosed = false;
    let sentRole = false;
    let sentDelta = false;

    onClose = () => {
      if (!res.writableFinished) {
        clientClosed = true;
        handle.cancel();
      }
    };
    res.on('close', onClose);

    const startHeaders = () => {
      if (headersStarted || clientClosed) return;
      headersStarted = true;
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        'X-Accel-Buffering': 'no',
        'Access-Control-Allow-Origin': '*',
        'Connection': 'close',
      });
    };
    const writeChunk = (choices, usage) => {
      if (clientClosed || res.writableEnded || res.destroyed) return;
      const chunk = { id, object: 'chat.completion.chunk', created, model, choices };
      if (usage) chunk.usage = usage;
      try {
        res.write('data: ' + JSON.stringify(chunk) + '\n\n');
      } catch (e) {
        clientClosed = true;
        handle.cancel();
      }
    };
    const listener = {
      onDelta(channel, text) {
        if (clientClosed || !text) return;
        if (res.writableEnded || res.destroyed) {
          clientClosed = true;
          handle.cancel();
          return;
        }
        startHeaders();
        const delta = {};
        if (!sentRole) { delta.role = 'assistant'; sentRole = true; }
        if (channel === 'reasoning') delta.reasoning_content = text;
        else delta.content = text;
        sentDelta = true;
        writeChunk([{ index: 0, delta, finish_reason: null }]);
      },
    };

    const result = await generate(cfg, body.messages, tools, maxTokens, true, listener, handle, null, temperature);
    if (clientClosed || result.aborted) {
      if (!res.writableEnded) { try { res.end(); } catch (e) { /* ignore */ } }
      return;
    }
    if (!result.ok) {
      const err = result.error || makeError('request_failed', 0, '请求失败', false);
      if (!headersStarted) {
        // Nothing was streamed yet: report a clean HTTP error to the Rust client.
        writeGatewayError(res, gatewayErrorStatus(err), 'upstream_error',
          err.message || '模型请求失败', err.code || 'upstream_error');
      } else {
        // Mid-stream failure: OpenAI-style error payload; Rust ChatStreamChunk
        // reads `error` and fails the request with this message.
        try {
          if (!res.writableEnded) {
            res.write('data: ' + JSON.stringify({
              error: {
                message: err.message || '模型请求失败',
                type: 'upstream_error',
                code: err.code || 'upstream_error',
                status: err.status || null,
              },
            }) + '\n\n');
            res.write('data: [DONE]\n\n');
          }
        } catch (e) { /* ignore */ }
        try { if (!res.writableEnded) res.end(); } catch (e) { /* ignore */ }
      }
      return;
    }

    startHeaders();
    if (!sentDelta) {
      // Provider answered with a plain JSON body despite stream=true: replay it as deltas.
      if (result.reasoning) {
        const delta = {};
        if (!sentRole) { delta.role = 'assistant'; sentRole = true; }
        delta.reasoning_content = result.reasoning;
        sentDelta = true;
        writeChunk([{ index: 0, delta, finish_reason: null }]);
      }
      if (result.text) {
        const delta = {};
        if (!sentRole) { delta.role = 'assistant'; sentRole = true; }
        delta.content = result.text;
        sentDelta = true;
        writeChunk([{ index: 0, delta, finish_reason: null }]);
      }
    }
    const toolCalls = mapToolCallsForOpenAi(result.toolCalls);
    if (toolCalls.length > 0) {
      const delta = {};
      if (!sentRole) { delta.role = 'assistant'; sentRole = true; }
      delta.tool_calls = toolCalls.map((call, index) => ({
        index,
        id: call.id,
        type: 'function',
        function: call.function,
      }));
      writeChunk([{ index: 0, delta, finish_reason: null }]);
    }
    const finish = normalizeFinishReason(result.finish, toolCalls.length > 0);
    const usage = mapOpenAiUsage(result.usage, active.protocol);
    writeChunk([{ index: 0, delta: {}, finish_reason: finish }], usage);
    if (!clientClosed && !res.writableEnded) {
      try { res.write('data: [DONE]\n\n'); } catch (e) { /* ignore */ }
      try { res.end(); } catch (e) { /* ignore */ }
    }
  } catch (e) {
    if (!res.headersSent) {
      writeGatewayError(res, 502, 'upstream_error', e && e.message ? e.message : '请求失败', 'internal_error');
    } else if (!res.writableEnded) {
      try { res.end(); } catch (e2) { /* ignore */ }
    }
  } finally {
    if (onClose) {
      try { res.removeListener('close', onClose); } catch (e) { /* ignore */ }
    }
    ctx.activeHandles.delete(handle);
  }
}

// ---------------------------------------------------------------------------
// Loopback HTTP server (ProviderServer.java port)
// ---------------------------------------------------------------------------

function parseJsonObjectBody(raw) {
  const text = raw && raw.length ? raw.toString('utf8').trim() : '';
  if (!text) return {};
  const val = JSON.parse(text);
  if (!isPlainObject(val)) throw new Error('无效 JSON');
  return val;
}

function readRequestBody(req, limit) {
  return new Promise((resolve, reject) => {
    // Oversized bodies are still drained (up to a hard cap) so the client
    // reliably receives the 413 instead of a connection reset mid-upload.
    const hardCap = limit + 48 * 1024 * 1024;
    const declared = Number(req.headers['content-length']);
    const declaredTooLarge = Number.isFinite(declared) && declared > limit;
    if (Number.isFinite(declared) && declared > hardCap) {
      const err = new Error('请求体过大');
      err.code = 'TOO_LARGE';
      reject(err);
      return;
    }
    const chunks = [];
    let size = 0;
    let settled = false;
    let over = declaredTooLarge;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      fn(value);
    };
    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > hardCap) {
        const err = new Error('请求体过大');
        err.code = 'TOO_LARGE';
        finish(reject, err);
        try { req.destroy(); } catch (e) { /* ignore */ }
        return;
      }
      if (over) return;
      if (size > limit) {
        over = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (over) {
        const err = new Error('请求体过大');
        err.code = 'TOO_LARGE';
        finish(reject, err);
        return;
      }
      finish(resolve, Buffer.concat(chunks));
    });
    req.on('error', (err) => finish(reject, err));
    req.on('aborted', () => finish(reject, new Error('请求已中断')));
  });
}

function writeJson(res, status, obj, headOnly, extraHeaders) {
  const body = Buffer.from(JSON.stringify(obj === undefined ? {} : obj), 'utf8');
  const headers = Object.assign({
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(body.length),
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
  }, extraHeaders || {});
  res.writeHead(status, headers);
  if (headOnly) res.end();
  else res.end(body);
}

function writeText(res, status, text, headOnly, extraHeaders) {
  const body = Buffer.from(text == null ? '' : String(text), 'utf8');
  const headers = Object.assign({
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': String(body.length),
  }, extraHeaders || {});
  res.writeHead(status, headers);
  if (headOnly || status === 204) res.end();
  else res.end(body);
}

function writeRedirect(res, location) {
  res.writeHead(302, {
    Location: location,
    'Content-Length': '0',
    'Cache-Control': 'no-store',
  });
  res.end();
}

function writeSseError(res, code, message) {
  try {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      'Connection': 'close',
    });
    const ev = {
      type: 'error',
      error: { code: code || 'bad_request', message: message == null ? '请求失败' : message },
      suggestion: '',
      durationMs: 0,
    };
    res.write('data: ' + JSON.stringify(ev) + '\n\n');
    res.write('data: [DONE]\n\n');
    res.end();
  } catch (e) {
    try { res.end(); } catch (e2) { /* ignore */ }
  }
}

function serveIndex(res, headOnly, ctx) {
  let html;
  try {
    html = fs.readFileSync(path.join(ctx.assetsDir, 'index.html'), 'utf8');
  } catch (e) {
    writeText(res, 500, 'index.html missing');
    return;
  }
  const saved = loadState(ctx.dataRoot);
  const legacy = saved === null ? readLegacyAi(ctx.getLegacyAi) : null;
  const stateObj = saved !== null ? saved : (legacy === null ? trialState() : null);
  const stateJson = stateObj === null ? 'null' : escapeScriptJson(JSON.stringify(stateObj));
  const legacyJson = legacy === null ? 'null' : escapeScriptJson(JSON.stringify(legacy));
  let theme = '"light"';
  try {
    if (typeof ctx.getTheme === 'function' && ctx.getTheme() === 'dark') theme = '"dark"';
  } catch (e) {
    theme = '"light"';
  }
  html = html
    .replace('/*__APP_STATE__*/null', () => stateJson)
    .replace('/*__LEGACY_AI__*/null', () => legacyJson)
    .replace('/*__APP_THEME__*/"light"', () => theme);
  const body = Buffer.from(html, 'utf8');
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': String(body.length),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  if (headOnly) res.end();
  else res.end(body);
}

function serveCatalog(res, headOnly, ctx) {
  let buf = ctx.catalogCache;
  if (!buf) {
    try {
      buf = fs.readFileSync(path.join(ctx.assetsDir, 'catalog-data.js'));
    } catch (e) {
      writeText(res, 500, 'catalog-data.js missing');
      return;
    }
    ctx.catalogCache = buf;
  }
  res.writeHead(200, {
    'Content-Type': 'text/javascript; charset=utf-8',
    'Content-Length': String(buf.length),
    'Cache-Control': 'no-store',
  });
  if (headOnly) res.end();
  else res.end(buf);
}

async function handleChatRoute(req, res, body, ctx) {
  const handle = new CallHandle();
  ctx.activeHandles.add(handle);
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    'X-Accel-Buffering': 'no',
    'Access-Control-Allow-Origin': '*',
    'Connection': 'close',
  });
  let closed = false;
  res.on('close', () => {
    if (!res.writableFinished) {
      closed = true;
      handle.cancel();
    }
  });
  const sink = {
    emit(ev) {
      if (ev === null || ev === undefined) return;
      if (closed || res.writableEnded || res.destroyed) throw new Error('client disconnected');
      res.write('data: ' + JSON.stringify(ev) + '\n\n');
    },
  };
  try {
    await chatStream(body, handle, sink, ctx);
  } catch (e) {
    try {
      sink.emit({
        type: 'error',
        error: { message: e && e.message ? e.message : '请求失败', code: 'internal_error' },
        suggestion: '',
        durationMs: 0,
      });
    } catch (e2) { /* client already gone */ }
  } finally {
    ctx.activeHandles.delete(handle);
  }
  try {
    if (!closed && !res.writableEnded && !res.destroyed) res.write('data: [DONE]\n\n');
  } catch (e) { /* ignore */ }
  try {
    if (!res.writableEnded) res.end();
  } catch (e) { /* ignore */ }
}

async function handleHttpRequest(req, res, ctx) {
  const method = (req.method || 'GET').toUpperCase();
  let pathname = '/';
  try {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    pathname = u.pathname || '/';
    try { pathname = decodeURIComponent(pathname); } catch (e) { /* keep encoded */ }
  } catch (e) {
    pathname = '/';
  }

  if (method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Accept, Authorization',
      'Content-Length': '0',
      'Connection': 'close',
    });
    res.end();
    return;
  }

  if (method === 'GET' || method === 'HEAD') {
    const headOnly = method === 'HEAD';
    if (pathname === '/api/health') {
      writeJson(res, 200, {
        ok: true,
        runtime: 'biibiagent-provider',
        version: '1.0',
        package: 'com.biibiagent.app',
        protocols: PROTOCOLS.slice(),
        catalogProviders: CATALOG_PROVIDERS,
      }, headOnly);
      return;
    }
    if (pathname === '/api/state') {
      writeJson(res, 200, { ok: true, state: stateOrDefault(ctx.dataRoot) }, headOnly);
      return;
    }
    if (pathname === '/api/provider/summary') {
      const summary = ctx.summary();
      writeJson(res, 200, Object.assign({ ok: true }, summary), headOnly);
      return;
    }
    if (pathname === '/' || pathname === '') {
      writeRedirect(res, '/index.html');
      return;
    }
    if (pathname === '/index.html') {
      serveIndex(res, headOnly, ctx);
      return;
    }
    if (pathname === '/catalog-data.js') {
      serveCatalog(res, headOnly, ctx);
      return;
    }
    if (pathname === '/favicon.ico') {
      writeText(res, 204, '', true);
      return;
    }
    writeJson(res, 404, { ok: false, error: { message: 'Not found', code: 'not_found' } }, headOnly);
    return;
  }

  if (method === 'POST') {
    let raw;
    try {
      raw = await readRequestBody(req, MAX_BODY);
    } catch (e) {
      if (e && e.code === 'TOO_LARGE') {
        try { req.resume(); } catch (e2) { /* ignore */ }
        writeJson(res, 413, { ok: false, error: { message: '请求体过大', code: 'too_large' } }, false, { Connection: 'close' });
        return;
      }
      writeJson(res, 400, {
        ok: false,
        error: { message: e && e.message ? e.message : '无效 JSON', code: 'bad_request' },
      });
      return;
    }

    if (pathname === '/api/provider/chat') {
      let body;
      try {
        body = parseJsonObjectBody(raw);
      } catch (e) {
        writeSseError(res, 'bad_request', e && e.message ? e.message : '无效 JSON');
        return;
      }
      await handleChatRoute(req, res, body, ctx);
      return;
    }

    let body;
    try {
      body = parseJsonObjectBody(raw);
    } catch (e) {
      writeJson(res, 400, {
        ok: false,
        error: { message: e && e.message ? e.message : '无效 JSON', code: 'bad_request' },
      });
      return;
    }

    if (pathname === '/api/state') {
      if (!isPlainObject(body) || !Array.isArray(body.providers)) {
        writeJson(res, 400, { ok: false, error: 'invalid state' });
        return;
      }
      try {
        saveStateAtomic(ctx.dataRoot, body);
      } catch (e) {
        writeJson(res, 500, {
          ok: false,
          error: { message: e && e.message ? e.message : '保存失败', code: 'internal_error' },
        });
        return;
      }
      writeJson(res, 200, { ok: true });
      return;
    }

    if (pathname === '/api/provider/test') {
      let report;
      try {
        report = await runConnectionTest(body, ctx);
      } catch (e) {
        report = connectionTestCrashReport(e);
      }
      writeJson(res, 200, report);
      return;
    }

    if (pathname === '/api/provider/discover') {
      let result;
      try {
        const cfg = callConfigFromJson(body);
        if (!cfg.baseURL || !cfg.baseURL.trim()) {
          const active = ctx.activeConfig();
          if (active && active.baseURL) cfg.baseURL = active.baseURL;
        }
        result = await discover(cfg);
      } catch (e) {
        result = {
          ok: false,
          error: { message: e && e.message ? e.message : '模型发现失败', code: 'internal_error' },
        };
      }
      writeJson(res, 200, result);
      return;
    }

    if (pathname === '/gateway/v1/chat/completions') {
      await handleGatewayChat(req, res, body, ctx);
      return;
    }

    writeJson(res, 404, { ok: false, error: { message: 'Not found', code: 'not_found' } });
    return;
  }

  writeText(res, 405, 'Method Not Allowed');
}

// ---------------------------------------------------------------------------
// Runtime object
// ---------------------------------------------------------------------------

function createProviderRuntime(options) {
  const opts = isPlainObject(options) ? options : {};
  if (!opts.dataRoot) throw new Error('createProviderRuntime requires dataRoot');
  const dataRoot = path.resolve(String(opts.dataRoot));
  const assetsDir = opts.assetsDir
    ? path.resolve(String(opts.assetsDir))
    : path.resolve(__dirname, '..', 'assets', 'provider');
  const getTheme = typeof opts.getTheme === 'function' ? opts.getTheme : () => 'light';
  const getLegacyAi = typeof opts.getLegacyAi === 'function' ? opts.getLegacyAi : () => null;
  const statePath = path.join(dataRoot, 'provider.json');

  const ctx = {
    dataRoot,
    assetsDir,
    statePath,
    getTheme,
    getLegacyAi,
    activeConfig: () => loadActiveConfig(dataRoot, getLegacyAi),
    summary: () => providerSummary(dataRoot, getLegacyAi),
    activeHandles: new Set(),
    catalogCache: null,
  };

  let server = null;
  let runningInfo = null;
  let starting = null;

  async function start() {
    if (runningInfo && server && server.listening) return Object.assign({}, runningInfo);
    if (starting) return starting;
    starting = (async () => {
      const srv = http.createServer((req, res) => {
        handleHttpRequest(req, res, ctx).catch((err) => {
          try {
            if (!res.headersSent) {
              writeJson(res, 500, {
                ok: false,
                error: { message: err && err.message ? err.message : 'Internal error', code: 'internal_error' },
              });
            } else if (!res.writableEnded) {
              res.end();
            }
          } catch (e) {
            try { res.destroy(); } catch (e2) { /* ignore */ }
          }
        });
      });
      srv.on('clientError', (err, socket) => {
        try { socket.destroy(); } catch (e) { /* ignore */ }
      });
      await new Promise((resolve, reject) => {
        const onError = (err) => {
          srv.removeListener('listening', onListening);
          reject(err);
        };
        const onListening = () => {
          srv.removeListener('error', onError);
          resolve();
        };
        srv.once('error', onError);
        srv.once('listening', onListening);
        srv.listen(0, '127.0.0.1');
      });
      const addr = srv.address();
      const port = addr && typeof addr === 'object' ? addr.port : 0;
      const baseUrl = 'http://127.0.0.1:' + port;
      const info = { port, baseUrl, gatewayBaseUrl: baseUrl + '/gateway/v1' };
      server = srv;
      runningInfo = info;
      return Object.assign({}, info);
    })();
    try {
      return await starting;
    } catch (err) {
      server = null;
      runningInfo = null;
      throw err;
    } finally {
      starting = null;
    }
  }

  async function stop() {
    if (starting) {
      try { await starting; } catch (e) { /* ignore */ }
    }
    for (const handle of ctx.activeHandles) {
      try { handle.cancel(); } catch (e) { /* ignore */ }
    }
    ctx.activeHandles.clear();
    const srv = server;
    server = null;
    runningInfo = null;
    if (!srv) return;
    await new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve();
      };
      try { srv.close(() => finish()); } catch (e) { finish(); }
      try {
        if (typeof srv.closeAllConnections === 'function') srv.closeAllConnections();
      } catch (e) { /* ignore */ }
      const timer = setTimeout(finish, 1500);
      if (timer && typeof timer.unref === 'function') timer.unref();
    });
  }

  return {
    statePath,
    getStatePath() { return statePath; },
    activeConfig() { return ctx.activeConfig(); },
    summary() { return ctx.summary(); },
    reloadFromDisk() { return loadState(dataRoot); },
    start,
    stop,
  };
}

module.exports = {
  createProviderRuntime,
  loadActiveConfig,
  providerSummary,
  trialConfig,
  trialState,
  stateOrDefault,
  PROTOCOLS,
};


