/**
 * 保护 vendors/loomy/api.ts：信封以 code 而非 HTTP 状态判定、
 * 二维码 uuid 的两种 HTML 形态、微信长轮询的状态映射、
 * productRead 把 100002 报成 code、签到读 alreadyProcessed/dailyQuota，
 * 以及缺 session 的登录答复抛错。全部用 cannedFetch 驱动，不联网。
 */

import { describe, expect, test } from "bun:test"
import { SignInExpiredError, VendorError } from "../src/core/errors.ts"
import {
  bindCheckCode,
  bindSendMsg,
  bindSkip,
  bindWechat,
  chatHeaders,
  chatIdsFor,
  deviceIdFor,
  checkinDailyOnWeb,
  rewriteOversizeFailure,
  webSessionOf,
  claimDailyQuota,
  claimOnboardingTasks,
  extractUuid,
  fetchCatalog,
  fetchOnboarding,
  type LoomyQrStatus,
  loginWithSmsCode,
  parseEnvelope,
  pollWechat,
  productRead,
  sendSmsCode,
} from "../src/vendors/loomy/api.ts"
import { at, cannedFetch, headersOf, jsonFail, jsonOk, rejectionError, textBody } from "./helpers.ts"

const ACCESS = "sess-1"
const KEYS = { accessKeyId: "ak-test", accessKeySecret: "sk-test" }

describe("parseEnvelope", () => {
  test("成功信封解出 data", () => {
    expect(parseEnvelope({ code: "000000", desc: "ok", data: { a: 1 } })).toStrictEqual({
      ok: true,
      code: "000000",
      message: "ok",
      data: { a: 1 },
    })
    expect(parseEnvelope({ code: "000000" })).toStrictEqual({
      ok: true,
      code: "000000",
      message: "",
      data: undefined,
    })
  })

  test("业务失败只看 code，desc 优先于 message", () => {
    expect(parseEnvelope({ code: "100002", desc: "缺少 token" })).toStrictEqual({
      ok: false,
      code: "100002",
      message: "缺少 token",
      data: undefined,
    })
    expect(parseEnvelope({ code: "1", message: "只有 message" })).toStrictEqual({
      ok: false,
      code: "1",
      message: "只有 message",
      data: undefined,
    })
  })

  test("非 JSON 对象与缺 code 都有话说", () => {
    expect(parseEnvelope("nope")).toStrictEqual({
      ok: false,
      code: "",
      message: "响应不是 JSON 对象",
      data: undefined,
    })
    expect(parseEnvelope(undefined)).toStrictEqual({
      ok: false,
      code: "",
      message: "响应不是 JSON 对象",
      data: undefined,
    })
    expect(parseEnvelope({})).toStrictEqual({
      ok: false,
      code: "",
      message: "业务错误 (缺少 code)",
      data: undefined,
    })
    expect(parseEnvelope({ code: 0 })).toStrictEqual({
      ok: false,
      code: "0",
      message: "业务错误 0",
      data: undefined,
    })
  })
})

describe("extractUuid", () => {
  test("从二维码图片路径取 uuid", () => {
    expect(extractUuid('<img src="/connect/qrcode/AbCdEf123456">')).toBe("AbCdEf123456")
  })

  test("从长轮询地址取 uuid，图片形态优先", () => {
    expect(
      extractUuid("https://long.open.weixin.qq.com/connect/l/qrconnect?uuid=Zx9_-=abc123&last=408"),
    ).toBe("Zx9_-=abc123")
    expect(
      extractUuid(
        '<script>var u="l/qrconnect?uuid=FromPoll123";</script><img src="/connect/qrcode/FromImage1">',
      ),
    ).toBe("FromImage1")
  })

  test("垃圾输入与过短的 id 给空串", () => {
    expect(extractUuid("no uuid here")).toBe("")
    expect(extractUuid("/connect/qrcode/abc")).toBe("")
    expect(extractUuid(42)).toBe("")
    expect(extractUuid(undefined)).toBe("")
  })
})

