import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LocationMismatchError, ServerNotEnabledError, UnknownServerError, setup } from '../runtime.mjs'
import { enabledServers, withEnabled } from '../rules.mjs'

async function host(t, { connectTimeoutMs, brokenLog = false, subscribe } = {}) {
  const folder = await mkdtemp(join(tmpdir(), 'session-mcp-test-'))
  t.after(() => rm(folder, { recursive: true, force: true }))
  const configurations = new Map([['alpha', { disabled: false }], ['beta', { disabled: false }]])
  const sessions = new Map(['one', 'two', 'child'].map((id) => [id, {
    id, location: { directory: '/fixture' }, permissions: [], ...(id === 'child' ? { parentID: 'one' } : {}),
  }]))
  const hooks = new Map()
  const tools = new Map()
  const storage = new Map()
  const histories = new Map()
  let transform
  const editor = { list: () => [...configurations], update: (name, change) => change(configurations.get(name)) }
  let agentTransform
  let agentReloads = 0
  const agents = new Map([['build', { id: 'build', permissions: [] }]])
  const agentEditor = { list: () => [...agents.values()], update: (id, change) => change(agents.get(id)) }
  const ctx = {
    location: { directory: '/fixture' },
    storage: { get: async (key) => storage.get(key), set: async (key, value) => storage.set(key, value) },
    mcp: {
      transform: async (callback) => { transform = callback; callback(editor); return { dispose() {} } },
      reload: async () => transform(editor),
      list: async () => ({ data: [...configurations].map(([name, config]) => ({ name, status: { status: config.disabled ? 'disabled' : 'connected' } })) }),
    },
    agent: {
      reload: async () => { agentReloads += 1 },
      transform: async (callback) => { agentTransform = callback; callback(agentEditor); return { dispose() {} } },
    },
    session: {
      list: async () => ({ data: [...sessions.values()].map((s) => structuredClone(s)), cursor: {} }),
      context: async ({ sessionID }) => histories.get(sessionID) ?? [],
      get: async ({ sessionID }) => structuredClone(sessions.get(sessionID)),
      update: async ({ sessionID, ...change }) => Object.assign(sessions.get(sessionID), change),
      hook: async (name, callback) => { hooks.set(name, callback); return { dispose() {} } },
    },
    tool: { transform: async (callback) => { callback({ add: (tool) => tools.set(tool.name, tool) }); return { dispose() {} } } },
    event: { subscribe: subscribe ?? (async function* ({ signal }) { await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true })) }) },
  }
  // Путь к файлу вместо каталога: любая запись журнала падает.
  const logDir = brokenLog ? join(folder, 'not-a-directory') : folder
  if (brokenLog) await writeFile(logDir, '')
  const plugin = await setup(ctx, logDir, { connectTimeoutMs })
  t.after(() => plugin.cleanup())
  return {
    ...plugin, configurations, sessions, hooks, tools, ctx, folder, histories, agents,
    readLog: () => readFile(join(folder, 'plugin.log'), 'utf8'),
    agentReloads: () => agentReloads,
    transformAgents: () => agentTransform(agentEditor),
  }
}

test('catalog change does not reload agents', async (t) => {
  const h = await host(t)
  h.configurations.set('gamma', { disabled: false })
  await h.ctx.mcp.reload()
  assert.equal(h.agentReloads(), 0)
})

test('agent transform denies every server after the catalog loads', async (t) => {
  const h = await host(t)
  h.configurations.set('gamma', { disabled: false })
  await h.ctx.mcp.reload()
  h.agents.get('build').permissions = []
  h.transformAgents()
  const denied = h.agents.get('build').permissions.filter((r) => r.effect === 'deny')
  assert.equal(denied.length, h.agents.get('build').permissions.length)
  for (const server of ['alpha', 'beta', 'gamma']) {
    assert.ok(denied.some((r) => r.action === `${server}_*`), `no deny rule for ${server}`)
  }
})

const sessionTool = (h) => h.tools.get('mcp_session')
const callSession = (h, input, sessionID = 'one') =>
  sessionTool(h).execute(input, { sessionID, agent: 'build', messageID: 'msg-1', id: 'call-1' })
