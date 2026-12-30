import fs from "node:fs"
import path from "node:path"
import { spawn } from "node:child_process"
import cfg from "./config.js"
import { createSqliteRedisClient, hasNodeSqlite } from "./sqlite-redis.js"
import {
  migrateDumpRdbToSqlite,
  migrateRedisToSqlite,
  probeExternalRedis,
} from "../tools/redis-migrate.js"

function parseBool(val, defaultVal = false) {
  if (val === undefined || val === null || val === "") return defaultVal
  if (typeof val === "boolean") return val
  if (typeof val === "number") return val !== 0
  const s = String(val).trim().toLowerCase()
  if (["true", "1", "yes", "on"].includes(s)) return true
  if (["false", "0", "no", "off"].includes(s)) return false
  return defaultVal
}

function normalizeStr(val) {
  if (val === undefined || val === null || val === "") return ""
  return String(val)
}

function isLoopbackHost(host) {
  const h = String(host || "")
    .trim()
    .toLowerCase()
  return h === "127.0.0.1" || h === "localhost" || h === "::1" || h === "[::1]"
}

/**
 * 初始化全局 redis 客户端（默认使用内置 node:sqlite，支持配置切换外部 Redis）
 */
export default async function redisInit() {
  const rc = cfg.redis ?? {}
  let driver = String(rc.driver || "sqlite")
    .trim()
    .toLowerCase()

  if (driver !== "redis") {
    if (await hasNodeSqlite()) {
      return (global.redis = await new SqliteRedis(rc).connect())
    }
    Bot.makeLog(
      "warn",
      `当前 Node.js (${process.version}) 不支持内置 node:sqlite，已自动回退至外部 Redis 连接`,
      "Redis",
    )
    driver = "redis"
  }

  return (global.redis = await new Redis(
    {
      socket: {
        host: String(rc.host || "127.0.0.1").trim() || "127.0.0.1",
        port: Number(rc.port) > 0 ? Number(rc.port) : 6379,
      },
      username: normalizeStr(rc.username) || undefined,
      password: normalizeStr(rc.password) || undefined,
      database: Number.isInteger(Number(rc.db)) && Number(rc.db) >= 0 ? Number(rc.db) : 0,
    },
    true,
  ).connect())
}

export class SqliteRedis {
  constructor(rc = {}) {
    this.rc = rc
    this.redis = null
  }

  async connect() {
    if (this.redis) return this.redis
    const relPath = String(this.rc.sqlitePath || "data/redis.sqlite").trim() || "data/redis.sqlite"
    const sqliteFile = relPath === ":memory:" ? ":memory:" : path.resolve(relPath)
    const rawDb = Number(this.rc.db ?? 0)
    const dbIdx = Number.isInteger(rawDb) && rawDb >= 0 ? rawDb : 0
    const host = String(this.rc.host || "127.0.0.1").trim() || "127.0.0.1"
    const port = Number(this.rc.port) > 0 ? Number(this.rc.port) : 6379
    const username = normalizeStr(this.rc.username)
    const password = normalizeStr(this.rc.password)
    const autoMigrate = parseBool(this.rc.autoMigrate, true)
    const listen = parseBool(this.rc.listen, false)

    if (autoMigrate && sqliteFile !== ":memory:" && !fs.existsSync(sqliteFile)) {
      if (await probeExternalRedis({ host, port, timeoutMs: 600 })) {
        try {
          const summary = await migrateRedisToSqlite({
            host,
            port,
            username,
            password,
            db: dbIdx,
            allDbs: true,
            out: sqliteFile,
            silent: true,
            connectTimeoutMs: 1500,
            SqliteDatabase: this.rc.SqliteDatabase,
          })
          if (summary.totalMigrated > 0) {
            Bot.makeLog(
              "info",
              `检测到在线 Redis 服务数据，已自动无损迁移 ${summary.totalMigrated} 个键值至 ${logger.cyan(relPath)}`,
              "Redis",
            )
          }
        } catch (err) {
          const msg = String(err?.message || err)
          if (!msg.includes("node-sqlite")) {
            Bot.makeLog(
              "warn",
              `首次自动迁移外部 Redis 数据未完成（稍后仍可执行 pnpm redis:migrate 手动导入）: ${msg}`,
              "Redis",
            )
          }
        }
      } else if (isLoopbackHost(host) && fs.existsSync(path.resolve("dump.rdb"))) {
        try {
          const summary = await migrateDumpRdbToSqlite({
            redisPath: this.rc.path || "redis-server",
            rdbFile: path.resolve("dump.rdb"),
            db: dbIdx,
            allDbs: true,
            out: sqliteFile,
            silent: true,
            SqliteDatabase: this.rc.SqliteDatabase,
          })
          if (summary && summary.totalMigrated > 0) {
            Bot.makeLog(
              "info",
              `检测到本地 Redis 快照 dump.rdb，已自动无损迁移 ${summary.totalMigrated} 个键值至 ${logger.cyan(relPath)}`,
              "Redis",
            )
          }
        } catch (err) {
          Bot.makeLog("debug", ["本地 dump.rdb 自动迁移跳过", err?.message || err], "Redis")
        }
      }
    }

    if (listen && !isLoopbackHost(host) && !password) {
      Bot.makeLog(
        "warn",
        `本地 RESP2 监听绑定在非回环地址 ${host}:${port} 且未设置 password，建议在 config/config/redis.yaml 中配置密码或改为 127.0.0.1`,
        "Redis",
      )
    }

    Bot.makeLog("info", `正在加载内置 SQLite 缓存 ${logger.cyan(`${relPath}/${dbIdx}`)}`, "Redis")
    this.redis = await createSqliteRedisClient({
      socket: { host, port },
      username,
      password,
      database: dbIdx,
      file: sqliteFile,
      listen,
      ignoreListenConflict: true,
      onWarn: msg => Bot.makeLog("warn", msg, "Redis"),
      SqliteDatabase: this.rc.SqliteDatabase,
    })
    this.redis.class = this

    if (this.redis.tcpServer) {
      const addr = this.redis.tcpServer.address()
      Bot.makeLog(
        "info",
        `已开启本地 RESP2 TCP 兼容监听 ${logger.cyan(`redis://${addr.address}:${addr.port}/${dbIdx}`)}`,
        "Redis",
      )
    }

    return this.redis
  }
}

