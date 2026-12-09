#!/usr/bin/env node
'use strict';
/**
 * relay_cli.js - ZCode 中转站供应商工具（Node 内置模块，零第三方依赖）。
 *
 * 子命令：
 *   providers     列出现有供应商
 *   models        从中转站拉取模型列表
 *   add           新增供应商（自动发现模型 + 同步面板模板 + 自动补能力）
 *   set-models    更新已有供应商的模型
 *   sync-template 重建面板模板（模型候选 / 思考档位 / 输入类型）
 *   test          最小补全请求测活
 */
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const crypto = require('node:crypto');
const {
  DEFAULT_CONFIG, REASONING_PRESETS, fallbackMap,
  isPlainObject, deepOverlay, clone, normalizeBase, providerNameFromUrl,
  loadJson, backup, saveJson, builtinJsonPaths, builtinKnowledgePaths,
} = require('./relay_core');

const REASONING_KEYS = ['reasoning_levels', 'reasoningLevels', 'thinking_levels', 'thinkingLevels'];

function proxyAgentFor(parsed) {
  const proxyUrl = parsed.protocol === 'https:'
    ? (process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy)
    : (process.env.HTTP_PROXY || process.env.http_proxy);
  if (!proxyUrl) return null;
  const noProxy = String(process.env.NO_PROXY || process.env.no_proxy || '')
    .split(',').map((entry) => entry.trim()).filter(Boolean);
  for (const entry of noProxy) {
    const bare = entry.replace(/^\.+/, '');
    if (entry === '*' || parsed.hostname === bare || parsed.hostname.endsWith(`.${bare}`)) return null;
  }
  let proxy;
  try {
    proxy = new URL(/^[a-z]+:\/\//i.test(proxyUrl) ? proxyUrl : `http://${proxyUrl}`);
  } catch {
    return null;
  }
  const Agent = parsed.protocol === 'https:' ? https.Agent : http.Agent;
  return new Agent({ proxy, keepAlive: true });
}

function httpRequest(options, timeout, payload) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      fn(value);
    };
    const request = (options.protocol === 'http:' ? http : https).request(options, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        if ((response.statusCode || 0) >= 400) {
          const error = new Error(`HTTP ${response.statusCode}`);
          error.statusCode = response.statusCode;
          error.body = text.slice(0, 300);
          finish(reject, error);
          return;
        }
        try {
          finish(resolve, JSON.parse(text));
        } catch {
          finish(reject, new Error('响应不是 JSON'));
        }
      });
      response.on('error', (error) => finish(reject, error));
    });
    timer = setTimeout(() => {
      request.destroy(new Error('timeout'));
      finish(reject, new Error('timeout'));
    }, Math.max(1000, Number(timeout) || 20000));
    request.on('timeout', () => {
      request.destroy(new Error('timeout'));
      finish(reject, new Error('timeout'));
    });
    request.on('error', (error) => finish(reject, error));
    request.end(payload || undefined);
  });
}

function buildOptions(parsed, headers, method, payload, insecure) {
  const options = {
    protocol: parsed.protocol,
    hostname: parsed.hostname,
    port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
    path: `${parsed.pathname}${parsed.search}`,
    method,
    headers: { 'User-Agent': 'zcode-relay-cli/0.6', ...headers },
  };
  if (parsed.protocol === 'https:' && insecure) options.rejectUnauthorized = false;
  if (!payload) {
    const agent = proxyAgentFor(parsed);
    if (agent) options.agent = agent;
  }
  return options;
}

function requestJson(url, headers, timeout, insecure) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch (error) {
    return Promise.reject(error);
  }
  return httpRequest(buildOptions(parsed, headers, 'GET', null, insecure), timeout, null);
}

function postJson(url, headers, body, timeout, insecure) {
  const parsed = new URL(url);
  const payload = Buffer.from(JSON.stringify(body));
  const options = buildOptions(parsed, {
    'Content-Type': 'application/json',
    'Content-Length': payload.length,
    ...headers,
  }, 'POST', payload, insecure);
  return httpRequest(options, timeout, payload);
}
function explicitLevels(item) {
  if (!isPlainObject(item)) return null;
  for (const key of REASONING_KEYS) {
    const value = item[key];
    if (Array.isArray(value)) {
      return value.filter((level) => ['string', 'number'].includes(typeof level)).map(String);
    }
  }
  for (const key of ['capabilities', 'reasoning', 'thinking']) {
    const value = item[key];
    if (isPlainObject(value)) {
      const levels = explicitLevels(value);
      if (levels !== null) return levels;
    }
  }
  return null;
}

function parseReasoningLevels(payload) {
  let items;
  let globalLevels = null;
  if (isPlainObject(payload)) {
    items = payload.data || payload.models || [];
    globalLevels = explicitLevels(payload);
  } else if (Array.isArray(payload)) {
    items = payload;
  } else {
    return null;
  }
  const modelItems = items.filter(isPlainObject);
  if (modelItems.length === 0) return globalLevels;
  const perModel = modelItems.map(explicitLevels);
  if (perModel.every((levels) => levels === null)) return globalLevels;
  if (perModel.some((levels) => levels === null)) return null;
  const common = new Set(perModel[0]);
  for (const levels of perModel.slice(1)) {
    for (const level of [...common]) if (!levels.includes(level)) common.delete(level);
  }
  return perModel[0].filter((level) => common.has(level));
}

