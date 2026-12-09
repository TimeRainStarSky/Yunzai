# Guoba 独立联动方案

审阅版本：`guoba-yunzai/guoba-plugin` `1.4.2`，官方仓库 `eab9cb27c0a4af105307568a84fee33ba6413b95`。此仓库未内置部署中的 Guoba。这里只完成 Yunzai 的共享入口边界，不代表该版本或其他版本的 Guoba 原生会话、管理接口已经修复或联调。

## 已确认的集成

- `server/index.js`：`server.helloTRSS` 为真时复用 `Bot.express` 和 `Bot.server`；自定义挂载前缀通过中间件重写至实际前缀。旧版向 `skip_auth` 注册整个面板前缀，本补丁不再读取这些条目。静态文件、登录页、登录 API 和管理 API 使用同一 HTTP 应用。审阅版本未发现 Guoba 单独注册 WebSocket 处理器。
- `server/helper/listen.js`：独立模式创建自己的 HTTP 监听，不受 Yunzai 策略保护；不要发布该端口。推荐共享模式 + 已鉴权的私有后端，临时使用独立模式必须限制为直连回环并在该 Guoba 服务上应用独立的鉴权。
- `server/interceptor/TokenInterceptor.js`：Guoba 会话来自 `Constant.TOKEN_KEY` 或查询参数，检查 Redis 中是否存在会话并验签。其路由正则粒度和匹配规则与 Express 不完全相同；旧版的登录/辅助例外范围过大。`server/service/both/LoginService.js` 普通会话 Redis TTL 为 24 小时；快速登录和验证码分别为 180 秒、300 秒。JWT 未显式设置 `exp`；快速登录读取/删除分离；注销删除 Redis 会话。验证码登录控制器会把验证码写进日志。

## 建议单独提交给 Guoba 的改动

1. **`server/index.js` 与 `server/helper/listen.js`**：删除对 `skip_auth` 的注册。在独立模式绑定回环、使用独立准入检查，并防止代理转发成为本机授权。保留正确配置的共享挂载和静态资源。管理网关认证不向 Guoba 隐式传递管理员角色。
2. **`server/interceptor/TokenInterceptor.js` 与 `framework/src/core/RestController.js`**：在挂载重写之后、控制器之前注册 API 默认拒绝中间件。让 Express 同一挂载的路由匹配决定 API 归属，避免依赖独立正则的大小写、前缀和尾斜杠规则。仅向具体的 `POST` 登录端点开放会话前访问：`/login`、`/login/quick`、`/login/code/request`、`/login/code/check`。若登录页确实依赖无会话图标，仅对审计后的图标资源路由开放 `GET/HEAD`。重新审计 `HelperController`；端口释放等改变状态的动作不能是普通公开例外。静态资源与 API 分区，不能因 URL 解析差异落到另一个处理器。
3. **会话与管理权限**：校验类型、长度、目的及短有效期，校验签名（限制算法）、用途、过期时间和 Redis 会话标识，撤销时必须即时拒绝。管理端点用请求内已验证的管理员会话；在 `PluginController`、`ConfigController`、`SystemController`、`BotController` 和文件接口注册、卸载、更新、配置、权限设置、文件、重启动作时显式要求该角色。弱令牌不许访问管理端点：需要时仅限准确的只读主题资源，并使用单独的资源用途。移除管理 Token 的普通 URL 查询支持，短登录码只用于兑换，不作为会话令牌。
4. **`LoginService.js`、`LoginController.js`、`apps/helper.js`**：等待 Redis 会话创建成功再返回带 `exp`、唯一会话 ID 和用途的签名会话；注销等待撤销写入完成。使用密码学随机数、原子的一次性兑换、较短 TTL、登录频率限制与失败计数。快速登录短码用 `GETDEL` 等原子消费；共享验证码使用原子比较并删除。登录码只经受信的本机或经校验的管理员渠道交付，不在持久化日志中输出。移除登录请求原始头、Cookie、正文、完整 URL 和令牌日志。
5. **联调和发布前置条件**：安装到隔离的 Yunzai 实例，使用临时 Redis / Valkey 与模拟控制器，验证共享和独立模式的静态资源、登录、过期、撤销和错误会话；覆盖自定义前缀、路由大小写、尾斜杠和方法边界。验证安装、卸载、更新、配置、文件、重启只走模拟处理器，不执行真实管理命令。测试真实浏览器通过已认证网关加载资源并发现正确的 API 端点；不要把 Yunzai 密钥带进前端。未通过时禁止公开面板。
