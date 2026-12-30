"use strict"

const EventEmitter = require("node:events")
const fs = require("node:fs")
const Module = require("node:module")
const path = require("node:path")
const { pathToFileURL } = require("node:url")

const OPEN_READONLY = 0x01
const OPEN_READWRITE = 0x02
const OPEN_CREATE = 0x04
const OPEN_DELETEONCLOSE = 0x08
const OPEN_EXCLUSIVE = 0x10
const OPEN_AUTOPROXY = 0x20
const OPEN_URI = 0x40
const OPEN_MEMORY = 0x80
const OPEN_MAIN_DB = 0x0100
const OPEN_TEMP_DB = 0x0200
const OPEN_TRANSIENT_DB = 0x0400
const OPEN_MAIN_JOURNAL = 0x0800
const OPEN_TEMP_JOURNAL = 0x1000
const OPEN_SUBJOURNAL = 0x2000
const OPEN_SUPER_JOURNAL = 0x4000
const OPEN_NOMUTEX = 0x8000
const OPEN_FULLMUTEX = 0x010000
const OPEN_SHAREDCACHE = 0x020000
const OPEN_PRIVATECACHE = 0x040000
const OPEN_WAL = 0x080000
const OPEN_NOFOLLOW = 0x01000000
const OPEN_PRIVATE = 0x04000000

const SQLITE_CODES = {
  OK: 0,
  ERROR: 1,
  INTERNAL: 2,
  PERM: 3,
  ABORT: 4,
  BUSY: 5,
  LOCKED: 6,
  NOMEM: 7,
  READONLY: 8,
  INTERRUPT: 9,
  IOERR: 10,
  CORRUPT: 11,
  NOTFOUND: 12,
  FULL: 13,
  CANTOPEN: 14,
  PROTOCOL: 15,
  EMPTY: 16,
  SCHEMA: 17,
  TOOBIG: 18,
  CONSTRAINT: 19,
  MISMATCH: 20,
  MISUSE: 21,
  NOLFS: 22,
  AUTH: 23,
  FORMAT: 24,
  RANGE: 25,
  NOTADB: 26,
  NOTICE: 27,
  WARNING: 28,
  ROW: 100,
  DONE: 101,
}

const PRIMARY_ERR_NAME = Object.create(null)
for (const [k, v] of Object.entries(SQLITE_CODES)) {
  PRIMARY_ERR_NAME[v] = `SQLITE_${k}`
}

const MAX_SAFE_BIGINT = 9007199254740991n
const MIN_SAFE_BIGINT = -9007199254740991n
const MAX_INT64_BIGINT = 9223372036854775807n
const MIN_INT64_BIGINT = -9223372036854775808n
const DRAIN_BUDGET_MS = 8
const NATIVE_BUSY_SPIN_MS = 10
const DEFAULT_BUSY_TIMEOUT_MS = 5000
const HOOK_GUARD_SYMBOL = Symbol.for("trss.yunzai.sqlite3.hook")
const READ_ONLY_SQL_PREFIX_RE = /^\s*(?:SELECT|PRAGMA|EXPLAIN)\b/i

let cachedSqliteCtor = null
let injectedSqliteCtor = null

const activeDatabases = new Set()
let exitHookRegistered = false

function ensureExitHook() {
  if (exitHookRegistered) return
  exitHookRegistered = true
  process.once("exit", () => {
    for (const db of activeDatabases) {
      try {
        db._closeNativeSync()
      } catch {}
    }
    activeDatabases.clear()
  })
}

function setSqliteConstructor(ctor) {
  injectedSqliteCtor = typeof ctor === "function" ? ctor : null
}

function hasNodeSqliteSync() {
  if (typeof injectedSqliteCtor === "function" || typeof cachedSqliteCtor === "function") {
    return true
  }
  try {
    const mod = require("node:sqlite")
    const ctor = "Database" in mod && mod.Database ? mod.Database : mod.DatabaseSync
    if (typeof ctor === "function") {
      cachedSqliteCtor = ctor
      return true
    }
  } catch {}
  return false
}

function getSqliteConstructorSync() {
  if (typeof injectedSqliteCtor === "function") return injectedSqliteCtor
  if (typeof cachedSqliteCtor === "function") return cachedSqliteCtor
  let mod
  try {
    mod = require("node:sqlite")
  } catch (err) {
    throw new Error(
      `无法加载内置模块 node:sqlite（当前 Node ${process.version}，需 Node.js >= 22.5，推荐 >= 24 LTS）: ${err.message}`,
    )
  }
  const ctor = "Database" in mod && mod.Database ? mod.Database : mod.DatabaseSync
  if (typeof ctor !== "function") {
    throw new Error("node:sqlite 未导出 Database 或 DatabaseSync")
  }
  cachedSqliteCtor = ctor
  return ctor
}

