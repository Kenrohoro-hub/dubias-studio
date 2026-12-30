import { spawnSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url))
const STUDIO_ROOT = dirname(SCRIPTS_DIR)
const MCP_CONFIG_PATH = join(STUDIO_ROOT, 'plugins', 'dubias', 'codex.mcp.json')
const MCP_ENTRY = join(STUDIO_ROOT, 'src', 'mcp-server.mjs')
const PLUGIN_SELECTOR = 'dubias@dubias-local'

function runCodex(args, { allowFail = false } = {}) {
  const isWin = process.platform === 'win32'
  const result = isWin
    ? spawnSync('cmd.exe', ['/d', '/s', '/c', ['codex', ...args.map(a => (/\s/.test(a) ? `"${a}"` : a))].join(' ')], {
      cwd: STUDIO_ROOT,
      encoding: 'utf8',
      stdio: 'pipe',
    })
    : spawnSync('codex', args, {
      cwd: STUDIO_ROOT,
      encoding: 'utf8',
      stdio: 'pipe',
    })

  if (result.stdout) process.stdout.write(result.stdout)
  if (result.stderr) process.stderr.write(result.stderr)

  if (result.error) {
    if (allowFail) return { ok: false, status: 1, output: result.error.message }
    throw new Error(`无法调用 codex CLI，请确认已安装 OpenAI Codex CLI 并在 PATH 中可用: ${result.error.message}`)
  }

  const combined = `${result.stdout ?? ''}\n${result.stderr ?? ''}`
  if (result.status !== 0 && !allowFail) {
    throw new Error(`codex ${args.join(' ')} 执行失败 (退出码 ${result.status ?? 'unknown'})`)
  }
  return { ok: result.status === 0, status: result.status ?? 1, output: combined }
}

const isUninstall = process.argv.includes('--uninstall')

if (isUninstall) {
  console.log(`正在从 Codex 卸载插件 ${PLUGIN_SELECTOR}...`)
  runCodex(['plugin', 'remove', PLUGIN_SELECTOR], { allowFail: true })
  console.log('卸载流程完成。')
  process.exit(0)
}

const mcpConfig = {
  mcpServers: {
    dubias: {
      command: process.execPath,
      args: [MCP_ENTRY],
      startup_timeout_sec: 60,
    },
  },
}

writeFileSync(MCP_CONFIG_PATH, JSON.stringify(mcpConfig, null, 2) + '\n', 'utf8')
console.log(`已生成本机 MCP 配置: ${MCP_CONFIG_PATH}`)

console.log(`正在注册本地 Marketplace: ${STUDIO_ROOT}`)
const marketRes = runCodex(['plugin', 'marketplace', 'add', STUDIO_ROOT], { allowFail: true })
if (!marketRes.ok && !/already/i.test(marketRes.output)) {
  console.error('提示: 注册 Marketplace 返回非零状态，继续尝试安装插件...')
}

// Remove any previously cached copy so updated SKILL.md / manifest take effect cleanly.
runCodex(['plugin', 'remove', PLUGIN_SELECTOR], { allowFail: true })

console.log(`正在安装插件 ${PLUGIN_SELECTOR}...`)
runCodex(['plugin', 'add', PLUGIN_SELECTOR])

console.log('')
console.log('安装完成！请新开或重启 Codex 会话后使用：')
console.log('  • 「用 dubias 不用 API 自测一下你自己是什么模型」')
console.log('  • 「用 dubias 列出已保存的 API 渠道」')
console.log('  • 「检查并更新本机 dubias 模型库」')