function parseModelCatalog(payload) {
  let items = [];
  if (isPlainObject(payload)) items = payload.data || payload.models || [];
  else if (Array.isArray(payload)) items = payload;
  const ids = [];
  for (const item of items) {
    if (typeof item === 'string') ids.push(item);
    else if (isPlainObject(item)) {
      const id = item.id || item.model || item.name;
      if (id) ids.push(String(id));
    }
  }
  return { ids: [...new Set(ids)], levels: parseReasoningLevels(payload) };
}

function modelCandidates(base) {
  const list = [];
  if (/\/v\d+$/.test(base)) {
    list.push(base + '/models');
    list.push(base.replace(/\/v\d+$/, '') + '/v1/models');
  } else {
    list.push(base + '/v1/models');
    list.push(base + '/models');
  }
  const origin = base.replace(/^(https?:\/\/[^/]+).*$/, '$1');
  list.push(origin + '/v1/models');
  return [...new Set(list)];
}

function anthropicHeaders(key) {
  return { 'x-api-key': key || '', 'anthropic-version': '2023-06-01', Accept: 'application/json' };
}

async function fetchModelsDetail(base, key, protocol, timeout, insecure) {
  const headers = protocol === 'anthropic'
    ? anthropicHeaders(key)
    : { Authorization: 'Bearer ' + (key || ''), Accept: 'application/json' };
  const errors = [];
  for (const url of modelCandidates(normalizeBase(base))) {
    try {
      const payload = await requestJson(url, headers, timeout, insecure);
      const { ids, levels } = parseModelCatalog(payload);
      if (ids.length) return { endpoint: url, ids, levels, errors: [] };
      errors.push(`${url}: 200 但无模型条目`);
    } catch (error) {
      errors.push(`${url}: ${error.statusCode ? 'HTTP ' + error.statusCode : error.message}`);
      // Anthropic 协议下 /models 可能只认 x-api-key 或走别的路由：补一次 Bearer 尝试。
      if (protocol === 'anthropic' && (error.statusCode === 401 || error.statusCode === 403 || error.statusCode === 404)) {
        try {
          const payload = await requestJson(url, { Authorization: 'Bearer ' + (key || ''), Accept: 'application/json' }, timeout, insecure);
          const { ids, levels } = parseModelCatalog(payload);
          if (ids.length) return { endpoint: url, ids, levels, errors: [] };
        } catch (retryError) {
          errors.push(`${url}: Bearer ${retryError.statusCode ? 'HTTP ' + retryError.statusCode : retryError.message}`);
        }
      }
    }
  }
  return { endpoint: null, ids: [], levels: null, errors };
}

async function discoverModels(base, key, apiType, timeout, insecure) {
  const preferred = !apiType || apiType === 'auto' || apiType.includes('openai') ? 'openai' : 'anthropic';
  const order = [preferred, preferred === 'openai' ? 'anthropic' : 'openai'];
  const errors = [];
  for (const protocol of order) {
    const result = await fetchModelsDetail(base, key, protocol, timeout, insecure);
    if (result.ids.length) return { ...result, protocol };
    errors.push(...result.errors);
  }
  return { endpoint: null, ids: [], levels: null, protocol: preferred, errors };
}

/* ---------- ZCode 内置知识库（与内置供应商同一份规则） ---------- */

const libraryCache = new Map();

function matchRule(pattern, value) {
  try {
    return new RegExp('^(?:' + pattern + ')$', 'i').test(value);
  } catch {
    return false;
  }
}

function isGenericPattern(pattern) {
  const value = String(pattern || '').trim();
  return value === '' || value === '.*' || value === '^.*$' || value === '(?:.*)' || value === '^.*';
}

function loadLibrary() {
  if (libraryCache.has('library-v3')) return libraryCache.get('library-v3');
  const specific = [];
  const generic = [];
  const apiMaps = new Map();
  for (const file of builtinKnowledgePaths()) {
    let data;
    try {
      data = loadJson(file);
    } catch {
      continue;
    }
    const mc = data?.config?.modelConfigRules;
    if (!isPlainObject(mc)) continue;
    for (const name of ['modelRules', 'modelApiRules']) {
      for (const rule of mc[name] || []) {
        if (!isPlainObject(rule) || !rule.modelMatch) continue;
        const entry = {
          modelMatch: rule.modelMatch,
          apiTypeMatch: rule.apiTypeMatch,
          config: rule.config || {},
        };
        if (isGenericPattern(rule.modelMatch)) generic.push(entry);
        else specific.push(entry);
      }
    }
    for (const rule of mc.modelApiRules || []) {
      const option = rule?.config?.optionSpecs?.reasoningLevel;
      if (!isPlainObject(option) || !option.map || !rule.apiTypeMatch) continue;
      if (!apiMaps.has(rule.apiTypeMatch)) apiMaps.set(rule.apiTypeMatch, option.map);
    }
  }
  const result = { specific, generic, apiMaps };
  libraryCache.set('library-v3', result);
  return result;
}

