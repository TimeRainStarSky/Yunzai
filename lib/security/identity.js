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

export function accountKey(value) {
  if (typeof value === "number" && Number.isSafeInteger(value)) return String(value)
  if (typeof value === "string" && value.length <= 256 && value && !/[\s\p{Cc}]/u.test(value))
    return value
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

export function cleanEvent(event) {
  const data = { ...event }
  for (const key of [
    "bot",
    "friend",
    "group",
    "member",
    "group_member",
    "reply",
    "recall",
    "getReply",
    "approve",
    "runtime",
    "isMaster",
    "is_admin",
    "is_owner",
    "isGroup",
    "isPrivate",
    "adapter_id",
    "adapter_name",
    "msg",
    "img",
    "atBot",
    "at",
    "hasAlias",
    "reply_id",
    "only_reply_at",
    "logText",
    "logFnc",
    "__proto__",
    "constructor",
    "prototype",
  ])
    delete data[key]
  if (data.sender && typeof data.sender === "object" && !Array.isArray(data.sender)) {
    const { isMaster, is_admin, is_owner, ...sender } = data.sender
    data.sender = sender
  } else delete data.sender
  return data
}

export function eventActor(data) {
  if (data.message_sent) return
  if (data.post_type === "notice") return accountKey(data.operator_id)
  if (data.post_type !== "message" && data.post_type !== "request") return
  const actor = accountKey(data.user_id)
  if (data.sender?.user_id != null && accountKey(data.sender.user_id) !== actor) return
  return actor
}
