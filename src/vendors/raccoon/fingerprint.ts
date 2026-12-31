/**
 * Raccoon 桌面端 chat 的指纹与会话节奏。
 *
 * 桌面端 chat 是 AsyncOpenAI Python SDK 形状（niyou #171 / 601d870，v2.7.9）：
 * SDK 运行时头 + x-client-* + 每轮成组的 X-RACCOON-Session-ID / Turn-ID / Call-Kind。
 * 同账号 60 分钟内约 50 次调用后服务端回 200109（"检测到客户端异常调用"），
 * 同账号多次触发还会升温（3h / 4h / 12h 冷却），因此这里做三件事：
 * 1. Session-ID 稳定（sess-0-<8hex>，由账号 + 首条 user 消息派生，2h TTL）；
 * 2. 每个请求新生成 UUID v4 的 Turn-ID；
 * 3. 账号级节流（最小间隔 + 每小时上限）与 200109 冷却，避免把号打到风控里。
 *
 * 管理面 / 目录 / 积分仍走 `businessHeaders`，不经过这里的 chat 包装。
 */

import { createHash, randomBytes, randomUUID } from "node:crypto"
import { VendorError } from "../../core/errors.ts"
import type { Fetcher } from "../../core/http.ts"
import { RACCOON_ID } from "./product.ts"

export const RACCOON_SESSION_TTL_MS = 2 * 60 * 60 * 1000
export const RACCOON_SESSION_CAP = 512
export const RACCOON_MIN_GAP_MS = 2_000
export const RACCOON_HOURLY_LIMIT = 48
export const RACCOON_RISK_COOLDOWN_LADDER_MS = [3, 4, 12].map((h) => h * 60 * 60 * 1000)

export const RACCOON_RISK_CODES = [200108, 200109] as const
export const RACCOON_THROTTLE_CODES = [200113] as const

type SessionEntry = { id: string; touched: number }
type RiskEntry = { until: number; strikes: number }

const sessions = new Map<string, SessionEntry>()
const hits = new Map<string, number[]>()
const lastSend = new Map<string, number>()
const risk = new Map<string, RiskEntry>()

/** 清空账号守卫状态；测试用，生产进程不调用。 */
export function resetRaccoonGuard(): void {
  sessions.clear()
  hits.clear()
  lastSend.clear()
  risk.clear()
}

function pruneSessions(now: number): void {
  for (const [key, entry] of sessions) {
    if (now - entry.touched >= RACCOON_SESSION_TTL_MS) sessions.delete(key)
  }
  while (sessions.size > RACCOON_SESSION_CAP) {
    let oldestKey: string | undefined
    let oldestAt = Number.POSITIVE_INFINITY
    for (const [key, entry] of sessions) {
      if (entry.touched < oldestAt) {
        oldestAt = entry.touched
        oldestKey = key
      }
    }
    if (oldestKey === undefined) break
    sessions.delete(oldestKey)
  }
}

/** 一条消息的可读文本：字符串，或 content 分片里的 text 拼接。 */
function contentText(message: Record<string, unknown>): string {
  const content = message.content
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  const parts: string[] = []
  for (const part of content) {
    if (typeof part === "string") parts.push(part)
    else if (part !== null && typeof part === "object") {
      const text = (part as Record<string, unknown>).text
      if (typeof text === "string") parts.push(text)
    }
  }
  return parts.join("")
}

/** 请求体里第一条 user 消息的文本；没有则为 undefined。 */
export function firstUserText(body: unknown): string | undefined {
  if (body === null || typeof body !== "object") return undefined
  const messages = (body as Record<string, unknown>).messages
  if (!Array.isArray(messages)) return undefined
  for (const message of messages) {
    if (message === null || typeof message !== "object") continue
    const record = message as Record<string, unknown>
    if (record.role !== "user") continue
    return contentText(record)
  }
  return undefined
}

/**
 * 同一会话稳定的会话 id：`sess-0-<8hex>`。
 * 由账号 + 首条 user 文本派生（同一会话历史增长时首条不变），2h TTL 后重算；
 * 没有 user 文本时退化为随机会话 id，同样按账号缓存 2h。
 */
export function conversationSessionId(accountKey: string, body: unknown, now: number = Date.now()): string {
  const text = firstUserText(body)
  const key = `${accountKey}\n${text ?? ""}`
  pruneSessions(now)
  const seen = sessions.get(key)
  if (seen !== undefined) {
    seen.touched = now
    return seen.id
  }
  const id =
    text !== undefined && text.length > 0
      ? `sess-0-${createHash("sha256").update(key).digest("hex").slice(0, 8)}`
      : `sess-0-${randomBytes(4).toString("hex")}`
  sessions.set(key, { id, touched: now })
  return id
}

