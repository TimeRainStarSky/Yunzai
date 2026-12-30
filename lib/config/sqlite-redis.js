import crypto from "node:crypto"
import { EventEmitter } from "node:events"
import fs from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"

const GLOBAL_PUBSUB_BUS = new EventEmitter()
GLOBAL_PUBSUB_BUS.setMaxListeners(0)

const INT64_MIN = -9223372036854775808n
const INT64_MAX = 9223372036854775807n
const MAX_REDIS_STRING_BYTES = 536_870_912
const MAX_RESP_BUFFER_BYTES = 67_108_864
const MAX_RESP_MULTIBULK = 1_048_576
const MAX_SCAN_CURSORS = 512

class RespSimpleString {
  constructor(text) {
    this.text = text
  }
}

const simple = text => new RespSimpleString(text)

function toStr(val) {
  if (val === null || val === undefined) return ""
  if (Buffer.isBuffer(val)) return val.toString("utf8")
  if (ArrayBuffer.isView(val)) {
    return Buffer.from(val.buffer, val.byteOffset, val.byteLength).toString("utf8")
  }
  return typeof val === "string" ? val : String(val)
}

function cleanScore(n) {
  return Object.is(n, -0) ? 0 : n
}

function parseStrictInt(raw) {
  if (typeof raw === "number") {
    if (!Number.isInteger(raw) || !Number.isSafeInteger(raw)) {
      throw new Error("ERR value is not an integer or out of range")
    }
    return raw
  }
  if (typeof raw === "bigint") {
    if (raw < INT64_MIN || raw > INT64_MAX) {
      throw new Error("ERR value is not an integer or out of range")
    }
    return Number(raw)
  }
  const s = String(raw).trim()
  if (!/^[+-]?\d+$/.test(s)) {
    throw new Error("ERR value is not an integer or out of range")
  }
  const big = BigInt(s)
  if (big < INT64_MIN || big > INT64_MAX) {
    throw new Error("ERR value is not an integer or out of range")
  }
  const n = Number(s)
  if (!Number.isSafeInteger(n)) {
    throw new Error("ERR value is not an integer or out of range")
  }
  return n
}

function parseStrictInt64(raw, trimInput = false) {
  if (typeof raw === "bigint") {
    if (raw < INT64_MIN || raw > INT64_MAX) {
      throw new Error("ERR value is not an integer or out of range")
    }
    return raw
  }
  if (typeof raw === "number") {
    if (!Number.isInteger(raw) || !Number.isSafeInteger(raw)) {
      throw new Error("ERR value is not an integer or out of range")
    }
    return BigInt(raw)
  }
  const str = typeof raw === "string" ? raw : String(raw)
  const s = trimInput ? str.trim() : str
  if (!/^[+-]?\d+$/.test(s)) {
    throw new Error("ERR value is not an integer or out of range")
  }
  const big = BigInt(s)
  if (big < INT64_MIN || big > INT64_MAX) {
    throw new Error("ERR value is not an integer or out of range")
  }
  return big
}

function formatInt64Reply(big) {
  return Number(big)
}

function parseStrictFloat(raw, allowInf = true) {
  if (typeof raw === "number") {
    if (Number.isNaN(raw) || (!allowInf && !Number.isFinite(raw))) {
      throw new Error("ERR value is not a valid float")
    }
    return cleanScore(raw)
  }
  const str = typeof raw === "string" ? raw : String(raw)
  if (!str || /\s/.test(str)) {
    const trimmed = str.trim()
    if (!trimmed) throw new Error("ERR value is not a valid float")
    if (allowInf) {
      if (/^\+?inf(?:inity)?$/i.test(trimmed)) return Infinity
      if (/^-inf(?:inity)?$/i.test(trimmed)) return -Infinity
    }
    const n = Number(trimmed)
    if (Number.isNaN(n) || (!allowInf && !Number.isFinite(n))) {
      throw new Error("ERR value is not a valid float")
    }
    return cleanScore(n)
  }
  if (allowInf) {
    if (/^\+?inf(?:inity)?$/i.test(str)) return Infinity
    if (/^-inf(?:inity)?$/i.test(str)) return -Infinity
  }
  const n = Number(str)
  if (Number.isNaN(n) || (!allowInf && !Number.isFinite(n))) {
    throw new Error("ERR value is not a valid float")
  }
  return cleanScore(n)
}

function parsePositiveCount(raw) {
  const n = parseStrictInt(raw)
  if (n < 0) {
    throw new Error("ERR value is out of range, must be positive")
  }
  return n
}

function parseTtlDurationMs(
  raw,
  unitMs,
  { allowFloatJs = false, allowZeroJs = false, cmd = "set" } = {},
) {
  if (allowFloatJs && typeof raw === "number") {
    if (!Number.isFinite(raw)) {
      throw new Error("ERR value is not an integer or out of range")
    }
    if (raw < 0 || (!allowZeroJs && raw <= 0)) {
      throw new Error(`ERR invalid expire time in '${cmd}' command`)
    }
    return Math.round(raw * unitMs)
  }
  const n = parseStrictInt(raw)
  if (n < 0 || (!allowZeroJs && n <= 0)) {
    throw new Error(`ERR invalid expire time in '${cmd}' command`)
  }
  return n * unitMs
}

function parseTtlTimestampMs(raw, unitMs, { allowZeroJs = false, cmd = "set" } = {}) {
  if (raw instanceof Date) {
    const ms = raw.getTime()
    if (!Number.isFinite(ms) || ms < 0 || (!allowZeroJs && ms <= 0)) {
      throw new Error(`ERR invalid expire time in '${cmd}' command`)
    }
    return unitMs === 1000 ? Math.floor(ms / 1000) * 1000 : Math.trunc(ms)
  }
  const n = parseStrictInt(raw)
  if (n < 0 || (!allowZeroJs && n <= 0)) {
    throw new Error(`ERR invalid expire time in '${cmd}' command`)
  }
  return n * unitMs
}

function parseScoreBound(bound) {
  if (typeof bound === "number") return { val: parseStrictFloat(bound), exclusive: false }
  const s = String(bound).trim()
  if (/^-inf(?:inity)?$/i.test(s)) return { val: -Infinity, exclusive: false }
  if (/^\+?inf(?:inity)?$/i.test(s)) return { val: Infinity, exclusive: false }
  if (s.startsWith("(")) {
    return { val: parseStrictFloat(s.slice(1)), exclusive: true }
  }
  return { val: parseStrictFloat(s), exclusive: false }
}

function parseLexBound(bound) {
  const s = toStr(bound)
  if (s === "-") return { kind: "min" }
  if (s === "+") return { kind: "max" }
  if (s.startsWith("[")) return { kind: "val", val: s.slice(1), exclusive: false }
  if (s.startsWith("(")) return { kind: "val", val: s.slice(1), exclusive: true }
  throw new Error("ERR min or max not valid string range item")
}

function matchLexBounds(member, lowB, highB) {
  if (lowB.kind === "max" || highB.kind === "min") return false
  if (lowB.kind === "val") {
    if (lowB.exclusive ? !(member > lowB.val) : !(member >= lowB.val)) return false
  }
  if (highB.kind === "val") {
    if (highB.exclusive ? !(member < highB.val) : !(member <= highB.val)) return false
  }
  return true
}

export function globToRegExp(pattern) {
  const pat = toStr(pattern ?? "*")
  if (pat === "*") return null
  let re = "^"
  for (let i = 0; i < pat.length; i++) {
    const ch = pat[i]
    if (ch === "\\") {
      if (i + 1 < pat.length) {
        re += pat[++i].replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
      } else {
        re += "\\\\"
      }
    } else if (ch === "*") {
      re += ".*"
    } else if (ch === "?") {
      re += "."
    } else if (ch === "[") {
      const close = pat.indexOf("]", i + 1)
      if (close !== -1) {
        let inner = pat.slice(i + 1, close)
        if (inner.startsWith("!")) inner = "^" + inner.slice(1)
        re += "[" + inner + "]"
        i = close
      } else {
        re += "\\["
      }
    } else {
      re += ch.replace(/[.+^${}()|\\]/g, "\\$&")
    }
  }
  re += "$"
  return new RegExp(re, "s")
}

function nextUtf8Prefix(prefix) {
  const cps = Array.from(prefix)
  while (cps.length > 0) {
    const cp = cps[cps.length - 1].codePointAt(0)
    if (cp < 0x10ffff) {
      const nextCp = cp === 0xd7ff ? 0xe000 : cp + 1
      cps[cps.length - 1] = String.fromCodePoint(nextCp)
      return cps.join("")
    }
    cps.pop()
  }
  return null
}

function analyzeGlobPrefix(pattern) {
  const pat = toStr(pattern ?? "*")
  if (pat === "*") return { exact: null, prefix: "", upper: null }
  let prefix = ""
  let hasMeta = false
  for (let i = 0; i < pat.length; i++) {
    const ch = pat[i]
    if (ch === "*" || ch === "?" || ch === "[" || ch === "\\") {
      hasMeta = true
      break
    }
    prefix += ch
  }
  if (!hasMeta) {
    return { exact: pat, prefix: pat, upper: null }
  }
  return {
    exact: null,
    prefix,
    upper: prefix ? nextUtf8Prefix(prefix) : null,
  }
}

function normalizeSliceBounds(len, startRaw, stopRaw) {
  let s = parseStrictInt(startRaw)
  let e = parseStrictInt(stopRaw)
  if (len <= 0) return null
  if (s < 0) s = Math.max(0, len + s)
  if (e < 0) e = len + e
  if (e >= len) e = len - 1
  if (s > e || s >= len || e < 0) return null
  return [s, e]
}

function formatBytesHuman(bytes) {
  const b = Math.max(0, Number(bytes) || 0)
  if (b < 1024) return `${b}B`
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(2)}K`
  if (b < 1024 * 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(2)}M`
  return `${(b / (1024 * 1024 * 1024)).toFixed(2)}G`
}

const POPCOUNT_TABLE = new Uint8Array(256)
for (let i = 1; i < 256; i++) {
  POPCOUNT_TABLE[i] = POPCOUNT_TABLE[i >> 1] + (i & 1)
}

export async function hasNodeSqlite(injectedCtor) {
  if (injectedCtor) return true
  try {
    const mod = await import("node:sqlite")
    const Ctor = "Database" in mod && mod.Database ? mod.Database : mod.DatabaseSync
    return Boolean(Ctor)
  } catch {
    return false
  }
}

export async function resolveSqliteConstructor(injectedCtor) {
  if (injectedCtor) return injectedCtor
  let mod
  try {
    mod = await import("node:sqlite")
  } catch (err) {
    throw new Error(
      `无法加载内置模块 node:sqlite（当前 Node ${process.version}，需 Node.js >= 22.5，推荐 >= 24 LTS）: ${err.message}`,
    )
  }
  const Ctor = "Database" in mod && mod.Database ? mod.Database : mod.DatabaseSync
  if (!Ctor) {
    throw new Error("node:sqlite 未导出 Database 或 DatabaseSync")
  }
  return Ctor
}

export const SQLITE_REDIS_TABLES_SQL = `
  CREATE TABLE IF NOT EXISTS rk_meta (
    db INTEGER NOT NULL,
    k TEXT NOT NULL,
    type TEXT NOT NULL,
    exp INTEGER,
    PRIMARY KEY (db, k)
  ) WITHOUT ROWID;

  CREATE INDEX IF NOT EXISTS idx_rk_meta_exp
    ON rk_meta (exp) WHERE exp IS NOT NULL;

  CREATE TABLE IF NOT EXISTS rk_str (
    db INTEGER NOT NULL,
    k TEXT NOT NULL,
    v TEXT NOT NULL,
    PRIMARY KEY (db, k),
    FOREIGN KEY (db, k) REFERENCES rk_meta(db, k) ON DELETE CASCADE
  ) WITHOUT ROWID;

  CREATE TABLE IF NOT EXISTS rk_hash (
    db INTEGER NOT NULL,
    k TEXT NOT NULL,
    f TEXT NOT NULL,
    v TEXT NOT NULL,
    PRIMARY KEY (db, k, f),
    FOREIGN KEY (db, k) REFERENCES rk_meta(db, k) ON DELETE CASCADE
  ) WITHOUT ROWID;

  CREATE TABLE IF NOT EXISTS rk_list (
    db INTEGER NOT NULL,
    k TEXT NOT NULL,
    seq INTEGER NOT NULL,
    v TEXT NOT NULL,
    PRIMARY KEY (db, k, seq),
    FOREIGN KEY (db, k) REFERENCES rk_meta(db, k) ON DELETE CASCADE
  ) WITHOUT ROWID;

  CREATE TABLE IF NOT EXISTS rk_set (
    db INTEGER NOT NULL,
    k TEXT NOT NULL,
    m TEXT NOT NULL,
    PRIMARY KEY (db, k, m),
    FOREIGN KEY (db, k) REFERENCES rk_meta(db, k) ON DELETE CASCADE
  ) WITHOUT ROWID;

  CREATE TABLE IF NOT EXISTS rk_zset (
    db INTEGER NOT NULL,
    k TEXT NOT NULL,
    m TEXT NOT NULL,
    score REAL NOT NULL,
    PRIMARY KEY (db, k, m),
    FOREIGN KEY (db, k) REFERENCES rk_meta(db, k) ON DELETE CASCADE
  ) WITHOUT ROWID;

  CREATE INDEX IF NOT EXISTS idx_rk_zset_score
    ON rk_zset (db, k, score ASC, m ASC);
`

export const SQLITE_REDIS_SCHEMA_SQL = `
  PRAGMA busy_timeout = 5000;
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  PRAGMA temp_store = MEMORY;
  PRAGMA foreign_keys = ON;
${SQLITE_REDIS_TABLES_SQL}
`

