import { spawn } from "node:child_process"
import fs from "node:fs"
import net from "node:net"
import path from "node:path"
import { fileURLToPath } from "node:url"
import YAML from "yaml"
import { initSqliteRedisDb, resolveSqliteConstructor } from "../config/sqlite-redis.js"

function readRedisYaml(filePath) {
  if (!fs.existsSync(filePath)) return {}
  try {
    const raw = fs.readFileSync(filePath, "utf8")
    return YAML.parse(raw) || {}
  } catch {
    return {}
  }
}

function normalizeCredential(val) {
  if (val === null || val === undefined || val === "") return ""
  return String(val)
}

function parseCliArgs(argv) {
  const opts = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === "--host") opts.host = argv[++i]
    else if (a === "--port") opts.port = Number(argv[++i])
    else if (a === "--username") opts.username = argv[++i]
    else if (a === "--password") opts.password = argv[++i]
    else if (a === "--db") opts.db = Number(argv[++i])
    else if (a === "--all-dbs") opts.allDbs = true
    else if (a === "--out") opts.out = argv[++i]
    else if (a === "--batch") opts.batchSize = Math.max(1, Number(argv[++i]) || 400)
    else if (a === "--clear") opts.clear = true
    else if (a === "--help" || a === "-h") opts.help = true
  }
  return opts
}

function encodeResp2Command(args) {
  const chunks = [Buffer.from(`*${args.length}\r\n`, "utf8")]
  for (const arg of args) {
    const b = Buffer.isBuffer(arg) ? arg : Buffer.from(String(arg), "utf8")
    chunks.push(Buffer.from(`$${b.length}\r\n`, "utf8"), b, Buffer.from("\r\n", "utf8"))
  }
  return Buffer.concat(chunks)
}

function tryDecodeResp2Reply(buf, offset = 0) {
  if (offset >= buf.length) return null
  const prefix = buf[offset]
  const nl = buf.indexOf(0x0a, offset)
  if (nl === -1) return null
  const lineEnd = nl > offset && buf[nl - 1] === 0x0d ? nl - 1 : nl
  const header = buf.subarray(offset + 1, lineEnd).toString("utf8")

  if (prefix === 0x2b) {
    return { value: header, nextOffset: nl + 1, isError: false }
  }
  if (prefix === 0x2d) {
    return { value: new Error(header), nextOffset: nl + 1, isError: true }
  }
  if (prefix === 0x3a) {
    return { value: Number(header), nextOffset: nl + 1, isError: false }
  }
  if (prefix === 0x24) {
    const byteLen = Number(header)
    if (byteLen === -1) {
      return { value: null, nextOffset: nl + 1, isError: false }
    }
    if (!Number.isInteger(byteLen) || byteLen < -1) {
      throw new Error(`Invalid RESP2 bulk length: ${header}`)
    }
    const start = nl + 1
    const end = start + byteLen
    if (end + 2 > buf.length) return { needTotalBufLen: end + 2 }
    return {
      value: buf.subarray(start, end).toString("utf8"),
      nextOffset: end + 2,
      isError: false,
    }
  }
  if (prefix === 0x2a) {
    const count = Number(header)
    if (count === -1) {
      return { value: null, nextOffset: nl + 1, isError: false }
    }
    if (!Number.isInteger(count) || count < -1) {
      throw new Error(`Invalid RESP2 array length: ${header}`)
    }
    let pos = nl + 1
    const arr = new Array(count)
    for (let i = 0; i < count; i++) {
      const elem = tryDecodeResp2Reply(buf, pos)
      if (!elem || elem.needTotalBufLen) return elem || null
      arr[i] = elem.value
      pos = elem.nextOffset
    }
    return { value: arr, nextOffset: pos, isError: false }
  }
  throw new Error(`Unexpected RESP2 prefix byte: 0x${prefix.toString(16)}`)
}

class Resp2PipelineClient {
  constructor({
    host = "127.0.0.1",
    port = 6379,
    username = "",
    password = "",
    connectTimeoutMs = 3000,
    commandTimeoutMs = 15000,
  } = {}) {
    this.host = host
    this.port = port
    this.username = normalizeCredential(username)
    this.password = normalizeCredential(password)
    this.connectTimeoutMs = connectTimeoutMs
    this.commandTimeoutMs = commandTimeoutMs
    this.socket = null
    this.rxChunks = []
    this.rxTotalBytes = 0
    this.rxWaitBytes = 0
    this.pending = []
  }