function makeSqliteError(message, errno, extendedCode) {
  const err = new Error(message)
  const primary = typeof errno === "number" ? errno & 0xff : SQLITE_CODES.ERROR
  err.errno = primary
  err.code = PRIMARY_ERR_NAME[primary] || "SQLITE_ERROR"
  if (typeof extendedCode === "number") err.extendedCode = extendedCode
  return err
}

function normalizeSqliteError(err) {
  if (!err || typeof err !== "object") {
    return makeSqliteError(String(err || "Unknown SQLite error"), SQLITE_CODES.ERROR)
  }
  if (
    typeof err.code === "string" &&
    err.code.startsWith("SQLITE_") &&
    typeof err.errno === "number"
  ) {
    return err
  }
  const msg = String(err.message || "SQLite error")
  if (typeof err.errcode === "number") {
    const rawCode = err.errcode
    const primary = rawCode & 0xff
    const out = new Error(msg)
    out.errno = primary
    out.code = PRIMARY_ERR_NAME[primary] || "SQLITE_ERROR"
    out.extendedCode = rawCode
    return out
  }
  if (err.code === "ERR_INVALID_STATE") {
    if (/unknown named parameter/i.test(msg)) {
      return makeSqliteError(msg, SQLITE_CODES.RANGE)
    }
    return makeSqliteError(msg, SQLITE_CODES.MISUSE)
  }
  if (err.code === "ERR_INVALID_ARG_TYPE" || err.code === "ERR_INVALID_ARG_VALUE") {
    if (/range|parameter/i.test(msg)) {
      return makeSqliteError(msg, SQLITE_CODES.MISUSE)
    }
    return makeSqliteError(msg, SQLITE_CODES.ERROR)
  }
  if (err.code === "ERR_OUT_OF_RANGE") {
    return makeSqliteError(msg, SQLITE_CODES.RANGE)
  }
  if (
    /constraint failed|UNIQUE constraint|FOREIGN KEY constraint|NOT NULL constraint|CHECK constraint|PRIMARY KEY/i.test(
      msg,
    )
  ) {
    return makeSqliteError(msg, SQLITE_CODES.CONSTRAINT)
  }
  if (/readonly|read-only|query_only/i.test(msg)) {
    return makeSqliteError(msg, SQLITE_CODES.READONLY)
  }
  if (/unable to open|cannot open|ENOENT/i.test(msg)) {
    return makeSqliteError(msg, SQLITE_CODES.CANTOPEN)
  }
  if (/database table is locked/i.test(msg)) {
    return makeSqliteError(msg, SQLITE_CODES.LOCKED)
  }
  if (/database is locked|SQLITE_BUSY/i.test(msg)) {
    return makeSqliteError(msg, SQLITE_CODES.BUSY)
  }
  if (/datatype mismatch/i.test(msg)) {
    return makeSqliteError(msg, SQLITE_CODES.MISMATCH)
  }
  if (/string or blob too big|too big/i.test(msg)) {
    return makeSqliteError(msg, SQLITE_CODES.TOOBIG)
  }
  if (/malformed|not a database/i.test(msg)) {
    return makeSqliteError(msg, SQLITE_CODES.CORRUPT)
  }
  return makeSqliteError(msg, SQLITE_CODES.ERROR)
}

function isBusyOrLockedError(err) {
  if (!err || typeof err !== "object") return false
  const primary = typeof err.errcode === "number" ? err.errcode & 0xff : err.errno
  if (primary === SQLITE_CODES.BUSY || primary === SQLITE_CODES.LOCKED) return true
  return /database is locked|database table is locked|SQLITE_BUSY|SQLITE_LOCKED/i.test(
    String(err.message || ""),
  )
}

function isNoStatementError(err) {
  return (
    Boolean(err) &&
    err.code === "ERR_INVALID_ARG_VALUE" &&
    typeof err.message === "string" &&
    err.message.includes("contains no statements")
  )
}

function isNamedParamObject(val) {
  if (!val || typeof val !== "object") return false
  if (Array.isArray(val) || Buffer.isBuffer(val) || ArrayBuffer.isView(val)) return false
  if (val instanceof ArrayBuffer || val instanceof Date || val instanceof RegExp) return false
  const proto = Object.getPrototypeOf(val)
  return proto === null || proto === Object.prototype
}

function coerceBindValue(val) {
  if (val === undefined || val === null) return null
  const t = typeof val
  if (t === "string") return val
  if (t === "bigint") {
    if (val < MIN_INT64_BIGINT || val > MAX_INT64_BIGINT) return val.toString()
    return val
  }
  if (t === "boolean") return val ? 1 : 0
  if (t === "number") {
    if (Number.isNaN(val)) return null
    return Object.is(val, -0) ? 0 : val
  }
  if (val instanceof Date) {
    const ms = val.getTime()
    return Number.isNaN(ms) ? null : ms
  }
  if (Buffer.isBuffer(val) || val instanceof Uint8Array) return val
  if (ArrayBuffer.isView(val)) {
    return new Uint8Array(val.buffer, val.byteOffset, val.byteLength)
  }
  if (val instanceof ArrayBuffer) {
    return new Uint8Array(val)
  }
  throw makeSqliteError(`Unsupported SQLite bind parameter type: ${t}`, SQLITE_CODES.MISUSE)
}