describe("pollWechat", () => {
  const cases: { body: string; status: LoomyQrStatus; code: string; errcode: string }[] = [
    { body: "window.wx_errcode = 408;", status: "waiting", code: "", errcode: "408" },
    { body: "wx_errcode=404;", status: "scanned", code: "", errcode: "404" },
    {
      body: "wx_errcode=405; wx_code='CODE-123';",
      status: "confirmed",
      code: "CODE-123",
      errcode: "405",
    },
    { body: "wx_errcode=405;", status: "scanned", code: "", errcode: "405" },
    { body: "wx_errcode=403;", status: "cancelled", code: "", errcode: "403" },
    { body: "wx_errcode=402;", status: "expired", code: "", errcode: "402" },
    { body: "wx_errcode=500;", status: "waiting", code: "", errcode: "500" },
  ]

  for (const item of cases) {
    test(`${item.body} → ${item.status}`, async () => {
      const fetcher = cannedFetch([{ match: "long.open.weixin.qq.com", respond: textBody(item.body) }])
      expect(await pollWechat(fetcher, { uuid: "uuid-1" })).toStrictEqual({
        status: item.status,
        code: item.code,
        errcode: item.errcode,
      })
    })
  }

  test("把 uuid 与 last 放进查询串", async () => {
    const fetcher = cannedFetch([{ match: "qrconnect", respond: textBody("wx_errcode=408;") }])
    await pollWechat(fetcher, { uuid: "uuid-1", last: "404" })
    const url = new URL(at(fetcher.calls, 0).url)
    expect(url.host).toBe("long.open.weixin.qq.com")
    expect(url.searchParams.get("uuid")).toBe("uuid-1")
    expect(url.searchParams.get("last")).toBe("404")
    expect(url.searchParams.get("_")).not.toBeNull()
  })

  test("传输异常是 error，不是流程失败", async () => {
    const fetcher = cannedFetch([
      {
        match: "qrconnect",
        respond: () => {
          throw new Error("offline")
        },
      },
    ])
    expect(await pollWechat(fetcher, { uuid: "uuid-1" })).toStrictEqual({
      status: "error",
      code: "",
      errcode: "",
    })
  })
})

describe("productRead", () => {
  test("成功时解出 data，并带 token 头", async () => {
    const fetcher = cannedFetch([
      { match: "/points/records", respond: jsonOk({ code: "000000", data: { balance: 12 } }) },
    ])
    expect(await productRead(fetcher, ACCESS, "/points/records")).toStrictEqual({
      ok: true,
      data: { balance: 12 },
    })
    const call = at(fetcher.calls, 0)
    expect(call.url).toBe("https://loomyad.xunfei.cn/api/v1/points/records")
    expect(call.init?.method).toBe("GET")
    expect(headersOf(call)).toStrictEqual({ Accept: "application/json", token: ACCESS })
  })

  test("把 100002 报成 code，不抛错", async () => {
    const fetcher = cannedFetch([
      { match: "loomyad.xunfei.cn", respond: jsonOk({ code: "100002", desc: "缺少 token" }) },
    ])
    expect(await productRead(fetcher, ACCESS, "/models")).toStrictEqual({
      ok: false,
      code: "100002",
      message: "缺少 token",
    })
  })

  test("非 JSON 正文报 code 空", async () => {
    const fetcher = cannedFetch([{ match: "loomyad.xunfei.cn", respond: textBody("<html>502</html>") }])
    expect(await productRead(fetcher, ACCESS, "/models")).toStrictEqual({
      ok: false,
      code: "",
      message: "响应不是 JSON 对象",
    })
  })

  test("传输失败报 NETWORK", async () => {
    const fetcher = cannedFetch([
      {
        match: "loomyad.xunfei.cn",
        respond: () => {
          throw new Error("offline")
        },
      },
    ])
    const result = await productRead(fetcher, ACCESS, "/points/records")
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("期望失败结果")
    expect(result.code).toBe("NETWORK")
    expect(result.message).toContain("loomyad.xunfei.cn")
  })
})