  async connect() {
    await new Promise((resolve, reject) => {
      const sock = net.createConnection({ host: this.host, port: this.port })
      sock.setNoDelay(true)
      const timer = setTimeout(() => {
        sock.destroy()
        reject(new Error(`Connect timeout (${this.connectTimeoutMs}ms)`))
      }, this.connectTimeoutMs)
      timer.unref?.()

      const onErr = err => {
        clearTimeout(timer)
        reject(err)
      }
      sock.once("error", onErr)
      sock.once("connect", () => {
        clearTimeout(timer)
        sock.off("error", onErr)
        this.socket = sock
        if (this.commandTimeoutMs > 0) {
          sock.setTimeout(this.commandTimeoutMs, () => {
            sock.destroy(new Error(`Redis command timeout (${this.commandTimeoutMs}ms)`))
          })
        }
        this._attachListeners()
        resolve()
      })
    })

    if (this.password !== "") {
      if (this.username !== "") {
        try {
          await this.exec(["AUTH", this.username, this.password])
        } catch (err) {
          const msg = String(err?.message || err)
          if (/wrong number of arguments/i.test(msg)) {
            await this.exec(["AUTH", this.password])
          } else {
            throw err
          }
        }
      } else {
        await this.exec(["AUTH", this.password])
      }
    }
    return this
  }

  _attachListeners() {
    this.socket.on("data", chunk => {
      this.rxChunks.push(chunk)
      this.rxTotalBytes += chunk.length
      if (this.rxWaitBytes > 0 && this.rxTotalBytes < this.rxWaitBytes) {
        return
      }
      this.rxWaitBytes = 0
      const rxBuf = this.rxChunks.length === 1 ? this.rxChunks[0] : Buffer.concat(this.rxChunks)

      let offset = 0
      let waitTotalLen = 0
      while (this.pending.length > 0 && offset < rxBuf.length) {
        let decoded
        try {
          decoded = tryDecodeResp2Reply(rxBuf, offset)
        } catch (err) {
          const waiters = this.pending.splice(0)
          for (const w of waiters) w.reject(err)
          this.rxChunks = []
          this.rxTotalBytes = 0
          return
        }
        if (!decoded) break
        if (decoded.needTotalBufLen) {
          waitTotalLen = decoded.needTotalBufLen
          break
        }
        offset = decoded.nextOffset
        const waiter = this.pending.shift()
        if (decoded.isError) waiter.reject(decoded.value)
        else waiter.resolve(decoded.value)
      }
      if (waitTotalLen > offset) {
        this.rxWaitBytes = waitTotalLen - offset
      }

      if (offset === rxBuf.length) {
        this.rxChunks = []
        this.rxTotalBytes = 0
      } else if (offset > 0) {
        const rem = Buffer.from(rxBuf.subarray(offset))
        this.rxChunks = [rem]
        this.rxTotalBytes = rem.length
      } else {
        this.rxChunks = [rxBuf]
        this.rxTotalBytes = rxBuf.length
      }
    })

    this.socket.on("error", err => {
      const waiters = this.pending.splice(0)
      for (const w of waiters) w.reject(err)
    })

    this.socket.on("close", () => {
      if (this.pending.length) {
        const err = new Error("Redis TCP connection closed unexpectedly")
        const waiters = this.pending.splice(0)
        for (const w of waiters) w.reject(err)
      }
    })
  }

  exec(args) {
    return new Promise((resolve, reject) => {
      this.pending.push({ resolve, reject })
      this.socket.write(encodeResp2Command(args))
    })
  }

  pipelineSettled(commands) {
    if (!commands.length) return Promise.resolve([])
    const frames = commands.map(encodeResp2Command)
    const promises = commands.map(
      () =>
        new Promise(resolve => {
          this.pending.push({
            resolve: value => resolve({ isError: false, value }),
            reject: err => resolve({ isError: true, error: err }),
          })
        }),
    )
    this.socket.write(Buffer.concat(frames))
    return Promise.all(promises)
  }

