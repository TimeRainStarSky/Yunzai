import { readFile } from "node:fs/promises"
import { createRequire } from "node:module"

const patched = new WeakSet(),
  publicRoute =
    /^(?:POST \/login(?:\/quick|\/code\/(?:request|check))?|GET \/plugin\/s\/[^/]+\/icon)\/?$/i

export default async function patchGuoba(entry) {
  try {
    const [source] = await Promise.all(
      ["server/interceptor/TokenInterceptor.js", "models/platform.js", "framework/index.js"].map(
        file => readFile(new URL(file, entry), "utf8"),
      ),
    )
    const code = source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g, "").replace(/\s+/g, ""),
      check = code.match(/check\(reg,req\)\{([\s\S]*?)returnreg\.test\(path\)/)?.[1]
    if (
      !check ||
      /to(?:Locale)?(?:Lower|Upper)Case|newRegExp/.test(check) ||
      !/newRegExp\((["'])\^\/api\/\.\*\1\)/.test(code) ||
      !/!include\.find\(\(?reg\)?=>this\.check\(reg,req\)\)/.test(code)
    )
      return

    const { cfg, Constant } = await import(new URL("models/platform.js", entry)),
      {
        GuobaApplication: App,
        autowired,
        Result,
      } = await import(new URL("framework/index.js", entry)),
      jwt = createRequire(entry)("jsonwebtoken"),
      run = App?.run
    if (patched.has(App) || ![run, cfg, Constant, autowired, Result, jwt.verify].every(Boolean))
      return

    patched.add(
      Object.assign(App, {
        run(args) {
          return run.call(this, {
            ...args,
            created(application) {
              args.created?.(application)
              application.app.use(`${(args.prefix || "").replace(/\/$/, "")}/api`, auth)
            },
          })
        },
      }),
    )

    async function auth({ method, path, query, headers }, res, next) {
      const route = `${method} ${path}`
      if (publicRoute.test(route)) return next()
      const token = query?.token || headers[Constant.TOKEN_KEY]
      let valid = false
      try {
        if (typeof token === "string" && token.length <= 4096)
          valid =
            token.length === 8
              ? /^GET \/plugin\/miao\/help\/theme\/(?:bg|main)\/?$/i.test(route) &&
                token === autowired("systemService").getLiteToken()
              : (await redis.get(`${Constant.REDIS_PREFIX}access-token:${token}`)) === token &&
                jwt.verify(token, cfg.getJwtSecret(), { algorithms: ["HS256"] })
      } catch {}
      return valid ? next() : res.status(401).json(Result.noLogin().toJSON())
    }
  } catch {}
}
