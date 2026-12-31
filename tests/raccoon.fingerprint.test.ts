import { beforeEach, expect, test } from "bun:test"
import type { Fetcher } from "../src/core/http.ts"
import {
  conversationSessionId,
  nextTurnId,
  RACCOON_HOURLY_LIMIT,
  RACCOON_MIN_GAP_MS,
  raccoonChatFetch,
  raccoonPace,
  resetRaccoonGuard,
} from "../src/vendors/raccoon/fingerprint.ts"

function sse(): Response {
  return new Response("data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } })
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  })
}

const CHAT = JSON.stringify({ model: "m", messages: [{ role: "user", content: "你好" }], stream: true })
const TURN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

beforeEach(() => {
  resetRaccoonGuard()
})

test("会话 id 由账号与首条 user 文本派生，同一会话稳定", () => {
  const first = { messages: [{ role: "user", content: "帮我改代码" }] }
  const grown = {
    messages: [
      { role: "user", content: "帮我改代码" },
      { role: "assistant", content: "好" },
      { role: "user", content: "继续" },
    ],
  }
  const other = { messages: [{ role: "user", content: "另一个话题" }] }
  const a = conversationSessionId("u1", first)
  expect(a).toMatch(/^sess-0-[0-9a-f]{8}$/)
  expect(conversationSessionId("u1", grown)).toBe(a)
  expect(conversationSessionId("u1", other)).not.toBe(a)
  expect(conversationSessionId("u2", first)).not.toBe(a)
})

test("没有 user 文本时退化为按账号缓存的随机 id", () => {
  const body = { messages: [{ role: "system", content: "sys" }] }
  const a = conversationSessionId("u1", body)
  expect(a).toMatch(/^sess-0-[0-9a-f]{8}$/)
  expect(conversationSessionId("u1", body)).toBe(a)
  expect(conversationSessionId("u2", body)).not.toBe(a)
})

test("Turn-ID 每请求新生成且为 UUID v4", () => {
  const a = nextTurnId()
  const b = nextTurnId()
  expect(a).toMatch(TURN_ID)
  expect(b).toMatch(TURN_ID)
  expect(a).not.toBe(b)
})

test("chat 包装按会话复用 Session-ID、按请求换 Turn-ID，并保留原有头", async () => {
  const seen: Headers[] = []
  const inner = (async (_input: unknown, init?: RequestInit) => {
    seen.push(new Headers(init?.headers))
    return sse()
  }) as unknown as Fetcher
  const fetch = raccoonChatFetch(inner, "u1")
  for (let i = 0; i < 2; i++) {
    await fetch("https://x/chat/completions", {
      method: "POST",
      headers: { Authorization: "Bearer acc", "X-Client-Version": "v1.3.2" },
      body: CHAT,
    })
  }
  expect(seen[0]?.get("X-RACCOON-Session-ID")).toMatch(/^sess-0-[0-9a-f]{8}$/)
  expect(seen[1]?.get("X-RACCOON-Session-ID")).toBe(seen[0]?.get("X-RACCOON-Session-ID"))
  expect(seen[1]?.get("X-RACCOON-Turn-ID")).not.toBe(seen[0]?.get("X-RACCOON-Turn-ID"))
  expect(seen[0]?.get("X-RACCOON-Call-Kind")).toBe("main")
  expect(seen[0]?.get("Authorization")).toBe("Bearer acc")
  expect(seen[0]?.get("X-Client-Version")).toBe("v1.3.2")
})

test("同账号两次请求间隔不足时等够最小间隔", async () => {
  let clock = 1_000_000
  const waits: number[] = []
  const opts = {
    now: () => clock,
    wait: async (ms: number) => {
      waits.push(ms)
      clock += ms
    },
  }
  await raccoonPace("u1", opts)
  expect(waits).toHaveLength(0)
  await raccoonPace("u1", opts)
  expect(waits).toEqual([RACCOON_MIN_GAP_MS])
})

test("近 1 小时达到上限后拒绝继续请求", async () => {
  let clock = 1_000_000
  const opts = { now: () => clock, wait: async () => {} }
  for (let i = 0; i < RACCOON_HOURLY_LIMIT; i++) {
    await raccoonPace("u1", opts)
    clock += 3_000
  }
  await expect(raccoonPace("u1", opts)).rejects.toThrow(`上限 ${RACCOON_HOURLY_LIMIT}`)
  clock += 60 * 60 * 1000
  await expect(raccoonPace("u1", opts)).resolves.toBeUndefined()
})

test("200109 信封转成冷却错误，冷却期间不再放行", async () => {
  const inner = (async () =>
    json({ code: 200109, message: "检测到客户端异常调用" }, 200)) as unknown as Fetcher
  const fetch = raccoonChatFetch(inner, "u1")
  const call = fetch("https://x/chat/completions", { method: "POST", body: CHAT })
  await expect(call).rejects.toThrow("200109")
  await expect(raccoonPace("u1")).rejects.toThrow("风控冷却")
})

test("200113 限流信封转成 429 错误，不加风控冷却", async () => {
  const inner = (async () => json({ code: 200113, message: "请稍后再试" }, 200)) as unknown as Fetcher
  const fetch = raccoonChatFetch(inner, "u1")
  await expect(fetch("https://x/chat/completions", { method: "POST", body: CHAT })).rejects.toThrow("200113")
  const later = Date.now() + RACCOON_MIN_GAP_MS
  await expect(raccoonPace("u1", { now: () => later, wait: async () => {} })).resolves.toBeUndefined()
})
