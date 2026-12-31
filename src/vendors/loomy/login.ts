/**
 * Loomy's two ways in.
 *
 * **WeChat, by QR code.** The code WeChat hands out is not delivered by a
 * redirect — the app's callback page 404s — so this plugin fetches the
 * authorization page, takes its uuid, downloads the QR as a `data:` URL, and
 * long-polls WeChat for the status (see `api.ts`). The QR and the status live
 * on a loopback page this module serves; a WeChat account that has never
 * bound a phone number is asked for one on that same page, which is the four
 * step dance the `bind*` functions implement.
 *
 * **SMS, on the local page.** xfyun's account service takes a phone number
 * and a code. The loopback page keeps this flow compatible with both hosts'
 * OAuth callback shape. The way in for an account with no WeChat at hand.
 *
 * Both flows sign against `account.xfinfr.com` with an AccessKey. That pair
 * is the public one shipped in the vendor client, so neither flow needs
 * configuring: SMS used to sit behind a user-supplied `accessKeyId` /
 * `accessKeySecret`, but the shipped pair signs the same endpoints (probed
 * live on 2026-10-15), so the flow is on by default and user keys only
 * override. `loginMethods` has the details.
 */

import { readCredential } from "../../core/credentials.ts"
import { errorMessage } from "../../core/errors.ts"
import type { Fetcher } from "../../core/http.ts"
import { notFound, type PageRequest, type PageResponse, PageServer } from "../../core/local-page.ts"
import { vendorLogger } from "../../core/log.ts"
import { jsonFail, jsonOk, renderLoginPage } from "../../core/login-page.ts"
import type { AuthMethod, PluginClient, SignInResult } from "../../core/types.ts"
import { createSettlement, mainlandPhone, maskPhone, randomId, sleep } from "../../core/util.ts"
import {
  bindCheckCode,
  LOOMY_WEB_SESSION_METHOD_LABEL,
  webSessionOf,
  bindSendMsg,
  bindSkip,
  bindWechat,
  claimDailyQuota,
  fetchWechatQr,
  type LoomyAccountKeys,
  loginWithSmsCode,
  pollWechat,
  sendSmsCode,
} from "./api.ts"
import { LOOMY_CLIENT_ACCESS_KEYS } from "./bundled-credentials.ts"
import {
  LOOMY_ACCESS_KEY_ID,
  LOOMY_ACCESS_KEY_SECRET,
  LOOMY_ID,
  LOOMY_SESSION_TTL_SECONDS,
  LOOMY_SIGN_IN_QUOTA_DEADLINE_MS,
  LOOMY_SIGN_IN_TIMEOUT_MS,
  LOOMY_SMS_LOGIN_OPTION,
  LOOMY_SMS_SEND_COOLDOWN_MS,
  LOOMY_SMS_SENDS_PER_FLOW,
} from "./product.ts"

export interface LoomyLoginDeps {
  options: Record<string, unknown>
  client: PluginClient
  fetcher: Fetcher
  signInTimeoutMs?: number
  /** The clock the SMS cooldown reads; tests pin it, the host leaves it out. */
  now?: () => number
  /** How long a sign-in waits for the day's quota; tests shorten it. */
  quotaDeadlineMs?: number
}

/**
 * The AccessKey pair an account request is signed with: the user's, when
 * they configured one, otherwise the public pair from the vendor client.
 *
 * The user's pair wins so a rotation of the shipped one can be worked around
 * without waiting for a release — the escape hatch `docs/vendors.md`
 * describes. `options.smsLogin: false` turns the SMS method off entirely.
 */
export function accountKeys(options: Record<string, unknown>): LoomyAccountKeys | undefined {
  if (!smsLoginEnabled(options)) return undefined
  const accessKeyId = readCredential(LOOMY_ACCESS_KEY_ID, options)
  const accessKeySecret = readCredential(LOOMY_ACCESS_KEY_SECRET, options)
  if (accessKeyId !== undefined && accessKeySecret !== undefined) {
    return { accessKeyId, accessKeySecret }
  }
  return LOOMY_CLIENT_ACCESS_KEYS
}

/** Whether the SMS sign-in method is offered; on unless explicitly disabled. */
export function smsLoginEnabled(options: Record<string, unknown>): boolean {
  return options[LOOMY_SMS_LOGIN_OPTION] !== false
}

/**
 * The keys an SMS request signs with. Only the SMS page reaches this, and it
 * only exists while `accountKeys` answers; the throw is the compiler's, and
 * a future caller's, reminder of that.
 */
