import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { once } from "node:events"
import { writeFile } from "node:fs/promises"
import { createServer, request as httpRequest } from "node:http"
import { request as httpsRequest } from "node:https"
import { fileURLToPath } from "node:url"
import { setTimeout as delay } from "node:timers/promises"
import test, { after } from "node:test"
import { WebSocketServer } from "ws"
import {
  fixture,
  listen,
  Socket,
  stopServer,
  text,
  tlsCredentials,
  until,
  upgrade,
} from "./helpers.js"

const sandbox = await fixture()
const { default: Yunzai } = await import("../../lib/bot.js").catch(err => {
  console.error(err)
  process.exit(1)
})
const { default: cfg } = await import("../../lib/config/config.js")
const { default: plugins } = await import("../../lib/plugins/loader.js")
const { default: log4js } = await import("log4js")
const logs = []
for (const level of ["trace", "debug", "info", "warn", "mark", "error"])
  logger.logger[level] = (...values) => logs.push(values)
global.Bot = new Yunzai()
for (const name of ["OneBotv11", "ComWeChat", "GSUIDCore", "OPQBot", "Milky", "Satori", "stdin"])
  await import(`../../plugins/adapter/${name}.js`)
const adapters = new Map(Bot.adapter.map(adapter => [adapter.path, adapter.constructor]))

after(async () => {
  await new Promise(resolve => log4js.shutdown(resolve))
  await sandbox.cleanup()
})

function newBot(...names) {
  global.Bot = new Yunzai()
  Bot.stat.online = 2
  cfg.config["config.server"] = { auth: null, port: 0, host: "127.0.0.1" }
  cfg.config["config.other"] = { master: ["stdin:stdin"] }
  for (const name of names) Bot.adapter.push(new (adapters.get(name))())
  return Bot
}

function observe() {
  const events = []
  Bot.on("message", event => {
    plugins.dealEvent(event, {})
    events.push(event)
  })
  return events
}

function http(base, path, { method = "GET", headers, body } = {}) {
  return new Promise((resolve, reject) => {
    const send = base.startsWith("https:") ? httpsRequest : httpRequest
    const request = send(
      `${base}${path}`,
      { method, headers, rejectUnauthorized: false, timeout: 4000 },
      response => {
        const chunks = []
        response.on("data", chunk => chunks.push(chunk))
        response.on("end", () =>
          resolve({
            status: response.statusCode,
            body: Buffer.concat(chunks).toString(),
            headers: response.headers,
          }),
        )
        response.on("error", reject)
      },
    )
    request.on("error", reject)
    request.on("timeout", () => request.destroy(new Error("fixture HTTP timeout")))
    request.end(body)
  })
}

async function bindSocket(name, socket, headers = {}) {
  if (!Bot.wsf[name]) await Bot.adapter.find(candidate => candidate.path === name).load()
  for (const handler of Bot.wsf[name]) handler(socket, { headers })
  return socket
}

test("实机 HTTP/S 与 WS/S 共用准入、拒绝未就绪、热切断旧 WS", { timeout: 12000 }, async context => {
  const bot = newBot()
  bot.stat.online = 1
  const tls = tlsCredentials()
  await writeFile("server.key", tls.key)
  await writeFile("server.crt", tls.cert)
  cfg.config["config.server"].https = { port: 0, key: "server.key", cert: "server.crt" }
  let hits = 0
  bot.express.get("/health", (req, res) => res.send(`${++hits}`))
  bot.wsf.health = [ws => ws.send("ready")]
  await bot.serverLoad()
  await bot.httpsLoad()
  context.after(async () => {
    bot.closeServerConnections()
    await Promise.all([stopServer(bot.server), stopServer(bot.httpsServer)])
  })
  const base = `http://127.0.0.1:${bot.server.address().port}`
  const tlsBase = `https://127.0.0.1:${bot.httpsServer.address().port}`
  const transports = [base, tlsBase]
  const wsUrl = address => `${address.replace("http", "ws")}/health`
  for (const address of transports) {
    assert.equal((await http(address, "/health")).status, 503)
    assert.equal(await upgrade(wsUrl(address), { rejectUnauthorized: false }), 503)
  }
  assert.equal(hits, 0)
  assert.equal(bot.listenerCount("online"), 0)

  bot.stat.online = 2
  for (const address of transports) {
    assert.equal((await http(address, "/health")).status, 200)
    assert.equal((await http(address, "/health", { headers: { via: "test relay" } })).status, 403)
    assert.equal(
      await upgrade(wsUrl(address), {
        rejectUnauthorized: false,
        headers: { forwarded: "for=127.0.0.1" },
      }),
      403,
    )
    assert.equal(
      await upgrade(wsUrl(address), {
        rejectUnauthorized: false,
        headers: { origin: "https://example.test" },
      }),
      403,
    )
    const ws = await upgrade(wsUrl(address), { rejectUnauthorized: false })
    assert.equal(ws.readyState, 1)
    ws.terminate()
  }
  cfg.config["config.server"].auth = { "X-Yunzai-Fixture": "old-fixture-credential" }
  const oldHeaders = { "X-Yunzai-Fixture": "old-fixture-credential" }
  for (const address of transports) {
    assert.equal((await http(address, "/health")).status, 401)
    assert.equal(await upgrade(wsUrl(address), { rejectUnauthorized: false }), 401)
    assert.equal((await http(address, "/health", { headers: oldHeaders })).status, 200)
  }
  const wss = await upgrade(wsUrl(tlsBase), { rejectUnauthorized: false, headers: oldHeaders })
  const closed = once(wss, "close")
  cfg.config["config.server"].auth = { "X-Yunzai-Fixture": "new-fixture-credential" }
  cfg.change_server()
  await closed
  for (const address of transports) {
    assert.equal(
      await upgrade(wsUrl(address), { rejectUnauthorized: false, headers: oldHeaders }),
      401,
    )
    const ws = await upgrade(wsUrl(address), {
      rejectUnauthorized: false,
      headers: { "X-Yunzai-Fixture": "new-fixture-credential" },
    })
    assert.equal(ws.readyState, 1)
    ws.terminate()
  }
  cfg.config["config.server"].auth = []
  assert.equal((await http(tlsBase, "/health")).status, 503)
  assert.equal(await upgrade(wsUrl(base)), 503)
})