const enabledIn = (h, id) => enabledServers(h.sessions.get(id).permissions, ['alpha', 'beta'])

test('mcp_session uses strict input and is not exposed to Code Mode', async (t) => {
  const tool = sessionTool(await host(t))
  assert.deepEqual(tool.options, { codemode: false })
  assert.equal(tool.input.additionalProperties, false)
  assert.equal(tool.input.properties.enable.uniqueItems, true)
  assert.equal(tool.input.properties.disable.items.minLength, 1)
})

test('mcp_session enables and holds the new servers', async (t) => {
  const h = await host(t)
  const { content } = await callSession(h, { enable: ['alpha', 'beta'] })
  assert.deepEqual(enabledIn(h, 'one'), ['alpha', 'beta'])
  assert.equal(h.configurations.get('alpha').disabled, false)
  assert.match(content, /Включены: alpha, beta/)
  assert.match(content, /alpha: включён, connected/)
  assert.match(content, /не проверено/)
})

test('disabling and re-enabling an already enabled server in one call', async (t) => {
  const h = await host(t)
  await h.api.setEnabled('one', 'alpha', true)
  await h.api.setEnabled('one', 'beta', true)
  const { content } = await callSession(h, { enable: ['alpha'], disable: ['beta'] })
  assert.deepEqual(enabledIn(h, 'one'), ['alpha'])
  assert.match(content, /Уже были включены; статус подключения ниже: alpha/)
  assert.match(content, /Выключены: beta/)
  assert.equal(h.configurations.get('beta').disabled, true)
})

test('re-enabling an allowed server without a holder restores it', async (t) => {
  const h = await host(t)
  const reload = h.ctx.mcp.reload
  h.ctx.mcp.reload = async () => { throw new Error('reload failed') }
  await assert.rejects(callSession(h, { enable: ['alpha'] }), /reload failed/)
  h.ctx.mcp.reload = reload
  // Права остались allow, держателя нет: сервер выключен в каталоге.
  assert.deepEqual(enabledIn(h, 'one'), ['alpha'])
  assert.equal(h.configurations.get('alpha').disabled, true)
  const { content } = await callSession(h, { enable: ['alpha'] })
  assert.equal(h.configurations.get('alpha').disabled, false)
  assert.match(content, /Уже были включены; статус подключения ниже: alpha/)
  assert.match(content, /alpha: включён, connected/)
})

test('a failure in the middle of mcp_session reports what was applied and keeps the cause', async (t) => {
  const h = await host(t)
  await h.api.setEnabled('one', 'alpha', true)
  const update = h.ctx.session.update
  let calls = 0
  h.ctx.session.update = async (input) => {
    calls += 1
    if (calls === 2) throw new Error('update failed')
    return update(input)
  }
  await assert.rejects(callSession(h, { disable: ['alpha'], enable: ['beta'] }), (error) => {
    assert.match(error.message, /Сбой на сервере beta: update failed/)
    assert.match(error.message, /Выключены до сбоя: alpha/)
    assert.match(error.message, /Включены до сбоя: нет/)
    assert.match(error.message, /Сейчас включены в правах сессии: нет/)
    assert.equal(error.cause.message, 'update failed')
    return true
  })
})

test('a reload failure after permissions were written reports the server as actually enabled', async (t) => {
  const h = await host(t)
  h.ctx.mcp.reload = async () => { throw new Error('reload failed') }
  await assert.rejects(callSession(h, { enable: ['alpha'] }), (error) => {
    assert.match(error.message, /Сбой на сервере alpha: reload failed/)
    assert.match(error.message, /могли быть применены, а подключение не выполнено/)
    assert.match(error.message, /Сейчас включены в правах сессии: alpha/)
    assert.equal(error.cause.message, 'reload failed')
    return true
  })
  assert.deepEqual(enabledIn(h, 'one'), ['alpha'])
})