describe("fetchCatalog", () => {
  test("读取新的 OpenAI 形态模型目录", async () => {
    const fetcher = cannedFetch([
      {
        match: "/models",
        respond: jsonOk({
          object: "list",
          data: [
            {
              id: "DeepSeek-V4.1-Flash",
              name: "DeepSeek V4.1 Flash(x2.0)",
              type: "chat",
              context_length: 1_048_576,
              max_output_tokens: 384_000,
              reasoning_efforts: ["none", "low", "medium", "high", "xhigh"],
              capabilities: { input_modalities: ["text", "image"] },
            },
          ],
        }),
      },
    ])
    const catalog = await fetchCatalog(fetcher, ACCESS)
    expect(catalog).toHaveLength(1)
    expect(at(catalog, 0)).toMatchObject({
      id: "DeepSeek-V4.1-Flash",
      name: "DeepSeek V4.1 Flash(x2.0)",
      type: "chat",
      context_length: 1_048_576,
      max_output_tokens: 384_000,
    })
  })

  test("100002 抛 SignInExpiredError", async () => {
    const fetcher = cannedFetch([
      { match: "/models", respond: jsonOk({ code: "100002", desc: "缺少 token" }) },
    ])
    const error = await rejectionError(() => fetchCatalog(fetcher, ACCESS))
    expect(error).toBeInstanceOf(SignInExpiredError)
    expect(error.message).toBe("loomy: 模型列表被拒绝：缺少 token")
  })

  test("非 legacy 的 HTTP 401 也必须标记登录态失效", async () => {
    const fetcher = cannedFetch([
      { match: "/models", respond: jsonFail({ error: { message: "unauthorized" } }, 401) },
    ])
    const error = await rejectionError(() => fetchCatalog(fetcher, ACCESS))
    expect(error).toBeInstanceOf(SignInExpiredError)
    expect(error.message).toContain("loomy: 模型列表被拒绝")
  })

  test("非 2xx 的普通 JSON 不会被吞成空模型目录", async () => {
    const fetcher = cannedFetch([{ match: "/models", respond: jsonFail({ error: "upstream" }, 503) }])
    const error = await rejectionError(() => fetchCatalog(fetcher, ACCESS))
    expect(error).toBeInstanceOf(VendorError)
    expect((error as VendorError).status).toBe(503)
    expect(error.message).toContain("HTTP 503")
  })
})

describe("claimDailyQuota", () => {
  test("读出 alreadyProcessed 与 dailyQuota，POST 空对象体", async () => {
    const fetcher = cannedFetch([
      {
        match: "/points/first-login",
        respond: jsonOk({
          code: "000000",
          data: {
            alreadyProcessed: true,
            balance: 10,
            dailyBalance: 3800,
            availableBalance: 3810,
            dailyQuota: 5000,
            dailyConsumed: 1200,
            dailyCycleDate: "2026-10-09",
          },
        }),
      },
    ])
    expect(await claimDailyQuota(fetcher, ACCESS)).toStrictEqual({
      ok: true,
      data: {
        permanent: 10,
        daily: 3800,
        available: 3810,
        dailyQuota: 5000,
        dailyConsumed: 1200,
        dailyCycleDate: "2026-10-09",
        alreadyProcessed: true,
      },
    })
    const call = at(fetcher.calls, 0)
    expect(call.url).toBe("https://loomyad.xunfei.cn/api/v1/points/first-login")
    expect(call.init?.method).toBe("POST")
    expect(call.init?.body).toBe("{}")
    expect(headersOf(call)).toStrictEqual({
      Accept: "application/json",
      token: ACCESS,
      "Content-Type": "application/json; charset=utf-8",
    })
  })
})

describe("签名接口", () => {
  test("sendSmsCode 带上账号信封参数并取出 msgid", async () => {
    const fetcher = cannedFetch([
      { match: "/login/phone/sendMsgCode", respond: jsonOk({ code: "000000", data: { msgid: "msg-1" } }) },
    ])
    expect(await sendSmsCode(fetcher, KEYS, "13812345678")).toBe("msg-1")
    const call = at(fetcher.calls, 0)
    expect(call.url).toBe("https://account.xfinfr.com/login/phone/sendMsgCode")
    expect(call.init?.method).toBe("POST")
    expect(headersOf(call).Authorization).toMatch(/^account ak-test:[A-Za-z0-9+/=]+$/)
    const sent = JSON.parse(String(call.init?.body)) as {
      base: Record<string, unknown>
      param: Record<string, unknown>
    }
    expect(sent.param).toStrictEqual({ ccode: "86", phone: "13812345678", expire: 300 })
    expect(sent.base.appid).toBe("GM3LOOMY")
    expect(sent.base.traceid).toMatch(/^[0-9a-f]{32}$/)
  })

  test("没有 msgid 就抛错", async () => {
    const fetcher = cannedFetch([
      { match: "/login/phone/sendMsgCode", respond: jsonOk({ code: "000000", data: {} }) },
    ])
    const error = await rejectionError(() => sendSmsCode(fetcher, KEYS, "13812345678"))
    expect(error).toBeInstanceOf(VendorError)
    expect(error.message).toBe("loomy: 短信接口没有返回 msgid，无法继续登录")
  })

  test("loginWithSmsCode 缺 session 抛错", async () => {
    const fetcher = cannedFetch([
      { match: "/login/phone/checkCode", respond: jsonOk({ code: "000000", data: { userid: "u-1" } }) },
    ])
    const error = await rejectionError(() =>
      loginWithSmsCode(fetcher, KEYS, { phone: "13812345678", code: "123456", msgid: "msg-1" }),
    )
    expect(error).toBeInstanceOf(VendorError)
    expect(error.message).toBe("loomy: 登录响应缺少 session")
  })

  test("loginWithSmsCode 成功时带着 phone 返回 session 与 userid", async () => {
    const fetcher = cannedFetch([
      {
        match: "/login/phone/checkCode",
        respond: jsonOk({
          code: "000000",
          data: { session: "sess-32hex", userid: "u-1", phone: "13812345678" },
        }),
      },
    ])
    expect(
      await loginWithSmsCode(fetcher, KEYS, {
        phone: "13812345678",
        code: "123456",
        msgid: "msg-1",
      }),
    ).toStrictEqual({ access: "sess-32hex", userid: "u-1", phone: "13812345678" })
    const sent = JSON.parse(String(at(fetcher.calls, 0).init?.body)) as { param: Record<string, unknown> }
    expect(sent.param).toStrictEqual({
      ccode: "86",
      phone: "13812345678",
      mcode: "123456",
      msgid: "msg-1",
      expire: 1_209_600,
    })
  })
})

