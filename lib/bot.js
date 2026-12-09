import init from "./config/init.js"
import cfg from "./config/config.js"
import PluginsLoader from "./plugins/loader.js"
import ListenerLoader from "./listener/loader.js"
import { EventEmitter } from "events"
import util from "./util.js"
import express from "express"
import compression from "compression"
import http from "node:http"
import { WebSocketServer } from "ws"
import fs from "node:fs/promises"
import fetch from "node-fetch"
import { ulid } from "ulid"
import { authMode, checkServerAccess, fileKey, isDirectLocal } from "./security/server.js"
import BotConnections, { removeRegisteredBot } from "./security/connections.js"
import { accountKey, attachMasterProperty, botKey, eventActor, idKey } from "./security/identity.js"

const uinTimers = new WeakMap()

function masterIds(id, scope) {
  const master = cfg.master
  if (scope) {
    return (
      master[`${scope}/${id}`] ??
      (scope === "OneBotv11" && /^\d+$/.test(id) ? master[id] : undefined) ??
      []
    )
  }
  return master[id] ?? []
}

/** 保留原始 ID，仅补充可无损往返的数字或字符串键 */
function getIdKeys(id) {
  if (typeof id === "number" && Number.isSafeInteger(id)) return [id, String(id)]
  if (typeof id === "string") {
    const number = Number(id)
    if (Number.isSafeInteger(number) && String(number) === id) return [id, number]
  }
  return [id]
}

function findMapKey(map, keys) {
  return keys.find(id => map?.has(id))
}