function knowledgeFor(apiType, modelId) {
  const lib = loadLibrary();
  let merged = {};
  let specificHits = 0;
  for (const rule of lib.specific) {
    if (rule.apiTypeMatch && rule.apiTypeMatch !== apiType) continue;
    if (!matchRule(rule.modelMatch, modelId)) continue;
    specificHits += 1;
    merged = deepOverlay(merged, extractConfig(rule.config));
  }
  if (specificHits === 0 || !merged.optionSpecs?.reasoningLevel) {
    for (const rule of lib.generic) {
      if (rule.apiTypeMatch && rule.apiTypeMatch !== apiType) continue;
      if (!matchRule(rule.modelMatch, modelId)) continue;
      merged = deepOverlay(merged, extractConfig(rule.config));
    }
  }
  merged = normalizeModelConfig(merged, apiType);
  const level = merged.optionSpecs?.reasoningLevel;
  if (level && !level.map) {
    const map = lib.apiMaps.get(apiType);
    if (map) merged.optionSpecs.reasoningLevel = { ...level, map };
  }
  upgradeOnOffLevel(merged, apiType, modelId);
  return merged;
}

const FULL_EFFORT_MODEL = /(?:^|[/\\_.-])(?:gpt|codex)[-_ .]?\d+(?:\.\d+)?(?![\d])|(?:^|[/\\_.-])(?:glm|kimi|k3|deepseek|qwen)[-_ .]?\d+(?:\.\d+)?/i;

/**
 * 知识库里新一代模型常只被写成 disabled/enabled；但接口实测支持完整的
 * reasoning_effort。对这类模型补全档位，避免面板只显示两个开关。
 */
function upgradeOnOffLevel(config, apiType, modelId) {
  const level = config.optionSpecs?.reasoningLevel;
  if (!isPlainObject(level) || !Array.isArray(level.values) || !level.map) return;
  const set = new Set(level.values);
  const onOff = set.size === 2 && set.has('disabled') && set.has('enabled');
  if (!onOff) return;
  if (/image|audio|realtime|embedding/i.test(modelId)) return;
  if (!FULL_EFFORT_MODEL.test(modelId)) return;
  const map = fallbackMap(apiType);
  if (!map) return;
  const rest = level.values.filter((value) => value !== 'enabled' && value !== 'disabled');
  if (rest.length) return;
  config.optionSpecs.reasoningLevel = {
    values: ['disabled', 'low', 'medium', 'high', 'xhigh', 'max'],
    map,
  };
}

function extractConfig(source) {
  const out = {};
  if (!isPlainObject(source)) return out;
  const props = source.properties;
  if (isPlainObject(props)) {
    const picked = {};
    for (const key of ['contextWindow', 'requiresMfjsToolSchema', 'supportsToolCall',
      'supportsJsonSchemaOutput', 'supportsNativeWebSearch', 'supportsMidConversationSystem']) {
      if (props[key] !== undefined) picked[key] = props[key];
    }
    if (isPlainObject(props.inputFormat)) picked.inputFormat = { ...props.inputFormat };
    if (isPlainObject(props.outputFormat)) picked.outputFormat = { ...props.outputFormat };
    if (Object.keys(picked).length) out.properties = picked;
  }
  const specs = source.optionSpecs;
  if (isPlainObject(specs)) {
    const picked = {};
    if (isPlainObject(specs.reasoningLevel)) picked.reasoningLevel = { ...specs.reasoningLevel };
    if (isPlainObject(specs.maxOutputTokens)) picked.maxOutputTokens = { ...specs.maxOutputTokens };
    if (Object.keys(picked).length) out.optionSpecs = picked;
  }
  return out;
}
// ZCode 的模型配置是 strict schema：inputFormat 必须给全 5 个布尔值，
// outputFormat 至少要有 supportsText，否则面板会报“模型配置不完整”。
function normalizeModelConfig(config, apiType) {
  const source = isPlainObject(config) ? config : {};
  const props = isPlainObject(source.properties) ? { ...source.properties } : {};
  const specs = isPlainObject(source.optionSpecs) ? { ...source.optionSpecs } : {};

  const input = isPlainObject(props.inputFormat) ? props.inputFormat : {};
  props.inputFormat = {
    supportsText: input.supportsText !== false,
    supportsImage: input.supportsImage === true,
    supportsVideo: input.supportsVideo === true,
    supportsAudio: input.supportsAudio === true,
    supportsPdf: input.supportsPdf === true,
  };
  const output = isPlainObject(props.outputFormat) ? props.outputFormat : {};
  props.outputFormat = { supportsText: output.supportsText !== false };

  if (!Number.isInteger(props.contextWindow) || props.contextWindow <= 0) delete props.contextWindow;
  for (const key of ['requiresMfjsToolSchema', 'supportsToolCall',
    'supportsJsonSchemaOutput', 'supportsNativeWebSearch', 'supportsMidConversationSystem']) {
    if (typeof props[key] !== 'boolean') delete props[key];
  }

  const level = isPlainObject(specs.reasoningLevel) ? specs.reasoningLevel : null;
  const hasValues = Array.isArray(level?.values) && level.values.length > 0;
  if (hasValues) {
    specs.reasoningLevel = {
      values: level.values.map(String),
      map: typeof level.map === 'string' && level.map.trim() ? level.map : fallbackMap(apiType),
    };
  } else {
    delete specs.reasoningLevel;
  }
  if (isPlainObject(specs.maxOutputTokens)) {
    const limit = specs.maxOutputTokens;
    if (!(Number.isInteger(limit.max) && limit.max > 0) || typeof limit.map !== 'string') {
      delete specs.maxOutputTokens;
    }
  }

  const out = {};
  if (Object.keys(props).length) out.properties = props;
  if (Object.keys(specs).length) out.optionSpecs = specs;
  return out;
}