function normalizeBindSpec(rawArgs) {
  if (!rawArgs || rawArgs.length === 0) {
    return { kind: "positional", values: [] }
  }
  if (rawArgs.length === 1) {
    const first = rawArgs[0]
    if (first === undefined) {
      return { kind: "positional", values: [] }
    }
    if (Array.isArray(first)) {
      return { kind: "positional", values: first.map(coerceBindValue) }
    }
    if (isNamedParamObject(first)) {
      const mapped = Object.create(null)
      for (const k of Object.keys(first)) {
        mapped[k] = coerceBindValue(first[k])
      }
      return { kind: "named", values: mapped }
    }
  }
  return { kind: "positional", values: rawArgs.map(coerceBindValue) }
}

function parseSqlArgs(args) {
  const list = [...args]
  let callback = null
  if (list.length > 0 && typeof list[list.length - 1] === "function") {
    callback = list.pop()
  }
  return { rawParams: list, callback }
}

function parseEachArgs(args) {
  const list = [...args]
  let rowCallback = null
  let completeCallback = null
  if (
    list.length >= 2 &&
    typeof list[list.length - 1] === "function" &&
    typeof list[list.length - 2] === "function"
  ) {
    completeCallback = list.pop()
    rowCallback = list.pop()
  } else if (list.length >= 1 && typeof list[list.length - 1] === "function") {
    rowCallback = list.pop()
  }
  return { rawParams: list, rowCallback, completeCallback }
}

function normalizeColumnValue(val) {
  if (val === null || val === undefined) return val
  if (typeof val === "bigint") {
    if (val >= MIN_SAFE_BIGINT && val <= MAX_SAFE_BIGINT) return Number(val)
    return val.toString()
  }
  if (val instanceof Uint8Array && !Buffer.isBuffer(val)) {
    return Buffer.from(val.buffer, val.byteOffset, val.byteLength)
  }
  return val
}

function normalizeRow(rawRow) {
  if (rawRow === undefined || rawRow === null) return rawRow
  const out = {}
  for (const k of Object.keys(rawRow)) {
    const v = normalizeColumnValue(rawRow[k])
    if (k === "__proto__") {
      Object.defineProperty(out, k, {
        value: v,
        writable: true,
        enumerable: true,
        configurable: true,
      })
    } else {
      out[k] = v
    }
  }
  return out
}

function configureNativeStmt(nativeStmt) {
  if (typeof nativeStmt.setAllowUnknownNamedParameters === "function") {
    nativeStmt.setAllowUnknownNamedParameters(true)
  }
  if (typeof nativeStmt.setReadBigInts === "function") {
    nativeStmt.setReadBigInts(true)
  }
  return nativeStmt
}

function invokeNamedWithFallback(nativeStmt, method, namedObj) {
  let current = namedObj
  const maxDrops = Object.keys(current).length + 1
  for (let i = 0; i < maxDrops; i++) {
    try {
      return nativeStmt[method](current)
    } catch (err) {
      const m =
        err?.code === "ERR_INVALID_STATE" &&
        typeof err.message === "string" &&
        /Unknown named parameter '([^']+)'/.exec(err.message)
      if (!m) throw err
      const badKey = m[1]
      const next = Object.create(null)
      let removed = false
      for (const k of Object.keys(current)) {
        if (k === badKey || k === `:${badKey}` || k === `$${badKey}` || k === `@${badKey}`) {
          removed = true
        } else {
          next[k] = current[k]
        }
      }
      if (!removed) throw err
      current = next
    }
  }
  return nativeStmt[method](current)
}

function invokeNativeStmt(nativeStmt, method, spec) {
  if (!spec || (spec.kind === "positional" && spec.values.length === 0)) {
    return nativeStmt[method]()
  }
  if (spec.kind === "named") {
    return invokeNamedWithFallback(nativeStmt, method, spec.values)
  }
  try {
    return nativeStmt[method](...spec.values)
  } catch (err) {
    if (
      spec.values.length > 0 &&
      typeof err?.message === "string" &&
      /column index out of range/i.test(err.message)
    ) {
      const numbered = Object.create(null)
      for (let i = 0; i < spec.values.length; i++) {
        numbered[`$${i + 1}`] = spec.values[i]
      }
      return invokeNamedWithFallback(nativeStmt, method, numbered)
    }
    throw err
  }
}

function createLightweightStatement(db, sql) {
  const stmt = Object.create(Statement.prototype)
  EventEmitter.call(stmt)
  stmt._db = db
  stmt.sql = typeof sql === "string" ? sql : String(sql ?? "")
  stmt.lastID = 0
  stmt.changes = 0
  return stmt
}

