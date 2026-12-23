const REDACTED = "[REDACTED]"
const SENSITIVE_KEY = /auth|cookie|token|secret|password|passwd|passcode|credential|session|signature|key$|^pwd$/i

export default function getRequestLog(req, auth) {
  const authKeys = new Set(Object.keys(auth || {}).map(key => key.toLowerCase()))
  const isSensitive = key =>
    authKeys.has(key.toLowerCase()) || SENSITIVE_KEY.test(key.replace(/[^a-z0-9]/gi, ""))
  const seen = new WeakSet()

  function redactUrl(value) {
    try {
      const url = new URL(value)
      if (url.username) url.username = REDACTED
      if (url.password) url.password = REDACTED
      for (const key of [...url.searchParams.keys()])
        if (isSensitive(key)) url.searchParams.set(key, REDACTED)
      const path = url.pathname.split("/")
      for (let index = 1; index < path.length; index++)
        if (isSensitive(path[index - 1]) || /^(?:file|jm)$/i.test(path[index - 1]))
          path[index] = encodeURIComponent(REDACTED)
      url.pathname = path.join("/")
      return url.href
    } catch {
      return "[Invalid URL]"
    }
  }

  function redact(value) {
    if (typeof value === "string" && /^(?:https?|wss?):\/\//i.test(value))
      return redactUrl(value)
    if (!value || typeof value !== "object") return value
    if (Buffer.isBuffer(value) || ArrayBuffer.isView(value)) return REDACTED
    if (seen.has(value)) return "[Circular]"
    seen.add(value)
    if (Array.isArray(value)) return value.map(redact)
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, isSensitive(key) ? REDACTED : redact(item)]),
    )
  }

  const msg = { headers: redact(req.headers) }
  if (req.query && Object.keys(req.query).length) msg.query = redact(req.query)
  if (req.body && Object.keys(req.body).length)
    msg.body = typeof req.body === "object" ? redact(req.body) : REDACTED
  return { msg, sid: redactUrl(req.sid) }
}
