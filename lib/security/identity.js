const reservedIds = new Set([
  "stdin",
  "then",
  "prototype",
  "url",
  "httpsserver",
  "server_listen_time",
  "exitpromise",
  ...Object.getOwnPropertyNames(Object.prototype).map(name => name.toLowerCase()),
])

export function idKey(value) {
  if (typeof value === "string") return value
  if (typeof value === "number" && Number.isSafeInteger(value)) return String(value)
}

export function accountKey(value) {
  const key = idKey(value)
  if (key && key.length <= 256 && !/[\s\p{Cc}]/u.test(key)) return key
}

export function botKey(value) {
  const key = accountKey(value)
  if (
    key &&
    /^[\p{L}\p{N}_@+-][\p{L}\p{N}_@+.-]{0,127}$/u.test(key) &&
    !reservedIds.has(key.toLowerCase())
  )
    return key
}

export function eventActor(data) {
  if (data.message_sent) return
  if (data.post_type === "notice") return accountKey(data.operator_id)
  if (data.post_type !== "message" && data.post_type !== "request") return
  const actor = accountKey(data.user_id)
  if (data.sender?.user_id != null && accountKey(data.sender.user_id) !== actor) return
  return actor
}

const masterProperty = {
  get() {
    return Bot.isMasterEvent(this)
  },
  enumerable: false,
  configurable: false,
}

export function attachMasterProperty(event) {
  Object.defineProperty(event, "isMaster", masterProperty)
}
