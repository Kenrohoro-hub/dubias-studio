import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import http from 'node:http'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  STUDIO_ROOT,
  clearHistory,
  deleteProfile,
  findProfile,
  getHistoryItem,
  listHistory,
  listProfiles,
  upsertProfile,
} from './config.mjs'
import {
  applyUpdate,
  checkUpdate,
  getAutoUpdateState,
  getKernelInfo,
  runAutoUpdate,
  runDetect,
  runListModels,
} from './runner.mjs'

const HOST = '127.0.0.1'
const PORT = Number(process.env.DUBIAS_STUDIO_PORT || 3789)
const URL_BASE = `http://${HOST}:${PORT}`
const PUBLIC_INDEX = join(dirname(fileURLToPath(import.meta.url)), 'public', 'index.html')
const MAX_BODY_BYTES = 2 * 1024 * 1024
const MAX_JOBS = 20

const jobs = new Map()
const jobOrder = []

function trackJob(job) {
  jobs.set(job.id, job)
  jobOrder.push(job.id)
  while (jobOrder.length > MAX_JOBS) {
    const oldestId = jobOrder.shift()
    const oldest = jobs.get(oldestId)
    if (oldest && oldest.status !== 'running') {
      jobs.delete(oldestId)
    } else if (oldest) {
      jobOrder.push(oldestId)
      break
    }
  }
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  })
  res.end(body)
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', chunk => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        reject(new Error('请求体过大（超过 2 MB 限制）。'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (!raw) {
        resolve({})
        return
      }
      try {
        resolve(JSON.parse(raw))
      } catch {
        reject(new Error('无效的 JSON 请求体。'))
      }
    })
    req.on('error', err => reject(err))
  })
}

function openBrowser(url) {
  try {
    if (process.platform === 'win32') {
      spawn('cmd.exe', ['/d', '/s', '/c', 'start', '""', url], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      }).unref()
    } else if (process.platform === 'darwin') {
      spawn('open', [url], { detached: true, stdio: 'ignore' }).unref()
    } else {
      spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref()
    }
  } catch {
    // Non-fatal; user can open the printed URL manually.
  }
}

async function isAlreadyRunning() {
  try {
    const res = await fetch(`${URL_BASE}/api/status`, {
      signal: AbortSignal.timeout(800),
    })
    if (!res.ok) return false
    const data = await res.json()
    return data?.app === 'dubias-studio'
  } catch {
    return false
  }
}

