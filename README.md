# zcode-relay-models

> ZCode Desktop 插件:给中转站(OpenAI / Anthropic 兼容 API)供应商做**模型自动检索** —— 像 dsh / ccs 内置供应商一样,加模型不用再手抄 ID,思考强度自动配好。

## 解决什么问题

在 ZCode 里添加中转站供应商时,内置供应商(dsh / ccs / Z.ai 等)有现成的模型列表,而自定义中转站要**手动逐个填写模型 ID**,还要自己试思考强度档位。本插件一条 `/relay` 命令:

1. 自动请求中转站的 `/models` 接口拉取全部可用模型;
2. 自动探测 OpenAI / Anthropic 兼容协议并写入供应商配置;
3. 自动同步面板模板，重启后可在模型设置中直接勾选;
4. 写入前自动备份 `provider_config.json`,原子替换,绝不写坏。

> 升级后请在“插件市场”更新到 0.5.2 并完整重启 ZCode；旧版 0.4.x 的 Python 监听进程不会自动退出，若面板仍无变化，结束残留的 `provider_watcher.py` 进程即可。
本版修复：同一 Base URL 下的多个供应商（例如 `apifandai` 与 muse 都指向 `127.0.0.1:4001` 或 `:18610`）不再共用一个模板。模板 id 现在包含「供应商 + API 类型 + Base URL」的哈希；旧模板若与供应商 URL/协议一致会被复用，否则自动拆分。推理级别原先可能只有 `disabled`，是因为写入时缺少 `map`，本版会自动补上 OpenAI 兼容的 `reasoning_effort` 映射。后台监听也会在发现模板未绑定或无映射时自动修复。
本版修复：旧版后台在远端不返回能力时会写入 `["disabled"]`，面板里就只剩一个 `disabled`。现在如果 ZCode 知识库对该模型有真实档位，这类占位值会被自动纠正，并补上推理参数映射；用户自己加的其它档位仍然保留。
本版修复：ZCode 4.2.0 自带的 Node 26 增加了 `http.setGlobalProxyFromEnv` 全局代理钩子，旧请求写法里的 `timeout` 不生效，`/models` 全部表现为超时。现在改为显式使用 `http/https.request` + 自建计时器，并按 `HTTP(S)_PROXY` / `NO_PROXY` 创建代理 Agent；本机地址走 `NO_PROXY` 直连。
本版修复：Anthropic 兼容站（如 `api.daseinai.xyz`）的 `/models` 不一定认 `x-api-key`，现在遇到 401/403/404 会用 `Authorization: Bearer` 再试一次，避免明明有模型却拉不到。
本版修复：ZCode 4.2.0 的知识库里，`minimax`、`mimo`、`gpt-6.x` 等模型只给了 `disabled/enabled` 档位且没有 `map`，面板里就只剩两个开关、选了也不生效。现在：
- 有具体模型规则时用它的档位，没写档位时才叠加通用 `.*` 兜底；
- 档位缺 `map` 时自动补 ZCode 的全局 API 映射（OpenAI `reasoning_effort`、Anthropic `thinking`/`output_config`、Responses `reasoning.effort`）；
- 后台监听也会为缺少映射的模板自动补写。
本版修复：知识库对新一代模型（`gpt-6.x` 等）只写 `disabled/enabled`，面板就只剩两个开关。实测这些模型接口支持 `reasoning_effort` 全档，现在插件会把“只有开/关”的这类模型自动扩为 `disabled/low/medium/high/xhigh/max`；已有具体档位的模型（如 `gpt-6-astra`、`kimi-k3.1-pro`）保持原档位，图像/音频模型保持开/关。
本版修复：中转站 `/models` 常把 `reasoning_levels` 写成 `disabled/enabled`，旧逻辑会用它覆盖插件已补好的全档。现在如果远端只给开/关、而知识库已给出具体 effort 档位，则保留具体档位；远端给出低/中/高等具体档位时仍以远端为准。
本版修复：之前写进模板的 `disabled/enabled` 被当成“用户设置”保留，导致自动扩档不生效。现在只要知识库给出更多具体档位，这类开/关占位会被就地升级（用户已经选择的具体档位不受影响）。
## v0.5.10:已有的开/关占位也会被升级