test(
  "Guoba 模拟网关、登录和管理会话必须分别授权；凭据不记日志",
  { timeout: 10000 },
  async context => {
    const bot = newBot()
    const apiKey = randomBytes(32).toString("hex")
    const session = "fixture-admin-session"
    const browserCookie = "fixture-browser-session"
    const loginCode = "fixture-password"
    const authHeader = "X-Gateway-Fixture"
    const backend = `http://${await listen(bot.server)}`
    const relay = createServer(async (req, res) => {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      if (req.headers.cookie !== browserCookie) return res.writeHead(401).end()
      const result = await http(backend, req.url, {
        method: req.method,
        body: Buffer.concat(chunks),
        headers: {
          [authHeader]: apiKey,
          "x-forwarded-for": "203.0.113.11",
          "x-panel-session": req.headers["x-panel-session"] ?? "",
          "content-type": "application/json",
          "content-length": chunks.reduce((length, chunk) => length + chunk.length, 0),
        },
      })
      res.writeHead(result.status).end(result.body)
    })
    const browser = `http://${await listen(relay)}`
    context.after(async () => {
      bot.closeServerConnections()
      await Promise.all([stopServer(bot.server), stopServer(relay)])
    })
    cfg.config["config.server"].auth = { [authHeader]: apiKey }
    bot.express.skip_auth.push("/guoba")
    bot.express.get("/guoba/", (req, res) => res.send("fixture panel"))
    bot.express.get("/guoba/assets/panel.js", (req, res) => res.send("fixture static"))
    let authenticated = false
    let handled = 0
    bot.express.post("/guoba/api/login/code/check", (req, res) => {
      if (req.body?.code !== loginCode) return res.sendStatus(401)
      authenticated = true
      res.send(session)
    })
    bot.express.use("/guoba/api", (req, res, next) => {
      if (!authenticated || req.headers["x-panel-session"] !== session) return res.sendStatus(401)
      next()
    })
    for (const name of ["install", "uninstall", "update", "config", "files", "restart"])
      bot.express.post(`/guoba/api/${name}`, (req, res) => {
        handled++
        res.sendStatus(204)
      })
    bot.wsf.guoba = [ws => ws.send("fixture panel websocket")]

    assert.equal(await upgrade(backend.replace("http", "ws") + "/guoba"), 401)
    assert.equal((await http(backend, "/guoba/")).status, 401)
    assert.equal((await http(browser, "/guoba/")).status, 401)
    const headers = { Cookie: browserCookie, "Content-Type": "application/json" }
    assert.equal((await http(browser, "/guoba/", { headers })).body, "fixture panel")
    assert.equal((await http(browser, "/guoba/assets/panel.js", { headers })).status, 200)
    const login = await http(browser, "/guoba/api/login/code/check", {
      method: "POST",
      headers,
      body: JSON.stringify({ code: loginCode }),
    })
    assert.equal(login.body, session)
    assert.equal(
      (
        await http(backend, "/guoba/api/config", {
          method: "POST",
          headers: { "X-Panel-Session": session },
        })
      ).status,
      401,
    )
    for (const name of ["install", "uninstall", "update", "config", "files", "restart"]) {
      const path = `/guoba/api/${name}`
      assert.equal((await http(browser, path, { method: "POST", headers })).status, 401)
      assert.equal(
        (
          await http(browser, path, {
            method: "POST",
            headers: { ...headers, "X-Panel-Session": session },
          })
        ).status,
        204,
      )
    }
    assert.equal(handled, 6)
    const querySecret = "fixture-query-secret"
    const badSecret = "fixture-incorrect-authorization"
    await http(backend, `/guoba/?token=${querySecret}`, {
      headers: { Authorization: badSecret, Cookie: browserCookie, [authHeader]: badSecret },
    })
    await upgrade(`${backend.replace("http", "ws")}/guoba?token=${querySecret}`, {
      headers: { [authHeader]: badSecret },
    })
    for (const secret of [apiKey, session, browserCookie, loginCode, querySecret, badSecret])
      assert.equal(JSON.stringify(logs).includes(secret), false)
    cfg.config["config.server"].auth = null
    assert.equal((await http(browser, "/guoba/", { headers })).status, 403)
  },
)