function startDetectionJob(payload) {
  const id = `job-${Date.now()}-${randomBytes(3).toString('hex')}`
  const abortController = new AbortController()
  const job = {
    id,
    status: 'running',
    mode: payload.mode === 'batch' ? 'batch' : 'single',
    startedAt: new Date().toISOString(),
    finishedAt: null,
    currentTarget: null,
    completedTargets: 0,
    totalTargets: 0,
    logs: [],
    results: [],
    error: null,
    abortController,
  }
  trackJob(job)

  const pushLog = line => {
    job.logs.push(`[${new Date().toLocaleTimeString('zh-CN', { hour12: false })}] ${line}`)
    if (job.logs.length > 300) {
      job.logs.splice(0, job.logs.length - 300)
    }
  }

  ;(async () => {
    try {
      if (job.mode === 'batch') {
        const allProfiles = await listProfiles({ includeSecrets: false })
        const selectedIds = Array.isArray(payload.profileIds) && payload.profileIds.length
          ? new Set(payload.profileIds.map(String))
          : null
        const targets = selectedIds
          ? allProfiles.filter(p => selectedIds.has(p.id))
          : allProfiles
        const runnable = targets.filter(p => p.hasApiKey && p.defaultModels?.length)
        if (!runnable.length) {
          throw new Error('没有可批量检测的渠道（需要同时保存了 API Key 和默认待测模型）。')
        }
        job.totalTargets = runnable.length
        for (const p of runnable) {
          if (abortController.signal.aborted) break
          job.currentTarget = `${p.name} (${p.defaultModels.join(', ')})`
          pushLog(`>>> 开始渠道: ${p.name}`)
          try {
            const out = await runDetect(
              { profileId: p.id },
              {
                source: 'panel-batch',
                signal: abortController.signal,
                onProgress: pushLog,
              },
            )
            job.results.push({
              profileId: p.id,
              profileName: p.name,
              historyId: out.historyId,
              cancelled: out.cancelled,
              summary: out.summary,
              raw: out.raw,
              error: null,
            })
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err)
            pushLog(`!!! 渠道 ${p.name} 失败: ${msg}`)
            job.results.push({
              profileId: p.id,
              profileName: p.name,
              historyId: null,
              cancelled: abortController.signal.aborted,
              summary: null,
              raw: null,
              error: msg,
            })
          }
          job.completedTargets += 1
        }
      } else {
        job.totalTargets = 1
        const targetLabel = payload.profileName || payload.profileId || payload.baseUrl || '临时检测'
        job.currentTarget = String(targetLabel)
        const out = await runDetect(
          {
            profileId: payload.profileId || undefined,
            baseUrl: payload.baseUrl || undefined,
            apiKey: payload.apiKey || undefined,
            api: payload.api || undefined,
            models: payload.models,
            effort: payload.effort,
            serviceTier: payload.serviceTier,
            count: payload.count,
            repeat: payload.repeat,
            retries: payload.retries,
            strict: payload.strict,
            tokenizer: payload.tokenizer,
            maxProbes: payload.maxProbes,
            timeout: payload.timeout,
            image: payload.image,
          },
          {
            source: 'panel',
            signal: abortController.signal,
            onProgress: pushLog,
          },
        )
        const prof = payload.profileId ? await findProfile(payload.profileId) : null
        job.results.push({
          profileId: prof?.id ?? null,
          profileName: prof?.name ?? null,
          historyId: out.historyId,
          cancelled: out.cancelled,
          summary: out.summary,
          raw: out.raw,
          error: null,
        })
        job.completedTargets = 1
      }

      if (abortController.signal.aborted) {
        job.status = 'cancelled'
        pushLog('任务已取消。')
      } else {
        job.status = 'done'
        pushLog('全部检测任务已完成。')
      }
    } catch (err) {
      if (abortController.signal.aborted) {
        job.status = 'cancelled'
        pushLog('任务已取消。')
      } else {
        job.status = 'error'
        job.error = err instanceof Error ? err.message : String(err)
        pushLog(`错误: ${job.error}`)
      }
    } finally {
      job.finishedAt = new Date().toISOString()
      job.currentTarget = null
    }
  })()

  return job
}

function serializeJob(job) {
  return {
    id: job.id,
    status: job.status,
    mode: job.mode,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    currentTarget: job.currentTarget,
    completedTargets: job.completedTargets,
    totalTargets: job.totalTargets,
    logs: job.logs,
    results: job.results,
    error: job.error,
  }
}