class Statement extends EventEmitter {
  constructor(db, sql, initParams, callback) {
    super()
    this._db = db
    this.sql = typeof sql === "string" ? sql : String(sql ?? "")
    this.lastID = 0
    this.changes = 0
    this._nativeStmt = null
    this._boundSpec = null
    this._finalized = false
    this._noOp = false

    this._db._enqueueOp(
      () => {
        this._ensurePreparedSync()
        if (initParams && initParams.length > 0) {
          this._boundSpec = normalizeBindSpec(initParams)
        }
        if (callback) callback.call(this, null)
      },
      err => this._deliverError(err, callback),
    )
  }

  _deliverError(err, callback) {
    if (typeof callback === "function") {
      callback.call(this, err)
    } else if (this.listenerCount("error") > 0) {
      this.emit("error", err)
    } else if (this._db.listenerCount("error") > 0) {
      this._db.emit("error", err)
    }
  }

  _ensurePreparedSync() {
    if (this._finalized) {
      throw makeSqliteError("Statement is already finalized", SQLITE_CODES.MISUSE)
    }
    this._db._assertOpenSync()
    if (this._nativeStmt || this._noOp) return
    try {
      this._nativeStmt = configureNativeStmt(this._db._nativeDb.prepare(this.sql))
    } catch (err) {
      if (isNoStatementError(err)) {
        this._noOp = true
        return
      }
      throw err
    }
  }

  _resolveSpecSync(rawParams) {
    if (rawParams && rawParams.length > 0) {
      return normalizeBindSpec(rawParams)
    }
    return this._boundSpec || { kind: "positional", values: [] }
  }

  bind(...args) {
    const { rawParams, callback } = parseSqlArgs(args)
    this._db._enqueueOp(
      () => {
        this._ensurePreparedSync()
        this._boundSpec = normalizeBindSpec(rawParams)
        if (callback) callback.call(this, null)
      },
      err => this._deliverError(err, callback),
    )
    return this
  }

  reset(callback) {
    this._db._enqueueOp(
      () => {
        if (typeof callback === "function") callback.call(this, null)
      },
      err => this._deliverError(err, callback),
    )
    return this
  }

  finalize(callback) {
    this._db._enqueueOp(
      () => {
        this._finalized = true
        this._nativeStmt = null
        this._boundSpec = null
        if (typeof callback === "function") callback.call(this._db, null)
      },
      err => this._deliverError(err, callback),
    )
    return this
  }

  run(...args) {
    const { rawParams, callback } = parseSqlArgs(args)
    this._db._enqueueOp(
      () => {
        const t0 = this._db._beginTrace(this.sql)
        try {
          this._ensurePreparedSync()
          if (!this._noOp) {
            const spec = this._resolveSpecSync(rawParams)
            const res = invokeNativeStmt(this._nativeStmt, "run", spec)
            this.lastID = Number(res?.lastInsertRowid ?? 0)
            this.changes = Number(res?.changes ?? 0)
            this._db._lastID = this.lastID
            this._db._changes = this.changes
          } else {
            this.lastID = this._db._lastID
            this.changes = 0
          }
          this._db._endProfile(this.sql, t0)
        } catch (err) {
          this._db._endProfile(this.sql, t0)
          throw err
        }
        if (callback) callback.call(this, null)
      },
      err => this._deliverError(err, callback),
    )
    return this
  }

  get(...args) {
    const { rawParams, callback } = parseSqlArgs(args)
    this._db._enqueueOp(
      () => {
        const t0 = this._db._beginTrace(this.sql)
        let row
        try {
          this._ensurePreparedSync()
          if (!this._noOp) {
            const spec = this._resolveSpecSync(rawParams)
            row = normalizeRow(invokeNativeStmt(this._nativeStmt, "get", spec))
            this._db._syncMetaToStmt(this, this.sql)
          }
          this._db._endProfile(this.sql, t0)
        } catch (err) {
          this._db._endProfile(this.sql, t0)
          throw err
        }
        if (callback) callback.call(this, null, row)
      },
      err => this._deliverError(err, callback),
    )
    return this
  }

  all(...args) {
    const { rawParams, callback } = parseSqlArgs(args)
    this._db._enqueueOp(
      () => {
        const t0 = this._db._beginTrace(this.sql)
        let rows = []
        try {
          this._ensurePreparedSync()
          if (!this._noOp) {
            const spec = this._resolveSpecSync(rawParams)
            const rawRows = invokeNativeStmt(this._nativeStmt, "all", spec)
            rows = Array.isArray(rawRows) ? rawRows.map(normalizeRow) : []
            this._db._syncMetaToStmt(this, this.sql)
          }
          this._db._endProfile(this.sql, t0)
        } catch (err) {
          this._db._endProfile(this.sql, t0)
          throw err
        }
        if (callback) callback.call(this, null, rows)
      },
      err => this._deliverError(err, callback),
    )
    return this
  }