function smsKeys(options: Record<string, unknown>): LoomyAccountKeys {
  const keys = accountKeys(options)
  if (keys === undefined) throw new Error("短信登录已被 options.smsLogin 关闭")
  return keys
}

/**
 * What a finished sign-in hands the host.
 *
 * `refresh: ""` is deliberate and is *not* a renewal: the host stores an
 * OAuth sign-in only when the result carries a `refresh` field, and Loomy has
 * no renewal endpoint at all. No `auth.refresh` hook is exported, so the
 * empty value is never used — it only marks the shape. `docs/vendors.md` says
 * the same about the session's expiry, which is this package's arithmetic
 * rather than a value the service states.
 */
export function signInResult(
  login: { access: string; userid: string; phone?: string },
  now = Date.now(),
  quota?: { dailyQuota?: number; dailyCycleDate?: string },
): SignInResult {
  const label = login.phone === undefined ? login.userid : maskPhone(login.phone)
  return {
    type: "success",
    access: login.access,
    refresh: "",
    expires: now + LOOMY_SESSION_TTL_SECONDS * 1000,
    accountId: label,
    userid: login.userid,
    ...(login.phone === undefined ? {} : { phone: login.phone }),
    // The day's quota rides along with the sign-in so the account starts out
    // knowing it. It cannot be written afterwards: this result is what the
    // host stores, and the `usage` read that would otherwise fill it in has
    // no way to learn it — `points/records` does not state `dailyQuota`
    // (probed 2026-10-15; only the check-in answer does). Without this the
    // daily window stays `aside` ("今日剩余 0", no percentage, not routed by)
    // until the user happens to press a check-in.
    ...(quota?.dailyQuota === undefined ? {} : { dailyQuota: quota.dailyQuota }),
    ...(quota?.dailyCycleDate === undefined ? {} : { dailyCycleDate: quota.dailyCycleDate }),
  }
}

/**
 * Asks the service for the day's quota, as the vendor's own client does after
 * a sign-in — and it does so after **both** of them (the renderer bundle calls
 * `points/first-login` on the SMS path and on the WeChat path alike), so both
 * sign-in methods here call this. It is idempotent, and it is what makes the
 * day's `dailyQuota` known.
 *
 * Its answer is returned to be stored **with the sign-in** (`signInResult`),
 * not written back afterwards: this runs before the host has stored the
 * account, so `client.auth.set` has nothing to write to yet. The `usage` read
 * cannot make it up either — `points/records` does not state `dailyQuota`
 * (probed 2026-10-15), so a new account would show no percentage until its
 * first check-in. Hence the quota travels inside the sign-in result.
 *
 * Best effort: a sign-in that worked is not undone because this failed, and
 * it is not held up for long either — the caller's `raceQuota` gives up on
 * `LOOMY_SIGN_IN_QUOTA_DEADLINE_MS` and lands the sign-in without a quota.
 */
async function initializeQuota(input: {
  client: PluginClient
  fetcher: Fetcher
  access: string
}): Promise<{ dailyQuota?: number; dailyCycleDate?: string }> {
  const log = vendorLogger(input.client, LOOMY_ID)
  try {
    const grant = await claimDailyQuota(input.fetcher, input.access)
    if (grant.ok) {
      return {
        ...(grant.data.dailyQuota === undefined ? {} : { dailyQuota: grant.data.dailyQuota }),
        ...(grant.data.dailyCycleDate === undefined ? {} : { dailyCycleDate: grant.data.dailyCycleDate }),
      }
    }
    await log.warn(`登录后初始化每日额度失败：${grant.message}`)
  } catch (error) {
    await log.warn(`登录后初始化每日额度失败：${errorMessage(error)}`)
  }
  return {}
}

/**
 * The day's quota, or nothing when it takes too long.
 *
 * `initializeQuota` is a network call that has to finish before the sign-in
 * result is handed over (the quota is stored inside it), so it needs a
 * ceiling of its own: a vendor that answers slowly would otherwise hold the
 * whole sign-in open. Losing the race costs the daily window its percentage
 * until the first check-in — the sign-in itself is unaffected.
 */
