import cfg from "../../lib/config/config.js"
import fetch from "node-fetch"
import { WebSocket } from "ws"
import { fileTypeFromBuffer } from "file-type"
import { botKey } from "../../lib/security/identity.js"

Bot.adapter.push(
  new (class SatoriAdapter {
    id = "Satori"
    name = "Satori"
    path = this.name
    timeout = 60000
    ws = null
    readyWs = null
    heartbeatTimer = null
    reconnectTimer = null

    load() {
      if (!cfg.satori?.enable) return

      this.httpEndpoint = cfg.satori.http_endpoint || "http://127.0.0.1:5140/satori/v1"
      this.wsEndpoint = cfg.satori.ws_endpoint || "ws://127.0.0.1:5140/satori/v1/events"
      this.token = cfg.satori.token && cfg.satori.token.trim() !== "" ? cfg.satori.token : null
      this.platform = cfg.satori.platform || "satori"
      this.timeout = cfg.satori.timeout || 60000
      this.heartbeatInterval = cfg.satori.heartbeat_interval || 10000

      this.connectWebSocket()
    }

    makeLog(msg) {
      return Bot.String(msg).replace(/base64:\/\/.*?(,|]|")/g, "base64://...$1")
    }

    async sendApi(method, params = {}, selfId, bot = Bot.connections.get(this.ws, this, selfId)) {
      if (!bot || !Bot.connections.current(bot)) throw new Error("Satori 登录无效或已断开")
      const url = `${this.httpEndpoint}/${method}`
      const headers = {
        "Content-Type": "application/json",
        "Satori-Platform": bot.platform,
        "Satori-User-ID": bot.self_id,
      }
      if (this.token) headers.Authorization = `Bearer ${this.token}`
      const signal = Bot.connections.botSignal(bot)
      if (!signal) throw new Error("Satori 登录已断开")

      try {
        const response = await fetch(url, {
          method: "POST",
          headers,
          body: JSON.stringify(params),
          signal: AbortSignal.any([signal, AbortSignal.timeout(this.timeout)]),
          redirect: "error",
        })
        if (!response.ok) throw new Error("Satori API 请求失败")
        return await response.json()
      } catch {
        throw new Error("Satori API 请求失败或登录已断开")
      }
    }

    async makeFile(file, opts) {
      file = await Bot.Buffer(file, {
        http: true,
        size: 10485760,
        ...opts,
      })
      if (Buffer.isBuffer(file)) {
        let mimeType = "image/jpeg"
        try {
          const type = await fileTypeFromBuffer(file)
          if (type?.mime) mimeType = type.mime
        } catch (err) {
          Bot.makeLog("error", ["文件类型检测错误", file, err])
        }
        return `data:${mimeType};base64,${file.toString("base64")}`
      }
      return file
    }

    async makeSatoriElements(msg) {
      if (!Array.isArray(msg)) msg = [msg]
      const elements = []

      for (let item of msg) {
        if (typeof item !== "object") {
          elements.push(item.toString())
          continue
        }

        if (!item.data) item = { type: item.type, data: { ...item, type: undefined } }

        switch (item.type) {
          case "text":
            elements.push(item.data.text || item.data.content || "")
            break
          case "at":
            if (item.data.qq === "all") {
              elements.push(`<at type="all"/>`)
            } else {
              elements.push(`<at id="${item.data.qq}"/>`)
            }
            break
          case "image":
          case "img":
            const imgSrc = await this.makeFile(item.data.file || item.data.url)
            elements.push(`<img src="${imgSrc}"/>`)
            break
          case "audio":
          case "record":
            const audioSrc = await this.makeFile(item.data.file || item.data.url)
            elements.push(`<audio src="${audioSrc}"/>`)
            break
          case "video":
            const videoSrc = await this.makeFile(item.data.file || item.data.url)
            elements.push(`<video src="${videoSrc}"/>`)
            break
          case "file":
            const fileSrc = await this.makeFile(item.data.file || item.data.url)
            elements.push(`<file src="${fileSrc}" title="${item.data.name || ""}"/>`)
            break
          case "reply":
            elements.push(`<quote id="${item.data.id}"/>`)
            break
          case "button":
            if (Array.isArray(item.data)) {
              // 处理按钮数组格式
              for (const row of item.data) {
                for (const btn of row) {
                  const btnText = btn.text || ""
                  const btnInput = btn.input || ""
                  elements.push(`<button id="${btnInput}">${btnText}</button>`)
                }
              }
            } else {
              const btnText = item.data.text || ""
              const btnId = item.data.id || item.data.input || ""
              elements.push(`<button id="${btnId}">${btnText}</button>`)
            }
            break
          case "node":
            const nodeElements = await this.makeSatoriElements(item.data)
            elements.push(`<message forward>${nodeElements.join("")}</message>`)
            break
          case "raw":
            elements.push(item.data)
            break
          default:
            if (item.data?.text) {
              elements.push(item.data.text)
            } else {
              elements.push(Bot.String(item))
            }
        }
      }

      return elements.join("")
    }

    async sendMsg(msg, channelId, selfId, bot = Bot.connections.get(this.ws, this, selfId)) {
      if (!bot) throw new Error("Satori 登录无效或已断开")
      const content = await this.makeSatoriElements(msg)
      if (!content.trim()) return

      return await bot.sendApi("message.create", {
        channel_id: channelId,
        content,
      })
    }

    async sendFriendMsg(data, msg) {
      Bot.makeLog(
        "info",
        `发送私聊消息：${this.makeLog(msg)}`,
        `${data.self_id} => ${data.user_id}`,
        true,
      )

      let channelId = data.channel_id

      if (!channelId || channelId === data.user_id) {
        try {
          const channel = await data.bot.sendApi("user.channel.create", {
            user_id: data.user_id,
          })
          channelId = channel.id
        } catch (err) {
          Bot.makeLog(
            "error",
            ["创建私聊频道失败，使用 user_id 作为 channel_id", err],
            data.self_id,
          )
          channelId = data.user_id
        }
      }

      return this.sendMsg(msg, channelId, data.self_id, data.bot)
    }

    sendGroupMsg(data, msg) {
      Bot.makeLog(
        "info",
        `发送群消息：${this.makeLog(msg)}`,
        `${data.self_id} => ${data.group_id}`,
        true,
      )
      return this.sendMsg(msg, data.channel_id || data.group_id, data.self_id, data.bot)
    }

    sendGuildMsg(data, msg) {
      Bot.makeLog(
        "info",
        `发送频道消息：${this.makeLog(msg)}`,
        `${data.self_id} => ${data.guild_id}-${data.channel_id}`,
        true,
      )
      return this.sendMsg(msg, data.channel_id, data.self_id, data.bot)
    }

    async recallMsg(data, message_id) {
      Bot.makeLog("info", `撤回消息：${message_id}`, data.self_id)
      if (!Array.isArray(message_id)) message_id = [message_id]
      const msgs = []
      for (const id of message_id) {
        try {
          await data.bot.sendApi("message.delete", {
            channel_id: data.channel_id,
            message_id: id,
          })
          msgs.push({ success: true, message_id: id })
        } catch (err) {
          msgs.push({ success: false, message_id: id, error: err })
        }
      }
      return msgs
    }

    parseElements(content) {
      const result = []
      if (!content) return result

      const elementRegex = /<(\w+)([^>]*)(?:\/>|>(.*?)<\/\1>)/g
      let lastIndex = 0
      let match

      while ((match = elementRegex.exec(content)) !== null) {
        if (match.index > lastIndex) {
          const text = content.slice(lastIndex, match.index)
          if (text.trim()) {
            result.push({ type: "text", text })
          }
        }

        const [, tagName, attributes, innerContent] = match
        const attrs = {}

        const attrRegex = /(\w+)="([^"]*)"/g
        let attrMatch
        while ((attrMatch = attrRegex.exec(attributes)) !== null) {
          attrs[attrMatch[1]] = attrMatch[2]
        }

        switch (tagName) {
          case "at":
            if (attrs.type === "all") {
              result.push({ type: "at", qq: "all" })
            } else if (attrs.id) {
              result.push({ type: "at", qq: attrs.id })
            }
            break
          case "img":
            result.push({ type: "image", url: attrs.src, file: attrs.src })
            break
          case "audio":
            result.push({ type: "record", url: attrs.src, file: attrs.src })
            break
          case "video":
            result.push({ type: "video", url: attrs.src, file: attrs.src })
            break
          case "file":
            result.push({ type: "file", url: attrs.src, file: attrs.src, name: attrs.title })
            break
          case "quote":
            result.push({ type: "reply", id: attrs.id })
            break
          case "button":
            result.push({ type: "button", id: attrs.id, text: innerContent || "" })
            break
          default:
            if (innerContent) {
              result.push({ type: "text", text: innerContent })
            }
        }

        lastIndex = elementRegex.lastIndex
      }

      if (lastIndex < content.length) {
        const text = content.slice(lastIndex)
        if (text.trim()) {
          result.push({ type: "text", text })
        }
      }

      return result
    }

    makeMsg(event) {
      const msg = {
        post_type: "message",
        message_type: event.channel?.type === 1 ? "private" : "group",
        sub_type: "normal",
        message_id: event.message?.id,
        user_id: event.user?.id,
        time: Math.floor((event.timestamp || Date.now()) / 1000),
        self_id: event.login?.user?.id,
        raw_message: event.message?.content || "",
        font: 0,
        sender: {
          user_id: event.user?.id,
          nickname: event.user?.name || event.user?.nick,
          card: event.member?.nick || "",
          role: event.member?.roles?.[0]?.name || "member",
        },
      }

      if (event.channel?.type === 1) {
        msg.detail_type = "private"
        msg.channel_id = event.channel.id
      } else {
        msg.detail_type = "group"
        msg.group_id = event.guild?.id || event.channel?.id
        msg.group_name = event.guild?.name || event.channel?.name
        msg.channel_id = event.channel?.id
      }

      if (event.guild && event.channel) {
        msg.guild_id = event.guild.id
        msg.channel_id = event.channel.id
        msg.channel_name = event.channel.name
        msg.guild = true
      }

      if (event.message?.content) {
        msg.message = this.parseElements(event.message.content)
      }

      return msg
    }

    makeArray(msg, bot) {
      msg.self_id = bot.self_id
      msg.platform = bot.platform
      msg.bot = bot

      if (msg.message_type === "group" && msg.group_id) {
        msg.group = this.pickGroup({ bot, channel_id: msg.channel_id }, msg.group_id)
      }

      if (msg.message_type === "private" && msg.user_id) {
        msg.friend = this.pickFriend({ bot, channel_id: msg.channel_id }, msg.user_id)
      }

      return msg
    }

    makeMessage(data) {
      switch (data.message_type) {
        case "private":
          Bot.makeLog(
            "info",
            `好友消息：[${data.sender.nickname}] ${data.raw_message}`,
            `${data.self_id} <= ${data.user_id}`,
            true,
          )
          break
        case "group":
          const group_name = data.group_name || data.bot.gl.get(data.group_id)?.group_name
          const user_name = data.sender.card || data.sender.nickname
          Bot.makeLog(
            "info",
            `群消息：${group_name ? `[${group_name}, ${user_name}] ` : `[${user_name}] `}${data.raw_message}`,
            `${data.self_id} <= ${data.group_id}, ${data.user_id}`,
            true,
          )
          break
        default:
          Bot.makeLog("warn", `未知消息类型：${data.message_type}`, data.self_id)
      }

      Bot.connections.dispatch(data.bot.ws, this, `${data.post_type}.${data.message_type}`, data)
    }

    pickFriend(data, user_id) {
      const i = {
        ...data.bot.fl.get(user_id),
        ...data,
        user_id,
        channel_id: data.channel_id || user_id,
        self_id: data.bot.self_id,
      }
      return {
        ...i,
        sendMsg: msg => this.sendFriendMsg(i, msg),
        getInfo: () => this.getFriendInfo(i),
        getAvatarUrl() {
          return this.avatar || `https://api.dicebear.com/7.x/identicon/svg?seed=${user_id}`
        },
      }
    }

    pickMember(data, group_id, user_id) {
      const i = {
        ...data.bot.fl.get(user_id),
        ...data.bot.gml.get(group_id)?.get(user_id),
        ...data,
        group_id,
        user_id,
      }
      return {
        ...this.pickFriend(data, user_id),
        ...i,
        getInfo: () => this.getGroupMemberInfo(i),
      }
    }

    pickGroup(data, group_id) {
      const i = {
        ...data.bot.gl.get(group_id),
        ...data,
        group_id,
        channel_id: data.channel_id || group_id,
        self_id: data.bot.self_id,
      }
      return {
        ...i,
        sendMsg: msg => this.sendGroupMsg(i, msg),
        pickMember: user_id => this.pickMember(data, group_id, user_id),
        getInfo: () => this.getGroupInfo(i),
        getMemberList: () => this.getGroupMemberList(i),
      }
    }

    makeBot(login, ws, platform) {
      const bot = {
        uin: login.user?.id,
        self_id: login.user?.id,
        ws,
        platform,
        status: login.status,
        adapter: this,
        stat: { sent: 0, recv: 0 },
        version: {
          id: this.id,
          name: this.name,
          version: "1.0.0",
        },
        fl: new Map(),
        gl: new Map(),
        gml: new Map(),
      }

      bot.sendApi = (method, params) => this.sendApi(method, params, bot.self_id, bot)
      bot.sendFriendMsg = msg => this.sendFriendMsg({ ...msg, bot }, msg.message)
      bot.sendGroupMsg = msg => this.sendGroupMsg({ ...msg, bot }, msg.message)
      bot.sendGuildMsg = msg => this.sendGuildMsg({ ...msg, bot }, msg.message)
      bot.recallMsg = (channel_id, message_id) => this.recallMsg({ channel_id, bot }, message_id)
      bot.pickFriend = this.pickFriend.bind(this, { bot })
      bot.pickUser = bot.pickFriend
      bot.pickGroup = this.pickGroup.bind(this, { bot })
      bot.pickMember = this.pickMember.bind(this, { bot })

      bot.info = bot
      return bot
    }

    loginScope(login) {
      const platform = botKey(login?.platform ?? this.platform)
      if (platform) return `${this.path}/${platform}`
    }

    ensureBot(login, ws) {
      const scope = this.loginScope(login)
      const selfId = login?.user?.id
      if (!scope || selfId == null) return
      if (login.status === 0) {
        const existing = Bot.connections.get(ws, this, selfId, scope)
        if (existing) Bot.connections.remove(ws, this, selfId, existing)
        return
      }
      const registration = Bot.connections.reserve(
        ws,
        this,
        selfId,
        () => this.makeBot(login, ws, scope.split("/").at(-1)),
        scope,
      )
      if (!registration) return
      const { bot, fresh } = registration
      bot.status = login.status
      if (fresh && Bot.connections.ready(ws, this, bot)) {
        Bot.connections.dispatch(ws, this, `connect.${selfId}`, { self_id: selfId })
        Bot.emit("online", bot)
        Bot.makeLog("mark", "Satori Bot 已连接", selfId)
      }
      return bot
    }

    // WebSocket
    connectWebSocket() {
      const oldWs = this.ws
      this.ws = null
      if (this.reconnectTimer) {
        clearTimeout(this.reconnectTimer)
        this.reconnectTimer = null
      }
      if (oldWs) {
        this.stopHeartbeat()
        Bot.cleanupBotConnection(oldWs)
        oldWs.terminate()
      }
      this.readyWs = null

      let ws
      try {
        ws = new WebSocket(this.wsEndpoint, { handshakeTimeout: 15000 })
      } catch {
        Bot.makeLog("error", "Satori WebSocket 地址无效", "Satori")
        return
      }
      this.ws = ws
      let readyTimer

      ws.on("open", () => {
        Bot.makeLog("mark", "Satori WebSocket 连接成功", "Satori")
        if (this.ws !== ws) return

        const identifyBody = {}

        if (this.token) {
          identifyBody.token = this.token
        }

        if (
          !Bot.connections.open(ws, this, {
            message: raw => {
              if (this.ws !== ws) return
              this.handleWebSocketMessage(JSON.parse(raw), ws)
              if (this.readyWs === ws) clearTimeout(readyTimer)
            },
          })
        )
          return
        readyTimer = setTimeout(() => Bot.connections.terminate(ws, this), 15000).unref()
        ws.send(
          JSON.stringify({
            op: 3, // IDENTIFY
            body: identifyBody,
          }),
        )

        this.startHeartbeat(ws)
      })

      ws.once("close", () => {
        clearTimeout(readyTimer)
        Bot.cleanupBotConnection(ws)
        if (this.ws !== ws) return
        this.stopHeartbeat()
        this.ws = null
        this.readyWs = null

        // 重连
        this.reconnectTimer = setTimeout(() => {
          this.reconnectTimer = null
          if (!this.ws) {
            Bot.makeLog("info", "尝试重连 Satori WebSocket", "Satori")
            this.connectWebSocket()
          }
        }, 5000).unref()
      })

      ws.on("error", () => {
        Bot.makeLog("error", "Satori WebSocket 连接失败", "Satori")
        Bot.connections.terminate(ws, this)
      })
    }

    handleWebSocketMessage(message, ws) {
      if (ws !== this.ws || !Bot.connections.signal(ws, this)) return
      switch (message?.op) {
        case 0: // EVENT
          if (this.readyWs === ws && message.body) {
            const event = message.body
            if (event.type === "login-added" || event.type === "login-updated") {
              this.ensureBot(event.login, ws)
            } else if (event.type === "login-removed") {
              const scope = this.loginScope(event.login)
              const id = event.login?.user?.id
              const bot = scope && Bot.connections.get(ws, this, id, scope)
              if (bot) Bot.connections.remove(ws, this, id, bot)
            } else if (event.type === "message-created") {
              const scope = this.loginScope(event.login)
              const bot = scope && Bot.connections.get(ws, this, event.login?.user?.id, scope)
              if (bot) {
                const yunzaiMsg = this.makeMsg(event)
                this.makeArray(yunzaiMsg, bot)
                this.makeMessage(yunzaiMsg)
              }
            }
          }
          break

        case 2: // PONG
          this.awaitingPong = false
          break

        case 4: // READY
          if (this.readyWs !== ws && Array.isArray(message.body?.logins)) {
            this.readyWs = ws
            for (const login of message.body.logins) this.ensureBot(login, ws)
          }
          break

        case 5: // META
          break
      }
    }

    startHeartbeat(ws = this.ws) {
      this.stopHeartbeat()
      this.awaitingPong = false
      this.heartbeatTimer = setInterval(() => {
        if (this.ws === ws && ws?.readyState === WebSocket.OPEN) {
          if (this.awaitingPong) return Bot.connections.terminate(ws, this)
          this.awaitingPong = true
          ws.send(JSON.stringify({ op: 1 })) // PING
        }
      }, this.heartbeatInterval).unref()
    }

    stopHeartbeat() {
      if (this.heartbeatTimer) {
        clearInterval(this.heartbeatTimer)
        this.heartbeatTimer = null
      }
    }
  })(),
)
