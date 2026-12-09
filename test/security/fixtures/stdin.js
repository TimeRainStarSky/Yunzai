import assert from "node:assert/strict"
import { once } from "node:events"
import { readFile } from "node:fs/promises"
import Yunzai from "../../../lib/bot.js"
import plugins from "../../../lib/plugins/loader.js"
import { text, until } from "../helpers.js"

const timeout = setTimeout(() => process.exit(2), 4000)
global.Bot = new Yunzai()
await import("../../../plugins/adapter/stdin.js")
const message = once(Bot, "message")
await Bot.adapter[0].load(true)
const [event] = await message
plugins.dealEvent(event, {})
assert.equal(Bot.stdin, event.bot)
assert.equal(event.raw_message, text)
assert.equal(event.isMaster, true)
assert.equal(Bot.uin.includes("stdin"), true)
assert.equal(Bot.em("message.private", { ...event, isMaster: true }), false)
assert.equal(Bot.isMasterEvent({ ...event }), false)
assert.equal(Reflect.set(Bot, "stdin", {}), false)
let history = ""
await until(() => {
  readFile("data/stdin/history", "utf8").then(
    value => {
      history = value
    },
    () => {},
  )
  return history.includes(text)
})
clearTimeout(timeout)
process.stdout.write("stdin fixture passed\n", () => process.exit(0))
