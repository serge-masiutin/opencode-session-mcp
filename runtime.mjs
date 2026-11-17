import { appendFile, mkdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { defaultDenyRules, enabledServers, toggled, validateServers, withEnabled } from './rules.mjs'

const LOG_DIR = join(homedir(), '.local/share/opencode/session-mcp')
const CONNECT_TIMEOUT_MS = 60_000
const POLL_MS = 250
const CATALOG_SETTLE_MS = 500

export class UnknownServerError extends Error {}
export class LocationMismatchError extends Error {}
export class ServerNotEnabledError extends Error {}

/**
 * MCP по сессиям.
 * - Основная изоляция — правила сессии: хук `prompt` перед каждым ответом модели пишет в permissions
 *   сессии allow/deny для всех серверов, а `reconcileCatalog` обновляет их при смене каталога.
 *   Правила сессии применяются после правил агента, последнее совпавшее побеждает.
 * - Второй рубеж: всем агентам добавляется запрет на инструменты и ресурсы каждого MCP-сервера.
 *   Это не гарантия: OpenCode добавляет правила конфига (`permissions`, `agents.<id>.permissions`) после
 *   agent.transform, и `* * allow` из конфига перекрывает эти запреты. Изоляцию обеспечивают правила сессии,
 *   которые применяются после правил агента. Запреты строятся по текущему списку серверов, когда OpenCode
 *   сам пересобирает агентов. Плагин не вызывает `ctx.agent.reload()`: тот публикует agent.updated без
 *   location, и Desktop теряет список агентов.
 * - `setEnabled` пишет разрешения в permissions сессии и подключает сервер. Подключение общее для
 *   каталога (location), но другие сессии его не видят: каталог Code Mode и <mcp_instructions>
 *   фильтруются по правам сессии.
 * - После перезапуска OpenCode серверы, включённые в сессии, подключаются при следующем промпте.
 *
 * Возвращает API для RPC и cleanup.
 */
export async function setup(ctx, logDir = LOG_DIR, { connectTimeoutMs = CONNECT_TIMEOUT_MS } = {}) {
  const log = async (line) => {
    await mkdir(logDir, { recursive: true })
    await appendFile(join(logDir, 'plugin.log'), `${new Date().toISOString()} ${line}\n`)
  }
  const logError = (where, error) => log(`ERROR ${where}: ${error?.stack ?? error}`).catch(() => {})
  // Заметка о уже выполненном действии: сбой журнала не должен ронять действие, он сам попадает в logError.
  const note = (line) => log(line).catch((error) => logError('log', error))
  const registrations = []
  const listeners = new Set()
  const notify = (sessionID) => { for (const listener of listeners) listener(sessionID) }
  // Сервер → сессии, которым он нужен. Плагин держит сервер включённым, пока список не пуст.
  // После перезапуска список собирается заново при промптах сессий.
  const holders = new Map()
  const settledServers = new Set()
  // Изменения прав одной сессии идут по очереди: иначе два быстрых переключения теряют друг друга.
  const sessionQueues = new Map()
  let servers = []
  // Родительская сессия → MCP для её следующих сабагентов. Задаёт сам агент инструментом mcp_subagents.
  const subagentServers = new Map()
  let catalogReady = Promise.resolve()

  registrations.push(await ctx.mcp.transform((editor) => {
    const names = editor.list().map(([name]) => name).toSorted()
    validateServers(names)
    // Источник правды о подключении — сессии, а не конфиг: проектный opencode.json (и его копии в worktree)
    // иначе подключает серверы в каждом каталоге, и каждое подключение запрашивает список инструментов.
    for (const name of names) editor.update(name, (config) => { config.disabled = !holders.has(name) })
    if (names.join('\n') === servers.join('\n')) return
    servers = names
    // Ранее сохранённый a_* может открыть новый a_b. До разрешения нового подключения
    // обновляем правила уже существующих сессий, включая не открытые в этом окне.
    catalogReady = catalogReady.then(reconcileCatalog, reconcileCatalog)
    void catalogReady.catch((error) => logError('catalog.reconcile', error))
    // ctx.agent.reload() здесь намеренно не вызывается: он вне контекста location публикует agent.updated
    // без поля location, Desktop такое событие отбрасывает и теряет список агентов (anomalyco/opencode#63435).
    // Изоляцию обеспечивают правила сессии из хука prompt; запреты в agent.transform — второй рубеж.
  }))

  registrations.push(await ctx.agent.transform((editor) => {
    const deny = defaultDenyRules(servers)
    for (const agent of editor.list()) editor.update(agent.id, (draft) => { draft.permissions.push(...deny) })
  }))

  async function statuses() {
    const result = await ctx.mcp.list({ location: ctx.location })
    return new Map(result.data.map((server) => [server.name, server]))
  }

  /**
   * Делает сессию держателем серверов. Reload нужен только для серверов без держателей.
   * Если он не удался, откатывается только удержание этих новых серверов: серверы, уже включённые другими
   * сессиями, reload не затрагивал, и держатель у них остаётся. Ошибка пробрасывается.
   */
  async function hold(sessionID, names) {
    const newServers = names.filter((name) => !holders.has(name))
    for (const name of names) holders.set(name, (holders.get(name) ?? new Set()).add(sessionID))
    if (newServers.length === 0) return
    try {
      await ctx.mcp.reload()
    } catch (error) {
      for (const name of newServers) {
        const sessions = holders.get(name)
        sessions?.delete(sessionID)
        if (sessions?.size === 0) holders.delete(name)
      }
      throw error
    }
  }

  /** Отпускает сервер; последний освободивший выключает его в каталоге, и процесс сервера завершается. */
  async function release(sessionID, name) {
    const sessions = holders.get(name)
    if (sessions === undefined || !sessions.delete(sessionID) || sessions.size > 0) return
    holders.delete(name)
    settledServers.delete(name)
    await ctx.mcp.reload()
    await note(`released=${name}`)
  }

  /**
   * Сервер удерживается, но выключен в каталоге (reload упал или сервер выключили во встроенном /mcp):
   * `hold` не перезагружает серверы, у которых уже есть держатель. Возвращает true, если reload выполнен.
   */
  async function reloadIfHeldDisabled(names, current) {
    if (!names.some((name) => holders.has(name) && current.get(name)?.status.status === 'disabled')) return false
    await ctx.mcp.reload()
    return true
  }

  /**
   * Ждёт подключения серверов, которые уже удерживаются. По таймауту пишет в журнал и возвращает управление:
   * модель ответит без этих инструментов, а статус виден в GUI.
   */
  async function waitConnected(sessionID, names) {
    const deadline = Date.now() + connectTimeoutMs
    let reloaded = false
    for (;;) {
      const current = await statuses()
      if (!reloaded && await reloadIfHeldDisabled(names, current)) {
        reloaded = true
        continue
      }
      const pending = names.filter((name) => ['pending', 'disabled'].includes(current.get(name)?.status.status))
      if (pending.length === 0 || Date.now() > deadline) {
        if (pending.length > 0) await note(`connect.timeout session=${sessionID} pending=${pending.join(',')}`)
        const connected = names.filter((name) => current.get(name)?.status.status === 'connected')
        if (connected.some((name) => !settledServers.has(name))) {
          // Connected опережает обновление каталога инструментов OpenCode. Это касается
          // и подключения через GUI до промпта, не только восстановления в самом prompt hook.
          await new Promise((resolve) => setTimeout(resolve, CATALOG_SETTLE_MS))
          for (const name of connected) settledServers.add(name)
        }
        return
      }
      await new Promise((resolve) => setTimeout(resolve, POLL_MS))
    }
  }

  async function sessionInLocation(sessionID) {
    const session = await ctx.session.get({ sessionID })
    if (session.location.directory !== ctx.location.directory) throw new LocationMismatchError('Session belongs to another location.')
    return session
  }

  function describe(enabled, current) {
    return servers.map((name) => {
      const server = current.get(name)
      // Сервер из конфигурации ещё не попал в список статусов: подключение не начиналось.
      const status = server?.status ?? { status: 'pending' }
      return {
        name,
        title: server?.title ?? null,
        integrationID: server?.integrationID ?? null,
        enabled: enabled.includes(name),
        status: status.status,
        error: status.status === 'failed' || status.status === 'needs_auth' ? status.error : null,
      }
    })
  }

  async function state(sessionID) {
    await readyCatalog()
    const session = await sessionInLocation(sessionID)
    return { servers: describe(enabledServers(session.permissions ?? [], servers), await statuses()) }
  }

  async function applyEnabled(sessionID, server, enabled) {
    if (!servers.includes(server)) throw new UnknownServerError(`Unknown MCP server: ${server}`)
    const session = await sessionInLocation(sessionID)
    const permissions = session.permissions ?? []
    const after = toggled(enabledServers(permissions, servers), server, enabled, servers)
    await ctx.session.update({ sessionID, permissions: withEnabled(permissions, after, servers) })
    await note(`session=${sessionID} enabled=${after.join(',') || '-'}`)
    // Подключение идёт в фоне: статус придёт событием mcp.status.changed.
    if (enabled) await hold(sessionID, [server])
    else await release(sessionID, server)
    notify(sessionID)
    return { servers: describe(after, await statuses()) }
  }

  async function setEnabled(sessionID, server, enabled) {
    await readyCatalog()
    return serializeSession(sessionID, () => applyEnabled(sessionID, server, enabled))
  }

  /**
   * Возвращает держателя серверу, включённому в правах сессии: после перезапуска `holders` пуст, и каталог
   * держит сервер выключенным. Подключения не ждёт: статус придёт событием, как у `setEnabled`.
   */
  async function restore(sessionID, server) {
    await readyCatalog()
    if (!servers.includes(server)) throw new UnknownServerError(`Unknown MCP server: ${server}`)
    return serializeSession(sessionID, async () => {
      const session = await sessionInLocation(sessionID)
      const enabled = enabledServers(session.permissions ?? [], servers)
      if (!enabled.includes(server)) throw new ServerNotEnabledError(`MCP server is not enabled in this session: ${server}`)
      await holdForPrompt(session, [server])
      await reloadIfHeldDisabled([server], await statuses())
      notify(sessionID)
      return { servers: describe(enabled, await statuses()) }
    })
  }

  function serializeSession(sessionID, action) {
    const previous = sessionQueues.get(sessionID) ?? Promise.resolve()
    const next = previous.catch(() => {}).then(action)
    sessionQueues.set(sessionID, next)
    void next.finally(() => { if (sessionQueues.get(sessionID) === next) sessionQueues.delete(sessionID) }).catch(() => {})
    return next
  }

  async function normalizeSession(sessionID, skipMoved = false) {
    const session = await ctx.session.get({ sessionID })
    if (session.location.directory !== ctx.location.directory) {
      if (skipMoved) return undefined
      throw new LocationMismatchError('Session belongs to another location.')
    }
    const permissions = withEnabled(session.permissions ?? [], enabledServers(session.permissions ?? [], servers), servers)
    if (JSON.stringify(permissions) !== JSON.stringify(session.permissions ?? [])) {
      await ctx.session.update({ sessionID, permissions })
    }
    return { ...session, permissions }
  }

  async function reconcileCatalog() {
    let cursor
    do {
      const page = await ctx.session.list({ directory: ctx.location.directory, ...(cursor === undefined ? {} : { cursor }) })
      for (const session of page.data) {
        if (session.location.directory !== ctx.location.directory || (session.permissions ?? []).length === 0) continue
        await serializeSession(session.id, () => normalizeSession(session.id, true))
      }
      cursor = page.cursor.next ?? undefined
    } while (cursor !== undefined)
  }

  /** Одна наблюдаемая повторная сверка на новый запрос, не бесконечный фоновый retry. */
  async function readyCatalog() {
    const attempt = catalogReady
    try {
      await attempt
    } catch (error) {
      if (catalogReady === attempt) {
        await logError('catalog.retry', error)
        catalogReady = attempt.then(reconcileCatalog, reconcileCatalog)
      }
      await catalogReady
    }
  }

  const events = new AbortController()
  void (async () => {
    for await (const event of ctx.event.subscribe({ types: ['mcp.status.changed'], signal: events.signal })) {
      if (event.type === 'mcp.status.changed') { settledServers.clear(); notify(null) }
    }
    if (!events.signal.aborted) await note('ERROR event.subscribe ended')
  })().catch((error) => { if (!events.signal.aborted) void logError('event.subscribe', error) })

  registrations.push(await ctx.tool.transform((editor) => {
    editor.add({
      name: 'mcp_subagents',
      options: { codemode: false },
      description: 'Выбрать MCP-серверы для сабагентов, которых ты запустишь после этого вызова. По умолчанию сабагент не видит ни одного MCP. '
        + 'Передавай только серверы, которые нужны его задаче; доступны только серверы, включённые в твоей сессии. '
        + 'Набор действует для всех следующих сабагентов этой сессии, пока ты не вызовешь инструмент снова; servers: [] — без MCP. '
        + 'Сабагентам с разными наборами задай набор и запусти их по очереди, а не одним параллельным батчем.',
      input: {
        type: 'object',
        properties: { servers: { type: 'array', items: { type: 'string', minLength: 1 }, uniqueItems: true } },
        required: ['servers'],
        additionalProperties: false,
      },
      execute: async ({ servers: requested }, context) => {
        const session = await sessionInLocation(context.sessionID)
        const available = enabledServers(session.permissions ?? [], servers)
        const unavailable = requested.filter((name) => !available.includes(name))
        if (unavailable.length > 0) {
          const isSubagent = session.parentID !== undefined && session.parentID !== null
          const hint = isSubagent
            ? 'MCP сабагенту выдаёт родитель через mcp_subagents.'
            : 'Включить MCP можно инструментом mcp_session или в окне /mcp-session.'
          throw new Error(`Недоступны в этой сессии: ${unavailable.join(', ')}. Доступны: ${available.join(', ') || 'нет'}. ${hint}`)
        }
        subagentServers.set(context.sessionID, servers.filter((name) => requested.includes(name)))
        return { content: requested.length > 0 ? `Следующие сабагенты получат MCP: ${requested.join(', ')}.` : 'Следующие сабагенты будут без MCP.' }
      },
    })
    editor.add({
      name: 'mcp_session',
      options: { codemode: false },
      description: 'Включить или выключить MCP-серверы в твоей сессии. Вызывай, когда пользователь попросил включить или выключить MCP, '
        + 'а также когда задаче нужен сервер, которого нет в каталоге инструментов. После включения скажи пользователю, какие серверы включил. '
        + 'Ненужные серверы выключай. '
        + 'Вызов без enable и disable (или с пустыми списками) ничего не меняет и возвращает все серверы с состоянием: так узнают доступные имена. '
        + 'Работает только в корневой сессии; сабагентам MCP выдаёт родитель через mcp_subagents.',
      input: {
        type: 'object',
        properties: {
          enable: { type: 'array', items: { type: 'string', minLength: 1 }, uniqueItems: true },
          disable: { type: 'array', items: { type: 'string', minLength: 1 }, uniqueItems: true },
        },
        additionalProperties: false,
      },
      execute: async ({ enable = [], disable = [] }, context) => ({ content: await changeSessionServers(context, enable, disable) }),
    })
  }))

  function formatStatus({ status, error }) {
    const withError = error ? `${status} (${error})` : status
    if (status === 'needs_auth') return `${withError}; попроси пользователя войти в окне /mcp-session или во встроенном /mcp`
    return withError
  }

  function formatServers(items) {
    return items.map((item) => `- ${item.name}: ${item.enabled ? 'включён' : 'выключен'}, ${formatStatus(item)}`).join('\n')
  }

  /** Что известно о правах сервера, на котором оборвался цикл: зависит от фазы, в которой случился сбой. */
  function failureEffect(phase, cause, name) {
    if (phase === 'disable') return `Права на ${name} могли быть сняты, отключение не завершено.`
    if (phase === 'enable') return `Права на ${name} могли быть применены, а подключение не выполнено.`
    if (cause instanceof ServerNotEnabledError) return `Сервер ${name} не восстановлен: его выключили в этой сессии во время вызова.`
    return `Права на ${name} не менялись, восстановить подключение не удалось.`
  }

  /** Реализация `mcp_session`: включает и выключает серверы в корневой сессии. */
  async function changeSessionServers(context, enable, disable) {
    await readyCatalog()
    const { sessionID } = context
    const session = await sessionInLocation(sessionID)
    if (session.parentID !== undefined && session.parentID !== null) {
      throw new Error('mcp_session работает только в корневой сессии. MCP сабагентам выдаёт родитель через mcp_subagents.')
    }
    const unknown = [...enable, ...disable].filter((name) => !servers.includes(name))
    if (unknown.length > 0) {
      throw new Error(`Неизвестные MCP-серверы: ${unknown.join(', ')}. Доступны: ${servers.join(', ') || 'нет'}.`)
    }
    const both = enable.filter((name) => disable.includes(name))
    if (both.length > 0) throw new Error(`Серверы одновременно в enable и disable: ${both.join(', ')}.`)

    const before = enabledServers(session.permissions ?? [], servers)
    if (enable.length === 0 && disable.length === 0) {
      return `Серверы MCP в этой сессии:\n${formatServers(describe(before, await statuses()))}`
    }

    const newlyEnabled = enable.filter((name) => !before.includes(name))
    const alreadyEnabled = enable.filter((name) => before.includes(name))
    const disabled = []
    const enabledNow = []
    let current = null
    let phase = null
    try {
      for (const name of disable) {
        current = name
        phase = 'disable'
        await setEnabled(sessionID, name, false)
        disabled.push(name)
      }
      for (const name of newlyEnabled) {
        current = name
        phase = 'enable'
        await setEnabled(sessionID, name, true)
        enabledNow.push(name)
      }
      // Права уже `allow`, но держателя может не быть (сбой подключения, перезапуск): возвращаем его.
      for (const name of alreadyEnabled) {
        current = name
        phase = 'restore'
        await restore(sessionID, name)
      }
    } catch (cause) {
      // Права `current` пишутся до hold/release, а reload может упасть позже: перечитываем фактическое состояние.
      let actual
      let rereadError
      try {
        actual = enabledServers((await sessionInLocation(sessionID)).permissions ?? [], servers)
      } catch (error) {
        rereadError = error
      }
      const reason = cause instanceof Error ? cause.message : String(cause)
      const base = `Сбой на сервере ${current}: ${reason}. ` +
        `${failureEffect(phase, cause, current)} ` +
        `Выключены до сбоя: ${disabled.join(', ') || 'нет'}. Включены до сбоя: ${enabledNow.join(', ') || 'нет'}.`
      if (rereadError !== undefined) {
        throw new AggregateError(
          [cause, rereadError],
          `${base} Фактические права сессии перечитать не удалось: ${rereadError instanceof Error ? rereadError.message : String(rereadError)}.`,
          { cause },
        )
      }
      throw new Error(`${base} Сейчас включены в правах сессии: ${actual.join(', ') || 'нет'}.`, { cause })
    }
    const waited = [...newlyEnabled, ...alreadyEnabled]
    if (waited.length > 0) await waitConnected(sessionID, waited)

    const after = enabledServers((await sessionInLocation(sessionID)).permissions ?? [], servers)
    const touched = describe(after, await statuses()).filter((item) => waited.includes(item.name) || disable.includes(item.name))
    const lines = []
    if (newlyEnabled.length > 0) lines.push(`Включены: ${newlyEnabled.join(', ')}.`)
    if (disable.length > 0) lines.push(`Выключены: ${disable.join(', ')}.`)
    if (alreadyEnabled.length > 0) lines.push(`Уже были включены; статус подключения ниже: ${alreadyEnabled.join(', ')}.`)
    lines.push(formatServers(touched))
    if (waited.length > 0) lines.push('Инструменты подключённых серверов появятся в каталоге сессии после подключения; в этом ответе их наличие не проверено.')
    return lines.join('\n')
  }

  /** Первый промпт сабагента: выдать набор MCP, выбранный родителем. Возвращает права сессии. */
  async function grantSubagent(session) {
    if (session.parentID === undefined || session.parentID === null) return session.permissions ?? []
    const key = `child-initialized/${session.id}`
    if (await ctx.storage.get(key) === true) return session.permissions ?? []
    // Для детей, начатых до установки/обновления плагина, не переопределяем прежний выбор.
    if ((await ctx.session.context({ sessionID: session.id })).some((message) => message.type === 'user')) {
      await ctx.storage.set(key, true)
      return session.permissions ?? []
    }
    const parent = await ctx.session.get({ sessionID: session.parentID })
    const available = enabledServers(parent.permissions ?? [], servers)
    const granted = (subagentServers.get(session.parentID) ?? []).filter((name) => available.includes(name))
    const permissions = withEnabled(session.permissions ?? [], granted, servers)
    await ctx.session.update({ sessionID: session.id, permissions })
    await ctx.storage.set(key, true)
    await note(`subagent=${session.id} parent=${session.parentID} enabled=${granted.join(',')}`)
    return permissions
  }

  /**
   * Делает держателями серверы, включённые у сессии. Сервер сабагента держит корневая сессия, если он включён и у неё:
   * тогда выключение в корне отключает сервер даже после сабагента. Иначе держит сама сессия.
   *
   * Контракт ветки `own`: сабагент остаётся держателем, пока сервер не выключат в этой дочерней сессии
   * или пока он не перейдёт в `byRoot` (корень включил его снова): тогда собственный держатель снимается
   * без reload, потому что сервер держит корень. Хуков удаления или завершения сессии в SDK 2.2.0 нет,
   * поэтому завершённый сабагент своего удержания не отпускает.
   * Вызывается внутри очереди сессии, чтобы промпт не перебил параллельное выключение.
   */
  async function holdForPrompt(session, enabled) {
    if (enabled.length === 0) return
    if (session.parentID === undefined || session.parentID === null) return hold(session.id, enabled)
    let root = session
    while (root.parentID !== undefined && root.parentID !== null) root = await ctx.session.get({ sessionID: root.parentID })
    await serializeSession(root.id, async () => {
      const rootEnabled = enabledServers((await ctx.session.get({ sessionID: root.id })).permissions ?? [], servers)
      const byRoot = enabled.filter((name) => rootEnabled.includes(name))
      const own = enabled.filter((name) => !rootEnabled.includes(name))
      if (byRoot.length > 0) {
        await hold(root.id, byRoot)
        for (const name of byRoot) holders.get(name).delete(session.id)
      }
      if (own.length > 0) await hold(session.id, own)
    })
  }

  // Права сессии переживают перезапуск, а подключение — нет. Восстанавливаем его до ответа модели.
  registrations.push(await ctx.session.hook('prompt', async (event) => {
    try {
      await readyCatalog()
      const { enabled, missing } = await serializeSession(event.sessionID, async () => {
        const session = await normalizeSession(event.sessionID)
        const enabled = enabledServers(await grantSubagent(session), servers)
        const missing = enabled.filter((name) => !holders.has(name))
        await holdForPrompt(session, enabled)
        return { enabled, missing }
      })
      if (enabled.length > 0) await waitConnected(event.sessionID, enabled)
      if (missing.length > 0) {
        await note(`session=${event.sessionID} reconnected=${missing.join(',')}`)
      }
    } catch (error) {
      await logError(`prompt session=${event.sessionID}`, error)
      throw error
    }
  }))

  return {
    api: {
      state,
      setEnabled,
      restore,
      onChange(listener) {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
    },
    log: logError,
    async cleanup() {
      events.abort()
      listeners.clear()
      for (const registration of [...registrations].reverse()) await registration.dispose()
    },
  }
}
