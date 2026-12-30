# Dubias Studio — 本地一键指纹检测面板 & Codex/MCP 插件

> **二次开发声明**：本项目基于开源项目 **[Ikaleio/dubias](https://github.com/Ikaleio/dubias)** 二次开发而来，底层直接调用原项目发布的官方 `lmfpd` 检测内核与参考指纹库/分词器库，多语言随机整数挑战提示词模板（`src/challenges.mjs`）源自原项目 `shared/challenge-browser.js`。原项目算法思路亦致谢 [xqy2006/ModelTrace](https://github.com/xqy2006/ModelTrace)。本项目沿用 **MIT** 开源协议。

Dubias Studio 将原项目的模型指纹检测能力封装为**本地一键可视化网页面板**与**原生 Codex 插件 / 通用 stdio MCP 服务**，两者共用同一套本地渠道配置、脱敏历史记录与自动更新机制——既适合在浏览器里点一下批量检测第三方 API / 中转站，也适合直接在 Codex、Claude Code、Cursor 等 Agent 里免 API 自测或调用检测。

---

## 核心特性

1. **本地一键可视化检测面板**
   - 仅依赖 Node.js ≥ 22（**无需安装 Bun**），双击即可启动并打开 `http://127.0.0.1:3789`。
   - 支持保存多个常用 API 渠道（`OpenAI Responses` / `Chat Completions` / `Anthropic Messages` / `Google Gemini`）。
   - 支持一键拉取 `GET /models` 模型列表并点选待测模型。
   - 支持单渠道一键检测、全部渠道一键批量检测、可选 `--tokenizer` 分词器探测与严格模式。
   - API Key 仅存放在本机 `state/profiles.json`，编辑其他字段留空不会覆盖原 Key。
2. **原生 Codex 插件 + 通用 MCP Server（9 个工具）**
   - Codex 中以插件形式统一安装管理（`dubias@dubias-local`），同时兼容任何支持 stdio MCP 的客户端。
   - 调用已保存渠道时只需传渠道名（`profile`），**明文 API Key 全程不进入对话上下文或日志**。
   - 与本地面板共享同一份检测历史（自动脱敏，按来源标记 `本地面板` / `批量检测` / `Codex MCP` / `Agent 自测`）。
3. **无 API「Agent 自测」模式**
   - 新增 `dubias_get_challenges` + `dubias_score_outputs` 工具，内置原项目全部 11 种语言的随机整数挑战模板。
   - **无需任何 API Key 或 Base URL**，可直接让当前接入 MCP 的 Agent 纯凭第一反应写出 3 组整数，送入本地 `lmfpd` 离线打分，并自动做 `not_model` 数列检查。
4. **启动时后台自动检测并更新模型库**
   - 本地面板或 MCP 服务每次启动（以及面板已在运行时重新双击启动器）都会在后台非阻塞检查 npm 上的最新版 `lmfpd`（官方源失败自动回退 `npmmirror`）。
   - 发现新版后自动执行原地升级（内核 + 指纹参考库 + 分词器库），并通过 `state/.update.lock` 跨进程锁避免面板与 Codex 同时更新冲突。
   - 断网时自动降级，继续使用本地缓存模型库。

---

## 环境要求

- **Node.js ≥ 22**（推荐 22 或 24）
- 如需安装为 Codex 插件：本机已安装支持 `codex plugin` 的 **OpenAI Codex CLI**

---

## 快速开始

### 1. 下载并安装依赖

```bash
git clone https://github.com/Kenrohoro-hub/dubias-studio.git
cd dubias-studio
npm install
```

### 2. 启动本地一键检测面板

- **Windows**：直接双击仓库根目录的 `启动指纹检测面板.cmd`
- **macOS / Linux**：运行 `./start-panel.sh`（需先 `chmod +x start-panel.sh`），或执行：

```bash
npm run start:open
```

浏览器会自动打开 `http://127.0.0.1:3789`。

> 若面板已在后台运行，再次双击启动脚本会直接打开网页并顺带触发一次后台模型库更新检查。

### 3. 一键安装为 Codex 插件

```bash
npm run install:codex
```

该脚本会自动：
1. 根据你本机的 `node` 路径与项目目录生成 `plugins/dubias/codex.mcp.json`（已被 `.gitignore` 忽略，避免提交个人路径）；
2. 注册本地 Marketplace `dubias-local`；
3. 安装或覆盖更新插件 `dubias@dubias-local`。

卸载插件：

```bash
npm run uninstall:codex
```

安装完成后，**新开或重启 Codex 会话**即可直接用自然语言调用。

### 4. 接入其他 MCP 客户端（Claude Code / Cursor 等）

参考 [plugins/dubias/codex.mcp.example.json](./plugins/dubias/codex.mcp.example.json)，在客户端 MCP 配置中添加 stdio 服务：

```json
{
  "mcpServers": {
    "dubias": {
      "command": "node",
      "args": ["/你的绝对路径/dubias-studio/src/mcp-server.mjs"]
    }
  }
}
```

---

## MCP 工具清单（共 9 个）

| 工具名 | 说明 |
| --- | --- |
| `dubias_status` | 查看内核版本、参考库模型数与构建时间、渠道数量及自动更新状态 |
| `dubias_list_profiles` | 列出本地面板保存的渠道配置（仅返回脱敏 Key 标记，绝不返回明文） |
| `dubias_list_models` | 通过 `GET /models` 拉取指定渠道或接口下的可用模型列表 |
| `dubias_detect` | 执行指纹检测（可选 `--tokenizer` 分词器探测），自动写入共享历史 |
| `dubias_probe_tokenizer` | 独立执行分词器探测，核对上游分词器是否与声称模型匹配 |
| `dubias_get_challenges` | 【无 API 自测第 1 步】生成 1–3 道官方多语言随机整数挑战题 |
| `dubias_score_outputs` | 【无 API 自测第 2 步】将 Agent 直出的 1–3 组整数回答送入本地 `lmfpd` 离线评分 |
| `dubias_history` | 查看网页端、API 检测与 Agent 自测共享的历史记录 |
| `dubias_update_data` | 检查更新；传 `apply: true` 时执行原地升级 |

### 常用对话示例

- 「用 dubias 不用 API 自测一下你自己是什么模型」
- 「用 dubias 列出已保存的 API 渠道」
- 「帮我检测渠道 `xxx` 的默认模型指纹，顺便做分词器探测」
- 「检查一下 dubias 参考库有没有新版，有的话帮我更新」
- 「看看最近的 dubias 检测历史」

---

## 无 API「Agent 自测」使用说明与注意事项

1. **严禁借助工具作弊**：自测时模型**不得**调用 Python、Node、Shell、计算器、搜索或任何外部随机数生成器，必须纯靠第一反应直接用文本输出整数序列。若误用脚本或写出规律数列，Dubias 的数列检查会直接判定为 `not_model`。
2. **上下文隔离建议**：如果当前 Agent 环境支持创建独立、无历史上下文的子代理/子会话，建议让 3 个干净子代理各自只看 1 道挑战题作答，再传 `contextMode: "isolated_subagents"`；否则在当前会话连续作答时传 `contextMode: "same_conversation"`，并留意上下文偏移可能。
3. **有效数量要求**：每题要求 `292–332` 个 `1–355` 之间的整数；自然结束的样本至少需要 `max(80, ceil(expected_count × 0.55))` 个有效数字。满 3 条有效回答才能计算参考库校准置信度。

---

## 环境变量与更新控制

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `DUBIAS_STUDIO_PORT` | `3789` | 修改本地网页面板监听端口 |
| `DUBIAS_NO_AUTO_UPDATE` | 未设置 | 设为 `1` 可禁用启动时自动检查/更新模型库 |

也可以随时在面板右上角点击 **「更新内核与数据」**，或在终端手动执行：

```bash
npm run update-kernel
```

---

## 隐私安全与免责声明

- **仅本机监听**：网页面板默认绑定 `127.0.0.1`，不对外网开放。
- **凭据隔离**：渠道配置与 Key 保存在 `state/profiles.json`，检测历史保存在 `state/history.json`，均已被 `.gitignore` 排除。运行时 API Key 通过环境变量 `API_KEY` 传给子进程，不写入命令行参数、日志或历史记录。
- **结论边界**：Dubias **只在参考库内对候选模型排序**。即使实际模型不在库里，也可能有其他模型排在第一；Agent 自测还会受系统提示词与对话上下文影响。排名分数和置信度**不能单独证明模型身份**，重要判断请固定参数、多轮复核并结合其他证据。使用前建议同时阅读原项目 [Dubias 免责声明](https://lm.ikale.io/docs/disclaimer)。

---

## 致谢与协议

- 上游原项目：**[Ikaleio/dubias](https://github.com/Ikaleio/dubias)**（核心算法、`lmfpd` CLI / 参考库 / 分词器库、多语言挑战提示词模板）
- 算法思路参考：**[xqy2006/ModelTrace](https://github.com/xqy2006/ModelTrace)**
- 开源协议：**[MIT](./LICENSE)**
