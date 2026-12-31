/**
 * Loomy's two HTTP dialects, in one place.
 *
 * - The **account** base (`account.xfinfr.com`) wraps every call in
 *   `{ base, param }`, signs it with `sign.ts`, and answers the same
 *   `{ code, desc, data }` envelope the product base uses.
 * - The **product** base answers `{ code, desc, data }` too, but on HTTP
 *   200 whatever happened: `code: "000000"` is the only success. Its
 *   endpoints want a lowercase `token` header, while `/chat/completions`
 *   wants `Authorization: Bearer` — so chat requests carry both.
 *
 * Every function takes the `fetch` to use, so tests drive them with canned
 * answers and no network (see `tests/loomy-api.test.ts`).
 */

import { createHash, randomUUID } from "node:crypto"
import { errorMessage, SignInExpiredError, VendorError } from "../../core/errors.ts"
import { type Fetcher, httpBytes, httpJson } from "../../core/http.ts"
import { asArray, asObject, num, str } from "../../core/json.ts"
import type { CheckinResult } from "../../core/types.ts"
import { randomId } from "../../core/util.ts"
import {
  LOOMY_ACCOUNT_BASE,
  LOOMY_ACCOUNT_UA,
  LOOMY_API_BASE,
  LOOMY_APP_ID,
  LOOMY_OK_CODE,
  LOOMY_ONBOARDING_TOTAL,
  LOOMY_PATHS,
  LOOMY_REQUEST_TIMEOUT_MS,
  LOOMY_SESSION_TTL_SECONDS,
  LOOMY_SIGNED_OUT_CODE,
  LOOMY_SMS_TTL_SECONDS,
  LOOMY_TASK_POINTS,
  LOOMY_WEB_BASE,
  LOOMY_WEB_SESSION_COOKIE,
  LOOMY_WECHAT_APP_ID,
  LOOMY_WECHAT_POLL_TIMEOUT_MS,
  LOOMY_WECHAT_REDIRECT_URI,
  LOOMY_WECHAT_UA,
} from "./product.ts"
import { signHeaders } from "./sign.ts"

const VENDOR = "loomy"

/**
 * The third-party sign-in errors the service answers with a bare `desc`. The
 * delivered sentence names a *step*, not a cause, so on its own it reads as
 * "something failed" with nothing to do next — and the one code that stops
 * most users (`270101`) is exactly the one the scanner cannot act on. These
 * keep the vendor's code (the caller may branch on it) while saying what the
 * person in front of the page can do.
 *
 * Verified live on 2026-10-13 with the shipped client credentials
 * (`docs/vendors.md` §2): `bind/auth` → `270101`, `bind/sendMsg` → `270202`,
 * `bind/checkCode` → `270301`, `bind/skip` → `270401`.
 */
const THIRD_PARTY_MESSAGES: Record<string, string> = {
  "270101": "微信授权未通过（第三方鉴权失败）：请重新扫码；若反复失败，请改用短信验证码登录",
  "270202": "授权已过期，请重新扫码",
  "270301": "授权已过期，请重新扫码",
  "270401": "授权已过期，请重新扫码",
}

/** The vendor's own sentence, or a readable one when the code is known. */
function accountErrorText(code: string, message: string): string {
  return THIRD_PARTY_MESSAGES[code] ?? message
}

export interface LoomyEnvelope<T> {
  ok: boolean
  code: string
  message: string
  data: T
}

/**
 * Reads the `{ code, desc, data }` envelope. `code` decides, never the HTTP
 * status: this service answers 200 for signed-out sessions too.
 */
export function parseEnvelope<T = Record<string, unknown>>(payload: unknown): LoomyEnvelope<T | undefined> {
  const record = asObject(payload)
  if (record === undefined) {
    return { ok: false, code: "", message: "响应不是 JSON 对象", data: undefined }
  }
  const code = str(record.code) ?? String(num(record.code) ?? "")
  const message = str(record.desc) ?? str(record.message) ?? ""
  if (code !== LOOMY_OK_CODE) {
    return {
      ok: false,
      code,
      message: message.length > 0 ? message : `业务错误 ${code.length > 0 ? code : "(缺少 code)"}`,
      data: undefined,
    }
  }
  return { ok: true, code, message, data: record.data as T }
}

export interface LoomyAccountKeys {
  accessKeyId: string
  accessKeySecret: string
}

export interface LoomyLogin {
  /** The 32-hex session, the only credential the product base accepts. */
  access: string
  userid: string
  phone?: string
}

/** `{ base, param }`, the shape the account service expects. */
export function accountBody(param: Record<string, unknown>): Record<string, unknown> {
  return {
    base: {
      appid: LOOMY_APP_ID,
      modelid: "Web",
      version: "1.0.0",
      devid: "web",
      ua: LOOMY_ACCOUNT_UA,
      traceid: randomId(),
    },
    param,
  }
}

