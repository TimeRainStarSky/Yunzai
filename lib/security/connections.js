import { accountKey, botKey, idKey } from "./identity.js"

export function watchHeartbeat(ws, interval, onTimeout = () => ws.terminate()) {
  let alive = true
  const pong = () => {
    alive = true
  }
  const timer = setInterval(() => {
    if (ws.readyState !== 1) return
    if (!alive) return onTimeout()
    alive = false
    try {
      ws.ping()
    } catch {
      onTimeout()
    }
  }, interval).unref()
  ws.on("pong", pong)
  return () => {
    clearInterval(timer)
    ws.off("pong", pong)
  }
}

export function removeRegisteredBot(core, id, bot, registry = core.bots) {
  if (id === "stdin" || registry[id] !== bot) return false
  delete registry[id]
  for (let index = core.uin.length - 1; index >= 0; index--)
    if (accountKey(core.uin[index]) === id) core.uin.splice(index, 1)
  if (accountKey(core.uin.now) === id) delete core.uin.now
  return true
}

export default class BotConnections {
  #states = new WeakMap()
  #owners = new Map()
  #records = new WeakMap()
  #emit

  constructor(core, registry, utility, emit) {
    this.core = core
    this.registry = registry
    this.utility = utility
    this.#emit = emit
  }