function effectiveModelConfig(apiType, modelId, remoteLevels) {
  const merged = knowledgeFor(apiType, modelId);
  if (remoteLevels && remoteLevels.length) {
    const current = merged.optionSpecs?.reasoningLevel || {};
    const remoteSet = new Set(remoteLevels.map(String));
    const remoteOnOff = remoteSet.size === 2 && remoteSet.has('disabled') && remoteSet.has('enabled');
    const currentHasEffort = (current.values || []).some(
      (value) => !['disabled', 'enabled'].includes(value));
    // 远端只给开/关、但知识库已经知道具体 effort 档位时，保留具体档位。
    if (!(remoteOnOff && currentHasEffort)) {
      merged.optionSpecs = {
        ...(merged.optionSpecs || {}),
        reasoningLevel: {
          values: [...remoteLevels],
          map: current.map || fallbackMap(apiType),
        },
      };
    }
  }
  return merged;
}

// 旧版后台在远端不返回能力时会写入 ["disabled"]；只要知识库对该模型有真实档位，
// 这属于历史污染，应当纠正，而不是当作“用户手调”保留。
function repairPlaceholderLevels(config, reference) {
  if (!isPlainObject(config) || !isPlainObject(reference)) return config;
  const refLevel = reference.optionSpecs?.reasoningLevel;
  const level = config.optionSpecs?.reasoningLevel;
  if (!isPlainObject(refLevel) || !isPlainObject(level)) return config;
  const values = Array.isArray(level.values) ? level.values : [];
  const refValues = Array.isArray(refLevel.values) ? refLevel.values : [];
  if (refValues.length <= values.length) return config;
  const current = new Set(values);
  const onlyDisabled = values.length === 1 && values[0] === 'disabled';
  const onOff = values.length === 2 && current.has('disabled') && current.has('enabled');
  const refHasEffort = refValues.some((value) => !['disabled', 'enabled'].includes(value));
  if (!onlyDisabled && !(onOff && refHasEffort)) return config;
  const next = clone(config);
  next.optionSpecs.reasoningLevel = { ...refLevel, values: [...refValues] };
  return next;
}

function hasConfig(config) {
  return isPlainObject(config) && (Object.keys(config.properties || {}).length > 0
    || Object.keys(config.optionSpecs || {}).length > 0);
}
/* ---------- 规则读写 ---------- */

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function mergeModelMatch(oldPattern, models) {
  const m = /^\^\(\?:([\s\S]+)\)\$$/.exec(oldPattern || '');
  const alt = new Set(m ? m[1].split('|') : []);
  for (const model of models) alt.add(escapeRegex(model));
  return '^(?:' + [...alt].sort().join('|') + ')$';
}

function providerRules(cfg) {
  return cfg.config.providerConfigRules.providerRules;
}

function findRule(cfg, ident) {
  const key = String(ident || '').trim().toLowerCase();
  if (!key) return null;
  const rules = providerRules(cfg);
  const exact = rules.find((rule) => String(rule.providerId || '').toLowerCase() === key);
  if (exact) return exact;
  const hits = rules.filter((rule) => String(rule.providerName || '').toLowerCase().includes(key));
  if (hits.length > 1) {
    throw new Error('名称匹配到多个供应商: ' + hits.map((r) => `${r.providerId}(${r.providerName})`).join(', '));
  }
  return hits[0] || null;
}

function findByName(cfg, ident) {
  try {
    return findRule(cfg, ident);
  } catch (error) {
    outputJson({ ok: false, error: error.message });
    process.exit(2);
  }
}

function findRuleOrExit(cfg, ident) {
  const rule = findByName(cfg, ident);
  if (!rule) {
    outputJson({ ok: false, error: `找不到供应商: ${ident}` });
    process.exit(2);
  }
  return rule;
}

function findRuleByUrl(cfg, url) {
  const target = normalizeBase(url);
  return providerRules(cfg).find((rule) => normalizeBase(rule.config?.api?.baseUrl || '') === target) || null;
}