  each(...args) {
    const { rawParams, rowCallback, completeCallback } = parseEachArgs(args)
    this._db._enqueueOp(
      () => {
        const t0 = this._db._beginTrace(this.sql)
        let matchedRows = []
        try {
          this._ensurePreparedSync()
          if (!this._noOp) {
            const spec = this._resolveSpecSync(rawParams)
            if (typeof this._nativeStmt.iterate === "function") {
              const iter = invokeNativeStmt(this._nativeStmt, "iterate", spec)
              try {
                for (const rawRow of iter) {
                  matchedRows.push(normalizeRow(rawRow))
                }
              } finally {
                iter.return?.()
              }
            } else {
              const rawRows = invokeNativeStmt(this._nativeStmt, "all", spec)
              if (Array.isArray(rawRows)) {
                matchedRows = rawRows.map(normalizeRow)
              }
            }
            this._db._syncMetaToStmt(this, this.sql)
          }
          this._db._endProfile(this.sql, t0)
        } catch (err) {
          this._db._endProfile(this.sql, t0)
          throw err
        }
        for (const row of matchedRows) {
          if (rowCallback) rowCallback.call(this, null, row)
        }
        if (completeCallback) completeCallback.call(this, null, matchedRows.length)
      },
      err => {
        if (completeCallback) completeCallback.call(this, err)
        else this._deliverError(err, rowCallback)
      },
    )
    return this
  }
}

class Database extends EventEmitter {
  constructor(filename, mode, callback) {
    super()
    if (typeof filename !== "string") {
      filename = filename === undefined || filename === null ? ":memory:" : String(filename)
    }
    if (typeof mode === "function") {
      callback = mode
      mode = OPEN_READWRITE | OPEN_CREATE
    } else if (mode === undefined || mode === null) {
      mode = OPEN_READWRITE | OPEN_CREATE
    }

    this.filename = filename
    this.mode = Number(mode) || OPEN_READWRITE | OPEN_CREATE
    this.open = false
    this._closing = false
    this._closed = false
    this._nativeDb = null
    this._metaStmt = null
    this._lastID = 0
    this._changes = 0
    this._busyTimeoutMs = DEFAULT_BUSY_TIMEOUT_MS
    this._queue = []
    this._draining = false
    this._scheduled = false
    this._retryTimer = null

    this._enqueueOp(
      () => {
        this._openNativeSync()
        this.open = true
        activeDatabases.add(this)
        ensureExitHook()
        this.emit("open")
        if (typeof callback === "function") callback.call(this, null)
      },
      err => {
        this._closed = true
        this._deliverDbError(err, callback)
      },
    )
  }

  _openNativeSync() {
    const SqliteDB = getSqliteConstructorSync()
    const isMemory =
      this.filename === ":memory:" || this.filename === "" || (this.mode & OPEN_MEMORY) !== 0
    const isUri = (this.mode & OPEN_URI) !== 0 || this.filename.startsWith("file:")
    const isReadOnly = (this.mode & OPEN_READONLY) !== 0 && (this.mode & OPEN_READWRITE) === 0
    const allowCreate = !isReadOnly && (this.mode & OPEN_CREATE) !== 0

    if (!isMemory && !isUri && !allowCreate && !fs.existsSync(this.filename)) {
      throw makeSqliteError(
        `SQLITE_CANTOPEN: unable to open database file '${this.filename}'`,
        SQLITE_CODES.CANTOPEN,
      )
    }

    let db
    let emulateReadOnlyPragma = false
    if (isReadOnly) {
      try {
        db = new SqliteDB(this.filename, { readOnly: true })
      } catch (err) {
        if (err?.code === "ERR_INVALID_ARG_VALUE") {
          db = new SqliteDB(this.filename)
          emulateReadOnlyPragma = true
        } else {
          throw err
        }
      }
    } else {
      db = new SqliteDB(this.filename)
    }

    const nativeSpin = Math.min(NATIVE_BUSY_SPIN_MS, this._busyTimeoutMs)
    try {
      db.exec(
        `PRAGMA foreign_keys = OFF; PRAGMA busy_timeout = ${nativeSpin};${emulateReadOnlyPragma ? " PRAGMA query_only = ON;" : ""}`,
      )
    } catch {
      try {
        db.exec(
          `PRAGMA foreign_keys = OFF;${emulateReadOnlyPragma ? " PRAGMA query_only = ON;" : ""}`,
        )
      } catch {}
    }

    this._nativeDb = db
    try {
      this._metaStmt = db.prepare("SELECT changes() AS changes, last_insert_rowid() AS lastID")
    } catch {
      this._metaStmt = null
    }
  }

  _closeNativeSync() {
    if (this._retryTimer) {
      clearTimeout(this._retryTimer)
      this._retryTimer = null
    }
    const db = this._nativeDb
    this._nativeDb = null
    this._metaStmt = null
    this.open = false
    this._closed = true
    activeDatabases.delete(this)
    if (db) db.close()
  }

  _assertOpenSync() {
    if (this._closed || !this._nativeDb) {
      throw makeSqliteError("SQLITE_MISUSE: Database is closed", SQLITE_CODES.MISUSE)
    }
  }

