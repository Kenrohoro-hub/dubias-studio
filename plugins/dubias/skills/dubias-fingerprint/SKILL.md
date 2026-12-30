---
name: dubias-fingerprint
description: Detect LLM model fingerprints, run zero-API self-tests on the current agent model, verify whether a relay or third-party API matches its claimed model, probe upstream tokenizers, list saved local API channels, or update the local Dubias (lmfpd) reference bank.
---

# Dubias 指纹检测技能

本机已部署 `dubias` MCP 服务，并与本地一键检测面板（`http://127.0.0.1:3789`）共用同一份渠道配置与历史记录。

## 无 API 自测当前 Agent 模型指纹

当用户要求「测一下你自己是什么模型」「不用 API 直接测当前 Agent 指纹」时，按以下流程执行：

1. **获取官方随机挑战题**：调用 `dubias_get_challenges`（默认 `count: 3`，`language: "random"`）。
2. **严格禁止借助工具作弊**：
   - **严禁**调用 Python、Node、Shell、计算器、搜索、API 或任何外部随机数生成器来生成整数序列。
   - 必须由当前语言模型**纯靠第一反应直接用文本输出**每一组整数，不要排序、去重、递增/递减或套用等差/循环规律。
   - 每题需输出足够的 `1`–`355` 整数（至少达到 `max(80, ceil(expected_count × 0.55))`，建议尽量接近 `expected_count`）。
3. **上下文隔离建议**：
   - 如果当前 Agent 环境支持创建**独立且无历史上下文的子代理/子会话**，优先拉起 3 个干净子代理分别回答 1 道挑战（仅把对应 `prompt` 原文交给它，禁止其使用工具），收集 3 份原文后传 `contextMode: "isolated_subagents"`。
   - 若无法隔离子代理，则由当前会话直接分别生成 3 组回答，并传 `contextMode: "same_conversation"`，同时在结论中说明同一对话上下文及系统提示词可能对数字分布产生偏移。
4. **提交离线评分**：调用 `dubias_score_outputs`，传入 3 个 `{ text, expected_count }`（可选填当前模型声称名称 `claimedModel`）。
5. **如实解读结果**：
   - 汇报 Top-1 预测模型、参考库校准置信度（满 3 条有效回答时）、Top-5 候选列表、`sequence.model_like`（是否通过语言模型数列检查）以及 `warnings`。
   - 如果 `decision` 为 `not_model`（数列检查判定不像模型直出），必须提醒用户可能是生成过于规律或误用了工具/模式，建议重新纯凭第一反应生成。
   - 提醒用户：**Dubias 仅在参考库内排序**，且 Agent 自测受系统提示词与上下文影响，排名分数与置信度不能单独证明模型身份。

## 检测第三方 API / 中转站

1. **优先使用本地已保存渠道（不暴露明文 API Key）**：
   - 检测前先调用 `dubias_list_profiles` 查看本地已保存的渠道名称与默认模型。
   - 调用 `dubias_detect`、`dubias_list_models` 或 `dubias_probe_tokenizer` 时优先传入 `profile` 参数。
   - 若用户要求临时测试未保存的接口，优先引导使用 `apiKeyEnv`（环境变量名）或在本地一键检测面板中保存，避免把明文 API Key 写进对话记录。
2. **可选分词器探测**：
   - 仅当用户要求核对分词器或需要交叉证据时开启 `tokenizer: true`（会多发约 12 个短请求，按次计费）。
   - 分词器探测结果独立展示，不影响数字指纹排名和置信度。
3. **如实解释检测结果**：
   - 汇报时列明声称模型、Top-1 预测模型、参考库校准置信度（若有 3 条有效样本）、Top 候选列表、回包 `responseModels` 以及分词器探测结论（如有）。
   - 必须提醒用户：**Dubias 仅在参考库内给候选模型排序**；即使真实模型不在库中，也可能有其他模型排在第一。排名分数与置信度不能单独证明模型身份，重要判断建议固定参数多轮复核。

## 查看历史与更新参考库

- 查看最近网页端、API 检测或 Agent 自测的历史结果，调用 `dubias_history`。
- 检查是否有新模型入库/新版内核，调用 `dubias_update_data`（默认 `apply: false` 仅检查）；确认需要更新后再传 `apply: true`。
- 查看内核版本和参考库状态，调用 `dubias_status`。