test('a failure while disabling says the permissions may have been removed', async (t) => {
  const h = await host(t)
  await h.api.setEnabled('one', 'alpha', true)
  h.ctx.mcp.reload = async () => { throw new Error('reload failed') }
  await assert.rejects(callSession(h, { disable: ['alpha'] }), (error) => {
    assert.match(error.message, /Права на alpha могли быть сняты, отключение не завершено/)
    assert.doesNotMatch(error.message, /могли быть применены/)
    return true
  })
})

test('a session.update failure while disabling does not claim the permissions were removed', async (t) => {
  const h = await host(t)
  await h.api.setEnabled('one', 'alpha', true)
  h.ctx.session.update = async () => { throw new Error('update failed') }
  await assert.rejects(callSession(h, { disable: ['alpha'] }), (error) => {
    assert.match(error.message, /Права на alpha могли быть сняты, отключение не завершено/)
    assert.match(error.message, /Сейчас включены в правах сессии: alpha/)
    assert.equal(error.cause.message, 'update failed')
    return true
  })
  assert.deepEqual(enabledIn(h, 'one'), ['alpha'])
})

test('a failure while restoring the connection says the permissions did not change', async (t) => {
  const h = await host(t)
  h.ctx.mcp.reload = async () => { throw new Error('reload failed') }
  await assert.rejects(callSession(h, { enable: ['alpha'] }), /reload failed/)
  await assert.rejects(callSession(h, { enable: ['alpha'] }), (error) => {
    assert.match(error.message, /Права на alpha не менялись, восстановить подключение не удалось/)
    return true
  })
})

test('a server disabled while the call runs is reported as not restored', async (t) => {
  const h = await host(t)
  await h.api.setEnabled('one', 'alpha', true)
  const update = h.ctx.session.update
  h.ctx.session.update = async (input) => {
    const result = await update(input)
    // Пока включается beta, alpha выключают в этой же сессии.
    h.sessions.get('one').permissions = withEnabled(h.sessions.get('one').permissions, ['beta'], ['alpha', 'beta'])
    return result
  }
  await assert.rejects(callSession(h, { enable: ['alpha', 'beta'] }), (error) => {
    assert.match(error.message, /Сервер alpha не восстановлен: его выключили в этой сессии во время вызова/)
    assert.ok(error.cause instanceof ServerNotEnabledError)
    return true
  })
})

test('a failure whose permissions cannot be reread is reported as an AggregateError', async (t) => {
  const h = await host(t)
  h.ctx.session.update = async () => {
    h.ctx.session.get = async () => { throw new Error('get failed') }
    throw new Error('update failed')
  }
  await assert.rejects(callSession(h, { enable: ['alpha'] }), (error) => {
    assert.ok(error instanceof AggregateError)
    assert.deepEqual(error.errors.map((item) => item.message), ['update failed', 'get failed'])
    assert.equal(error.cause.message, 'update failed')
    assert.match(error.message, /Сбой на сервере alpha: update failed/)
    assert.match(error.message, /Фактические права сессии перечитать не удалось: get failed/)
    return true
  })
})

test('mcp_session is rejected in a subagent session', async (t) => {
  const h = await host(t)
  await assert.rejects(callSession(h, { enable: ['alpha'] }, 'child'), /mcp_subagents/)
  assert.deepEqual(enabledIn(h, 'child'), [])
})

test('mcp_session rejects unknown servers and servers listed in both lists', async (t) => {
  const h = await host(t)
  await assert.rejects(callSession(h, { enable: ['nope'] }), /Неизвестные MCP-серверы: nope\. Доступны: alpha, beta/)
  await assert.rejects(callSession(h, { enable: ['alpha'], disable: ['alpha'] }), /одновременно/)
  assert.deepEqual(enabledIn(h, 'one'), [])
})

test('an empty mcp_session call lists servers without changes', async (t) => {
  const h = await host(t)
  await h.api.setEnabled('one', 'alpha', true)
  for (const input of [{}, { enable: [], disable: [] }]) {
    const { content } = await callSession(h, input)
    assert.match(content, /alpha: включён/)
    assert.match(content, /beta: выключен/)
  }
  assert.deepEqual(enabledIn(h, 'one'), ['alpha'])
})