test("文件 GET/HEAD、次数、有效期与插件路由隔离", { timeout: 8000 }, async context => {
  const bot = newBot()
  const base = `http://${await listen(bot.server)}`
  bot.bot.url = base
  context.after(() => stopServer(bot.server))
  cfg.config["config.server"].auth = { Authorization: "Bearer fixture" }
  bot.express.skip_auth.push("/Files")
  bot.express.get("/Files/manage", (req, res) => res.send("fixture management"))
  const media = Buffer.from(text)
  const file = await bot.fileToUrl(
    { buffer: media, name: "test sound.wav", type: { mime: "audio/wav" } },
    { times: 1, time: false },
  )
  assert.equal((await http(base, file.pathname, { method: "HEAD" })).status, 200)
  const response = await http(base, file.pathname)
  assert.equal(response.body, text)
  assert.equal(response.headers["content-type"], "audio/wav")
  assert.match(response.headers["content-security-policy"], /sandbox/)
  assert.equal((await http(base, file.pathname)).status, 404)
  assert.equal((await http(base, "/Files/manage")).status, 401)
  const expired = await bot.fileToUrl(
    { buffer: media, name: "expiry.png" },
    { times: false, time: 20 },
  )
  await until(() => !bot.fs["expiry.png"])
  assert.equal((await http(base, expired.pathname)).status, 404)
  cfg.config["config.server"].auth = null
  const local = await bot.fileToUrl(
    { buffer: media, name: "local.png" },
    { times: false, time: false },
  )
  assert.equal(
    (await http(base, local.pathname, { headers: { "x-forwarded-for": "127.0.0.1" } })).status,
    403,
  )
  assert.equal((await http(base, local.pathname)).body, text)
})

test("server.yaml 损坏时拒绝请求且不打印配置内容，修复后恢复", { timeout: 8000 }, async context => {
  const bot = newBot()
  const base = `http://${await listen(bot.server)}`
  context.after(() => stopServer(bot.server))
  bot.express.get("/health", (req, res) => res.sendStatus(204))
  const notLogged = randomBytes(16).toString("hex")
  await writeFile("config/config/server.yaml", `auth: [${notLogged}`)
  delete cfg.config["config.server"]
  assert.equal((await http(base, "/health")).status, 503)
  assert.equal(JSON.stringify(logs).includes(notLogged), false)
  await writeFile("config/config/server.yaml", "auth: {}\n")
  delete cfg.config["config.server"]
  assert.equal((await http(base, "/health")).status, 204)
})

function oneLifecycle(id, type = "connect") {
  return { post_type: "meta_event", meta_event_type: "lifecycle", sub_type: type, self_id: id }
}

function oneMessage(id, user) {
  return {
    post_type: "message",
    self_id: id,
    message_type: "private",
    sub_type: "friend",
    user_id: user,
    sender: { user_id: user },
    message: [{ type: "text", data: { text } }],
    raw_message: text,
  }
}

function answerOne(id, request, ws) {
  if (request.action === "fixture_pending") return
  const data = request.action === "get_login_info" ? { user_id: id, nickname: "Fixture" } : {}
  ws.receive({ echo: request.echo, retcode: 0, data })
}

test("OneBotv11 真 WS、认证后双向消息及主人断言", { timeout: 8000 }, async context => {
  const bot = newBot("OneBotv11")
  cfg.config["config.server"].auth = { Authorization: "Bearer fixture-protocol" }
  cfg.config["config.other"].master = ["5100:71"]
  await bot.adapter[0].load()
  const address = await listen(bot.server)
  context.after(async () => {
    bot.closeServerConnections()
    await stopServer(bot.server)
  })
  const events = observe()
  assert.equal(await upgrade(`ws://${address}/OneBotv11`), 401)
  const headers = { Authorization: "Bearer fixture-protocol", "X-Self-ID": "5100" }
  const ws = await upgrade(`ws://${address}/OneBotv11`, { headers })
  const peer = { receive: packet => ws.send(JSON.stringify(packet)) }
  ws.on("message", raw => answerOne(5100, JSON.parse(raw), peer))
  peer.receive(oneLifecycle(5100))
  await until(() => bot.bots[5100])
  const waitMaster = bot.getMasterMsg()
  peer.receive(oneMessage(5100, 71))
  await until(() => events.length === 1)
  assert.equal(await waitMaster, text)
  assert.equal(events[0].bot, bot[5100])
  assert.equal(plugins.filtPermission(events[0], { permission: "master" }), true)
  await events[0].reply(text)
  ws.terminate()
  await until(() => !bot.bots[5100])
  assert.equal(events[0].isMaster, false)
})

