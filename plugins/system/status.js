import cfg from "../../lib/config/config.js"
import PluginsLoader from "../../lib/plugins/loader.js"
import moment from "moment"

const VALID_COUNT_SCOPE_RE = /^(?:total|(?:bot|user|group):.+)$/s
const DAILY_SUFFIX_RE = /^(.+):(\d{4}:(?:0[1-9]|1[0-2]):(?:0[1-9]|[12]\d|3[01]))$/s
const MONTHLY_SUFFIX_RE = /^(.+):(\d{4}:(?:0[1-9]|1[0-2]))$/s
const YEARLY_SUFFIX_RE = /^(.+):(\d{4})$/s
const CLEAN_SCAN_COUNT = 10000
const CLEAN_DEL_BATCH = 1000

const cleanState = {
  stopped: false,
  activePromise: null,
  operations: new Set(),
}

function resolveMoment(input) {
  if (
    (typeof moment.isDayjs === "function" && moment.isDayjs(input)) ||
    (typeof moment.isMoment === "function" && moment.isMoment(input)) ||
    input instanceof Date ||
    typeof input === "string" ||
    typeof input === "number"
  ) {
    const m = moment(input)
    if (m.isValid()) return m
  }
  return moment()
}

export class status extends plugin {
  constructor() {
    super({
      name: "状态统计",
      dsc: "#状态",
      event: "message",
      rule: [
        {
          reg: "^#(状态|统计)",
          fnc: "status",
        },
        {
          reg: "^#清理(过期)?统计(数据)?$",
          fnc: "cleanCount",
          permission: "master",
        },
      ],
    })
  }

  static buildCountRetention(
    now,
    { keepMsgTypes = Boolean(cfg.bot.msg_type_count), keepDays = cfg.bot.count_keep_days } = {},
  ) {
    const base = resolveMoment(now)
    const tomorrow = base.clone().add(1, "day")
    const days = new Set([tomorrow.format("YYYY:MM:DD")])
    const dayCount = Math.max(3, Number(keepDays) || 3)
    for (let i = 0; i < dayCount; i++) {
      days.add(base.clone().subtract(i, "day").format("YYYY:MM:DD"))
    }
    const months = new Set([base.format("YYYY:MM"), tomorrow.format("YYYY:MM")])
    const years = new Set([base.format("YYYY"), tomorrow.format("YYYY")])
    return {
      days,
      month: base.format("YYYY:MM"),
      months,
      year: base.format("YYYY"),
      years,
      keepMsgTypes,
    }
  }

  static isCountKeyRetained(key, retention) {
    if (typeof key !== "string" || !key.startsWith("Yz:count:")) return true
    const rest = key.slice(9)
    const firstColon = rest.indexOf(":")
    if (firstColon === -1) return false
    const dir = rest.slice(0, firstColon)
    if (dir !== "receive" && dir !== "send") return false

    const afterDir = rest.slice(firstColon + 1)
    const secondColon = afterDir.indexOf(":")
    if (secondColon <= 0) return false
    const msgType = afterDir.slice(0, secondColon)
    if (!retention.keepMsgTypes && msgType !== "msg") return false

    const scopeAndTime = afterDir.slice(secondColon + 1)
    if (!scopeAndTime) return false

    if (scopeAndTime.endsWith(":total")) {
      const scope = scopeAndTime.slice(0, -6)
      return VALID_COUNT_SCOPE_RE.test(scope)
    }

    let m = DAILY_SUFFIX_RE.exec(scopeAndTime)
    if (m) {
      return VALID_COUNT_SCOPE_RE.test(m[1]) && retention.days.has(m[2])
    }

    m = MONTHLY_SUFFIX_RE.exec(scopeAndTime)
    if (m) {
      const keepMonth = retention.months ? retention.months.has(m[2]) : m[2] === retention.month
      return VALID_COUNT_SCOPE_RE.test(m[1]) && keepMonth
    }

    m = YEARLY_SUFFIX_RE.exec(scopeAndTime)
    if (m) {
      const keepYear = retention.years ? retention.years.has(m[2]) : m[2] === retention.year
      return VALID_COUNT_SCOPE_RE.test(m[1]) && keepYear
    }

    return false
  }

