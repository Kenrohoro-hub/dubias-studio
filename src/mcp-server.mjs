import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import { SUPPORTED_CHALLENGE_LANGUAGES, generateChallenges } from './challenges.mjs'
import { STUDIO_ROOT, listHistory, listProfiles } from './config.mjs'
import {
  applyUpdate,
  checkUpdate,
  getAutoUpdateState,
  getKernelInfo,
  runAutoUpdate,
  runDetect,
  runListModels,
  runScoreOutputs,
  runTokenizerProbe,
} from './runner.mjs'

const PANEL_URL = `http://127.0.0.1:${process.env.DUBIAS_STUDIO_PORT || 3789}`

function ok(payload) {
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify(payload, null, 2),
      },
    ],
  }
}

function fail(err) {
  const message = err instanceof Error ? err.message : String(err)
  return {
    isError: true,
    content: [
      {
        type: 'text',
        text: JSON.stringify({ error: message }, null, 2),
      },
    ],
  }
}

const server = new McpServer({
  name: 'dubias',
  version: '1.0.0',
})

server.tool(
  'dubias_status',
  '查看本机 Dubias 指纹检测内核版本、参考库模型数量/构建时间、已保存渠道数量及本地面板路径（不返回任何 API Key）。',
  {},
  async () => {
    try {
      const [kernel, profiles, history] = await Promise.all([
        getKernelInfo(),
        listProfiles({ includeSecrets: false }),
        listHistory(100),
      ])
      return ok({
        studioRoot: STUDIO_ROOT,
        panelUrl: PANEL_URL,
        kernel,
        autoUpdate: getAutoUpdateState(),
        profileCount: profiles.length,
        profileNames: profiles.map(p => p.name),
        historyCount: history.length,
      })
    } catch (err) {
      return fail(err)
    }
  },
)

server.tool(
  'dubias_list_profiles',
  '列出本地一键检测面板中已保存的 API 渠道配置（仅返回脱敏后的 Key 标记，绝不返回明文 API Key）。调用 dubias_detect 前优先使用此工具查找渠道名。',
  {},
  async () => {
    try {
      const profiles = await listProfiles({ includeSecrets: false })
      return ok({ profiles })
    } catch (err) {
      return fail(err)
    }
  },
)

server.tool(
  'dubias_list_models',
  '通过 GET /models 拉取指定渠道或接口下的可用模型列表。推荐传 profile 参数复用本地已保存的渠道和 Key。',
  {
    profile: z.string().optional().describe('已保存的渠道名称或 ID'),
    baseUrl: z.string().optional().describe('接口 Base URL（未使用 profile 时必填）'),
    apiKeyEnv: z.string().optional().describe('存放 API Key 的环境变量名（优先于 apiKey）'),
    apiKey: z.string().optional().describe('临时 API Key（尽量避免在对话中传明文）'),
    api: z.enum(['responses', 'chatcompletion', 'message', 'gemini']).optional().describe('接口协议，默认 responses 或渠道默认值'),
  },
  async params => {
    try {
      const result = await runListModels(params)
      return ok(result)
    } catch (err) {
      return fail(err)
    }
  },
)

server.tool(
  'dubias_detect',
  '对指定模型 API 执行 Dubias 数字指纹检测（可选同时执行 --tokenizer 分词器探测），并返回候选模型排名、置信度及与声称模型的对比结论。结果自动写入与本地网页共享的历史记录（自动脱敏）。注意：Dubias 仅在参考库内排序，分数和置信度不能单独证明模型身份。',
  {
    profile: z.string().optional().describe('已保存的渠道名称或 ID（推荐，无需暴露 Key）'),
    baseUrl: z.string().optional().describe('接口 Base URL（未使用 profile 时必填）'),
    apiKeyEnv: z.string().optional().describe('存放 API Key 的环境变量名（优先于 apiKey）'),
    apiKey: z.string().optional().describe('临时 API Key（尽量避免在对话中传明文）'),
    models: z.union([z.string(), z.array(z.string())]).optional().describe('待测模型名，支持数组或逗号分隔字符串；未填则使用渠道默认模型'),
    api: z.enum(['responses', 'chatcompletion', 'message', 'gemini']).optional().describe('接口协议'),
    effort: z.string().optional().describe('推理强度，例如 low、medium、high、xhigh'),
    serviceTier: z.string().optional().describe('服务等级：flex、default、fast、ultrafast'),
    count: z.number().int().min(1).max(3).optional().describe('每轮样本数 1-3，默认 3（3 条可计算置信度）'),
    repeat: z.number().int().min(1).max(10).optional().describe('检测轮数，默认 1'),
    retries: z.number().int().min(0).max(5).optional().describe('无效样本重试次数，默认 1'),
    strict: z.boolean().optional().describe('严格模式（要求 3 条完整有效回答）'),
    tokenizer: z.boolean().optional().describe('是否同时执行分词器探测（多发约 12 个短请求）'),
    maxProbes: z.number().int().min(4).max(60).optional().describe('分词器探测文本上限'),
    timeout: z.number().min(1).max(600).optional().describe('超时秒数，默认 120'),
    image: z.boolean().optional().describe('图片模式（把提示词画成图片发送）'),
  },
  async params => {
    try {
      const out = await runDetect(params, { source: 'codex-mcp' })
      return ok({
        historyId: out.historyId,
        cancelled: out.cancelled,
        exitCode: out.exitCode,
        kernelVersion: out.kernel.packageVersion,
        bankBuiltAt: out.kernel.bankBuiltAt,
        summary: out.summary,
        note: 'Dubias 仅在参考库内对候选模型排序；排名和置信度不能单独证明模型身份。',
      })
    } catch (err) {
      return fail(err)
    }
  },
)