- **修复“思考强度不显示”**:旧版只采信远端 `/models` 的显式能力字段,而大多数中转站不返回这些字段,导致档位被清空。现在会先按模型 ID 匹配 ZCode 内置规则库(与内置 ccs/dsh 同一份数据),再叠加远端声明;两者都没有时才不显示档位。
- **修复面板“图像/视频/音频/PDF”灰掉**:旧版从不写 `inputFormat`,面板默认只有文本。现在按模型能力写入完整 `inputFormat`,截图里的图像/PDF 开关会正常可用。
- **修复“别人电脑用不了”**:整插件从 Python 改为 Node 内置模块,不再要求系统安装 Python;`SessionStart` hook 通过 `hooks/run-node.cmd` 自动定位 ZCode 自带运行时（钩子声明在 `hooks/session.json`,不会与自动发现的 `hooks/hooks.json` 重复）(注册表 → 常见安装目录 → PATH)。
- 刷新只补缺失字段:用户手调过的档位、开关和输入类型不会被远端“无能力”覆盖。
## v0.4.6:修复重新输入相同 URL/Key 后模型列表消失

后台不再仅凭上次刷新成功就跳过。即使 URL、API Key 和 API 类型相同，只要供应商模型清单、模型规则、模板绑定或运行时模板丢失，也会重新请求 `/models` 并补齐候选，支持反复保存后恢复。旧配置共用模板时会在刷新中拆分绑定，避免不同供应商互相覆盖。正常调整模型开关和排序不会触发请求；刷新失败时保留配置并按原间隔重试。

## v0.4.5:修复 Responses 供应商模型列表为空

原生菜单选择 `Responses (/responses)` 时，现在与 Chat Completions 一样使用 OpenAI 鉴权请求 `/models`。新建供应商、单独更换 API Key 或 Base URL 都会触发刷新，保留 Responses 调用格式与原模型开关，新候选默认关闭供选择。

## v0.4.4:代理连接失败后恢复模型刷新

请求模型目录时沿用系统代理；代理连接失败或握手超时后，对同一地址直连重试一次，保留原鉴权与证书校验。HTTP 401/403 等服务端错误不触发直连重试。两种连接都失败时保留原模型列表，后台稍后重试。

刷新依据是供应商 URL、API Key、API 类型的变化，以及模型清单和模板是否完整。候选来自 `/models` 返回的目录；目录不等于逐模型调用成功，插件不会自动切换聊天模型。新候选默认关闭，可在模型设置中自行启用。

## v0.4.3:register automatic refresh hooks

Fix the ZCode manifest omission for `hooks/hooks.json`; the model watcher now starts with each session.

## v0.4.2:同步供应商模型清单

发现模型后同时更新供应商的 `modelOrder`、`personalModelIds` 和面板模板，保留原模型开关，新模型默认关闭。SessionStart 钩子不筛选启动原因，兼容 startup、resume、fork 等会话入口。

## v0.4.0:原生菜单修改 URL/Key 后自动刷新模型

逆向了 ZCode 桌面端供应商面板:内置 dsh/ccs 的"自动弹模型列表"其实来自 `zcode-builtin.json`(runtime 缓存)里模板的**静态 `builtinModelIds`**,全 App 没有任何动态 `/models` 拉取。`sync-template` 子命令把你的中转站做成同款模板:

- **面板原生勾选**:重启后在"模型设置"点该供应商,像 dsh/ccs 一样看到全部模型;**模板里新出现的模型默认关闭**,手动打开开关即可;
- **思考强度档位**:通过 `providerSiteRules`(`baseUrlMatch + apiTypeMatch` 双重限定,只命中该站)注入官方同款档位,并自动映射请求参数 —— OpenAI 兼容站注入 `reasoning.effort`,Anthropic 兼容站注入 `thinking.adaptive + output_config.effort`;
- **幂等可恢复**:每次写入自动备份、`revision` +1 防云端刷新覆盖;App 更新或菜单保存导致列表、模板丢失时，后台自动重新发现并补齐。

```bash
node $S sync-template --provider 卡扣ai                # 拉取并做成模板
node $S sync-template --provider 卡扣ai --use-config   # 不联网,用已存列表
node $S sync-template --provider 卡扣ai --reasoning gpt # 自定义档位
```

插件在会话启动时运行单实例后台监听器。ZCode 原生供应商菜单保存新供应商，或修改已有供应商的 URL/API Key 后，监听器每轮检查间隔约 2 秒，发现变化后请求 /models 并同步全部候选；刷新耗时取决于网络和前面供应商的请求。旧模型保留原开关，新模型默认关闭供用户选择。更新插件后需完整退出并重新打开 ZCode，再开启一个新会话，使旧版监听器退出并加载新版本。监听器首次运行会刷新已有自定义供应商。


### 只填 URL + Key 的新增流程

```text
/relay
→ 输入中转站 Base URL
→ 输入 API Key
→ 插件请求 /models，自动识别协议和全部模型
→ 监听器自动写入全部模型候选；新模型默认关闭
```

模型条目没有明确 reasoning 能力字段时，插件不会猜测或补写 `none/low/medium/high/xhigh/max`；只有远端明确返回的共同档位才会显示。`--name`、`--models`、`--reasoning` 都是高级覆盖，不是必填项。
## 特性