describe("第三方登录的错误码", () => {
  // 账号服务用裸 desc 回答第三方登录失败，句子只说“哪一步失败”不说“怎么办”。
  // 这里把这四个码钉住：句子要可行动，code 要原样保留给上层分叉。
  const cases: {
    label: string
    code: string
    desc: string
    call: (fetcher: ReturnType<typeof cannedFetch>) => Promise<unknown>
  }[] = [
    {
      label: "bind/auth 270101",
      code: "270101",
      desc: "第三方鉴权失败",
      call: (fetcher) => bindWechat(fetcher, KEYS, "CODE-1"),
    },
    {
      label: "bind/sendMsg 270202",
      code: "270202",
      desc: "第三方鉴权过期",
      call: (fetcher) => bindSendMsg(fetcher, KEYS, { rcode: "rcode-1", phone: "13812345678" }),
    },
    {
      label: "bind/checkCode 270301",
      code: "270301",
      desc: "第三方鉴权过期",
      call: (fetcher) => bindCheckCode(fetcher, KEYS, { rcode: "rcode-1", code: "123456", msgid: "msg-1" }),
    },
    {
      label: "bind/skip 270401",
      code: "270401",
      desc: "第三方鉴权过期",
      call: (fetcher) => bindSkip(fetcher, KEYS, "rcode-1"),
    },
  ]

  for (const item of cases) {
    test(`${item.label} 翻成可行动的中文，并保留 code`, async () => {
      const fetcher = cannedFetch([
        { match: "account.xfinfr.com", respond: jsonOk({ code: item.code, desc: item.desc }) },
      ])
      const error = await rejectionError(() => item.call(fetcher))
      expect(error).toBeInstanceOf(VendorError)
      expect((error as VendorError).code).toBe(item.code)
      // 裸 desc 不再是最终文案；换成了能照做的一句，且仍以厂商前缀出现。
      expect(error.message).not.toBe(`loomy: ${item.desc}`)
      expect(error.message).toMatch(/^loomy: /)
      expect(error.message).toMatch(/重新扫码|短信验证码登录/)
    })
  }

  test("未收录的码原样透出厂商 desc", async () => {
    const fetcher = cannedFetch([
      { match: "account.xfinfr.com", respond: jsonOk({ code: "010003", desc: "请求参数错误" }) },
    ])
    const error = await rejectionError(() => bindWechat(fetcher, KEYS, "CODE-1"))
    expect(error.message).toBe("loomy: 请求参数错误")
  })
})