test("已认证 WebSocket 连发 128 条普通消息仅鉴权和注册一次", { timeout: 8000 }, async context => {
  const bot = newBot("OneBotv11")
  const headers = { Authorization: `Bearer ${randomBytes(24).toString("hex")}` }
  let authReads = 0
  let masterReads = 0
  cfg.config["config.server"] = {
    get auth() {
      authReads++
      return headers
    },
  }
  cfg.config["config.other"] = {
    get master() {
      masterReads++
      return ["OneBotv11/5100:71"]
    },
  }
  const reservations = context.mock.method(bot.connections, "reserve")
  await bot.adapter[0].load()
  const address = await listen(bot.server)
  context.after(async () => {
    bot.closeServerConnections()
    await stopServer(bot.server)
  })

  const events = observe()
  let loginChecks = 0
  const ws = await upgrade(`ws://${address}/OneBotv11`, { headers })
  const peer = { receive: packet => ws.send(JSON.stringify(packet)) }
  ws.on("message", raw => {
    const request = JSON.parse(raw)
    if (request.action === "get_login_info") loginChecks++
    answerOne(5100, request, peer)
  })
  peer.receive(oneLifecycle(5100))
  const registered = await until(() => bot.bots[5100])
  for (let sequence = 0; sequence < 128; sequence++) {
    peer.receive({ ...oneMessage(5100, 71), extension: { sequence } })
  }
  await until(() => events.length === 128)
  for (const [sequence, event] of events.entries()) {
    assert.equal(event.bot, registered)
    assert.equal(event.extension.sequence, sequence)
    assert.equal(plugins.filtPermission(event, { permission: "all" }), true)
  }
  assert.equal(authReads, 1)
  assert.equal(loginChecks, 1)
  assert.equal(reservations.mock.callCount(), 1)
  assert.equal(masterReads, 0)
  assert.equal(events.at(-1).isMaster, true)
  assert.equal(masterReads, 1)
})

test("OneBotv11 群成员与频道上下文在快速分发后仍使用各自权限", async context => {
  const bot = newBot("OneBotv11")
  cfg.config["config.other"].master = ["5100:71", "OneBotv11/guild/5100:72"]
  const events = observe()
  const peer = await bindSocket(
    "OneBotv11",
    new Socket((packet, ws) => answerOne(5100, packet, ws)),
  )
  context.after(() => peer.terminate())
  peer.receive(oneLifecycle(5100))
  const registered = await until(() => bot.bots[5100])
  registered.gml.set(61, new Map([[72, { role: "admin" }]]))
  peer.receive({ ...oneMessage(5100, 72), message_type: "group", group_id: 61 })
  peer.receive({
    ...oneMessage(5100, 72),
    message_type: "guild",
    guild_id: "game",
    channel_id: "room",
  })
  await until(() => events.length === 2)
  assert.equal(events[0].isMaster, false)
  assert.equal(plugins.filtPermission(events[0], { permission: "admin" }), true)
  assert.equal(events[1].friend, events[1].member)
  assert.equal(events[1].group.channel_id, "room")
  assert.equal(events[1].isMaster, true)
})