function nextProviderId(cfg) {
  let max = 0;
  for (const pid of cfg.config.providerOrder || []) {
    const m = /^new-provider(?:-(\d+))?$/.exec(pid);
    if (m) max = Math.max(max, Number(m[1] || 1));
  }
  return max ? `new-provider-${max + 1}` : 'new-provider';
}

function resolveReasoning(spec) {
  if (!spec || spec === 'none') return null;
  if (REASONING_PRESETS[spec]) return [...REASONING_PRESETS[spec]];
  const values = String(spec).split(',').map((value) => value.trim()).filter(Boolean);
  return values.length ? values : null;
}

function splitModels(value) {
  return String(value || '').split(/[,\n]+/).map((item) => item.trim()).filter(Boolean);
}

function shortHash(value) {
  return crypto.createHash('sha1').update(String(value)).digest('hex').slice(0, 8);
}

/**
 * 模板身份 = 供应商 + API 类型 + Base URL。
 * 同站不同供应商/不同 key 必须各自独立，否则会互相覆盖模型规则；
 * 模板名只用于展示，可以相同。
 */
function templateIdFor(cfg, rule, apiBase) {
  const apiType = rule.config.api?.type || 'openai-chat-completions';
  const identity = [rule.providerId, apiType, normalizeBase(apiBase)].join('\u0000');
  const prev = rule.templateId;
  if (prev && prev.startsWith('relay-')) {
    for (const file of builtinJsonPaths()) {
      try {
        const tpl = (loadJson(file).config.providerConfigRules.templateRules || [])
          .find((entry) => entry.templateId === prev);
        if (!tpl) continue;
        const tplBase = normalizeBase(tpl.config?.api?.baseUrl || '');
        const tplType = tpl.config?.api?.type || 'openai-chat-completions';
        if (tplBase === normalizeBase(apiBase) && tplType === apiType) return prev;
      } catch {
        /* ignore */
      }
    }
  }
  let host = 'relay';
  try {
    host = new URL(normalizeBase(apiBase)).hostname.toLowerCase();
  } catch {
    /* keep default */
  }
  const slug = host.replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'relay';
  return `relay-${slug}-${shortHash(identity)}`;
}
function fillMissing(target, source) {
  if (!isPlainObject(source)) return target || {};
  const out = isPlainObject(target) ? { ...target } : {};
  for (const [key, value] of Object.entries(source)) {
    if (out[key] === undefined) out[key] = clone(value);
    else if (isPlainObject(value) && isPlainObject(out[key])) out[key] = fillMissing(out[key], value);
  }
  return out;
}

