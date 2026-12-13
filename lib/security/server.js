import { timingSafeEqual } from "node:crypto"
import { validateHeaderName, validateHeaderValue } from "node:http"
import { BlockList, isIP } from "node:net"

const loopback = new BlockList()
loopback.addSubnet("127.0.0.0", 8)
loopback.addAddress("::1", "ipv6")

const proxyHeaders =
  /^(?:forwarded|x-forwarded(?:-.*)?|x-real-ip|via|cf-connecting-ip|true-client-ip|x-client-ip|proxy-connection)$/i

function ipVersion(address) {
  return typeof address === "string" && !address.includes("%") ? isIP(address) : 0
}

export function isLoopback(address) {
  const version = ipVersion(address)
  return Boolean(version && loopback.check(address, version === 4 ? "ipv4" : "ipv6"))
}

export function headerValue(req, name) {
  const values = req.headersDistinct?.[name]
  if (values) return values.length === 1 ? values[0] : null
  const value = req.headers?.[name]
  return value === undefined || typeof value === "string" ? value : null
}

export function isDirectLocal(req) {
  if (!isLoopback(req.socket?.remoteAddress)) return false
  if (Object.keys(req.headers ?? {}).some(header => proxyHeaders.test(header))) return false

  const host = headerValue(req, "host")
  if (typeof host !== "string") return false
  const match = /^(localhost\.?|[\d.]+|\[[\da-f:.]+\])(?::\d{1,5})?$/i.exec(host)
  if (!match) return false
  const name = match[1].replace(/^\[|\]$/g, "")
  if (!/^localhost\.?$/i.test(name) && !isLoopback(name)) return false

  const site = headerValue(req, "sec-fetch-site")
  if (site !== undefined && site !== "same-origin" && site !== "none") return false
  const origin = headerValue(req, "origin")
  try {
    const ownOrigin = new URL(`${req.socket.encrypted ? "https" : "http"}://${host}`).origin
    return origin === undefined || origin === ownOrigin
  } catch {
    return false
  }
}

function credentials(auth) {
  if (auth == null) return []
  if (typeof auth !== "object") return null
  if (Object.getPrototypeOf(auth) !== Object.prototype && Object.getPrototypeOf(auth) !== null)
    return null

  const entries = Object.entries(auth)
  const names = new Set()
  for (const [name, value] of entries) {
    if (typeof value !== "string" || !value || value.trim() !== value) return null
    const header = name.toLowerCase()
    if (names.has(header)) return null
    try {
      validateHeaderName(name)
      validateHeaderValue(name, value)
    } catch {
      return null
    }
    names.add(header)
  }
  return entries
}

export function authMode(auth) {
  const entries = credentials(auth)
  return entries === null ? "invalid" : entries.length ? "authenticated" : "local"
}

export function sameSecret(received, expected) {
  if (typeof received !== "string" || typeof expected !== "string") return false
  const actual = Buffer.from(received)
  const secret = Buffer.from(expected)
  return actual.length === secret.length && timingSafeEqual(actual, secret)
}

function requestTarget(target) {
  if (typeof target !== "string" || !target.startsWith("/") || target.startsWith("//")) return
  if (/[#\\\x00-\x20\x7f]/.test(target)) return
  const index = target.indexOf("?")
  const path = index === -1 ? target : target.slice(0, index)
  if (/%(?![\da-f]{2})/i.test(path)) return
  if (/(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)|%5c/i.test(path)) return
  return { path, queryIndex: index }
}

function requestQuery(url, index) {
  return new URLSearchParams(index === -1 ? "" : url.slice(index + 1))
}

export function fileKey(name) {
  if (
    typeof name !== "string" ||
    !name ||
    /[/\\\x00-\x1f\x7f]/.test(name) ||
    name === "." ||
    name === ".."
  )
    return
  try {
    return encodeURIComponent(name)
  } catch {}
}

function fileRoute(path) {
  const match = /^\/File\/([^/]+)$/.exec(path)
  if (!match) return
  try {
    const name = match[1]
    if (fileKey(decodeURIComponent(name)) === name) return name
  } catch {}
}

export function checkServerAccess(req, { ready, auth, upgrade = false }) {
  const deny = (status, reason) => ({ ok: false, status, reason })
  if (!ready) return deny(503, "not ready")
  if (!ipVersion(req.socket?.remoteAddress)) return deny(403, "unknown peer")

  const target = requestTarget(req.url)
  if (!target) return deny(400, "invalid request target")
  const entries = credentials(auth)
  if (!entries) return deny(503, "invalid server.auth")

  const file =
    !upgrade && (req.method === "GET" || req.method === "HEAD") ? fileRoute(target.path) : undefined
  if (!entries.length && !isDirectLocal(req)) return deny(403, "direct loopback required")

  let query
  if (!file) {
    for (const [name, expected] of entries) {
      let value = headerValue(req, name.toLowerCase())
      if (value === undefined && upgrade) {
        query ??= requestQuery(req.url, target.queryIndex)
        const values = query.getAll(name)
        if (values.length === 1) value = values[0]
      }
      if (!sameSecret(value, expected)) return deny(401, "invalid or missing credential")
    }
  }
  if (upgrade) query ??= requestQuery(req.url, target.queryIndex)
  return { ok: true, path: target.path, query, file }
}
