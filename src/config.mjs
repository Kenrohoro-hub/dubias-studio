import { randomBytes } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const SRC_DIR = dirname(fileURLToPath(import.meta.url))
export const STUDIO_ROOT = dirname(SRC_DIR)
export const STATE_DIR = join(STUDIO_ROOT, 'state')
export const PROFILES_PATH = join(STATE_DIR, 'profiles.json')
export const HISTORY_PATH = join(STATE_DIR, 'history.json')

const MAX_HISTORY_ITEMS = 100
const VALID_APIS = new Set(['responses', 'chatcompletion', 'message', 'gemini'])

export function normalizeApi(value) {
  const raw = String(value ?? 'responses').trim().toLowerCase()
  if (raw === 'cc' || raw === 'chat_completions' || raw === 'chat-completions' || raw === 'chatcompletion' || raw === 'chat') {
    return 'chatcompletion'
  }
  if (raw === 'messages' || raw === 'message' || raw === 'anthropic') {
    return 'message'
  }
  if (raw === 'gemini' || raw === 'google') {
    return 'gemini'
  }
  if (raw === 'responses' || raw === 'response' || raw === 'openai') {
    return 'responses'
  }
  return VALID_APIS.has(raw) ? raw : 'responses'
}

export function normalizeModels(input) {
  if (Array.isArray(input)) {
    return [...new Set(input.map(item => String(item ?? '').trim()).filter(Boolean))]
  }
  if (typeof input === 'string') {
    return [...new Set(input.split(/[\r\n,，]+/).map(item => item.trim()).filter(Boolean))]
  }
  return []
}

export function maskKey(key) {
  const s = String(key ?? '')
  if (!s) return ''
  if (s.length <= 10) return '****'
  return `${s.slice(0, 4)}...${s.slice(-4)}`
}

export function redactText(text, secrets = []) {
  let out = String(text ?? '')
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length >= 4) {
      out = out.replaceAll(secret, '[REDACTED]')
    }
  }
  return out
}

export function redactDeep(value, secrets = []) {
  const cleanSecrets = secrets.filter(s => typeof s === 'string' && s.length >= 4)
  if (!cleanSecrets.length) return value
  const walk = item => {
    if (typeof item === 'string') return redactText(item, cleanSecrets)
    if (Array.isArray(item)) return item.map(walk)
    if (item && typeof item === 'object') {
      const copy = {}
      for (const [k, v] of Object.entries(item)) {
        if (k === 'apiKey' || k === 'api_key') continue
        copy[k] = walk(v)
      }
      return copy
    }
    return item
  }
  return walk(value)
}

async function readJsonFile(path, fallback) {
  try {
    const raw = await readFile(path, 'utf8')
    return JSON.parse(raw)
  } catch (err) {
    if (err && err.code === 'ENOENT') return fallback
    throw new Error(`无法读取状态文件 ${path}: ${err instanceof Error ? err.message : String(err)}`)
  }
}