export default class Yunzai extends EventEmitter {
  stat = { start_time: Date.now() / 1000, online: 0 }
  bot = this
  #registry = Object.create(null)
  bots = new Proxy(this.#registry, {
    set: (target, key, bot) =>
      (Object.hasOwn(target, key) && target[key] === bot) ||
      (this.#allowBotKey(key) && Reflect.set(target, key, bot)),
    defineProperty: (target, key, descriptor) =>
      this.#allowBotKey(key) && Reflect.defineProperty(target, key, descriptor),
    deleteProperty: (target, key) =>
      key !== "stdin" &&
      !this.connections.managed(target[key]) &&
      Reflect.deleteProperty(target, key),
    setPrototypeOf: () => false,
  })
  #eventIdentity = new WeakMap()
  #botGeneration = new WeakMap()
  #generation = 0
  connections = new BotConnections(this, this.#registry, util, (name, data, owner) => {
    data.self_id = owner.bot.self_id
    this.#eventIdentity.set(data, owner)
    return this.#emitEvent(name, data, owner.bot, true)
  })
  uin = Object.assign([], {
    toJSON() {
      if (!this.now) {
        switch (this.length) {
          case 0:
            return ""
          case 1:
          case 2:
            return this[this.length - 1]
        }
        const array = this.slice(1)
        this.now = array[Math.floor(Math.random() * array.length)]
        clearTimeout(uinTimers.get(this))
        uinTimers.set(
          this,
          setTimeout(() => {
            delete this.now
            uinTimers.delete(this)
          }, 60000).unref(),
        )
      }
      return this.now
    },
    toString(raw, ...args) {
      return raw === true
        ? this.__proto__.toString.apply(this, args)
        : this.toJSON().toString(raw, ...args)
    },
    includes(value) {
      const id = accountKey(value)
      return id !== undefined && this.some(i => accountKey(i) === id)
    },
  })
  adapter = Object.defineProperty([], "push", {
    configurable: true,
    writable: true,
    value(...items) {
      for (const item of items)
        if (!item?.path || !this.some(adapter => adapter.path === item.path))
          Array.prototype.push.call(this, item)
      return this.length
    },
  })

  express = Object.assign(express(), { skip_auth: [], quiet: [] })
    .disable("trust proxy")
    .use(this.httpAccess.bind(this))
    .use(compression())
    .get("/status", this.serverStatus.bind(this))
    .use(express.urlencoded({ extended: false }))
    .use(express.json())
    .use(express.raw())
    .use(express.text())
    .use(this.serverHandle.bind(this))
    .post("/exit", this.serverExit.bind(this))

  server = http
    .createServer(this.express)
    .on("error", err => {
      if (typeof this[`server${err.code}`] === "function") return this[`server${err.code}`](err)
      util.makeLog("error", err, "Server")
    })
    .on("upgrade", this.wsConnect.bind(this))

  wss = new WebSocketServer({ noServer: true })
  wsf = Object.create(null)
  fs = Object.create(null)
  fileTimers = new Map()

  constructor() {
    super()
    const methods = new WeakMap()
    const proxy = new Proxy(this.bots, {
      get: (target, prop) => {
        const member = this[prop]
        if (typeof member === "function" && !Object.hasOwn(this, prop) && prop !== "constructor") {
          if (!methods.has(member))
            methods.set(member, (...args) => {
              const result = Reflect.apply(member, this, args)
              return result === this ? proxy : result
            })
          return methods.get(member)
        }
        const value = member ?? util[prop] ?? target[prop]
        if (value !== undefined || typeof prop === "symbol") return value
        for (const i of [this.uin.toString(), ...this.uin])
          if (target[i]?.[prop] !== undefined) {
            util.makeLog("trace", `因不存在 Bot.${prop} 而重定向到 Bot.${i}.${prop}`)
            if (typeof target[i][prop]?.bind === "function") return target[i][prop].bind(target[i])
            return target[i][prop]
          }
        util.makeLog("trace", `不存在 Bot.${prop}`)
      },
    })
    return proxy
  }

  #allowBotKey(key) {
    return Boolean(
      botKey(key) && !(key in this) && !(key in util) && !Object.hasOwn(this.#registry, key),
    )
  }

  registerLocalConsole = (adapter, bot) => {
    if (
      this.#registry.stdin ||
      !this.adapter.includes(adapter) ||
      bot.adapter !== adapter ||
      adapter.id !== "stdin" ||
      typeof adapter.isLocalEvent !== "function"
    )
      return false
    this.#registry.stdin = bot
    if (!this.uin.includes("stdin")) this.uin.push("stdin")
    return true
  }

  serverAuth(req, upgrade = false) {
    req.rid = `${req.socket.remoteAddress ?? "unknown"}:${req.socket.remotePort ?? "?"}`
    const protocol = upgrade ? "WS" : "HTTP"
    req.sid = `${protocol}${req.socket.encrypted ? "S" : ""}:${req.socket.localPort ?? "?"}`
    const result = checkServerAccess(req, {
      ready: this.stat.online === 2,
      auth: cfg.server.auth,
      upgrade,
    })
    if (!result.ok)
      util.makeLog(
        "warn",
        [req.method, result.status, result.reason],
        `${req.sid} <= ${req.rid}`,
        true,
      )
    return result
  }

  httpAccess(req, res, next) {
    const result = this.serverAuth(req)
    if (!result.ok) return res.sendStatus(result.status)
    if (result.file) return this.fileSend(req, res, result.file)
    next()
  }

  serverStatus(req) {
    req.res.type("json")
    req.res.send(
      JSON.stringify(process.report.getReport()).replace(
        /(?:(?:25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)\.){3}(?:25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)/g,
        "[IPv4]",
      ),
    )
  }

  serverHandle(req) {
    let quiet = false
    for (const i of req.app.quiet)
      if (req.originalUrl.startsWith(i)) {
        quiet = true
        break
      }

    util.makeLog(quiet ? "debug" : "mark", [req.method, "请求"], `${req.sid} <= ${req.rid}`, true)
    req.next()
  }

  async serverExit(req) {
    if (!isDirectLocal(req)) return req.res.sendStatus(403)
    req.res.sendStatus(204)
    this.exit(1)
  }

  wsConnect(req, socket, head) {
    const reject = status =>
      socket.end(
        `HTTP/1.1 ${status} ${http.STATUS_CODES[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
      )
    const result = this.serverAuth(req, true)
    if (!result.ok) return reject(result.status)

    const path = result.path.split("/")[1]
    if (!this.wsf[path]?.length) return reject(404)
    req.query = Object.fromEntries(result.query)

    this.wss.handleUpgrade(req, socket, head, conn => {
      util.makeLog("mark", "建立连接", `${req.sid} <=> ${req.rid}`, true)
      conn.on("error", () => {
        util.makeLog("error", "连接错误", `${req.sid} <=> ${req.rid}`, true)
        this.cleanupBotConnection(conn)
        conn.terminate()
      })
      conn.on("close", () => {
        util.makeLog("mark", "断开连接", `${req.sid} <≠> ${req.rid}`, true)
        this.cleanupBotConnection(conn)
      })
      conn.sendMsg = msg => {
        if (!Buffer.isBuffer(msg)) msg = util.String(msg)
        return conn.send(msg)
      }
      for (const handler of this.wsf[path])
        Promise.resolve()
          .then(() => handler(conn, req, socket, head))
          .catch(() => {
            util.makeLog("error", "WebSocket 处理器初始化失败", `${req.sid} <=> ${req.rid}`, true)
            conn.terminate()
          })
    })
  }

  closeServerConnections() {
    for (const ws of this.wss.clients) {
      this.cleanupBotConnection(ws)
      ws.terminate()
    }
  }

  async serverEADDRINUSE(err, https) {
    util.makeLog(
      "error",
      ["监听端口", https ? cfg.server.https.port : cfg.server.port, "错误", err],
      "Server",
    )
    if (https) return
    try {
      await fetch(`http://localhost:${cfg.server.port}/exit`, {
        headers: cfg.server.auth || undefined,
        method: "POST",
        signal: AbortSignal.timeout(5000),
      })
    } catch {}
    this.server_listen_time = (this.server_listen_time || 0) + 1
    await util.sleep(this.server_listen_time * 1000)
    this.server.listen(cfg.server.port, cfg.server.host || undefined)
  }

  serverError(err, req, res, next) {
    const status =
      Number.isInteger(err.status) && err.status >= 400 && err.status < 500 ? err.status : 500
    util.makeLog(
      "error",
      ["HTTP", req.method, "请求错误", status],
      `${req.sid} <≠ ${req.rid}`,
      true,
    )
    if (res.headersSent) return res.end()
    return res.status(status).end()
  }

  async serverLoad(https) {
    const server = https ? "httpsServer" : "server"
    this[server].listen(
      https ? cfg.server.https.port : cfg.server.port,
      cfg.server.host || undefined,
    )
    try {
      await util.promiseEvent(this[server], "listening", https && "error")
    } catch (err) {
      return
    }
    const { address, port } = this[server].address()
    util.makeLog(
      "mark",
      [
        `启动 HTTP${https ? "S" : ""} 服务器`,
        logger.green(`http${https ? "s" : ""}://[${address}]:${port}`),
      ],
      "Server",
    )
    this.url = (https && cfg.server.https.url) || cfg.server.url
    for (const name of [404, "timeout"])
      this.fileToUrl(`resources/http/File/${name}.jpg`, { name, time: false, times: false })
  }

  async httpsLoad() {
    try {
      this.httpsServer = (await import("node:https"))
        .createServer(
          {
            key: await fs.readFile(cfg.server.https.key),
            cert: await fs.readFile(cfg.server.https.cert),
          },
          this.express,
        )
        .on("error", err => {
          if (typeof this[`server${err.code}`] === "function")
            return this[`server${err.code}`](err, true)
          util.makeLog("error", err, "Server")
        })
        .on("upgrade", this.wsConnect.bind(this))
      return this.serverLoad(true)
    } catch (err) {
      util.makeLog("error", ["创建 HTTPS 服务器错误", err], "Server")
    }
  }

  async run() {
    if (this.stat.online !== 0) return
    this.stat.online = 1
    await init()
    await this.serverLoad()
    if (cfg.server.https?.key && cfg.server.https.cert) await this.httpsLoad()
    await PluginsLoader.load()
    await ListenerLoader.load()

    this.express.use(req => req.res.redirect(cfg.server.redirect)).use(this.serverError.bind(this))
    this.stat.online = 2
    this.logServerAccess()
    util.makeLog(
      "info",
      `已注册 WebSocket 路由：${logger.cyan(`[${Object.keys(this.wsf)}]`)}`,
      "WebSocket",
    )
    this.emit("online", this)
  }

  logServerAccess() {
    const mode = authMode(cfg.server.auth)
    const descriptions = {
      invalid: "server.auth 配置无效，拒绝连接",
      local: "未配置鉴权，仅接受直连回环；反向代理、局域网和容器间访问须开启鉴权",
      authenticated: "已启用服务端鉴权；仅独立文件下载路由免凭据",
    }
    util.makeLog(mode === "authenticated" ? "info" : "warn", descriptions[mode], "Server")
  }

  async fileToUrl(file, opts = {}) {
    const {
      name,
      time = cfg.bot.file_to_url_time * 60000,
      times = cfg.bot.file_to_url_times,
    } = opts

    file =
      (typeof file === "object" && !Buffer.isBuffer(file) && { ...file }) ||
      (await util.fileType({ file, name }, { http: true }))
    if (!Buffer.isBuffer(file.buffer)) return file.buffer
    file.name = fileKey(file.name) || ulid()

    if (typeof times === "number") file.times = times
    this.fs[file.name] = file
    this.setFileTimeout(file.name, file, time)

    return new URL(`File/${file.name}`, this.url)
  }

  setFileTimeout(name, file, time) {
    const oldTimer = this.fileTimers.get(name)
    if (oldTimer) clearTimeout(oldTimer)
    this.fileTimers.delete(name)
    if (!time) return

    const timer = setTimeout(() => {
      if (this.fileTimers.get(name) !== timer || this.fs[name] !== file) return
      this.fileTimers.delete(name)
      this.expireFile(name, file)
    }, time).unref()
    this.fileTimers.set(name, timer)
  }

  expireFile(name, file) {
    if (this.fs[name] !== file) return
    this.fs[name] = this.fs.timeout

    const oldTimer = this.fileTimers.get(name)
    if (oldTimer) clearTimeout(oldTimer)
    const timer = setTimeout(() => {
      if (this.fs[name] === this.fs.timeout) delete this.fs[name]
      if (this.fileTimers.get(name) === timer) this.fileTimers.delete(name)
    }, 60000).unref()
    this.fileTimers.set(name, timer)
  }

  cleanupBotConnection(ws) {
    this.connections.close(ws)
    for (const [self_id, bot] of Object.entries(this.bots))
      if (bot?.ws === ws && !this.connections.managed(bot)) removeRegisteredBot(this, self_id, bot)
  }

  fileSend(req, res, url) {
    let file = this.fs[url] || this.fs[404]
    const found = this.fs[url] && file !== this.fs.timeout

    if (req.method === "GET" && typeof file?.times === "number") {
      if (file.times > 0) {
        file.times--
        if (file.times <= 0) this.expireFile(url, file)
      } else {
        this.expireFile(url, file)
        file = this.fs.timeout
      }
    }

    if (!Buffer.isBuffer(file?.buffer)) return res.sendStatus(404)
    if (!found) res.status(this.fs[url] ? 410 : 404)
    res.set({
      "Content-Type": file.type?.mime || "application/octet-stream",
      "Content-Security-Policy": "sandbox; default-src 'none'",
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "private, no-store",
    })

    util.makeLog(
      "mark",
      `发送文件：${(file.buffer.length / 1024).toFixed(2)}KB`,
      `${req.sid} => ${req.rid}`,
      true,
    )
    res.send(file.buffer)
  }

  prepareEvent(data, bot = this.bots[accountKey(data.self_id)], managed = false) {
    if (!bot) return
    if (data.bot !== bot)
      Object.defineProperty(data, "bot", {
        value: bot,
      })

    const hasUser = Boolean(idKey(data.user_id))
    const hasGroup = Boolean(idKey(data.group_id))
    if (hasUser) {
      if (!data.friend || (managed && typeof data.friend.sendMsg !== "function"))
        Object.defineProperty(data, "friend", {
          value: data.bot.pickFriend?.(data.user_id),
        })
      data.sender ||= { user_id: data.user_id }
      data.sender.nickname ||= data.friend?.name || data.friend?.nickname
    }

    if (hasGroup) {
      if (!data.group || (managed && typeof data.group.pickMember !== "function"))
        Object.defineProperty(data, "group", {
          value: data.bot.pickGroup?.(data.group_id),
        })
      data.group_name ||= data.group?.name || data.group?.group_name
    }

    if (hasGroup && data.group && hasUser) {
      if (!data.member || (managed && typeof data.member.sendMsg !== "function"))
        Object.defineProperty(data, "member", {
          value: data.group.pickMember?.(data.user_id),
        })
      data.sender.nickname ||= data.member?.name || data.member?.nickname
      data.sender.card ||= data.member?.card
    }

    if (data.bot.adapter?.id) data.adapter_id = data.bot.adapter.id
    if (data.bot.adapter?.name) data.adapter_name = data.bot.adapter.name

    for (const i of [data.friend, data.group, data.member]) {
      if (!i || typeof i !== "object") continue
      i.sendFile ??= (file, name) => i.sendMsg(segment.file(file, name))
      i.makeForwardMsg ??= this.makeForwardMsg
      i.sendForwardMsg ??= msg => this.sendForwardMsg(msg => i.sendMsg(msg), msg)
      i.getInfo ??= () => i.info || i
    }

    if (typeof data.reply !== "function") {
      if (typeof data.group?.sendMsg === "function")
        data.reply = data.group.sendMsg.bind(data.group)
      else if (typeof data.friend?.sendMsg === "function")
        data.reply = data.friend.sendMsg.bind(data.friend)
    }
  }

  em = (name = "", data = {}) => {
    if (!data || typeof data !== "object") return false
    const id = accountKey(data.self_id)
    const bot = id === undefined ? undefined : this.#registry[id]
    const local = id === "stdin" && bot?.adapter?.isLocalEvent?.(data) === true
    if (id?.toLowerCase() === "stdin" && !local) return false
    if (bot && this.connections.managed(bot)) {
      if (data.post_type) return false
    } else if (bot) this.#eventIdentity.set(data, { key: id, bot })
    return this.#emitEvent(name, data, bot)
  }

  #emitEvent(name, data, bot, managed) {
    if (Object.hasOwn(data, "isMaster")) attachMasterProperty(data)
    this.prepareEvent(data, bot, managed)
    while (true) {
      this.emit(name, data)
      const i = name.lastIndexOf(".")
      if (i === -1) break
      name = name.slice(0, i)
    }
    return true
  }

  #isCurrent(identity) {
    return identity.conn ? identity.ready : this.#registry[identity.key] === identity.bot
  }

  #eventScope(identity, data) {
    return identity.scope === "OneBotv11" && data.guild_id && data.channel_id
      ? "OneBotv11/guild"
      : identity.scope
  }

  isEventCurrent = data => {
    const identity = this.#eventIdentity.get(data)
    return !identity || this.#isCurrent(identity)
  }

  masterKey = data => {
    const identity = this.#eventIdentity.get(data)
    if (!identity || !this.#isCurrent(identity)) return
    const scope = this.#eventScope(identity, data)
    return scope ? `${scope}/${identity.key}` : identity.key
  }

  eventContextKey = data => {
    const identity = this.#eventIdentity.get(data)
    if (!identity) return [data.self_id]
    const { bot, key } = identity
    if (!this.#botGeneration.has(bot)) this.#botGeneration.set(bot, ++this.#generation)
    return [key, this.#eventScope(identity, data), this.#botGeneration.get(bot)]
  }

  getEventMasterIds = data => {
    const identity = this.#eventIdentity.get(data)
    return identity && this.#isCurrent(identity)
      ? masterIds(identity.key, this.#eventScope(identity, data))
      : []
  }

  isMasterEvent = data => {
    const identity = this.#eventIdentity.get(data)
    if (!identity || !this.#isCurrent(identity)) return false
    const actor = eventActor(data)
    return (
      actor !== undefined &&
      masterIds(identity.key, this.#eventScope(identity, data)).includes(actor)
    )
  }

  getFriendArray() {
    const array = []
    for (const bot_id of this.uin)
      for (const [id, i] of this.bots[bot_id].fl || []) array.push({ ...i, bot_id })
    return array
  }

  getFriendList() {
    const array = []
    for (const bot_id of this.uin) array.push(...(this.bots[bot_id].fl?.keys() || []))
    return array
  }

  getFriendMap() {
    const map = new Map()
    for (const bot_id of this.uin)
      for (const [id, i] of this.bots[bot_id].fl || []) map.set(id, { ...i, bot_id })
    return map
  }
  get fl() {
    return this.getFriendMap()
  }

  getGroupArray() {
    const array = []
    for (const bot_id of this.uin)
      for (const [id, i] of this.bots[bot_id].gl || []) array.push({ ...i, bot_id })
    return array
  }

  getGroupList() {
    const array = []
    for (const bot_id of this.uin) array.push(...(this.bots[bot_id].gl?.keys() || []))
    return array
  }

  getGroupMap() {
    const map = new Map()
    for (const bot_id of this.uin)
      for (const [id, i] of this.bots[bot_id].gl || []) map.set(id, { ...i, bot_id })
    return map
  }
  get gl() {
    return this.getGroupMap()
  }
  get gml() {
    const map = new Map()
    for (const bot_id of this.uin)
      for (const [id, i] of this.bots[bot_id].gml || [])
        map.set(id, Object.assign(new Map(i), { bot_id }))
    return map
  }

  pickFriend(user_id, strict) {
    const keys = getIdKeys(user_id)
    const bot = this.bots[this.uin]
    const id = findMapKey(bot?.fl, keys)
    if (id !== undefined) return bot.pickFriend(id)

    let user
    for (const bot_id of this.uin) {
      const id = findMapKey(this.bots[bot_id]?.fl, keys)
      if (id !== undefined) user = { bot_id, id }
    }

    if (!user) {
      for (const bot_id of this.uin) {
        for (const members of this.bots[bot_id]?.gml?.values() || []) {
          const id = findMapKey(members, keys)
          if (id !== undefined) {
            user = { bot_id, id }
            break
          }
        }
        if (user) break
      }
    }

    if (user) return this.bots[user.bot_id].pickFriend(user.id)
    if (strict) return false
    if (typeof user_id === "string") user_id = keys[1] || user_id
    util.makeLog("debug", ["因不存在用户", user_id, "而随机选择Bot", this.uin.toJSON()])
    return this.bots[this.uin].pickFriend(user_id)
  }
  get pickUser() {
    return this.pickFriend
  }

  pickGroup(group_id, strict) {
    const keys = getIdKeys(group_id)
    const bot = this.bots[this.uin]
    const id = findMapKey(bot?.gl, keys)
    if (id !== undefined) return bot.pickGroup(id)

    let group
    for (const bot_id of this.uin) {
      const id = findMapKey(this.bots[bot_id]?.gl, keys)
      if (id !== undefined) group = { bot_id, id }
    }

    if (group) return this.bots[group.bot_id].pickGroup(group.id)
    if (strict) return false
    if (typeof group_id === "string") group_id = keys[1] || group_id
    util.makeLog("debug", ["因不存在群", group_id, "而随机选择Bot", this.uin.toJSON()])
    return this.bots[this.uin].pickGroup(group_id)
  }

  pickMember(group_id, user_id) {
    return this.pickGroup(group_id).pickMember(user_id)
  }

  sendFriendMsg(bot_id, user_id, ...args) {
    try {
      if (!bot_id) return this.pickFriend(user_id).sendMsg(...args)

      if (this.uin.includes(bot_id) && this.bots[bot_id])
        return this.bots[bot_id].pickFriend(user_id).sendMsg(...args)

      if (!args.length && this.pickFriend(bot_id, true))
        return this.pickFriend(bot_id).sendMsg(user_id)

      const { promise, resolve, reject } = Promise.withResolvers()
      const listener = data => {
        resolve(data.bot.pickFriend(user_id).sendMsg(...args))
        clearTimeout(timeout)
      }
      const timeout = setTimeout(() => {
        reject(Object.assign(Error("等待 Bot 上线超时"), { bot_id, user_id, args }))
        this.off(`connect.${bot_id}`, listener)
      }, 300000)
      this.once(`connect.${bot_id}`, listener)
      return promise
    } catch (err) {
      util.makeLog("error", ["发送好友消息错误", args, err], `${bot_id} => ${user_id}`, true)
    }
  }

  sendGroupMsg(bot_id, group_id, ...args) {
    try {
      if (!bot_id) return this.pickGroup(group_id).sendMsg(...args)

      if (this.uin.includes(bot_id) && this.bots[bot_id])
        return this.bots[bot_id].pickGroup(group_id).sendMsg(...args)

      if (!args.length && this.pickGroup(bot_id, true))
        return this.pickGroup(bot_id).sendMsg(group_id)

      const { promise, resolve, reject } = Promise.withResolvers()
      const listener = data => {
        resolve(data.bot.pickGroup(group_id).sendMsg(...args))
        clearTimeout(timeout)
      }
      const timeout = setTimeout(() => {
        reject(Object.assign(Error("等待 Bot 上线超时"), { bot_id, group_id, args }))
        this.off(`connect.${bot_id}`, listener)
      }, 300000)
      this.once(`connect.${bot_id}`, listener)
      return promise
    } catch (err) {
      util.makeLog("error", ["发送群消息错误", args, err], `${bot_id} => ${group_id}`, true)
    }
  }

  getTextMsg(fnc = () => true) {
    if (typeof fnc !== "function") {
      const { self_id, user_id } = fnc
      const bot = accountKey(self_id)
      const user = accountKey(user_id)
      fnc = data =>
        Boolean(
          bot && user && accountKey(data.self_id) === bot && accountKey(data.user_id) === user,
        )
    }

    const { promise, resolve } = Promise.withResolvers()
    const listener = data => {
      try {
        if (!fnc(data)) return

        let msg = ""
        for (const i of data.message) if (i.type === "text" && i.text) msg += i.text.trim()
        if (!msg) return

        resolve(msg)
        this.off("message", listener)
      } catch (err) {
        util.makeLog("error", err, data.self_id)
      }
    }
    this.on("message", listener)
    return promise
  }

  getMasterMsg() {
    return this.getTextMsg(this.isMasterEvent)
  }

  async sendMasterMsg(msg, bot_array = [...this.uin], sleep = 5000) {
    const ret = Object.create(null)
    await Promise.allSettled(
      (Array.isArray(bot_array) ? bot_array : [bot_array]).map(async bot_id => {
        const bot = this.bots[bot_id]
        if (!bot || (this.connections.managed(bot) && !this.connections.current(bot))) return
        ret[bot_id] = Object.create(null)
        for (const user_id of masterIds(String(bot_id), this.connections.scope(bot))) {
          ret[bot_id][user_id] = Promise.resolve()
            .then(() => {
              if (this.bots[bot_id] === bot) return bot.pickFriend(user_id).sendMsg(msg)
            })
            .catch(() => false)
          if (sleep) await util.sleep(sleep, ret[bot_id][user_id])
        }
      }),
    )
    return ret
  }

  makeForwardMsg(msg) {
    return { type: "node", data: msg }
  }

  makeForwardArray(msg = [], node = {}) {
    const forward = []
    for (const message of Array.isArray(msg) ? msg : [msg]) forward.push({ ...node, message })
    return this.makeForwardMsg(forward)
  }

  async sendForwardMsg(send, msg) {
    const messages = []
    for (const { message } of Array.isArray(msg) ? msg : [msg]) messages.push(await send(message))
    return messages
  }

  async redisExit() {
    if (!(typeof redis === "object" && redis.process)) return false
    const p = redis.process
    delete redis.process
    await util.sleep(
      5000,
      redis.save().catch(() => {}),
    )
    return p.kill()
  }

  /**
   * 进程退出清理
   *
   * 等待 Bot 的 exit 事件监听执行完毕，监听可以异步，超时后不再等待
   * @example Bot.once("exit", async reason => await browser.close())
   * @param reason 退出原因 exit | restart
   * @param ms 最长等待时间
   */
  async exitEvent(reason = "exit", ms = 10000) {
    const tasks = this.rawListeners("exit").map(fnc =>
      Promise.resolve()
        .then(() => fnc.call(this, reason))
        .catch(err => util.makeLog("error", err, `exit ${reason}`)),
    )
    if (!tasks.length) return
    let timer
    await Promise.race([
      Promise.all(tasks).then(() => clearTimeout(timer)),
      new Promise(resolve => {
        timer = setTimeout(() => {
          util.makeLog("warn", `退出清理超时：${tasks.length} 个任务未完成`, `exit ${reason}`)
          resolve()
        }, ms)
      }),
    ])
  }

  async exit(code = 0) {
    await this.exitEvent("exit")
    await this.redisExit()
    switch (global.start_type) {
      case "pm2":
        return util.exec("pnpm stop")
      case "external":
        return process.exit(255)
    }
    process.exit(code)
  }

  async restart() {
    await this.exitEvent("restart")
    await this.redisExit()

    /**
     * execve 会原地替换进程映像来完成重启（进程 ID 不变、无需进程托管），
     * 但它不触发任何退出事件，插件依赖进程退出的资源清理会被整个跳过，
     * 因此在退出事件的最后一步再执行，保证清理先于映像替换
     */
    if (process.platform !== "win32" && process.execve) {
      process.once("exit", () => {
        try {
          process.execve(process.argv[0], process.argv, process.env)
        } catch (err) {
          util.makeLog("error", ["execve 重启失败，请手动重启", err], "restart")
          /** 无进程托管的启动方式需要自行拉起新进程 */
          if (global.start_type === "internal")
            util.cmdStart(process.argv[0], process.argv.slice(1))
        }
      })
      return process.exit()
    }

    switch (global.start_type) {
      case "pm2":
        await util.exec("pnpm run restart")
        break
      case "internal":
        util.cmdStart(process.argv[0], process.argv.slice(1))
        break
    }
    process.exit()
  }
}