// 刷新只补缺失字段，绝不覆盖用户手调过的能力/档位/开关。
function syncProviderModelRules(cfg, rule, models, remoteLevels) {
  const pid = rule.providerId;
  const apiType = rule.config.api?.type || 'openai-chat-completions';
  const mc = cfg.config.modelConfigRules;
  const existing = new Map((mc.providerModelRules || [])
    .filter((entry) => entry.providerId === pid)
    .map((entry) => [entry.modelId, entry]));
  const oldOrder = new Set(rule.config.modelOrder || []);
  const enabled = [];
  mc.providerModelRules = (mc.providerModelRules || []).filter((entry) => entry.providerId !== pid);
  for (const modelId of models) {
    const entry = existing.get(modelId) || { providerId: pid, modelId, config: {} };
    const config = entry.config || (entry.config = {});
    config.enabled = config.enabled !== undefined ? config.enabled : oldOrder.has(modelId);
    const auto = effectiveModelConfig(apiType, modelId, remoteLevels);
    if (hasConfig(auto)) {
      const repaired = repairPlaceholderLevels(config, auto);
      config.properties = fillMissing(repaired.properties, auto.properties || {});
      config.optionSpecs = fillMissing(repaired.optionSpecs, auto.optionSpecs || {});
    }
    if (config.enabled) enabled.push(modelId);
    mc.providerModelRules.push(entry);
  }
  rule.config.modelOrder = [...models];
  rule.config.personalModelIds = [...models];
  return enabled;
}
function upsertRelayTemplate(builtin, tid, name, apiType, base, models, remoteLevels, enabledIds, seedConfigs) {
  const cfg = builtin.config;
  const templates = cfg.providerConfigRules.templateRules;
  const tpl = {
    templateId: tid,
    templateNameMap: { 'zh-CN': name },
    config: {
      access: { type: 'api-key' },
      api: { type: apiType, baseUrl: base },
      builtinModelIds: [...models],
    },
  };
  const index = templates.findIndex((entry) => entry.templateId === tid);
  if (index >= 0) templates[index] = tpl;
  else templates.push(tpl);

  const mc = cfg.modelConfigRules;
  const enabled = new Set(enabledIds || []);
  const previous = new Map((mc.templateModelRules || [])
    .filter((entry) => entry.templateId === tid)
    .map((entry) => [entry.modelId, entry.config || {}]));
  mc.templateModelRules = (mc.templateModelRules || []).filter((entry) => entry.templateId !== tid);
  for (const modelId of models) {
    const modelConfig = { ...(previous.get(modelId) || {}) };
    if (modelConfig.enabled === undefined) modelConfig.enabled = enabled.has(modelId);
    const seed = seedConfigs && seedConfigs[modelId];
    if (seed) {
      const seeded = repairPlaceholderLevels(seed, effectiveModelConfig(apiType, modelId, remoteLevels));
      modelConfig.properties = fillMissing(seeded.properties, modelConfig.properties || {});
      modelConfig.optionSpecs = fillMissing(seeded.optionSpecs, modelConfig.optionSpecs || {});
    }
    const auto = effectiveModelConfig(apiType, modelId, remoteLevels);
    if (hasConfig(auto)) {
      modelConfig.properties = fillMissing(modelConfig.properties, auto.properties || {});
      modelConfig.optionSpecs = fillMissing(modelConfig.optionSpecs, auto.optionSpecs || {});
    }
    mc.templateModelRules.push({ templateId: tid, modelId, config: modelConfig });
  }

  const siteRules = mc.providerSiteRules || (mc.providerSiteRules = []);
  const baseRegex = escapeRegex(base) + '/?';
  const modelsRegex = mergeModelMatch('', models);
  const sameSite = (entry) => entry.baseUrlMatch === baseRegex && entry.apiTypeMatch === apiType;
  let own = null;
  for (const entry of siteRules) {
    if (sameSite(entry) && String(entry.modelMatch || '').startsWith('^(?:')) {
      const alternatives = String(entry.modelMatch).slice(4, -2).split('|');
      if (alternatives.some((alt) => models.includes(alt.replace(/\\(.)/g, '$1')))) {
        own = entry;
        break;
      }
    }
  }
  const modelConfigs = models
    .map((modelId) => ({ modelId, config: effectiveModelConfig(apiType, modelId, remoteLevels) }))
    .filter((item) => hasConfig(item.config));
  if (own) {
    own.modelMatch = modelsRegex;
    own.config = own.config || {};
    for (const item of modelConfigs) {
      own.config.properties = fillMissing(own.config.properties, item.config.properties || {});
      own.config.optionSpecs = fillMissing(own.config.optionSpecs, item.config.optionSpecs || {});
    }
    if (own.config.properties && !Object.keys(own.config.properties).length) delete own.config.properties;
    if (own.config.optionSpecs && !Object.keys(own.config.optionSpecs).length) delete own.config.optionSpecs;
  } else if (modelConfigs.length) {
    const combined = { properties: {}, optionSpecs: {} };
    for (const item of modelConfigs) {
      combined.properties = fillMissing(combined.properties, item.config.properties || {});
      combined.optionSpecs = fillMissing(combined.optionSpecs, item.config.optionSpecs || {});
    }
    if (!Object.keys(combined.properties).length) delete combined.properties;
    if (!Object.keys(combined.optionSpecs).length) delete combined.optionSpecs;
    if (combined.properties || combined.optionSpecs) {
      siteRules.push({
        modelMatch: modelsRegex,
        baseUrlMatch: baseRegex,
        apiTypeMatch: apiType,
        config: combined,
      });
    }
  }
}
function hashFile(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function syncTemplateConfig(cfg, rule, configPath, models, remoteLevels, enabledIds, expectedHash) {
  const seedConfigs = {};
  for (const entry of cfg.config.modelConfigRules.providerModelRules || []) {
    if (entry.providerId === rule.providerId && entry.config) seedConfigs[entry.modelId] = entry.config;
  }
  const api = rule.config.api || {};
  const base = normalizeBase(api.baseUrl || '');
  if (!base) throw new Error('该供应商无 baseUrl（内置模板供应商跳过）');
  const apiType = api.type || 'openai-chat-completions';
  const tid = templateIdFor(cfg, rule, base);
  const written = [];
  const failed = [];
  for (const file of builtinJsonPaths()) {
    try {
      const data = loadJson(file);
      upsertRelayTemplate(data, tid, rule.providerName || rule.providerId, apiType, base,
        models, remoteLevels, enabledIds ?? rule.config.modelOrder, seedConfigs);
      data.revision = Number(data.revision || 0) + 1;
      const bak = backup(file);
      saveJson(file, data);
      written.push({ path: file, backup: bak });
    } catch (error) {
      failed.push({ path: file, error: `${error.name}: ${error.message}` });
    }
  }
  if (written.length === 0) throw new Error('未找到可写入的 zcode-builtin.json 模板文件');
  rule.templateId = tid;
  if (expectedHash) {
    const current = hashFile(configPath);
    if (current !== expectedHash) throw new Error('provider_config.json changed during model discovery');
  }
  const bak = backup(configPath);
  saveJson(configPath, cfg);
  return { tid, written, failed, backup: bak };
}

/* ---------- 命令 ---------- */

function outputJson(value) {
  process.stdout.write(JSON.stringify(value, null, 2) + '\n');
}

function providerInfo(rule, cfg) {
  const levels = {};
  for (const entry of cfg.config.modelConfigRules.providerModelRules || []) {
    if (entry.providerId !== rule.providerId) continue;
    const lv = entry.config?.optionSpecs?.reasoningLevel;
    if (lv) levels[entry.modelId] = lv.values || [];
  }
  return {
    providerId: rule.providerId,
    providerName: rule.providerName,
    templateId: rule.templateId,
    apiType: rule.config?.api?.type,
    baseUrl: rule.config?.api?.baseUrl,
    models: rule.config?.modelOrder || [],
    reasoning: levels,
  };
}

function cmdProviders(args, cfg) {
  const infos = providerRules(cfg).map((rule) => providerInfo(rule, cfg));
  if (args.json) {
    outputJson(infos);
    return;
  }
  for (const info of infos) {
    process.stdout.write(`[${info.providerId}] ${info.providerName} | ${info.apiType || '内置'} | ${info.baseUrl || '-'} | 模型 ${info.models.length}\n`);
  }
}

async function cmdModels(args) {
  const result = await discoverModels(args.url, args.key, args['api-type'], Number(args.timeout || 20), args.insecure);
  let ids = result.ids;
  if (args.filter) ids = ids.filter((id) => new RegExp(args.filter, 'i').test(id));
  if (!ids.length) {
    outputJson({ ok: false, errors: result.errors.length ? result.errors : ['未获取到模型'] });
    process.exit(2);
  }
  if (args.json) outputJson({ ok: true, endpoint: result.endpoint, count: ids.length, models: ids });
  else ids.forEach((id, index) => process.stdout.write(`${index + 1}\t${id}\n`));
}

async function cmdAdd(args, cfg) {
  const dup = findRuleByUrl(cfg, args.url);
  if (dup) {
    outputJson({ ok: false, error: `${args.url} 已被供应商 ${dup.providerId}(${dup.providerName}) 使用,请用 set-models` });
    process.exit(2);
  }
  const pid = args['provider-id'] || nextProviderId(cfg);
  let models = splitModels(args.models);
  let levels = null;
  let apiType = args['api-type'] || 'openai-chat-completions';
  if (!models.length) {
    const result = await discoverModels(args.url, args.key, apiType, Number(args.timeout || 20), args.insecure);
    if (!result.ids.length) {
      outputJson({ ok: false, error: '未获取到模型，未创建供应商', detail: result.errors });
      process.exit(2);
    }
    models = result.ids;
    levels = result.levels;
    apiType = result.protocol === 'anthropic' ? 'anthropic-messages' : 'openai-chat-completions';
  }
  if (args.reasoning) levels = resolveReasoning(args.reasoning);
  const rule = {
    providerId: pid,
    providerName: args.name || providerNameFromUrl(args.url),
    config: {
      group: 'standard-personal',
      access: { type: 'api-key', apiKey: args.key || 'none' },
      api: { type: apiType, baseUrl: normalizeBase(args.url) },
      personalModelIds: [...models],
      modelOrder: [...models],
    },
  };
  cfg.config.providerConfigRules.providerRules.push(rule);
  const order = cfg.config.providerOrder || (cfg.config.providerOrder = []);
  if (args.position === 'top') order.unshift(pid);
  else if (!order.includes(pid)) order.push(pid);
  const enabled = syncProviderModelRules(cfg, rule, models, levels);
  const result = syncTemplateConfig(cfg, rule, args.config, models, levels, enabled);
  outputJson({
    ok: true,
    providerId: pid,
    name: rule.providerName,
    models,
    reasoning: levels,
    templateId: result.tid,
    written: result.written,
    failed: result.failed,
    backup: result.backup,
  });
}

async function cmdSetModels(args, cfg) {
  const rule = findRuleOrExit(cfg, args.provider);
  const pid = rule.providerId;
  const old = rule.config.modelOrder || [];
  let models = splitModels(args.models);
  if (args.add) models = [...new Set([...old, ...models])];
  let levels;
  if (args.reasoning === undefined) {
    const current = (cfg.config.modelConfigRules.providerModelRules || [])
      .find((entry) => entry.providerId === pid && entry.config?.optionSpecs?.reasoningLevel);
    levels = current ? current.config.optionSpecs.reasoningLevel.values : null;
  } else {
    levels = resolveReasoning(args.reasoning);
  }
  rule.config.personalModelIds = [...models];
  rule.config.modelOrder = [...models];
  if (args.prune) {
    const keep = new Set(models);
    cfg.config.modelConfigRules.providerModelRules = (cfg.config.modelConfigRules.providerModelRules || [])
      .filter((entry) => entry.providerId !== pid || keep.has(entry.modelId));
  }
  const enabled = syncProviderModelRules(cfg, rule, models, levels);
  const result = syncTemplateConfig(cfg, rule, args.config, models, levels, enabled);
  outputJson({
    ok: true,
    providerId: pid,
    name: rule.providerName,
    models,
    reasoning: levels,
    templateId: result.tid,
    written: result.written,
    backup: result.backup,
  });
}

async function cmdSyncTemplate(args, cfg) {
  const rule = findRuleOrExit(cfg, args.provider);
  const api = rule.config.api || {};
  const base = normalizeBase(api.baseUrl || '');
  if (!base) {
    outputJson({ ok: false, error: '该供应商无 baseUrl（内置模板供应商跳过）' });
    process.exit(2);
  }
  const apiType = api.type || 'openai-chat-completions';
  let models = splitModels(args.models);
  let levels = null;
  if (!models.length) {
    if (args['use-config']) {
      models = [...(rule.config.modelOrder || [])];
    } else {
      const result = await discoverModels(base, rule.config.access?.apiKey || '', apiType,
        Number(args.timeout || 20), args.insecure);
      models = result.ids;
      levels = result.levels;
    }
  }
  if (!models.length) {
    outputJson({ ok: false, error: '拉取失败且无已存模型' });
    process.exit(2);
  }
  if (args.reasoning) levels = resolveReasoning(args.reasoning);
  const enabled = syncProviderModelRules(cfg, rule, models, levels);
  const result = syncTemplateConfig(cfg, rule, args.config, models, levels, enabled);
  outputJson({
    ok: true,
    templateId: result.tid,
    providerId: rule.providerId,
    providerName: rule.providerName,
    models,
    reasoning: levels,
    written: result.written,
    failed: result.failed,
    providerConfigBackup: result.backup,
  });
}

async function cmdTest(args, cfg) {
  const rule = findRuleOrExit(cfg, args.provider);
  const api = rule.config.api || {};
  const base = normalizeBase(api.baseUrl || '');
  const key = rule.config.access?.apiKey || '';
  const type = api.type || 'openai-chat-completions';
  const versioned = /\/v\d+$/.test(base);
  let url;
  let body;
  let headers;
  if (type === 'anthropic-messages') {
    url = versioned ? base + '/messages' : base + '/v1/messages';
    body = { model: args.model, max_tokens: 64, messages: [{ role: 'user', content: 'ping' }] };
    headers = { 'x-api-key': key, 'anthropic-version': '2023-06-01' };
  } else {
    url = versioned ? base + '/chat/completions' : base + '/v1/chat/completions';
    body = { model: args.model, max_tokens: 64, stream: false, messages: [{ role: 'user', content: 'ping' }] };
    headers = { Authorization: 'Bearer ' + key };
  }
  try {
    const response = await postJson(url, headers, body, Number(args.timeout || 40), args.insecure);
    let content = '';
    if (type === 'anthropic-messages') {
      content = (response.content || []).map((block) => block?.text || '').join('');
    } else {
      content = ((response.choices || [{}])[0].message || {}).content || '';
    }
    outputJson({ ok: true, model: args.model, reply: String(content).slice(0, 120) });
  } catch (error) {
    outputJson({ ok: false, model: args.model, http: error.statusCode, detail: error.body || error.message });
    process.exit(3);
  }
}

/* ---------- 入口 ---------- */

function parseArgs(argv) {
  const args = { _: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith('--')) {
      args._.push(token);
      continue;
    }
    const name = token.slice(2);
    const next = argv[index + 1];
    if (next === undefined || next.startsWith('--')) {
      args[name] = true;
    } else {
      args[name] = next;
      index += 1;
    }
  }
  return args;
}