  async close() {
    if (!this.socket || this.socket.destroyed) return
    try {
      await this.exec(["QUIT"])
    } catch {}
    this.socket.destroy()
  }
}

export function probeExternalRedis({ host = "127.0.0.1", port = 6379, timeoutMs = 600 } = {}) {
  return new Promise(resolve => {
    const sock = net.createConnection({ host, port })
    let settled = false
    const finish = ok => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      sock.destroy()
      resolve(ok)
    }
    const timer = setTimeout(() => finish(false), timeoutMs)
    timer.unref?.()
    sock.once("connect", () => finish(true))
    sock.once("error", () => finish(false))
  })
}

function allocateEphemeralPort(host = "127.0.0.1") {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.once("error", reject)
    srv.listen(0, host, () => {
      const port = srv.address().port
      srv.close(() => resolve(port))
    })
  })
}

function cleanScore(n) {
  return Object.is(n, -0) ? 0 : n
}

function parseRedisFloat(raw) {
  const s = String(raw).trim()
  if (/^\+?inf(?:inity)?$/i.test(s)) return Infinity
  if (/^-inf(?:inity)?$/i.test(s)) return -Infinity
  const n = Number(s)
  return Number.isNaN(n) ? 0 : cleanScore(n)
}

function openTargetSqlite(SqliteDB, workFile) {
  if (workFile !== ":memory:") {
    fs.mkdirSync(path.dirname(workFile), { recursive: true })
  }
  const db = new SqliteDB(workFile)
  const { isWal } = initSqliteRedisDb(db, workFile, { busyTimeoutMs: 10000 })

  return {
    db,
    isWal,
    stmts: {
      clearDb: db.prepare("DELETE FROM rk_meta WHERE db = ?"),
      delKey: db.prepare("DELETE FROM rk_meta WHERE db = ? AND k = ?"),
      insMeta: db.prepare("INSERT INTO rk_meta (db, k, type, exp) VALUES (?, ?, ?, ?)"),
      insStr: db.prepare("INSERT INTO rk_str (db, k, v) VALUES (?, ?, ?)"),
      insHash: db.prepare(
        "INSERT INTO rk_hash (db, k, f, v) VALUES (?, ?, ?, ?) ON CONFLICT(db, k, f) DO UPDATE SET v = excluded.v",
      ),
      insList: db.prepare("INSERT INTO rk_list (db, k, seq, v) VALUES (?, ?, ?, ?)"),
      insSet: db.prepare("INSERT OR IGNORE INTO rk_set (db, k, m) VALUES (?, ?, ?)"),
      insZSet: db.prepare(
        "INSERT INTO rk_zset (db, k, m, score) VALUES (?, ?, ?, ?) ON CONFLICT(db, k, m) DO UPDATE SET score = excluded.score",
      ),
    },
  }
}