/** One signed POST to the account base, with the envelope unwrapped. */
async function postAccount(
  fetcher: Fetcher,
  keys: LoomyAccountKeys,
  path: string,
  param: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  // Serialized once: the signature covers these bytes, so `fetch` must send
  // the same string rather than one it serialized again.
  const body = JSON.stringify(accountBody(param))
  const headers = signHeaders({
    accessKeyId: keys.accessKeyId,
    accessKeySecret: keys.accessKeySecret,
    method: "POST",
    path,
    body,
  })
  let result: Awaited<ReturnType<typeof httpJson>>
  try {
    result = await httpJson(fetcher, `${LOOMY_ACCOUNT_BASE}${path}`, {
      method: "POST",
      headers,
      body,
      timeoutMs: LOOMY_REQUEST_TIMEOUT_MS,
    })
  } catch (error) {
    throw new VendorError(VENDOR, `讯飞账号请求失败（${path}）：${errorMessage(error)}`, { cause: error })
  }
  const envelope = parseEnvelope(result.json)
  if (!envelope.ok) {
    throw new VendorError(VENDOR, accountErrorText(envelope.code, envelope.message), {
      code: envelope.code,
      status: result.status,
    })
  }
  return asObject(envelope.data) ?? {}
}

/** Sends the SMS code; the returned `msgid` must come back with the code. */
export async function sendSmsCode(fetcher: Fetcher, keys: LoomyAccountKeys, phone: string): Promise<string> {
  const data = await postAccount(fetcher, keys, LOOMY_PATHS.sendSms, {
    ccode: "86",
    phone,
    expire: LOOMY_SMS_TTL_SECONDS,
  })
  const msgid = str(data.msgid)
  if (msgid === undefined) {
    throw new VendorError(VENDOR, "短信接口没有返回 msgid，无法继续登录")
  }
  return msgid
}

export async function loginWithSmsCode(
  fetcher: Fetcher,
  keys: LoomyAccountKeys,
  input: { phone: string; code: string; msgid: string },
): Promise<LoomyLogin> {
  const data = await postAccount(fetcher, keys, LOOMY_PATHS.checkSms, {
    ccode: "86",
    phone: input.phone,
    mcode: input.code,
    msgid: input.msgid,
    expire: LOOMY_SESSION_TTL_SECONDS,
  })
  return loginFrom(data, input.phone)
}

function loginFrom(data: Record<string, unknown>, phone?: string): LoomyLogin {
  const access = str(data.session)
  const userid = str(data.userid)
  if (access === undefined) throw new VendorError(VENDOR, "登录响应缺少 session")
  if (userid === undefined) throw new VendorError(VENDOR, "登录响应缺少 userid")
  const bound = str(data.phone) ?? phone
  return { access, userid, ...(bound === undefined ? {} : { phone: bound }) }
}

/** Step 1 of the WeChat flow: the code for an `rcode`, and whether it's bound. */
export async function bindWechat(
  fetcher: Fetcher,
  keys: LoomyAccountKeys,
  code: string,
): Promise<{ rcode: string; bound: boolean; nickname?: string }> {
  const data = await postAccount(fetcher, keys, LOOMY_PATHS.bindAuth, {
    tcode: { code },
    type: "wx",
  })
  const rcode = str(data.rcode)
  if (rcode === undefined) throw new VendorError(VENDOR, "微信授权响应缺少 rcode")
  const nickname = str(data.nickname)
  // `bind` missing reads as "not bound": the cost of asking a bound user for
  // their phone number is small, the cost of skipping it for an unbound one
  // is an account with no phone number.
  return {
    rcode,
    bound: data.bind === 1,
    ...(nickname === undefined ? {} : { nickname }),
  }
}

/** Step 2: an SMS code for the phone number about to be bound. */
export async function bindSendMsg(
  fetcher: Fetcher,
  keys: LoomyAccountKeys,
  input: { rcode: string; phone: string },
): Promise<string> {
  const data = await postAccount(fetcher, keys, LOOMY_PATHS.bindSend, {
    rcode: input.rcode,
    phone: input.phone,
    ccode: "86",
    expire: LOOMY_SMS_TTL_SECONDS,
  })
  const msgid = str(data.msgid)
  if (msgid === undefined) throw new VendorError(VENDOR, "绑定手机号响应缺少 msgid")
  return msgid
}

/** Step 3: the code verified, the phone bound, the session issued. */
export async function bindCheckCode(
  fetcher: Fetcher,
  keys: LoomyAccountKeys,
  input: { rcode: string; code: string; msgid: string },
): Promise<LoomyLogin> {
  const data = await postAccount(fetcher, keys, LOOMY_PATHS.bindCheck, {
    rcode: input.rcode,
    mcode: input.code,
    msgid: input.msgid,
    expire: LOOMY_SESSION_TTL_SECONDS,
  })
  return loginFrom(data)
}

/** Step 4, for an account WeChat already bound: the session, no phone needed. */
export async function bindSkip(fetcher: Fetcher, keys: LoomyAccountKeys, rcode: string): Promise<LoomyLogin> {
  const data = await postAccount(fetcher, keys, LOOMY_PATHS.bindSkip, {
    rcode,
    expire: LOOMY_SESSION_TTL_SECONDS,
  })
  return loginFrom(data)
}