test('mcp_session reports needs_auth with a hint for the user', async (t) => {
  const h = await host(t)
  h.ctx.mcp.list = async () => ({ data: [
    { name: 'alpha', status: { status: 'needs_auth', error: 'login required' } },
    { name: 'beta', status: { status: 'failed', error: 'spawn error' } },
  ] })
  const { content } = await callSession(h, { enable: ['alpha', 'beta'] })
  assert.match(content, /alpha: включён, needs_auth \(login required\); .*\/mcp-session/)
  assert.match(content, /beta: включён, failed \(spawn error\)/)
})

test('project-enabled servers are disabled until a session explicitly enables them', async (t) => {
  const h = await host(t)
  assert.ok([...h.configurations.values()].every((server) => server.disabled))
  await h.api.setEnabled('one', 'alpha', true)
  assert.equal(h.configurations.get('alpha').disabled, false)
  assert.equal(h.configurations.get('beta').disabled, true)
  assert.deepEqual(enabledServers(h.sessions.get('two').permissions, ['alpha', 'beta']), [])
})

test('last session disabling a server releases it, not the first', async (t) => {
  const h = await host(t)
  await h.api.setEnabled('one', 'alpha', true)
  await h.api.setEnabled('two', 'alpha', true)
  await h.api.setEnabled('one', 'alpha', false)
  assert.equal(h.configurations.get('alpha').disabled, false)
  await h.api.setEnabled('two', 'alpha', false)
  assert.equal(h.configurations.get('alpha').disabled, true)
})

test('parallel session toggles preserve both selections and reject cross-location requests', async (t) => {
  const h = await host(t)
  await Promise.all([h.api.setEnabled('one', 'alpha', true), h.api.setEnabled('one', 'beta', true)])
  assert.deepEqual(enabledServers(h.sessions.get('one').permissions, ['alpha', 'beta']), ['alpha', 'beta'])
  await assert.rejects(h.api.setEnabled('one', 'unknown', true), /Unknown MCP server/)
  h.sessions.get('two').location.directory = '/another'
  await assert.rejects(h.api.state('two'), /another location/)
})

test('subagents receive no MCP by default and only the selected parent MCP on first prompt', async (t) => {
  const h = await host(t)
  await h.hooks.get('prompt')({ sessionID: 'child' })
  assert.deepEqual(enabledServers(h.sessions.get('child').permissions, ['alpha', 'beta']), [])
  await h.api.setEnabled('one', 'alpha', true)
  const choose = (servers) => h.tools.get('mcp_subagents').execute({ servers }, { sessionID: 'one' })
  await assert.rejects(choose(['beta']), /Недоступны/)
  await choose(['alpha'])
  h.sessions.set('next-child', { id: 'next-child', parentID: 'one', location: { directory: '/fixture' }, permissions: [] })
  await h.hooks.get('prompt')({ sessionID: 'next-child' })
  assert.deepEqual(enabledServers(h.sessions.get('next-child').permissions, ['alpha', 'beta']), ['alpha'])
  // Выбор набора для следующих детей не меняет права уже запущенного ребёнка.
  await choose([])
  await h.hooks.get('prompt')({ sessionID: 'next-child' })
  assert.deepEqual(enabledServers(h.sessions.get('next-child').permissions, ['alpha', 'beta']), ['alpha'])
})

test('mcp_subagents error in a subagent points to the parent, not mcp_session', async (t) => {
  const h = await host(t)
  const error = await h.tools.get('mcp_subagents').execute({ servers: ['beta'] }, { sessionID: 'child' }).then(
    () => assert.fail('ожидалась ошибка'),
    (caught) => caught,
  )
  assert.match(error.message, /Недоступны/)
  assert.match(error.message, /родитель/)
  assert.doesNotMatch(error.message, /mcp_session/)
})

test('catalog growth denies new descendants despite an old session prefix allow', async (t) => {
  const h = await host(t)
  await h.api.setEnabled('one', 'alpha', true)
  h.configurations.set('alpha_child', { disabled: false })
  await h.ctx.mcp.reload()
  await h.api.state('one')
  const rules = h.sessions.get('one').permissions
  assert.equal(rules.findLast((r) => r.action === 'alpha_child_*').effect, 'deny')
})