/** 每请求一个新 Turn-ID（UUID v4），与 Session-ID 成组出现。 */
export function nextTurnId(): string {
  return randomUUID()
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * 提交一次 chat 请求前的账号级节流。
 *
 * - 冷却中（收到过 200109）：直接抛错，不把冷却中的号继续打；
 * - 近 1 小时已达 {@link RACCOON_HOURLY_LIMIT}：抛错并告知剩余分钟；
 * - 距上一请求不足 {@link RACCOON_MIN_GAP_MS}：等够间隔再放行。
 */
export async function raccoonPace(
  accountKey: string,
  options: { now?: () => number; wait?: (ms: number) => Promise<void> } = {},
): Promise<void> {
  const now = options.now ?? Date.now
  const wait = options.wait ?? sleep
  const at = now()
  const blocked = risk.get(accountKey)
  if (blocked !== undefined && at < blocked.until) {
    const minutes = Math.max(1, Math.ceil((blocked.until - at) / 60_000))
    throw new VendorError(RACCOON_ID, `200109 风控冷却中，约 ${minutes} 分钟后恢复`, {
      code: 200109,
      status: 429,
    })
  }
  if (blocked !== undefined && at >= blocked.until) risk.delete(accountKey)
  const recent = (hits.get(accountKey) ?? []).filter((t) => at - t < 60 * 60 * 1000)
  if (recent.length >= RACCOON_HOURLY_LIMIT) {
    const minutes = Math.max(1, Math.ceil(((recent[0] ?? at) + 60 * 60 * 1000 - at) / 60_000))
    hits.set(accountKey, recent)
    throw new VendorError(
      RACCOON_ID,
      `近 1 小时已发 ${recent.length} 次请求（上限 ${RACCOON_HOURLY_LIMIT}），约 ${minutes} 分钟后再试`,
      { code: 200109, status: 429 },
    )
  }
  const last = lastSend.get(accountKey) ?? 0
  const gap = RACCOON_MIN_GAP_MS - (at - last)
  if (gap > 0) await wait(gap)
  const sent = now()
  recent.push(sent)
  hits.set(accountKey, recent)
  lastSend.set(accountKey, sent)
}

/** 记录一个风控码：同类再次触发时冷却阶梯升温（3h → 4h → 12h）。 */
export function noteRaccoonRisk(accountKey: string, now: number = Date.now()): number {
  const prior = risk.get(accountKey)
  const strikes = (prior === undefined ? 0 : prior.strikes) + 1
  const ladder = RACCOON_RISK_COOLDOWN_LADDER_MS
  const span = ladder[Math.min(strikes - 1, ladder.length - 1)] ?? 12 * 60 * 60 * 1000
  risk.set(accountKey, { until: now + span, strikes })
  return span
}

export function isRaccoonRiskCode(code: number): boolean {
  return (RACCOON_RISK_CODES as readonly number[]).includes(code)
}

export function isRaccoonThrottleCode(code: number): boolean {
  return (RACCOON_THROTTLE_CODES as readonly number[]).includes(code)
}

/** 从失败响应里读出业务码（`{ code, message }` 信封），读不出返回 undefined。 */
async function envelopeCode(response: Response): Promise<{ code: number; message: string } | undefined> {
  const type = response.headers.get("content-type") ?? ""
  if (type.includes("text/event-stream")) return undefined
  try {
    const text = await response.clone().text()
    if (text.length === 0) return undefined
    const parsed = JSON.parse(text) as unknown
    if (parsed === null || typeof parsed !== "object") return undefined
    const record = parsed as Record<string, unknown>
    const code = typeof record.code === "number" ? record.code : Number.NaN
    if (!Number.isFinite(code)) return undefined
    const message = typeof record.message === "string" ? record.message : ""
    return { code, message }
  } catch {
    return undefined
  }
}

/** 把请求头加上每请求的 Session / Turn 戳；其余头原样保留。 */
function stampedHeaders(init: RequestInit | undefined, accountKey: string, body: unknown): Headers {
  const headers = new Headers(init?.headers)
  headers.set("X-RACCOON-Session-ID", conversationSessionId(accountKey, body))
  headers.set("X-RACCOON-Turn-ID", nextTurnId())
  headers.set("X-RACCOON-Call-Kind", "main")
  return headers
}

/** 失败信封里的 200109 / 200113 换成带冷却说明的 VendorError。 */
async function raiseForEnvelope(accountKey: string, response: Response): Promise<void> {
  const kind = response.headers.get("content-type") ?? ""
  if (response.ok && !kind.includes("json")) return
  const envelope = await envelopeCode(response)
  if (envelope === undefined) return
  const suffix = envelope.message.length > 0 ? ` ${envelope.message}` : ""
  if (isRaccoonRiskCode(envelope.code)) {
    const span = noteRaccoonRisk(accountKey)
    const hours = Math.round(span / (60 * 60 * 1000))
    throw new VendorError(RACCOON_ID, `服务端风控（${envelope.code}${suffix}），本账号冷却约 ${hours} 小时`, {
      code: envelope.code,
      status: response.status,
    })
  }
  if (isRaccoonThrottleCode(envelope.code)) {
    throw new VendorError(RACCOON_ID, `请求过于频繁（${envelope.code}${suffix}），稍后重试`, {
      code: envelope.code,
      status: 429,
    })
  }
}

function parseBody(raw: unknown): unknown {
  if (typeof raw !== "string" || raw.length === 0) return undefined
  try {
    return JSON.parse(raw) as unknown
  } catch {
    return undefined
  }
}

/**
 * chat 的最后一层 fetch：节流 → 每请求 Session / Turn 头 → 失败信封识别 200109。
 *
 * 头由 loader 的 `chatHeaders` 给出（SDK 指纹 + x-client-*），这里只覆盖每请求会变的
 * `X-RACCOON-Session-ID` / `X-RACCOON-Turn-ID` / `X-RACCOON-Call-Kind`，其余原样透传。
 */
export function raccoonChatFetch(inner: Fetcher, accountKey: string): Fetcher {
  const wrapped = async (input: Parameters<Fetcher>[0], init?: Parameters<Fetcher>[1]): Promise<Response> => {
    await raccoonPace(accountKey)
    const headers = stampedHeaders(init, accountKey, parseBody(init?.body))
    const response = await inner(input, { ...init, headers })
    await raiseForEnvelope(accountKey, response)
    return response
  }
  return wrapped as Fetcher
}
