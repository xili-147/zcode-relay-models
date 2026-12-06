#!/usr/bin/env node
'use strict';
/**
 * relay_core.js - ZCode 中转站模型自动检索核心（零第三方依赖，Node 18+）。
 *
 * 与旧版 Python 实现的差异：
 *  - 不再依赖系统 Python，ZCode 自带的 Electron/Node 运行时即可执行；
 *  - 除远端 /models 的显式能力外，还会用 ZCode 内置规则库（modelRules /
 *    modelApiRules，与内置 ccs/dsh 供应商同源）补齐模型能力与推理档位；
 *  - 写入 inputFormat，面板的 文本/图像/视频/音频/PDF 开关才会可用。
 */
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const https = require('node:https');
const crypto = require('node:crypto');

const DEFAULT_CONFIG = path.join(os.homedir(), '.zcode', 'v2', 'provider_config.json');

const REASONING_PRESETS = {
  gpt: ['disabled', 'low', 'high', 'max'],
  gemini: ['disabled', 'low', 'medium', 'high', 'xhigh', 'max'],
  full: ['disabled', 'low', 'medium', 'high', 'xhigh', 'max'],
};

function fallbackMap(apiType) {
  if (apiType === 'anthropic-messages') {
    return 'reasoningLevel == "disabled"\n  ? {\n      "thinking": {\n        "type": "disabled"\n      }\n    }\n  : {\n      "thinking": {\n        "type": "adaptive"\n      },\n      "output_config": {\n        "effort": reasoningLevel == "enabled" ? "high" : reasoningLevel\n      }\n    }';
  }
  if (apiType === 'openai-responses') {
    return '{\n  "reasoning": {\n    "effort": reasoningLevel == "disabled" ? "none" : reasoningLevel == "enabled" ? "high" : reasoningLevel\n  }\n}';
  }
  return '{\n  "thinking": {\n    "type": reasoningLevel == "disabled" || reasoningLevel == "none" ? "disabled" : "enabled"\n  },\n  "enable_thinking": reasoningLevel != "disabled" && reasoningLevel != "none",\n  "reasoning_effort": reasoningLevel == "disabled" ? "none" : reasoningLevel == "enabled" ? "high" : reasoningLevel,\n  "reasoning": {\n    "effort": reasoningLevel == "disabled" ? "none" : reasoningLevel == "enabled" ? "high" : reasoningLevel\n  }\n}';
}

const INPUT_KEYS = ['supportsText', 'supportsImage', 'supportsVideo', 'supportsAudio', 'supportsPdf'];
const PROPERTY_KEYS = [
  'contextWindow', 'requiresMfjsToolSchema', 'supportsToolCall',
  'supportsJsonSchemaOutput', 'supportsNativeWebSearch',
  'supportsMidConversationSystem', 'inputFormat', 'outputFormat',
];

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function deepOverlay(base, patch) {
  if (!isPlainObject(base) || !isPlainObject(patch)) return clone(patch);
  const out = clone(base);
  for (const [key, value] of Object.entries(patch)) {
    out[key] = key in out ? deepOverlay(out[key], value) : clone(value);
  }
  return out;
}

function clone(value) {
  if (Array.isArray(value)) return value.map(clone);
  if (isPlainObject(value)) {
    const out = {};
    for (const [key, item] of Object.entries(value)) out[key] = clone(item);
    return out;
  }
  return value;
}