  init() {
    this.task = []
    cleanState.stopped = false
    this.addCleanup(this.stopCleanTask, this.restoreCleanTask)
    const cron = cfg.bot.count_clean_cron ?? "0 5 0 * * *"
    if (cron === false || cron === "false") return
    for (const i of Array.isArray(cron) ? cron : [cron]) {
      if (typeof i === "string" && i.trim()) {
        this.task.push({
          name: "清理过期统计数据",
          cron: i.trim(),
          fnc: () => this.runCleanExpiredCount(),
        })
      }
    }
  }

  stopCleanTask() {
    cleanState.stopped = true
    return Promise.allSettled(cleanState.operations)
  }

  restoreCleanTask() {
    cleanState.stopped = false
  }

  runCleanExpiredCount(now, retentionOpts) {
    if (cleanState.stopped) return Promise.resolve({ scanned: 0, deleted: 0 })
    if (cleanState.activePromise) return cleanState.activePromise
    const op = this.clearExpiredCount(now, retentionOpts).finally(() => {
      cleanState.operations.delete(op)
      if (cleanState.activePromise === op) cleanState.activePromise = null
    })
    cleanState.activePromise = op
    cleanState.operations.add(op)
    return op
  }

  async clearExpiredCount(now, retentionOpts) {
    const retention = status.buildCountRetention(now, retentionOpts)
    const delFn =
      typeof redis.unlink === "function" ? redis.unlink.bind(redis) : redis.del.bind(redis)
    let cursor = 0
    let scanned = 0
    let deleted = 0
    let batch = []

    do {
      if (cleanState.stopped) break
      const reply = await redis.scan(cursor, {
        MATCH: "Yz:count:*",
        COUNT: CLEAN_SCAN_COUNT,
      })
      cursor = reply.cursor
      for (const k of reply.keys) {
        scanned++
        if (!status.isCountKeyRetained(k, retention)) {
          batch.push(k)
          if (batch.length >= CLEAN_DEL_BATCH) {
            deleted += Number(await delFn(batch)) || 0
            batch = []
            await new Promise(resolve => setImmediate(resolve))
          }
        }
      }
    } while (cursor != 0)

    if (batch.length && !cleanState.stopped) {
      deleted += Number(await delFn(batch)) || 0
    }

    if (deleted > 0 && typeof Bot === "object" && Bot.makeLog) {
      Bot.makeLog("info", `已清理过期统计数据 ${deleted} 条（共扫描 ${scanned} 条）`, "状态统计")
    }
    return { scanned, deleted }
  }

  async cleanCount() {
    const { scanned, deleted } = await this.runCleanExpiredCount()
    return this.reply(`统计数据清理完成：共扫描 ${scanned} 条，已删除过期数据 ${deleted} 条`)
  }

  async status() {
    if (!this.e.isMaster)
      return this.reply(
        await this.getCount({
          用户: this.e.user_id,
          群: this.e.group_id,
        }),
      )

    const msg =
      `—— TRSS Yunzai v${cfg.package.version} ——\n` +
      `运行时间：${Bot.getTimeDiff()}\n` +
      `内存使用：${(process.memoryUsage().rss / 1024 / 1024).toFixed(2)}MB\n` +
      `系统版本：${process.platform} ${process.arch} ${process.version}\n\n` +
      this.botTime() +
      (await this.count())

    return this.reply(Bot.makeForwardArray([msg, this.pluginTime()]))
  }

  botTime() {
    let msg = "账号在线时长"
    for (const i of Bot.uin)
      if (Bot[i]?.stat?.start_time)
        msg += `\n${Bot.getTimeDiff(Bot[i].stat.start_time * 1000)} ${i}`
    return msg
  }

