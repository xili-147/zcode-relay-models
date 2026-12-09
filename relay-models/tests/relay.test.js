#!/usr/bin/env node
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const ROOT = path.resolve(__dirname, '..');
const SCRIPTS = path.join(ROOT, 'scripts');
const cli = require(path.join(SCRIPTS, 'relay_cli.js'));
const watcher = require(path.join(SCRIPTS, 'provider_watcher.js'));

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'relay-test-'));
}

function startServer(handler) {
  const server = http.createServer(handler);
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, base: `http://127.0.0.1:${server.address().port}` });
    });
  });
}

function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf8');
}

function emptyConfig() {
  return {
    schemaVersion: 1,
    config: {
      providerOrder: [],
      providerConfigRules: { providerRules: [] },
      modelConfigRules: { providerModelRules: [], manualProviderModelRules: [] },
    },
  };
}

function emptyBuiltin() {
  return {
    schemaVersion: 1,
    revision: 0,
    config: {
      providerConfigRules: { templateRules: [], providerRules: [] },
      modelConfigRules: {
        modelRules: [], modelApiRules: [], providerSiteRules: [],
        templateModelRules: [], builtinProviderModelRules: [],
      },
    },
  };
}

async function withBuiltinDir(dir, fn) {
  const previous = process.env.RELAY_BUILTIN_DIR;
  process.env.RELAY_BUILTIN_DIR = dir;
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete process.env.RELAY_BUILTIN_DIR;
    else process.env.RELAY_BUILTIN_DIR = previous;
  }
}

test('parse model list and explicit reasoning levels', () => {
  const payload = {
    data: [
      { id: 'reasoning-a', reasoning_levels: ['low', 'high'] },
      { id: 'reasoning-b', reasoning_levels: ['low', 'medium', 'high'] },
      { id: 'plain-c' },
    ],
  };
  const parsed = cli.parseModelCatalog(payload);
  assert.deepEqual(parsed.ids, ['reasoning-a', 'reasoning-b', 'plain-c']);
  assert.equal(parsed.levels, null);
  const common = cli.parseReasoningLevels({
    data: [
      { id: 'a', reasoning_levels: ['low', 'high'] },
      { id: 'b', thinkingLevels: ['low', 'high', 'max'] },
    ],
  });
  assert.deepEqual(common, ['low', 'high']);
});

