import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { cp, mkdir, writeFile } from "node:fs/promises"
import { createServer } from "node:net"
import { fileURLToPath } from "node:url"
import test from "node:test"
import { fixture, listen, stopServer, until } from "./helpers.js"

function mockRedis() {
  const sockets = new Set()
  const server = createServer(socket => {
    sockets.add(socket)
    socket.on("error", () => {})
    socket.once("close", () => sockets.delete(socket))
    let buffer = ""
    socket.on("data", chunk => {
      buffer += chunk
      let end
      while ((end = buffer.indexOf("\r\n")) !== -1) {
        const count = Number(buffer.slice(1, end))
        const parts = buffer.split("\r\n")
        if (parts.length <= count * 2) break
        const command = parts[2].toUpperCase()
        if (command === "PING") {
          const payload = parts[4]
          socket.write(count > 1 ? `$${Buffer.byteLength(payload)}\r\n${payload}\r\n` : "+PONG\r\n")
        } else if (command === "GET") socket.write("$-1\r\n")
        else socket.write("+OK\r\n")
        buffer = parts.slice(count * 2 + 1).join("\r\n")
      }
    })
  })
  return {
    server,
    stop() {
      for (const socket of sockets) socket.destroy()
      return stopServer(server)
    },
  }
}

test("Node 进程级烟测：启动、停止、重新启动及内置插件加载", { timeout: 20000 }, async context => {
  const sandbox = await fixture()
  const redis = mockRedis()
  let child
  context.after(async () => {
    if (child && child.exitCode === null && child.signalCode === null) {
      const stopped = once(child, "close")
      child.kill()
      await stopped
    }
    await redis.stop()
    await sandbox.cleanup()
  })
  await listen(redis.server)
  await writeFile(
    "config/config/redis.yaml",
    `host: 127.0.0.1\nport: ${redis.server.address().port}\n`,
  )
  await mkdir("lib")
  await mkdir("plugins")
  await cp(new URL("../../lib/events", import.meta.url), "lib/events", { recursive: true })
  for (const name of ["adapter", "other", "system"])
    await cp(new URL(`../../plugins/${name}`, import.meta.url), `plugins/${name}`, {
      recursive: true,
    })
  const app = fileURLToPath(new URL("../../app.js", import.meta.url))
  const env = { ...process.env, FORCE_TTY: "", app_type: "" }
  const secret = "Bearer fixture-runtime"
  const writeConfig = port =>
    writeFile(
      "config/config/server.yaml",
      `host: 127.0.0.1\nport: ${port}\nauth:\n  Authorization: ${secret}\n`,
    )
  for (let cycle = 0; cycle < 2; cycle++) {
    await writeConfig(0)
    child = spawn(process.execPath, [app], {
      cwd: sandbox.directory,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    })
    let output = ""
    child.stdout.on("data", chunk => {
      output += chunk
    })
    child.stderr.on("data", chunk => {
      output += chunk
    })
    const stopped = once(child, "close")
    const port = await until(
      () =>
        /http:\/\/\[127\.0\.0\.1\]:(\d+)/.exec(output)?.[1] ||
        (child.exitCode !== null && "exited"),
    )
    assert.notEqual(port, "exited", output)
    const base = `http://127.0.0.1:${port}`
    let status
    const ping = setInterval(async () => {
      const response = await fetch(`${base}/`, {
        redirect: "manual",
        signal: AbortSignal.timeout(500),
      }).catch(() => undefined)
      if (response?.status === 401) status = response.status
    }, 50)
    try {
      await until(() => status)
    } finally {
      clearInterval(ping)
    }
    assert.equal(
      (await fetch(`${base}/`, { headers: { Authorization: secret }, redirect: "manual" })).status,
      302,
    )
    assert.equal(
      (await fetch(`${base}/exit`, { headers: { Authorization: secret }, redirect: "manual" }))
        .status,
      302,
    )
    await writeConfig(port)
    const stop = spawn(process.execPath, [app, "stop"], {
      cwd: sandbox.directory,
      env,
      stdio: "ignore",
    })
    assert.equal((await once(stop, "close"))[0], 0)
    assert.equal((await stopped)[0], 1, output)
    assert.doesNotMatch(output, /适配器加载错误|插件加载错误/)
    assert.equal(output.includes(secret), false)
  }
})