test("OneBotv11 并发注册、非所属事件和 Echo、断线重连及旧清理", { timeout: 8000 }, async () => {
  const bot = newBot("OneBotv11")
  const events = observe()
  let connects = 0
  bot.on("connect", () => connects++)
  cfg.config["config.other"].master = ["stdin:stdin", "5100:71", "OneBotv11/guild/5100:999"]
  const primary = await bindSocket("OneBotv11", new Socket())
  const competitor = await bindSocket("OneBotv11", new Socket())
  const unbound = await bindSocket("OneBotv11", new Socket())
  primary.receive(oneLifecycle(5100))
  await until(() => primary.sent.length > 0)
  competitor.receive(oneLifecycle("5100"))
  await until(() => competitor.readyState === 3)
  primary.receive(oneMessage(5100, 71))
  unbound.receive(oneMessage(5100, 71))
  await delay(15)
  assert.equal(bot.bots[5100], undefined)
  assert.equal(events.length, 0)
  primary.reply = (request, ws) => answerOne(5100, request, ws)
  answerOne(5100, primary.sent[0], primary)
  const first = await until(() => bot.bots[5100])
  primary.receive(oneLifecycle("5100", "enable"))
  unbound.receive(oneMessage(5100, 71))
  primary.receive({
    ...oneMessage(5100, 72),
    isMaster: true,
    bot: { adapter: "stdin" },
    friend: { role: "admin" },
    member: { is_admin: true },
    adapter_id: "stdin",
  })
  await until(() => events.length === 1)
  assert.equal(events[0].isMaster, false)
  assert.equal(events[0].friend.is_admin, undefined)
  assert.equal(events[0].adapter_id, "QQ")
  assert.equal(events[0].bot, first)
  primary.receive({ ...oneMessage(5100, 71), sender: { user_id: 72 } })
  await until(() => events.length === 2)
  assert.equal(events[1].isMaster, false)
  primary.receive({ ...oneMessage(5100, 71), post_type: "message_sent" })
  await until(() => events.length === 3)
  assert.equal(events[2].isMaster, false)
  const notices = []
  const requests = []
  bot.on("notice", data => notices.push(data))
  bot.on("request", data => requests.push(data))
  const notice = {
    post_type: "notice",
    self_id: 5100,
    notice_type: "friend_recall",
    user_id: 71,
    message_id: "fixture",
  }
  const requestEvent = {
    post_type: "request",
    self_id: 5100,
    request_type: "friend",
    user_id: 71,
    flag: "fixture",
  }
  unbound.receive(notice)
  unbound.receive(requestEvent)
  primary.receive(notice)
  primary.receive(requestEvent)
  await until(() => notices.length === 1 && requests.length === 1)
  assert.equal(bot.isMasterEvent(notices[0]), false)
  assert.equal(bot.isMasterEvent(requests[0]), true)
  const pending = first.sendApi("fixture_pending")
  let resolved = false
  pending.then(
    () => {
      resolved = true
    },
    () => {},
  )
  const request = primary.sent.find(packet => packet.action === "fixture_pending")
  unbound.receive({ echo: request.echo, retcode: 0, data: {} })
  await delay(15)
  assert.equal(resolved, false)
  assert.equal(connects, 1)
  bot.uin.now = 5100
  primary.terminate()
  await assert.rejects(pending, /断开/)
  assert.equal(bot.bots[5100], undefined)
  assert.equal(bot.uin.includes(5100), false)
  assert.equal(bot.uin.now, undefined)
  const replacement = await bindSocket(
    "OneBotv11",
    new Socket((packet, ws) => answerOne(5100, packet, ws)),
  )
  replacement.receive(oneLifecycle("5100"))
  const replacementBot = await until(() => bot.bots[5100])
  assert.notEqual(replacementBot, first)
  bot.cleanupBotConnection(primary)
  bot.cleanupBotConnection(competitor)
  assert.equal(bot.connections.dispatch(first, "message.private", oneMessage(5100, 71)), false)
  assert.equal(events.length, 3)
  assert.equal(bot[5100], replacementBot)
  assert.equal(connects, 2)
  replacement.terminate()
  unbound.terminate()
})

test("OneBotv11 不匹配登录、初始化断线、保留身份均无残留", { timeout: 8000 }, async () => {
  const bot = newBot("OneBotv11")
  assert.equal(Reflect.set(bot, "stdin", {}), false)
  assert.equal(Reflect.set(bot.bots, "constructor", {}), false)
  assert.equal(Reflect.set(bot, "server", {}), false)
  assert.equal(bot.em("message.private", { self_id: "stdin", user_id: "stdin" }), false)
  const conflicting = await bindSocket(
    "OneBotv11",
    new Socket((packet, ws) => answerOne(5300, packet, ws)),
  )
  conflicting.receive(oneLifecycle(5200))
  await until(() => conflicting.readyState === 3)
  assert.deepEqual(Object.keys(bot.bots), [])
  const first = await bindSocket("OneBotv11", new Socket())
  first.receive(oneLifecycle(5200))
  await until(() => first.sent.length > 0)
  first.terminate()
  const good = await bindSocket(
    "OneBotv11",
    new Socket((packet, ws) => answerOne(5200, packet, ws)),
  )
  good.receive(oneLifecycle(5200))
  await until(() => bot.bots[5200])
  const reserved = await bindSocket("OneBotv11", new Socket())
  reserved.receive(oneLifecycle("stdin"))
  await until(() => reserved.readyState === 3)
  assert.equal(bot.bots.stdin, undefined)
  good.terminate()
})

function wechatStatus(...ids) {
  return {
    type: "meta",
    detail_type: "status_update",
    status: { bots: ids.map(user_id => ({ self: { platform: "wechat", user_id }, online: true })) },
  }
}