export function initSqliteRedisDb(
  db,
  filePath = ":memory:",
  { busyTimeoutMs = 5000, onWarn } = {},
) {
  db.exec(`
    PRAGMA busy_timeout = ${Math.max(1000, Number(busyTimeoutMs) || 5000)};
    PRAGMA temp_store = MEMORY;
    PRAGMA foreign_keys = ON;
  `)

  let isWal = false
  if (filePath !== ":memory:") {
    try {
      db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        PRAGMA journal_size_limit = 67108864;
      `)
      db.exec(SQLITE_REDIS_TABLES_SQL)
      isWal = true
    } catch (err) {
      const msg = String(err?.message || err)
      if (/malformed|not a database|SQLITE_CORRUPT|SQLITE_NOTADB/i.test(msg)) {
        throw err
      }
      db.exec(`
        PRAGMA journal_mode = TRUNCATE;
        PRAGMA synchronous = NORMAL;
      `)
      db.exec(SQLITE_REDIS_TABLES_SQL)
      isWal = false
      onWarn?.(
        `当前文件系统不支持 SQLite WAL 共享内存映射，已自动降级为 TRUNCATE 日志模式 (${msg})`,
      )
    }
  } else {
    db.exec(SQLITE_REDIS_TABLES_SQL)
  }

  return { isWal }
}

export class SqliteRedisEngine {
  constructor(SqliteDB, filePath, options = {}) {
    this.SqliteDB = SqliteDB
    this.filePath = filePath
    this.onWarn = options.onWarn
    this.txDepth = 0
    this.closed = true
    this.isWal = false
    this.db = null
    this.stmts = null
    this.gcTimer = null

    this.startedAt = Date.now()
    this.commandsProcessed = 0
    this.connectionsReceived = 1
    this.activeConnections = 1
    this.keyspaceHits = 0
    this.keyspaceMisses = 0
    this.expiredKeysTotal = 0
    this.peakMemoryBytes = 0

    this.scanCursors = new Map()
    this._nextCursorId = 1
    this._multiLockPromise = null
    this._activeMultiToken = null

    this._exitHook = () => {
      try {
        this.close()
      } catch {}
    }

    this.reopen()
  }

  reopen() {
    if (!this.closed && this.db) return
    if (this.filePath !== ":memory:") {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true })
    }

    try {
      this._openAndPrepare()
    } catch (err) {
      const msg = String(err?.message || err)
      if (
        this.filePath !== ":memory:" &&
        /malformed|not a database|SQLITE_CORRUPT|SQLITE_NOTADB/i.test(msg)
      ) {
        try {
          this.db?.close()
        } catch {}
        this.db = null
        const bakBase = `${this.filePath}.corrupt-${Date.now()}.bak`
        for (const suffix of ["", "-wal", "-shm"]) {
          const src = this.filePath + suffix
          if (fs.existsSync(src)) {
            try {
              fs.renameSync(src, bakBase + suffix)
            } catch {
              try {
                fs.rmSync(src, { force: true })
              } catch {}
            }
          }
        }
        this.onWarn?.(`检测到损坏的 SQLite 缓存库，已备份至 ${bakBase} 并自动重建新库`)
        this._openAndPrepare()
      } else {
        throw err
      }
    }

    this.closed = false
    process.off("exit", this._exitHook)
    process.once("exit", this._exitHook)

    clearInterval(this.gcTimer)
    this.gcTimer = setInterval(() => {
      if (!this.closed) {
        try {
          this.purgeExpired()
          if (this.isWal) this.checkpoint("PASSIVE")
        } catch {}
      }
    }, 60_000)
    this.gcTimer.unref?.()
  }

  _openAndPrepare() {
    this.db = new this.SqliteDB(this.filePath)
    const { isWal } = initSqliteRedisDb(this.db, this.filePath, {
      busyTimeoutMs: 5000,
      onWarn: this.onWarn,
    })
    this.isWal = isWal

    this.stmts = {
      getMeta: this.db.prepare("SELECT type, exp FROM rk_meta WHERE db = ? AND k = ?"),
      upsertMeta: this.db.prepare(
        "INSERT INTO rk_meta (db, k, type, exp) VALUES (?, ?, ?, ?) ON CONFLICT(db, k) DO UPDATE SET type = excluded.type, exp = excluded.exp",
      ),
      setExp: this.db.prepare("UPDATE rk_meta SET exp = ? WHERE db = ? AND k = ?"),
      delKey: this.db.prepare("DELETE FROM rk_meta WHERE db = ? AND k = ?"),
      purgeExpired: this.db.prepare("DELETE FROM rk_meta WHERE exp IS NOT NULL AND exp <= ?"),
      listKeys: this.db.prepare(
        "SELECT k, type FROM rk_meta WHERE db = ? AND (exp IS NULL OR exp > ?) ORDER BY k ASC",
      ),
      listKeysFrom: this.db.prepare(
        "SELECT k, type FROM rk_meta WHERE db = ? AND k >= ? AND (exp IS NULL OR exp > ?) ORDER BY k ASC",
      ),
      listKeysRange: this.db.prepare(
        "SELECT k, type FROM rk_meta WHERE db = ? AND k >= ? AND k < ? AND (exp IS NULL OR exp > ?) ORDER BY k ASC",
      ),
      scanAfter: this.db.prepare(
        "SELECT k, type FROM rk_meta WHERE db = ? AND k > ? AND (exp IS NULL OR exp > ?) ORDER BY k ASC LIMIT ?",
      ),
      scanFrom: this.db.prepare(
        "SELECT k, type FROM rk_meta WHERE db = ? AND k >= ? AND (exp IS NULL OR exp > ?) ORDER BY k ASC LIMIT ?",
      ),
      scanRangeFrom: this.db.prepare(
        "SELECT k, type FROM rk_meta WHERE db = ? AND k >= ? AND k < ? AND (exp IS NULL OR exp > ?) ORDER BY k ASC LIMIT ?",
      ),
      scanRangeAfter: this.db.prepare(
        "SELECT k, type FROM rk_meta WHERE db = ? AND k > ? AND k < ? AND (exp IS NULL OR exp > ?) ORDER BY k ASC LIMIT ?",
      ),
      randomKeyAt: this.db.prepare(
        "SELECT k FROM rk_meta WHERE db = ? AND (exp IS NULL OR exp > ?) LIMIT 1 OFFSET ?",
      ),
      countDb: this.db.prepare(
        "SELECT COUNT(*) AS c FROM rk_meta WHERE db = ? AND (exp IS NULL OR exp > ?)",
      ),
      keyspaceStats: this.db.prepare(
        "SELECT db, COUNT(*) AS c, COUNT(exp) AS e, AVG(CASE WHEN exp IS NOT NULL AND exp > ? THEN exp - ? END) AS avg_ttl FROM rk_meta WHERE exp IS NULL OR exp > ? GROUP BY db ORDER BY db ASC",
      ),
      flushDb: this.db.prepare("DELETE FROM rk_meta WHERE db = ?"),
      flushAll: this.db.prepare("DELETE FROM rk_meta"),

      getStr: this.db.prepare("SELECT v FROM rk_str WHERE db = ? AND k = ?"),
      upsertStr: this.db.prepare(
        "INSERT INTO rk_str (db, k, v) VALUES (?, ?, ?) ON CONFLICT(db, k) DO UPDATE SET v = excluded.v",
      ),

      hGet: this.db.prepare("SELECT v FROM rk_hash WHERE db = ? AND k = ? AND f = ?"),
      hUpsert: this.db.prepare(
        "INSERT INTO rk_hash (db, k, f, v) VALUES (?, ?, ?, ?) ON CONFLICT(db, k, f) DO UPDATE SET v = excluded.v",
      ),
      hDel: this.db.prepare("DELETE FROM rk_hash WHERE db = ? AND k = ? AND f = ?"),
      hGetAll: this.db.prepare("SELECT f, v FROM rk_hash WHERE db = ? AND k = ? ORDER BY f ASC"),
      hKeys: this.db.prepare("SELECT f FROM rk_hash WHERE db = ? AND k = ? ORDER BY f ASC"),
      hVals: this.db.prepare("SELECT v FROM rk_hash WHERE db = ? AND k = ? ORDER BY f ASC"),
      hLen: this.db.prepare("SELECT COUNT(*) AS c FROM rk_hash WHERE db = ? AND k = ?"),

      lMinSeq: this.db.prepare("SELECT MIN(seq) AS s FROM rk_list WHERE db = ? AND k = ?"),
      lMaxSeq: this.db.prepare("SELECT MAX(seq) AS s FROM rk_list WHERE db = ? AND k = ?"),
      lInsert: this.db.prepare("INSERT INTO rk_list (db, k, seq, v) VALUES (?, ?, ?, ?)"),
      lAll: this.db.prepare("SELECT seq, v FROM rk_list WHERE db = ? AND k = ? ORDER BY seq ASC"),
      lSlice: this.db.prepare(
        "SELECT seq, v FROM rk_list WHERE db = ? AND k = ? ORDER BY seq ASC LIMIT ? OFFSET ?",
      ),
      lHeadN: this.db.prepare(
        "SELECT seq, v FROM rk_list WHERE db = ? AND k = ? ORDER BY seq ASC LIMIT ?",
      ),
      lTailN: this.db.prepare(
        "SELECT seq, v FROM rk_list WHERE db = ? AND k = ? ORDER BY seq DESC LIMIT ?",
      ),
      lDelSeq: this.db.prepare("DELETE FROM rk_list WHERE db = ? AND k = ? AND seq = ?"),
      lUpdSeq: this.db.prepare("UPDATE rk_list SET v = ? WHERE db = ? AND k = ? AND seq = ?"),
      lLen: this.db.prepare("SELECT COUNT(*) AS c FROM rk_list WHERE db = ? AND k = ?"),

      sInsert: this.db.prepare("INSERT OR IGNORE INTO rk_set (db, k, m) VALUES (?, ?, ?)"),
      sDel: this.db.prepare("DELETE FROM rk_set WHERE db = ? AND k = ? AND m = ?"),
      sHas: this.db.prepare("SELECT 1 AS ok FROM rk_set WHERE db = ? AND k = ? AND m = ?"),
      sMembers: this.db.prepare("SELECT m FROM rk_set WHERE db = ? AND k = ? ORDER BY m ASC"),
      sCard: this.db.prepare("SELECT COUNT(*) AS c FROM rk_set WHERE db = ? AND k = ?"),

      zGetScore: this.db.prepare("SELECT score FROM rk_zset WHERE db = ? AND k = ? AND m = ?"),
      zUpsert: this.db.prepare(
        "INSERT INTO rk_zset (db, k, m, score) VALUES (?, ?, ?, ?) ON CONFLICT(db, k, m) DO UPDATE SET score = excluded.score",
      ),
      zDel: this.db.prepare("DELETE FROM rk_zset WHERE db = ? AND k = ? AND m = ?"),
      zCard: this.db.prepare("SELECT COUNT(*) AS c FROM rk_zset WHERE db = ? AND k = ?"),
      zRankAsc: this.db.prepare(
        "SELECT COUNT(*) AS c FROM rk_zset WHERE db = ? AND k = ? AND (score < ? OR (score = ? AND m < ?))",
      ),
      zRankDesc: this.db.prepare(
        "SELECT COUNT(*) AS c FROM rk_zset WHERE db = ? AND k = ? AND (score > ? OR (score = ? AND m > ?))",
      ),
      zSliceAsc: this.db.prepare(
        "SELECT m, score FROM rk_zset WHERE db = ? AND k = ? ORDER BY score ASC, m ASC LIMIT ? OFFSET ?",
      ),
      zSliceDesc: this.db.prepare(
        "SELECT m, score FROM rk_zset WHERE db = ? AND k = ? ORDER BY score DESC, m DESC LIMIT ? OFFSET ?",
      ),
      zHeadN: this.db.prepare(
        "SELECT m, score FROM rk_zset WHERE db = ? AND k = ? ORDER BY score ASC, m ASC LIMIT ?",
      ),
      zTailN: this.db.prepare(
        "SELECT m, score FROM rk_zset WHERE db = ? AND k = ? ORDER BY score DESC, m DESC LIMIT ?",
      ),
      zAllAsc: this.db.prepare(
        "SELECT m, score FROM rk_zset WHERE db = ? AND k = ? ORDER BY score ASC, m ASC",
      ),
      zAllDesc: this.db.prepare(
        "SELECT m, score FROM rk_zset WHERE db = ? AND k = ? ORDER BY score DESC, m DESC",
      ),
    }
  }

  allocateScanCursor(state) {
    if (this.scanCursors.size >= MAX_SCAN_CURSORS) {
      const oldestKey = this.scanCursors.keys().next().value
      if (oldestKey !== undefined) this.scanCursors.delete(oldestKey)
    }
    const id = this._nextCursorId
    this._nextCursorId = id >= 0x3fffffff ? 1 : id + 1
    this.scanCursors.set(id, state)
    return id
  }

  runInTx(fn) {
    const depth = this.txDepth
    const sp = `rk_sp_${depth}`
    this.db.exec(depth === 0 ? "BEGIN IMMEDIATE" : `SAVEPOINT ${sp}`)
    this.txDepth++
    try {
      const result = fn()
      this.txDepth--
      this.db.exec(depth === 0 ? "COMMIT" : `RELEASE ${sp}`)
      return result
    } catch (err) {
      this.txDepth--
      try {
        this.db.exec(depth === 0 ? "ROLLBACK" : `ROLLBACK TO ${sp}; RELEASE ${sp}`)
      } catch {}
      throw err
    }
  }

  purgeExpired(now = Date.now()) {
    if (this.closed) return 0
    const removed = Number(this.stmts.purgeExpired.run(now).changes)
    if (removed > 0) this.expiredKeysTotal += removed
    return removed
  }

  liveMeta(dbIdx, key, now = Date.now()) {
    const row = this.stmts.getMeta.get(dbIdx, key)
    if (!row) return null
    if (row.exp !== null && row.exp <= now) {
      this.stmts.delKey.run(dbIdx, key)
      this.expiredKeysTotal++
      return null
    }
    return row
  }

  ensureType(dbIdx, key, expectedType, createIfMissing = false, now = Date.now()) {
    const meta = this.liveMeta(dbIdx, key, now)
    if (meta && meta.type !== expectedType) {
      throw new Error("WRONGTYPE Operation against a key holding the wrong kind of value")
    }
    if (!meta && createIfMissing) {
      this.stmts.upsertMeta.run(dbIdx, key, expectedType, null)
    }
    return meta
  }

  estimateUsedBytes() {
    if (this.filePath === ":memory:") {
      return process.memoryUsage().heapUsed
    }
    let total = 0
    for (const suffix of ["", "-wal", "-shm"]) {
      try {
        const st = fs.statSync(this.filePath + suffix)
        total += st.size
      } catch {}
    }
    if (total > this.peakMemoryBytes) this.peakMemoryBytes = total
    return total
  }

  checkpoint(mode = "PASSIVE") {
    if (this.closed || !this.isWal || this.filePath === ":memory:") return
    this.db.exec(`PRAGMA wal_checkpoint(${mode})`)
  }

  close() {
    if (this.closed) return
    this.closed = true
    process.off("exit", this._exitHook)
    clearInterval(this.gcTimer)
    this.gcTimer = null
    this.scanCursors.clear()
    try {
      const removed = Number(this.stmts.purgeExpired.run(Date.now()).changes)
      if (removed > 0) this.expiredKeysTotal += removed
      if (this.isWal && this.filePath !== ":memory:") {
        this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)")
      }
    } catch {}
    try {
      this.db.close()
    } catch {}
    this.db = null
    this.stmts = null
  }
}

export class SqliteRedisClient extends EventEmitter {
  constructor(engine, options = {}) {
    super()
    this.setMaxListeners(0)
    this._engine = engine
    this.options = options
    this._db = Number(options.database ?? options.db ?? 0) || 0
    this._ownsEngine = options.ownsEngine !== false
    this._subs = new Map()
    this._psubs = new Map()
    this._clientName = null
    this._multiToken = null
    this._silentClose = false
    this._clientId = engine.connectionsReceived
    this.isSqlite = true
    this.isOpen = true
    this.isReady = true
    this.tcpServer = null
  }

  get stmts() {
    return this._engine.stmts
  }

  _tx(fn) {
    return this._engine.runInTx(fn)
  }

  async _guard() {
    while (
      this._engine._multiLockPromise &&
      this._engine._activeMultiToken !== null &&
      this._multiToken !== this._engine._activeMultiToken
    ) {
      await this._engine._multiLockPromise
    }
    if (this._engine.closed) {
      if (this._silentClose) return false
      throw new Error("ERR The client is closed")
    }
    this._engine.commandsProcessed++
    return true
  }

  async connect() {
    if (this._engine.closed && this._ownsEngine) {
      this._engine.reopen()
    }
    this._silentClose = false
    this.isOpen = true
    this.isReady = true
    queueMicrotask(() => {
      this.emit("connect")
      this.emit("ready")
    })
    return this._proxy ?? this
  }

  async ping(message) {
    if (!(await this._guard())) return "PONG"
    return message !== undefined ? toStr(message) : "PONG"
  }

  async echo(message) {
    if (!(await this._guard())) return ""
    return toStr(message)
  }

  async select(dbIndex) {
    if (!(await this._guard())) return "OK"
    const idx = parseStrictInt(dbIndex)
    if (idx < 0) throw new Error("ERR DB index is out of range")
    this._db = idx
    return "OK"
  }

  async save() {
    if (!(await this._guard())) return "OK"
    this._engine.purgeExpired()
    this._engine.checkpoint("PASSIVE")
    return "OK"
  }

  async bgSave() {
    return this.save()
  }

  async flushDb() {
    if (!(await this._guard())) return "OK"
    this.stmts.flushDb.run(this._db)
    this._engine.scanCursors.clear()
    return "OK"
  }

  async flushAll() {
    if (!(await this._guard())) return "OK"
    this.stmts.flushAll.run()
    this._engine.scanCursors.clear()
    return "OK"
  }

  async dbSize() {
    if (!(await this._guard())) return 0
    const row = this.stmts.countDb.get(this._db, Date.now())
    return Number(row?.c ?? 0)
  }

  async time() {
    if (!(await this._guard())) return ["0", "0"]
    const now = Date.now()
    return [String(Math.floor(now / 1000)), String((now % 1000) * 1000)]
  }

  async info(section) {
    if (!(await this._guard())) return ""
    const now = Date.now()
    const uptimeSec = Math.max(0, Math.floor((now - this._engine.startedAt) / 1000))
    const uptimeDays = Math.floor(uptimeSec / 86400)
    const usedBytes = this._engine.estimateUsedBytes()
    const peakBytes = Math.max(usedBytes, this._engine.peakMemoryBytes)
    const port = Number(this.options?.socket?.port ?? this.options?.port ?? 6379)
    const ksRows = this.stmts.keyspaceStats.all(now, now, now)

    const blocks = {
      server: [
        "# Server",
        "redis_version:7.2.0-node-sqlite",
        "redis_mode:standalone",
        `os:${os.type()} ${os.release()} ${os.arch()}`,
        `arch_bits:${process.arch.includes("64") ? 64 : 32}`,
        `process_id:${process.pid}`,
        `tcp_port:${port}`,
        `uptime_in_seconds:${uptimeSec}`,
        `uptime_in_days:${uptimeDays}`,
      ],
      clients: [
        "# Clients",
        `connected_clients:${Math.max(1, this._engine.activeConnections)}`,
        "blocked_clients:0",
      ],
      memory: [
        "# Memory",
        `used_memory:${usedBytes}`,
        `used_memory_human:${formatBytesHuman(usedBytes)}`,
        `used_memory_rss:${process.memoryUsage().rss}`,
        `used_memory_peak:${peakBytes}`,
        `used_memory_peak_human:${formatBytesHuman(peakBytes)}`,
        `total_system_memory:${os.totalmem()}`,
        `total_system_memory_human:${formatBytesHuman(os.totalmem())}`,
        "maxmemory:0",
        "maxmemory_human:0B",
        "maxmemory_policy:noeviction",
      ],
      stats: [
        "# Stats",
        `total_connections_received:${this._engine.connectionsReceived}`,
        `total_commands_processed:${this._engine.commandsProcessed}`,
        "instantaneous_ops_per_sec:0",
        `expired_keys:${this._engine.expiredKeysTotal}`,
        "evicted_keys:0",
        `keyspace_hits:${this._engine.keyspaceHits}`,
        `keyspace_misses:${this._engine.keyspaceMisses}`,
      ],
      keyspace: [
        "# Keyspace",
        ...ksRows.map(
          r =>
            `db${r.db}:keys=${r.c},expires=${r.e},avg_ttl=${Math.max(0, Math.round(Number(r.avg_ttl) || 0))}`,
        ),
      ],
    }

    const wanted = section ? toStr(section).trim().toLowerCase() : ""
    if (wanted && wanted !== "all" && wanted !== "default") {
      return (blocks[wanted] || []).join("\r\n")
    }
    return [
      ...blocks.server,
      "",
      ...blocks.clients,
      "",
      ...blocks.memory,
      "",
      ...blocks.stats,
      "",
      ...blocks.keyspace,
    ].join("\r\n")
  }

  async clientSetName(name) {
    if (!(await this._guard())) return "OK"
    this._clientName = toStr(name)
    return "OK"
  }

  async clientGetName() {
    if (!(await this._guard())) return null
    return this._clientName
  }

  async clientId() {
    if (!(await this._guard())) return 0
    return this._clientId
  }

  async configGet(parameter = "*") {
    if (!(await this._guard())) return Object.create(null)
    const filePath = this._engine.filePath
    const defaults = {
      maxmemory: "0",
      "maxmemory-policy": "noeviction",
      databases: "16",
      save: "",
      appendonly: "no",
      dir: filePath === ":memory:" ? process.cwd() : path.dirname(filePath),
      dbfilename: filePath === ":memory:" ? "memory" : path.basename(filePath),
      timeout: "0",
      "proto-max-bulk-len": String(MAX_REDIS_STRING_BYTES),
    }
    const re = globToRegExp(toStr(parameter || "*").toLowerCase())
    const out = Object.create(null)
    for (const [k, v] of Object.entries(defaults)) {
      if (!re || re.test(k)) out[k] = v
    }
    return out
  }

  async configSet() {
    if (!(await this._guard())) return "OK"
    return "OK"
  }

  duplicate(overrides = {}) {
    this._engine.connectionsReceived++
    this._engine.activeConnections++
    return wrapClientProxy(
      new SqliteRedisClient(this._engine, {
        ...this.options,
        database: overrides.database ?? this._db,
        ownsEngine: false,
      }),
    )
  }

  async quit(quitOpts = {}) {
    if (quitOpts?.silentAfterClose) {
      this._silentClose = true
    }
    while (this._engine._multiLockPromise) {
      await this._engine._multiLockPromise
    }
    await this._unsubscribeAll()
    if (this.tcpServer) {
      const srv = this.tcpServer
      this.tcpServer = null
      await new Promise(resolve => srv.close(() => resolve()))
    }
    this.isOpen = false
    this.isReady = false
    if (this._ownsEngine) {
      this._engine.close()
    } else {
      this._engine.activeConnections = Math.max(1, this._engine.activeConnections - 1)
    }
    this.emit("end")
    return "OK"
  }

  async disconnect(opts) {
    return this.quit(opts)
  }

  async type(key) {
    if (!(await this._guard())) return "none"
    const meta = this._engine.liveMeta(this._db, toStr(key))
    return meta ? meta.type : "none"
  }

  async del(...rawArgs) {
    if (!(await this._guard())) return 0
    const keys = rawArgs.flat().map(toStr)
    if (!keys.length) return 0
    const now = Date.now()
    return this._tx(() => {
      let removed = 0
      for (const k of keys) {
        const meta = this._engine.liveMeta(this._db, k, now)
        if (meta) {
          removed += Number(this.stmts.delKey.run(this._db, k).changes)
        }
      }
      return removed
    })
  }

  async unlink(...rawArgs) {
    return this.del(...rawArgs)
  }

  async exists(...rawArgs) {
    if (!(await this._guard())) return 0
    const keys = rawArgs.flat().map(toStr)
    const now = Date.now()
    let count = 0
    for (const k of keys) {
      if (this._engine.liveMeta(this._db, k, now)) count++
    }
    return count
  }

  async touch(...rawArgs) {
    return this.exists(...rawArgs)
  }

  _applyExpireMs(key, targetExpMs, mode) {
    const k = toStr(key)
    const now = Date.now()
    return this._tx(() => {
      const meta = this._engine.liveMeta(this._db, k, now)
      if (!meta) return false
      const m = mode ? String(mode).toUpperCase() : null
      if (m && m !== "NX" && m !== "XX" && m !== "GT" && m !== "LT") {
        throw new Error(`ERR Unsupported option ${mode}`)
      }
      const cur = meta.exp
      if (m === "NX" && cur !== null) return false
      if (m === "XX" && cur === null) return false
      if (m === "GT" && (cur === null || targetExpMs <= cur)) return false
      if (m === "LT" && cur !== null && targetExpMs >= cur) return false

      if (targetExpMs <= now) {
        this.stmts.delKey.run(this._db, k)
        this._engine.expiredKeysTotal++
        return true
      }
      this.stmts.setExp.run(Math.trunc(targetExpMs), this._db, k)
      return true
    })
  }

  async expire(key, seconds, mode) {
    if (!(await this._guard())) return false
    const ms =
      typeof seconds === "number" && Number.isFinite(seconds)
        ? Math.round(seconds * 1000)
        : parseStrictInt(seconds) * 1000
    return this._applyExpireMs(key, Date.now() + ms, mode)
  }

  async pExpire(key, milliseconds, mode) {
    if (!(await this._guard())) return false
    const ms =
      typeof milliseconds === "number" && Number.isFinite(milliseconds)
        ? Math.round(milliseconds)
        : parseStrictInt(milliseconds)
    return this._applyExpireMs(key, Date.now() + ms, mode)
  }

  async expireAt(key, timestampSec, mode) {
    if (!(await this._guard())) return false
    const ts =
      timestampSec instanceof Date
        ? Math.floor(timestampSec.getTime() / 1000)
        : parseStrictInt(timestampSec)
    return this._applyExpireMs(key, ts * 1000, mode)
  }

  async pExpireAt(key, timestampMs, mode) {
    if (!(await this._guard())) return false
    const ts = timestampMs instanceof Date ? timestampMs.getTime() : parseStrictInt(timestampMs)
    return this._applyExpireMs(key, ts, mode)
  }

  async expireTime(key) {
    if (!(await this._guard())) return -2
    const meta = this._engine.liveMeta(this._db, toStr(key))
    if (!meta) return -2
    if (meta.exp === null) return -1
    return Math.floor(meta.exp / 1000)
  }

  async pExpireTime(key) {
    if (!(await this._guard())) return -2
    const meta = this._engine.liveMeta(this._db, toStr(key))
    if (!meta) return -2
    if (meta.exp === null) return -1
    return meta.exp
  }

  async persist(key) {
    if (!(await this._guard())) return false
    const k = toStr(key)
    return this._tx(() => {
      const meta = this._engine.liveMeta(this._db, k)
      if (!meta || meta.exp === null) return false
      this.stmts.setExp.run(null, this._db, k)
      return true
    })
  }

  async pTTL(key) {
    if (!(await this._guard())) return -2
    const meta = this._engine.liveMeta(this._db, toStr(key))
    if (!meta) return -2
    if (meta.exp === null) return -1
    return Math.max(0, meta.exp - Date.now())
  }

  async ttl(key) {
    const pttl = await this.pTTL(key)
    if (pttl < 0) return pttl
    return Math.max(0, Math.round(pttl / 1000) || (pttl > 0 ? 1 : 0))
  }

  _matchingLiveKeys(pattern = "*", expectedType = null) {
    const now = Date.now()
    const pat = toStr(pattern ?? "*")
    const typeFilter = expectedType ? String(expectedType).toLowerCase() : null
    const info = analyzeGlobPrefix(pat)

    if (info.exact !== null) {
      const meta = this._engine.liveMeta(this._db, info.exact, now)
      if (!meta) return []
      if (typeFilter && meta.type !== typeFilter) return []
      return [info.exact]
    }

    const re = globToRegExp(pat)
    let rows
    if (!info.prefix) {
      rows = this.stmts.listKeys.all(this._db, now)
    } else if (info.upper !== null) {
      rows = this.stmts.listKeysRange.all(this._db, info.prefix, info.upper, now)
    } else {
      rows = this.stmts.listKeysFrom.all(this._db, info.prefix, now)
    }

    const out = []
    for (const r of rows) {
      if (typeFilter && r.type !== typeFilter) continue
      if (!re || re.test(r.k)) out.push(r.k)
    }
    return out
  }

  async keys(pattern = "*") {
    if (!(await this._guard())) return []
    return this._matchingLiveKeys(pattern)
  }

  async scan(cursor = 0, options = {}) {
    if (!(await this._guard())) return { cursor: 0, keys: [] }
    const cursorNum = parseStrictInt(cursor || 0)
    if (cursorNum < 0) throw new Error("ERR invalid cursor")
    const match = toStr(options?.MATCH ?? options?.match ?? "*")
    const count = Math.max(1, parsePositiveCount(options?.COUNT ?? options?.count ?? 10))
    const typeRaw = options?.TYPE ?? options?.type ?? null
    const typeFilter = typeRaw ? String(typeRaw).toLowerCase() : null
    const now = Date.now()

    const info = analyzeGlobPrefix(match)
    if (info.exact !== null) {
      if (cursorNum !== 0) return { cursor: 0, keys: [] }
      const meta = this._engine.liveMeta(this._db, info.exact, now)
      const ok = meta && (!typeFilter || meta.type === typeFilter)
      return { cursor: 0, keys: ok ? [info.exact] : [] }
    }

    let lastKey = null
    if (cursorNum !== 0) {
      const saved = this._engine.scanCursors.get(cursorNum)
      if (!saved || saved.db !== this._db || saved.match !== match || saved.type !== typeFilter) {
        const all = this._matchingLiveKeys(match, typeFilter)
        const slice = all.slice(cursorNum, cursorNum + count)
        const nextOffset = cursorNum + count < all.length ? cursorNum + count : 0
        return { cursor: nextOffset, keys: slice }
      }
      lastKey = saved.lastKey
      this._engine.scanCursors.delete(cursorNum)
    }

    const re = globToRegExp(match)
    const stepLimit = Math.min(Math.max(count * 2, 128), 20000)
    const collected = []
    let seekKey = lastKey
    let reachedEnd = false

    while (collected.length < count) {
      let rows
      if (seekKey === null) {
        if (!info.prefix) {
          rows = this.stmts.scanFrom.all(this._db, "", now, stepLimit)
        } else if (info.upper !== null) {
          rows = this.stmts.scanRangeFrom.all(this._db, info.prefix, info.upper, now, stepLimit)
        } else {
          rows = this.stmts.scanFrom.all(this._db, info.prefix, now, stepLimit)
        }
      } else if (info.upper !== null) {
        rows = this.stmts.scanRangeAfter.all(this._db, seekKey, info.upper, now, stepLimit)
      } else {
        rows = this.stmts.scanAfter.all(this._db, seekKey, now, stepLimit)
      }

      if (!rows.length) {
        reachedEnd = true
        break
      }

      let processedInBatch = 0
      for (const r of rows) {
        processedInBatch++
        seekKey = r.k
        if (typeFilter && r.type !== typeFilter) continue
        if (!re || re.test(r.k)) {
          collected.push(r.k)
          if (collected.length >= count) break
        }
      }

      if (rows.length < stepLimit && processedInBatch === rows.length) {
        reachedEnd = true
        break
      }
    }

    if (reachedEnd || seekKey === null) {
      return { cursor: 0, keys: collected }
    }

    const nextCursor = this._engine.allocateScanCursor({
      db: this._db,
      lastKey: seekKey,
      match,
      type: typeFilter,
    })
    return { cursor: nextCursor, keys: collected }
  }

  async *scanIterator(options = {}) {
    let cursor = 0
    do {
      const reply = await this.scan(cursor, options)
      cursor = reply.cursor
      for (const k of reply.keys) yield k
    } while (cursor !== 0)
  }

  async randomKey() {
    if (!(await this._guard())) return null
    const now = Date.now()
    const total = Number(this.stmts.countDb.get(this._db, now)?.c ?? 0)
    if (total <= 0) return null
    const offset = Math.floor(Math.random() * total)
    const row = this.stmts.randomKeyAt.get(this._db, now, offset)
    return row ? row.k : null
  }

  _copySync(srcDb, src, dstDb, dst, replace = false) {
    const meta = this._engine.liveMeta(srcDb, src)
    if (!meta) return false
    if (srcDb === dstDb && src === dst) return false
    if (this._engine.liveMeta(dstDb, dst)) {
      if (!replace) return false
      this.stmts.delKey.run(dstDb, dst)
    }
    this.stmts.upsertMeta.run(dstDb, dst, meta.type, meta.exp)
    if (meta.type === "string") {
      const row = this.stmts.getStr.get(srcDb, src)
      this.stmts.upsertStr.run(dstDb, dst, row.v)
    } else if (meta.type === "hash") {
      for (const r of this.stmts.hGetAll.all(srcDb, src)) {
        this.stmts.hUpsert.run(dstDb, dst, r.f, r.v)
      }
    } else if (meta.type === "list") {
      for (const r of this.stmts.lAll.all(srcDb, src)) {
        this.stmts.lInsert.run(dstDb, dst, r.seq, r.v)
      }
    } else if (meta.type === "set") {
      for (const r of this.stmts.sMembers.all(srcDb, src)) {
        this.stmts.sInsert.run(dstDb, dst, r.m)
      }
    } else if (meta.type === "zset") {
      for (const r of this.stmts.zAllAsc.all(srcDb, src)) {
        this.stmts.zUpsert.run(dstDb, dst, r.m, cleanScore(Number(r.score)))
      }
    }
    return true
  }

  async copy(srcKey, dstKey, options = {}) {
    if (!(await this._guard())) return false
    const src = toStr(srcKey)
    const dst = toStr(dstKey)
    const dstDb = options?.DB !== undefined ? parseStrictInt(options.DB) : this._db
    if (dstDb < 0) throw new Error("ERR DB index is out of range")
    return this._tx(() => this._copySync(this._db, src, dstDb, dst, Boolean(options?.REPLACE)))
  }

  _renameSync(src, dst) {
    if (!this._engine.liveMeta(this._db, src)) throw new Error("ERR no such key")
    if (src === dst) return "OK"
    this._copySync(this._db, src, this._db, dst, true)
    this.stmts.delKey.run(this._db, src)
    return "OK"
  }

  async rename(srcKey, dstKey) {
    if (!(await this._guard())) return "OK"
    return this._tx(() => this._renameSync(toStr(srcKey), toStr(dstKey)))
  }

  async renameNX(srcKey, dstKey) {
    if (!(await this._guard())) return false
    const src = toStr(srcKey)
    const dst = toStr(dstKey)
    return this._tx(() => {
      if (!this._engine.liveMeta(this._db, src)) throw new Error("ERR no such key")
      if (src === dst) return false
      if (this._engine.liveMeta(this._db, dst)) return false
      this._renameSync(src, dst)
      return true
    })
  }

  _getStrSync(key, now = Date.now()) {
    const meta = this._engine.ensureType(this._db, key, "string", false, now)
    if (!meta) {
      this._engine.keyspaceMisses++
      return null
    }
    const row = this.stmts.getStr.get(this._db, key)
    if (!row) {
      this._engine.keyspaceMisses++
      return null
    }
    this._engine.keyspaceHits++
    return row.v
  }

  async get(key) {
    if (!(await this._guard())) return null
    return this._getStrSync(toStr(key))
  }

  _parseSetOptions(extraArgs, fromRawResp = false) {
    if (!extraArgs.length) return { opts: {}, fromJsObj: false }
    if (extraArgs.length === 1) {
      const first = extraArgs[0]
      if (first === undefined || first === null) return { opts: {}, fromJsObj: true }
      if (typeof first === "number" && !fromRawResp) {
        if (Number.isFinite(first) && first > 0) {
          return { opts: { EX: first }, fromJsObj: true }
        }
        return { opts: {}, fromJsObj: true }
      }
      if (typeof first === "object" && !Array.isArray(first) && !Buffer.isBuffer(first)) {
        const opts = {}
        for (const [rawK, rawV] of Object.entries(first)) {
          if (rawV === undefined || rawV === false || rawV === null) continue
          const uk = rawK.toUpperCase()
          if (uk === "EX" || uk === "PX" || uk === "EXAT" || uk === "PXAT") {
            opts[uk] = rawV
          } else if (uk === "KEEPTTL" || uk === "NX" || uk === "XX" || uk === "GET") {
            opts[uk] = true
          }
        }
        return { opts, fromJsObj: true }
      }
    }

    const opts = {}
    for (let i = 0; i < extraArgs.length; i++) {
      const token = toStr(extraArgs[i]).toUpperCase()
      if (token === "EX" || token === "PX" || token === "EXAT" || token === "PXAT") {
        if (i + 1 >= extraArgs.length || opts[token] !== undefined) {
          throw new Error("ERR syntax error")
        }
        opts[token] = extraArgs[++i]
      } else if (token === "KEEPTTL") {
        opts.KEEPTTL = true
      } else if (token === "NX") {
        opts.NX = true
      } else if (token === "XX") {
        opts.XX = true
      } else if (token === "GET") {
        opts.GET = true
      } else {
        throw new Error("ERR syntax error")
      }
    }
    return { opts, fromJsObj: false }
  }

  async set(key, value, ...extraArgs) {
    if (!(await this._guard())) return "OK"
    return this._setInternal(key, value, extraArgs, false)
  }

  _setInternal(key, value, extraArgs, fromRawResp = false) {
    const k = toStr(key)
    const v = toStr(value)
    const { opts, fromJsObj } = this._parseSetOptions(extraArgs, fromRawResp)
    if (opts.NX && opts.XX) {
      throw new Error("ERR XX and NX options at the same time are not compatible")
    }
    const ttlFlagsCount =
      Number(opts.EX !== undefined) +
      Number(opts.PX !== undefined) +
      Number(opts.EXAT !== undefined) +
      Number(opts.PXAT !== undefined) +
      Number(Boolean(opts.KEEPTTL))
    if (ttlFlagsCount > 1) {
      throw new Error("ERR syntax error")
    }

    const now = Date.now()
    let exp = null
    if (opts.EX !== undefined) {
      exp =
        now +
        parseTtlDurationMs(opts.EX, 1000, {
          allowFloatJs: fromJsObj,
          allowZeroJs: fromJsObj,
          cmd: "set",
        })
    } else if (opts.PX !== undefined) {
      exp =
        now +
        parseTtlDurationMs(opts.PX, 1, {
          allowFloatJs: fromJsObj,
          allowZeroJs: fromJsObj,
          cmd: "set",
        })
    } else if (opts.EXAT !== undefined) {
      exp = parseTtlTimestampMs(opts.EXAT, 1000, { allowZeroJs: fromJsObj, cmd: "set" })
    } else if (opts.PXAT !== undefined) {
      exp = parseTtlTimestampMs(opts.PXAT, 1, { allowZeroJs: fromJsObj, cmd: "set" })
    }

    return this._tx(() => {
      const meta = this._engine.liveMeta(this._db, k, now)
      let prevVal = null
      if (opts.GET) {
        if (meta && meta.type !== "string") {
          throw new Error("WRONGTYPE Operation against a key holding the wrong kind of value")
        }
        if (meta) prevVal = this.stmts.getStr.get(this._db, k)?.v ?? null
      }

      if (opts.NX && meta) return opts.GET ? prevVal : null
      if (opts.XX && !meta) return opts.GET ? prevVal : null

      const finalExp = opts.KEEPTTL && meta ? meta.exp : exp

      if (meta && meta.type !== "string") {
        this.stmts.delKey.run(this._db, k)
      }

      if (finalExp !== null && finalExp <= now) {
        this.stmts.delKey.run(this._db, k)
        return opts.GET ? prevVal : "OK"
      }

      this.stmts.upsertMeta.run(
        this._db,
        k,
        "string",
        finalExp === null ? null : Math.trunc(finalExp),
      )
      this.stmts.upsertStr.run(this._db, k, v)
      return opts.GET ? prevVal : "OK"
    })
  }

  async setEx(key, seconds, value) {
    if (!(await this._guard())) return "OK"
    const ms = parseTtlDurationMs(seconds, 1000, {
      allowFloatJs: typeof seconds === "number",
      allowZeroJs: false,
      cmd: "setex",
    })
    return this._setWithFixedTtlMs(key, value, ms)
  }

  async pSetEx(key, milliseconds, value) {
    if (!(await this._guard())) return "OK"
    const ms = parseTtlDurationMs(milliseconds, 1, {
      allowFloatJs: typeof milliseconds === "number",
      allowZeroJs: false,
      cmd: "psetex",
    })
    return this._setWithFixedTtlMs(key, value, ms)
  }

  _setWithFixedTtlMs(key, value, durationMs) {
    const k = toStr(key)
    const v = toStr(value)
    const now = Date.now()
    const exp = Math.trunc(now + durationMs)
    return this._tx(() => {
      const meta = this._engine.liveMeta(this._db, k, now)
      if (meta && meta.type !== "string") this.stmts.delKey.run(this._db, k)
      this.stmts.upsertMeta.run(this._db, k, "string", exp)
      this.stmts.upsertStr.run(this._db, k, v)
      return "OK"
    })
  }

  async setNX(key, value) {
    const res = await this.set(key, value, { NX: true })
    return res === "OK"
  }

  async getDel(key) {
    if (!(await this._guard())) return null
    const k = toStr(key)
    return this._tx(() => {
      const val = this._getStrSync(k)
      if (val !== null) this.stmts.delKey.run(this._db, k)
      return val
    })
  }

  async getSet(key, value) {
    return this.set(key, value, { GET: true })
  }

  async getEx(key, opts = {}) {
    if (!(await this._guard())) return null
    const k = toStr(key)
    const modeCount =
      Number(Boolean(opts?.PERSIST)) +
      Number(opts?.EX !== undefined) +
      Number(opts?.PX !== undefined) +
      Number(opts?.EXAT !== undefined) +
      Number(opts?.PXAT !== undefined)
    if (modeCount > 1) throw new Error("ERR syntax error")

    const now = Date.now()
    let targetExp = undefined
    if (opts?.PERSIST) {
      targetExp = null
    } else if (opts?.EX !== undefined) {
      targetExp =
        now +
        parseTtlDurationMs(opts.EX, 1000, {
          allowFloatJs: typeof opts.EX === "number",
          allowZeroJs: false,
          cmd: "getex",
        })
    } else if (opts?.PX !== undefined) {
      targetExp =
        now +
        parseTtlDurationMs(opts.PX, 1, {
          allowFloatJs: typeof opts.PX === "number",
          allowZeroJs: false,
          cmd: "getex",
        })
    } else if (opts?.EXAT !== undefined) {
      targetExp = parseTtlTimestampMs(opts.EXAT, 1000, { allowZeroJs: false, cmd: "getex" })
    } else if (opts?.PXAT !== undefined) {
      targetExp = parseTtlTimestampMs(opts.PXAT, 1, { allowZeroJs: false, cmd: "getex" })
    }

    return this._tx(() => {
      const val = this._getStrSync(k, now)
      if (val === null) return null
      if (targetExp === null) {
        this.stmts.setExp.run(null, this._db, k)
      } else if (targetExp !== undefined) {
        this._applyExpireMs(k, targetExp)
      }
      return val
    })
  }

  async mGet(...rawArgs) {
    if (!(await this._guard())) return []
    const keys = rawArgs.flat().map(toStr)
    const now = Date.now()
    return keys.map(k => this._getStrSync(k, now))
  }

  _normalizeMSetPairs(args, cmdName = "mset") {
    const pairs = []
    if (args.length === 1) {
      const arg = args[0]
      if (Array.isArray(arg)) {
        if (arg.length > 0 && Array.isArray(arg[0])) {
          for (const entry of arg) {
            if (!Array.isArray(entry) || entry.length < 2) {
              throw new Error(`ERR wrong number of arguments for '${cmdName}' command`)
            }
            pairs.push([toStr(entry[0]), toStr(entry[1])])
          }
        } else {
          if (arg.length === 0 || arg.length % 2 !== 0) {
            throw new Error(`ERR wrong number of arguments for '${cmdName}' command`)
          }
          for (let i = 0; i < arg.length; i += 2) pairs.push([toStr(arg[i]), toStr(arg[i + 1])])
        }
      } else if (arg instanceof Map) {
        for (const [k, v] of arg.entries()) pairs.push([toStr(k), toStr(v)])
      } else if (arg && typeof arg === "object") {
        for (const [k, v] of Object.entries(arg)) pairs.push([toStr(k), toStr(v)])
      }
    } else {
      if (args.length === 0 || args.length % 2 !== 0) {
        throw new Error(`ERR wrong number of arguments for '${cmdName}' command`)
      }
      for (let i = 0; i < args.length; i += 2) pairs.push([toStr(args[i]), toStr(args[i + 1])])
    }
    if (!pairs.length) {
      throw new Error(`ERR wrong number of arguments for '${cmdName}' command`)
    }
    return pairs
  }

  async mSet(...args) {
    if (!(await this._guard())) return "OK"
    const pairs = this._normalizeMSetPairs(args, "mset")
    this._tx(() => {
      const now = Date.now()
      for (const [k, v] of pairs) {
        const meta = this._engine.liveMeta(this._db, k, now)
        if (meta && meta.type !== "string") this.stmts.delKey.run(this._db, k)
        this.stmts.upsertMeta.run(this._db, k, "string", null)
        this.stmts.upsertStr.run(this._db, k, v)
      }
    })
    return "OK"
  }

  async mSetNX(...args) {
    if (!(await this._guard())) return false
    const pairs = this._normalizeMSetPairs(args, "msetnx")
    return this._tx(() => {
      const now = Date.now()
      for (const [k] of pairs) {
        if (this._engine.liveMeta(this._db, k, now)) return false
      }
      for (const [k, v] of pairs) {
        this.stmts.upsertMeta.run(this._db, k, "string", null)
        this.stmts.upsertStr.run(this._db, k, v)
      }
      return true
    })
  }

  async incrBy(key, increment) {
    if (!(await this._guard())) return 0
    const k = toStr(key)
    const delta = parseStrictInt64(increment, true)
    const now = Date.now()
    return this._tx(() => {
      const meta = this._engine.ensureType(this._db, k, "string", false, now)
      let current = 0n
      let exp = null
      if (meta) {
        exp = meta.exp
        const row = this.stmts.getStr.get(this._db, k)
        current = row ? parseStrictInt64(row.v, false) : 0n
      }
      const next = current + delta
      if (next < INT64_MIN || next > INT64_MAX) {
        throw new Error("ERR increment or decrement would overflow")
      }
      this.stmts.upsertMeta.run(this._db, k, "string", exp)
      this.stmts.upsertStr.run(this._db, k, next.toString())
      return formatInt64Reply(next)
    })
  }

  async incr(key) {
    return this.incrBy(key, 1n)
  }

  async decr(key) {
    return this.incrBy(key, -1n)
  }

  async decrBy(key, decrement) {
    const dec = parseStrictInt64(decrement, true)
    if (dec === INT64_MIN) {
      throw new Error("ERR increment or decrement would overflow")
    }
    return this.incrBy(key, -dec)
  }

  async incrByFloat(key, increment) {
    if (!(await this._guard())) return "0"
    const k = toStr(key)
    const delta = parseStrictFloat(increment, false)
    const now = Date.now()
    return this._tx(() => {
      const meta = this._engine.ensureType(this._db, k, "string", false, now)
      let current = 0
      let exp = null
      if (meta) {
        exp = meta.exp
        const row = this.stmts.getStr.get(this._db, k)
        if (row && /\s/.test(row.v)) throw new Error("ERR value is not a valid float")
        current = row ? parseStrictFloat(row.v, false) : 0
      }
      const next = current + delta
      if (!Number.isFinite(next)) throw new Error("ERR increment would produce NaN or Infinity")
      const formatted = String(cleanScore(Number(next.toPrecision(17))))
      this.stmts.upsertMeta.run(this._db, k, "string", exp)
      this.stmts.upsertStr.run(this._db, k, formatted)
      return formatted
    })
  }

  async append(key, value) {
    if (!(await this._guard())) return 0
    const k = toStr(key)
    const suffix = toStr(value)
    return this._tx(() => {
      const meta = this._engine.ensureType(this._db, k, "string", false)
      const prev = meta ? (this.stmts.getStr.get(this._db, k)?.v ?? "") : ""
      const next = prev + suffix
      this.stmts.upsertMeta.run(this._db, k, "string", meta ? meta.exp : null)
      this.stmts.upsertStr.run(this._db, k, next)
      return Buffer.byteLength(next, "utf8")
    })
  }

  async strLen(key) {
    const val = await this.get(key)
    return val === null ? 0 : Buffer.byteLength(val, "utf8")
  }

  async getRange(key, start, end) {
    const val = await this.get(key)
    if (val === null) return ""
    const buf = Buffer.from(val, "utf8")
    const bounds = normalizeSliceBounds(buf.length, start, end)
    if (!bounds) return ""
    return buf.subarray(bounds[0], bounds[1] + 1).toString("utf8")
  }

  async setRange(key, offsetRaw, value) {
    if (!(await this._guard())) return 0
    const k = toStr(key)
    const off = parseStrictInt(offsetRaw)
    if (off < 0) throw new Error("ERR offset is out of range")
    const patch = Buffer.from(toStr(value), "utf8")
    if (off + patch.length > MAX_REDIS_STRING_BYTES) {
      throw new Error("ERR string exceeds maximum allowed size (proto-max-bulk-len)")
    }
    return this._tx(() => {
      const meta = this._engine.ensureType(this._db, k, "string", false)
      const prev = Buffer.from(meta ? (this.stmts.getStr.get(this._db, k)?.v ?? "") : "", "utf8")
      if (!patch.length && !meta) return 0
      const outLen = Math.max(prev.length, off + patch.length)
      const out = Buffer.alloc(outLen, 0)
      prev.copy(out, 0)
      patch.copy(out, off)
      const str = out.toString("utf8")
      this.stmts.upsertMeta.run(this._db, k, "string", meta ? meta.exp : null)
      this.stmts.upsertStr.run(this._db, k, str)
      return out.length
    })
  }

  async setBit(key, offsetRaw, bitRaw) {
    if (!(await this._guard())) return 0
    const k = toStr(key)
    const bitOffset = parseStrictInt(offsetRaw)
    const bit = parseStrictInt(bitRaw)
    if (bitOffset < 0 || bitOffset >= MAX_REDIS_STRING_BYTES * 8) {
      throw new Error("ERR bit offset is not an integer or out of range")
    }
    if (bit !== 0 && bit !== 1) {
      throw new Error("ERR bit is not an integer or out of range")
    }
    const byteIdx = Math.floor(bitOffset / 8)
    const mask = 0x80 >> (bitOffset % 8)
    return this._tx(() => {
      const meta = this._engine.ensureType(this._db, k, "string", false)
      const prevStr = meta ? (this.stmts.getStr.get(this._db, k)?.v ?? "") : ""
      const prevBuf = Buffer.from(prevStr, "latin1")
      const out = Buffer.alloc(Math.max(prevBuf.length, byteIdx + 1), 0)
      prevBuf.copy(out, 0)
      const oldBit = (out[byteIdx] & mask) !== 0 ? 1 : 0
      if (bit === 1) out[byteIdx] |= mask
      else out[byteIdx] &= ~mask
      this.stmts.upsertMeta.run(this._db, k, "string", meta ? meta.exp : null)
      this.stmts.upsertStr.run(this._db, k, out.toString("latin1"))
      return oldBit
    })
  }

  async getBit(key, offsetRaw) {
    if (!(await this._guard())) return 0
    const k = toStr(key)
    const bitOffset = parseStrictInt(offsetRaw)
    if (bitOffset < 0) throw new Error("ERR bit offset is not an integer or out of range")
    const val = this._getStrSync(k)
    if (val === null) return 0
    const buf = Buffer.from(val, "latin1")
    const byteIdx = Math.floor(bitOffset / 8)
    if (byteIdx >= buf.length) return 0
    const mask = 0x80 >> (bitOffset % 8)
    return (buf[byteIdx] & mask) !== 0 ? 1 : 0
  }

  async bitCount(key, range) {
    if (!(await this._guard())) return 0
    const val = this._getStrSync(toStr(key))
    if (val === null || !val.length) return 0
    const buf = Buffer.from(val, "latin1")
    let slice = buf
    if (range && typeof range === "object") {
      const bounds = normalizeSliceBounds(buf.length, range.start ?? 0, range.end ?? -1)
      if (!bounds) return 0
      slice = buf.subarray(bounds[0], bounds[1] + 1)
    }
    let total = 0
    for (let i = 0; i < slice.length; i++) total += POPCOUNT_TABLE[slice[i]]
    return total
  }

  _normalizeHashEntries(rest) {
    const entries = []
    if (rest.length === 1) {
      const src = rest[0]
      if (src instanceof Map) {
        for (const [f, v] of src.entries()) entries.push([toStr(f), toStr(v)])
      } else if (Array.isArray(src)) {
        if (src.length > 0 && Array.isArray(src[0])) {
          for (const entry of src) {
            if (!Array.isArray(entry) || entry.length < 2) {
              throw new Error("ERR wrong number of arguments for 'hset' command")
            }
            entries.push([toStr(entry[0]), toStr(entry[1])])
          }
        } else {
          if (src.length % 2 !== 0) {
            throw new Error("ERR wrong number of arguments for 'hset' command")
          }
          for (let i = 0; i < src.length; i += 2) entries.push([toStr(src[i]), toStr(src[i + 1])])
        }
      } else if (src && typeof src === "object") {
        for (const [f, v] of Object.entries(src)) entries.push([toStr(f), toStr(v)])
      } else {
        throw new Error("ERR wrong number of arguments for 'hset' command")
      }
    } else {
      if (rest.length % 2 !== 0) {
        throw new Error("ERR wrong number of arguments for 'hset' command")
      }
      for (let i = 0; i < rest.length; i += 2) {
        entries.push([toStr(rest[i]), toStr(rest[i + 1])])
      }
    }
    return entries
  }

  async hSet(key, ...rest) {
    if (!(await this._guard())) return 0
    const k = toStr(key)
    const entries = this._normalizeHashEntries(rest)
    if (!entries.length) return 0
    return this._tx(() => {
      this._engine.ensureType(this._db, k, "hash", true)
      let added = 0
      for (const [f, v] of entries) {
        const existed = this.stmts.hGet.get(this._db, k, f) !== undefined
        this.stmts.hUpsert.run(this._db, k, f, v)
        if (!existed) added++
      }
      return added
    })
  }

  async hmSet(key, ...rest) {
    await this.hSet(key, ...rest)
    return "OK"
  }

  async hSetNX(key, field, value) {
    if (!(await this._guard())) return false
    const k = toStr(key)
    const f = toStr(field)
    const v = toStr(value)
    return this._tx(() => {
      this._engine.ensureType(this._db, k, "hash", true)
      if (this.stmts.hGet.get(this._db, k, f) !== undefined) return false
      this.stmts.hUpsert.run(this._db, k, f, v)
      return true
    })
  }

  async hGet(key, field) {
    if (!(await this._guard())) return null
    const k = toStr(key)
    const meta = this._engine.ensureType(this._db, k, "hash", false)
    if (!meta) return null
    const row = this.stmts.hGet.get(this._db, k, toStr(field))
    return row ? row.v : null
  }

  async hStrLen(key, field) {
    const val = await this.hGet(key, field)
    return val === null ? 0 : Buffer.byteLength(val, "utf8")
  }

  async hmGet(key, ...fields) {
    if (!(await this._guard())) return []
    const k = toStr(key)
    const list = fields.flat().map(toStr)
    const meta = this._engine.ensureType(this._db, k, "hash", false)
    if (!meta) return list.map(() => null)
    return list.map(f => this.stmts.hGet.get(this._db, k, f)?.v ?? null)
  }

  async hGetAll(key) {
    if (!(await this._guard())) return Object.create(null)
    const k = toStr(key)
    const meta = this._engine.ensureType(this._db, k, "hash", false)
    const out = Object.create(null)
    if (!meta) return out
    for (const r of this.stmts.hGetAll.all(this._db, k)) {
      out[r.f] = r.v
    }
    return out
  }

  async hDel(key, ...fields) {
    if (!(await this._guard())) return 0
    const k = toStr(key)
    const list = fields.flat().map(toStr)
    if (!list.length) return 0
    return this._tx(() => {
      const meta = this._engine.ensureType(this._db, k, "hash", false)
      if (!meta) return 0
      let removed = 0
      for (const f of list) {
        removed += Number(this.stmts.hDel.run(this._db, k, f).changes)
      }
      if (removed > 0 && Number(this.stmts.hLen.get(this._db, k).c) === 0) {
        this.stmts.delKey.run(this._db, k)
      }
      return removed
    })
  }

  async hExists(key, field) {
    const val = await this.hGet(key, field)
    return val !== null
  }

  async hKeys(key) {
    if (!(await this._guard())) return []
    const k = toStr(key)
    const meta = this._engine.ensureType(this._db, k, "hash", false)
    if (!meta) return []
    return this.stmts.hKeys.all(this._db, k).map(r => r.f)
  }

  async hVals(key) {
    if (!(await this._guard())) return []
    const k = toStr(key)
    const meta = this._engine.ensureType(this._db, k, "hash", false)
    if (!meta) return []
    return this.stmts.hVals.all(this._db, k).map(r => r.v)
  }

  async hLen(key) {
    if (!(await this._guard())) return 0
    const k = toStr(key)
    const meta = this._engine.ensureType(this._db, k, "hash", false)
    if (!meta) return 0
    return Number(this.stmts.hLen.get(this._db, k).c)
  }

  async hIncrBy(key, field, increment) {
    if (!(await this._guard())) return 0
    const k = toStr(key)
    const f = toStr(field)
    const delta = parseStrictInt64(increment, true)
    return this._tx(() => {
      const meta = this._engine.ensureType(this._db, k, "hash", false)
      const row = meta ? this.stmts.hGet.get(this._db, k, f) : undefined
      const cur = row ? parseStrictInt64(row.v, false) : 0n
      const next = cur + delta
      if (next < INT64_MIN || next > INT64_MAX) {
        throw new Error("ERR increment or decrement would overflow")
      }
      if (!meta) this.stmts.upsertMeta.run(this._db, k, "hash", null)
      this.stmts.hUpsert.run(this._db, k, f, next.toString())
      return formatInt64Reply(next)
    })
  }

  async hIncrByFloat(key, field, increment) {
    if (!(await this._guard())) return "0"
    const k = toStr(key)
    const f = toStr(field)
    const delta = parseStrictFloat(increment, false)
    return this._tx(() => {
      const meta = this._engine.ensureType(this._db, k, "hash", false)
      const row = meta ? this.stmts.hGet.get(this._db, k, f) : undefined
      if (row && /\s/.test(row.v)) throw new Error("ERR hash value is not a float")
      const cur = row ? parseStrictFloat(row.v, false) : 0
      const next = cur + delta
      if (!Number.isFinite(next)) throw new Error("ERR increment would produce NaN or Infinity")
      const formatted = String(cleanScore(Number(next.toPrecision(17))))
      if (!meta) this.stmts.upsertMeta.run(this._db, k, "hash", null)
      this.stmts.hUpsert.run(this._db, k, f, formatted)
      return formatted
    })
  }

  async hRandField(key) {
    if (!(await this._guard())) return null
    const k = toStr(key)
    const meta = this._engine.ensureType(this._db, k, "hash", false)
    if (!meta) return null
    const rows = this.stmts.hKeys.all(this._db, k)
    if (!rows.length) return null
    return rows[Math.floor(Math.random() * rows.length)].f
  }

  async hRandFieldCount(key, count) {
    if (!(await this._guard())) return []
    const k = toStr(key)
    const n = parseStrictInt(count)
    const meta = this._engine.ensureType(this._db, k, "hash", false)
    if (!meta || n === 0) return []
    const fields = this.stmts.hKeys.all(this._db, k).map(r => r.f)
    if (!fields.length) return []
    if (n > 0) {
      for (let i = fields.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1))
        ;[fields[i], fields[j]] = [fields[j], fields[i]]
      }
      return fields.slice(0, n)
    }
    const out = []
    for (let i = 0; i < Math.abs(n); i++) {
      out.push(fields[Math.floor(Math.random() * fields.length)])
    }
    return out
  }

  async hRandFieldCountWithValues(key, count) {
    if (!(await this._guard())) return Object.create(null)
    const k = toStr(key)
    const n = parseStrictInt(count)
    const meta = this._engine.ensureType(this._db, k, "hash", false)
    const out = Object.create(null)
    if (!meta || n === 0) return out
    const rows = this.stmts.hGetAll.all(this._db, k)
    if (!rows.length) return out
    if (n > 0) {
      for (let i = rows.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1))
        ;[rows[i], rows[j]] = [rows[j], rows[i]]
      }
      for (const r of rows.slice(0, n)) out[r.f] = r.v
      return out
    }
    for (let i = 0; i < Math.abs(n); i++) {
      const r = rows[Math.floor(Math.random() * rows.length)]
      out[r.f] = r.v
    }
    return out
  }

  async hScan(key, cursor = 0, options = {}) {
    if (!(await this._guard())) return { cursor: 0, tuples: [] }
    const k = toStr(key)
    const meta = this._engine.ensureType(this._db, k, "hash", false)
    if (!meta) return { cursor: 0, tuples: [] }
    const offset = parsePositiveCount(cursor || 0)
    const re = globToRegExp(options?.MATCH ?? options?.match ?? "*")
    const count = Math.max(1, parsePositiveCount(options?.COUNT ?? options?.count ?? 10))
    const all = this.stmts.hGetAll
      .all(this._db, k)
      .filter(r => !re || re.test(r.f))
      .map(r => ({ field: r.f, value: r.v }))
    const tuples = all.slice(offset, offset + count)
    return { cursor: offset + count < all.length ? offset + count : 0, tuples }
  }

  async *hScanIterator(key, options = {}) {
    let cursor = 0
    do {
      const reply = await this.hScan(key, cursor, options)
      cursor = reply.cursor
      for (const t of reply.tuples) yield t
    } while (cursor !== 0)
  }

  _listPush(key, values, isLeft, onlyExisting = false) {
    const k = toStr(key)
    const items = values.flat().map(toStr)
    if (!items.length) return 0
    return this._tx(() => {
      const meta = this._engine.ensureType(this._db, k, "list", !onlyExisting)
      if (onlyExisting && !meta) return 0
      if (isLeft) {
        const minSeq = this.stmts.lMinSeq.get(this._db, k)?.s
        let cur = minSeq === null || minSeq === undefined ? 1 : Number(minSeq)
        for (const v of items) {
          cur -= 1
          this.stmts.lInsert.run(this._db, k, cur, v)
        }
      } else {
        const maxSeq = this.stmts.lMaxSeq.get(this._db, k)?.s
        let cur = maxSeq === null || maxSeq === undefined ? 0 : Number(maxSeq)
        for (const v of items) {
          cur += 1
          this.stmts.lInsert.run(this._db, k, cur, v)
        }
      }
      return Number(this.stmts.lLen.get(this._db, k).c)
    })
  }

  async lPush(key, ...values) {
    if (!(await this._guard())) return 0
    return this._listPush(key, values, true, false)
  }

  async rPush(key, ...values) {
    if (!(await this._guard())) return 0
    return this._listPush(key, values, false, false)
  }

  async lPushX(key, ...values) {
    if (!(await this._guard())) return 0
    return this._listPush(key, values, true, true)
  }

  async rPushX(key, ...values) {
    if (!(await this._guard())) return 0
    return this._listPush(key, values, false, true)
  }

  _listPopSync(key, isLeft, count) {
    const k = toStr(key)
    const hasCount = count !== undefined
    const n = hasCount ? parsePositiveCount(count) : 1
    return this._tx(() => {
      const meta = this._engine.ensureType(this._db, k, "list", false)
      if (!meta) return null
      if (n === 0) return []
      const rows = (isLeft ? this.stmts.lHeadN : this.stmts.lTailN).all(this._db, k, n)
      if (!rows.length) return null
      for (const r of rows) {
        this.stmts.lDelSeq.run(this._db, k, r.seq)
      }
      if (Number(this.stmts.lLen.get(this._db, k).c) === 0) {
        this.stmts.delKey.run(this._db, k)
      }
      const vals = rows.map(r => r.v)
      return hasCount ? vals : vals[0]
    })
  }

  async lPop(key, count) {
    if (!(await this._guard())) return null
    return this._listPopSync(key, true, count)
  }

  async lPopCount(key, count) {
    if (!(await this._guard())) return null
    return this._listPopSync(key, true, count)
  }

  async rPop(key, count) {
    if (!(await this._guard())) return null
    return this._listPopSync(key, false, count)
  }

  async rPopCount(key, count) {
    if (!(await this._guard())) return null
    return this._listPopSync(key, false, count)
  }

  async lLen(key) {
    if (!(await this._guard())) return 0
    const k = toStr(key)
    const meta = this._engine.ensureType(this._db, k, "list", false)
    if (!meta) return 0
    return Number(this.stmts.lLen.get(this._db, k).c)
  }

  async lRange(key, start, stop) {
    if (!(await this._guard())) return []
    const k = toStr(key)
    const meta = this._engine.ensureType(this._db, k, "list", false)
    if (!meta) return []
    const len = Number(this.stmts.lLen.get(this._db, k).c)
    const bounds = normalizeSliceBounds(len, start, stop)
    if (!bounds) return []
    const limit = bounds[1] - bounds[0] + 1
    return this.stmts.lSlice.all(this._db, k, limit, bounds[0]).map(r => r.v)
  }

  async lIndex(key, index) {
    if (!(await this._guard())) return null
    const k = toStr(key)
    const meta = this._engine.ensureType(this._db, k, "list", false)
    if (!meta) return null
    const len = Number(this.stmts.lLen.get(this._db, k).c)
    let idx = parseStrictInt(index)
    if (idx < 0) idx = len + idx
    if (idx < 0 || idx >= len) return null
    const rows = this.stmts.lSlice.all(this._db, k, 1, idx)
    return rows.length ? rows[0].v : null
  }

  async lSet(key, index, element) {
    if (!(await this._guard())) return "OK"
    const k = toStr(key)
    const v = toStr(element)
    return this._tx(() => {
      const meta = this._engine.ensureType(this._db, k, "list", false)
      if (!meta) throw new Error("ERR no such key")
      const len = Number(this.stmts.lLen.get(this._db, k).c)
      let idx = parseStrictInt(index)
      if (idx < 0) idx = len + idx
      if (idx < 0 || idx >= len) throw new Error("ERR index out of range")
      const target = this.stmts.lSlice.all(this._db, k, 1, idx)[0]
      this.stmts.lUpdSeq.run(v, this._db, k, target.seq)
      return "OK"
    })
  }

  async lTrim(key, start, stop) {
    if (!(await this._guard())) return "OK"
    const k = toStr(key)
    return this._tx(() => {
      const meta = this._engine.ensureType(this._db, k, "list", false)
      if (!meta) return "OK"
      const rows = this.stmts.lAll.all(this._db, k)
      const bounds = normalizeSliceBounds(rows.length, start, stop)
      if (!bounds) {
        this.stmts.delKey.run(this._db, k)
        return "OK"
      }
      const [s, e] = bounds
      for (let i = 0; i < rows.length; i++) {
        if (i < s || i > e) this.stmts.lDelSeq.run(this._db, k, rows[i].seq)
      }
      return "OK"
    })
  }

  async lRem(key, count, element) {
    if (!(await this._guard())) return 0
    const k = toStr(key)
    const cnt = parseStrictInt(count)
    const target = toStr(element)
    return this._tx(() => {
      const meta = this._engine.ensureType(this._db, k, "list", false)
      if (!meta) return 0
      const rows = this.stmts.lAll.all(this._db, k)
      if (cnt < 0) rows.reverse()
      const limit = cnt === 0 ? Infinity : Math.abs(cnt)
      let removed = 0
      for (const r of rows) {
        if (r.v === target) {
          this.stmts.lDelSeq.run(this._db, k, r.seq)
          removed++
          if (removed >= limit) break
        }
      }
      if (removed > 0 && Number(this.stmts.lLen.get(this._db, k).c) === 0) {
        this.stmts.delKey.run(this._db, k)
      }
      return removed
    })
  }

  async lInsert(key, position, pivot, element) {
    if (!(await this._guard())) return 0
    const k = toStr(key)
    const pos = toStr(position).toUpperCase()
    if (pos !== "BEFORE" && pos !== "AFTER") throw new Error("ERR syntax error")
    const piv = toStr(pivot)
    const elem = toStr(element)
    return this._tx(() => {
      const meta = this._engine.ensureType(this._db, k, "list", false)
      if (!meta) return 0
      const rows = this.stmts.lAll.all(this._db, k)
      const idx = rows.findIndex(r => r.v === piv)
      if (idx === -1) return -1
      const vals = rows.map(r => r.v)
      vals.splice(pos === "BEFORE" ? idx : idx + 1, 0, elem)
      for (const r of rows) this.stmts.lDelSeq.run(this._db, k, r.seq)
      for (let i = 0; i < vals.length; i++) {
        this.stmts.lInsert.run(this._db, k, i + 1, vals[i])
      }
      return vals.length
    })
  }

  _lPosInternal(key, element, options = {}, countArg = undefined) {
    const k = toStr(key)
    const target = toStr(element)
    const meta = this._engine.ensureType(this._db, k, "list", false)
    const hasCount = countArg !== undefined
    if (!meta) return hasCount ? [] : null
    let rank = options?.RANK !== undefined ? parseStrictInt(options.RANK) : 1
    if (rank === 0) throw new Error("ERR RANK can't be zero: use 1 to start from the first match")
    const maxLen = options?.MAXLEN !== undefined ? parsePositiveCount(options.MAXLEN) : 0
    const wantCount = hasCount ? parsePositiveCount(countArg) : 1

    const rows = this.stmts.lAll.all(this._db, k)
    const matches = []
    let seenMatches = 0
    let scanned = 0
    if (rank > 0) {
      for (let i = 0; i < rows.length; i++) {
        scanned++
        if (rows[i].v === target) {
          seenMatches++
          if (seenMatches >= rank) {
            matches.push(i)
            if (wantCount > 0 && matches.length >= wantCount) break
          }
        }
        if (maxLen > 0 && scanned >= maxLen) break
      }
    } else {
      const needRank = Math.abs(rank)
      for (let i = rows.length - 1; i >= 0; i--) {
        scanned++
        if (rows[i].v === target) {
          seenMatches++
          if (seenMatches >= needRank) {
            matches.push(i)
            if (wantCount > 0 && matches.length >= wantCount) break
          }
        }
        if (maxLen > 0 && scanned >= maxLen) break
      }
    }
    return hasCount ? matches : (matches[0] ?? null)
  }

  async lPos(key, element, options) {
    if (!(await this._guard())) return null
    return this._lPosInternal(key, element, options, undefined)
  }

  async lPosCount(key, element, count, options) {
    if (!(await this._guard())) return []
    return this._lPosInternal(key, element, options, count)
  }

  async lMove(srcKey, dstKey, srcDir, dstDir) {
    if (!(await this._guard())) return null
    const src = toStr(srcKey)
    const dst = toStr(dstKey)
    const sDir = toStr(srcDir).toUpperCase()
    const dDir = toStr(dstDir).toUpperCase()
    if ((sDir !== "LEFT" && sDir !== "RIGHT") || (dDir !== "LEFT" && dDir !== "RIGHT")) {
      throw new Error("ERR syntax error")
    }
    return this._tx(() => {
      const srcMeta = this._engine.ensureType(this._db, src, "list", false)
      this._engine.ensureType(this._db, dst, "list", false)
      if (!srcMeta) return null
      const val = this._listPopSync(src, sDir === "LEFT", undefined)
      if (val === null) return null
      this._listPush(dst, [val], dDir === "LEFT", false)
      return val
    })
  }

  async rPopLPush(srcKey, dstKey) {
    return this.lMove(srcKey, dstKey, "RIGHT", "LEFT")
  }

  async sAdd(key, ...members) {
    if (!(await this._guard())) return 0
    const k = toStr(key)
    const list = members.flat().map(toStr)
    if (!list.length) return 0
    return this._tx(() => {
      this._engine.ensureType(this._db, k, "set", true)
      let added = 0
      for (const m of list) {
        added += Number(this.stmts.sInsert.run(this._db, k, m).changes)
      }
      return added
    })
  }

  async sRem(key, ...members) {
    if (!(await this._guard())) return 0
    const k = toStr(key)
    const list = members.flat().map(toStr)
    if (!list.length) return 0
    return this._tx(() => {
      const meta = this._engine.ensureType(this._db, k, "set", false)
      if (!meta) return 0
      let removed = 0
      for (const m of list) {
        removed += Number(this.stmts.sDel.run(this._db, k, m).changes)
      }
      if (removed > 0 && Number(this.stmts.sCard.get(this._db, k).c) === 0) {
        this.stmts.delKey.run(this._db, k)
      }
      return removed
    })
  }

  _sMembersSync(key) {
    const k = toStr(key)
    const meta = this._engine.ensureType(this._db, k, "set", false)
    if (!meta) return []
    return this.stmts.sMembers.all(this._db, k).map(r => r.m)
  }

  async sMembers(key) {
    if (!(await this._guard())) return []
    return this._sMembersSync(key)
  }

  async sIsMember(key, member) {
    if (!(await this._guard())) return false
    const k = toStr(key)
    const meta = this._engine.ensureType(this._db, k, "set", false)
    if (!meta) return false
    return this.stmts.sHas.get(this._db, k, toStr(member)) !== undefined
  }

  async smIsMember(key, members) {
    if (!(await this._guard())) return []
    const k = toStr(key)
    const list = [members].flat().map(toStr)
    const meta = this._engine.ensureType(this._db, k, "set", false)
    if (!meta) return list.map(() => false)
    return list.map(m => this.stmts.sHas.get(this._db, k, m) !== undefined)
  }

  async sCard(key) {
    if (!(await this._guard())) return 0
    const k = toStr(key)
    const meta = this._engine.ensureType(this._db, k, "set", false)
    if (!meta) return 0
    return Number(this.stmts.sCard.get(this._db, k).c)
  }

  async sPop(key, count) {
    if (!(await this._guard())) return count !== undefined ? [] : null
    const k = toStr(key)
    const hasCount = count !== undefined
    const n = hasCount ? parsePositiveCount(count) : 1
    return this._tx(() => {
      const meta = this._engine.ensureType(this._db, k, "set", false)
      if (!meta) return hasCount ? [] : null
      if (n === 0) return []
      const members = this.stmts.sMembers.all(this._db, k).map(r => r.m)
      if (!members.length) return hasCount ? [] : null
      for (let i = members.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1))
        ;[members[i], members[j]] = [members[j], members[i]]
      }
      const picked = members.slice(0, n)
      for (const m of picked) this.stmts.sDel.run(this._db, k, m)
      if (Number(this.stmts.sCard.get(this._db, k).c) === 0) {
        this.stmts.delKey.run(this._db, k)
      }
      return hasCount ? picked : (picked[0] ?? null)
    })
  }

  async sPopCount(key, count) {
    return this.sPop(key, count)
  }

  async sRandMember(key, count) {
    if (!(await this._guard())) return count !== undefined ? [] : null
    const members = this._sMembersSync(key)
    if (count === undefined) {
      return members.length ? members[Math.floor(Math.random() * members.length)] : null
    }
    const n = parseStrictInt(count)
    if (n === 0 || !members.length) return []
    if (n > 0) {
      const copy = [...members]
      for (let i = copy.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1))
        ;[copy[i], copy[j]] = [copy[j], copy[i]]
      }
      return copy.slice(0, n)
    }
    const out = []
    for (let i = 0; i < Math.abs(n); i++) {
      out.push(members[Math.floor(Math.random() * members.length)])
    }
    return out
  }

  async sRandMemberCount(key, count) {
    return this.sRandMember(key, count)
  }

  async sMove(srcKey, dstKey, member) {
    if (!(await this._guard())) return false
    const src = toStr(srcKey)
    const dst = toStr(dstKey)
    const m = toStr(member)
    return this._tx(() => {
      const srcMeta = this._engine.ensureType(this._db, src, "set", false)
      this._engine.ensureType(this._db, dst, "set", false)
      if (!srcMeta || this.stmts.sHas.get(this._db, src, m) === undefined) return false
      if (src === dst) return true
      this.stmts.sDel.run(this._db, src, m)
      if (Number(this.stmts.sCard.get(this._db, src).c) === 0) {
        this.stmts.delKey.run(this._db, src)
      }
      this._engine.ensureType(this._db, dst, "set", true)
      this.stmts.sInsert.run(this._db, dst, m)
      return true
    })
  }

  _computeSetInter(keys) {
    if (!keys.length) return []
    const sets = keys.map(k => new Set(this._sMembersSync(k)))
    sets.sort((a, b) => a.size - b.size)
    if (sets[0].size === 0) return []
    return [...sets[0]].filter(m => sets.every(s => s.has(m)))
  }

  _computeSetUnion(keys) {
    const out = new Set()
    for (const k of keys) {
      for (const m of this._sMembersSync(k)) out.add(m)
    }
    return [...out]
  }

  _computeSetDiff(keys) {
    if (!keys.length) return []
    const base = new Set(this._sMembersSync(keys[0]))
    for (let i = 1; i < keys.length; i++) {
      for (const m of this._sMembersSync(keys[i])) base.delete(m)
    }
    return [...base]
  }

  _storeSetResult(dstKey, members) {
    const dst = toStr(dstKey)
    this.stmts.delKey.run(this._db, dst)
    if (!members.length) return 0
    this.stmts.upsertMeta.run(this._db, dst, "set", null)
    for (const m of members) this.stmts.sInsert.run(this._db, dst, m)
    return members.length
  }

  async sInter(...rawKeys) {
    if (!(await this._guard())) return []
    return this._computeSetInter(rawKeys.flat().map(toStr))
  }

  async sInterStore(destination, ...rawKeys) {
    if (!(await this._guard())) return 0
    const keys = rawKeys.flat().map(toStr)
    return this._tx(() => this._storeSetResult(destination, this._computeSetInter(keys)))
  }

  async sInterCard(rawKeys, options) {
    if (!(await this._guard())) return 0
    const keys = [rawKeys].flat().map(toStr)
    const limit =
      typeof options === "number"
        ? parsePositiveCount(options)
        : options?.LIMIT !== undefined
          ? parsePositiveCount(options.LIMIT)
          : 0
    const res = this._computeSetInter(keys)
    return limit > 0 ? Math.min(limit, res.length) : res.length
  }

  async sUnion(...rawKeys) {
    if (!(await this._guard())) return []
    return this._computeSetUnion(rawKeys.flat().map(toStr))
  }

  async sUnionStore(destination, ...rawKeys) {
    if (!(await this._guard())) return 0
    const keys = rawKeys.flat().map(toStr)
    return this._tx(() => this._storeSetResult(destination, this._computeSetUnion(keys)))
  }

  async sDiff(...rawKeys) {
    if (!(await this._guard())) return []
    return this._computeSetDiff(rawKeys.flat().map(toStr))
  }

  async sDiffStore(destination, ...rawKeys) {
    if (!(await this._guard())) return 0
    const keys = rawKeys.flat().map(toStr)
    return this._tx(() => this._storeSetResult(destination, this._computeSetDiff(keys)))
  }

  async sScan(key, cursor = 0, options = {}) {
    if (!(await this._guard())) return { cursor: 0, members: [] }
    const members = this._sMembersSync(key)
    const offset = parsePositiveCount(cursor || 0)
    const re = globToRegExp(options?.MATCH ?? options?.match ?? "*")
    const count = Math.max(1, parsePositiveCount(options?.COUNT ?? options?.count ?? 10))
    const filtered = members.filter(m => !re || re.test(m))
    return {
      cursor: offset + count < filtered.length ? offset + count : 0,
      members: filtered.slice(offset, offset + count),
    }
  }

  async *sScanIterator(key, options = {}) {
    let cursor = 0
    do {
      const reply = await this.sScan(key, cursor, options)
      cursor = reply.cursor
      for (const m of reply.members) yield m
    } while (cursor !== 0)
  }

  _normalizeZMembers(membersArg, extraArgs = []) {
    if (
      (typeof membersArg === "number" || typeof membersArg === "string") &&
      extraArgs.length >= 1
    ) {
      const allFlat = [membersArg, ...extraArgs]
      if (allFlat.length % 2 !== 0) {
        throw new Error("ERR syntax error")
      }
      const pairs = []
      for (let i = 0; i < allFlat.length; i += 2) {
        pairs.push({
          score: parseStrictFloat(allFlat[i]),
          value: toStr(allFlat[i + 1]),
        })
      }
      return { items: pairs, options: {} }
    }

    const list = Array.isArray(membersArg) ? membersArg : [membersArg]
    return {
      items: list.map(item => ({
        score: parseStrictFloat(item.score),
        value: toStr(item.value),
      })),
      options: extraArgs[0] || {},
    }
  }

  async zAdd(key, membersArg, ...rest) {
    if (!(await this._guard())) return 0
    const k = toStr(key)
    const { items, options } = this._normalizeZMembers(membersArg, rest)
    if (!items.length) return 0

    if (options?.NX && options?.XX) {
      throw new Error("ERR XX and NX options at the same time are not compatible")
    }
    if ((options?.NX && (options?.GT || options?.LT)) || (options?.GT && options?.LT)) {
      throw new Error("ERR GT, LT, and/or NX options at the same time are not compatible")
    }

    if (options?.INCR) {
      if (items.length !== 1) {
        throw new Error("ERR INCR option supports a single increment-element pair")
      }
      return this._zIncrBySync(k, items[0].score, items[0].value, options)
    }

    return this._tx(() => {
      const meta = this._engine.ensureType(this._db, k, "zset", !options?.XX)
      if (options?.XX && !meta) return 0
      let added = 0
      let changed = 0
      for (const { score, value } of items) {
        const sc = cleanScore(score)
        const existing = this.stmts.zGetScore.get(this._db, k, value)
        if (existing === undefined) {
          if (options?.XX) continue
          this.stmts.zUpsert.run(this._db, k, value, sc)
          added++
          changed++
        } else {
          if (options?.NX) continue
          const prev = Number(existing.score)
          if (options?.GT && !(sc > prev)) continue
          if (options?.LT && !(sc < prev)) continue
          if (sc !== prev) {
            this.stmts.zUpsert.run(this._db, k, value, sc)
            changed++
          }
        }
      }
      if (!options?.XX && Number(this.stmts.zCard.get(this._db, k).c) === 0) {
        this.stmts.delKey.run(this._db, k)
      }
      return options?.CH ? changed : added
    })
  }

  _zIncrBySync(k, increment, member, options = {}) {
    const m = toStr(member)
    const delta = parseStrictFloat(increment)
    return this._tx(() => {
      const meta = this._engine.ensureType(this._db, k, "zset", false)
      const row = meta ? this.stmts.zGetScore.get(this._db, k, m) : undefined
      if (row === undefined && options?.XX) return null
      if (row !== undefined && options?.NX) return null
      const prev = row ? Number(row.score) : 0
      const next = cleanScore(prev + delta)
      if (Number.isNaN(next)) throw new Error("ERR resulting score is not a number (NaN)")
      if (row !== undefined) {
        if (options?.GT && !(next > prev)) return null
        if (options?.LT && !(next < prev)) return null
      }
      if (!meta) this.stmts.upsertMeta.run(this._db, k, "zset", null)
      this.stmts.zUpsert.run(this._db, k, m, next)
      return next
    })
  }

  async zIncrBy(key, increment, member) {
    if (!(await this._guard())) return 0
    return this._zIncrBySync(toStr(key), increment, member)
  }

  _zScoreSync(key, member) {
    const k = toStr(key)
    const meta = this._engine.ensureType(this._db, k, "zset", false)
    if (!meta) return null
    const row = this.stmts.zGetScore.get(this._db, k, toStr(member))
    return row === undefined ? null : cleanScore(Number(row.score))
  }

  async zScore(key, member) {
    if (!(await this._guard())) return null
    return this._zScoreSync(key, member)
  }

  async zmScore(key, members) {
    if (!(await this._guard())) return []
    const list = [members].flat().map(toStr)
    return list.map(m => this._zScoreSync(key, m))
  }

  async zCard(key) {
    if (!(await this._guard())) return 0
    const k = toStr(key)
    const meta = this._engine.ensureType(this._db, k, "zset", false)
    if (!meta) return 0
    return Number(this.stmts.zCard.get(this._db, k).c)
  }

  async zRank(key, member) {
    if (!(await this._guard())) return null
    const k = toStr(key)
    const m = toStr(member)
    const meta = this._engine.ensureType(this._db, k, "zset", false)
    if (!meta) return null
    const row = this.stmts.zGetScore.get(this._db, k, m)
    if (row === undefined) return null
    const sc = cleanScore(Number(row.score))
    return Number(this.stmts.zRankAsc.get(this._db, k, sc, sc, m).c)
  }

  async zRevRank(key, member) {
    if (!(await this._guard())) return null
    const k = toStr(key)
    const m = toStr(member)
    const meta = this._engine.ensureType(this._db, k, "zset", false)
    if (!meta) return null
    const row = this.stmts.zGetScore.get(this._db, k, m)
    if (row === undefined) return null
    const sc = cleanScore(Number(row.score))
    return Number(this.stmts.zRankDesc.get(this._db, k, sc, sc, m).c)
  }

  _zRemSync(key, membersList) {
    const k = toStr(key)
    if (!membersList.length) return 0
    return this._tx(() => {
      const meta = this._engine.ensureType(this._db, k, "zset", false)
      if (!meta) return 0
      let removed = 0
      for (const m of membersList) {
        removed += Number(this.stmts.zDel.run(this._db, k, m).changes)
      }
      if (removed > 0 && Number(this.stmts.zCard.get(this._db, k).c) === 0) {
        this.stmts.delKey.run(this._db, k)
      }
      return removed
    })
  }

  async zRem(key, ...members) {
    if (!(await this._guard())) return 0
    return this._zRemSync(key, members.flat().map(toStr))
  }

  _zQuery(key, min, max, options = {}, withScores = false) {
    const k = toStr(key)
    const meta = this._engine.ensureType(this._db, k, "zset", false)
    if (!meta) return []
    const rev = Boolean(options?.REV)
    const by = options?.BY ? String(options.BY).toUpperCase() : ""

    let selected
    if (by === "SCORE") {
      const rows = (rev ? this.stmts.zAllDesc : this.stmts.zAllAsc).all(this._db, k)
      const lowB = parseScoreBound(rev ? max : min)
      const highB = parseScoreBound(rev ? min : max)
      selected = rows.filter(r => {
        const sc = Number(r.score)
        const okLow = lowB.exclusive ? sc > lowB.val : sc >= lowB.val
        const okHigh = highB.exclusive ? sc < highB.val : sc <= highB.val
        return okLow && okHigh
      })
      if (options?.LIMIT) {
        const off = parseStrictInt(options.LIMIT.offset ?? 0)
        const cnt = parseStrictInt(options.LIMIT.count ?? -1)
        if (off < 0) return []
        selected = cnt < 0 ? selected.slice(off) : selected.slice(off, off + cnt)
      }
    } else if (by === "LEX") {
      if (withScores) {
        throw new Error("ERR syntax error, WITHSCORES not supported in combination with BYLEX")
      }
      const rows = (rev ? this.stmts.zAllDesc : this.stmts.zAllAsc).all(this._db, k)
      const lowB = parseLexBound(rev ? max : min)
      const highB = parseLexBound(rev ? min : max)
      selected = rows.filter(r => matchLexBounds(r.m, lowB, highB))
      if (options?.LIMIT) {
        const off = parseStrictInt(options.LIMIT.offset ?? 0)
        const cnt = parseStrictInt(options.LIMIT.count ?? -1)
        if (off < 0) return []
        selected = cnt < 0 ? selected.slice(off) : selected.slice(off, off + cnt)
      }
    } else {
      const total = Number(this.stmts.zCard.get(this._db, k).c)
      const bounds = normalizeSliceBounds(total, min, max)
      if (!bounds) return []
      const limit = bounds[1] - bounds[0] + 1
      const stmt = rev ? this.stmts.zSliceDesc : this.stmts.zSliceAsc
      selected = stmt.all(this._db, k, limit, bounds[0])
    }

    return withScores
      ? selected.map(r => ({ value: r.m, score: cleanScore(Number(r.score)) }))
      : selected.map(r => r.m)
  }

  async zRange(key, min, max, options) {
    if (!(await this._guard())) return []
    return this._zQuery(key, min, max, options, false)
  }

  async zRangeWithScores(key, min, max, options) {
    if (!(await this._guard())) return []
    return this._zQuery(key, min, max, options, true)
  }

  async zRevRange(key, start, stop) {
    if (!(await this._guard())) return []
    return this._zQuery(key, start, stop, { REV: true }, false)
  }

  async zRevRangeWithScores(key, start, stop) {
    if (!(await this._guard())) return []
    return this._zQuery(key, start, stop, { REV: true }, true)
  }

  async zRangeByScore(key, min, max, options = {}) {
    if (!(await this._guard())) return []
    return this._zQuery(key, min, max, { ...options, BY: "SCORE", REV: false }, false)
  }

  async zRangeByScoreWithScores(key, min, max, options = {}) {
    if (!(await this._guard())) return []
    return this._zQuery(key, min, max, { ...options, BY: "SCORE", REV: false }, true)
  }

  async zRevRangeByScore(key, max, min, options = {}) {
    if (!(await this._guard())) return []
    return this._zQuery(key, max, min, { ...options, BY: "SCORE", REV: true }, false)
  }

  async zRevRangeByScoreWithScores(key, max, min, options = {}) {
    if (!(await this._guard())) return []
    return this._zQuery(key, max, min, { ...options, BY: "SCORE", REV: true }, true)
  }

  async zRangeByLex(key, min, max, options = {}) {
    if (!(await this._guard())) return []
    return this._zQuery(key, min, max, { ...options, BY: "LEX", REV: false }, false)
  }

  async zRevRangeByLex(key, max, min, options = {}) {
    if (!(await this._guard())) return []
    return this._zQuery(key, max, min, { ...options, BY: "LEX", REV: true }, false)
  }

  async zCount(key, min, max) {
    if (!(await this._guard())) return 0
    return this._zQuery(key, min, max, { BY: "SCORE" }, false).length
  }

  async zLexCount(key, min, max) {
    if (!(await this._guard())) return 0
    return this._zQuery(key, min, max, { BY: "LEX" }, false).length
  }

  async zRemRangeByRank(key, start, stop) {
    if (!(await this._guard())) return 0
    const members = this._zQuery(key, start, stop, {}, false)
    return members.length ? this._zRemSync(key, members) : 0
  }

  async zRemRangeByScore(key, min, max) {
    if (!(await this._guard())) return 0
    const members = this._zQuery(key, min, max, { BY: "SCORE" }, false)
    return members.length ? this._zRemSync(key, members) : 0
  }

  async zRemRangeByLex(key, min, max) {
    if (!(await this._guard())) return 0
    const members = this._zQuery(key, min, max, { BY: "LEX" }, false)
    return members.length ? this._zRemSync(key, members) : 0
  }

  _zPopSync(key, isMax, count) {
    const k = toStr(key)
    const hasCount = count !== undefined
    const n = hasCount ? parsePositiveCount(count) : 1
    return this._tx(() => {
      const meta = this._engine.ensureType(this._db, k, "zset", false)
      if (!meta) return hasCount ? [] : null
      if (n === 0) return []
      const rows = (isMax ? this.stmts.zTailN : this.stmts.zHeadN).all(this._db, k, n)
      if (!rows.length) return hasCount ? [] : null
      for (const r of rows) this.stmts.zDel.run(this._db, k, r.m)
      if (Number(this.stmts.zCard.get(this._db, k).c) === 0) {
        this.stmts.delKey.run(this._db, k)
      }
      const items = rows.map(r => ({ value: r.m, score: cleanScore(Number(r.score)) }))
      return hasCount ? items : items[0]
    })
  }

  async zPopMin(key, count) {
    if (!(await this._guard())) return count !== undefined ? [] : null
    return this._zPopSync(key, false, count)
  }

  async zPopMinCount(key, count) {
    return this.zPopMin(key, count)
  }

  async zPopMax(key, count) {
    if (!(await this._guard())) return count !== undefined ? [] : null
    return this._zPopSync(key, true, count)
  }

  async zPopMaxCount(key, count) {
    return this.zPopMax(key, count)
  }

  async zScan(key, cursor = 0, options = {}) {
    if (!(await this._guard())) return { cursor: 0, members: [] }
    const k = toStr(key)
    const meta = this._engine.ensureType(this._db, k, "zset", false)
    if (!meta) return { cursor: 0, members: [] }
    const offset = parsePositiveCount(cursor || 0)
    const re = globToRegExp(options?.MATCH ?? options?.match ?? "*")
    const count = Math.max(1, parsePositiveCount(options?.COUNT ?? options?.count ?? 10))
    const all = this.stmts.zAllAsc
      .all(this._db, k)
      .filter(r => !re || re.test(r.m))
      .map(r => ({ value: r.m, score: cleanScore(Number(r.score)) }))
    return {
      cursor: offset + count < all.length ? offset + count : 0,
      members: all.slice(offset, offset + count),
    }
  }

  async *zScanIterator(key, options = {}) {
    let cursor = 0
    do {
      const reply = await this.zScan(key, cursor, options)
      cursor = reply.cursor
      for (const m of reply.members) yield m
    } while (cursor !== 0)
  }

  pipeline() {
    return this.multi()
  }

  multi() {
    const rawClient = this
    const proxyClient = this._proxy ?? this
    const queue = []

    const executeBatch = async (returnErrorsInArray = false) => {
      while (rawClient._engine._multiLockPromise) {
        await rawClient._engine._multiLockPromise
      }
      if (rawClient._engine.closed) {
        if (rawClient._silentClose) return []
        throw new Error("ERR The client is closed")
      }
      if (!queue.length) return []

      for (const [methodName] of queue) {
        const fn = proxyClient[methodName]
        if (typeof fn !== "function") {
          throw new Error(
            `EXECABORT Transaction discarded because of previous errors: unknown command '${String(methodName)}'`,
          )
        }
      }

      let releaseLock
      rawClient._engine._multiLockPromise = new Promise(resolve => {
        releaseLock = resolve
      })
      let activeToken = Symbol("multi")
      rawClient._engine._activeMultiToken = activeToken
      const txProxy = createMultiStepView(rawClient, () => activeToken)

      const engine = rawClient._engine
      const depth = engine.txDepth
      const outerSp = `rk_multi_${depth}`
      const results = []
      let firstRuntimeErr = null
      let txOpened = false

      try {
        engine.db.exec(depth === 0 ? "BEGIN IMMEDIATE" : `SAVEPOINT ${outerSp}`)
        engine.txDepth++
        txOpened = true

        for (let i = 0; i < queue.length; i++) {
          const [methodName, args] = queue[i]
          const cmdSp = `rk_mcmd_${depth}_${i}`
          engine.db.exec(`SAVEPOINT ${cmdSp}`)
          engine.txDepth++
          try {
            const val = await txProxy[methodName](...args)
            engine.txDepth--
            engine.db.exec(`RELEASE ${cmdSp}`)
            results.push(val)
          } catch (cmdErr) {
            engine.txDepth--
            try {
              engine.db.exec(`ROLLBACK TO ${cmdSp}; RELEASE ${cmdSp}`)
            } catch {}
            firstRuntimeErr ??= cmdErr
            results.push(cmdErr instanceof Error ? cmdErr : new Error(String(cmdErr)))
          }
        }

        engine.txDepth--
        txOpened = false
        engine.db.exec(depth === 0 ? "COMMIT" : `RELEASE ${outerSp}`)
      } catch (fatalErr) {
        if (txOpened) {
          engine.txDepth--
          try {
            engine.db.exec(depth === 0 ? "ROLLBACK" : `ROLLBACK TO ${outerSp}; RELEASE ${outerSp}`)
          } catch {}
        }
        throw fatalErr
      } finally {
        queue.length = 0
        activeToken = null
        rawClient._engine._activeMultiToken = null
        rawClient._engine._multiLockPromise = null
        releaseLock()
      }

      if (!returnErrorsInArray && firstRuntimeErr) {
        throw firstRuntimeErr
      }
      return results
    }

    return new Proxy(
      {
        async exec(typedResults = false) {
          return executeBatch(Boolean(typedResults))
        },
        async execAsPipeline() {
          return executeBatch(false)
        },
        discard() {
          queue.length = 0
          return "OK"
        },
      },
      {
        get(target, prop, receiver) {
          if (prop in target || typeof prop === "symbol") {
            return Reflect.get(target, prop, receiver)
          }
          return (...args) => {
            queue.push([prop, args])
            return receiver
          }
        },
      },
    )
  }

  async publish(channel, message) {
    if (!(await this._guard())) return 0
    const ch = toStr(channel)
    const msg = toStr(message)
    const payload = { channel: ch, message: msg }
    const count =
      GLOBAL_PUBSUB_BUS.listenerCount(`ch:${ch}`) + GLOBAL_PUBSUB_BUS.listenerCount("pmessage")
    GLOBAL_PUBSUB_BUS.emit(`ch:${ch}`, msg, ch)
    GLOBAL_PUBSUB_BUS.emit("pmessage", payload)
    return count
  }

  async subscribe(channels, listener) {
    for (const rawCh of [channels].flat()) {
      const ch = toStr(rawCh)
      const prev = this._subs.get(ch)
      if (prev) GLOBAL_PUBSUB_BUS.off(`ch:${ch}`, prev)
      const handler = (msg, c) => listener(msg, c)
      this._subs.set(ch, handler)
      GLOBAL_PUBSUB_BUS.on(`ch:${ch}`, handler)
    }
  }

  async pSubscribe(patterns, listener) {
    for (const rawPat of [patterns].flat()) {
      const pat = toStr(rawPat)
      const prev = this._psubs.get(pat)
      if (prev) GLOBAL_PUBSUB_BUS.off("pmessage", prev)
      const re = globToRegExp(pat)
      const handler = ({ channel, message }) => {
        if (!re || re.test(channel)) listener(message, channel, pat)
      }
      this._psubs.set(pat, handler)
      GLOBAL_PUBSUB_BUS.on("pmessage", handler)
    }
  }

  async unsubscribe(channels) {
    const list = channels === undefined ? [...this._subs.keys()] : [channels].flat().map(toStr)
    for (const ch of list) {
      const h = this._subs.get(ch)
      if (h) {
        GLOBAL_PUBSUB_BUS.off(`ch:${ch}`, h)
        this._subs.delete(ch)
      }
    }
  }

  async pUnsubscribe(patterns) {
    const list = patterns === undefined ? [...this._psubs.keys()] : [patterns].flat().map(toStr)
    for (const pat of list) {
      const h = this._psubs.get(pat)
      if (h) {
        GLOBAL_PUBSUB_BUS.off("pmessage", h)
        this._psubs.delete(pat)
      }
    }
  }

  async _unsubscribeAll() {
    await this.unsubscribe()
    await this.pUnsubscribe()
  }

  async sendCommand(rawArgs, { rawResp = false } = {}) {
    if (!Array.isArray(rawArgs) || !rawArgs.length) {
      throw new Error("ERR empty command")
    }
    const cmd = toStr(rawArgs[0]).toUpperCase()
    const args = rawArgs.slice(1)
    const boolOut = v => (rawResp ? (v ? 1 : 0) : Boolean(v))
    const okOut = v => (rawResp && v === "OK" ? simple("OK") : v)
    const fmtFloatResp = sc => {
      if (sc === Infinity) return "+inf"
      if (sc === -Infinity) return "-inf"
      return String(sc)
    }
    const parseScanFlags = startIdx => {
      const opts = {}
      for (let i = startIdx; i < args.length; i += 2) {
        if (i + 1 >= args.length) throw new Error("ERR syntax error")
        const flag = toStr(args[i]).toUpperCase()
        if (flag === "MATCH") opts.MATCH = toStr(args[i + 1])
        else if (flag === "COUNT") opts.COUNT = parsePositiveCount(args[i + 1])
        else if (flag === "TYPE") opts.TYPE = toStr(args[i + 1])
        else throw new Error("ERR syntax error")
      }
      return opts
    }
    const requireArgs = min => {
      if (args.length < min) {
        throw new Error(`ERR wrong number of arguments for '${cmd.toLowerCase()}' command`)
      }
    }

    switch (cmd) {
      case "PING": {
        if (args.length > 1) {
          throw new Error("ERR wrong number of arguments for 'ping' command")
        }
        const res = await this.ping(args[0])
        return rawResp && args.length === 0 ? simple(res) : res
      }
      case "ECHO":
        requireArgs(1)
        return this.echo(args[0])
      case "SELECT":
        requireArgs(1)
        return okOut(await this.select(args[0]))
      case "SAVE":
      case "BGSAVE":
        return okOut(await this.save())
      case "FLUSHDB":
        return okOut(await this.flushDb())
      case "FLUSHALL":
        return okOut(await this.flushAll())
      case "DBSIZE":
        return this.dbSize()
      case "INFO":
        return this.info(args[0])
      case "TIME":
        return this.time()
      case "COMMAND":
        return []
      case "CONFIG": {
        requireArgs(1)
        const sub = toStr(args[0]).toUpperCase()
        if (sub === "GET") {
          requireArgs(2)
          const obj = await this.configGet(args[1])
          if (!rawResp) return obj
          const flat = []
          for (const [k, v] of Object.entries(obj)) flat.push(k, v)
          return flat
        }
        if (sub === "SET" || sub === "RESETSTAT" || sub === "REWRITE") {
          await this.configSet()
          return okOut("OK")
        }
        throw new Error(`ERR unknown subcommand '${sub}'. Try CONFIG HELP.`)
      }
      case "CLIENT": {
        requireArgs(1)
        const sub = toStr(args[0]).toUpperCase()
        if (sub === "SETNAME") {
          requireArgs(2)
          return okOut(await this.clientSetName(args[1]))
        }
        if (sub === "GETNAME") return this.clientGetName()
        if (sub === "ID") return this.clientId()
        if (sub === "SETINFO" || sub === "REPLY" || sub === "CACHING" || sub === "TRACKING") {
          return okOut("OK")
        }
        if (sub === "INFO" || sub === "LIST") {
          const line = `id=${this._clientId} addr=127.0.0.1:0 name=${this._clientName || ""} db=${this._db} cmd=client\n`
          return line
        }
        return okOut("OK")
      }
      case "QUIT":
        return okOut("OK")
      case "TYPE": {
        requireArgs(1)
        const t = await this.type(args[0])
        return rawResp ? simple(t) : t
      }
      case "GET":
        requireArgs(1)
        return this.get(args[0])
      case "SET": {
        requireArgs(2)
        if (!(await this._guard())) return okOut("OK")
        const extra = args.slice(2)
        const hasGet = extra.some(x => toStr(x).toUpperCase() === "GET")
        const res = this._setInternal(args[0], args[1], extra, true)
        return rawResp && !hasGet && res === "OK" ? simple("OK") : res
      }
      case "SETEX":
        requireArgs(3)
        return okOut(await this.setEx(args[0], args[1], args[2]))
      case "PSETEX":
        requireArgs(3)
        return okOut(await this.pSetEx(args[0], args[1], args[2]))
      case "SETNX":
        requireArgs(2)
        return boolOut(await this.setNX(args[0], args[1]))
      case "GETDEL":
        requireArgs(1)
        return this.getDel(args[0])
      case "GETSET":
        requireArgs(2)
        return this.getSet(args[0], args[1])
      case "GETEX": {
        requireArgs(1)
        const opts = {}
        for (let i = 1; i < args.length; i++) {
          const flag = toStr(args[i]).toUpperCase()
          if (flag === "PERSIST") opts.PERSIST = true
          else if (flag === "EX" || flag === "PX" || flag === "EXAT" || flag === "PXAT") {
            if (i + 1 >= args.length) throw new Error("ERR syntax error")
            opts[flag] = args[++i]
          } else {
            throw new Error("ERR syntax error")
          }
        }
        return this.getEx(args[0], opts)
      }
      case "MGET":
        requireArgs(1)
        return this.mGet(args)
      case "MSET":
        requireArgs(2)
        return okOut(await this.mSet(...args))
      case "MSETNX":
        requireArgs(2)
        return boolOut(await this.mSetNX(...args))
      case "INCR":
        requireArgs(1)
        return this.incr(args[0])
      case "INCRBY":
        requireArgs(2)
        return this.incrBy(args[0], args[1])
      case "INCRBYFLOAT":
        requireArgs(2)
        return this.incrByFloat(args[0], args[1])
      case "DECR":
        requireArgs(1)
        return this.decr(args[0])
      case "DECRBY":
        requireArgs(2)
        return this.decrBy(args[0], args[1])
      case "APPEND":
        requireArgs(2)
        return this.append(args[0], args[1])
      case "STRLEN":
        requireArgs(1)
        return this.strLen(args[0])
      case "GETRANGE":
      case "SUBSTR":
        requireArgs(3)
        return this.getRange(args[0], args[1], args[2])
      case "SETRANGE":
        requireArgs(3)
        return this.setRange(args[0], args[1], args[2])
      case "SETBIT":
        requireArgs(3)
        return this.setBit(args[0], args[1], args[2])
      case "GETBIT":
        requireArgs(2)
        return this.getBit(args[0], args[1])
      case "BITCOUNT":
        requireArgs(1)
        return args.length >= 3
          ? this.bitCount(args[0], { start: args[1], end: args[2] })
          : this.bitCount(args[0])
      case "DEL":
      case "UNLINK":
        requireArgs(1)
        return this.del(args)
      case "EXISTS":
        requireArgs(1)
        return this.exists(args)
      case "TOUCH":
        requireArgs(1)
        return this.touch(args)
      case "EXPIRE":
        requireArgs(2)
        return boolOut(await this.expire(args[0], parseStrictInt(args[1]), args[2]))
      case "PEXPIRE":
        requireArgs(2)
        return boolOut(await this.pExpire(args[0], parseStrictInt(args[1]), args[2]))
      case "EXPIREAT":
        requireArgs(2)
        return boolOut(await this.expireAt(args[0], parseStrictInt(args[1]), args[2]))
      case "PEXPIREAT":
        requireArgs(2)
        return boolOut(await this.pExpireAt(args[0], parseStrictInt(args[1]), args[2]))
      case "EXPIRETIME":
        requireArgs(1)
        return this.expireTime(args[0])
      case "PEXPIRETIME":
        requireArgs(1)
        return this.pExpireTime(args[0])
      case "PERSIST":
        requireArgs(1)
        return boolOut(await this.persist(args[0]))
      case "TTL":
        requireArgs(1)
        return this.ttl(args[0])
      case "PTTL":
        requireArgs(1)
        return this.pTTL(args[0])
      case "KEYS":
        requireArgs(1)
        return this.keys(args[0])
      case "RANDOMKEY":
        return this.randomKey()
      case "SCAN": {
        requireArgs(1)
        const opts = parseScanFlags(1)
        const reply = await this.scan(args[0], opts)
        return [String(reply.cursor), reply.keys]
      }
      case "COPY": {
        requireArgs(2)
        const opts = {}
        for (let i = 2; i < args.length; i++) {
          const flag = toStr(args[i]).toUpperCase()
          if (flag === "REPLACE") opts.REPLACE = true
          else if (flag === "DB") {
            if (i + 1 >= args.length) throw new Error("ERR syntax error")
            opts.DB = parseStrictInt(args[++i])
          } else throw new Error("ERR syntax error")
        }
        return boolOut(await this.copy(args[0], args[1], opts))
      }
      case "RENAME":
        requireArgs(2)
        return okOut(await this.rename(args[0], args[1]))
      case "RENAMENX":
        requireArgs(2)
        return boolOut(await this.renameNX(args[0], args[1]))
      case "HSET":
        requireArgs(3)
        return this.hSet(args[0], ...args.slice(1))
      case "HMSET":
        requireArgs(3)
        return okOut(await this.hmSet(args[0], ...args.slice(1)))
      case "HSETNX":
        requireArgs(3)
        return boolOut(await this.hSetNX(args[0], args[1], args[2]))
      case "HGET":
        requireArgs(2)
        return this.hGet(args[0], args[1])
      case "HSTRLEN":
        requireArgs(2)
        return this.hStrLen(args[0], args[1])
      case "HMGET":
        requireArgs(2)
        return this.hmGet(args[0], args.slice(1))
      case "HGETALL": {
        requireArgs(1)
        const obj = await this.hGetAll(args[0])
        if (!rawResp) return obj
        const flat = []
        for (const [f, v] of Object.entries(obj)) flat.push(f, v)
        return flat
      }
      case "HDEL":
        requireArgs(2)
        return this.hDel(args[0], args.slice(1))
      case "HEXISTS":
        requireArgs(2)
        return boolOut(await this.hExists(args[0], args[1]))
      case "HKEYS":
        requireArgs(1)
        return this.hKeys(args[0])
      case "HVALS":
        requireArgs(1)
        return this.hVals(args[0])
      case "HLEN":
        requireArgs(1)
        return this.hLen(args[0])
      case "HINCRBY":
        requireArgs(3)
        return this.hIncrBy(args[0], args[1], args[2])
      case "HINCRBYFLOAT":
        requireArgs(3)
        return this.hIncrByFloat(args[0], args[1], args[2])
      case "HRANDFIELD": {
        requireArgs(1)
        if (args.length === 1) return this.hRandField(args[0])
        const withVals = args[2] && toStr(args[2]).toUpperCase() === "WITHVALUES"
        if (!withVals) return this.hRandFieldCount(args[0], args[1])
        const obj = await this.hRandFieldCountWithValues(args[0], args[1])
        if (!rawResp) return obj
        const flat = []
        for (const [f, v] of Object.entries(obj)) flat.push(f, v)
        return flat
      }
      case "HSCAN": {
        requireArgs(2)
        const reply = await this.hScan(args[0], args[1], parseScanFlags(2))
        const flat = []
        for (const t of reply.tuples) flat.push(t.field, t.value)
        return [String(reply.cursor), flat]
      }
      case "LPUSH":
        requireArgs(2)
        return this.lPush(args[0], args.slice(1))
      case "RPUSH":
        requireArgs(2)
        return this.rPush(args[0], args.slice(1))
      case "LPUSHX":
        requireArgs(2)
        return this.lPushX(args[0], args.slice(1))
      case "RPUSHX":
        requireArgs(2)
        return this.rPushX(args[0], args.slice(1))
      case "LPOP":
        requireArgs(1)
        return this.lPop(args[0], args[1])
      case "RPOP":
        requireArgs(1)
        return this.rPop(args[0], args[1])
      case "LRANGE":
        requireArgs(3)
        return this.lRange(args[0], args[1], args[2])
      case "LLEN":
        requireArgs(1)
        return this.lLen(args[0])
      case "LINDEX":
        requireArgs(2)
        return this.lIndex(args[0], args[1])
      case "LSET":
        requireArgs(3)
        return okOut(await this.lSet(args[0], args[1], args[2]))
      case "LTRIM":
        requireArgs(3)
        return okOut(await this.lTrim(args[0], args[1], args[2]))
      case "LREM":
        requireArgs(3)
        return this.lRem(args[0], args[1], args[2])
      case "LINSERT":
        requireArgs(4)
        return this.lInsert(args[0], args[1], args[2], args[3])
      case "LPOS": {
        requireArgs(2)
        const opts = {}
        let countArg = undefined
        for (let i = 2; i < args.length; i += 2) {
          if (i + 1 >= args.length) throw new Error("ERR syntax error")
          const flag = toStr(args[i]).toUpperCase()
          if (flag === "RANK") opts.RANK = parseStrictInt(args[i + 1])
          else if (flag === "COUNT") countArg = parsePositiveCount(args[i + 1])
          else if (flag === "MAXLEN") opts.MAXLEN = parsePositiveCount(args[i + 1])
          else throw new Error("ERR syntax error")
        }
        return countArg !== undefined
          ? this.lPosCount(args[0], args[1], countArg, opts)
          : this.lPos(args[0], args[1], opts)
      }
      case "LMOVE":
        requireArgs(4)
        return this.lMove(args[0], args[1], args[2], args[3])
      case "RPOPLPUSH":
        requireArgs(2)
        return this.rPopLPush(args[0], args[1])
      case "SADD":
        requireArgs(2)
        return this.sAdd(args[0], args.slice(1))
      case "SREM":
        requireArgs(2)
        return this.sRem(args[0], args.slice(1))
      case "SMEMBERS":
        requireArgs(1)
        return this.sMembers(args[0])
      case "SISMEMBER":
        requireArgs(2)
        return boolOut(await this.sIsMember(args[0], args[1]))
      case "SMISMEMBER": {
        requireArgs(2)
        const res = await this.smIsMember(args[0], args.slice(1))
        return rawResp ? res.map(v => (v ? 1 : 0)) : res
      }
      case "SCARD":
        requireArgs(1)
        return this.sCard(args[0])
      case "SPOP":
        requireArgs(1)
        return this.sPop(args[0], args[1])
      case "SRANDMEMBER":
        requireArgs(1)
        return this.sRandMember(args[0], args[1])
      case "SMOVE":
        requireArgs(3)
        return boolOut(await this.sMove(args[0], args[1], args[2]))
      case "SINTER":
        requireArgs(1)
        return this.sInter(args)
      case "SINTERSTORE":
        requireArgs(2)
        return this.sInterStore(args[0], args.slice(1))
      case "SINTERCARD": {
        requireArgs(2)
        const numKeys = parsePositiveCount(args[0])
        if (numKeys <= 0 || args.length < 1 + numKeys) throw new Error("ERR syntax error")
        const keys = args.slice(1, 1 + numKeys)
        let limit = 0
        if (args.length > 1 + numKeys) {
          if (toStr(args[1 + numKeys]).toUpperCase() !== "LIMIT" || args.length !== 3 + numKeys) {
            throw new Error("ERR syntax error")
          }
          limit = parsePositiveCount(args[2 + numKeys])
        }
        return this.sInterCard(keys, { LIMIT: limit })
      }
      case "SUNION":
        requireArgs(1)
        return this.sUnion(args)
      case "SUNIONSTORE":
        requireArgs(2)
        return this.sUnionStore(args[0], args.slice(1))
      case "SDIFF":
        requireArgs(1)
        return this.sDiff(args)
      case "SDIFFSTORE":
        requireArgs(2)
        return this.sDiffStore(args[0], args.slice(1))
      case "SSCAN": {
        requireArgs(2)
        const reply = await this.sScan(args[0], args[1], parseScanFlags(2))
        return [String(reply.cursor), reply.members]
      }
      case "ZADD": {
        requireArgs(3)
        const opts = {}
        let idx = 1
        while (idx < args.length) {
          const flag = toStr(args[idx]).toUpperCase()
          if (["NX", "XX", "GT", "LT", "CH", "INCR"].includes(flag)) {
            opts[flag] = true
            idx++
          } else {
            break
          }
        }
        if (idx >= args.length || (args.length - idx) % 2 !== 0) {
          throw new Error("ERR syntax error")
        }
        const members = []
        for (; idx + 1 < args.length; idx += 2) {
          members.push({ score: parseStrictFloat(args[idx]), value: toStr(args[idx + 1]) })
        }
        const res = await this.zAdd(args[0], members, opts)
        if (res === null) return null
        return rawResp && opts.INCR ? fmtFloatResp(res) : res
      }
      case "ZREM":
        requireArgs(2)
        return this.zRem(args[0], args.slice(1))
      case "ZSCORE": {
        requireArgs(2)
        const sc = await this.zScore(args[0], args[1])
        return sc === null ? null : rawResp ? fmtFloatResp(sc) : sc
      }
      case "ZMSCORE": {
        requireArgs(2)
        const scores = await this.zmScore(args[0], args.slice(1))
        return rawResp ? scores.map(s => (s === null ? null : fmtFloatResp(s))) : scores
      }
      case "ZINCRBY": {
        requireArgs(3)
        const sc = await this.zIncrBy(args[0], args[1], args[2])
        return rawResp ? fmtFloatResp(sc) : sc
      }
      case "ZCARD":
        requireArgs(1)
        return this.zCard(args[0])
      case "ZCOUNT":
        requireArgs(3)
        return this.zCount(args[0], args[1], args[2])
      case "ZLEXCOUNT":
        requireArgs(3)
        return this.zLexCount(args[0], args[1], args[2])
      case "ZRANK":
        requireArgs(2)
        return this.zRank(args[0], args[1])
      case "ZREVRANK":
        requireArgs(2)
        return this.zRevRank(args[0], args[1])
      case "ZREMRANGEBYRANK":
        requireArgs(3)
        return this.zRemRangeByRank(args[0], args[1], args[2])
      case "ZREMRANGEBYSCORE":
        requireArgs(3)
        return this.zRemRangeByScore(args[0], args[1], args[2])
      case "ZREMRANGEBYLEX":
        requireArgs(3)
        return this.zRemRangeByLex(args[0], args[1], args[2])
      case "ZPOPMIN":
      case "ZPOPMAX": {
        requireArgs(1)
        const isMax = cmd === "ZPOPMAX"
        const hasCount = args[1] !== undefined
        const popped = isMax
          ? await this.zPopMax(args[0], args[1])
          : await this.zPopMin(args[0], args[1])
        if (!rawResp) return popped
        if (popped === null) return []
        const list = hasCount ? popped : [popped]
        const flat = []
        for (const it of list) flat.push(it.value, fmtFloatResp(it.score))
        return flat
      }
      case "ZSCAN": {
        requireArgs(2)
        const reply = await this.zScan(args[0], args[1], parseScanFlags(2))
        const flat = []
        for (const m of reply.members) flat.push(m.value, fmtFloatResp(m.score))
        return [String(reply.cursor), flat]
      }
      case "ZRANGE":
      case "ZREVRANGE":
      case "ZRANGEBYSCORE":
      case "ZREVRANGEBYSCORE":
      case "ZRANGEBYLEX":
      case "ZREVRANGEBYLEX": {
        requireArgs(3)
        const opts = {}
        if (cmd === "ZREVRANGE" || cmd === "ZREVRANGEBYSCORE" || cmd === "ZREVRANGEBYLEX") {
          opts.REV = true
        }
        if (cmd === "ZRANGEBYSCORE" || cmd === "ZREVRANGEBYSCORE") opts.BY = "SCORE"
        if (cmd === "ZRANGEBYLEX" || cmd === "ZREVRANGEBYLEX") opts.BY = "LEX"
        let withScores = false
        for (let i = 3; i < args.length; i++) {
          const flag = toStr(args[i]).toUpperCase()
          if (flag === "WITHSCORES") withScores = true
          else if (flag === "REV") opts.REV = true
          else if (flag === "BYSCORE") opts.BY = "SCORE"
          else if (flag === "BYLEX") opts.BY = "LEX"
          else if (flag === "LIMIT") {
            if (i + 2 >= args.length) throw new Error("ERR syntax error")
            opts.LIMIT = { offset: parseStrictInt(args[++i]), count: parseStrictInt(args[++i]) }
          } else {
            throw new Error("ERR syntax error")
          }
        }
        if (!withScores) return this.zRange(args[0], args[1], args[2], opts)
        const items = await this.zRangeWithScores(args[0], args[1], args[2], opts)
        if (!rawResp) return items
        const flat = []
        for (const it of items) flat.push(it.value, fmtFloatResp(it.score))
        return flat
      }
      case "PUBLISH":
        requireArgs(2)
        return this.publish(args[0], args[1])
      default:
        throw new Error(`ERR unknown command '${cmd}'`)
    }
  }
}

const PROTO_METHOD_MAP = new Map()
for (const name of Object.getOwnPropertyNames(SqliteRedisClient.prototype)) {
  if (name !== "constructor" && !name.startsWith("_")) {
    PROTO_METHOD_MAP.set(name.toLowerCase(), name)
  }
}

function createMultiStepView(rawClient, getToken) {
  const view = new Proxy(rawClient, {
    get(target, prop) {
      if (prop === "_multiToken") return getToken()
      if (prop === "constructor") return target.constructor
      if (typeof prop === "string") {
        if (prop in target) {
          const val = target[prop]
          return typeof val === "function" ? val.bind(view) : val
        }
        const canonical = PROTO_METHOD_MAP.get(prop.toLowerCase())
        if (canonical) {
          return target[canonical].bind(view)
        }
      }
      const val = Reflect.get(target, prop, target)
      return typeof val === "function" ? val.bind(view) : val
    },
    set(target, prop, value) {
      if (prop !== "_multiToken") target[prop] = value
      return true
    },
  })
  return view
}

export function wrapClientProxy(client) {
  const proxy = new Proxy(client, {
    get(target, prop) {
      if (prop === "constructor") return target.constructor
      if (typeof prop === "string") {
        if (prop in target) {
          const val = target[prop]
          return typeof val === "function" ? val.bind(target) : val
        }
        const canonical = PROTO_METHOD_MAP.get(prop.toLowerCase())
        if (canonical) {
          return target[canonical].bind(target)
        }
      }
      const val = Reflect.get(target, prop, target)
      return typeof val === "function" ? val.bind(target) : val
    },
    set(target, prop, value) {
      target[prop] = value
      return true
    },
  })
  client._proxy = proxy
  return proxy
}

function formatRespError(err) {
  const msg = String(err?.message || err).replace(/[\r\n]+/g, " ")
  if (
    msg.startsWith("WRONGTYPE") ||
    msg.startsWith("ERR") ||
    msg.startsWith("EXECABORT") ||
    msg.startsWith("NOAUTH") ||
    msg.startsWith("WRONGPASS") ||
    msg.startsWith("NOPROTO")
  ) {
    return `-${msg}\r\n`
  }
  return `-ERR ${msg}\r\n`
}

function encodeResp2(val) {
  if (val === null || val === undefined) return "$-1\r\n"
  if (val instanceof RespSimpleString) return `+${val.text}\r\n`
  if (val instanceof Error) return formatRespError(val)
  if (typeof val === "number") return `:${Math.trunc(val)}\r\n`
  if (typeof val === "boolean") return `:${val ? 1 : 0}\r\n`
  if (typeof val === "string") {
    const len = Buffer.byteLength(val, "utf8")
    return `$${len}\r\n${val}\r\n`
  }
  if (Array.isArray(val)) {
    let out = `*${val.length}\r\n`
    for (const item of val) out += encodeResp2(item)
    return out
  }
  return encodeResp2(String(val))
}

function splitInlineArgs(line) {
  const args = []
  let i = 0
  const n = line.length
  while (i < n) {
    while (i < n && /\s/.test(line[i])) i++
    if (i >= n) break
    let current = ""
    let inQuotes = false
    let inSingleQuotes = false
    while (i < n) {
      const ch = line[i]
      if (inQuotes) {
        if (ch === "\\") {
          if (i + 1 >= n) throw new Error("Protocol error: unbalanced quotes in request")
          const next = line[++i]
          if (next === "n") current += "\n"
          else if (next === "r") current += "\r"
          else if (next === "t") current += "\t"
          else if (next === "x" && i + 2 < n && /^[0-9a-fA-F]{2}$/.test(line.slice(i + 1, i + 3))) {
            current += String.fromCharCode(parseInt(line.slice(i + 1, i + 3), 16))
            i += 2
          } else current += next
        } else if (ch === '"') {
          inQuotes = false
          if (i + 1 < n && !/\s/.test(line[i + 1])) {
            throw new Error("Protocol error: unbalanced quotes in request")
          }
        } else {
          current += ch
        }
        i++
      } else if (inSingleQuotes) {
        if (ch === "\\" && i + 1 < n && line[i + 1] === "'") {
          current += "'"
          i += 2
        } else if (ch === "'") {
          inSingleQuotes = false
          if (i + 1 < n && !/\s/.test(line[i + 1])) {
            throw new Error("Protocol error: unbalanced quotes in request")
          }
          i++
        } else {
          current += ch
          i++
        }
      } else {
        if (/\s/.test(ch)) break
        if (ch === '"' && current.length === 0) {
          inQuotes = true
          i++
        } else if (ch === "'" && current.length === 0) {
          inSingleQuotes = true
          i++
        } else {
          current += ch
          i++
        }
      }
    }
    if (inQuotes || inSingleQuotes) {
      throw new Error("Protocol error: unbalanced quotes in request")
    }
    args.push(current)
  }
  return args
}

export function parseOneResp2Frame(buf, offset = 0) {
  if (offset >= buf.length) return null
  const nl = buf.indexOf(0x0a, offset)
  if (nl === -1) return null
  const lineEnd = nl > offset && buf[nl - 1] === 0x0d ? nl - 1 : nl
  const firstByte = buf[offset]

  if (firstByte !== 0x2a) {
    const line = buf.subarray(offset, lineEnd).toString("utf8")
    if (!line.trim()) return { args: [], nextOffset: nl + 1 }
    return { args: splitInlineArgs(line), nextOffset: nl + 1 }
  }

  const countStr = buf.subarray(offset + 1, lineEnd).toString("ascii")
  if (!/^-?\d+$/.test(countStr)) {
    throw new Error("Protocol error: invalid multibulk length")
  }
  const count = Number(countStr)
  if (!Number.isInteger(count) || count > MAX_RESP_MULTIBULK) {
    throw new Error("Protocol error: invalid multibulk length")
  }
  if (count <= 0) {
    return { args: [], nextOffset: nl + 1 }
  }

  let pos = nl + 1
  const args = new Array(count)
  for (let i = 0; i < count; i++) {
    if (pos >= buf.length) return null
    if (buf[pos] !== 0x24) {
      throw new Error(`Protocol error: expected '$', got '${String.fromCharCode(buf[pos])}'`)
    }
    const bnl = buf.indexOf(0x0a, pos)
    if (bnl === -1) return null
    const bLineEnd = bnl > pos && buf[bnl - 1] === 0x0d ? bnl - 1 : bnl
    const lenStr = buf.subarray(pos + 1, bLineEnd).toString("ascii")
    if (!/^-?\d+$/.test(lenStr)) {
      throw new Error("Protocol error: invalid bulk length")
    }
    const byteLen = Number(lenStr)
    if (!Number.isInteger(byteLen) || byteLen < 0 || byteLen > MAX_RESP_BUFFER_BYTES) {
      throw new Error("Protocol error: invalid bulk length")
    }
    const dataStart = bnl + 1
    const dataEnd = dataStart + byteLen
    if (dataEnd + 2 > buf.length) return null
    if (buf[dataEnd] !== 0x0d || buf[dataEnd + 1] !== 0x0a) {
      throw new Error("Protocol error: invalid bulk string trailer")
    }
    args[i] = buf.subarray(dataStart, dataEnd).toString("utf8")
    pos = dataEnd + 2
  }
  return { args, nextOffset: pos }
}

function verifyPasswordConstantTime(expected, supplied) {
  const a = Buffer.from(String(expected), "utf8")
  const b = Buffer.from(String(supplied ?? ""), "utf8")
  if (a.length !== b.length) return false
  return crypto.timingSafeEqual(a, b)
}

function startResp2Server(engine, { host = "127.0.0.1", port = 6379, password = "", db = 0 } = {}) {
  const expectedPass =
    password !== null && password !== undefined && password !== "" ? String(password) : ""
  return new Promise((resolve, reject) => {
    const server = net.createServer(socket => {
      engine.connectionsReceived++
      engine.activeConnections++
      const session = new SqliteRedisClient(engine, { database: db, ownsEngine: false })
      let authed = !expectedPass
      let rxBuf = Buffer.alloc(0)
      let chain = Promise.resolve()
      let txQueue = null
      let txAborted = false

      socket.on("data", chunk => {
        if (rxBuf.length + chunk.length > MAX_RESP_BUFFER_BYTES) {
          socket.write("-ERR Protocol error: query buffer length exceeded\r\n")
          socket.destroy()
          rxBuf = Buffer.alloc(0)
          return
        }
        rxBuf = rxBuf.length ? Buffer.concat([rxBuf, chunk]) : chunk
        let offset = 0
        while (offset < rxBuf.length) {
          let frame
          try {
            frame = parseOneResp2Frame(rxBuf, offset)
          } catch (err) {
            socket.write(formatRespError(err))
            rxBuf = Buffer.alloc(0)
            offset = 0
            socket.destroy()
            return
          }
          if (!frame) break
          offset = frame.nextOffset
          if (!frame.args.length) continue

          const args = frame.args
          chain = chain.then(async () => {
            if (socket.destroyed) return
            const cmdUpper = args[0].toUpperCase()
            try {
              if (cmdUpper === "AUTH") {
                const pass = args.length > 2 ? args[2] : args[1]
                if (expectedPass && !verifyPasswordConstantTime(expectedPass, pass)) {
                  socket.write("-WRONGPASS invalid username-password pair or user is disabled.\r\n")
                  return
                }
                authed = true
                socket.write("+OK\r\n")
                return
              }
              if (cmdUpper === "HELLO") {
                const protoVer = args[1] ? Number(args[1]) : 2
                if (protoVer && protoVer !== 2) {
                  socket.write("-NOPROTO sorry this protocol version is not supported\r\n")
                  return
                }
                if (!authed) {
                  socket.write(
                    "-NOAUTH HELLO must be called with the client already authenticated\r\n",
                  )
                  return
                }
                const helloReply = [
                  "server",
                  "redis",
                  "version",
                  "7.2.0-node-sqlite",
                  "proto",
                  2,
                  "id",
                  session._clientId,
                  "mode",
                  "standalone",
                  "role",
                  "master",
                  "modules",
                  [],
                ]
                socket.write(encodeResp2(helloReply))
                return
              }
              if (!authed) {
                if (cmdUpper === "QUIT") {
                  socket.write("+OK\r\n")
                  socket.end()
                  return
                }
                socket.write("-NOAUTH Authentication required.\r\n")
                return
              }

              if (cmdUpper === "MULTI") {
                if (txQueue !== null) {
                  socket.write("-ERR MULTI calls can not be nested\r\n")
                  return
                }
                txQueue = []
                txAborted = false
                socket.write("+OK\r\n")
                return
              }
              if (cmdUpper === "DISCARD") {
                if (txQueue === null) {
                  socket.write("-ERR DISCARD without MULTI\r\n")
                  return
                }
                txQueue = null
                txAborted = false
                socket.write("+OK\r\n")
                return
              }
              if (cmdUpper === "WATCH" || cmdUpper === "UNWATCH") {
                socket.write("+OK\r\n")
                return
              }
              if (cmdUpper === "EXEC") {
                if (txQueue === null) {
                  socket.write("-ERR EXEC without MULTI\r\n")
                  return
                }
                const queued = txQueue
                const wasAborted = txAborted
                txQueue = null
                txAborted = false
                if (wasAborted) {
                  socket.write("-EXECABORT Transaction discarded because of previous errors.\r\n")
                  return
                }
                while (engine._multiLockPromise) await engine._multiLockPromise
                let releaseLock
                engine._multiLockPromise = new Promise(r => {
                  releaseLock = r
                })
                const token = Symbol("tcp_multi")
                engine._activeMultiToken = token
                session._multiToken = token
                const depth = engine.txDepth
                const outerSp = `rk_tcp_multi_${depth}`
                const replies = []
                let txOpened = false
                try {
                  engine.db.exec(depth === 0 ? "BEGIN IMMEDIATE" : `SAVEPOINT ${outerSp}`)
                  engine.txDepth++
                  txOpened = true
                  for (let i = 0; i < queued.length; i++) {
                    const sp = `rk_tcp_cmd_${depth}_${i}`
                    engine.db.exec(`SAVEPOINT ${sp}`)
                    engine.txDepth++
                    try {
                      const r = await session.sendCommand(queued[i], { rawResp: true })
                      engine.txDepth--
                      engine.db.exec(`RELEASE ${sp}`)
                      replies.push(r)
                    } catch (cmdErr) {
                      engine.txDepth--
                      try {
                        engine.db.exec(`ROLLBACK TO ${sp}; RELEASE ${sp}`)
                      } catch {}
                      replies.push(cmdErr instanceof Error ? cmdErr : new Error(String(cmdErr)))
                    }
                  }
                  engine.txDepth--
                  txOpened = false
                  engine.db.exec(depth === 0 ? "COMMIT" : `RELEASE ${outerSp}`)
                } catch (fatalErr) {
                  if (txOpened) {
                    engine.txDepth--
                    try {
                      engine.db.exec(
                        depth === 0 ? "ROLLBACK" : `ROLLBACK TO ${outerSp}; RELEASE ${outerSp}`,
                      )
                    } catch {}
                  }
                  throw fatalErr
                } finally {
                  session._multiToken = null
                  engine._activeMultiToken = null
                  engine._multiLockPromise = null
                  releaseLock()
                }
                socket.write(encodeResp2(replies))
                return
              }

              if (txQueue !== null) {
                if (cmdUpper === "QUIT") {
                  txQueue = null
                  txAborted = false
                  socket.write("+OK\r\n")
                  socket.end()
                  return
                }
                txQueue.push(args)
                socket.write("+QUEUED\r\n")
                return
              }

              const res = await session.sendCommand(args, { rawResp: true })
              socket.write(encodeResp2(res))
              if (cmdUpper === "QUIT") socket.end()
            } catch (err) {
              if (txQueue !== null) txAborted = true
              socket.write(formatRespError(err))
            }
          })
        }
        if (offset > 0) {
          rxBuf = offset === rxBuf.length ? Buffer.alloc(0) : Buffer.from(rxBuf.subarray(offset))
        }
      })

      socket.on("close", () => {
        engine.activeConnections = Math.max(1, engine.activeConnections - 1)
        session._unsubscribeAll().catch(() => {})
      })
      socket.on("error", () => {})
    })

    server.once("error", reject)
    server.listen(port, host, () => {
      server.off("error", reject)
      server.unref?.()
      resolve(server)
    })
  })
}

export async function createSqliteRedisClient(options = {}) {
  const SqliteDB = await resolveSqliteConstructor(options.SqliteDatabase)
  const filePath =
    options.file ?? options.sqlitePath ?? path.resolve(process.cwd(), "data", "redis.sqlite")
  const engine = new SqliteRedisEngine(SqliteDB, filePath, { onWarn: options.onWarn })
  const client = wrapClientProxy(
    new SqliteRedisClient(engine, {
      ...options,
      database: options.database ?? options.db ?? 0,
      ownsEngine: true,
    }),
  )
  if (options.listen) {
    const listenHost = options.socket?.host ?? options.host ?? "127.0.0.1"
    const listenPort = Number(options.socket?.port ?? options.port ?? 6379)
    try {
      client.tcpServer = await startResp2Server(engine, {
        host: listenHost,
        port: listenPort,
        password: options.password ?? "",
        db: options.database ?? options.db ?? 0,
      })
    } catch (err) {
      if (options.ignoreListenConflict && err?.code === "EADDRINUSE") {
        options.onWarn?.(
          `本地 RESP2 兼容端口 ${listenHost}:${listenPort} 已被占用（可能外部 Redis 仍在运行），已跳过 TCP 监听并继续使用内置 SQLite 缓存`,
        )
      } else {
        engine.close()
        throw err
      }
    }
  }
  return client
}