export async function migrateRedisToSqlite(options = {}) {
  const cwd = options.cwd ?? process.cwd()
  const defCfg = readRedisYaml(path.join(cwd, "config/default_config/redis.yaml"))
  const usrCfg = readRedisYaml(path.join(cwd, "config/config/redis.yaml"))
  const rc = { ...defCfg, ...usrCfg }

  const host = String(options.host ?? rc.host ?? "127.0.0.1").trim() || "127.0.0.1"
  const port = Number(options.port ?? rc.port ?? 6379) || 6379
  const username = normalizeCredential(options.username ?? rc.username)
  const password = normalizeCredential(options.password ?? rc.password)
  const rawDb = Number(options.db ?? rc.db ?? 0)
  const configuredDb = Number.isInteger(rawDb) && rawDb >= 0 ? rawDb : 0
  const allDbs = Boolean(options.allDbs)
  const batchSize = Math.max(1, Number(options.batchSize ?? 400) || 400)
  const clearFirst = Boolean(options.clear)
  const rawOut = options.out ?? rc.sqlitePath ?? "data/db/redis.sqlite"
  const outFile = rawOut === ":memory:" ? ":memory:" : path.resolve(cwd, String(rawOut))
  const log = options.silent ? () => {} : console.log

  log(`[1/4] 正在连接源 Redis: redis://${host}:${port} ...`)
  const redis = new Resp2PipelineClient({
    host,
    port,
    username,
    password,
    connectTimeoutMs: options.connectTimeoutMs ?? 3000,
    commandTimeoutMs: options.commandTimeoutMs ?? 15000,
  })
  await redis.connect()

  try {
    let infoText = ""
    try {
      infoText = String((await redis.exec(["INFO"])) || "")
    } catch (infoErr) {
      const msg = String(infoErr?.message || infoErr)
      if (!/unknown command|NOPERM/i.test(msg)) throw infoErr
    }

    if (infoText.includes("node-sqlite")) {
      throw new Error(
        `检测到 ${host}:${port} 已是 node:sqlite 模拟实例（非外部 Redis 服务），已中止以防自环覆盖`,
      )
    }

    const discoveredDbs = []
    for (const m of infoText.matchAll(/^db(\d+):keys=(\d+)/gm)) {
      discoveredDbs.push({ db: Number(m[1]), approxKeys: Number(m[2]) })
    }

    let targetDbs
    if (allDbs) {
      if (discoveredDbs.length) {
        const dbSet = new Set([configuredDb, ...discoveredDbs.map(d => d.db)])
        targetDbs = [...dbSet].sort((a, b) => a - b)
      } else {
        targetDbs = [configuredDb]
      }
    } else {
      targetDbs = [configuredDb]
      const otherDbs = discoveredDbs.filter(d => d.db !== configuredDb && d.approxKeys > 0)
      if (otherDbs.length) {
        log(
          `      提示：检测到其他逻辑库也存在数据 (${otherDbs.map(d => `db${d.db}=${d.approxKeys}键`).join(", ")})，如需一并导入可加 --all-dbs`,
        )
      }
    }

    const useAtomicStaging = outFile !== ":memory:" && !fs.existsSync(outFile)
    const workFile = useAtomicStaging ? `${outFile}.tmp-${process.pid}-${Date.now()}` : outFile

    log(`[2/4] 正在打开目标 SQLite 数据库: ${outFile}`)
    const SqliteDB = await resolveSqliteConstructor(options.SqliteDatabase)
    const target = openTargetSqlite(SqliteDB, workFile)

    const summary = {
      outFile,
      databases: {},
      totalMigrated: 0,
      totalWithTtl: 0,
      byType: { string: 0, hash: 0, list: 0, set: 0, zset: 0 },
      skipped: {},
    }

    let succeeded = false
    try {
      for (const dbIdx of targetDbs) {
        try {
          await redis.exec(["SELECT", String(dbIdx)])
        } catch (selErr) {
          if (dbIdx !== configuredDb) continue
          throw selErr
        }
        if (clearFirst) target.stmts.clearDb.run(dbIdx)

        const keySet = new Set()
        let cursor = "0"
        do {
          const reply = await redis.exec(["SCAN", cursor, "COUNT", "2000"])
          cursor = String(reply[0])
          for (const k of reply[1] || []) keySet.add(k)
        } while (cursor !== "0")

        const allKeys = [...keySet]
        log(
          `[3/4] 正在迁移 db${dbIdx}：共扫描到 ${allKeys.length} 个唯一键（批大小 ${batchSize}）...`,
        )
        let dbMigrated = 0

        for (let offset = 0; offset < allKeys.length; offset += batchSize) {
          const chunkKeys = allKeys.slice(offset, offset + batchSize)
          const metaCmds = []
          for (const k of chunkKeys) metaCmds.push(["TYPE", k], ["PTTL", k])
          const metaReplies = await redis.pipelineSettled(metaCmds)

          const fetchItems = []
          const valCmds = []
          for (let i = 0; i < chunkKeys.length; i++) {
            const k = chunkKeys[i]
            const typeRes = metaReplies[i * 2]
            const pttlRes = metaReplies[i * 2 + 1]
            if (typeRes.isError || pttlRes.isError) continue

            const type = String(typeRes.value).toLowerCase()
            const pttl = Number(pttlRes.value)
            if (type === "none" || pttl === -2 || pttl === 0 || Number.isNaN(pttl)) continue

            if (type === "string") valCmds.push(["GET", k])
            else if (type === "hash") valCmds.push(["HGETALL", k])
            else if (type === "list") valCmds.push(["LRANGE", k, "0", "-1"])
            else if (type === "set") valCmds.push(["SMEMBERS", k])
            else if (type === "zset") valCmds.push(["ZRANGE", k, "0", "-1", "WITHSCORES"])
            else {
              summary.skipped[type] = (summary.skipped[type] || 0) + 1
              continue
            }
            fetchItems.push({ k, type, pttl })
          }

          if (!valCmds.length) continue
          const valReplies = await redis.pipelineSettled(valCmds)
          const batchNow = Date.now()

          target.db.exec("BEGIN IMMEDIATE")
          try {
            for (let i = 0; i < fetchItems.length; i++) {
              const { k, type, pttl } = fetchItems[i]
              const replyItem = valReplies[i]
              if (!replyItem || replyItem.isError) {
                summary.skipped.race = (summary.skipped.race || 0) + 1
                continue
              }
              const val = replyItem.value
              if (val === null || val === undefined) continue
              if (Array.isArray(val) && val.length === 0) continue

              target.stmts.delKey.run(dbIdx, k)
              const exp = pttl > 0 ? Math.trunc(batchNow + pttl) : null
              target.stmts.insMeta.run(dbIdx, k, type, exp)

              if (type === "string") {
                target.stmts.insStr.run(dbIdx, k, String(val))
              } else if (type === "hash") {
                for (let j = 0; j + 1 < val.length; j += 2) {
                  target.stmts.insHash.run(dbIdx, k, String(val[j]), String(val[j + 1]))
                }
              } else if (type === "list") {
                for (let j = 0; j < val.length; j++) {
                  target.stmts.insList.run(dbIdx, k, j + 1, String(val[j]))
                }
              } else if (type === "set") {
                for (let j = 0; j < val.length; j++) {
                  target.stmts.insSet.run(dbIdx, k, String(val[j]))
                }
              } else if (type === "zset") {
                for (let j = 0; j + 1 < val.length; j += 2) {
                  target.stmts.insZSet.run(dbIdx, k, String(val[j]), parseRedisFloat(val[j + 1]))
                }
              }

              dbMigrated++
              summary.totalMigrated++
              summary.byType[type]++
              if (exp !== null) summary.totalWithTtl++
            }
            target.db.exec("COMMIT")
          } catch (txErr) {
            try {
              target.db.exec("ROLLBACK")
            } catch {}
            throw txErr
          }
        }

        summary.databases[`db${dbIdx}`] = dbMigrated
      }

      if (workFile !== ":memory:") {
        if (target.isWal) {
          target.db.exec("PRAGMA wal_checkpoint(TRUNCATE)")
        }
        if (useAtomicStaging) {
          try {
            target.db.exec("PRAGMA journal_mode = DELETE")
          } catch {}
        }
      }
      succeeded = true
    } finally {
      try {
        target.db.close()
      } catch {}
      if (useAtomicStaging) {
        if (succeeded) {
          fs.renameSync(workFile, outFile)
          for (const s of ["-wal", "-shm"]) {
            try {
              fs.rmSync(workFile + s, { force: true })
            } catch {}
          }
        } else {
          for (const s of ["", "-wal", "-shm"]) {
            try {
              fs.rmSync(workFile + s, { force: true })
            } catch {}
          }
        }
      }
    }

    log(
      `[4/4] 迁移完成！共无损写入 ${summary.totalMigrated} 个键（含剩余 TTL ${summary.totalWithTtl} 个）：`,
    )
    log(
      `      String=${summary.byType.string}, Hash=${summary.byType.hash}, List=${summary.byType.list}, Set=${summary.byType.set}, ZSet=${summary.byType.zset}`,
    )
    if (Object.keys(summary.skipped).length) {
      log(`      已跳过特殊/并发变更项: ${JSON.stringify(summary.skipped)}`)
    }
    log(`      输出文件: ${summary.outFile}`)
    return summary
  } finally {
    await redis.close()
  }
}