  pluginTime() {
    let msg = "插件加载用时"
    for (const i in PluginsLoader.load_time)
      msg += `\n${Bot.getTimeDiff(0, PluginsLoader.load_time[i])} ${i}`
    return msg
  }

  count() {
    const cmd = {
      msg: this.e.msg
        .replace(/^#(状态|统计)/, "")
        .trim()
        .split(" "),
    }
    let key = ""
    for (const i of cmd.msg)
      if (key) {
        cmd[key] = i
        key = ""
      } else {
        key = i
      }
    return this.getCount(cmd)
  }

  async getCount(cmd) {
    const date = []
    if (cmd["日期"]) {
      cmd["日期"] = cmd["日期"].replace(/[^\d]/g, "")
      switch (cmd["日期"].length) {
        case 8:
          date.push([cmd["日期"].slice(0, 4), cmd["日期"].slice(4, 6), cmd["日期"].slice(6, 8)])
          break
        case 4:
          date.push([moment().format("YYYY"), cmd["日期"].slice(0, 2), cmd["日期"].slice(2, 4)])
          break
        case 2:
          date.push([moment().format("YYYY"), moment().format("MM"), cmd["日期"]])
          break
        default:
          this.reply(`日期格式错误：${cmd["日期"]}`)
          return ""
      }
    } else {
      const now = moment()
      for (let i = 0; i < 3; i++) {
        date.push(now.clone().subtract(i, "day").format("YYYY MM DD").split(" "))
      }
      date.push([now.format("YYYY"), now.format("MM")], [now.format("YYYY")], ["total"])
    }

    let msg = "消息统计"
    if (cmd["消息"]) {
      msg = `${cmd["消息"]} ${msg}`
    } else {
      cmd["消息"] = "msg"
    }

    const array = []
    if (cmd["机器人"]) array.push({ text: "机器人", key: `bot`, id: cmd["机器人"] })
    if (cmd["用户"]) array.push({ text: "用户", key: `user`, id: cmd["用户"] })
    if (cmd["群"]) array.push({ text: "群", key: `group`, id: cmd["群"] })
    if (!array.length) {
      array.push(
        { text: msg, key: "total" },
        { type: "keys", text: "用户量", key: "user:*" },
        { type: "keys", text: "群量", key: "group:*" },
      )
      msg = ""
      if (this.e.self_id) array.push({ text: "机器人", key: `bot`, id: this.e.self_id })
      if (this.e.user_id) array.push({ text: "用户", key: `user`, id: this.e.user_id })
      if (this.e.group_id) array.push({ text: "群", key: `group`, id: this.e.group_id })
    }

    for (const i of array) {
      if (i.id) {
        i.text += ` ${i.id}`
        i.key += `:${i.id}`
      }
      msg += `\n\n${i.text}`
      for (let d of date) {
        const key = `:${cmd["消息"]}:${i.key}:${d.join(":")}`
        d = d.join("-")
        if (d == "total") d = `总计 -------`
        else d = `${d} ${"-".repeat(Math.max(0, 11 - d.length))}`
        const ret = await this.redis(i.type, key)
        msg += `\n${d} 收 ${ret.receive} 发 ${ret.send}`
      }
    }
    return msg
  }

  async redis(type, key) {
    const ret = {}
    for (const i of ["receive", "send"]) {
      const k = `Yz:count:${i}${key}`
      if (type == "keys") ret[i] = (await this.redisKeysLength(k)) || 0
      else ret[i] = (await redis.get(k)) || 0
    }
    return ret
  }

  async redisKeysLength(MATCH) {
    let cursor = 0,
      length = 0
    do {
      const reply = await redis.scan(cursor, { MATCH, COUNT: 10000 })
      cursor = reply.cursor
      length += reply.keys.length
    } while (cursor != 0)
    return length
  }
}