  open(conn, adapter, { single = false, heartbeat = 0, message } = {}) {
    if (this.#states.has(conn) || (conn.readyState !== undefined && conn.readyState !== 1))
      return false
    const abort = new AbortController()
    const close = () => this.close(conn)
    const stopHeartbeat = heartbeat
      ? watchHeartbeat(conn, heartbeat, () => this.terminate(conn, adapter))
      : undefined
    const invalidMessage = () => this.utility.makeLog("warn", "忽略无效协议消息", adapter.name)
    const receive = raw => {
      try {
        message(raw)?.catch?.(invalidMessage)
      } catch {
        invalidMessage()
      }
    }
    conn.once?.("close", close)
    if (message) conn.on("message", receive)
    this.#states.set(conn, {
      adapter,
      abort,
      single,
      bots: new Map(),
      requests: new Map(),
      dispose() {
        conn.off?.("close", close)
        if (message) conn.off("message", receive)
        stopHeartbeat?.()
      },
    })
    return true
  }

  #active(conn, adapter) {
    const state = this.#states.get(conn)
    if (
      state &&
      state.adapter === adapter &&
      !state.abort.signal.aborted &&
      (conn.readyState === undefined || conn.readyState === 1)
    )
      return state
  }

  signal(conn, adapter) {
    return this.#active(conn, adapter)?.abort.signal
  }

  reserve(conn, adapter, id, create, scope = adapter.path) {
    const state = this.#active(conn, adapter)
    if (!state) return
    const key = botKey(id)
    const existing = state.bots.get(key)
    if (existing && existing.scope === scope) return { bot: existing.bot, fresh: false }

    if (
      !key ||
      !scope ||
      key in this.core ||
      key in this.utility ||
      this.#owners.has(key) ||
      Object.hasOwn(this.core.bots, key) ||
      (state.single && state.key !== undefined && state.key !== key)
    ) {
      this.utility.makeLog("warn", "拒绝无效、保留或已占用的 Bot 身份", adapter.name)
      if (state.single) this.terminate(conn, adapter)
      return
    }

    const bot = create()
    Object.defineProperties(bot, {
      self_id: { value: id, enumerable: true, configurable: false, writable: false },
      adapter: { value: adapter, enumerable: true, configurable: false, writable: false },
      ws: { value: conn, enumerable: true, configurable: false, writable: false },
    })
    const record = { conn, adapter, key, scope, bot, ready: false, abort: new AbortController() }
    this.#owners.set(key, record)
    state.bots.set(key, record)
    if (state.single) state.key = key
    this.#records.set(bot, record)
    return { bot, fresh: true }
  }

  ready(conn, adapter, bot) {
    const record = this.#records.get(bot)
    if (record?.conn !== conn || record.adapter !== adapter || record.ready || !this.#owns(record))
      return false
    if (Object.hasOwn(this.core.bots, record.key)) {
      this.remove(conn, adapter, record.key)
      return false
    }
    this.registry[record.key] = bot
    record.ready = true
    const state = this.#states.get(conn)
    if (state.single) state.primary = bot
    if (!this.core.uin.includes(record.key)) this.core.uin.push(bot.self_id)
    return true
  }

  #owns(record) {
    return Boolean(
      record &&
      this.#owners.get(record.key) === record &&
      this.#active(record.conn, record.adapter),
    )
  }

  managed(bot) {
    return this.#records.has(bot)
  }

  scope(bot) {
    return this.#records.get(bot)?.scope
  }

  botSignal(bot) {
    const record = this.#records.get(bot)
    if (this.#owns(record)) return record.abort.signal
  }

  current(bot) {
    const record = this.#records.get(bot)
    return Boolean(record?.ready && this.#owns(record) && this.core.bots[record.key] === bot)
  }

  get(conn, adapter, id, scope) {
    const state = this.#states.get(conn)
    if (!state || state.adapter !== adapter) return
    const key = idKey(id)
    if (state.single && scope === undefined) return key === state.key ? state.primary : undefined
    const record = state.bots.get(key)
    if (record?.ready && (scope === undefined || record.scope === scope)) return record.bot
  }

  singleBot(conn, adapter) {
    const state = this.#states.get(conn)
    if (state && state.adapter === adapter) return state.primary
  }

  dispatch(bot, name, data) {
    const record = this.#records.get(bot)
    if (!record?.ready) return false
    return this.#emit(name, data, record)
  }

  request(conn, adapter, bot, echo, payload, timeout) {
    const state = this.#active(conn, adapter)
    const record = this.#records.get(bot)
    if (
      !state ||
      record?.conn !== conn ||
      record.adapter !== adapter ||
      !this.#owns(record) ||
      state.requests.has(echo)
    )
      return Promise.reject(new Error("Bot 连接不可用"))

    const cache = Promise.withResolvers()
    cache.record = record
    cache.timer = setTimeout(() => {
      this.#finish(state, echo, "reject", new Error("协议 API 请求超时"))
      this.terminate(conn, adapter)
    }, timeout).unref()
    state.requests.set(echo, cache)
    try {
      conn.sendMsg(payload)
    } catch (err) {
      this.#finish(state, echo, "reject", err)
      this.terminate(conn, adapter)
    }
    return cache.promise
  }

  resolve(conn, adapter, echo, data, id) {
    const state = this.#active(conn, adapter)
    const cache = state?.requests.get(echo)
    if (!cache || (id !== undefined && idKey(id) !== cache.record.key)) return false
    this.#finish(state, echo, "resolve", data)
    return true
  }

  #finish(state, echo, type, value) {
    const cache = state.requests.get(echo)
    clearTimeout(cache.timer)
    state.requests.delete(echo)
    cache[type](value)
  }

  #release(state, record) {
    const wasReady = record.ready
    record.ready = false
    if (state.primary === record.bot) state.primary = undefined
    state.bots.delete(record.key)
    if (this.#owners.get(record.key) === record) this.#owners.delete(record.key)
    for (const [echo, cache] of state.requests)
      if (cache.record === record) this.#finish(state, echo, "reject", new Error("Bot 连接已断开"))
    record.abort.abort()
    if (wasReady && removeRegisteredBot(this.core, record.key, record.bot, this.registry))
      return record.bot
  }

  #offline(bot) {
    if (!bot) return
    try {
      this.core.emit("offline", { self_id: bot.self_id, bot })
    } catch {
      this.utility.makeLog("warn", "Bot 断线监听器失败", bot.adapter.name)
    }
  }

  remove(conn, adapter, id, expectedBot) {
    const state = this.#active(conn, adapter)
    const record = state?.bots.get(botKey(id))
    if (record && (expectedBot === undefined || expectedBot === record.bot))
      this.#offline(this.#release(state, record))
  }

  close(conn) {
    const state = this.#states.get(conn)
    if (!state) return
    this.#states.set(conn, null)
    state.dispose()
    const offline = []
    for (const record of state.bots.values()) offline.push(this.#release(state, record))
    state.abort.abort()
    for (const bot of offline) this.#offline(bot)
  }

  terminate(conn, adapter) {
    const state = this.#states.get(conn)
    if (!state || state.adapter !== adapter || state.abort.signal.aborted) return
    this.close(conn)
    conn.terminate?.()
  }
}