test('protocol fallback: Bearer 401 then x-api-key', async () => {
  const seen = [];
  const { server, base } = await startServer((req, res) => {
    seen.push({ auth: req.headers.authorization || '', key: req.headers['x-api-key'] || '' });
    if (req.headers.authorization) {
      res.writeHead(401).end('{}');
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' })
      .end(JSON.stringify({ data: [{ id: 'claude-x' }] }));
  });
  try {
    const result = await cli.discoverModels(base, 'secret', 'openai-chat-completions', 5, false);
    assert.deepEqual(result.ids, ['claude-x']);
    assert.equal(result.protocol, 'anthropic');
    assert.ok(seen.some((entry) => entry.key === 'secret'));
  } finally {
    server.close();
  }
});

test('builtin knowledge fills image/pdf/reasoning', () => {
  const config = cli.effectiveModelConfig('openai-chat-completions', 'gpt-5.6-sol', null);
  assert.equal(config.properties.inputFormat.supportsImage, true);
  assert.equal(config.properties.inputFormat.supportsPdf, true);
  assert.ok(config.optionSpecs.reasoningLevel.values.includes('high'));
  assert.match(config.optionSpecs.reasoningLevel.map, /reasoning/);

  const claude = cli.effectiveModelConfig('anthropic-messages', 'claude-opus-5', null);
  assert.equal(claude.properties.inputFormat.supportsImage, true);
  assert.match(claude.optionSpecs.reasoningLevel.map, /output_config/);
});

test('unknown model gets complete inputFormat and the generic on/off level with a map', () => {
  const config = cli.effectiveModelConfig('openai-chat-completions', 'totally-unknown-model', null);
  assert.deepEqual(config.properties.inputFormat, {
    supportsText: true, supportsImage: false, supportsVideo: false,
    supportsAudio: false, supportsPdf: false,
  });
  assert.deepEqual(config.properties.outputFormat, { supportsText: true });
  assert.deepEqual(config.optionSpecs.reasoningLevel.values, ['disabled', 'enabled']);
  assert.match(config.optionSpecs.reasoningLevel.map, /reasoning_effort/);
});

test('specific model rules win over the generic fallback', () => {
  const config = cli.effectiveModelConfig('openai-chat-completions', 'gpt-5.6-sol', null);
  assert.ok(config.optionSpecs.reasoningLevel.values.includes('xhigh'));
  assert.ok(!(config.optionSpecs.reasoningLevel.values.length === 2
    && config.optionSpecs.reasoningLevel.values.includes('enabled')));
});

test('remote explicit levels override builtin and keep the map', () => {
  const config = cli.effectiveModelConfig('openai-responses', 'gpt-5.6-luna', ['low', 'max']);
  assert.deepEqual(config.optionSpecs.reasoningLevel.values, ['low', 'max']);
  assert.match(config.optionSpecs.reasoningLevel.map, /effort/);
});

test('template write: models, capabilities, reasoning, site rules', async () => {
  const dir = tempDir();
  const builtinPath = path.join(dir, 'zcode-builtin.json');
  const cfgPath = path.join(dir, 'provider_config.json');
  writeJson(builtinPath, emptyBuiltin());
  const cfg = emptyConfig();
  const rule = {
    providerId: 'new-provider',
    providerName: 'Relay',
    config: {
      group: 'standard-personal',
      access: { type: 'api-key', apiKey: 'k' },
      api: { type: 'openai-chat-completions', baseUrl: 'https://relay.example.com/v1' },
      modelOrder: [], personalModelIds: [],
    },
  };
  cfg.config.providerConfigRules.providerRules.push(rule);
  cfg.config.providerOrder.push('new-provider');
  writeJson(cfgPath, cfg);

  let templateId;
  await withBuiltinDir(builtinPath, () => {
    const models = ['gpt-5.6-sol', 'plain-model-x'];
    const enabled = cli.syncProviderModelRules(cfg, rule, models, null);
    assert.deepEqual(enabled, []);
    const result = cli.syncTemplateConfig(cfg, rule, cfgPath, models, null, enabled);
    assert.equal(result.failed.length, 0);
    templateId = result.tid;
  });

  const builtin = JSON.parse(fs.readFileSync(builtinPath, 'utf8'));
  const template = builtin.config.providerConfigRules.templateRules
    .find((entry) => entry.templateId === templateId);
  assert.ok(templateId.startsWith('relay-relay-example-com-'));
  assert.deepEqual(template.config.builtinModelIds, ['gpt-5.6-sol', 'plain-model-x']);
  const rules = builtin.config.modelConfigRules.templateModelRules
    .filter((entry) => entry.templateId === template.templateId);
  const gpt = rules.find((entry) => entry.modelId === 'gpt-5.6-sol');
  assert.equal(gpt.config.properties.inputFormat.supportsPdf, true);
  assert.ok(gpt.config.optionSpecs.reasoningLevel.values.length > 0);
  const site = builtin.config.modelConfigRules.providerSiteRules
    .filter((entry) => entry.baseUrlMatch.includes('relay\\.example\\.com'));
  assert.equal(site.length, 1);
  assert.equal(site[0].apiTypeMatch, 'openai-chat-completions');
  assert.equal(site[0].config.properties.inputFormat.supportsPdf, true);
  assert.ok(site[0].config.optionSpecs.reasoningLevel.values.includes('high'));
});

test('repeated sync does not pile up site rules', async () => {
  const dir = tempDir();
  const builtinPath = path.join(dir, 'zcode-builtin.json');
  const cfgPath = path.join(dir, 'provider_config.json');
  writeJson(builtinPath, emptyBuiltin());
  const cfg = emptyConfig();
  const rule = {
    providerId: 'new-provider',
    providerName: 'Relay',
    config: {
      group: 'standard-personal',
      access: { type: 'api-key', apiKey: 'k' },
      api: { type: 'anthropic-messages', baseUrl: 'https://relay.example.com' },
      modelOrder: ['claude-opus-5'], personalModelIds: ['claude-opus-5'],
    },
  };
  cfg.config.providerConfigRules.providerRules.push(rule);
  writeJson(cfgPath, cfg);

  await withBuiltinDir(builtinPath, () => {
    for (let i = 0; i < 3; i += 1) {
      const models = ['claude-opus-5', 'claude-sonnet-5'];
      const enabled = cli.syncProviderModelRules(cfg, rule, models, null);
      cli.syncTemplateConfig(cfg, rule, cfgPath, models, null, enabled);
    }
  });

  const builtin = JSON.parse(fs.readFileSync(builtinPath, 'utf8'));
  assert.equal(builtin.config.modelConfigRules.providerSiteRules.length, 1);
});

test('watcher: old template without capabilities needs enrichment', async () => {
  const dir = tempDir();
  const builtinPath = path.join(dir, 'zcode-builtin.json');
  const builtin = emptyBuiltin();
  builtin.config.providerConfigRules.templateRules.push({
    templateId: 'relay-old', config: { builtinModelIds: ['gpt-5.6-sol'] },
  });
  builtin.config.modelConfigRules.templateModelRules.push({
    templateId: 'relay-old', modelId: 'gpt-5.6-sol', config: { enabled: true },
  });
  writeJson(builtinPath, builtin);
  await withBuiltinDir(builtinPath, () => {
    const rule = {
      providerId: 'p', templateId: 'relay-old',
      config: { modelOrder: ['gpt-5.6-sol'], personalModelIds: ['gpt-5.6-sol'] },
    };
    assert.equal(watcher.needsEnrichment(rule, [{ file: builtinPath, data: builtin }]), true);
  });
});

test('watcher: complete capabilities are not refreshed again', async () => {
  const dir = tempDir();
  const builtinPath = path.join(dir, 'zcode-builtin.json');
  const builtin = emptyBuiltin();
  builtin.config.providerConfigRules.templateRules.push({
    templateId: 'relay-new', config: { builtinModelIds: ['gpt-5.6-sol'] },
  });
  builtin.config.modelConfigRules.templateModelRules.push({
    templateId: 'relay-new',
    modelId: 'gpt-5.6-sol',
    config: cli.effectiveModelConfig('openai-chat-completions', 'gpt-5.6-sol', null),
  });
  writeJson(builtinPath, builtin);
  await withBuiltinDir(builtinPath, () => {
    const rule = {
      providerId: 'p', templateId: 'relay-new',
      config: { modelOrder: ['gpt-5.6-sol'], personalModelIds: ['gpt-5.6-sol'] },
    };
    assert.equal(watcher.needsEnrichment(rule, [{ file: builtinPath, data: builtin }]), false);
  });
});

test('watcher refresh: same credentials but missing capabilities', async () => {
  const dir = tempDir();
  const builtinPath = path.join(dir, 'zcode-builtin.json');
  const cfgPath = path.join(dir, 'provider_config.json');
  const statePath = path.join(dir, 'state.json');
  let requests = 0;
  const { server, base } = await startServer((req, res) => {
    requests += 1;
    res.writeHead(200, { 'content-type': 'application/json' })
      .end(JSON.stringify({ data: [{ id: 'glm-5.3-flash' }] }));
  });
  try {
    const builtin = emptyBuiltin();
    builtin.config.providerConfigRules.templateRules.push({
      templateId: 'relay-site', config: { builtinModelIds: ['glm-5.3-flash'] },
    });
    builtin.config.modelConfigRules.templateModelRules.push({
      templateId: 'relay-site', modelId: 'glm-5.3-flash', config: { enabled: true },
    });
    writeJson(builtinPath, builtin);

    const cfg = emptyConfig();
    cfg.config.providerConfigRules.providerRules.push({
      providerId: 'new-provider', templateId: 'relay-site', providerName: 'Relay',
      config: {
        group: 'standard-personal', access: { type: 'api-key', apiKey: 'k' },
        api: { type: 'openai-chat-completions', baseUrl: base },
        modelOrder: ['glm-5.3-flash'], personalModelIds: ['glm-5.3-flash'],
      },
    });
    cfg.config.providerOrder.push('new-provider');
    writeJson(cfgPath, cfg);
    writeJson(statePath, {
      providers: {
        'new-provider': {
          fingerprint: watcher.fingerprint(cfg.config.providerConfigRules.providerRules[0]),
          status: 'ok', retryAt: 0,
        },
      },
    });

    await withBuiltinDir(builtinPath, () => watcher.refreshChangedProviders(cfgPath, statePath));
    assert.ok(requests > 0);
    const written = JSON.parse(fs.readFileSync(builtinPath, 'utf8'));
    const entry = written.config.modelConfigRules.templateModelRules
      .find((row) => row.modelId === 'glm-5.3-flash'
        && row.config.properties && row.config.optionSpecs);
    assert.equal(entry.config.properties.inputFormat.supportsImage, true);
    assert.equal(entry.config.properties.inputFormat.supportsPdf, true);
    assert.ok(entry.config.optionSpecs.reasoningLevel.map.length > 0);
  } finally {
    server.close();
  }
});

test('manifest, hooks and command do not depend on python', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, '.zcode-plugin', 'plugin.json'), 'utf8'));
  assert.equal(manifest.hooks, './hooks/session.json');
  const hooks = JSON.parse(fs.readFileSync(path.join(ROOT, 'hooks', 'session.json'), 'utf8'));
  const command = hooks.hooks.SessionStart[0].hooks[0].command;
  assert.match(command, /run-node\.cmd/);
  assert.doesNotMatch(command, /\bpython\b/);
  assert.ok(fs.existsSync(path.join(ROOT, 'scripts', 'relay_cli.js')));
  assert.ok(fs.existsSync(path.join(ROOT, 'scripts', 'provider_watcher.js')));
  assert.ok(fs.existsSync(path.join(ROOT, 'hooks', 'run-node.cmd')));
  const doc = fs.readFileSync(path.join(ROOT, 'commands', 'relay.md'), 'utf8');
  assert.doesNotMatch(doc, /\bpython\b/);
  assert.match(doc, /relay_cli\.js/);
});
test('refresh never overwrites user-tuned capabilities or levels', async () => {
  const dir = tempDir();
  const builtinPath = path.join(dir, 'zcode-builtin.json');
  const cfgPath = path.join(dir, 'provider_config.json');
  writeJson(builtinPath, emptyBuiltin());
  const cfg = emptyConfig();
  const rule = {
    providerId: 'local-provider',
    providerName: 'Local',
    config: {
      group: 'standard-personal',
      access: { type: 'api-key', apiKey: 'k' },
      api: { type: 'anthropic-messages', baseUrl: 'https://local.example.com/v1' },
      modelOrder: ['muse-spark'], personalModelIds: ['muse-spark'],
    },
  };
  cfg.config.providerConfigRules.providerRules.push(rule);
  cfg.config.modelConfigRules.providerModelRules.push({
    providerId: 'local-provider',
    modelId: 'muse-spark',
    config: {
      enabled: true,
      optionSpecs: { reasoningLevel: { values: ['disabled', 'enabled', 'high', 'max'] } },
    },
  });
  writeJson(cfgPath, cfg);

  await withBuiltinDir(builtinPath, () => {
    cli.syncProviderModelRules(cfg, rule, ['muse-spark'], null);
    cli.syncTemplateConfig(cfg, rule, cfgPath, ['muse-spark'], null, ['muse-spark']);
  });

  const saved = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  const entry = saved.config.modelConfigRules.providerModelRules
    .find((row) => row.modelId === 'muse-spark');
  assert.deepEqual(entry.config.optionSpecs.reasoningLevel.values,
    ['disabled', 'enabled', 'high', 'max']);

  // 模板首次写入会采用知识库能力；用户手调档位只保留在 provider_config.json 中，
  // 之后的刷新不会把已保存的档位改成远端空能力。
  const builtin = JSON.parse(fs.readFileSync(builtinPath, 'utf8'));
  const tplEntry = builtin.config.modelConfigRules.templateModelRules
    .find((row) => row.modelId === 'muse-spark');
  assert.ok(tplEntry.config.properties.inputFormat);
  assert.deepEqual(tplEntry.config.optionSpecs.reasoningLevel.values,
    ['disabled', 'enabled', 'high', 'max']);

  cli.syncProviderModelRules(cfg, rule, ['muse-spark'], null);
  cli.syncTemplateConfig(cfg, rule, cfgPath, ['muse-spark'], null, ['muse-spark']);
  const savedAgain = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  const entryAgain = savedAgain.config.modelConfigRules.providerModelRules
    .find((row) => row.modelId === 'muse-spark');
  assert.deepEqual(entryAgain.config.optionSpecs.reasoningLevel.values,
    ['disabled', 'enabled', 'high', 'max']);
});
test('same base URL in two providers gets isolated templates', async () => {
  const dir = tempDir();
  const builtinPath = path.join(dir, 'zcode-builtin.json');
  const cfgPath = path.join(dir, 'provider_config.json');
  writeJson(builtinPath, emptyBuiltin());
  const cfg = emptyConfig();
  writeJson(cfgPath, cfg);
  const makeRule = (pid, models) => ({
    providerId: pid,
    providerName: pid,
    config: {
      group: 'standard-personal',
      access: { type: 'api-key', apiKey: pid },
      api: { type: 'openai-chat-completions', baseUrl: 'http://127.0.0.1:4001/v1' },
      modelOrder: models,
      personalModelIds: models,
    },
  });
  const first = makeRule('apifandai', ['glm-5.3', 'glm-5.3-flash']);
  const second = makeRule('muse-proxy', ['muse-spark']);
  cfg.config.providerConfigRules.providerRules.push(first, second);

  let tids;
  await withBuiltinDir(builtinPath, () => {
    tids = [first, second].map((rule) => {
      const enabled = cli.syncProviderModelRules(cfg, rule, rule.config.modelOrder, null);
      return cli.syncTemplateConfig(cfg, rule, cfgPath, rule.config.modelOrder, null, enabled).tid;
    });
  });
  assert.notEqual(tids[0], tids[1]);

  const builtin = JSON.parse(fs.readFileSync(builtinPath, 'utf8'));
  for (const [index, tid] of tids.entries()) {
    const rule = [first, second][index];
    const rows = builtin.config.modelConfigRules.templateModelRules
      .filter((row) => row.templateId === tid);
    assert.deepEqual(rows.map((row) => row.modelId).sort(), [...rule.config.modelOrder].sort());
    for (const row of rows) {
      assert.ok(row.config.properties.inputFormat);
      if (row.modelId === 'glm-5.3-flash') {
        assert.ok(row.config.optionSpecs.reasoningLevel.map.length > 0);
      }
    }
  }
});
test('placeholder ["disabled"] from old watcher is repaired from the knowledge base', async () => {
  const dir = tempDir();
  const builtinPath = path.join(dir, 'zcode-builtin.json');
  const cfgPath = path.join(dir, 'provider_config.json');
  writeJson(builtinPath, emptyBuiltin());
  const cfg = emptyConfig();
  const rule = {
    providerId: 'apifandai',
    providerName: 'APIfandai',
    config: {
      group: 'standard-personal',
      access: { type: 'api-key', apiKey: 'k' },
      api: { type: 'openai-chat-completions', baseUrl: 'https://relay.example.com/v1' },
      modelOrder: ['glm-5.3', 'kimi-k3.1-pro'], personalModelIds: ['glm-5.3', 'kimi-k3.1-pro'],
    },
  };
  cfg.config.providerConfigRules.providerRules.push(rule);
  for (const modelId of ['glm-5.3', 'kimi-k3.1-pro']) {
    cfg.config.modelConfigRules.providerModelRules.push({
      providerId: 'apifandai',
      modelId,
      config: { enabled: true, optionSpecs: { reasoningLevel: { values: ['disabled'] } } },
    });
  }
  writeJson(cfgPath, cfg);

  await withBuiltinDir(builtinPath, () => {
    const enabled = cli.syncProviderModelRules(cfg, rule, ['glm-5.3', 'kimi-k3.1-pro'], null);
    cli.syncTemplateConfig(cfg, rule, cfgPath, ['glm-5.3', 'kimi-k3.1-pro'], null, enabled);
  });

  for (const modelId of ['glm-5.3', 'kimi-k3.1-pro']) {
    const knowledge = cli.knowledgeFor('openai-chat-completions', modelId);
    const entry = cfg.config.modelConfigRules.providerModelRules
      .find((row) => row.modelId === modelId);
    assert.deepEqual(entry.config.optionSpecs.reasoningLevel.values,
      knowledge.optionSpecs.reasoningLevel.values);
    assert.ok(entry.config.optionSpecs.reasoningLevel.map.length > 0);
  }
});
test('new-generation models only marked on/off get the full effort ladder', () => {
  for (const modelId of ['gpt-6.1-sol', 'gpt-6-sol']) {
    const config = cli.effectiveModelConfig('openai-chat-completions', modelId, null);
    const level = config.optionSpecs?.reasoningLevel;
    assert.ok(level, modelId + ' has levels');
    assert.deepEqual(level.values, ['disabled', 'low', 'medium', 'high', 'xhigh', 'max'], modelId);
    assert.match(level.map, /reasoning_effort|reasoning/, modelId);
  }
  // 知识库已有具体档位的模型保持原样（不扩成 disabled、不丢自己的档位）
  const kimi = cli.effectiveModelConfig('openai-chat-completions', 'kimi-k3.1-pro', null);
  assert.deepEqual(kimi.optionSpecs.reasoningLevel.values, ['low', 'high', 'max']);
  assert.match(kimi.optionSpecs.reasoningLevel.map, /reasoning/);
  // 已有具体档位的模型保持知识库给的档位
  const astra = cli.effectiveModelConfig('openai-chat-completions', 'gpt-6-astra', null);
  assert.deepEqual(astra.optionSpecs.reasoningLevel.values, ['low', 'medium', 'high', 'xhigh', 'max']);
  // 图像模型保持 on/off，不硬塞 reasoning_effort
  const image = cli.effectiveModelConfig('openai-chat-completions', 'gpt-image-2', null);
  assert.deepEqual(image.optionSpecs.reasoningLevel.values, ['disabled', 'enabled']);
});
test('remote on/off levels do not downgrade a known full effort ladder', () => {
  const full = cli.effectiveModelConfig('openai-chat-completions', 'gpt-6.1-sol', ['disabled', 'enabled']);
  assert.deepEqual(full.optionSpecs.reasoningLevel.values,
    ['disabled', 'low', 'medium', 'high', 'xhigh', 'max']);
  const normal = cli.effectiveModelConfig('openai-chat-completions', 'gpt-6.1-sol', ['low', 'max']);
  assert.deepEqual(normal.optionSpecs.reasoningLevel.values, ['low', 'max']);
  const unknown = cli.effectiveModelConfig('openai-chat-completions', 'some-unknown', ['disabled', 'enabled']);
  assert.deepEqual(unknown.optionSpecs.reasoningLevel.values, ['disabled', 'enabled']);
});
test('existing on/off placeholder template rows are upgraded in place', async () => {
  const dir = tempDir();
  const builtinPath = path.join(dir, 'zcode-builtin.json');
  const cfgPath = path.join(dir, 'provider_config.json');
  const builtin = emptyBuiltin();
  builtin.config.providerConfigRules.templateRules.push({
    templateId: 'relay-x', config: { builtinModelIds: ['gpt-6.1-sol'] },
  });
  builtin.config.modelConfigRules.templateModelRules.push({
    templateId: 'relay-x', modelId: 'gpt-6.1-sol',
    config: { enabled: true, optionSpecs: { reasoningLevel: { values: ['disabled', 'enabled'] } } },
  });
  writeJson(builtinPath, builtin);
  const cfg = emptyConfig();
  const rule = {
    providerId: 'p', templateId: 'relay-x', providerName: 'Relay',
    config: {
      group: 'standard-personal', access: { type: 'api-key', apiKey: 'k' },
      api: { type: 'openai-chat-completions', baseUrl: 'https://x.example.com/v1' },
      modelOrder: ['gpt-6.1-sol'], personalModelIds: ['gpt-6.1-sol'],
    },
  };
  cfg.config.providerConfigRules.providerRules.push(rule);
  writeJson(cfgPath, cfg);

  await withBuiltinDir(builtinPath, () => {
    const enabled = cli.syncProviderModelRules(cfg, rule, ['gpt-6.1-sol'], null);
    cli.syncTemplateConfig(cfg, rule, cfgPath, ['gpt-6.1-sol'], null, enabled);
  });
  const written = JSON.parse(fs.readFileSync(builtinPath, 'utf8'));
  const row = written.config.modelConfigRules.templateModelRules
    .find((x) => x.templateId === rule.templateId && x.modelId === 'gpt-6.1-sol');
  assert.deepEqual(row.config.optionSpecs.reasoningLevel.values,
    ['disabled', 'low', 'medium', 'high', 'xhigh', 'max']);
});