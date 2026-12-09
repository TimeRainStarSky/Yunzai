import YAML from "yaml"
import fs from "node:fs"
import chokidar from "chokidar"
import _ from "lodash"
import EventEmitter from "node:events"
import { accountKey } from "../security/identity.js"

/** 配置文件 */
export default new (class Cfg {
  constructor() {
    this.config = {}
    this.watcher = {}
    this.initCfg()

    if (this.getAllCfg("bot").file_watch === false) {
      class FSWatcher extends EventEmitter {
        constructor() {
          super()
        }
        on() {
          return this
        }
        addListener() {
          return this
        }
        start() {}
        close() {}
        ref() {
          return this
        }
        unref() {
          return this
        }
      }
      const watch = new FSWatcher()
      fs.watch = () => watch
      chokidar.watch = () => watch
      chokidar.FSWatcher = FSWatcher

      for (const i in this.watcher) {
        this.watcher[i].close()
        delete this.watcher[i]
      }
      this.watch = () => {}
    }

    return new Proxy(this, {
      get: (target, prop) => target[prop] ?? target.getAllCfg(String(prop)),
    })
  }

  /** 初始化配置 */
  initCfg() {
    const path = "config/config/"
    const pathDef = "config/default_config/"
    const filesDef = fs.readdirSync(pathDef)
    if (fs.existsSync(path)) {
      const files = fs.readdirSync(path)
      for (const i of filesDef)
        if (!files.includes(i)) fs.copyFileSync(`${pathDef}${i}`, `${path}${i}`)
    } else fs.cpSync(pathDef, path, { recursive: true })
  }

  /** 主人账号 */
  get masterQQ() {
    const { masterQQ } = this.getAllCfg("other")
    return [masterQQ].flat().flatMap(value => {
      const key = accountKey(value)
      if (key === undefined) return []
      const numeric = Number(key)
      return [Number.isSafeInteger(numeric) && String(numeric) === key ? numeric : value]
    })
  }

  /** Bot账号:[主人帐号] */
  get master() {
    const { master } = this.getAllCfg("other")
    const masters = Object.create(null)
    for (const entry of [master].flat()) {
      if (typeof entry !== "string") continue
      const separator = entry.indexOf(":")
      if (separator <= 0) continue
      const bot_id = accountKey(entry.slice(0, separator))
      const user_id = accountKey(entry.slice(separator + 1))
      if (bot_id && user_id) (masters[bot_id] ??= []).push(user_id)
    }
    return masters
  }

  get server() {
    const defaults = this.getdefSet("server")
    const user = this.getConfig("server")
    const isMapping = value => value !== null && typeof value === "object" && !Array.isArray(value)
    if (!isMapping(defaults) || (user !== null && !isMapping(user)))
      return { ...defaults, auth: false }
    return { ...defaults, ...user }
  }

  /** 机器人账号 */
  get uin() {
    return [...new Set(Object.keys(this.master).map(key => key.split("/").at(-1)))]
  }
  get qq() {
    return this.uin
  }

  /** package.json */
  get package() {
    if (this._package) return this._package
    return (this._package = JSON.parse(fs.readFileSync("package.json", "utf8")))
  }

  /** 群配置 */
  getGroup(bot_id = "", group_id = "") {
    const config = this.getAllCfg("group")
    return {
      ...config.default,
      ...config[`${bot_id}:default`],
      ...config[group_id],
      ...config[`${bot_id}:${group_id}`],
    }
  }

  /** other配置 */
  getOther() {
    return this.getAllCfg("other")
  }

  /**
   * @param app  功能
   * @param name 配置文件名称
   */
  getdefSet(name) {
    return this.getYaml("default_config", name)
  }

  /** 用户配置 */
  getConfig(name) {
    return this.getYaml("config", name)
  }

  getAllCfg(name) {
    return {
      ...this.getdefSet(name),
      ...this.getConfig(name),
    }
  }

  /**
   * 获取配置yaml
   * @param type 默认配置-defSet，用户配置-config
   * @param name 名称
   */
  getYaml(type, name) {
    const key = `${type}.${name}`
    if (key in this.config) return this.config[key]
    const file = `config/${type}/${name}.yaml`

    try {
      this.config[key] = YAML.parse(fs.readFileSync(file, "utf8"))
    } catch (err) {
      if (typeof Bot === "object") Bot.makeLog("warn", ["读取配置文件失败", file], "Config")
      this.config[key] = undefined
    }

    this.watch(file, name, type)
    return this.config[key]
  }

  /** 监听配置文件 */
  watch(file, name, type = "default_config") {
    const key = `${type}.${name}`
    if (this.watcher[key]) return

    this.watcher[key] = chokidar.watch(file, { ignoreInitial: true })
    this.watcher[key].on(
      "all",
      _.debounce(event => {
        if (event !== "change" && (name !== "server" || !["add", "unlink"].includes(event))) return
        delete this.config[key]
        if (typeof Bot !== "object") return
        Bot.makeLog("mark", `[修改配置文件][${type}][${name}]`, "Config")
        if (`change_${name}` in this) this[`change_${name}`]()
      }, 5000),
    )
  }

  async change_bot() {
    /** 修改日志等级 */
    ;(await import("./log.js")).default()
  }

  change_server() {
    Bot.closeServerConnections()
    Bot.logServerAccess()
  }
})()