const USAGE = `用法: relay_cli.js <providers|models|add|set-models|sync-template|test> [选项]

  providers   [--json]
  models      --url URL [--key KEY] [--api-type openai|anthropic] [--filter RE] [--json]
  add         --url URL [--key KEY] [--name NAME] [--models LIST] [--reasoning SPEC]
  set-models  --provider ID --models LIST [--add] [--prune] [--reasoning SPEC]
  sync-template --provider ID [--models LIST] [--use-config] [--reasoning SPEC]
  test        --provider ID --model ID

公共选项: --config PATH --timeout 秒 --insecure`;

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const command = args._[0];
  if (!command || ['-h', '--help', 'help'].includes(command)) {
    process.stdout.write(USAGE + '\n');
    return;
  }
  args.config = path.resolve(args.config || DEFAULT_CONFIG);
  const cfg = loadJson(args.config);
  switch (command) {
    case 'providers':
      cmdProviders(args, cfg);
      return;
    case 'models':
      await cmdModels(args);
      return;
    case 'add':
      await cmdAdd(args, cfg);
      return;
    case 'set-models':
      await cmdSetModels(args, cfg);
      return;
    case 'sync-template':
      await cmdSyncTemplate(args, cfg);
      return;
    case 'test':
      await cmdTest(args, cfg);
      return;
    default:
      process.stderr.write(`未知子命令: ${command}\n` + USAGE + '\n');
      process.exit(2);
  }
}

if (require.main === module) {
  main().catch((error) => {
    outputJson({ ok: false, error: `${error.name}: ${error.message}` });
    process.exit(1);
  });
}

module.exports = {
  parseModelCatalog, parseReasoningLevels, effectiveModelConfig, knowledgeFor,
  normalizeModelConfig, mergeModelMatch, syncProviderModelRules, upsertRelayTemplate,
  syncTemplateConfig, hashFile, discoverModels, resolveReasoning, loadJson, splitModels,
};