describe("新手任务", () => {
  function tasksBody(tasks: Record<string, boolean>, total = 10_000): ReturnType<typeof jsonOk> {
    return jsonOk({ code: "000000", desc: "成功", data: { tasks, earned: 0, total } })
  }

  test("fetchOnboarding 把缺的 key 补 false，并按本地表算 earned", async () => {
    const fetcher = cannedFetch([
      {
        match: "/onboarding/tasks",
        respond: tasksBody({ first_message: true, share_soul: true, unknown_task: true }),
      },
    ])
    const state = await fetchOnboarding(fetcher, ACCESS)
    if (!state.ok) throw new Error(`期望成功，实际 ${JSON.stringify(state)}`)
    expect(state.data.tasks).toStrictEqual({
      first_message: true,
      pick_skill: false,
      generate_ppt: false,
      set_schedule: false,
      install_skill: false,
      configure_remote: false,
      create_soul: false,
      share_soul: true,
    })
    expect(state.data.done).toBe(2)
    // 500 + 2000，本地现算：服务端回的 earned 0 不采信。
    expect(state.data.earned).toBe(2500)
    expect(state.data.total).toBe(10_000)
    // 只读：用 GET，不带 body。
    const call = at(fetcher.calls, 0)
    expect(call.url).toBe("https://loomyad.xunfei.cn/api/v1/onboarding/tasks")
    expect(call.init?.method ?? "GET").toBe("GET")
    expect(headersOf(call).token).toBe(ACCESS)
  })

  test("claimOnboardingTasks 只对未完成的 key 发 POST，并且串行", async () => {
    const fetcher = cannedFetch([
      {
        match: "/onboarding/tasks/complete",
        respond: jsonOk({ code: "000000", data: { alreadyCompleted: false, balance: 500 } }),
      },
      {
        match: "/onboarding/tasks",
        respond: tasksBody({ first_message: true, pick_skill: true }),
      },
    ])
    const result = await claimOnboardingTasks(fetcher, ACCESS)
    if (!result.ok) throw new Error(`期望成功，实际 ${JSON.stringify(result)}`)
    expect(result.data.skipped).toStrictEqual(["first_message", "pick_skill"])
    expect(result.data.claimed).toStrictEqual([
      "generate_ppt",
      "set_schedule",
      "install_skill",
      "configure_remote",
      "create_soul",
      "share_soul",
    ])
    expect(result.data.done).toBe(8)
    expect(result.data.earned).toBe(10_000)
    expect(result.data.error).toBeUndefined()
    const posts = fetcher.callsMatching("/onboarding/tasks/complete")
    expect(posts).toHaveLength(6)
    // 已完成的两个一个请求都不发 —— 「一键」在领完的账号上是零开销。
    expect(posts.map((call) => JSON.parse(String(call.init?.body)).key)).toStrictEqual([
      "generate_ppt",
      "set_schedule",
      "install_skill",
      "configure_remote",
      "create_soul",
      "share_soul",
    ])
    expect(at(posts, 0).init?.method).toBe("POST")
  })

  test("全领完的账号只读一次任务表，不发 complete", async () => {
    const all = Object.fromEntries(
      Object.keys({
        first_message: 1,
        pick_skill: 1,
        generate_ppt: 1,
        set_schedule: 1,
        install_skill: 1,
        configure_remote: 1,
        create_soul: 1,
        share_soul: 1,
      }).map((key) => [key, true]),
    )
    const fetcher = cannedFetch([{ match: "/onboarding/tasks", respond: tasksBody(all) }])
    const result = await claimOnboardingTasks(fetcher, ACCESS)
    if (!result.ok) throw new Error(`期望成功，实际 ${JSON.stringify(result)}`)
    expect(result.data.claimed).toStrictEqual([])
    expect(result.data.skipped).toHaveLength(8)
    expect(result.data.earned).toBe(10_000)
    expect(fetcher.callsMatching("/onboarding/tasks/complete")).toHaveLength(0)
    expect(fetcher.calls).toHaveLength(1)
  })

  test("中途被拒就停下，如实报已领了哪些（不发后面的请求）", async () => {
    const fetcher = cannedFetch([
      {
        match: "/onboarding/tasks/complete",
        respond: (_url, init) => {
          const key = JSON.parse(String(init?.body)).key as string
          return key === "install_skill"
            ? jsonOk({ code: "100002", desc: "缺少 token" })
            : jsonOk({ code: "000000", data: { alreadyCompleted: false, balance: 0 } })
        },
      },
      { match: "/onboarding/tasks", respond: tasksBody({}, 10_000) },
    ])
    const result = await claimOnboardingTasks(fetcher, ACCESS)
    if (!result.ok) throw new Error(`断言失败就停止，应当是 ok 带 error：${JSON.stringify(result)}`)
    expect(result.data.claimed).toStrictEqual(["first_message", "pick_skill", "generate_ppt", "set_schedule"])
    expect(result.data.error).toStrictEqual({ code: "100002", message: "缺少 token" })
    expect(result.data.done).toBe(4)
    expect(result.data.earned).toBe(4000)
    // 第 5 个失败后就不再发第 6、7、8 个。
    expect(fetcher.callsMatching("/onboarding/tasks/complete")).toHaveLength(5)
  })

  test("任务表读不到时原样上报失败，不猜状态", async () => {
    const fetcher = cannedFetch([
      { match: "/onboarding/tasks", respond: jsonOk({ code: "100002", desc: "缺少 token" }) },
    ])
    const result = await claimOnboardingTasks(fetcher, ACCESS)
    expect(result).toStrictEqual({ ok: false, code: "100002", message: "缺少 token" })
    expect(fetcher.callsMatching("/onboarding/tasks/complete")).toHaveLength(0)
  })
})