/** What the product base wants: a lowercase `token` header, no Bearer. */
export function businessHeaders(access: string): Record<string, string> {
  return { Accept: "application/json", token: access }
}

/**
 * 把「HTTP 200 + 业务码 100002」重建为 401，让宿主把账号标记为需重新登录。
 *
 * ## 为什么需要（JetHub E-1，2026-10-20）
 *
 * Loomy 的业务失败**恒 HTTP 200**（`code: "000000"` 才是成功），登录态失效的
 * 真实形态是 **200 + `{code:"100002"}`**。宿主对聊天链路只认 HTTP 状态码：
 * 这个失败以 200 交回后，AI SDK 只会报「响应不是合法 OpenAI 应答」之类的形状
 * 错误，**账号永远不会被标记过期**，用户看到的是一条无关报错而不是「请重新登录」。
 * `usage` / `provider.models` 走的是本文件的信封解析（100002 → SignInExpired），
 * 唯独聊天这条路不经解析 —— 所以在 loader 的 fetch 上补这一层。
 *
 * ## 形状与边界
 *
 * - 只看 **`content-type` 为 JSON（非 event-stream）** 的 200 响应：流式聊天的
 *   正常应答是 `text/event-stream`，原样透传零开销；SSE 内嵌 100002 属另一形状，
 *   本包与 JetHub 同样**不做**（那要改流解析器，收益极低）。
 * - 命中 100002 时重建为 **401 + 原响应体**：宿主按状态码标记账号，且错误文案
 *   保留厂商原话（`desc`「缺少 token」）。
 * - ⚠️ 用 `clone()` 探测：原始响应体**绝不**被读取或锁死（JetHub 同一提交里
 *   「读完 body 必须返回可用 Response」的教训 —— 锁死的流会把上游原话丢掉）。
 * - 其它业务码（100001 等）不是认证失败：原样交回，不按状态码一刀切。
 */
export function rewriteAuthFailure(fetcher: Fetcher): Fetcher {
  const wrapped = async (input: Parameters<Fetcher>[0], init?: Parameters<Fetcher>[1]): Promise<Response> => {
    const response = await fetcher(input, init)
    if (!response.ok) return response
    const contentType = response.headers.get("content-type") ?? ""
    if (!contentType.includes("application/json") || contentType.includes("text/event-stream")) {
      return response
    }
    const probe = await response.clone().text()
    let body: unknown
    try {
      body = JSON.parse(probe)
    } catch {
      return response
    }
    const envelope = parseEnvelope(body)
    if (!envelope.ok && envelope.code === LOOMY_SIGNED_OUT_CODE) {
      return new Response(probe, {
        status: 401,
        statusText: "Unauthorized",
        headers: { "content-type": contentType },
      })
    }
    return response
  }
  return wrapped as Fetcher
}

/**
 * Loomy 2.0's client identity on model requests. The device id is derived
 * per account from its user id (or, when absent, a hash of `access`) and
 * never read from this machine's `~/.loomy/device-id`.
 */
export interface LoomyChatIdentity {
  userid?: unknown
  userId?: unknown
  uid?: unknown
  accountId?: unknown
  access?: string
  [key: string]: unknown
}

function identityField(identity: LoomyChatIdentity | undefined, keys: readonly string[]): string {
  if (identity === undefined) return ""
  for (const key of keys) {
    const value = str(identity[key])?.trim()
    if (value !== undefined && value.length > 0) return value
  }
  return ""
}

function accountKeyOf(access: string, identity?: LoomyChatIdentity): string {
  const named = identityField(identity, ["userid", "userId", "accountId"])
  return named.length > 0 ? named : `sha256:${createHash("sha256").update(access).digest("hex")}`
}

/** Deterministic `desktop-xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx` per account. */
export function deviceIdFor(access: string, identity?: LoomyChatIdentity): string {
  const h = createHash("sha256").update(`loomy-device:${accountKeyOf(access, identity)}`).digest("hex")
  const variant = ((Number.parseInt(h.charAt(16), 16) & 0x3) | 0x8).toString(16)
  return `desktop-${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`
}

const CONVERSATION_HEADERS = [
  "x-magpie-session",
  "x-magpie-conversation",
  "x-session-id",
  "x-session-affinity",
] as const

/** Accounts whose requests name no conversation share one chatid per process. */
const loneChats = new Map<string, string>()