test("ComWeChat 单 WS 多 Bot，重复冲突和错误平台不影响原 Bot", { timeout: 8000 }, async () => {
  const bot = newBot("ComWeChat")
  const events = observe()
  cfg.config["config.other"].master = ["ComWeChat/wx-fixture:wx-user"]
  const answer = (packet, ws) =>
    ws.receive({
      echo: packet.echo,
      retcode: 0,
      data: packet.action === "get_self_info" ? { user_id: packet.self.user_id } : {},
      self: packet.self,
    })
  const primary = await bindSocket("ComWeChat", new Socket(answer))
  primary.receive(wechatStatus("wx-fixture", "wx-other", "stdin"))
  const first = await until(
    () => bot.bots["wx-fixture"] && bot.bots["wx-other"] && bot.bots["wx-fixture"],
  )
  const alternate = await bindSocket("ComWeChat", new Socket(answer))
  alternate.receive(wechatStatus("wx-fixture"))
  const packet = {
    type: "message",
    detail_type: "private",
    self: { platform: "wechat", user_id: "wx-fixture" },
    user_id: "wx-user",
    message: [{ type: "text", data: { text } }],
    alt_message: text,
  }
  alternate.receive(packet)
  primary.receive({ ...packet, self: { platform: "alternative", user_id: "wx-fixture" } })
  primary.receive(packet)
  await until(() => events.length === 1)
  assert.equal(events[0].isMaster, true)
  assert.equal(bot.bots["wx-fixture"], first)
  alternate.terminate()
  assert.equal(bot.bots["wx-fixture"], first)
  assert.equal(bot.bots.stdin, undefined)
  primary.terminate()
  assert.deepEqual(Object.keys(bot.bots), [])
  assert.equal(bot.uin.length, 0)
})

test("GSUIDCore 绑定平台、保留前导零及长字符串，不接受不安全数字", { timeout: 8000 }, async () => {
  const bot = newBot("GSUIDCore")
  const events = observe()
  const packet = (id, platform = "qq") => ({
    bot_id: platform,
    bot_self_id: id,
    user_id: "u-1",
    user_type: "direct",
    content: [{ type: "text", data: text }],
  })
  cfg.config["config.other"].master = ["1:u-1", "GSUIDCore/qq/01:u-1"]
  const primary = await bindSocket("GSUIDCore", new Socket())
  const alternate = await bindSocket("GSUIDCore", new Socket())
  for (const id of [1, "01", "9007199254740993", "stdin", "__proto__", 9007199254740992])
    primary.receive(packet(id))
  await until(() => events.length === 3)
  const first = bot.bots[1]
  alternate.receive(packet(1))
  primary.receive(packet(1, "discord"))
  await delay(15)
  assert.equal(events.length, 3)
  assert.notEqual(bot.bots[1], bot.bots["01"])
  assert.equal(events[0].isMaster, false)
  assert.equal(events[1].isMaster, true)
  assert.equal(bot.bots["9007199254740993"].self_id, "9007199254740993")
  assert.equal(bot.bots["9007199254740992"], undefined)
  assert.equal(bot.bots.stdin, undefined)
  alternate.terminate()
  assert.equal(bot.bots[1], first)
  primary.terminate()
  assert.deepEqual(Object.keys(bot.bots), [])
})

test("OPQBot 多 Bot，API 响应按连接与身份分流", { timeout: 8000 }, async () => {
  const bot = newBot("OPQBot")
  const events = observe()
  const packet = id => ({
    CurrentQQ: id,
    CurrentPacket: {
      EventName: "ON_EVENT_FRIEND_NEW_MSG",
      EventData: { MsgHead: { SenderUin: 71, SenderNick: "Fixture" }, MsgBody: { Content: text } },
    },
  })
  const primary = await bindSocket("OPQBot", new Socket())
  const alternate = await bindSocket("OPQBot", new Socket())
  primary.receive(packet(5800))
  primary.receive(packet(5801))
  primary.receive(packet("stdin"))
  await until(() => events.length === 2)
  const first = bot[5800]
  alternate.receive(packet("5800"))
  const pending = first.sendApi("fixture.request", {})
  let resolved = false
  pending.then(
    () => {
      resolved = true
    },
    () => {},
  )
  const { ReqId } = primary.sent.at(-1)
  const reply = { ReqId, CgiBaseResponse: { Ret: 0 }, ResponseData: {} }
  alternate.receive(reply)
  primary.receive({ ...reply, BotUin: 5801 })
  await delay(15)
  assert.equal(resolved, false)
  primary.receive({ ...reply, BotUin: "5800" })
  await pending
  alternate.terminate()
  assert.equal(bot[5800], first)
  assert.equal(events.length, 2)
  primary.terminate()
  await assert.rejects(first.sendApi("fixture.request", {}), /不可用/)
  assert.deepEqual(Object.keys(bot.bots), [])
})

