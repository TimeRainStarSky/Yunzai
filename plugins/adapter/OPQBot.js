import { randomInt } from "node:crypto"
import { accountKey } from "../../lib/security/identity.js"

Bot.adapter.push(
  new (class OPQBotAdapter {
    id = "QQ"
    name = "OPQBot"
    path = this.name
    timeout = 60000
    CommandId = {
      FriendImage: 1,
      GroupImage: 2,
      FriendVoice: 26,
      GroupVoice: 29,
    }

    sendApi(id, CgiCmd, CgiRequest, bot = Bot.bots[id]) {
      if (!bot || bot.adapter !== this) return Promise.reject(new Error("Bot 连接不可用"))
      const ReqId = randomInt(2 ** 47)
      const request = { BotUin: String(id), CgiCmd, CgiRequest, ReqId }
      return Bot.connections
        .request(bot.ws, this, bot, String(ReqId), request, this.timeout)
        .then(data => {
          if (data.CgiBaseResponse?.Ret !== 0)
            throw Bot.makeError(data.CgiBaseResponse?.ErrMsg, request, { error: data })
          return data
        })
    }

    makeLog(msg) {
      return Bot.String(msg).replace(/base64:\/\/.*?"/g, 'base64://..."')
    }

    async uploadFile(id, type, file, bot = Bot.bots[id]) {
      const opts = { CommandId: this.CommandId[type] }

      file = await Bot.Buffer(file, {
        http: true,
        size: 10485760,
      })
      if (Buffer.isBuffer(file)) opts.Base64Buf = file.toString("base64")
      else if (file.match(/^https?:\/\//)) opts.FileUrl = file
      else opts.FilePath = file

      return (await this.sendApi(id, "PicUp.DataUp", opts, bot)).ResponseData
    }

    async sendMsg(send, upload, msg) {
      if (!Array.isArray(msg)) msg = [msg]
      const message = {
        Content: "",
        Images: [],
        AtUinLists: [],
      }

      for (let i of msg) {
        if (typeof i !== "object") i = { type: "text", text: i }

        switch (i.type) {
          case "text":
            message.Content += i.text
            break
          case "image":
            message.Images.push(await upload("Image", i.file))
            break
          case "record":
            message.Voice = await upload("Voice", i.file)
            break
          case "at":
            message.AtUinLists.push({ Uin: i.qq })
            break
          case "video":
          case "file":
          case "face":
          case "reply":
          case "button":
            continue
          case "node":
            await Bot.sendForwardMsg(msg => this.sendMsg(send, upload, msg), i.data)
            continue
          case "raw":
            for (const key in i.data) message[key] = i.data[key]
            continue
          default:
            message.Content += Bot.String(i)
        }
      }

      return send(message)
    }

    sendFriendMsg(data, msg) {
      Bot.makeLog(
        "info",
        `发送好友消息：${this.makeLog(msg)}`,
        `${data.self_id} => ${data.user_id}`,
        true,
      )
      return this.sendMsg(
        msg =>
          data.bot.sendApi("MessageSvc.PbSendMsg", {
            ToUin: data.user_id,
            ToType: 1,
            ...msg,
          }),
        (type, file) => this.uploadFile(data.self_id, `Friend${type}`, file, data.bot),
        msg,
      )
    }

    sendMemberMsg(data, msg) {
      Bot.makeLog(
        "info",
        `发送群员消息：${this.makeLog(msg)}`,
        `${data.self_id} => ${data.group_id}, ${data.user_id}`,
        true,
      )
      return this.sendMsg(
        msg =>
          data.bot.sendApi("MessageSvc.PbSendMsg", {
            ToUin: data.user_id,
            GroupCode: data.group_id,
            ToType: 3,
            ...msg,
          }),
        (type, file) => this.uploadFile(data.self_id, `Friend${type}`, file, data.bot),
        msg,
      )
    }

    sendGroupMsg(data, msg) {
      Bot.makeLog(
        "info",
        `发送群消息：${this.makeLog(msg)}`,
        `${data.self_id} => ${data.group_id}`,
        true,
      )
      let ReplyTo
      if (data.message_id && data.seq && data.time)
        ReplyTo = {
          MsgSeq: data.seq,
          MsgTime: data.time,
          MsgUid: data.message_id,
        }

      return this.sendMsg(
        msg =>
          data.bot.sendApi("MessageSvc.PbSendMsg", {
            ToUin: data.group_id,
            ToType: 2,
            ReplyTo,
            ...msg,
          }),
        (type, file) => this.uploadFile(data.self_id, `Group${type}`, file, data.bot),
        msg,
      )
    }

    pickFriend(id, user_id, bot = Bot.bots[id]) {
      const i = {
        ...bot.fl.get(user_id),
        self_id: id,
        bot,
        user_id: user_id,
      }
      return {
        ...i,
        sendMsg: this.sendFriendMsg.bind(this, i),
        getAvatarUrl() {
          return `https://q.qlogo.cn/g?b=qq&s=0&nk=${user_id}`
        },
      }
    }

    pickMember(id, group_id, user_id, bot = Bot.bots[id]) {
      const i = {
        ...bot.fl.get(user_id),
        self_id: id,
        bot,
        user_id: user_id,
        group_id: group_id,
      }
      return {
        ...this.pickFriend(id, user_id, bot),
        ...i,
        sendMsg: this.sendMemberMsg.bind(this, i),
      }
    }

    pickGroup(id, group_id, bot = Bot.bots[id]) {
      const i = {
        ...bot.gl.get(group_id),
        self_id: id,
        bot,
        group_id: group_id,
      }
      return {
        ...i,
        sendMsg: this.sendGroupMsg.bind(this, i),
        pickMember: user_id => this.pickMember(id, group_id, user_id, bot),
        getAvatarUrl() {
          return `https://p.qlogo.cn/gh/${group_id}/${group_id}/0`
        },
      }
    }

    makeMessage(bot, event) {
      const data = {
        event,
        bot,
        self_id: bot.self_id,
        post_type: "message",
        message_id: event.MsgHead.MsgUid,
        seq: event.MsgHead.MsgSeq,
        time: event.MsgHead.MsgTime,
        user_id: event.MsgHead.SenderUin,
        sender: {
          user_id: event.MsgHead.SenderUin,
          nickname: event.MsgHead.SenderNick,
        },
        message: [],
        raw_message: "",
      }

      if (event.MsgBody.AtUinLists)
        for (const i of event.MsgBody.AtUinLists) {
          data.message.push({
            type: "at",
            qq: i.Uin,
            data: i,
          })
          data.raw_message += `[提及：${i.Uin}]`
        }

      if (event.MsgBody.Content) {
        data.message.push({
          type: "text",
          text: event.MsgBody.Content,
        })
        data.raw_message += event.MsgBody.Content
      }

      if (event.MsgBody.Images)
        for (const i of event.MsgBody.Images) {
          data.message.push({
            type: "image",
            url: i.Url,
            data: i,
          })
          data.raw_message += `[图片：${i.Url}]`
        }

      return data
    }

    makeFriendMessage(bot, data) {
      if (!data?.MsgBody) return
      data = this.makeMessage(bot, data)
      data.message_type = "private"

      if (!bot.fl.has(data.user_id)) bot.fl.set(data.user_id, data.sender)

      Bot.makeLog(
        "info",
        `好友消息：[${data.sender.nickname}] ${data.raw_message}`,
        `${data.self_id} <= ${data.user_id}`,
        true,
      )
      Bot.connections.dispatch(bot, `${data.post_type}.${data.message_type}`, data)
    }

    makeGroupMessage(bot, data) {
      if (!data?.MsgBody) return
      data = this.makeMessage(bot, data)
      data.message_type = "group"
      data.sender.card = data.event.MsgHead.GroupInfo.GroupCard
      data.group_id = data.event.MsgHead.GroupInfo.GroupCode
      data.group_name = data.event.MsgHead.GroupInfo.GroupName

      if (!bot.gl.has(data.group_id))
        bot.gl.set(data.group_id, { group_id: data.group_id, group_name: data.group_name })
      let gml = bot.gml.get(data.group_id)
      if (!gml) {
        gml = new Map()
        bot.gml.set(data.group_id, gml)
      }
      if (!gml.has(data.user_id)) gml.set(data.user_id, data.sender)

      Bot.makeLog(
        "info",
        `群消息：[${data.group_name}, ${data.sender.nickname}] ${data.raw_message}`,
        `${data.self_id} <= ${data.group_id}, ${data.user_id}`,
        true,
      )
      Bot.connections.dispatch(bot, `${data.post_type}.${data.message_type}`, data)
    }

    makeEvent(bot, data) {
      switch (data.EventName) {
        case "ON_EVENT_FRIEND_NEW_MSG":
          this.makeFriendMessage(bot, data.EventData)
          break
        case "ON_EVENT_GROUP_NEW_MSG":
          this.makeGroupMessage(bot, data.EventData)
          break
        default:
          break
      }
    }

    makeBot(id, ws) {
      const registration = Bot.connections.reserve(ws, this, id, () => ({
        adapter: this,
        ws,

        uin: id,
        info: { id },
        get nickname() {
          return this.info.nickname
        },
        get avatar() {
          return `https://q.qlogo.cn/g?b=qq&s=0&nk=${this.uin}`
        },

        version: {
          id: this.id,
          name: this.name,
          version: this.version,
        },
        stat: { start_time: Date.now() / 1000 },

        sendApi: (command, request) => this.sendApi(id, command, request, registration.bot),
        pickFriend: user_id => this.pickFriend(id, user_id, registration.bot),
        get pickUser() {
          return this.pickFriend
        },
        getFriendMap() {
          return this.fl
        },
        fl: new Map(),

        pickMember: (group_id, user_id) => this.pickMember(id, group_id, user_id, registration.bot),
        pickGroup: group_id => this.pickGroup(id, group_id, registration.bot),
        getGroupMap() {
          return this.gl
        },
        gl: new Map(),
        gml: new Map(),
      }))
      if (!registration?.fresh || !Bot.connections.ready(ws, this, registration.bot)) return

      Bot.makeLog("mark", `${this.name}(${this.id}) ${this.version} 已连接`, id)
      Bot.connections.dispatch(registration.bot, `connect.${id}`, { self_id: id })
      return registration.bot
    }

    message(raw, ws) {
      const data = JSON.parse(raw)
      if (!data || typeof data !== "object") return
      if (data.CurrentPacket) {
        const id = data.CurrentQQ
        const packet = data.CurrentPacket
        let bot = Bot.connections.get(ws, this, id)
        if (!bot) {
          if (
            typeof packet.EventName !== "string" ||
            !packet.EventName.startsWith("ON_EVENT_") ||
            !packet.EventData ||
            typeof packet.EventData !== "object"
          )
            return
          bot = this.makeBot(id, ws)
        }
        if (bot) return this.makeEvent(bot, packet)
      } else if (data.CgiBaseResponse && accountKey(data.ReqId)) {
        return Bot.connections.resolve(
          ws,
          this,
          accountKey(data.ReqId),
          data,
          data.CurrentQQ ?? data.BotUin,
        )
      }
    }

    load() {
      if (!Array.isArray(Bot.wsf[this.path])) Bot.wsf[this.path] = []
      Bot.wsf[this.path].push(ws =>
        Bot.connections.open(ws, this, {
          heartbeat: 30000,
          message: data => this.message(data, ws),
        }),
      )
    }
  })(),
)