describe("Loomy 0.9.12 chatHeaders 与设备/会话标识", () => {
  test("带 charset=utf-8、稳定设备 ID、同会话稳定 chatid 与每请求新 msgid", () => {
    const a1 = chatHeaders(ACCESS, { userId: "u-1" }, new Headers({ "x-magpie-session": "conv-1" }))
    const a2 = chatHeaders(ACCESS, { userId: "u-1" }, new Headers({ "x-magpie-session": "conv-1" }))
    const b = chatHeaders(ACCESS, { userId: "u-2" }, new Headers({ "x-magpie-session": "conv-1" }))
    expect(a1["Content-Type"]).toBe("application/json; charset=utf-8")
    expect(a1["X-Loomy-Device-ID"]).toBe(a2["X-Loomy-Device-ID"])
    expect(a1["X-Loomy-Device-ID"]).not.toBe(b["X-Loomy-Device-ID"])
    expect(a1["X-Loomy-Device-ID"]).toMatch(/^desktop-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    expect(a1.chatid).toBe(a2.chatid)
    expect(a1.chatid).not.toBe(b.chatid)
    expect(a1.msgid).not.toBe(a2.msgid)
  })

  test("rewriteOversizeFailure 把超限大请求 400 转为 413，普通请求透传", async () => {
    const big = "x".repeat(3 * 1024 * 1024)
    const f = rewriteOversizeFailure(async () => new Response(JSON.stringify({ error: { message: "请求有误，请重试；若多次出现请更新应用版本" } }), { status: 400 }))
    const r1 = await f("https://loomyad.xunfei.cn/api/v1/chat/completions", { method: "POST", body: big })
    expect(r1.status).toBe(413)
    expect(r1.headers.get("content-type")).toContain("application/json")
    expect(r1.headers.get("x-loomy-vendor-status")).toBe("400")
    const j = await r1.json()
    expect(j.error.code).toBe(413)

    const small = "x".repeat(100)
    const r2 = await f("https://loomyad.xunfei.cn/api/v1/chat/completions", { method: "POST", body: small })
    expect(r2.status).toBe(400)
  })

  test("webSessionOf 解析整段 Cookie 并过滤非法字符", () => {
    expect(webSessionOf("a=1; loomy_web_session=abc12345; b=2")).toBe("abc12345")
    expect(webSessionOf("plain-session-value")).toBe("plain-session-value")
    expect(webSessionOf("bad value with space")).toBe("")
    expect(webSessionOf("")).toBe("")
  })

  test("checkinDailyOnWeb 只有确认当日 claimed 才报 done，401 不抛登录失效", async () => {
    const today = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10)
    const okF = (async () => new Response(JSON.stringify({ success: true, data: { dailyCheckIn: { status: "claimed", businessDate: today, amount: 5000 } } }), { status: 200 })) as unknown as typeof fetch
    const r1 = await checkinDailyOnWeb(okF, "sess-cookie")
    expect(r1.outcome).toBe("done")
    expect(r1.message).toContain("5000")

    const badDay = (async () => new Response(JSON.stringify({ success: true, data: { dailyCheckIn: { status: "claimed", businessDate: "2020-01-01", amount: 5000 } } }), { status: 200 })) as unknown as typeof fetch
    const r2 = await checkinDailyOnWeb(badDay, "sess-cookie")
    expect(r2.outcome).toBe("failed")

    const unauth = (async () => new Response("unauthorized", { status: 401 })) as unknown as typeof fetch
    const r3 = await checkinDailyOnWeb(unauth, "sess-cookie")
    expect(r3.outcome).toBe("failed")
  })
})