export class Redis {
  constructor(opts, exit) {
    Bot.makeLog(
      "info",
      `正在连接 ${logger.cyan(`redis://${opts.socket.host}:${opts.socket.port}/${opts.database}`)}`,
      "Redis",
    )
    this.opts = opts
    this.exit = exit
    this.redis = null
  }

  async _ensureClient() {
    if (!this.redis) {
      const { createClient } = await import("redis")
      this.redis = createClient(this.opts)
      this.redis.class = this
    }
    return this.redis
  }

  async connect(force) {
    if (this.lock && !force) return
    this.lock = true

    await this._ensureClient()
    try {
      await this.redis.connect()
    } catch (err) {
      await this.redis.disconnect().catch(err => Bot.makeLog("error", err, "Redis"))
      this.err = err
      if (!force) return this.start()
      return false
    }

    for (let i = 0; i < 15; i++) {
      try {
        const id = Date.now().toString(36)
        if ((await this.redis.ping(id)) === id) break
      } catch (err) {
        Bot.makeLog("error", err, "Redis")
      }
      await Bot.sleep(1000)
    }

    this.lock = false
    return this.redis.once("error", this.onerror)
  }

  async start() {
    if (this.opts.socket.host !== "127.0.0.1") {
      Bot.makeLog("error", ["连接错误，请确认连接地址正确", this.err], "Redis")
      if (this.exit) await Bot.exit()
      return false
    }

    const cmd = [cfg.redis.path, "--port", this.opts.socket.port, ...(await this.aarch64())]
    Bot.makeLog("info", ["正在启动", logger.cyan(cmd.join(" "))], "Redis")
    const redisProcess = spawn(cmd[0], cmd.slice(1))
      .on("error", err => {
        Bot.makeLog("error", ["启动错误", err], "Redis")
        redisProcess.exit = true
      })
      .on("exit", () => (redisProcess.exit = true))
    redisProcess.stdout.on("data", data => Bot.makeLog("info", Bot.String(data).trim(), "Redis"))
    redisProcess.stderr.on("data", data => Bot.makeLog("error", Bot.String(data).trim(), "Redis"))
    this.redis.process = redisProcess

    for (let i = 0; i < 15; i++) {
      await Bot.sleep(1000)
      if (redisProcess.exit) break
      const ret = await this.connect(true)
      if (ret) return ret
    }

    Bot.makeLog("error", ["连接错误", this.err], "Redis")
    redisProcess.kill()
    if (this.exit) await Bot.exit()
    return false
  }

  onerror = async err => {
    Bot.makeLog("error", err, "Redis")
    await this.redis.disconnect().catch(err => Bot.makeLog("error", err, "Redis"))
    if (this.redis.process) this.redis.process.kill()
    return this.connect()
  }

  async aarch64() {
    if (process.platform === "win32" || process.arch !== "arm64") return []
    /** 判断redis版本 */
    let v = await Bot.exec(`"${cfg.redis.path}" -v`)
    if (v.stdout?.match) {
      v = v.stdout.match(/v=(\d)./)
      /** 忽略arm警告 */
      if (v && v[1] >= 6) return ["--ignore-warnings", "ARM64-COW-BUG"]
    }
    return []
  }
}