async function handleRequest(req, res) {
  const url = new URL(req.url ?? '/', URL_BASE)
  const path = url.pathname
  const method = req.method ?? 'GET'

  try {
    if (method === 'GET' && (path === '/' || path === '/index.html')) {
      const html = await readFile(PUBLIC_INDEX, 'utf8')
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
      })
      res.end(html)
      return
    }

    if (method === 'GET' && path === '/api/status') {
      const [kernel, profiles, history] = await Promise.all([
        getKernelInfo(),
        listProfiles({ includeSecrets: false }),
        listHistory(100),
      ])
      sendJson(res, 200, {
        app: 'dubias-studio',
        port: PORT,
        url: URL_BASE,
        studioRoot: STUDIO_ROOT,
        kernel,
        autoUpdate: getAutoUpdateState(),
        profileCount: profiles.length,
        historyCount: history.length,
      })
      return
    }

    if (method === 'GET' && path === '/api/profiles') {
      const profiles = await listProfiles({ includeSecrets: false })
      sendJson(res, 200, { profiles })
      return
    }

    if (method === 'POST' && path === '/api/profiles') {
      const body = await readJsonBody(req)
      const profile = await upsertProfile(body)
      sendJson(res, 200, { profile })
      return
    }

    if (method === 'DELETE' && path.startsWith('/api/profiles/')) {
      const id = decodeURIComponent(path.slice('/api/profiles/'.length))
      const result = await deleteProfile(id)
      sendJson(res, 200, result)
      return
    }

    if (method === 'POST' && path === '/api/models') {
      const body = await readJsonBody(req)
      const result = await runListModels({
        profileId: body.profileId,
        baseUrl: body.baseUrl,
        apiKey: body.apiKey,
        api: body.api,
      })
      sendJson(res, 200, result)
      return
    }

    if (method === 'POST' && path === '/api/detect/start') {
      const body = await readJsonBody(req)
      const job = startDetectionJob(body)
      sendJson(res, 202, { jobId: job.id, job: serializeJob(job) })
      return
    }

    if (method === 'GET' && path.startsWith('/api/detect/')) {
      const jobId = decodeURIComponent(path.slice('/api/detect/'.length))
      const job = jobs.get(jobId)
      if (!job) {
        sendJson(res, 404, { error: '找不到指定的检测任务。' })
        return
      }
      sendJson(res, 200, serializeJob(job))
      return
    }

    if (method === 'POST' && /^\/api\/detect\/[^/]+\/cancel$/.test(path)) {
      const jobId = decodeURIComponent(path.split('/')[3])
      const job = jobs.get(jobId)
      if (!job) {
        sendJson(res, 404, { error: '找不到指定的检测任务。' })
        return
      }
      if (job.status === 'running') {
        job.abortController.abort()
      }
      sendJson(res, 200, { cancelled: true, jobId })
      return
    }

    if (method === 'GET' && path === '/api/history') {
      const limit = Number(url.searchParams.get('limit') || 30)
      const items = await listHistory(limit)
      sendJson(res, 200, { items })
      return
    }

    if (method === 'GET' && path.startsWith('/api/history/')) {
      const id = decodeURIComponent(path.slice('/api/history/'.length))
      const item = await getHistoryItem(id)
      if (!item) {
        sendJson(res, 404, { error: '找不到该历史记录。' })
        return
      }
      sendJson(res, 200, { item })
      return
    }

    if (method === 'DELETE' && path === '/api/history') {
      const result = await clearHistory()
      sendJson(res, 200, result)
      return
    }

    if (method === 'POST' && path === '/api/update/auto') {
      void runAutoUpdate({
        reason: 'reopen',
        onProgress: line => console.log(`[自动更新] ${line}`),
      })
      sendJson(res, 202, { autoUpdate: getAutoUpdateState() })
      return
    }

    if (method === 'POST' && path === '/api/update/check') {
      const info = await checkUpdate()
      sendJson(res, 200, info)
      return
    }

    if (method === 'POST' && path === '/api/update/apply') {
      const logs = []
      const result = await applyUpdate({ onProgress: line => logs.push(line) })
      sendJson(res, 200, { ...result, logs })
      return
    }

    sendJson(res, 404, { error: `未知接口: ${method} ${path}` })
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    sendJson(res, 400, { error: message })
  }
}

const shouldOpen = process.argv.includes('--open')

async function main() {
  if (shouldOpen && await isAlreadyRunning()) {
    console.log(`Dubias 本地检测面板已在运行: ${URL_BASE}`)
    await fetch(`${URL_BASE}/api/update/auto`, {
      method: 'POST',
      signal: AbortSignal.timeout(800),
    }).catch(() => {})
    openBrowser(URL_BASE)
    return
  }

  const server = http.createServer(handleRequest)
  server.on('error', err => {
    if (err && err.code === 'EADDRINUSE') {
      console.error(`端口 ${PORT} 已被占用，可通过环境变量 DUBIAS_STUDIO_PORT 更换端口。`)
    } else {
      console.error('服务启动失败:', err)
    }
    process.exit(1)
  })

  server.listen(PORT, HOST, () => {
    console.log(`Dubias 本地检测面板已启动: ${URL_BASE}`)
    console.log(`按 Ctrl+C 停止服务。`)
    if (shouldOpen) {
      openBrowser(URL_BASE)
    }
    void runAutoUpdate({
      reason: 'panel-startup',
      onProgress: line => console.log(`[自动更新] ${line}`),
    })
  })

  const shutdown = () => {
    for (const job of jobs.values()) {
      if (job.status === 'running') job.abortController.abort()
    }
    server.close(() => process.exit(0))
    setTimeout(() => process.exit(0), 2000).unref()
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}

main()