function chatUuidOf(named: string, who: string): string {
  const b = createHash("sha256")
    .update("loomy chat\0")
    .update(who)
    .update("\0")
    .update(named)
    .digest()
    .subarray(0, 16)
  b[6] = ((b[6] ?? 0) & 0x0f) | 0x40
  b[8] = ((b[8] ?? 0) & 0x3f) | 0x80
  const x = b.toString("hex")
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`
}

export function chatIdsFor(
  access: string,
  headers?: Headers | Record<string, string> | undefined,
  identity?: LoomyChatIdentity,
): { chatid: string; msgid: string } {
  const h = headers === undefined ? new Headers() : new Headers(headers)
  const named = CONVERSATION_HEADERS.map((key) => h.get(key)?.trim()).find(
    (value): value is string => value !== undefined && value.length > 0,
  )
  const who = accountKeyOf(access, identity)
  let chatid: string
  if (named !== undefined) {
    chatid = chatUuidOf(named, who)
  } else {
    let existing = loneChats.get(who)
    if (existing === undefined) {
      existing = randomUUID()
      loneChats.set(who, existing)
    }
    chatid = existing
  }
  return { chatid, msgid: randomUUID() }
}

function loomyHex(n: number): string {
  return randomUUID().replaceAll("-", "").slice(0, n)
}

export function chatHeaders(
  access: string,
  identity?: LoomyChatIdentity,
  incoming?: Headers | Record<string, string>,
): Record<string, string> {
  return {
    Accept: "text/event-stream",
    "Content-Type": "application/json; charset=utf-8",
    Authorization: `Bearer ${access}`,
    token: access,
    "X-Loomy-Client": "loomy-desktop/2.0.0",
    "X-Loomy-Kernel": "pi/1.4.0",
    "X-Loomy-Device-ID": deviceIdFor(access, identity),
    ...chatIdsFor(access, incoming, identity),
    traceparent: `00-${loomyHex(32)}-${loomyHex(16)}-01`,
    TurnId: randomUUID(),
  }
}

/** Overwrites per-request Loomy fields on top of merged caller headers. */
export function withChatIdentityHeaders(
  access: string,
  headers: Headers,
  identity?: LoomyChatIdentity,
): Headers {
  const extra = chatIdsFor(access, headers, identity)
  const out = new Headers(headers)
  out.set("X-Loomy-Device-ID", deviceIdFor(access, identity))
  out.set("chatid", extra.chatid)
  out.set("msgid", extra.msgid)
  out.set("X-Loomy-Client", "loomy-desktop/2.0.0")
  out.set("X-Loomy-Kernel", "pi/1.4.0")
  const contentType = out.get("Content-Type")
  if (contentType === null || contentType.toLowerCase().startsWith("application/json")) {
    out.set("Content-Type", "application/json; charset=utf-8")
  }
  return out
}

const BODY_CAP = 3 * 1024 * 1024 - 4096
const CAP_SAID = /请求有误，请重试|若多次出现请更新应用版本/

function bodyBytesOf(init: Parameters<Fetcher>[1]): number {
  const body = init?.body
  if (body === undefined || body === null) return 0
  if (typeof body === "string") return Buffer.byteLength(body)
  if (body instanceof Uint8Array) return body.byteLength
  if (body instanceof ArrayBuffer) return body.byteLength
  return 0
}

/**
 * Loomy answers an over-cap request with 400/413/422 and 「请求有误，请重试」.
 * Rebuilt as HTTP 413 `request_too_large` so magpie learns the byte cap and
 * switches group members. Only 400/413/422 are touched, so `rewriteAuthFailure`'s
 * 401s pass straight through.
 */
export function rewriteOversizeFailure(fetcher: Fetcher): Fetcher {
  const wrapped = async (
    input: Parameters<Fetcher>[0],
    init?: Parameters<Fetcher>[1],
  ): Promise<Response> => {
    const sent = bodyBytesOf(init)
    const response = await fetcher(input, init)
    if (response.status !== 400 && response.status !== 413 && response.status !== 422) {
      return response
    }
    if (sent <= BODY_CAP) return response
    const text = await response.clone().text().catch(() => "")
    if (!CAP_SAID.test(text)) return response
    let said = "no reason given"
    try {
      const message = asObject(asObject(JSON.parse(text))?.error)?.message
      const parsed = str(message)?.trim()
      if (parsed !== undefined && parsed.length > 0) said = parsed
    } catch {
      // Non-JSON vendor body: keep the generic note.
    }
    return new Response(
      JSON.stringify({
        error: {
          message: `request body is too large: the request is ${(sent / 1048576).toFixed(1)} MB, over the 3 MB Loomy takes in one request (Loomy said: ${said})`,
          type: "request_too_large",
          param: null,
          code: 413,
        },
      }),
      {
        status: 413,
        headers: {
          "content-type": "application/json",
          "x-loomy-vendor-status": String(response.status),
          "x-loomy-body-bytes": String(sent),
        },
      },
    )
  }
  return wrapped as Fetcher
}

/** Extracts `loomy_web_session` from a bare value, `k=v` or a Cookie header. */
export function webSessionOf(raw: unknown): string {
  const s = str(raw)?.trim() ?? ""
  if (!s) return ""
  const named = /(?:^|;\s*)loomy_web_session=([^;]*)/.exec(s)
  const v = (named ? (named[1] ?? "") : s).trim()
  if (!v || /[\s;,"\'\\\x00-\x1f\x7f]/.test(v)) return ""
  return v
}

export const LOOMY_WEB_SESSION_METHOD_LABEL = "只更新网页会话（签到用，不影响登录）"

/** Vendor's business day (Asia/Shanghai, UTC+8) as YYYY-MM-DD. */
export function loomyBusinessDate(now: number = Date.now()): string {
  return new Date(now + 8 * 3600 * 1000).toISOString().slice(0, 10)
}

function webSaid(payload: unknown, text: string): string {
  const record = asObject(payload)
  const err = record?.error
  const errObj = asObject(err)
  const parts: string[] = []
  for (const value of [
    typeof err === "string" ? err : (str(errObj?.code) ?? num(errObj?.code)),
    str(errObj?.message),
    str(record?.code) ?? num(record?.code),
    str(record?.message),
    str(record?.msg),
  ]) {
    if (value === undefined) continue
    const textValue = String(value).trim()
    if (textValue.length > 0) parts.push(textValue)
  }
  if (parts.length > 0) return [...new Set(parts)].join(" ")
  const said = text.replace(/\s+/g, " ").trim()
  return said.length > 200 ? `${said.slice(0, 200).trimEnd()}…` : said
}

/**
 * The real daily check-in: `POST loomy.xunfei.cn/api/workspace/points/daily-check-in`
 * with the `loomy_web_session` cookie. Web cookie failures return `failed`
 * and never `SignInExpiredError` — the gateway chat session is separate.
 */
export async function checkinDailyOnWeb(
  fetcher: Fetcher,
  rawWebSession: unknown,
  now: number = Date.now(),
): Promise<CheckinResult> {
  const cookie = webSessionOf(rawWebSession)
  if (!cookie) {
    return { outcome: "failed", message: "未签到：Loomy 网页会话 loomy_web_session 为空或格式无效" }
  }
  const date = loomyBusinessDate(now)
  let response: Response
  try {
    response = await fetcher(`${LOOMY_WEB_BASE}/api/workspace/points/daily-check-in`, {
      method: "POST",
      headers: {
        Cookie: LOOMY_WEB_SESSION_COOKIE + "=" + cookie,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ businessDate: date }),
      redirect: "manual",
      signal: AbortSignal.timeout(LOOMY_REQUEST_TIMEOUT_MS),
    })
  } catch (error) {
    return { outcome: "failed", message: `每日签到请求失败：${errorMessage(error)}` }
  }
  const text = await response.text().catch(() => "")
  let payload: unknown
  try {
    payload = JSON.parse(text)
  } catch {
    payload = undefined
  }
  const said = webSaid(payload, text)
  if (response.status === 401 || (response.status >= 300 && response.status < 400)) {
    return {
      outcome: "failed",
      message: `未签到：Loomy 网页签到返回 HTTP ${response.status}，网页会话 loomy_web_session 多半已失效，请在网页重新登录后通过「${LOOMY_WEB_SESSION_METHOD_LABEL}」更新${said ? `（${said}）` : ""}`,
    }
  }
  if (!response.ok) {
    return {
      outcome: "failed",
      message: `未签到：Loomy 网页签到返回 HTTP ${response.status}${said ? `：${said}` : ""}`,
    }
  }
  const day = asObject(asObject(asObject(payload)?.data)?.dailyCheckIn)
  const status = str(day?.status)
  const businessDate = str(day?.businessDate)
  if (asObject(payload)?.success !== true || status !== "claimed" || businessDate !== date) {
    const snippet = text.replace(/\s+/g, " ").trim().slice(0, 200)
    return {
      outcome: "failed",
      message: `未确认今日（${date}）签到：Loomy 回答 ${snippet || "空"}`,
    }
  }
  const amount = num(day?.amount)
  return {
    outcome: "done",
    message: `今日（${date}）签到已确认${amount !== undefined ? `：每日赠送 ${amount} 积分` : ""}`,
  }
}

export type LoomyRead<T> = { ok: true; data: T } | { ok: false; code: string; message: string }

/**
 * A product call that reports failure instead of throwing, for the read-only
 * hooks (`usage`) that should tell the host what went wrong rather than fail
 * the whole account. A signed-out answer is still reported as its code, and
 * the caller turns it into `signIn: "expired"`.
 */
export async function productRead<T = Record<string, unknown>>(
  fetcher: Fetcher,
  access: string,
  path: string,
  init: { method?: string; body?: string } = {},
): Promise<LoomyRead<T | undefined>> {
  let result: Awaited<ReturnType<typeof httpJson>>
  try {
    result = await httpJson(fetcher, `${LOOMY_API_BASE}${path}`, {
      method: init.method ?? "GET",
      headers:
        init.body === undefined
          ? businessHeaders(access)
          : { ...businessHeaders(access), "Content-Type": "application/json; charset=utf-8" },
      ...(init.body === undefined ? {} : { body: init.body }),
      timeoutMs: LOOMY_REQUEST_TIMEOUT_MS,
    })
  } catch (error) {
    return { ok: false, code: "NETWORK", message: errorMessage(error) }
  }
  const envelope = parseEnvelope<T>(result.json)
  if (!envelope.ok) return { ok: false, code: envelope.code, message: envelope.message }
  return { ok: true, data: envelope.data }
}

/** Every chat model the account may use, as the service lists it. */
export async function fetchCatalog(fetcher: Fetcher, access: string): Promise<unknown[]> {
  let result: Awaited<ReturnType<typeof httpJson<unknown>>>
  try {
    result = await httpJson<unknown>(fetcher, `${LOOMY_API_BASE}${LOOMY_PATHS.models}`, {
      headers: businessHeaders(access),
      timeoutMs: LOOMY_REQUEST_TIMEOUT_MS,
    })
  } catch (error) {
    throw new VendorError(VENDOR, `模型列表读取失败：${errorMessage(error)}`, {
      code: "NETWORK",
      cause: error,
    })
  }

  // The catalog moved to OpenAI's {object, data} shape, while business
  // endpoints still use {code, desc, data}. Classify the HTTP result before
  // accepting either success shape. A non-legacy 401 must never look like an
  // empty catalog: the host needs the signed-out signal to request sign-in.
  const payload = result.json
  const root = asObject(payload)
  const legacy = root?.code !== undefined
  if (!result.ok) {
    const envelope = legacy ? parseEnvelope<unknown>(payload) : undefined
    if (result.status === 401 || envelope?.code === LOOMY_SIGNED_OUT_CODE) {
      throw new SignInExpiredError(
        VENDOR,
        `模型列表被拒绝：${envelope?.message ?? "登录态已失效，请重新登录"}`,
      )
    }
    const message = envelope !== undefined && !envelope.ok ? envelope.message : `HTTP ${result.status}`
    throw new VendorError(VENDOR, `模型列表读取失败：${message}`, {
      ...(envelope?.code === undefined ? {} : { code: envelope.code }),
      status: result.status,
    })
  }

  const envelope = legacy ? parseEnvelope<unknown>(payload) : { ok: true as const, data: payload }

  if (!envelope.ok) {
    if (envelope.code === LOOMY_SIGNED_OUT_CODE) {
      throw new SignInExpiredError(VENDOR, `模型列表被拒绝：${envelope.message}`)
    }
    throw new VendorError(VENDOR, `模型列表读取失败：${envelope.message}`, {
      code: envelope.code,
      status: result.status,
    })
  }
  const data = envelope.data
  const list = asArray(data) ?? asArray(asObject(data)?.data) ?? asArray(asObject(data)?.list)
  return list ?? []
}

export interface LoomyPoints {
  /** The permanent pool: sign-up credits and the new-user tasks. */
  permanent?: number
  /** The daily pool, which refills each Beijing day and is not given back. */
  daily?: number
  /** Both pools, as the service totals them. */
  available?: number
  /** Only the first-login answer carries these three. */
  dailyQuota?: number
  dailyConsumed?: number
  dailyCycleDate?: string
}

function readPoints(data: Record<string, unknown> | undefined): LoomyPoints {
  if (data === undefined) return {}
  const pick = (key: string): number | undefined => {
    const value = num(data[key])
    return value === undefined ? undefined : value
  }
  const permanent = pick("balance")
  const daily = pick("dailyBalance")
  const available = pick("availableBalance")
  const dailyQuota = pick("dailyQuota")
  const dailyConsumed = pick("dailyConsumed")
  const dailyCycleDate = str(data.dailyCycleDate)
  return {
    ...(permanent === undefined ? {} : { permanent }),
    ...(daily === undefined ? {} : { daily }),
    ...(available === undefined ? {} : { available }),
    ...(dailyQuota === undefined ? {} : { dailyQuota }),
    ...(dailyConsumed === undefined ? {} : { dailyConsumed }),
    ...(dailyCycleDate === undefined ? {} : { dailyCycleDate }),
  }
}

/** The balances, read-only: `points/records` has no side effects. */
export async function fetchPoints(fetcher: Fetcher, access: string): Promise<LoomyRead<LoomyPoints>> {
  const result = await productRead<Record<string, unknown>>(fetcher, access, LOOMY_PATHS.points)
  if (!result.ok) return result
  return { ok: true, data: readPoints(result.data) }
}

export interface LoomyDailyGrant extends LoomyPoints {
  /** True when the day's quota was already handed out. */
  alreadyProcessed: boolean
}

/**
 * Asks for the day's quota (`points/first-login`). It is what the vendor's
 * own client calls after a sign-in, and what its check-in button presses; it
 * is idempotent, and the answer carries the `dailyQuota` nothing else tells.
 */
export async function claimDailyQuota(fetcher: Fetcher, access: string): Promise<LoomyRead<LoomyDailyGrant>> {
  const result = await productRead<Record<string, unknown>>(fetcher, access, LOOMY_PATHS.firstLogin, {
    method: "POST",
    body: "{}",
  })
  if (!result.ok) return result
  return {
    ok: true,
    data: { ...readPoints(result.data), alreadyProcessed: result.data?.alreadyProcessed === true },
  }
}

// ---- the new-user tasks ------------------------------------------------------

export interface LoomyOnboarding {
  /** A flag per known key; an unknown or missing key reads as not done. */
  tasks: Record<string, boolean>
  /** How many of the eight are done, counted against this package's table. */
  done: number
  /** What the done ones are worth, summed locally (see `claimOnboardingTasks`). */
  earned: number
  /** What all of them are worth: 10 000, or the service's own total. */
  total: number
}

/** Reads the task flags, keeping only the keys this package knows. */
function readOnboarding(data: Record<string, unknown> | undefined): LoomyOnboarding {
  const raw = asObject(data?.tasks) ?? {}
  const tasks: Record<string, boolean> = {}
  for (const key of Object.keys(LOOMY_TASK_POINTS)) tasks[key] = raw[key] === true
  const doneKeys = Object.keys(tasks).filter((key) => tasks[key] === true)
  // The service's own `earned` is deliberately ignored: JetHub found it
  // disagreeing with the table, and the client itself sums locally.
  const stated = num(data?.total)
  return {
    tasks,
    done: doneKeys.length,
    earned: earnedOf(doneKeys),
    total: stated === undefined ? LOOMY_ONBOARDING_TOTAL : stated,
  }
}

/** The task flags, read-only. */
export async function fetchOnboarding(fetcher: Fetcher, access: string): Promise<LoomyRead<LoomyOnboarding>> {
  const result = await productRead<Record<string, unknown>>(fetcher, access, LOOMY_PATHS.onboardingTasks)
  if (!result.ok) return result
  return { ok: true, data: readOnboarding(result.data) }
}

/**
 * Claims every task the account has not finished, and reports what it did.
 *
 * One `POST` per unfinished key, in table order, skipping the finished ones
 * entirely — an account that has them all (the usual case after the first
 * claim) spends no request at all. The service is idempotent per key and
 * answers `alreadyCompleted: true` for one it had already set, which counts
 * as success here for the same reason: the flag is set and the credits are
 * there either way.
 *
 * The first refusal stops the run: a signed-out session would answer
 * `100002` to every remaining key, and eight guaranteed failures are worse
 * than one reported failure. The partial result is returned with the error,
 * so the caller can say how far it got.
 */
export interface LoomyOnboardingClaim {
  /** The keys claimed in this run, in table order. */
  claimed: string[]
  /** The keys that were already done, which cost no request. */
  skipped: string[]
  /** What every done key is worth, once this run's are counted. */
  earned: number
  total: number
  done: number
  /** The service's refusal that stopped the run, when one did. */
  error?: { code: string; message: string }
}

/** What a particular set of task keys is worth, summed locally. */
function earnedOf(keys: readonly string[]): number {
  return keys.reduce((sum, key) => sum + (LOOMY_TASK_POINTS[key] ?? 0), 0)
}

export async function claimOnboardingTasks(
  fetcher: Fetcher,
  access: string,
): Promise<LoomyRead<LoomyOnboardingClaim>> {
  const state = await fetchOnboarding(fetcher, access)
  if (!state.ok) return state
  return await claimKnownTasks(fetcher, access, state.data)
}

/**
 * Claims the unfinished keys of a reading the caller already has.
 *
 * Split out for `tasks.ts`, which reads the flags for the card anyway: going
 * through `claimOnboardingTasks` there would read the same list twice in a
 * row. Everything else — the order, the skip, the stop on the first refusal —
 * is the same as the one-shot version above.
 */
export async function claimKnownTasks(
  fetcher: Fetcher,
  access: string,
  state: LoomyOnboarding,
): Promise<LoomyRead<LoomyOnboardingClaim>> {
  const claimed: string[] = []
  const skipped: string[] = []
  const doneKeys = Object.keys(state.tasks).filter((key) => state.tasks[key] === true)
  for (const key of Object.keys(LOOMY_TASK_POINTS)) {
    if (state.tasks[key] === true) {
      skipped.push(key)
      continue
    }
    const result = await productRead<Record<string, unknown>>(
      fetcher,
      access,
      LOOMY_PATHS.onboardingComplete,
      {
        method: "POST",
        body: JSON.stringify({ key }),
      },
    )
    if (!result.ok) {
      return {
        ok: true,
        data: {
          claimed,
          skipped,
          earned: earnedOf(doneKeys),
          total: state.total,
          done: doneKeys.length,
          error: { code: result.code, message: result.message },
        },
      }
    }
    claimed.push(key)
    doneKeys.push(key)
  }
  return {
    ok: true,
    data: { claimed, skipped, earned: earnedOf(doneKeys), total: state.total, done: doneKeys.length },
  }
}

// ---- WeChat's own pages ------------------------------------------------------

export function wechatAuthUrl(state: string): string {
  const query = new URLSearchParams({
    appid: LOOMY_WECHAT_APP_ID,
    redirect_uri: LOOMY_WECHAT_REDIRECT_URI,
    response_type: "code",
    scope: "snsapi_login",
    state,
  })
  return `https://open.weixin.qq.com/connect/qrconnect?${query.toString()}#wechat_redirect`
}