export async function migrateDumpRdbToSqlite(options = {}) {
  const cwd = options.cwd ?? process.cwd()
  const rdbFile = path.resolve(cwd, options.rdbFile ?? "dump.rdb")
  if (!fs.existsSync(rdbFile) || fs.statSync(rdbFile).size === 0) {
    return null
  }
  const redisBin = String(options.redisPath || "redis-server").trim() || "redis-server"
  const rdbDir = path.dirname(rdbFile)
  const rdbName = path.basename(rdbFile)

  const trySpawnAndMigrate = async extraFlags => {
    const tmpPort = await allocateEphemeralPort("127.0.0.1")
    const args = [
      "--bind",
      "127.0.0.1",
      "--port",
      String(tmpPort),
      "--dir",
      rdbDir,
      "--dbfilename",
      rdbName,
      "--save",
      "",
      "--appendonly",
      "no",
      "--loglevel",
      "warning",
      ...extraFlags,
    ]

    let stderrText = ""
    let exited = false
    let spawnErr = null
    const child = spawn(redisBin, args, { stdio: ["ignore", "pipe", "pipe"] })
    child.on("error", err => {
      spawnErr = err
      exited = true
    })
    child.on("exit", () => {
      exited = true
    })
    child.stdout?.on("data", chunk => {
      stderrText += chunk.toString("utf8")
    })
    child.stderr?.on("data", chunk => {
      stderrText += chunk.toString("utf8")
    })

    const stopChild = async () => {
      if (exited || child.killed) return
      await new Promise(resolve => {
        const killTimer = setTimeout(() => {
          try {
            child.kill("SIGKILL")
          } catch {}
          resolve()
        }, 1000)
        killTimer.unref?.()
        child.once("exit", () => {
          clearTimeout(killTimer)
          resolve()
        })
        try {
          child.kill("SIGTERM")
        } catch {
          clearTimeout(killTimer)
          resolve()
        }
      })
    }

    try {
      const deadline = Date.now() + (options.spawnTimeoutMs ?? 4000)
      let ready = false
      while (Date.now() < deadline) {
        if (spawnErr) throw spawnErr
        if (await probeExternalRedis({ host: "127.0.0.1", port: tmpPort, timeoutMs: 200 })) {
          ready = true
          break
        }
        if (exited) break
        await new Promise(r => setTimeout(r, 80))
      }

      if (!ready) {
        const err = new Error(
          `临时启动 ${redisBin} 读取 ${rdbName} 未就绪: ${stderrText.trim() || "进程提前退出"}`,
        )
        err.stderrText = stderrText
        throw err
      }

      return await migrateRedisToSqlite({
        cwd,
        host: "127.0.0.1",
        port: tmpPort,
        db: options.db ?? 0,
        allDbs: options.allDbs !== false,
        out: options.out,
        silent: options.silent !== false,
        connectTimeoutMs: 2000,
        SqliteDatabase: options.SqliteDatabase,
      })
    } finally {
      await stopChild()
    }
  }

  try {
    return await trySpawnAndMigrate([])
  } catch (err) {
    if (
      process.platform !== "win32" &&
      process.arch === "arm64" &&
      /ARM64-COW-BUG/i.test(String(err?.stderrText || err?.message || ""))
    ) {
      return await trySpawnAndMigrate(["--ignore-warnings", "ARM64-COW-BUG"])
    }
    throw err
  }
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))

if (isDirectRun) {
  const cli = parseCliArgs(process.argv.slice(2))
  if (cli.help) {
    console.log(
      [
        "用法: pnpm redis:migrate [-- 选项] 或 node lib/tools/redis-migrate.js [选项]",
        "  --host <ip>         源 Redis 地址 (默认读取 config/config/redis.yaml 或 127.0.0.1)",
        "  --port <port>       源 Redis 端口 (默认 6379)",
        "  --username <user>   源 Redis 用户名",
        "  --password <pass>   源 Redis 密码",
        "  --db <index>        指定迁移单个逻辑库 (默认读取 redis.yaml 中的 db)",
        "  --all-dbs           迁移所有非空逻辑库",
        "  --out <file>        目标 SQLite 文件路径 (默认 data/db/redis.sqlite)",
        "  --batch <n>         每批流水线与事务键数 (默认 400)",
        "  --clear             迁移前清空目标逻辑库中已有数据",
      ].join("\n"),
    )
    process.exit(0)
  }

  migrateRedisToSqlite(cli).catch(err => {
    console.error(`[迁移失败] ${err.message || err}`)
    process.exit(1)
  })
}