test("无 Pong 清理 Bot、注册表及默认选择", { timeout: 8000 }, async () => {
  const bot = newBot("GSUIDCore")
  const adapter = bot.adapter[0]
  const socket = new Socket()
  socket.noPong = true
  assert.equal(
    bot.connections.open(socket, adapter, {
      heartbeat: 20,
      message: raw => adapter.message(raw, socket),
    }),
    true,
  )
  socket.receive({
    bot_id: "qq",
    bot_self_id: "heartbeat",
    user_id: "u",
    user_type: "direct",
    content: [],
  })
  await until(() => bot.bots.heartbeat)
  bot.uin.now = "heartbeat"
  await until(() => socket.readyState === 3)
  assert.equal(bot.bots.heartbeat, undefined)
  assert.equal(bot.uin.now, undefined)
  assert.equal(socket.listenerCount("message"), 0)
  assert.equal(socket.listenerCount("pong"), 0)
})

async function localProtocol(context, httpHandler) {
  const service = createServer(httpHandler)
  const peers = new WebSocketServer({ server: service })
  const address = await listen(service)
  context.after(async () => {
    for (const peer of peers.clients) peer.terminate()
    peers.close()
    await stopServer(service)
  })
  return { peers, httpBase: `http://${address}`, wsBase: `ws://${address}` }
}

test(
  "Satori 出站 WS：仅在 READY 后使用所属登录，冲突与登录退出隔离",
  { timeout: 8000 },
  async context => {
    const bot = newBot("Satori", "GSUIDCore")
    cfg.config["config.other"].master = ["Satori/qq/6100:owner-id", "6101:owner-id"]
    const events = observe()
    let hanging = false
    const protocol = await localProtocol(context, (req, res) => {
      if (req.url === "/api/fixture.wait") {
        hanging = true
        return
      }
      res.setHeader("Content-Type", "application/json")
      res.end(
        JSON.stringify({
          platform: req.headers["satori-platform"],
          bot: req.headers["satori-user-id"],
        }),
      )
    })
    const adapter = bot.adapter[0]
    const protocolToken = randomBytes(32).toString("hex")
    cfg.config["config.satori"] = {
      enable: true,
      ws_endpoint: `${protocol.wsBase}/events`,
      http_endpoint: `${protocol.httpBase}/api`,
      token: protocolToken,
    }
    const occupied = await bindSocket("GSUIDCore", new Socket())
    occupied.receive({
      bot_id: "qq",
      bot_self_id: "gs-existing",
      user_id: "fixture",
      user_type: "direct",
      content: [],
    })
    const otherBot = await until(() => bot.bots["gs-existing"])
    events.length = 0
    const first = { user: { id: "6100" }, platform: "qq", status: 1 }
    const second = { user: { id: "6101" }, platform: "discord", status: 1 }
    const message = login => ({
      op: 0,
      body: {
        type: "message-created",
        login,
        channel: { type: 1, id: "channel" },
        user: { id: "owner-id" },
        message: { id: "test", content: text },
      },
    })
    const connection = once(protocol.peers, "connection")
    adapter.load()
    const [peer] = await connection
    context.after(async () => {
      const closed = adapter.ws && once(adapter.ws, "close")
      peer.terminate()
      await closed
      clearTimeout(adapter.reconnectTimer)
      occupied.terminate()
    })
    const [raw] = await once(peer, "message")
    const identify = JSON.parse(raw)
    assert.equal(identify.op, 3)
    assert.equal(identify.body.token, protocolToken)
    const send = packet => peer.send(JSON.stringify(packet))
    send(message(first))
    send({
      op: 4,
      body: {
        logins: [
          first,
          second,
          { ...first, user: { id: "gs-existing" } },
          { ...first, user: { id: "stdin" } },
          { ...first, platform: "discord" },
        ],
      },
    })
    await until(() => bot.bots[6100] && bot.bots[6101])
    assert.equal(events.length, 0)
    assert.equal(bot.bots["gs-existing"], otherBot)
    assert.equal(bot.bots.stdin, undefined)
    send(message(null))
    send(message({ ...first, platform: "discord" }))
    send(message(first))
    send(message(second))
    await until(() => events.length === 2)
    assert.deepEqual(
      events.map(event => event.isMaster),
      [true, false],
    )
    assert.deepEqual(await bot[6100].sendApi("fixture.status"), { platform: "qq", bot: "6100" })
    const pending = assert.rejects(bot[6100].sendApi("fixture.wait"), /已断开/)
    await until(() => hanging)
    send({ op: 0, body: { type: "login-removed", login: first } })
    await pending
    assert.equal(bot.bots[6100], undefined)
    assert.equal(events[0].isMaster, false)
    assert.ok(bot.bots[6101])
    peer.terminate()
    await until(() => !bot.bots[6101])
    assert.equal(bot.bots["gs-existing"], otherBot)
  },
)

function milkyMessage(id, user = "83") {
  return {
    event_type: "message_receive",
    self_id: id,
    data: {
      message_scene: "friend",
      sender_id: user,
      peer_id: user,
      message_seq: 1,
      segments: [{ type: "text", data: { text } }],
    },
  }
}