/** The uuid the authorization page carries, from either of its two forms. */
export function extractUuid(html: unknown): string {
  if (typeof html !== "string") return ""
  const pattern = /^[A-Za-z0-9_\-=+/]{6,64}$/
  const fromImage = html.match(/\/connect\/qrcode\/([A-Za-z0-9_\-=+/]+)/)
  if (fromImage?.[1] !== undefined && pattern.test(fromImage[1])) return fromImage[1]
  const fromPoll = html.match(/l\/qrconnect\?uuid=([A-Za-z0-9_\-=+/]+)/)
  if (fromPoll?.[1] !== undefined && pattern.test(fromPoll[1])) return fromPoll[1]
  return ""
}

export function wechatQrUrl(uuid: string): string {
  return `https://open.weixin.qq.com/connect/qrcode/${encodeURIComponent(uuid)}`
}

export interface LoomyQr {
  uuid: string
  /** The QR as a `data:` URL: the page inlines it, so it loads nothing. */
  image: string
}

/**
 * Fetches the authorization page, takes its uuid, and downloads the QR the
 * page would have shown. The page itself is never loaded in a browser: the
 * code comes from the long poll below.
 */
export async function fetchWechatQr(fetcher: Fetcher, state: string): Promise<LoomyQr> {
  const page = await httpJson(fetcher, wechatAuthUrl(state), {
    headers: { "User-Agent": LOOMY_WECHAT_UA, Referer: "https://open.weixin.qq.com/" },
    timeoutMs: 30_000,
  })
  if (!page.ok) throw new VendorError(VENDOR, `微信授权页返回 HTTP ${page.status}`)
  const uuid = extractUuid(page.text)
  if (uuid.length === 0) {
    throw new VendorError(VENDOR, "微信授权页里没有二维码 uuid（页面结构可能变了）")
  }
  const image = await httpBytes(fetcher, wechatQrUrl(uuid), {
    headers: { "User-Agent": LOOMY_WECHAT_UA, Referer: "https://open.weixin.qq.com/" },
    timeoutMs: 30_000,
  })
  if (!image.ok) throw new VendorError(VENDOR, `微信二维码返回 HTTP ${image.status}`)
  const mime = imageMime(image.bytes)
  if (mime === "" || image.bytes.length < 200) {
    throw new VendorError(VENDOR, "微信二维码不是图片（多半是错误页）")
  }
  return { uuid, image: `data:${mime};base64,${Buffer.from(image.bytes).toString("base64")}` }
}