  _syncMetaToStmt(stmt, sql) {
    if (typeof sql === "string" && READ_ONLY_SQL_PREFIX_RE.test(sql)) {
      stmt.changes = this._changes
      stmt.lastID = this._lastID
      return
    }
    if (this._metaStmt && this._nativeDb) {
      try {
        const m = this._metaStmt.get()
        if (m) {
          stmt.changes = Number(m.changes ?? 0)
          stmt.lastID = Number(m.lastID ?? 0)
          this._changes = stmt.changes
          this._lastID = stmt.lastID
          return
        }
      } catch {}
    }
    stmt.changes = this._changes
    stmt.lastID = this._lastID
  }

  _beginTrace(sql) {
    if (this.listenerCount("trace") > 0) {
      this.emit("trace", sql)
    }
    return this.listenerCount("profile") > 0 ? performance.now() : 0
  }

  _endProfile(sql, t0) {
    if (t0 > 0 && this.listenerCount("profile") > 0) {
      this.emit("profile", sql, Math.round(performance.now() - t0))
    }
  }

  _deliverDbError(err, callback, ctx = this) {
    if (typeof callback === "function") {
      callback.call(ctx, err)
    } else if (this.listenerCount("error") > 0) {
      this.emit("error", err)
    }
  }

  _enqueueOp(execFn, onError, allowBusyRetry = true) {
    this._queue.push({
      execFn,
      onError,
      allowBusyRetry,
      startedAt: 0,
      attempt: 0,
    })
    this._scheduleDrain()
  }

  _scheduleDrain() {
    if (this._draining || this._scheduled || this._retryTimer) return
    this._scheduled = true
    setImmediate(() => {
      this._scheduled = false
      this._drain()
    })
  }

  _drain() {
    if (this._draining || this._retryTimer) return
    this._draining = true
    const sliceStart = performance.now()
    try {
      while (this._queue.length > 0) {
        const item = this._queue.shift()
        if (item.startedAt === 0) item.startedAt = performance.now()
        try {
          item.execFn()
        } catch (err) {
          if (
            item.allowBusyRetry &&
            !this._closing &&
            !this._closed &&
            this._busyTimeoutMs > 0 &&
            isBusyOrLockedError(err)
          ) {
            const elapsed = performance.now() - item.startedAt
            if (elapsed < this._busyTimeoutMs) {
              item.attempt++
              const remaining = Math.max(1, this._busyTimeoutMs - elapsed)
              const backoff = Math.min(remaining, Math.min(50, 2 * 2 ** Math.min(item.attempt, 5)))
              this._queue.unshift(item)
              this._retryTimer = setTimeout(() => {
                this._retryTimer = null
                this._drain()
              }, backoff)
              return
            }
          }
          item.onError(normalizeSqliteError(err))
        }
        if (this._queue.length > 0 && performance.now() - sliceStart >= DRAIN_BUDGET_MS) {
          break
        }
      }
    } finally {
      this._draining = false
      if (!this._retryTimer && this._queue.length > 0) {
        this._scheduleDrain()
      }
    }
  }

  serialize(callback) {
    if (typeof callback === "function") {
      callback.call(this)
    }
    return this
  }

  parallelize(callback) {
    if (typeof callback === "function") {
      callback.call(this)
    }
    return this
  }

  configure(option, value) {
    if (option === "busyTimeout") {
      const num = Number(value)
      const ms = Number.isFinite(num) ? Math.max(0, Math.trunc(num)) : DEFAULT_BUSY_TIMEOUT_MS
      this._busyTimeoutMs = ms
      const nativeSpin = Math.min(NATIVE_BUSY_SPIN_MS, ms)
      this._enqueueOp(
        () => {
          if (this._nativeDb && !this._closed) {
            try {
              this._nativeDb.exec(`PRAGMA busy_timeout = ${nativeSpin};`)
            } catch {}
          }
        },
        () => {},
        false,
      )
    }
    return this
  }

  wait(callback) {
    this._enqueueOp(
      () => {
        if (typeof callback === "function") callback.call(this, null)
      },
      err => this._deliverDbError(err, callback),
      false,
    )
    return this
  }

  interrupt() {
    return this
  }

  loadExtension(extPath, callback) {
    this._enqueueOp(
      () => {
        this._assertOpenSync()
        if (typeof this._nativeDb.loadExtension !== "function") {
          throw makeSqliteError("SQLite extension loading is not enabled", SQLITE_CODES.ERROR)
        }
        this._nativeDb.loadExtension(extPath)
        if (typeof callback === "function") callback.call(this, null)
      },
      err => this._deliverDbError(err, callback),
      false,
    )
    return this
  }

  prepare(sql, ...args) {
    const { rawParams, callback } = parseSqlArgs(args)
    return new Statement(this, sql, rawParams, callback)
  }