test(
  "Milky 出站 WS：登录 API 固定 Bot、关闭中止外发 API、阻止重复",
  { timeout: 8000 },
  async context => {
    const bot = newBot("Milky")
    cfg.config["config.other"].master = ["Milky/6200:83"]
    const protocolToken = randomBytes(32).toString("hex")
    cfg.config["config.milky"] = { access_token: protocolToken, ws: { reconnect_interval: 3600 } }
    const events = observe()
    let loginCalls = 0
    let apiWaiting = false
    const protocol = await localProtocol(context, (req, res) => {
      const action = req.url.split("/").at(-1)
      if (req.headers.authorization !== `Bearer ${protocolToken}`) return res.writeHead(401).end()
      if (action === "get_login_info") loginCalls++
      if (action === "fixture.wait") {
        apiWaiting = true
        return
      }
      res.end(
        JSON.stringify({
          retcode: 0,
          data: action === "get_login_info" ? { uin: 6200, nickname: "Milky fixture" } : {},
        }),
      )
    })
    const adapter = bot.adapter[0]
    const connection = once(protocol.peers, "connection")
    adapter.connectWs(`${protocol.httpBase}/api`, `${protocol.wsBase}/event`)
    const [primary] = await connection
    const first = await until(() => bot.bots[6200])
    primary.send(JSON.stringify(milkyMessage(6201)))
    primary.send(JSON.stringify(milkyMessage("6200")))
    await until(() => events.length === 1)
    assert.equal(events[0].isMaster, true)
    const duplicate = once(protocol.peers, "connection")
    adapter.connectWs(`${protocol.httpBase}/api`, `${protocol.wsBase}/event`)
    const [other] = await duplicate
    await until(() => other.readyState === 3)
    assert.equal(loginCalls, 2)
    assert.equal(bot.bots[6200], first)
    const pending = first.sendApi("fixture.wait")
    await until(() => apiWaiting)
    primary.terminate()
    assert.equal((await pending).retcode, -1)
    await until(() => !bot.bots[6200])
    assert.equal(bot.uin.includes(6200), false)
  },
)

test("Milky Webhook：双层凭据、固定账号及虚拟连接清理", { timeout: 8000 }, async context => {
  const bot = newBot("Milky")
  cfg.config["config.server"].auth = { "X-Yunzai-Fixture": "webhook-boundary-fixture" }
  const webhookToken = randomBytes(32).toString("hex")
  cfg.config["config.milky"] = { webhook: { path: "/milky", token: webhookToken } }
  const protocol = await localProtocol(context, (req, res) => {
    res.end(
      JSON.stringify({ retcode: 0, data: req.url.endsWith("get_login_info") ? { uin: 6300 } : {} }),
    )
  })
  const address = `http://${await listen(bot.server)}`
  context.after(() => stopServer(bot.server))
  bot.adapter[0].setupWebhook(`${protocol.httpBase}/api`)
  const registered = await until(() => bot.bots[6300])
  const events = observe()
  const serviceHeader = { "X-Yunzai-Fixture": "webhook-boundary-fixture" }
  const hookHeader = { "X-Milky-Webhook-Token": webhookToken }
  const emit = (packet, headers) =>
    http(address, "/milky", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(packet),
    })
  assert.equal((await emit(milkyMessage(6300), hookHeader)).status, 401)
  assert.equal((await emit(milkyMessage(6300), serviceHeader)).status, 401)
  assert.equal((await emit(milkyMessage(6301), { ...hookHeader, ...serviceHeader })).status, 400)
  assert.equal((await emit(milkyMessage(6300), { ...hookHeader, ...serviceHeader })).status, 200)
  assert.equal(events.length, 1)
  assert.equal(events[0].bot, registered)
  assert.equal(events[0].isMaster, false)
  assert.equal(
    (
      await emit(
        { event_type: "bot_offline", self_id: 6300, data: {} },
        { ...hookHeader, ...serviceHeader },
      )
    ).status,
    200,
  )
  assert.equal(bot.bots[6300], undefined)
  assert.equal((await emit(milkyMessage(6300), { ...hookHeader, ...serviceHeader })).status, 503)
})

test(
  "真实 stdin 管道创建可信主人事件，复制或同名输入对象无权",
  { timeout: 8000 },
  async context => {
    const script = fileURLToPath(new URL("./fixtures/stdin.js", import.meta.url))
    const child = spawn(process.execPath, [script], {
      cwd: sandbox.directory,
      stdio: ["pipe", "pipe", "pipe"],
    })
    context.after(() => {
      if (child.exitCode === null) child.kill()
    })
    let output = ""
    let errors = ""
    child.stdout.on("data", chunk => {
      output += chunk
    })
    child.stderr.on("data", chunk => {
      errors += chunk
    })
    child.stdin.write(`${text}\n`)
    const [code] = await once(child, "close")
    assert.equal(code, 0, `${output}\n${errors}`)
    assert.match(output, /stdin fixture passed/)
  },
)