/** By magic number: the service answers JPEG, but a PNG or GIF is still a QR. */
function imageMime(bytes: Uint8Array): string {
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg"
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png"
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) return "image/gif"
  return ""
}

export type LoomyQrStatus = "waiting" | "scanned" | "confirmed" | "cancelled" | "expired" | "error"

export interface LoomyQrPoll {
  status: LoomyQrStatus
  /** Only when confirmed: the one-time WeChat code. */
  code: string
  /** The numeric `wx_errcode` from this frame; it is WeChat's `last` cursor. */
  errcode: string
}

/**
 * One long poll of WeChat's page.
 *
 * The statuses are the authorization page's own `switch(wx_errcode)`:
 * 408 waiting, 404 scanned and waiting for confirmation, 405 confirmed with
 * the code in that very frame, 403 cancelled, 402 the QR expired. Reading
 * 404 and 405 the other way round is a bug the vendor's own page disproves:
 * a user who confirms leaves the poll at 405, so waiting for a 404 with a
 * code waits forever (JetHub shipped that bug once).
 */
export async function pollWechat(
  fetcher: Fetcher,
  input: { uuid: string; last?: string },
): Promise<LoomyQrPoll> {
  const query = new URLSearchParams({ uuid: input.uuid, _: String(Date.now()) })
  if (input.last !== undefined && input.last.length > 0) query.set("last", input.last)
  let body: string
  try {
    const result = await httpJson<unknown>(
      fetcher,
      `https://long.open.weixin.qq.com/connect/l/qrconnect?${query.toString()}`,
      {
        headers: { "User-Agent": LOOMY_WECHAT_UA, Referer: wechatAuthUrl("") },
        timeoutMs: LOOMY_WECHAT_POLL_TIMEOUT_MS,
      },
    )
    body = result.text
  } catch {
    // A poll that failed is not the flow failing: the caller asks again.
    return { status: "error", code: "", errcode: "" }
  }
  const errcode = body.match(/wx_errcode\s*=\s*(\d+)/)?.[1] ?? ""
  const code = body.match(/wx_code\s*=\s*'([^']*)'/)?.[1] ?? ""
  switch (errcode) {
    case "405":
      // 405 without a code is the odd answer, not a success: keep waiting
      // rather than trade an empty code for a session.
      return code.length > 0
        ? { status: "confirmed", code, errcode }
        : { status: "scanned", code: "", errcode }
    case "404":
      return { status: "scanned", code: "", errcode }
    case "403":
      return { status: "cancelled", code: "", errcode }
    case "402":
      return { status: "expired", code: "", errcode }
    default:
      return { status: "waiting", code: "", errcode }
  }
}
