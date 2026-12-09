import assert from "node:assert/strict"
import { generateKeyPairSync, sign } from "node:crypto"
import { EventEmitter, once } from "node:events"
import { cp, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import WebSocket from "ws"

export const text = "security regression fixture"
const prefix = "yunzai-fixture-"

export async function fixture() {
  const root = await realpath(tmpdir())
  const directory = await mkdtemp(join(root, prefix))
  const previous = process.cwd()
  await cp(
    new URL("../../config/default_config/", import.meta.url),
    join(directory, "config/default_config"),
    { recursive: true },
  )
  await mkdir(join(directory, "config/config"))
  await mkdir(join(directory, "renderers"))
  await writeFile(
    join(directory, "config/config/bot.yaml"),
    "file_watch: false\nonline_msg_exp: 0\nupdate_time: 0\nlog_level: off\n",
  )
  await cp(new URL("../../package.json", import.meta.url), join(directory, "package.json"))
  process.chdir(directory)
  return {
    directory,
    async cleanup() {
      process.chdir(previous)
      const resolved = await realpath(directory)
      assert.equal(dirname(resolved), root)
      assert.equal(basename(resolved).startsWith(prefix), true)
      await rm(resolved, { recursive: true })
    },
  }
}

export async function until(read) {
  for (let attempt = 0; attempt < 200; attempt++) {
    const value = read()
    if (value) return value
    await delay(10)
  }
  assert.fail("timed out waiting for fixture")
}

export async function listen(server) {
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  return `127.0.0.1:${server.address().port}`
}

export function stopServer(server) {
  server.closeAllConnections?.()
  return new Promise(resolve => server.close(() => resolve()))
}

export function upgrade(url, options = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { handshakeTimeout: 4000, ...options })
    ws.once("open", () => resolve(ws))
    ws.once("error", reject)
    ws.once("unexpected-response", (request, response) => {
      response.resume()
      request.destroy()
      resolve(response.statusCode)
    })
  })
}

export class Socket extends EventEmitter {
  readyState = 1
  sent = []

  constructor(reply) {
    super()
    this.reply = reply
  }

  receive(packet) {
    this.emit("message", JSON.stringify(packet))
  }

  sendMsg(packet) {
    this.sent.push(packet)
    this.reply?.(packet, this)
  }

  ping() {
    if (!this.noPong) this.emit("pong")
  }

  terminate() {
    if (this.readyState === 3) return
    this.readyState = 3
    this.emit("close")
  }
}

export function tlsCredentials() {
  const der = (tag, ...parts) => {
    const body = Buffer.concat(parts)
    const size = body.length
    const length = size < 128 ? [size] : size < 256 ? [129, size] : [130, size >> 8, size & 255]
    return Buffer.concat([Buffer.from([tag, ...length]), body])
  }
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" })
  const algorithm = der(0x30, der(0x06, Buffer.from("2a8648ce3d040302", "hex")))
  const subject = der(
    0x30,
    der(
      0x31,
      der(0x30, der(0x06, Buffer.from("550403", "hex")), der(0x0c, Buffer.from("localhost"))),
    ),
  )
  const date = value => der(0x17, Buffer.from(value))
  const tbs = der(
    0x30,
    der(0x02, Buffer.from([1])),
    algorithm,
    subject,
    der(0x30, date("200101000000Z"), date("491231000000Z")),
    subject,
    publicKey.export({ format: "der", type: "spki" }),
  )
  const cert = der(
    0x30,
    tbs,
    algorithm,
    der(0x03, Buffer.from([0]), sign("sha256", tbs, privateKey)),
  )
  return {
    key: privateKey.export({ format: "pem", type: "pkcs8" }),
    cert: `-----BEGIN CERTIFICATE-----\n${cert.toString("base64")}\n-----END CERTIFICATE-----\n`,
  }
}
