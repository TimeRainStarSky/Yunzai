import assert from "node:assert/strict"
import test from "node:test"
import { authMode, checkServerAccess, isLoopback } from "../../lib/security/server.js"

const header = { host: "localhost:2536" }
const auth = { Authorization: "Bearer policy-fixture", "X-Service-Token": "fixture-service-token" }
const valid = {
  ...header,
  authorization: auth.Authorization,
  "x-service-token": auth["X-Service-Token"],
}

function check(
  address,
  {
    path = "/health",
    method = "GET",
    headers = header,
    ready = true,
    encrypted = false,
    auth,
    upgrade,
  } = {},
) {
  return checkServerAccess(
    { url: path, method, socket: { remoteAddress: address, encrypted }, headers },
    { ready, auth, upgrade },
  )
}

test("无鉴权只允许 IPv4/IPv6 直连回环", () => {
  for (const address of [
    "127.0.0.1",
    "127.3.5.8",
    "::1",
    "::ffff:127.0.0.1",
    "0:0:0:0:0:ffff:7f01:abcd",
  ]) {
    assert.equal(isLoopback(address), true)
    for (const upgrade of [false, true]) assert.equal(check(address, { upgrade }).ok, true)
  }
})

test("公网、私网、映射私网及未知来源不是回环", () => {
  for (const address of [
    "203.0.113.7",
    "2001:db8::7",
    "10.1.2.3",
    "172.17.0.2",
    "192.168.1.2",
    "169.254.5.7",
    "100.64.1.2",
    "fe80::1",
    "fd00::1",
    "::ffff:172.17.0.2",
    "::",
    undefined,
    "127.0.0.1suffix",
    "::1%zone",
  ]) {
    assert.equal(isLoopback(address), false)
    assert.equal(check(address).status, 403)
    assert.equal(check(address, { path: "/File/resource" }).status, 403)
  }
  assert.equal(check(undefined, { auth, headers: valid }).status, 403)
})

test("转发请求头不授予本地信任；已认证的网关可转发", () => {
  for (const name of ["x-forwarded-for", "x-forwarded-host", "x-real-ip", "forwarded", "via"]) {
    const headers = { ...valid, [name]: "127.0.0.1" }
    assert.equal(check("203.0.113.7", { headers }).status, 403)
    assert.equal(check("127.0.0.1", { headers, upgrade: true }).status, 403)
    assert.equal(check("127.0.0.1", { headers, auth }).ok, true)
  }
})

test("无凭据时拒绝非本机 Host 及跨站浏览器访问", () => {
  for (const headers of [
    { host: "external.test" },
    {},
    { ...header, origin: "https://other.test" },
    { ...header, "sec-fetch-site": "cross-site" },
  ])
    assert.equal(check("::1", { headers }).status, 403)
  const headers = { host: "[::1]:2536", origin: "https://[::1]:2536" }
  assert.equal(check("::1", { headers, encrypted: true, upgrade: true }).ok, true)
})

test("配置的所有凭据均须匹配；无效配置与未就绪均 fail closed", () => {
  assert.equal(authMode({}), "local")
  assert.equal(authMode(null), "local")
  assert.equal(authMode(auth), "authenticated")
  for (const invalid of [
    [],
    false,
    "",
    "value",
    1,
    { Authorization: "" },
    { Authorization: 5 },
    { Authorization: " " },
    { Authorization: "new\nline" },
    { Authorization: "first", authorization: "second" },
  ]) {
    assert.equal(authMode(invalid), "invalid")
    for (const upgrade of [false, true])
      assert.equal(check("127.0.0.1", { auth: invalid, upgrade }).status, 503)
    assert.equal(check("127.0.0.1", { auth: invalid, path: "/File/resource" }).status, 503)
  }
  assert.equal(check("127.0.0.1", { auth, ready: false, headers: valid }).status, 503)
  for (const upgrade of [false, true]) {
    assert.equal(check("2001:db8::1", { auth, upgrade, headers: valid }).ok, true)
    assert.equal(check("127.0.0.1", { auth, upgrade }).status, 401)
    assert.equal(
      check("127.0.0.1", { auth, upgrade, headers: { ...valid, authorization: "wrong" } }).status,
      401,
    )
  }
})

test("WS 兼容单值查询鉴权；HTTP 与重复凭据拒绝", () => {
  const path = `/echo?${new URLSearchParams(auth)}`
  assert.equal(check("127.0.0.1", { auth, path, upgrade: true }).ok, true)
  assert.equal(check("127.0.0.1", { auth, path }).status, 401)
  assert.equal(
    check("127.0.0.1", { auth, path: `${path}&Authorization=duplicate`, upgrade: true }).status,
    401,
  )
  assert.equal(
    check("127.0.0.1", {
      auth,
      path,
      upgrade: true,
      headers: { ...header, authorization: "wrong" },
    }).status,
    401,
  )
})

test("只有独立、规范的单文件 GET/HEAD 能免凭据", () => {
  for (const method of ["GET", "HEAD"])
    assert.equal(
      check("203.0.113.7", { method, auth, path: "/File/test%20file.png" }).file,
      "test%20file.png",
    )
  for (const path of [
    "/File",
    "/file/item",
    "/Files/item",
    "/File/item/",
    "/File/two/parts",
    "/File/name%2Fpart",
    "/File/%61",
    "/File/../health",
    "/File/%2e%2E/health",
    "//File/item",
    "http://localhost/File/item",
  ])
    assert.equal(check("127.0.0.1", { auth, path }).ok, false, path)
  assert.equal(check("127.0.0.1", { auth, path: "/File/item", method: "POST" }).status, 401)
  assert.equal(check("127.0.0.1", { auth, path: "/File/item", upgrade: true }).status, 401)
})

test("普通 HTTP 不解析查询参数，WS Upgrade 保留路由参数", () => {
  const path = "/health?mode=fast&mode=debug"
  const options = { path, auth, headers: valid }
  const http = check("192.0.2.4", options)
  assert.equal(http.ok, true)
  assert.equal(http.path, "/health")
  assert.equal(http.query, undefined)

  const ws = check("192.0.2.4", { ...options, upgrade: true })
  assert.equal(ws.ok, true)
  assert.deepEqual(ws.query.getAll("mode"), ["fast", "debug"])
})