function normalizeBase(url) {
  let value = String(url || '').trim().replace(/\/+$/, '');
  if (value && !/^https?:\/\//i.test(value)) value = 'https://' + value;
  return value;
}

function providerNameFromUrl(url) {
  try {
    return new URL(normalizeBase(url)).hostname || 'relay';
  } catch {
    return normalizeBase(url).replace(/^https?:\/\//, '').split('/')[0] || 'relay';
  }
}

function loadJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function backup(file) {
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  let target = path.join(path.dirname(file), `${path.basename(file)}.bak-relay-${stamp}`);
  let suffix = 1;
  while (fs.existsSync(target)) {
    target = path.join(path.dirname(file), `${path.basename(file)}.bak-relay-${stamp}-${suffix}`);
    suffix += 1;
  }
  fs.copyFileSync(file, target);
  return target;
}

function saveJson(file, data) {
  const tmp = path.join(path.dirname(file), `${path.basename(file)}.tmp-relay`);
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
}

function builtinJsonPaths() {
  const found = [];
  const push = (candidate) => {
    try {
      const resolved = fs.realpathSync(candidate);
      if (fs.statSync(resolved).isFile() && !found.includes(resolved)) found.push(resolved);
    } catch {
      /* ignore */
    }
  };
  const explicit = (process.env.RELAY_BUILTIN_DIR || '').split(path.delimiter).filter(Boolean);
  const isolate = explicit.length > 0;
  for (const entry of explicit) {
    let stat = null;
    try {
      stat = fs.statSync(entry);
    } catch {
      continue;
    }
    if (stat.isFile()) {
      if (path.basename(entry) === 'zcode-builtin.json') push(entry);
    } else {
      for (const name of safeReaddir(entry)) {
        if (name === 'zcode-builtin.json') push(path.join(entry, name));
      }
    }
  }
  if (isolate) return found.sort();

  const runtimeRoot = path.join(os.homedir(), '.zcode', 'v2', 'runtime', 'provider');
  walkGlob(runtimeRoot, 4, (file) => {
    if (path.basename(file) === 'zcode-builtin.json') push(file);
  });

  const roots = [];
  for (const key of ['RELAY_ZCODE_INSTALL_DIR', 'ZCODE_INSTALL_DIR']) {
    if (process.env[key]) roots.push(process.env[key]);
  }
  const localAppData = process.env.LOCALAPPDATA;
  const programFiles = process.env.PROGRAMFILES;
  const programFilesX86 = process.env['PROGRAMFILES(X86)'];
  const appData = process.env.APPDATA;
  for (const base of [localAppData, programFiles, programFilesX86]) {
    if (!base) continue;
    roots.push(path.join(base, 'ZCode'), path.join(base, 'ZCode Desktop'));
  }
  if (localAppData) roots.push(path.join(localAppData, 'Programs'));
  if (appData) roots.push(path.join(path.dirname(appData), 'Programs'));

  for (const root of roots) {
    if (!root || !fs.existsSync(root)) continue;
    push(path.join(root, 'resources', 'config', 'provider', 'zcode-builtin.json'));
    walkGlob(root, 5, (file) => {
      if (file.endsWith('resources/config/provider/zcode-builtin.json')
          || file.endsWith('resources\\config\\provider\\zcode-builtin.json')) {
        push(file);
      }
    });
  }
  return found.sort();
}

/** 内置知识库只读来源：runtime 缓存 + 安装目录，不受 RELAY_BUILTIN_DIR 隔离影响。 */
function builtinKnowledgePaths() {
  const found = new Set();
  const add = (candidate) => {
    try {
      const resolved = fs.realpathSync(candidate);
      if (fs.statSync(resolved).isFile()) found.add(resolved);
    } catch {
      /* ignore */
    }
  };
  for (const entry of (process.env.RELAY_BUILTIN_DIR || '').split(path.delimiter).filter(Boolean)) {
    try {
      if (fs.statSync(entry).isFile() && path.basename(entry) === 'zcode-builtin.json') add(entry);
      else for (const name of safeReaddir(entry)) if (name === 'zcode-builtin.json') add(path.join(entry, name));
    } catch {
      /* ignore */
    }
  }
  const runtimeRoot = path.join(os.homedir(), '.zcode', 'v2', 'runtime', 'provider');
  walkGlob(runtimeRoot, 4, (file) => {
    if (path.basename(file) === 'zcode-builtin.json') add(file);
  });
  const roots = [];
  for (const key of ['ZCODE_INSTALL_DIR', 'RELAY_ZCODE_INSTALL_DIR']) {
    if (process.env[key]) roots.push(process.env[key]);
  }
  for (const base of [process.env.LOCALAPPDATA, process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)']]) {
    if (!base) continue;
    roots.push(path.join(base, 'ZCode'), path.join(base, 'ZCode Desktop'));
  }
  if (process.env.LOCALAPPDATA) roots.push(path.join(process.env.LOCALAPPDATA, 'Programs'));
  if (process.env.APPDATA) roots.push(path.join(path.dirname(process.env.APPDATA), 'Programs'));
  for (const root of roots) {
    if (!root || !fs.existsSync(root)) continue;
    add(path.join(root, 'resources', 'config', 'provider', 'zcode-builtin.json'));
    walkGlob(root, 5, (file) => {
      if (path.basename(file) === 'zcode-builtin.json') add(file);
    });
  }
  return [...found].sort();
}

function safeReaddir(dir) {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

function walkGlob(root, depth, onFile) {
  if (!root || depth < 0) return;
  let entries = [];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) {
      walkGlob(full, depth - 1, onFile);
    } else if (entry.isFile()) {
      onFile(full);
    }
  }
}

module.exports = {
  DEFAULT_CONFIG,
  REASONING_PRESETS,
  fallbackMap,
  INPUT_KEYS,
  PROPERTY_KEYS,
  isPlainObject,
  deepOverlay,
  clone,
  normalizeBase,
  providerNameFromUrl,
  loadJson,
  backup,
  saveJson,
  builtinJsonPaths,
  builtinKnowledgePaths,
};