async function writeJsonAtomic(path, data) {
  await mkdir(dirname(path), { recursive: true })
  const tempPath = `${path}.tmp-${randomBytes(6).toString('hex')}`
  try {
    await writeFile(tempPath, JSON.stringify(data, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
    await rename(tempPath, path)
  } catch (err) {
    await rm(tempPath, { force: true }).catch(() => {})
    throw err
  }
}

function makeSlugId(name) {
  const base = String(name ?? 'channel')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24) || 'channel'
  return `${base}-${randomBytes(3).toString('hex')}`
}

function toPublicProfile(profile) {
  const { apiKey, ...rest } = profile
  return {
    ...rest,
    hasApiKey: Boolean(apiKey),
    apiKeyMasked: maskKey(apiKey),
  }
}

async function readProfilesStore() {
  const store = await readJsonFile(PROFILES_PATH, { version: 1, profiles: [] })
  if (!store || !Array.isArray(store.profiles)) {
    return { version: 1, profiles: [] }
  }
  return store
}

export async function listProfiles({ includeSecrets = false } = {}) {
  const store = await readProfilesStore()
  return includeSecrets ? store.profiles : store.profiles.map(toPublicProfile)
}

export async function findProfile(idOrName) {
  const needle = String(idOrName ?? '').trim().toLowerCase()
  if (!needle) return undefined
  const store = await readProfilesStore()
  return store.profiles.find(p => p.id.toLowerCase() === needle)
    ?? store.profiles.find(p => p.name.toLowerCase() === needle)
}

export async function upsertProfile(input) {
  if (!input || typeof input !== 'object') {
    throw new Error('无效的渠道配置对象。')
  }
  const name = String(input.name ?? '').trim()
  const baseUrl = String(input.baseUrl ?? '').trim()
  if (!name) throw new Error('渠道名称不能为空。')
  if (!baseUrl) throw new Error('Base URL 不能为空。')

  const store = await readProfilesStore()
  const requestedId = String(input.id ?? '').trim()
  const existingIndex = requestedId ? store.profiles.findIndex(p => p.id === requestedId) : -1
  const existing = existingIndex >= 0 ? store.profiles[existingIndex] : undefined

  const providedKey = typeof input.apiKey === 'string' ? input.apiKey.trim() : ''
  const apiKey = providedKey ? providedKey : (existing?.apiKey ?? '')

  const countNum = Number(input.count ?? existing?.count ?? 3)
  const repeatNum = Number(input.repeat ?? existing?.repeat ?? 1)
  const profile = {
    id: existing?.id ?? (requestedId || makeSlugId(name)),
    name,
    baseUrl,
    apiKey,
    api: normalizeApi(input.api ?? existing?.api ?? 'responses'),
    defaultModels: normalizeModels(input.defaultModels ?? input.models ?? existing?.defaultModels ?? []),
    effort: String(input.effort ?? existing?.effort ?? '').trim(),
    serviceTier: String(input.serviceTier ?? existing?.serviceTier ?? '').trim(),
    count: Number.isInteger(countNum) && countNum >= 1 && countNum <= 3 ? countNum : 3,
    repeat: Number.isInteger(repeatNum) && repeatNum >= 1 && repeatNum <= 20 ? repeatNum : 1,
    tokenizer: Boolean(input.tokenizer ?? existing?.tokenizer ?? false),
    notes: String(input.notes ?? existing?.notes ?? '').trim(),
    updatedAt: new Date().toISOString(),
  }

  if (existingIndex >= 0) {
    store.profiles[existingIndex] = profile
  } else {
    store.profiles.push(profile)
  }

  await writeJsonAtomic(PROFILES_PATH, store)
  return toPublicProfile(profile)
}

export async function deleteProfile(id) {
  const target = String(id ?? '').trim()
  if (!target) throw new Error('缺少渠道 ID。')
  const store = await readProfilesStore()
  const nextProfiles = store.profiles.filter(p => p.id !== target)
  const deleted = nextProfiles.length !== store.profiles.length
  if (deleted) {
    store.profiles = nextProfiles
    await writeJsonAtomic(PROFILES_PATH, store)
  }
  return { deleted, id: target }
}

async function readHistoryStore() {
  const store = await readJsonFile(HISTORY_PATH, { version: 1, items: [] })
  if (!store || !Array.isArray(store.items)) {
    return { version: 1, items: [] }
  }
  return store
}

export async function appendHistory(item, secretsToRedact = []) {
  const store = await readHistoryStore()
  const id = item.id || `run-${Date.now()}-${randomBytes(3).toString('hex')}`
  const safeItem = redactDeep(
    {
      ...item,
      id,
      createdAt: item.createdAt || new Date().toISOString(),
    },
    secretsToRedact,
  )
  store.items.unshift(safeItem)
  if (store.items.length > MAX_HISTORY_ITEMS) {
    store.items = store.items.slice(0, MAX_HISTORY_ITEMS)
  }
  await writeJsonAtomic(HISTORY_PATH, store)
  return safeItem
}

export async function listHistory(limit = 30) {
  const store = await readHistoryStore()
  const cap = Number.isFinite(limit) && limit > 0 ? Math.min(Math.floor(limit), MAX_HISTORY_ITEMS) : 30
  return store.items.slice(0, cap).map(({ raw, ...rest }) => rest)
}

export async function getHistoryItem(id) {
  const store = await readHistoryStore()
  return store.items.find(item => item.id === id)
}

export async function clearHistory() {
  await writeJsonAtomic(HISTORY_PATH, { version: 1, items: [] })
  return { cleared: true }
}
