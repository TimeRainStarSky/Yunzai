import fs from "node:fs/promises"
import { ulid } from "ulid"
import YAML from "yaml"
import { accountKey } from "../../lib/security/identity.js"

const codes = new Map()
const file = "config/config/other.yaml"
const requestKey = event =>
  JSON.stringify([...Bot.eventContextKey(event), accountKey(event.user_id)])
export class master extends plugin {
  constructor() {
    super({
      name: "设置主人",
      dsc: "设置主人",
      event: "message",
      priority: -Infinity,
      rule: [
        {
          reg: "^#设置主人验证码$",
          fnc: "code",
          permission: "master",
        },
        {
          reg: "^#设置主人$",
          fnc: "master",
        },
      ],
    })
  }

  code() {
    if (Bot.masterKey(this.e) !== "stdin" || !process.stderr.isTTY)
      return this.reply("仅本机交互终端可查看验证码", true)
    const lines = [...codes.values()]
      .filter(({ event }) => Bot.isEventCurrent(event))
      .map(({ event, code }) => `[${Bot.masterKey(event)}:${event.user_id}] ${code}`)
    process.stderr.write(`${lines.join("\n") || "暂无验证码"}\n`)
    return true
  }

  async edit(file, key, value) {
    const doc = YAML.parseDocument(await fs.readFile(file, "utf8"))
    const values = doc.get(key)
    if (values) {
      if (values.items.some(item => accountKey(item.value) === accountKey(value))) return
      values.add(value)
    } else doc.set(key, [value])
    return fs.writeFile(file, doc.toString(), "utf8")
  }

  master() {
    if (this.e.isMaster) return this.reply(`[${this.e.user_id}] 已经为主人`, true)

    if (!Bot.masterKey(this.e) || accountKey(this.e.user_id) === undefined) return false
    const key = requestKey(this.e)
    const entry = { event: this.e, code: ulid() }
    codes.set(key, entry)
    setTimeout(() => {
      if (codes.get(key) === entry) codes.delete(key)
    }, 120000).unref()
    this.setContext("verify")
    return this.reply(`[${this.e.user_id}] 请让本机管理员在交互终端获取验证码后输入`, true)
  }

  async verify() {
    const event = this.e
    const user_id = event.user_id
    const key = requestKey(event)
    const verifyCode = codes.get(key)?.code
    const scope = Bot.masterKey(event)
    const verified = scope && verifyCode && event.msg?.trim().toUpperCase() === verifyCode
    codes.delete(key)
    this.finish("verify")
    if (verified) {
      await this.edit(file, "masterQQ", user_id)
      await this.edit(file, "master", `${scope}:${user_id}`)
      return event.reply(`[${user_id}] 设置主人完成`, true)
    } else {
      return this.reply("验证码错误", true)
    }
  }
}