  run(sql, ...args) {
    const { rawParams, callback } = parseSqlArgs(args)
    if (this._closing) {
      setImmediate(() =>
        this._deliverDbError(
          makeSqliteError("SQLITE_MISUSE: Database is closed", SQLITE_CODES.MISUSE),
          callback,
        ),
      )
      return this
    }
    const stmt = createLightweightStatement(this, sql)

    this._enqueueOp(
      () => {
        const t0 = this._beginTrace(stmt.sql)
        try {
          this._assertOpenSync()
          let nativeStmt = null
          try {
            nativeStmt = configureNativeStmt(this._nativeDb.prepare(stmt.sql))
          } catch (prepErr) {
            if (!isNoStatementError(prepErr)) throw prepErr
          }
          if (nativeStmt) {
            const spec = normalizeBindSpec(rawParams)
            const res = invokeNativeStmt(nativeStmt, "run", spec)
            stmt.lastID = Number(res?.lastInsertRowid ?? 0)
            stmt.changes = Number(res?.changes ?? 0)
            this._lastID = stmt.lastID
            this._changes = stmt.changes
          } else {
            stmt.lastID = this._lastID
            stmt.changes = 0
          }
          this._endProfile(stmt.sql, t0)
        } catch (err) {
          this._endProfile(stmt.sql, t0)
          throw err
        }
        if (callback) callback.call(stmt, null)
      },
      err => this._deliverDbError(err, callback, stmt),
    )
    return this
  }

  get(sql, ...args) {
    const { rawParams, callback } = parseSqlArgs(args)
    if (this._closing) {
      setImmediate(() =>
        this._deliverDbError(
          makeSqliteError("SQLITE_MISUSE: Database is closed", SQLITE_CODES.MISUSE),
          callback,
        ),
      )
      return this
    }
    const stmt = createLightweightStatement(this, sql)

    this._enqueueOp(
      () => {
        const t0 = this._beginTrace(stmt.sql)
        let row
        try {
          this._assertOpenSync()
          let nativeStmt = null
          try {
            nativeStmt = configureNativeStmt(this._nativeDb.prepare(stmt.sql))
          } catch (prepErr) {
            if (!isNoStatementError(prepErr)) throw prepErr
          }
          if (nativeStmt) {
            const spec = normalizeBindSpec(rawParams)
            row = normalizeRow(invokeNativeStmt(nativeStmt, "get", spec))
            this._syncMetaToStmt(stmt, stmt.sql)
          }
          this._endProfile(stmt.sql, t0)
        } catch (err) {
          this._endProfile(stmt.sql, t0)
          throw err
        }
        if (callback) callback.call(stmt, null, row)
      },
      err => this._deliverDbError(err, callback, stmt),
    )
    return this
  }

  all(sql, ...args) {
    const { rawParams, callback } = parseSqlArgs(args)
    if (this._closing) {
      setImmediate(() =>
        this._deliverDbError(
          makeSqliteError("SQLITE_MISUSE: Database is closed", SQLITE_CODES.MISUSE),
          callback,
        ),
      )
      return this
    }
    const stmt = createLightweightStatement(this, sql)

    this._enqueueOp(
      () => {
        const t0 = this._beginTrace(stmt.sql)
        let rows = []
        try {
          this._assertOpenSync()
          let nativeStmt = null
          try {
            nativeStmt = configureNativeStmt(this._nativeDb.prepare(stmt.sql))
          } catch (prepErr) {
            if (!isNoStatementError(prepErr)) throw prepErr
          }
          if (nativeStmt) {
            const spec = normalizeBindSpec(rawParams)
            const rawRows = invokeNativeStmt(nativeStmt, "all", spec)
            rows = Array.isArray(rawRows) ? rawRows.map(normalizeRow) : []
            this._syncMetaToStmt(stmt, stmt.sql)
          }
          this._endProfile(stmt.sql, t0)
        } catch (err) {
          this._endProfile(stmt.sql, t0)
          throw err
        }
        if (callback) callback.call(stmt, null, rows)
      },
      err => this._deliverDbError(err, callback, stmt),
    )
    return this
  }

  each(sql, ...args) {
    const stmt = this.prepare(sql)
    stmt.each(...args)
    stmt.finalize()
    return this
  }

  exec(sql, callback) {
    if (this._closing) {
      setImmediate(() =>
        this._deliverDbError(
          makeSqliteError("SQLITE_MISUSE: Database is closed", SQLITE_CODES.MISUSE),
          callback,
        ),
      )
      return this
    }
    const text = typeof sql === "string" ? sql : String(sql ?? "")
    this._enqueueOp(
      () => {
        const t0 = this._beginTrace(text)
        try {
          this._assertOpenSync()
          if (text.trim().length > 0) {
            this._nativeDb.exec(text)
          }
          this._endProfile(text, t0)
        } catch (err) {
          this._endProfile(text, t0)
          throw err
        }
        if (typeof callback === "function") callback.call(this, null)
      },
      err => this._deliverDbError(err, callback),
    )
    return this
  }

