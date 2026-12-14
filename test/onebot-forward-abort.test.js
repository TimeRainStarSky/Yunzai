import assert from "node:assert/strict"
import { getEventListeners } from "node:events"
import { registerHooks } from "node:module"
import test from "node:test"
import { setImmediate } from "node:timers/promises"

globalThis.Bot = { adapter: [], String, makeError: message => new Error(message), makeLog() {} }
globalThis.logger = { magenta: String }
const adapterUrl = new URL("../plugins/adapter/OneBotv11.js", import.meta.url)
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    // Loading the real config would initialize on-disk config and watchers.
    if (context.parentURL === adapterUrl.href && specifier === "../../lib/config/config.js")
      return { url: "data:text/javascript,export default {}", shortCircuit: true }
    return nextResolve(specifier, context)
  },
})
try {
  await import(adapterUrl)
} finally {
  hooks.deregister()
}
const [adapter] = Bot.adapter

function mockSocket() {
  const sent = []
  let terminated = 0
  const ws = {
    sendMsg(message) {
      sent.push(message)
    },
    terminate() {
      terminated++
    },
  }
  const data = { self_id: 10 }
  data.bot = {
    adapter,
    fl: new Map(),
    gl: new Map(),
    sendApi: adapter.sendApi.bind(adapter, data, ws),
  }
  return {
    sent,
    friend: adapter.pickFriend(data, 30),
    group: adapter.pickGroup(data, 20),
    ws,
    terminated: () => terminated,
    reply(index, text) {
      adapter.message(
        JSON.stringify({
          echo: sent[index].echo,
          retcode: 0,
          data: { messages: [{ message: [{ type: "text", data: { text } }] }] },
        }),
        ws,
      )
    },
  }
}

test("scoped forward abort removes timer, echo and listener without closing the shared socket", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const clear = t.mock.method(globalThis, "clearTimeout")
  const socket = mockSocket()
  const controller = new AbortController()
  assert.equal(adapter.supportsForwardAbort, true)
  const bym = socket.group.getForwardMsg("slow", { signal: controller.signal })
  const rejected = assert.rejects(bym, { name: "AbortError" })
  const ordinary = socket.group.getForwardMsg("ordinary")
  assert.deepEqual(
    socket.sent.map(({ action, params }) => ({ action, params })),
    [
      { action: "get_forward_msg", params: { message_id: "slow" } },
      { action: "get_forward_msg", params: { message_id: "ordinary" } },
    ],
  )
  assert.notEqual(socket.sent[0].echo, socket.sent[1].echo)
  controller.abort()
  assert(!adapter.echo.has(socket.sent[0].echo))
  await rejected
  assert.equal(clear.mock.callCount(), 1)
  assert.equal(getEventListeners(controller.signal, "abort").length, 0)
  socket.reply(0, "late and unrelated")
  assert(adapter.echo.has(socket.sent[1].echo))
  socket.reply(1, "ordinary text")
  assert.deepEqual(await ordinary, [{ message: [{ type: "text", text: "ordinary text" }] }])
  t.mock.timers.tick(adapter.timeout)
  assert.equal(socket.terminated(), 0)
  assert.equal(adapter.echo.size, 0)

  await assert.rejects(socket.group.getForwardMsg("already stale", { signal: controller.signal }), {
    name: "AbortError",
  })
  assert.equal(socket.sent.length, 2)
})

test("adapter timeout is scoped when a signal is supplied, but ordinary timeout still closes the socket", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const socket = mockSocket()
  const controller = new AbortController()
  const bounded = assert.rejects(
    socket.group.getForwardMsg("bounded", { signal: controller.signal }),
    /请求超时/,
  )
  t.mock.timers.tick(adapter.timeout)
  await bounded
  assert.equal(socket.terminated(), 0)
  assert.equal(adapter.echo.size, 0)
  assert.equal(getEventListeners(controller.signal, "abort").length, 0)

  const ordinary = assert.rejects(socket.group.getForwardMsg("legacy"), /请求超时/)
  t.mock.timers.tick(adapter.timeout)
  await ordinary
  assert.equal(socket.terminated(), 1)
  assert.equal(adapter.echo.size, 0)
})

test("scoped sends release abort listeners on success and when the send throws", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const socket = mockSocket()
  const controller = new AbortController()
  const options = { signal: controller.signal }
  for (const recipient of [socket.group, socket.friend]) {
    const success = recipient.getForwardMsg("successful", options)
    assert.equal(getEventListeners(controller.signal, "abort").length, 1)
    socket.reply(socket.sent.length - 1, "scoped text")
    assert.deepEqual(await success, [{ message: [{ type: "text", text: "scoped text" }] }])
    assert.equal(getEventListeners(controller.signal, "abort").length, 0)
  }

  socket.ws.sendMsg = () => {
    throw new Error("send failed")
  }
  await assert.rejects(socket.group.getForwardMsg("failed send", options), /send failed/)
  assert.equal(adapter.echo.size, 0)
  assert.equal(getEventListeners(controller.signal, "abort").length, 0)
  t.mock.timers.tick(adapter.timeout)
  assert.equal(socket.terminated(), 0)
})

test("invalid forward signals reject without sending or leaving a pending request", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const socket = mockSocket()
  const options = { signal: new AbortController() }
  for (const recipient of [socket.group, socket.friend])
    await assert.rejects(recipient.getForwardMsg("invalid", options), {
      code: "ERR_INVALID_ARG_TYPE",
    })

  t.mock.timers.tick(adapter.timeout)
  await setImmediate() // Let node:test observe any orphaned timeout rejection.
  assert.equal(socket.sent.length, 0)
  assert.equal(socket.terminated(), 0)
  assert.equal(adapter.echo.size, 0)
})
