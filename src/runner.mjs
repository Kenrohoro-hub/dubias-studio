import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdir, open, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  STATE_DIR,
  STUDIO_ROOT,
  appendHistory,
  findProfile,
  normalizeApi,
  normalizeModels,
  redactDeep,
  redactText,
} from './config.mjs'

const FPD_BIN = join(STUDIO_ROOT, 'node_modules', 'lmfpd', 'bin', 'fpd.js')
const LMFPD_PKG_PATH = join(STUDIO_ROOT, 'node_modules', 'lmfpd', 'package.json')
const LMFPD_BANK_PATH = join(STUDIO_ROOT, 'node_modules', 'lmfpd', 'data', 'unified_bank.json')
const LMFPD_TOK_PATH = join(STUDIO_ROOT, 'node_modules', 'lmfpd', 'data', 'tokenizer_bank.json')

const REGISTRIES = [
  'https://registry.npmjs.org/lmfpd/latest',
  'https://registry.npmmirror.com/lmfpd/latest',
]

async function readJsonSafe(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'))
  } catch {
    return null
  }
}

export async function getKernelInfo() {
  const [pkg, bank, tok] = await Promise.all([
    readJsonSafe(LMFPD_PKG_PATH),
    readJsonSafe(LMFPD_BANK_PATH),
    readJsonSafe(LMFPD_TOK_PATH),
  ])
  const models = Array.isArray(bank?.models) ? bank.models : []
  const familySet = new Set(models.map(m => m?.family_name || m?.family).filter(Boolean))
  const tokFamilies = Array.isArray(tok?.families)
    ? tok.families.length
    : Array.isArray(tok?.tokenizers)
      ? tok.tokenizers.length
      : null
  const tokModels = Array.isArray(tok?.models) ? tok.models.length : null
  const tokProbes = Array.isArray(tok?.probes) ? tok.probes.length : null

  return {
    installed: Boolean(pkg?.version),
    packageVersion: pkg?.version ?? null,
    bankBuiltAt: bank?.built_at ?? null,
    bankSha256: bank?.reference_sha256 ? String(bank.reference_sha256).slice(0, 12) : null,
    bankModelCount: models.length,
    bankFamilies: [...familySet].sort(),
    tokenizerBankModelCount: tokModels,
    tokenizerBankFamilyCount: tokFamilies,
    tokenizerProbeCount: tokProbes,
    fpdBin: FPD_BIN,
  }
}

export async function resolveConnection(params = {}) {
  const profileKey = params.profile ?? params.profileId
  const profile = profileKey ? await findProfile(profileKey) : undefined
  if (profileKey && !profile) {
    throw new Error(`找不到名为或 ID 为 "${profileKey}" 的已保存渠道。`)
  }

  const baseUrl = String(params.baseUrl || profile?.baseUrl || '').trim()
  const directKey = typeof params.apiKey === 'string' ? params.apiKey.trim() : ''
  const envKeyName = String(params.apiKeyEnv ?? '').trim()
  const envKey = envKeyName ? String(process.env[envKeyName] ?? '').trim() : ''
  const savedKey = typeof profile?.apiKey === 'string' ? profile.apiKey.trim() : ''
  const apiKey = directKey || envKey || (envKeyName ? '' : savedKey)
  const api = normalizeApi(params.api ?? profile?.api ?? 'responses')
  const codexCli = Boolean(params.codexCli)
  const codexCliPath = String(params.codexCliPath ?? '').trim()

  if (!codexCli) {
    if (!baseUrl) throw new Error('缺少 Base URL（请提供 profile 或 baseUrl）。')
    if (!apiKey) {
      throw new Error(
        envKeyName
          ? `环境变量 ${envKeyName} 为空，且未提供 API Key。`
          : '缺少 API Key（请在渠道配置中保存，或通过 apiKeyEnv / apiKey 传入）。',
      )
    }
  }

  const explicitModels = normalizeModels(params.models ?? params.model)
  const models = explicitModels.length ? explicitModels : normalizeModels(profile?.defaultModels ?? [])
  const countNum = Number(params.count ?? profile?.count ?? 3)
  const repeatNum = Number(params.repeat ?? profile?.repeat ?? 1)
  const strict = Boolean(params.strict ?? false)
  const count = strict ? 3 : (Number.isInteger(countNum) && countNum >= 1 && countNum <= 3 ? countNum : 3)
  const parallelRaw = Number(params.parallel ?? count)
  const parallel = Math.min(count, Number.isInteger(parallelRaw) && parallelRaw >= 1 && parallelRaw <= 3 ? parallelRaw : count)
  const repeat = Number.isInteger(repeatNum) && repeatNum >= 1 && repeatNum <= 20 ? repeatNum : 1
  const retriesRaw = params.retries !== undefined ? Number(params.retries) : 1
  const retries = Number.isInteger(retriesRaw) && retriesRaw >= 0 && retriesRaw <= 10 ? retriesRaw : 1
  const timeoutRaw = Number(params.timeout ?? 120)
  const timeout = Number.isFinite(timeoutRaw) && timeoutRaw >= 1 && timeoutRaw <= 600 ? timeoutRaw : 120
  const maxProbesRaw = params.maxProbes !== undefined ? Number(params.maxProbes) : undefined
  const maxProbes = maxProbesRaw !== undefined && Number.isInteger(maxProbesRaw) && maxProbesRaw >= 4 && maxProbesRaw <= 60
    ? maxProbesRaw
    : undefined

  return {
    profileId: profile?.id ?? null,
    profileName: profile?.name ?? null,
    baseUrl,
    apiKey,
    api,
    models,
    effort: String(params.effort ?? profile?.effort ?? '').trim(),
    serviceTier: String(params.serviceTier ?? profile?.serviceTier ?? '').trim(),
    count,
    parallel,
    repeat,
    retries,
    strict,
    tokenizer: codexCli ? false : Boolean(params.tokenizer ?? profile?.tokenizer ?? false),
    maxProbes,
    timeout,
    image: codexCli ? false : Boolean(params.image ?? false),
    codexCli,
    codexCliPath,
  }
}