test('resuming an initialized child after plugin reload does not grant the new parent selection', async (t) => {
  const h = await host(t)
  await h.api.setEnabled('one', 'alpha', true)
  await h.tools.get('mcp_subagents').execute({ servers: ['alpha'] }, { sessionID: 'one' })
  await h.hooks.get('prompt')({ sessionID: 'child' })
  await h.cleanup()
  const next = await setup(h.ctx, h.folder)
  t.after(() => next.cleanup())
  await next.api.setEnabled('one', 'beta', true)
  await h.tools.get('mcp_subagents').execute({ servers: ['beta'] }, { sessionID: 'one' })
  await h.hooks.get('prompt')({ sessionID: 'child' })
  assert.deepEqual(enabledServers(h.sessions.get('child').permissions, ['alpha', 'beta']), ['alpha'])
})

test('an existing pre-upgrade child keeps its choice on first prompt after upgrade', async (t) => {
  const h = await host(t)
  await h.api.setEnabled('one', 'beta', true)
  await h.api.setEnabled('child', 'alpha', true)
  h.histories.set('child', [{ type: 'user', id: 'already-admitted' }])
  await h.tools.get('mcp_subagents').execute({ servers: ['beta'] }, { sessionID: 'one' })
  await h.hooks.get('prompt')({ sessionID: 'child' })
  assert.deepEqual(enabledServers(h.sessions.get('child').permissions, ['alpha', 'beta']), ['alpha'])
})

test('catalog reconciliation recovers on the next request after a transient list error', async (t) => {
  const h = await host(t)
  await h.api.state('one')
  const list = h.ctx.session.list
  let failures = 2
  h.ctx.session.list = async (...args) => {
    if (failures-- > 0) throw new Error('temporary list failure')
    return list(...args)
  }
  h.configurations.set('new_server', { disabled: false })
  await h.ctx.mcp.reload()
  await assert.rejects(h.api.state('one'), /temporary list failure/)
  assert.ok((await h.api.state('one')).servers.some((server) => server.name === 'new_server'))
  assert.equal(h.configurations.get('new_server').disabled, true)
})

test('prompt normalization and user toggles use the same permission queue', async (t) => {
  const h = await host(t)
  await h.api.state('one')
  h.sessions.set('fresh', { id: 'fresh', location: { directory: '/fixture' }, permissions: [] })
  const get = h.ctx.session.get
  let release, entered
  const blocked = new Promise((resolve) => { release = resolve })
  const started = new Promise((resolve) => { entered = resolve })
  let first = true
  h.ctx.session.get = async (input) => {
    const snapshot = await get(input)
    if (input.sessionID === 'fresh' && first) { first = false; entered(); await blocked }
    return snapshot
  }
  const prompt = h.hooks.get('prompt')({ sessionID: 'fresh' })
  await started
  const toggle = h.api.setEnabled('fresh', 'alpha', true)
  release()
  await Promise.all([prompt, toggle])
  assert.deepEqual(enabledServers(h.sessions.get('fresh').permissions, ['alpha', 'beta']), ['alpha'])
})

const promptOf = (h, sessionID) => h.hooks.get('prompt')({ sessionID })

test('a subagent does not hold a server: the root session does', async (t) => {
  const h = await host(t)
  await h.api.setEnabled('one', 'alpha', true)
  await h.tools.get('mcp_subagents').execute({ servers: ['alpha'] }, { sessionID: 'one' })
  await promptOf(h, 'child')
  assert.deepEqual(enabledServers(h.sessions.get('child').permissions, ['alpha', 'beta']), ['alpha'])
  await h.api.setEnabled('one', 'alpha', false)
  assert.equal(h.configurations.get('alpha').disabled, true)
})