- **双协议自动探测**:OpenAI 兼容(`Authorization: Bearer`)与 Anthropic 兼容(`x-api-key`)都支持;baseUrl 不带 `/v1` 也能自动试 `/v1/models`、`/models`、根域名 `/v1/models`
- **思考强度预设**:`gpt`(disabled/low/high/max)、`gemini`(disabled/low/medium/high/xhigh/max)、自定义逗号列表、或不配置
- **测活**:`test` 子命令用最小补全请求逐个验证模型可用性(能直接报出 key 过期、模型下线)
- **安全写入**:每次写配置先落 `provider_config.json.bak-relay-<时间戳>` 备份,临时文件 + 原子 `os.replace`
- **自动刷新**:会话启动后在后台监测供应商配置，URL/API Key/API 类型变化或列表、模板丢失时请求模型目录；新模型默认关闭，原有选择保留
- **零第三方依赖**:Node 内置模块;不需要安装 Python,运行时优先用 ZCode 自带的 Electron/Node

## 安装

### 方式一:本地市场(推荐)

1. `git clone` 本仓库(或下载解压);
2. ZCode → **插件市场 → 添加 → 添加插件市场**,粘贴仓库目录(即 `marketplace.json` 所在目录);
3. **个人 → relay-models-market → 中转站模型检索 → 安装**,重启 ZCode。

### 方式二:只装脚本

插件本体是独立脚本,不装插件也能用:

```bash
node relay-models/scripts/relay_cli.js --help
```

## 使用

### 斜杠命令 `/relay`

```
/relay                     → 列出所有供应商,交互式新增
/relay 大肥鱼               → 更新已有供应商(名称/ID/baseUrl 都能匹配)
/relay https://xxx.com/v1  → 按地址新增
```

### CLI 直用

```bash
S=relay-models/scripts/relay_cli.py

node $S providers --json                                   # 现有供应商清单
node $S models --url https://relay.example.com/v1 --key sk-xxx --json   # 拉模型列表
node $S add --name 名字 --url https://relay.example.com/v1 --key sk-xxx \
  --api-type openai-chat-completions --models "m1,m2" --reasoning gpt     # 新增供应商
node $S set-models --provider new-provider-8 --models "m1,m2" --prune   # 更新模型
node $S test --provider new-provider-8 --model m1                        # 单模型测活
```

| 子命令 | 作用 |
|---|---|
| `providers` | 列出现有供应商(ID/名称/协议/地址/模型/思考强度) |
| `models` | 拉取中转站模型列表,支持 `--filter 正则`、`--insecure`(自签证书)、`--json` |
| `add` | 新增供应商,写 `providerOrder` + `providerRules` + `modelRules` 三处 |
| `set-models` | 更新已有供应商;`--add` 追加、`--prune` 清理已下架模型、`--reasoning` 留空沿用现有档位 |
| `sync-template` | 手动把中转站做成面板原生模板(勾选列表 + 思考强度档位) |
| `test` | 最小补全请求测活,输出回复内容或 HTTP 错误详情 |

### 思考强度预设

| 预设 | 档位 |
|---|---|
| `gpt` | disabled / low / high / max |
| `gemini` | disabled / low / medium / high / xhigh / max |
| `none` | 不配置(模型无思考强度下拉) |
| 逗号列表 | 如 `disabled,low,high` |

## 配置文件

读写目标:`~/.zcode/v2/provider_config.json`(可用 `--config` 指定其他路径)。修改项:

- `config.providerOrder` — 供应商排序
- `config.providerConfigRules.providerRules` — 供应商本体(key / baseUrl / 协议 / 模型)
- `config.modelConfigRules.providerModelRules` — 每模型的启用状态与 `optionSpecs.reasoningLevel`

新版 ZCode 会监测配置变化。写入后可重新打开模型设置检查候选；旧版若未加载改动，再完整重启 ZCode。模型设置中的候选开关与聊天中的可选模型是两层：供应商和目标模型均启用后，才会进入聊天选择列表。

监听状态保存在 `ZCODE_PLUGIN_DATA/provider-watcher-state.json`。当前 ZCode 通常将插件数据目录设为 `~/.zcode/cli/plugins/data/relay-models@relay-models-market`，排查时以实际钩子环境或监听进程的 `--state` 参数为准。

## 常见问题

- **拉不到模型?** 中转站可能没开 `/models` 路由或 key 权限不足,看返回的 `errors` 字段;自签证书加 `--insecure`。
- **模型列表和实际可用不一致?** 那是中转站上游同步问题,用 `test` 逐个验,`set-models --prune` 清理失效项。
- **会动我其他供应商吗?** 只新增/修改目标供应商的条目,内置供应商(zai / bigmodel / deepseek 等)不碰。

## License

[MIT](LICENSE)