export function spawnFpd(args, { apiKey = '', onProgress, signal } = {}) {
  return new Promise((resolve, reject) => {
    const secrets = apiKey ? [apiKey] : []
    const env = {
      ...process.env,
      NODE_ENV: 'production',
      NO_UPDATE_NOTIFIER: '1',
      FPD_NO_UPDATE_CHECK: '1',
      ...(apiKey ? { API_KEY: apiKey } : {}),
    }

    const child = spawn(process.execPath, [FPD_BIN, ...args], {
      cwd: STUDIO_ROOT,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })

    let stdout = ''
    let stderr = ''
    let lineBuf = ''
    let settled = false

    const finish = (fn, value) => {
      if (settled) return
      settled = true
      if (signal) signal.removeEventListener('abort', onAbort)
      fn(value)
    }

    const onAbort = () => {
      try {
        child.kill('SIGTERM')
        setTimeout(() => {
          if (!child.killed) child.kill('SIGKILL')
        }, 1500).unref()
      } catch {
        // Ignore kill race.
      }
    }

    if (signal) {
      if (signal.aborted) {
        onAbort()
      } else {
        signal.addEventListener('abort', onAbort, { once: true })
      }
    }

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', chunk => {
      stdout += chunk
    })

    child.stderr.setEncoding('utf8')
    child.stderr.on('data', chunk => {
      stderr += chunk
      if (onProgress) {
        lineBuf += chunk
        const lines = lineBuf.split(/\r?\n/)
        lineBuf = lines.pop() ?? ''
        for (const line of lines) {
          const clean = redactText(line.trim(), secrets)
          if (clean) onProgress(clean)
        }
      }
    })

    child.on('error', err => {
      finish(reject, new Error(`启动 lmfpd 失败: ${redactText(err.message, secrets)}`))
    })

    child.on('close', (code, termSignal) => {
      if (onProgress && lineBuf.trim()) {
        onProgress(redactText(lineBuf.trim(), secrets))
      }
      const safeStdout = redactText(stdout, secrets)
      const safeStderr = redactText(stderr, secrets)

      let parsed = null
      if (safeStdout.trim()) {
        try {
          parsed = JSON.parse(safeStdout)
        } catch {
          parsed = null
        }
      }

      if (signal?.aborted) {
        finish(resolve, {
          exitCode: code ?? 130,
          signal: termSignal,
          cancelled: true,
          parsed,
          stdout: safeStdout,
          stderr: safeStderr,
        })
        return
      }

      finish(resolve, {
        exitCode: code ?? 1,
        signal: termSignal,
        cancelled: false,
        parsed,
        stdout: safeStdout,
        stderr: safeStderr,
      })
    })
  })
}

