#!/usr/bin/env node
'use strict';
/**
 * provider_watcher.js - 会话启动时的单实例后台监听器（Node 内置模块）。
 *
 * 每 2 秒检查 provider_config.json：
 *  - URL / API Key / 协议变化 -> 重新请求 /models 并同步面板模板；
 *  - 模型清单、能力字段或模板缺失 -> 补齐（旧版本写入的模型没有 inputFormat，
 *    这里会自动补上，无需用户重装或手动重跑命令）。
 * 刷新失败保留原配置，5 分钟后重试。
 */
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawn, execFileSync } = require('node:child_process');
const relay = require('./relay_cli');
const {
  DEFAULT_CONFIG, normalizeBase, loadJson, builtinJsonPaths,
} = require('./relay_core');

const POLL_SECONDS = 2;
const RETRY_SECONDS = 300;
const APP_CHECK_SECONDS = 15;

function statePath() {
  const dataDir = process.env.ZCODE_PLUGIN_DATA
    || path.join(os.homedir(), '.zcode', 'cli', 'plugins', 'data', 'relay-models-market', 'relay-models');
  fs.mkdirSync(dataDir, { recursive: true });
  return path.join(dataDir, 'provider-watcher-state.json');
}

function loadState(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (data && typeof data === 'object' && data.providers && typeof data.providers === 'object') return data;
  } catch {
    /* ignore */
  }
  return { providers: {} };
}

function writeState(file, state) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
}

function fingerprint(rule) {
  const conf = rule.config || {};
  const api = conf.api || {};
  const value = [rule.providerId || '', normalizeBase(api.baseUrl || ''), api.type || '',
    conf.access?.apiKey || ''].join('\0');
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function isRefreshable(rule) {
  const conf = rule.config || {};
  const api = conf.api || {};
  const access = conf.access || {};
  return conf.group === 'standard-personal'
    && access.type === 'api-key'
    && ['openai-chat-completions', 'openai-responses', 'anthropic-messages'].includes(api.type)
    && Boolean(normalizeBase(api.baseUrl || ''))
    && Boolean(access.apiKey)
    && access.apiKey !== 'none';
}

function loadBuiltinConfigs() {
  const out = [];
  for (const file of builtinJsonPaths()) {
    try {
      out.push({ file, data: loadJson(file) });
    } catch {
      /* ignore */
    }
  }
  return out;
}

function templateConfigFor(builtin, templateId, modelId) {
  const rules = builtin.data?.config?.modelConfigRules?.templateModelRules || [];
  return rules.find((entry) => entry.templateId === templateId && entry.modelId === modelId)?.config;
}

function modelHasKnownReasoning(modelId) {
  for (const apiType of ['openai-chat-completions', 'openai-responses', 'anthropic-messages']) {
    const knowledge = relay.knowledgeFor(apiType, modelId);
    if (knowledge.optionSpecs?.reasoningLevel?.values?.length) return true;
  }
  return false;
}

function hasLevelWithoutMap(modelId) {
  for (const apiType of ['openai-chat-completions', 'openai-responses', 'anthropic-messages']) {
    const level = relay.knowledgeFor(apiType, modelId).optionSpecs?.reasoningLevel;
    if (level && level.values?.length && !level.map) return true;
  }
  return false;
}

// 旧版本只写 enabled，没有能力字段；这种条目视为“待补齐”。
function needsEnrichment(rule, configs) {
  const tid = rule.templateId;
  if (!tid) return true;
  const models = rule.config?.modelOrder || [];
  if (!models.length) return true;
  if (!configs.length) return false;
  for (const builtin of configs) {
    const templates = builtin.data?.config?.providerConfigRules?.templateRules || [];
    if (!templates.some((tpl) => tpl.templateId === tid)) return true;
    for (const modelId of models) {
      const config = templateConfigFor(builtin, tid, modelId);
      if (!config) return true;
      if (!config.properties?.inputFormat) return true;
      if (!config.optionSpecs?.reasoningLevel?.values && modelHasKnownReasoning(modelId)) return true;
      if (config.optionSpecs?.reasoningLevel?.values?.length && !config.optionSpecs.reasoningLevel.map
          && hasLevelWithoutMap(modelId)) return true;
    }
  }
  return false;
}

function catalogIsSynced(cfg, rule, state, configs) {
  const conf = rule.config || {};
  const models = new Set(conf.personalModelIds || []);
  if (!models.size) return false;
  if (new Set(conf.modelOrder || []).size !== models.size) return false;
  const exact = (cfg.config.modelConfigRules.providerModelRules || [])
    .filter((entry) => entry.providerId === rule.providerId);
  if (new Set(exact.map((entry) => entry.modelId)).size !== models.size) return false;
  return !needsEnrichment(rule, configs);
}

async function refreshChangedProviders(configPath = DEFAULT_CONFIG, stateFile = null, now = null) {
  const configFile = configPath;
  const stateFileResolved = stateFile || statePath();
  const current = now === null ? Date.now() / 1000 : now;
  const state = loadState(stateFileResolved);
  const result = { refreshed: [], failed: [] };

  let initial;
  try {
    initial = loadJson(configFile);
  } catch {
    return result;
  }

  let configs = null;
  for (const snapshot of initial.config?.providerConfigRules?.providerRules || []) {
    if (!isRefreshable(snapshot)) continue;
    const pid = snapshot.providerId;
    const fp = fingerprint(snapshot);
    const previous = state.providers[pid] || {};
    if (previous.fingerprint === fp) {
      if (previous.status === 'ok') {
        if (configs === null) configs = loadBuiltinConfigs();
        if (catalogIsSynced(initial, snapshot, previous, configs)) continue;
      } else if ((previous.retryAt || 0) > current) {
        continue;
      }
    }

    const api = snapshot.config.api;
    const protocol = api.type === 'anthropic-messages' ? 'anthropic' : 'openai';
    let discovery;
    try {
      discovery = await relay.discoverModels(api.baseUrl, snapshot.config.access.apiKey, protocol, 20, false);
    } catch {
      discovery = { ids: [], levels: null };
    }
    if (!discovery.ids.length) {
      state.providers[pid] = { fingerprint: fp, status: 'failed', retryAt: current + RETRY_SECONDS };
      result.failed.push(pid);
      writeState(stateFileResolved, state);
      continue;
    }

    try {
      const latestBytes = fs.readFileSync(configFile);
      const latest = JSON.parse(latestBytes.toString('utf8'));
      const rule = (latest.config?.providerConfigRules?.providerRules || [])
        .find((entry) => entry.providerId === pid);
      if (!rule || !isRefreshable(rule) || fingerprint(rule) !== fp) continue;
      const enabled = relay.syncProviderModelRules(latest, rule, discovery.ids, discovery.levels);
      const hash = relay.hashFile(configFile);
      const written = relay.syncTemplateConfig(latest, rule, configFile, discovery.ids,
        discovery.levels, enabled, hash);
      if (written.failed && written.failed.length) throw new Error('some runtime templates could not be updated');
    } catch {
      state.providers[pid] = { fingerprint: fp, status: 'failed', retryAt: current + RETRY_SECONDS };
      result.failed.push(pid);
      writeState(stateFileResolved, state);
      continue;
    }

    state.providers[pid] = {
      fingerprint: fp, status: 'ok', modelCount: discovery.ids.length, retryAt: 0,
    };
    result.refreshed.push(pid);
    writeState(stateFileResolved, state);
    configs = null;
  }
  return result;
}

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function acquireSingletonLock(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try {
    const existing = Number(fs.readFileSync(file, 'utf8').trim());
    if (existing && existing !== process.pid && isProcessAlive(existing)) return null;
  } catch {
    /* ignore */
  }
  fs.writeFileSync(file, String(process.pid), 'utf8');
  return file;
}

function zcodeIsRunning() {
  if (process.platform !== 'win32') return true;
  try {
    const output = execFileSync('tasklist', ['/FI', 'IMAGENAME eq ZCode.exe', '/NH'],
      { encoding: 'utf8', windowsHide: true });
    return output.includes('ZCode.exe');
  } catch {
    return false;
  }
}

function pluginIsEnabled() {
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.zcode', 'cli', 'config.json'), 'utf8'));
    return cfg.plugins?.enabledPlugins?.['relay-models@relay-models-market'] !== false;
  } catch {
    return true;
  }
}