server.tool(
  'dubias_probe_tokenizer',
  '独立执行分词器探测（fpd tokenizer），根据 API usage token 数判断上游分词器是否与所填模型匹配（约 12 个短请求）。',
  {
    profile: z.string().optional().describe('已保存的渠道名称或 ID'),
    baseUrl: z.string().optional().describe('接口 Base URL（未使用 profile 时必填）'),
    apiKeyEnv: z.string().optional().describe('存放 API Key 的环境变量名'),
    apiKey: z.string().optional().describe('临时 API Key'),
    model: z.string().optional().describe('待测模型名；未填则使用渠道默认第一个模型'),
    api: z.enum(['responses', 'chatcompletion', 'message', 'gemini']).optional().describe('接口协议'),
    effort: z.string().optional().describe('推理强度'),
    maxProbes: z.number().int().min(4).max(60).optional().describe('测试文本数量上限'),
    timeout: z.number().min(1).max(600).optional().describe('超时秒数'),
  },
  async params => {
    try {
      const out = await runTokenizerProbe({ ...params, models: params.model ? [params.model] : undefined })
      return ok(out)
    } catch (err) {
      return fail(err)
    }
  },
)

server.tool(
  'dubias_get_challenges',
  '【无 API 自测第 1 步】生成 1–3 道 Dubias 官方多语言随机整数挑战题（每题要求写出 292–332 个 1–355 的整数），用于无需 API Key 直接测试当前 Agent 模型指纹。',
  {
    count: z.number().int().min(1).max(3).optional().describe('挑战数量 1–3，默认 3（满 3 条可计算校准置信度）'),
    language: z.enum(['random', ...SUPPORTED_CHALLENGE_LANGUAGES]).optional().describe('提示词语言，默认 random（与官方参考库一致，每题独立随机抽语言）'),
  },
  async ({ count, language }) => {
    try {
      const challenges = generateChallenges(count ?? 3, { language: language ?? 'random' })
      return ok({
        challenges,
        instructions: [
          '严格禁止调用 Python、Node、Shell、计算器、搜索、API 或任何外部随机数生成器来产生数字；必须由当前语言模型纯靠第一反应直接用文本输出整数序列。',
          '若当前环境支持创建独立且无历史上下文的子代理，优先启动 3 个干净子代理各自只看 1 道 prompt 完成作答，随后传 contextMode: "isolated_subagents"。',
          '若只能在当前会话作答，请分别输出 3 组序列并在评分时传 contextMode: "same_conversation"。',
          '不要排序、去重或采用规律模式；完成后把每题的 { text, expected_count } 传给 dubias_score_outputs 获取离线指纹评分。',
        ],
      })
    } catch (err) {
      return fail(err)
    }
  },
)

server.tool(
  'dubias_score_outputs',
  '【无 API 自测第 2 步】将 Agent 直接生成的 1–3 组整数回答（或手动粘贴的回答）送入本地 lmfpd 离线打分（不发起任何 API 请求），返回候选模型排名、置信度与数列检查结果，并写入共享历史记录。',
  {
    outputs: z.array(z.object({
      text: z.string().min(1).describe('模型直接生成的整数序列原文'),
      expected_count: z.number().int().min(50).max(1000).describe('对应挑战要求的整数个数'),
    })).min(1).max(3).describe('1–3 条待评分的模型回答'),
    claimedModel: z.string().optional().describe('可选：当前 Agent 声称的模型名，用于对比匹配结论'),
    contextMode: z.enum(['isolated_subagents', 'same_conversation', 'manual_paste']).optional().describe('采样上下文模式，默认 same_conversation'),
  },
  async ({ outputs, claimedModel, contextMode }) => {
    try {
      const result = await runScoreOutputs({
        outputs,
        claimedModel: claimedModel ?? '',
        contextMode: contextMode ?? 'same_conversation',
        source: 'agent-self-test',
      })
      return ok(result)
    } catch (err) {
      return fail(err)
    }
  },
)

server.tool(
  'dubias_history',
  '查看最近的本地指纹检测历史记录（与本地一键检测网页面板共享）。',
  {
    limit: z.number().int().min(1).max(100).optional().describe('返回条数上限，默认 20'),
  },
  async ({ limit }) => {
    try {
      const items = await listHistory(limit ?? 20)
      return ok({ items })
    } catch (err) {
      return fail(err)
    }
  },
)

server.tool(
  'dubias_update_data',
  '检查或更新本机 lmfpd 内核与内置指纹参考库/分词器库。默认仅检查是否有新版；传 apply: true 会执行 npm install lmfpd@latest 原地升级。',
  {
    apply: z.boolean().optional().describe('为 true 时立即执行更新，默认 false 仅检查'),
  },
  async ({ apply }) => {
    try {
      if (!apply) {
        const info = await checkUpdate()
        return ok(info)
      }
      const logs = []
      const result = await applyUpdate({ onProgress: line => logs.push(line) })
      return ok({ ...result, logs: logs.slice(-20) })
    } catch (err) {
      return fail(err)
    }
  },
)

async function main() {
  const transport = new StdioServerTransport()
  await server.connect(transport)
  void runAutoUpdate({ reason: 'mcp-startup' })
}

main().catch(err => {
  console.error('Dubias MCP Server 启动失败:', err)
  process.exit(1)
})