test('a grandchild is held by the root session', async (t) => {
  const h = await host(t)
  await h.api.setEnabled('one', 'alpha', true)
  h.sessions.set('grandchild', { id: 'grandchild', parentID: 'child', location: { directory: '/fixture' }, permissions: [] })
  await h.tools.get('mcp_subagents').execute({ servers: ['alpha'] }, { sessionID: 'one' })
  await promptOf(h, 'child')
  // Внук получает набор от child: тот сам должен включить alpha для него.
  await h.tools.get('mcp_subagents').execute({ servers: ['alpha'] }, { sessionID: 'child' })
  await promptOf(h, 'grandchild')
  assert.deepEqual(enabledServers(h.sessions.get('grandchild').permissions, ['alpha', 'beta']), ['alpha'])
  await h.api.setEnabled('one', 'alpha', false)
  assert.equal(h.configurations.get('alpha').disabled, true)
})

test('a subagent holds its own server when the root session has it disabled', async (t) => {
  const h = await host(t)
  await h.api.setEnabled('child', 'alpha', true)
  await h.api.setEnabled('child', 'alpha', false)
  await h.api.setEnabled('child', 'alpha', true)
  h.histories.set('child', [{ type: 'user', id: 'started' }])
  await promptOf(h, 'child')
  assert.equal(h.configurations.get('alpha').disabled, false)
  await h.api.setEnabled('child', 'alpha', false)
  assert.equal(h.configurations.get('alpha').disabled, true)
})

test('a subagent own holder is released when the root session enables the server', async (t) => {
  const h = await host(t)
  await h.api.setEnabled('child', 'alpha', true)
  h.histories.set('child', [{ type: 'user', id: 'started' }])
  await promptOf(h, 'child') // корень выключил alpha: держит сабагент
  await h.api.setEnabled('one', 'alpha', true)
  await promptOf(h, 'child') // alpha у корня включён: держит корень, запись сабагента снимается
  await h.api.setEnabled('one', 'alpha', false)
  assert.equal(h.configurations.get('alpha').disabled, true)
})

test('a failed reload keeps holders of servers that were already enabled by other sessions', async (t) => {
  const h = await host(t)
  await h.api.setEnabled('two', 'alpha', true)
  h.sessions.get('one').permissions = withEnabled([], ['alpha', 'beta'], ['alpha', 'beta'])
  const reload = h.ctx.mcp.reload
  h.ctx.mcp.reload = async () => { throw new Error('reload failed') }
  await assert.rejects(promptOf(h, 'one'), /reload failed/)
  h.ctx.mcp.reload = reload
  // Держатель one у alpha сохранился, поэтому выключение в two не отключает alpha.
  await h.api.setEnabled('two', 'alpha', false)
  assert.equal(h.configurations.get('alpha').disabled, false)
  // Держатель one у beta откатился: повторный промпт снова вызывает reload.
  let reloads = 0
  h.ctx.mcp.reload = async () => { reloads += 1; return reload() }
  await promptOf(h, 'one')
  assert.equal(reloads, 1)
})

test('a held server disabled in the catalog is reloaded once and connects', async (t) => {
  const h = await host(t)
  await h.api.setEnabled('one', 'alpha', true)
  h.configurations.get('alpha').disabled = true
  const reload = h.ctx.mcp.reload
  let reloads = 0
  h.ctx.mcp.reload = async () => { reloads += 1; return reload() }
  await promptOf(h, 'one')
  assert.equal(reloads, 1)
  assert.equal(h.configurations.get('alpha').disabled, false)
})

test('restore makes the session a holder and enables the server in the catalog', async (t) => {
  const h = await host(t)
  h.sessions.get('one').permissions = withEnabled([], ['alpha'], ['alpha', 'beta'])
  // После перезапуска держателей нет: каталог держит сервер выключенным.
  await h.ctx.mcp.reload()
  assert.equal(h.configurations.get('alpha').disabled, true)
  const result = await h.api.restore('one', 'alpha')
  assert.equal(h.configurations.get('alpha').disabled, false)
  assert.equal(result.servers.find((server) => server.name === 'alpha').enabled, true)
  // Держатель учтён: выключение в той же сессии отключает сервер.
  await h.api.setEnabled('one', 'alpha', false)
  assert.equal(h.configurations.get('alpha').disabled, true)
})