  close(callback) {
    if (this._closing) {
      this._enqueueOp(
        () => {
          if (typeof callback === "function") callback.call(this, null)
        },
        err => this._deliverDbError(err, callback),
        false,
      )
      return this
    }
    this._closing = true
    this._enqueueOp(
      () => {
        this._closeNativeSync()
        this.emit("close")
        if (typeof callback === "function") callback.call(this, null)
      },
      err => this._deliverDbError(err, callback),
      false,
    )
    return this
  }
}

const cached = {
  objects: Object.create(null),
  Database(file, mode, callback) {
    if (file === "" || file === ":memory:") {
      return new Database(file, mode, callback)
    }
    const resolved = path.resolve(file)
    let cb = callback
    let m = mode
    if (typeof m === "function") {
      cb = m
      m = OPEN_READWRITE | OPEN_CREATE
    }
    if (!cached.objects[resolved] || cached.objects[resolved]._closed) {
      const db = new Database(resolved, m, cb)
      cached.objects[resolved] = db
      db.once("close", () => {
        if (cached.objects[resolved] === db) delete cached.objects[resolved]
      })
      return db
    }
    const existing = cached.objects[resolved]
    if (typeof cb === "function") {
      if (existing.open) setImmediate(() => cb.call(existing, null))
      else existing.once("open", () => cb.call(existing, null))
    }
    return existing
  },
}

const sqlite3 = {
  Database,
  Statement,
  cached,
  OPEN_READONLY,
  OPEN_READWRITE,
  OPEN_CREATE,
  OPEN_DELETEONCLOSE,
  OPEN_EXCLUSIVE,
  OPEN_AUTOPROXY,
  OPEN_URI,
  OPEN_MEMORY,
  OPEN_MAIN_DB,
  OPEN_TEMP_DB,
  OPEN_TRANSIENT_DB,
  OPEN_MAIN_JOURNAL,
  OPEN_TEMP_JOURNAL,
  OPEN_SUBJOURNAL,
  OPEN_SUPER_JOURNAL,
  OPEN_NOMUTEX,
  OPEN_FULLMUTEX,
  OPEN_SHAREDCACHE,
  OPEN_PRIVATECACHE,
  OPEN_WAL,
  OPEN_NOFOLLOW,
  OPEN_PRIVATE,
  ...SQLITE_CODES,
  isNodeSqliteShim: true,
  hasNodeSqliteSync,
  setSqliteConstructor,
  registerSqlite3ModuleHook,
  verbose() {
    return sqlite3
  },
}

function registerSqlite3ModuleHook() {
  if (globalThis[HOOK_GUARD_SYMBOL]) return true
  if (process.env.TRSS_SQLITE3_NATIVE === "1") return false
  if (!hasNodeSqliteSync()) return false
  globalThis[HOOK_GUARD_SYMBOL] = true

  const cjsEntryPath = path.join(__dirname, "index.cjs")
  const pkgPath = path.join(__dirname, "package.json")
  const cjsEntryUrl = pathToFileURL(cjsEntryPath).href
  const esmEntryUrl = pathToFileURL(path.join(__dirname, "index.js")).href
  const pkgFileUrl = pathToFileURL(pkgPath).href

  const origResolveFilename = Module._resolveFilename
  Module._resolveFilename = function patchedSqlite3Resolve(request, parent, isMain, options) {
    if (process.env.TRSS_SQLITE3_NATIVE !== "1") {
      if (request === "sqlite3" || request === "@karinjs/sqlite3") {
        return cjsEntryPath
      }
      if (request === "sqlite3/package.json" || request === "@karinjs/sqlite3/package.json") {
        return pkgPath
      }
    }
    return origResolveFilename.call(this, request, parent, isMain, options)
  }

  const origLoad = Module._load
  Module._load = function patchedSqlite3Load(request, parent, isMain) {
    if (
      process.env.TRSS_SQLITE3_NATIVE !== "1" &&
      (request === "sqlite3" || request === "@karinjs/sqlite3")
    ) {
      return sqlite3
    }
    if (
      process.env.TRSS_SQLITE3_NATIVE !== "1" &&
      (request === "sqlite3/package.json" || request === "@karinjs/sqlite3/package.json")
    ) {
      return require(pkgPath)
    }
    return origLoad.call(this, request, parent, isMain)
  }

  if (typeof Module.registerHooks === "function") {
    try {
      Module.registerHooks({
        resolve(specifier, context, nextResolve) {
          if (process.env.TRSS_SQLITE3_NATIVE !== "1") {
            if (specifier === "sqlite3" || specifier === "@karinjs/sqlite3") {
              const isCjs =
                Array.isArray(context?.conditions) && context.conditions.includes("require")
              return { shortCircuit: true, url: isCjs ? cjsEntryUrl : esmEntryUrl }
            }
            if (
              specifier === "sqlite3/package.json" ||
              specifier === "@karinjs/sqlite3/package.json"
            ) {
              return { shortCircuit: true, url: pkgFileUrl }
            }
          }
          return nextResolve(specifier, context)
        },
      })
    } catch {}
  }

  return true
}

sqlite3.default = sqlite3
module.exports = sqlite3