function normalizeModelToken(name) {
  return String(name ?? '')
    .toLowerCase()
    .replace(/^models\//, '')
    .replace(/^.*\//, '') // drop provider prefixes like openai/ or anthropic/
    .replace(/-\d{8}$/, '')
    .replace(/-\d{4}-\d{2}-\d{2}$/, '')
    .replace(/[\s._]+/g, '-')
    .replace(/[^a-z0-9-]/g, '')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
}

function inferFamilyKey(name) {
  const s = String(name ?? '').toLowerCase()
  const known = [
    'gpt', 'claude', 'gemini', 'grok', 'deepseek', 'qwen', 'llama',
    'mistral', 'glm', 'kimi', 'minimax', 'doubao', 'seed', 'yi',
  ]
  for (const key of known) {
    if (s.includes(key)) return key
  }
  return ''
}

function computeMatchVerdict(claimedModel, analysis) {
  if (!analysis || !analysis.prediction || !Array.isArray(analysis.results) || !analysis.results.length) {
    return 'unscorable'
  }
  const claimedNorm = normalizeModelToken(claimedModel)
  const predNorm = normalizeModelToken(analysis.prediction)
  if (!claimedNorm || !predNorm) return 'unknown'
  if (claimedNorm === predNorm || claimedNorm.startsWith(predNorm) || predNorm.startsWith(claimedNorm)) {
    return 'match'
  }
  const claimedFam = inferFamilyKey(claimedModel)
  const predFam = inferFamilyKey(`${analysis.family_prediction ?? ''} ${analysis.family_prediction_name ?? ''} ${analysis.prediction ?? ''}`)
  if (claimedFam && predFam && claimedFam === predFam) {
    return 'same_family'
  }
  return 'mismatch'
}

function summarizeSingleEntry(entry, { claimedModelOverride = '', transportOverride = '' } = {}) {
  const req = entry?.request ?? {}
  const rounds = Array.isArray(entry?.rounds) ? entry.rounds : []
  const scoredRounds = rounds.filter(r => r?.analysis && Array.isArray(r.analysis.results) && r.analysis.results.length > 0)
  const lastRound = scoredRounds.length ? scoredRounds[scoredRounds.length - 1] : rounds[rounds.length - 1]
  const analysis = lastRound?.analysis ?? entry?.analysis ?? null

  const responseModelsSet = new Set()
  const roundErrors = []
  for (const r of rounds) {
    if (r?.error) roundErrors.push(String(r.error))
    if (Array.isArray(r?.samples)) {
      for (const s of r.samples) {
        if (typeof s?.responseModel === 'string' && s.responseModel.trim()) {
          responseModelsSet.add(s.responseModel.trim())
        } else if (typeof s?.response_model === 'string' && s.response_model.trim()) {
          responseModelsSet.add(s.response_model.trim())
        }
      }
    }
  }

  const claimedModel = String(req.model ?? claimedModelOverride ?? '')
  const top5 = Array.isArray(analysis?.results)
    ? analysis.results.slice(0, 5).map(item => ({
      model: item.model,
      displayName: item.display_name ?? item.model,
      family: item.family,
      familyName: item.family_name ?? item.family,
      score: typeof item.score === 'number' ? item.score : null,
      probability: typeof item.probability === 'number' ? item.probability : null,
    }))
    : []

  const tok = entry?.tokenizer ?? null
  const tokenizerSummary = tok ? {
    verdict: tok.verdict ?? null,
    answered: tok.posterior?.answered ?? null,
    topCandidates: Array.isArray(tok.posterior?.candidates)
      ? tok.posterior.candidates.slice(0, 5)
      : Array.isArray(tok.candidates)
        ? tok.candidates.slice(0, 5)
        : [],
    baselineDrift: Boolean(tok.baseline_drift ?? tok.baselineDrift),
    error: tok.error ?? null,
  } : null

  return {
    claimedModel,
    transport: req.transport ?? (transportOverride || 'api'),
    api: req.api ?? null,
    effort: req.effort ?? null,
    tokenizerEnabled: Boolean(req.tokenizer),
    requestedRounds: entry?.requested_rounds ?? rounds.length,
    completedRounds: entry?.completed_rounds ?? 0,
    scoredRounds: entry?.scored_rounds ?? scoredRounds.length,
    cancelled: Boolean(entry?.cancelled),
    decision: analysis?.decision ?? 'unscorable',
    prediction: analysis?.prediction ?? null,
    predictionName: analysis?.prediction_name ?? analysis?.prediction ?? null,
    familyPrediction: analysis?.family_prediction ?? null,
    familyPredictionName: analysis?.family_prediction_name ?? analysis?.family_prediction ?? null,
    rankingScore: typeof analysis?.ranking_score === 'number' ? analysis.ranking_score : null,
    probability: typeof analysis?.probability === 'number' ? analysis.probability : null,
    probabilityStatus: analysis?.probability_status ?? 'unavailable',
    usedOutputs: analysis?.used_outputs ?? 0,
    sequence: analysis?.sequence ?? null,
    diagnostics: Array.isArray(analysis?.diagnostics) ? analysis.diagnostics : [],
    top5,
    responseModels: [...responseModelsSet],
    matchVerdict: computeMatchVerdict(claimedModel, analysis),
    roundErrors,
    tokenizer: tokenizerSummary,
  }
}

export function summarizeDetection(rawJson, options = {}) {
  if (!rawJson || typeof rawJson !== 'object') {
    return { schema: null, bank: null, cancelled: false, models: [] }
  }
  const entries = rawJson.schema === 'fpd-detection-batch-v1' && Array.isArray(rawJson.results)
    ? rawJson.results
    : [rawJson]
  return {
    schema: rawJson.schema ?? null,
    createdAt: rawJson.created_at ?? new Date().toISOString(),
    bank: rawJson.bank ?? null,
    cancelled: Boolean(rawJson.cancelled),
    models: entries.map(entry => summarizeSingleEntry(entry, options)),
  }
}

export async function runScoreOutputs({
  outputs,
  claimedModel = '',
  contextMode = 'same_conversation',
  source = 'agent-self-test',
} = {}) {
  if (!Array.isArray(outputs) || outputs.length < 1 || outputs.length > 3) {
    throw new Error('outputs 必须是包含 1 到 3 条回答的数组。')
  }
  const normalized = outputs.map((item, idx) => {
    const text = String(item?.text ?? '').trim()
    const expectedCount = Number(item?.expected_count)
    if (!text) throw new Error(`第 ${idx + 1} 条回答的 text 不能为空。`)
    if (!Number.isInteger(expectedCount) || expectedCount < 50 || expectedCount > 1000) {
      throw new Error(`第 ${idx + 1} 条回答的 expected_count 必须是 50 到 1000 之间的整数。`)
    }
    return { text, expected_count: expectedCount }
  })

  const claimed = String(claimedModel ?? '').trim()
  const tmpPath = join(tmpdir(), `dubias-self-test-${Date.now()}-${randomBytes(6).toString('hex')}.json`)
  const kernel = await getKernelInfo()

  let result
  try {
    await writeFile(tmpPath, JSON.stringify(normalized, null, 2), 'utf8')
    result = await spawnFpd(['--input', tmpPath, '--json'])
  } finally {
    await rm(tmpPath, { force: true }).catch(() => {})
  }

  if (!result.parsed) {
    const errDetail = result.stderr.trim() || result.stdout.trim() || `退出码 ${result.exitCode}`
    throw new Error(`离线评分失败: ${errDetail}`)
  }

  const summary = summarizeDetection(result.parsed, {
    claimedModelOverride: claimed,
    transportOverride: 'agent-self-test',
  })
  const first = summary.models[0]
  const warnings = []
  if (first?.decision === 'not_model') {
    warnings.push('数列检查判定这组数字不像语言模型直出（可能过于规律，或误用了代码/随机数生成器）。请严格禁止工具并纯凭第一反应重新生成。')
  }
  if ((first?.usedOutputs ?? 0) < 3) {
    warnings.push(`当前仅解析出 ${first?.usedOutputs ?? 0} 条有效回答；需满 3 条有效回答才能计算校准置信度，当前仅给出部分排名。`)
  }
  if (contextMode === 'same_conversation') {
    warnings.push('当前 3 题在同一会话上下文中生成，前面输出的整数与系统提示词可能造成分布偏移；若环境支持独立子代理，建议分 3 个干净子代理各答 1 题。')
  }
  warnings.push('Dubias 仅在参考库内排序；排名分数和置信度不能单独证明模型身份。')

  const historyEntry = await appendHistory({
    source,
    profileId: null,
    profileName: null,
    baseUrl: 'agent-self-test',
    api: contextMode,
    models: [claimed || '(agent-self-test)'],
    effort: null,
    tokenizer: false,
    kernelVersion: kernel.packageVersion,
    bankBuiltAt: kernel.bankBuiltAt,
    exitCode: result.exitCode,
    cancelled: false,
    summary,
    raw: result.parsed,
  })

  return {
    historyId: historyEntry.id,
    exitCode: result.exitCode,
    kernelVersion: kernel.packageVersion,
    bankBuiltAt: kernel.bankBuiltAt,
    contextMode,
    summary,
    warnings,
  }
}

export async function runDetect(params, { onProgress, signal, source = 'panel' } = {}) {
  const conn = await resolveConnection(params)
  if (!conn.models.length) {
    throw new Error('请至少指定一个待测模型名称（例如 gpt-6-astra 或 claude-opus-5.5）。')
  }

  const args = ['--json', '--no-update-check']
  if (conn.codexCli) {
    args.push('--codex-cli')
    if (conn.codexCliPath) args.push('--codex-cli-path', conn.codexCliPath)
  } else {
    args.push('-b', conn.baseUrl, '-a', conn.api)
    if (conn.serviceTier) args.push('-t', conn.serviceTier)
    if (conn.tokenizer) {
      args.push('--tokenizer')
      if (conn.maxProbes !== undefined) args.push('--max-probes', String(conn.maxProbes))
    }
    if (conn.image) args.push('--image')
  }
  args.push('-m', conn.models.join(','))
  if (conn.effort) args.push('-e', conn.effort)
  args.push('--count', String(conn.count))
  args.push('-p', String(conn.parallel))
  args.push('-n', String(conn.repeat))
  args.push('-r', String(conn.retries))
  if (conn.strict) args.push('-s')
  args.push('--timeout', String(conn.timeout))

  const kernel = await getKernelInfo()
  onProgress?.(`开始检测: ${conn.profileName ?? (conn.codexCli ? 'Codex CLI' : conn.baseUrl)} · 模型: ${conn.models.join(', ')}`)

  const result = await spawnFpd(args, {
    apiKey: conn.codexCli ? '' : conn.apiKey,
    onProgress,
    signal,
  })

  if (!result.parsed) {
    const errDetail = result.stderr.trim() || result.stdout.trim() || `退出码 ${result.exitCode}`
    throw new Error(result.cancelled ? '检测已取消。' : `检测失败: ${errDetail}`)
  }

  const secrets = conn.apiKey ? [conn.apiKey] : []
  const safeRaw = redactDeep(result.parsed, secrets)
  const summary = summarizeDetection(safeRaw)

  const historyEntry = await appendHistory(
    {
      source,
      profileId: conn.profileId,
      profileName: conn.profileName,
      baseUrl: conn.codexCli ? 'codex-cli' : conn.baseUrl,
      api: conn.codexCli ? 'codex-cli' : conn.api,
      models: conn.models,
      effort: conn.effort || null,
      tokenizer: conn.tokenizer,
      kernelVersion: kernel.packageVersion,
      bankBuiltAt: kernel.bankBuiltAt,
      exitCode: result.exitCode,
      cancelled: result.cancelled || summary.cancelled,
      summary,
      raw: safeRaw,
    },
    secrets,
  )

  return {
    historyId: historyEntry.id,
    exitCode: result.exitCode,
    cancelled: result.cancelled || summary.cancelled,
    summary,
    raw: safeRaw,
    kernel,
  }
}

export async function runListModels(params, { signal } = {}) {
  const conn = await resolveConnection(params)
  if (conn.codexCli) {
    throw new Error('Codex CLI 模式不支持拉取模型列表。')
  }
  const args = ['models', '--json', '-b', conn.baseUrl, '-a', conn.api]
  const result = await spawnFpd(args, { apiKey: conn.apiKey, signal })
  if (!result.parsed || !Array.isArray(result.parsed.models)) {
    const msg = result.stderr.trim() || result.stdout.trim() || `退出码 ${result.exitCode}`
    throw new Error(`拉取模型列表失败: ${msg}`)
  }
  return {
    profileId: conn.profileId,
    profileName: conn.profileName,
    baseUrl: conn.baseUrl,
    api: conn.api,
    models: result.parsed.models,
  }
}

export async function runTokenizerProbe(params, { onProgress, signal } = {}) {
  const conn = await resolveConnection(params)
  if (conn.codexCli) {
    throw new Error('Codex CLI 模式不支持分词器探测。')
  }
  const model = conn.models[0]
  if (!model) {
    throw new Error('请指定一个待测模型名称。')
  }
  const args = ['tokenizer', '--json', '-b', conn.baseUrl, '-m', model, '-a', conn.api]
  if (conn.effort) args.push('-e', conn.effort)
  if (conn.serviceTier) args.push('-t', conn.serviceTier)
  if (conn.maxProbes !== undefined) args.push('--max-probes', String(conn.maxProbes))
  if (params.timeout !== undefined) args.push('--timeout', String(conn.timeout))

  const result = await spawnFpd(args, { apiKey: conn.apiKey, onProgress, signal })
  if (!result.parsed) {
    const msg = result.stderr.trim() || result.stdout.trim() || `退出码 ${result.exitCode}`
    throw new Error(result.cancelled ? '分词器探测已取消。' : `分词器探测失败: ${msg}`)
  }
  const secrets = conn.apiKey ? [conn.apiKey] : []
  return {
    exitCode: result.exitCode,
    cancelled: result.cancelled,
    report: redactDeep(result.parsed, secrets),
  }
}

export async function checkUpdate() {
  const kernel = await getKernelInfo()
  const currentVersion = kernel.packageVersion
  const errors = []
  for (const url of REGISTRIES) {
    try {
      const res = await fetch(url, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(8000),
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const data = await res.json()
      const latestVersion = typeof data?.version === 'string' ? data.version : null
      if (!latestVersion) throw new Error('响应缺少 version 字段')
      return {
        currentVersion,
        latestVersion,
        updateAvailable: Boolean(currentVersion && latestVersion !== currentVersion),
        registryUsed: url,
        kernel,
      }
    } catch (err) {
      errors.push(`${url}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  throw new Error(`检查更新失败: ${errors.join('; ')}`)
}

const UPDATE_LOCK_PATH = join(STATE_DIR, '.update.lock')
const UPDATE_LOCK_STALE_MS = 5 * 60 * 1000

let autoUpdatePromise = null
let autoUpdateState = {
  status: 'idle',
  reason: null,
  startedAt: null,
  finishedAt: null,
  previousVersion: null,
  currentVersion: null,
  latestVersion: null,
  updated: false,
  message: '',
  error: null,
}

export function getAutoUpdateState() {
  return { ...autoUpdateState }
}

async function acquireUpdateLock() {
  await mkdir(STATE_DIR, { recursive: true })
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const handle = await open(UPDATE_LOCK_PATH, 'wx')
      try {
        await handle.writeFile(JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }) + '\n', 'utf8')
      } finally {
        await handle.close()
      }
      return true
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err
      if (attempt === 0) {
        try {
          const info = await stat(UPDATE_LOCK_PATH)
          if (Date.now() - info.mtimeMs > UPDATE_LOCK_STALE_MS) {
            await rm(UPDATE_LOCK_PATH, { force: true })
            continue
          }
        } catch {
          continue
        }
      }
      return false
    }
  }
  return false
}

async function releaseUpdateLock() {
  await rm(UPDATE_LOCK_PATH, { force: true }).catch(() => {})
}

function deriveRegistryBase(registryUsed) {
  if (typeof registryUsed === 'string' && registryUsed.includes('npmmirror.com')) {
    return 'https://registry.npmmirror.com'
  }
  return null
}

function createBusyError() {
  const err = new Error('已有另一个更新任务正在进行中，请稍候。')
  err.code = 'UPDATE_BUSY'
  return err
}

export async function applyUpdate({ onProgress, registry } = {}) {
  const locked = await acquireUpdateLock()
  if (!locked) {
    throw createBusyError()
  }
  try {
    return await new Promise(async (resolve, reject) => {
      try {
        const before = await getKernelInfo()
        const isWin = process.platform === 'win32'
        const registryArg = registry ? ` --registry=${registry}` : ''
        const cmd = isWin ? 'cmd.exe' : 'npm'
        const args = isWin
          ? ['/d', '/s', '/c', `npm install lmfpd@latest --no-audit --no-fund${registryArg}`]
          : ['install', 'lmfpd@latest', '--no-audit', '--no-fund', ...(registry ? [`--registry=${registry}`] : [])]

        onProgress?.(`正在更新 lmfpd（当前版本 ${before.packageVersion ?? '未知'}）...`)
        const child = spawn(cmd, args, {
          cwd: STUDIO_ROOT,
          env: process.env,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        })

        let combined = ''
        const forward = chunk => {
          const text = chunk.toString('utf8')
          combined += text
          if (onProgress) {
            for (const line of text.split(/\r?\n/)) {
              if (line.trim()) onProgress(line.trim())
            }
          }
        }
        child.stdout.on('data', forward)
        child.stderr.on('data', forward)
        child.on('error', err => reject(new Error(`执行 npm 更新失败: ${err.message}`)))
        child.on('close', async code => {
          if (code !== 0) {
            reject(new Error(`更新失败 (退出码 ${code}): ${combined.trim().slice(-500)}`))
            return
          }
          const after = await getKernelInfo()
          resolve({
            previousVersion: before.packageVersion,
            currentVersion: after.packageVersion,
            updated: before.packageVersion !== after.packageVersion || before.bankSha256 !== after.bankSha256,
            kernel: after,
          })
        })
      } catch (err) {
        reject(err)
      }
    })
  } finally {
    await releaseUpdateLock()
  }
}

export function runAutoUpdate({ reason = 'startup', onProgress } = {}) {
  if (process.env.DUBIAS_NO_AUTO_UPDATE === '1') {
    autoUpdateState = {
      ...autoUpdateState,
      status: 'disabled',
      reason,
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      updated: false,
      message: '已通过 DUBIAS_NO_AUTO_UPDATE=1 禁用自动更新。',
      error: null,
    }
    return Promise.resolve(getAutoUpdateState())
  }

  if (autoUpdatePromise) {
    return autoUpdatePromise
  }

  autoUpdatePromise = (async () => {
    const startedAt = new Date().toISOString()
    autoUpdateState = {
      status: 'checking',
      reason,
      startedAt,
      finishedAt: null,
      previousVersion: autoUpdateState.currentVersion,
      currentVersion: autoUpdateState.currentVersion,
      latestVersion: null,
      updated: false,
      message: '正在检查模型库更新…',
      error: null,
    }
    onProgress?.(autoUpdateState.message)

    try {
      const check = await checkUpdate()
      autoUpdateState = {
        ...autoUpdateState,
        previousVersion: check.currentVersion,
        currentVersion: check.currentVersion,
        latestVersion: check.latestVersion,
      }

      if (!check.updateAvailable) {
        autoUpdateState = {
          ...autoUpdateState,
          status: 'up_to_date',
          finishedAt: new Date().toISOString(),
          updated: false,
          message: `模型库已是最新 (v${check.currentVersion})`,
          error: null,
        }
        onProgress?.(autoUpdateState.message)
        return getAutoUpdateState()
      }

      autoUpdateState = {
        ...autoUpdateState,
        status: 'updating',
        message: `发现新版 v${check.latestVersion}，正在自动更新模型库…`,
      }
      onProgress?.(autoUpdateState.message)

      const registry = deriveRegistryBase(check.registryUsed)
      const res = await applyUpdate({ onProgress, registry })
      autoUpdateState = {
        ...autoUpdateState,
        status: 'updated',
        finishedAt: new Date().toISOString(),
        previousVersion: res.previousVersion,
        currentVersion: res.currentVersion,
        updated: true,
        message: `已自动更新至 v${res.currentVersion}（参考库 ${res.kernel?.bankModelCount ?? '?'} 模型）`,
        error: null,
      }
      onProgress?.(autoUpdateState.message)
      return getAutoUpdateState()
    } catch (err) {
      if (err?.code === 'UPDATE_BUSY') {
        autoUpdateState = {
          ...autoUpdateState,
          status: 'busy',
          finishedAt: new Date().toISOString(),
          updated: false,
          message: '另一进程正在更新模型库',
          error: null,
        }
        onProgress?.(autoUpdateState.message)
        return getAutoUpdateState()
      }
      const message = err instanceof Error ? err.message : String(err)
      autoUpdateState = {
        ...autoUpdateState,
        status: 'error',
        finishedAt: new Date().toISOString(),
        updated: false,
        message: '自动检查更新失败，继续使用本地模型库',
        error: message,
      }
      onProgress?.(`${autoUpdateState.message}: ${message}`)
      return getAutoUpdateState()
    } finally {
      autoUpdatePromise = null
    }
  })()

  return autoUpdatePromise
}

export const RUNNER_DIR = dirname(fileURLToPath(import.meta.url))