test('restore reloads a held server that was disabled in the catalog and reports the connected status', async (t) => {
  const h = await host(t)
  await h.api.setEnabled('one', 'alpha', true)
  h.configurations.get('alpha').disabled = true
  const result = await h.api.restore('one', 'alpha')
  assert.equal(h.configurations.get('alpha').disabled, false)
  assert.equal(result.servers.find((server) => server.name === 'alpha').status, 'connected')
})

test('restore rejects unknown, not enabled and foreign-location requests', async (t) => {
  const h = await host(t)
  h.sessions.get('one').permissions = withEnabled([], ['alpha'], ['alpha', 'beta'])
  await assert.rejects(h.api.restore('one', 'unknown'), UnknownServerError)
  await assert.rejects(h.api.restore('one', 'beta'), ServerNotEnabledError)
  assert.equal(h.configurations.get('beta').disabled, true)
  h.sessions.get('one').location = { directory: '/elsewhere' }
  await assert.rejects(h.api.restore('one', 'alpha'), LocationMismatchError)
  assert.equal(h.configurations.get('alpha').disabled, true)
})

test('connect timeout is logged and does not fail the prompt', async (t) => {
  const h = await host(t, { connectTimeoutMs: 20 })
  await h.api.setEnabled('one', 'alpha', true)
  h.ctx.mcp.list = async () => ({ data: [{ name: 'alpha', status: { status: 'pending' } }] })
  await promptOf(h, 'one')
  assert.match(await h.readLog(), /connect\.timeout session=one pending=alpha/)
})

test('a failed reload rolls holders back and rethrows', async (t) => {
  const h = await host(t)
  const reload = h.ctx.mcp.reload
  h.ctx.mcp.reload = async () => { throw new Error('reload failed') }
  await assert.rejects(h.api.setEnabled('one', 'alpha', true), /reload failed/)
  h.ctx.mcp.reload = reload
  // Без отката alpha осталась бы в holders и повторное включение не вызвало бы reload.
  await h.api.setEnabled('one', 'alpha', true)
  assert.equal(h.configurations.get('alpha').disabled, false)
})

test('a toggle-off during a prompt is not overridden by the prompt hold', async (t) => {
  const h = await host(t)
  await h.api.setEnabled('one', 'alpha', true)
  const get = h.ctx.session.get
  let release, entered
  const blocked = new Promise((resolve) => { release = resolve })
  const started = new Promise((resolve) => { entered = resolve })
  let first = true
  h.ctx.session.get = async (input) => {
    const snapshot = await get(input)
    if (input.sessionID === 'one' && first) { first = false; entered(); await blocked }
    return snapshot
  }
  const prompt = promptOf(h, 'one')
  await started
  const toggle = h.api.setEnabled('one', 'alpha', false)
  release()
  await Promise.all([prompt, toggle])
  assert.deepEqual(enabledServers(h.sessions.get('one').permissions, ['alpha', 'beta']), [])
  assert.equal(h.configurations.get('alpha').disabled, true)
})

test('a failing log does not break release or the prompt hook', async (t) => {
  const h = await host(t, { brokenLog: true })
  await h.api.setEnabled('one', 'alpha', true)
  await h.api.setEnabled('one', 'alpha', false)
  assert.equal(h.configurations.get('alpha').disabled, true)
  await h.api.setEnabled('one', 'alpha', true)
  await promptOf(h, 'one')
  await h.tools.get('mcp_subagents').execute({ servers: ['alpha'] }, { sessionID: 'one' })
  await promptOf(h, 'child')
  assert.deepEqual(enabledServers(h.sessions.get('child').permissions, ['alpha', 'beta']), ['alpha'])
})

test('an event subscription that ends by itself is logged', async (t) => {
  const h = await host(t, { subscribe: async function* () {} })
  for (let i = 0; i < 50 && !(await h.readLog().catch(() => '')).includes('event.subscribe ended'); i++) await new Promise((resolve) => setTimeout(resolve, 10))
  assert.match(await h.readLog(), /ERROR event\.subscribe ended/)
})