async function raceQuota(
  input: Parameters<typeof initializeQuota>[0],
  deadlineMs: number,
): Promise<{ dailyQuota?: number; dailyCycleDate?: string }> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const expired = new Promise<{ dailyQuota?: number; dailyCycleDate?: string }>((resolve) => {
    timer = setTimeout(() => resolve({}), deadlineMs)
    timer.unref?.()
  })
  try {
    return await Promise.race([initializeQuota(input), expired])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

// ---- the QR page -------------------------------------------------------------

type FlowPhase = "waiting" | "scanned" | "bind" | "done" | "cancelled" | "expired" | "failed"

interface FlowState {
  phase: FlowPhase
  message: string
  qr: string
  /** Monotonically increases whenever a new QR is issued. */
  generation: number
  /** The QR identity the browser must echo on binding mutations. */
  uuid: string
}

/**
 * What the phone-binding steps have established so far. It is kept apart
 * from the page's own state because the page never reads it: the only thing
 * the browser learns is the answer to the request it just made.
 */
interface BindState {
  /** The QR generation and uuid this binding belongs to. */
  generation: number
  uuid: string
  /** The code `bind/auth` handed out for this scan. */
  rcode: string
  /** The number the service accepted a send for. */
  phone: string
  /** True once a code went out for `phone`, and only for it. */
  smsSent: boolean
  /** The `msgid` of that send, which the check needs. */
  msgid?: string
  sending?: boolean
  verifying?: boolean
  verifyPromise?: Promise<PageResponse>
  lastVerifyResponse?: PageResponse
}

const PHASE_TEXT: Record<FlowPhase, string> = {
  waiting: "等待扫码…",
  scanned: "已扫码，请在微信里确认",
  bind: "该微信还没有绑定手机号，请在下方填写",
  done: "登录成功，可以关闭此页面",
  cancelled: "已取消扫码",
  expired: "二维码已刷新，请重新扫码",
  failed: "登录失败",
}

function renderQrPage(state: FlowState): string {
  const script = `
  var bindGeneration = 0;
  var bindUuid = "";
  var stop = cnPoll("state", function (next) {
    bindGeneration = Number(next.generation) || 0;
    bindUuid = typeof next.uuid === "string" ? next.uuid : "";
    var image = document.getElementById("cn-qr-img");
    if (next.qr && image && image.getAttribute("src") !== next.qr) image.src = next.qr;
    var bind = document.getElementById("cn-bind");
    if (bind) bind.className = next.phase === "bind" ? "" : "cn-hidden";
    if (next.phase === "done") { cnDone(stop, next.message); return; }
    if (next.phase === "failed" || next.phase === "cancelled") {
      stop();
      cnStatus("cn-status", next.message || "登录失败", "err");
      return;
    }
    cnStatus("cn-status", next.message || "");
  }, 1200);
  var send = document.getElementById("cn-send");
  if (send) send.addEventListener("click", function () {
    cnStatus("cn-status", "正在发送验证码…");
    cnPost("phone", {
      phone: document.getElementById("cn-phone").value.trim(),
      generation: bindGeneration,
      uuid: bindUuid
    })
      .then(function (data) { cnStatus("cn-status", data.message || "验证码已发送", "ok"); })
      .catch(function (e) { cnStatus("cn-status", e.message || "发送失败", "err"); });
  });
  var verify = document.getElementById("cn-verify");
  if (verify) verify.addEventListener("click", function () {
    cnStatus("cn-status", "正在验证…");
    cnPost("verify", {
      code: document.getElementById("cn-code").value.trim(),
      generation: bindGeneration,
      uuid: bindUuid
    })
      .then(function () { cnDone(stop, "登录成功，可以关闭此页面"); })
      .catch(function (e) { cnStatus("cn-status", e.message || "验证失败", "err"); });
  });
`
  return renderLoginPage({
    title: "登录 Loomy",
    note: "用微信扫一扫；首次登录需要绑定手机号",
    accent: "#1f6feb",
    body: `
      <div class="cn-qr"><img id="cn-qr-img" alt="微信扫码登录" src="${state.qr}"></div>
      <p class="cn-hint">二维码失效后会自动刷新</p>
      <div id="cn-bind" class="cn-hidden">
        <label for="cn-phone">手机号（微信未绑定，填一次即可）</label>
        <div class="cn-row">
          <input id="cn-phone" type="tel" inputmode="numeric" maxlength="11" placeholder="11 位手机号">
          <button class="cn-quiet" id="cn-send" type="button">获取验证码</button>
        </div>
        <label for="cn-code">短信验证码</label>
        <input id="cn-code" type="text" inputmode="numeric" maxlength="6" placeholder="6 位验证码">
        <button id="cn-verify" type="button">绑定并登录</button>
      </div>`,
    script,
  })
}

/**
 * Sends the binding code. `bind/auth` must have handed out an `rcode` first
 * (the scan that just succeeded did), and only a number the service accepted
 * is remembered: checking a code for a number that never got one can only
 * fail.
 */
async function bindPhoneRequest(
  deps: LoomyLoginDeps,
  session: WechatSession,
  request: PageRequest,
): Promise<PageResponse> {
  const bind = session.bind
  const body = await request.json()
  const identity = bindRequestIdentity(body)
  if (identity === undefined) return jsonFail("二维码已刷新，请重新扫码", 409)
  const { generation, uuid } = identity
  const invalid = bindMutationError(session, generation, uuid)
  if (invalid !== undefined) return invalid
  if (bind.sending) return jsonFail("验证码发送中，请稍候", 409)
  const phone = mainlandPhone(typeof body.phone === "string" ? body.phone : undefined)
  if (phone === undefined) return jsonFail("请输入有效的 11 位手机号")
  // Any prior SMS result is invalid as soon as a new send begins.
  bind.phone = ""
  delete bind.msgid
  bind.smsSent = false
  bind.sending = true
  try {
    const msgid = await bindSendMsg(deps.fetcher, LOOMY_CLIENT_ACCESS_KEYS, { rcode: bind.rcode, phone })
    const stale = bindMutationError(session, generation, uuid)
    if (stale !== undefined) return stale
    bind.msgid = msgid
    bind.phone = phone
    bind.smsSent = true
    return jsonOk({ message: `验证码已发送到 ${maskPhone(phone)}` })
  } catch (error) {
    if (session.state.generation !== generation || session.uuid !== uuid) {
      return jsonFail("发送请求已过期，请重新扫码", 409)
    }
    delete bind.msgid
    bind.smsSent = false
    return jsonFail(errorMessage(error))
  } finally {
    if (session.state.generation === generation && session.uuid === uuid) bind.sending = false
  }
}

/** Checks the code, and a success is the sign-in. */
async function bindVerifyRequest(
  deps: LoomyLoginDeps,
  session: WechatSession,
  request: PageRequest,
  complete: (login: { access: string; userid: string; phone?: string }) => Promise<void>,
): Promise<PageResponse> {
  const bind = session.bind
  const body = await request.json()
  const identity = bindRequestIdentity(body)
  if (identity === undefined) return jsonFail("二维码已刷新，请重新扫码", 409)
  const code = typeof body.code === "string" ? body.code.trim() : ""
  if (code.length === 0) return jsonFail("请输入短信验证码")
  const { generation, uuid } = identity
  const invalid = bindMutationError(session, generation, uuid)
  if (invalid !== undefined) return invalid
  if (bind.verifying && bind.verifyPromise !== undefined) return await bind.verifyPromise
  if (!bind.smsSent || bind.msgid === undefined) return jsonFail("请先获取验证码")
  if (bind.verifying) return jsonFail("验证码验证中，请稍候", 409)
  const input = { rcode: bind.rcode, code, msgid: bind.msgid }
  bind.verifying = true
  const operation = (async (): Promise<PageResponse> => {
    let response: PageResponse
    try {
      const login = await bindCheckCode(deps.fetcher, LOOMY_CLIENT_ACCESS_KEYS, input)
      const stale = bindMutationError(session, generation, uuid)
      if (stale !== undefined) {
        response = stale
      } else {
        // Awaited: the sign-in result (with its quota) must be in hand before
        // the page is told it succeeded, or the user closes it mid-write.
        await complete(login)
        response = jsonOk()
      }
    } catch (error) {
      response = jsonFail(errorMessage(error))
    }
    if (session.state.generation === generation && session.uuid === uuid) {
      bind.lastVerifyResponse = response
      delete bind.verifyPromise
      bind.verifying = false
    }
    return response
  })()
  bind.verifyPromise = operation
  return await operation
}

function bindRequestIdentity(
  body: Record<string, unknown>,
): { generation: number; uuid: string } | undefined {
  const generation = body.generation
  const uuid = typeof body.uuid === "string" ? body.uuid : ""
  if (
    typeof generation !== "number" ||
    !Number.isSafeInteger(generation) ||
    generation < 1 ||
    uuid.length === 0
  ) {
    return undefined
  }
  return { generation, uuid }
}

/** Reject mutations after settlement or when a request belongs to an old QR. */
function bindMutationError(
  session: WechatSession,
  generation: number,
  uuid: string,
): PageResponse | undefined {
  if (
    session.settled() ||
    session.state.phase !== "bind" ||
    session.state.generation !== generation ||
    session.uuid !== uuid ||
    session.bind.generation !== generation ||
    session.bind.uuid !== uuid
  ) {
    return jsonFail("登录流程已结束或二维码已刷新，请重新扫码", 409)
  }
  if (session.bind.rcode.length === 0) return jsonFail("还没有扫码完成，请先扫码")
  return undefined
}

interface StartedFlow {
  url: string
  instructions: string
  done: Promise<SignInResult>
}

/**
 * The mutable state the long poll works on, shared with the page. `uuid` and
 * `last` are the poll's own cursor — the page only ever sees `state`.
 */
interface WechatSession {
  deps: LoomyLoginDeps
  state: FlowState
  bind: BindState
  /** The uuid of the QR on screen; an expired one is replaced. */
  uuid: string
  /** The last status told to WeChat, which it long-polls incrementally by. */
  last: string
  /**
   * The scan already exchanged for an `rcode`. A WeChat `code` is
   * single-use: the moment it has bought an `rcode`, no later frame may
   * spend it again, or the service answers `270101`.
   */
  exchanged: boolean
  settled(): boolean
  settle(login: { access: string; userid: string; phone?: string }): Promise<void>
  fail(message: string): void
}

/**
 * A confirmed scan: an account that is already bound is finished here, one
 * that is not moves the page to its binding step and keeps polling (the
 * binding itself happens through the page's two POSTs).
 *
 * A WeChat code is one-time: the exchange here is the only one this session
 * ever makes for this scan, so a second confirmed frame can never replay it.
 */
async function confirmedStep(session: WechatSession, code: string): Promise<"done" | "bind"> {
  if (session.exchanged) return "bind"
  const keys = LOOMY_CLIENT_ACCESS_KEYS
  const bound = await bindWechat(session.deps.fetcher, keys, code)
  session.exchanged = true
  session.bind.generation = session.state.generation
  session.bind.uuid = session.uuid
  session.bind.phone = ""
  delete session.bind.msgid
  session.bind.smsSent = false
  session.bind.sending = false
  session.bind.verifying = false
  delete session.bind.verifyPromise
  delete session.bind.lastVerifyResponse
  session.bind.rcode = bound.rcode
  if (bound.bound) {
    await session.settle(await bindSkip(session.deps.fetcher, keys, bound.rcode))
    return "done"
  }
  session.state.phase = "bind"
  session.state.message = PHASE_TEXT.bind
  return "bind"
}

/** An expired QR: draw the next one, say so, then wait again. */
async function reissueQr(session: WechatSession): Promise<void> {
  const generation = session.state.generation + 1
  // Invalidate the old QR before awaiting the replacement. Late page
  // requests therefore fail even while the new QR is being fetched.
  session.state.generation = generation
  session.bind.generation = generation
  session.bind.uuid = ""
  session.state.uuid = ""
  session.bind.rcode = ""
  session.bind.phone = ""
  delete session.bind.msgid
  session.bind.smsSent = false
  session.bind.sending = false
  session.bind.verifying = false
  delete session.bind.verifyPromise
  delete session.bind.lastVerifyResponse
  // The old scan's code is gone with the old QR; the new one may be spent.
  session.exchanged = false
  const next = await fetchWechatQr(session.deps.fetcher, randomId())
  if (session.settled() || session.state.generation !== generation) return
  session.uuid = next.uuid
  session.bind.uuid = next.uuid
  session.state.uuid = next.uuid
  session.state.qr = next.image
  session.state.phase = "expired"
  session.state.message = PHASE_TEXT.expired
  await sleep(2_000)
  session.state.phase = "waiting"
  session.state.message = PHASE_TEXT.waiting
}

/**
 * The long poll behind the page, until the sign-in ends or its deadline
 * passes. Each step is one of WeChat's own statuses; the ones this package
 * does not act on are simply waited out.
 */
async function pumpWechat(session: WechatSession): Promise<void> {
  const deadline = Date.now() + (session.deps.signInTimeoutMs ?? LOOMY_SIGN_IN_TIMEOUT_MS)
  while (!session.settled() && Date.now() < deadline) {
    const poll = await pollWechat(session.deps.fetcher, {
      uuid: session.uuid,
      ...(session.last.length === 0 ? {} : { last: session.last }),
    })
    // WeChat's cursor is its numeric errcode, not this plugin's phase name.
    session.last = poll.errcode
    if (poll.status === "confirmed") {
      if ((await confirmedStep(session, poll.code)) === "done") return
      continue
    }
    if (poll.status === "cancelled") {
      session.fail("扫码已被取消，请重新发起登录")
      return
    }
    if (poll.status === "expired") {
      await reissueQr(session)
      continue
    }
    if (poll.status === "scanned") {
      session.state.phase = "scanned"
      session.state.message = PHASE_TEXT.scanned
      continue
    }
    if (poll.status === "error") await sleep(1_000)
  }
  if (!session.settled()) session.fail("登录超时，请重新发起登录")
}

/**
 * Runs one QR sign-in: the page, the long poll and the binding steps.
 *
 * The poll and the page share one `state` object — the page reads it from
 * `GET state`, the poll writes it. Nothing waits for the page: a user who
 * scans and confirms an account that is already bound finishes without ever
 * loading it.
 */
async function startWechat(deps: LoomyLoginDeps): Promise<StartedFlow> {
  const { fetcher } = deps
  const settlement = createSettlement<SignInResult>()
  const first = await fetchWechatQr(fetcher, randomId())
  const state: FlowState = {
    phase: "waiting",
    message: PHASE_TEXT.waiting,
    qr: first.image,
    generation: 1,
    uuid: first.uuid,
  }
  const bind: BindState = { generation: 1, uuid: first.uuid, rcode: "", phone: "", smsSent: false }
  let closed = false

  const close = (): void => {
    if (closed) return
    closed = true
    // Later than the page's own last poll, so "登录成功" stays readable.
    const timer = setTimeout(() => server.close(), 5_000)
    timer.unref?.()
  }

  const settle = async (login: { access: string; userid: string; phone?: string }): Promise<void> => {
    if (settlement.settled) return
    state.phase = "done"
    state.message = PHASE_TEXT.done
    const quota = await raceQuota(
      { client: deps.client, fetcher, access: login.access },
      deps.quotaDeadlineMs ?? LOOMY_SIGN_IN_QUOTA_DEADLINE_MS,
    )
    settlement.settle(signInResult(login, Date.now(), quota))
    close()
  }

  const fail = (message: string): void => {
    if (settlement.settled) return
    state.phase = "failed"
    state.message = message
    settlement.settle({ type: "failed", error: message })
    close()
  }

  const session: WechatSession = {
    deps,
    state,
    bind,
    uuid: first.uuid,
    last: "",
    exchanged: false,
    settled: () => settlement.settled,
    settle,
    fail,
  }

  const server = await PageServer.start(async (request: PageRequest) => {
    if (settlement.settled && request.method === "POST") {
      return jsonFail("登录流程已结束，请重新发起登录", 409)
    }
    if (request.method === "GET" && request.path === "/") {
      return { contentType: "text/html; charset=utf-8", body: renderQrPage(state) }
    }
    if (request.method === "GET" && request.path === "/state") {
      return jsonOk({
        phase: state.phase,
        message: state.message,
        qr: state.qr,
        generation: state.generation,
        uuid: state.uuid,
      })
    }
    if (request.method === "POST" && request.path === "/phone") {
      return bindPhoneRequest(deps, session, request)
    }
    if (request.method === "POST" && request.path === "/verify") {
      return bindVerifyRequest(deps, session, request, settle)
    }
    return notFound()
  })

  void pumpWechat(session).catch((error: unknown) => fail(errorMessage(error)))

  return {
    url: server.url,
    instructions: "在浏览器里打开这个地址，用微信扫码登录",
    done: settlement.promise,
  }
}

interface SmsState {
  phone: string
  msgid?: string
  sent: boolean
  /** How many codes this page has asked for; the service has no limit of its own. */
  sends: number
  /** When a code last went out, for the gap between two sends to one number. */
  lastSentAt: number
  /** The number that code went to; a different number is not on cooldown. */
  lastPhone: string
}

function renderSmsPage(): string {
  return renderLoginPage({
    title: "登录 Loomy",
    note: "用手机号接收验证码，无需微信",
    accent: "#1f6feb",
    body: `
      <label for="cn-phone">手机号</label>
      <input id="cn-phone" type="tel" inputmode="numeric" maxlength="11" placeholder="11 位手机号">
      <label for="cn-code">短信验证码</label>
      <div class="cn-row">
        <input id="cn-code" type="text" inputmode="numeric" maxlength="6" placeholder="6 位验证码">
        <button class="cn-quiet" id="cn-send" type="button">获取验证码</button>
      </div>
      <button id="cn-verify" type="button">登录</button>`,
    script: `
  var phone = document.getElementById("cn-phone");
  var code = document.getElementById("cn-code");
  var send = document.getElementById("cn-send");
  var verify = document.getElementById("cn-verify");
  var timer = null;
  // 冷却按号码记（notBefore[号码] = 可重发的时间戳）：改成没发过的号码立刻能发，
  // 切回刚发过的号码仍然要等满 60 秒，和服务端同一套规则。
  var notBefore = {};
  function paint() {
    if (timer) { clearInterval(timer); timer = null; }
    var until = notBefore[phone.value.trim()] || 0;
    var left = Math.ceil((until - Date.now()) / 1000);
    if (left > 0) {
      send.disabled = true;
      send.textContent = left + " 秒后可重发";
      timer = setInterval(paint, 1000);
      return;
    }
    send.disabled = false;
    send.textContent = "获取验证码";
  }
  phone.addEventListener("input", paint);
  send.addEventListener("click", function () {
    if (send.disabled) return;
    var target = phone.value.trim();
    send.disabled = true;
    send.textContent = "发送中…";
    cnStatus("cn-status", "正在发送验证码…");
    cnPost("sms", { phone: target })
      .then(function (data) {
        cnStatus("cn-status", data.message || "验证码已发送", "ok");
        notBefore[target] = Date.now() + (data.retryAfterMs || 60000);
        paint();
        code.focus();
      })
      .catch(function (e) {
        send.disabled = false;
        send.textContent = "获取验证码";
        cnStatus("cn-status", e.message || "发送失败", "err");
      });
  });
  verify.addEventListener("click", function () {
    cnStatus("cn-status", "正在登录…");
    cnPost("verify", { code: code.value.trim() })
      .then(function () { cnDone(null, "登录成功，可以关闭此页面"); })
      .catch(function (e) { cnStatus("cn-status", e.message || "登录失败", "err"); });
  });
`,
  })
}

async function startSmsSignIn(deps: LoomyLoginDeps): Promise<StartedFlow> {
  const settlement = createSettlement<SignInResult>()
  const state: SmsState = { phone: "", sent: false, sends: 0, lastSentAt: 0, lastPhone: "" }
  let closed = false
  let timeoutTimer: ReturnType<typeof setTimeout> | undefined

  const close = (immediate = false): void => {
    if (closed) return
    closed = true
    if (timeoutTimer !== undefined) clearTimeout(timeoutTimer)
    if (immediate) {
      server.close()
      return
    }
    const timer = setTimeout(() => server.close(), 5_000)
    timer.unref?.()
  }

  const server = await PageServer.start((request: PageRequest) =>
    handleSmsPageRequest(deps, state, settlement, close, request),
  )

  timeoutTimer = setTimeout(() => {
    if (settlement.settled) return
    settlement.settle({ type: "failed", error: "登录超时，请重新发起登录" })
    close(true)
  }, deps.signInTimeoutMs ?? LOOMY_SIGN_IN_TIMEOUT_MS)
  timeoutTimer.unref?.()

  return {
    url: server.url,
    instructions: "在浏览器里打开这个地址，用手机号登录",
    done: settlement.promise,
  }
}

async function handleSmsPageRequest(
  deps: LoomyLoginDeps,
  state: SmsState,
  settlement: ReturnType<typeof createSettlement<SignInResult>>,
  close: () => void,
  request: PageRequest,
): Promise<PageResponse> {
  if (settlement.settled) return jsonFail("登录流程已结束，请重新发起登录")
  if (request.method === "GET" && request.path === "/") {
    return { contentType: "text/html; charset=utf-8", body: renderSmsPage() }
  }
  if (request.method === "POST" && request.path === "/sms") return handleSmsSend(deps, state, request)
  if (request.method === "POST" && request.path === "/verify") {
    return handleSmsVerify(deps, state, settlement, close, request)
  }
  return notFound()
}

async function handleSmsSend(
  deps: LoomyLoginDeps,
  state: SmsState,
  request: PageRequest,
): Promise<PageResponse> {
  const now = deps.now?.() ?? Date.now()
  const body = await request.json()
  const phone = mainlandPhone(typeof body.phone === "string" ? body.phone : undefined)
  if (phone === undefined) return jsonFail("请输入有效的 11 位手机号")
  // The service rate-limits nothing (see `LOOMY_SMS_SEND_COOLDOWN_MS`), so the
  // page is the only thing standing between a stuck retry and the SMS quota.
  if (state.sends >= LOOMY_SMS_SENDS_PER_FLOW) {
    return jsonFail("验证码发送次数过多，请关闭页面后重新发起登录", 429)
  }
  // The cooldown is per number: someone who mistyped theirs can correct it and
  // send at once, while a stuck retry on one number still cannot spend the
  // quota. Volume is bounded by `LOOMY_SMS_SENDS_PER_FLOW` either way.
  const waited = now - state.lastSentAt
  if (state.lastPhone === phone && state.lastSentAt > 0 && waited < LOOMY_SMS_SEND_COOLDOWN_MS) {
    return jsonFail("验证码刚刚已发送，请稍后再试", 429)
  }
  try {
    state.msgid = await sendSmsCode(deps.fetcher, smsKeys(deps.options), phone)
    state.sends += 1
    state.lastSentAt = now
    state.lastPhone = phone
    state.phone = phone
    state.sent = true
    return jsonOk({
      message: `验证码已发送到 ${maskPhone(phone)}（还可重发 ${LOOMY_SMS_SENDS_PER_FLOW - state.sends} 次）`,
      retryAfterMs: LOOMY_SMS_SEND_COOLDOWN_MS,
    })
  } catch (error) {
    state.sent = false
    return jsonFail(errorMessage(error))
  }
}

async function handleSmsVerify(
  deps: LoomyLoginDeps,
  state: SmsState,
  settlement: ReturnType<typeof createSettlement<SignInResult>>,
  close: () => void,
  request: PageRequest,
): Promise<PageResponse> {
  const body = await request.json()
  const code = typeof body.code === "string" ? body.code.trim() : ""
  if (code.length === 0) return jsonFail("请输入短信验证码")
  if (!state.sent || state.msgid === undefined) return jsonFail("请先获取验证码")
  try {
    const login = await loginWithSmsCode(deps.fetcher, smsKeys(deps.options), {
      phone: state.phone,
      code,
      msgid: state.msgid,
    })
    // Bounded wait, then the sign-in lands with whatever it learned: the
    // quota travels inside the result (see `signInResult`), so it has to be
    // resolved before the page is told it is done.
    const quota = await raceQuota(
      { client: deps.client, fetcher: deps.fetcher, access: login.access },
      deps.quotaDeadlineMs ?? LOOMY_SIGN_IN_QUOTA_DEADLINE_MS,
    )
    settlement.settle(signInResult(login, Date.now(), quota))
    close()
    return jsonOk()
  } catch (error) {
    return jsonFail(errorMessage(error))
  }
}

/**
 * The two methods, as the host wants them.
 *
 * SMS is second and on by default: the shipped client AccessKey signs its
 * endpoints, so nothing has to be configured for an account with no WeChat.
 * `options.smsLogin: false` drops it back to QR only.
 */
export function loginMethods(deps: LoomyLoginDeps): AuthMethod[] {
  const methods: AuthMethod[] = [
    {
      type: "oauth",
      label: "微信扫码登录",
      async authorize() {
        const flow = await startWechat(deps)
        return {
          url: flow.url,
          instructions: flow.instructions,
          method: "auto",
          callback: () => flow.done,
        }
      },
    },
  ]
  if (accountKeys(deps.options) === undefined) return methods
  methods.push({
    type: "oauth",
    label: "短信验证码登录",
    async authorize() {
      const flow = await startSmsSignIn(deps)
      return {
        url: flow.url,
        instructions: flow.instructions,
        method: "auto",
        callback: () => flow.done,
      }
    },
  })
  // 只换网页 Cookie（签到用）：在账号行「重新登录」里选它时宿主会把原账号
  // auth 通过第二个参数 ctx.account 传进来；结果保留原有字段（含 access），
  // 宿主按同账号合并写回，不丢网关登录态。新登录也可直接 client.auth.set 合并。
  methods.push({
    type: "oauth",
    label: LOOMY_WEB_SESSION_METHOD_LABEL,
    prompts: [
      {
        type: "password",
        key: "webSession",
        message: "网页会话 loomy_web_session（loomy.xunfei.cn 网页登录后从浏览器 Cookie 复制）",
        required: true,
        validate: (value: string) =>
          webSessionOf(value).length > 0 ? undefined : "这不像 loomy_web_session 的值：只填 Cookie 里它的值",
      },
    ],
    async authorize(inputs, ctx) {
      const webSession = webSessionOf(inputs?.webSession)
      if (!webSession) {
        return { type: "failed" as const, error: "这不像 loomy_web_session 的值：只填 Cookie 里它的值" }
      }
      const was = ctx?.account
      const wasAccess = typeof was?.access === "string" && was.access.length > 0 ? was.access : undefined
      if (wasAccess === undefined || was === undefined) {
        return {
          type: "failed" as const,
          error: `请在已登录的 Loomy 账号「重新登录」入口选择「${LOOMY_WEB_SESSION_METHOD_LABEL}」`,
        }
      }
      return {
        url: "",
        instructions: "已取到新的网页会话，确认后即保存到这个账号（不影响现有登录）。",
        method: "auto" as const,
        callback: () => ({
          ...was,
          type: "success" as const,
          access: wasAccess,
          refresh: typeof was.refresh === "string" ? was.refresh : "",
          webSession,
        }),
      }
    },
  })
  return methods
}