async function watch(configPath, stateFile) {
  const lock = acquireSingletonLock(`${stateFile}.lock`);
  if (!lock) return 0;
  let nextAppCheck = 0;
  for (;;) {
    try {
      await refreshChangedProviders(configPath, stateFile);
    } catch {
      /* keep watching */
    }
    const stamp = Date.now() / 1000;
    if (process.platform === 'win32' && stamp >= nextAppCheck) {
      if (!zcodeIsRunning() || !pluginIsEnabled()) return 0;
      nextAppCheck = stamp + APP_CHECK_SECONDS;
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_SECONDS * 1000));
  }
}

function start(configPath, stateFile) {
  const args = [__filename, '--watch', '--config', configPath, '--state', stateFile];
  const child = spawn(process.execPath, args, {
    stdio: 'ignore',
    detached: true,
    windowsHide: true,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  });
  child.unref();
  return 0;
}

function parse(argv) {
  const args = {};
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--watch') args.watch = true;
    else if (argv[index] === '--start') args.start = true;
    else if (argv[index] === '--config') args.config = argv[++index];
    else if (argv[index] === '--state') args.state = argv[++index];
  }
  return args;
}

async function main() {
  const args = parse(process.argv.slice(2));
  const configPath = args.config || DEFAULT_CONFIG;
  const stateFile = args.state || statePath();
  if (args.watch) process.exitCode = await watch(configPath, stateFile);
  else if (args.start) process.exitCode = start(configPath, stateFile);
  else process.stderr.write('用法: provider_watcher.js --start | --watch [--config PATH] [--state PATH]\n');
}

if (require.main === module) {
  main().catch(() => { process.exitCode = 1; });
}

module.exports = { refreshChangedProviders, fingerprint, isRefreshable, needsEnrichment };