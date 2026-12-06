---
name: relay-models
description: 添加或更新 ZCode 中转站/OpenAI 兼容/Anthropic 兼容供应商时自动拉取模型列表,写入 provider_config.json 并同步为面板原生模板(像 dsh/ccs 一样在模型设置里直接勾选),同时自动补齐思考强度与输入类型(文本/图像/视频/音频/PDF)。普通新增只需 URL + Key;触发词:中转站、供应商、加模型、模型列表、自动检索、思考强度、输入类型、面板、勾选、relay、provider、models。
---

# relay-models:中转站模型自动检索与供应商配置

目标:让"添加中转站供应商"像内置 dsh/ccs 一样 —— 模型列表直接在"模型设置"面板里勾选,思考强度和输入类型自动带好。

## 脚本

`scripts/relay_cli.js`(Node 内置模块,零第三方依赖;不需要 Python),位于本插件根目录。根目录 = 环境变量 `ZCODE_PLUGIN_ROOT`(回退 `CLAUDE_PLUGIN_ROOT`);都为空时用:

```bash
ROOT=$(dirname "$(find "$HOME/.zcode/cli/plugins/cache" -type f -name relay_cli.js 2>/dev/null | tail -1)/..")
```

没有系统 `node` 时,用插件自带启动器:`"$ROOT/hooks/run-node.cmd" "$ROOT/scripts/relay_cli.js"`;它会用 ZCode 自带的 Electron/Node 运行时。

配置文件默认 `~/.zcode/v2/provider_config.json`,所有写入前自动生成 `.bak-relay-时间戳` 备份,写入为原子替换。

## 子命令

```bash
node "$ROOT/scripts/relay_cli.js" providers --json

node "$ROOT/scripts/relay_cli.js" models --url https://relay.example.com/v1 --key sk-xxx [--filter 正则] [--insecure] [--json]

node "$ROOT/scripts/relay_cli.js" add --name 显示名 --url https://relay.example.com/v1 \
  --key sk-xxx --api-type openai-chat-completions \
  [--models "m1,m2"] [--reasoning gpt] [--position top]

node "$ROOT/scripts/relay_cli.js" set-models --provider new-provider-7 --models "m1,m2" --prune

node "$ROOT/scripts/relay_cli.js" sync-template --provider new-provider-7 [--models "m1,m2"] [--use-config] [--reasoning gpt|none|逗号列表]

node "$ROOT/scripts/relay_cli.js" test --provider new-provider-7 --model glm-5.3
```

`--reasoning` 取值:`gpt` = disabled/low/high/max;`gemini` = disabled/low/medium/high/xhigh/max;`full` 同 gemini;`none` = 不配 optionSpecs;或逗号自定义列表。显式传入模型时按该参数配置;`add` 或 `sync-template` 留空模型列表时,按"远端声明 → ZCode 内置规则库"补全档位。`--use-config` 不联网,只使用已存模型列表。

## 能力补全规则

1. 远端 `/models` 返回 `reasoning_levels` / `thinkingLevels` / `capabilities` 等字段时,以远端为准;
2. 远端没有声明时,按模型 ID 匹配 ZCode `zcode-builtin.json` 里的 `modelRules` / `modelApiRules`(与内置 ccs/dsh 同源),得到 `inputFormat`(文本/图像/视频/音频/PDF)和推理档位;
3. 只采信具体模型规则,不采信 `.*` 这类空映射的占位规则,避免出现点了没反应的开关;
4. 两者都没有时,至少写完整的 `inputFormat`(只有文本)和 `outputFormat`,保证面板不报"模型配置不完整"。

## sync-template 机制

ZCode 面板的"自动弹列表"来自 `zcode-builtin.json`(runtime 缓存:`~/.zcode/v2/runtime/provider/<平台>/<版本>/endpoint-*/zcode-builtin.json`,或自动探测到的安装目录 `resources/config/provider/zcode-builtin.json`)的静态模板。`sync-template` 做三件事(幂等可反复跑):

1. 在 `templateRules` 追加中转站模板 `templateId = relay-<域名slug>`;
2. 在 `templateModelRules` 写每个模型的启用规则与能力字段(默认关闭,仅供应商已启用的模型为 true);
3. 在 `providerSiteRules` 按 `baseUrlMatch + apiTypeMatch + modelMatch` 写逐模型能力规则,重复执行会先清理旧的同站规则。

同时把供应商的顶层 `templateId` 绑定到模板;每次写入自动备份,`revision` +1。App 更新或云端刷新后列表消失,重跑 `sync-template` 即可恢复;后台监听器也会自动补齐缺少能力字段的旧模板。

## 流程
1. 新增:只向用户索取 Base URL 与 API Key；名称默认按 URL hostname 生成。
2. `add` 留空 `--models` 时自动请求 `/models`，自动探测 OpenAI / Anthropic 协议；失败就停止，不写空供应商。
3. `add` 自动同步模板；重启 ZCode 后，在模型设置面板里直接勾选已发现模型,并可直接看到输入类型与思考档位。
4. `--name`、`--models`、`--reasoning` 是高级覆盖。后台监听原生供应商菜单保存的 URL/API Key 变化并自动刷新;新模型默认关闭,原有开关保留。