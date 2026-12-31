/**
 * Loomy as a provider plugin.
 *
 * The shapes the host reads are stated once here: the fallback catalog and
 * its config-model form, the two sign-in methods, the loader that puts the
 * session on chat requests, the model list as the account sees it, the two
 * credit pools and the daily check-in. Everything else lives in the modules
 * beside this one, and none of them talk to a host directly.
 */

import { catalogModels } from "../../core/catalog.ts"
import { gatedFetch } from "../../core/gate.ts"
import { vendorLogger } from "../../core/log.ts"
import { markFallback, toConfigModels, toModelRecord } from "../../core/models.ts"
import { defineVendor, modelContextOf, type VendorContext } from "../../core/plugin.ts"
import type { ModelRecord, StoredAuth, UsageReport } from "../../core/types.ts"
import {
  chatHeaders,
  checkinDailyOnWeb,
  claimOnboardingTasks,
  fetchCatalog,
  fetchPoints,
  LOOMY_WEB_SESSION_METHOD_LABEL,
  rewriteAuthFailure,
  rewriteOversizeFailure,
  webSessionOf,
  withChatIdentityHeaders,
} from "./api.ts"
import { lockedRefusal, rememberDailyBalance } from "./balance.ts"
import { loginMethods } from "./login.ts"
import { fallbackModels, modelsFrom } from "./models.ts"
import { LOOMY_API_BASE, LOOMY_ICON, LOOMY_ID, LOOMY_NAME, LOOMY_SIGNED_OUT_CODE } from "./product.ts"
import { accountLabel, rememberedQuota, rememberQuota, requireSession, sessionOf } from "./session.ts"
import { claimTasksEnabled, forgetTaskReading, taskStateFor, tasksWindow } from "./tasks.ts"
import { quotaForNow, usageReport } from "./usage.ts"

/** Where this vendor's models are reached; see `core/plugin.ts`. */
const contextOf = (context: VendorContext) => modelContextOf(context, LOOMY_API_BASE)

export const LoomyAuthPlugin = defineVendor(({ client, options }) => {
  const log = vendorLogger(client, LOOMY_ID)
  const fallbackRecord = (context: VendorContext): ModelRecord =>
    toModelRecord(fallbackModels(), contextOf(context))
  return {
    id: LOOMY_ID,
    displayName: LOOMY_NAME,
    icon: LOOMY_ICON,
    baseURL: LOOMY_API_BASE,
    methods: loginMethods({ client, options, fetcher: fetch }),
    configModels: toConfigModels(fallbackModels()),

    /**
     * What a chat request goes out with. The session rides in `apiKey` (so the
     * AI SDK's own `Authorization: Bearer` is the session) and again in the
     * explicit headers, because this base wants the lowercase `token` header as
     * well and answers `100002 缺少 token` without it.
     *
     * `fetch` carries the locked-permanent refusal: the host caches this
     * loader's result until the sign-in changes, so the decision is taken per
     * request against the cached reading rather than once here (`balance.ts`).
     */
    async loader(context) {
      const auth = await context.getAuth()
      const access = requireSession(auth, "加载请求头")
      const loaderHeaders = {
        ...chatHeaders(access, auth),
      }
      const chatFetch = rewriteAuthFailure(
        rewriteOversizeFailure(
          (async (input, init) => {
            const merged = new Headers(init?.headers)
            for (const [key, value] of Object.entries(loaderHeaders)) {
              if (!merged.has(key)) merged.set(key, value)
            }
            const headers = withChatIdentityHeaders(access, merged, auth)
            return fetch(input, { ...init, headers })
          }) as typeof fetch,
        ),
      )
      return {
        baseURL: LOOMY_API_BASE,
        apiKey: access,
        headers: loaderHeaders,
        // 门禁（锁定永久积分）在最外层；内层逐请求补 X-Loomy-Device-ID / chatid /
        // msgid，200+100002 重建为 401，超大请求重建为 413 供路由组切换成员。
        fetch: gatedFetch(chatFetch, () => lockedRefusal(auth, options)),
      }
    },

    /**
     * The account's own catalog. `/models` is per account (a plan may serve
     * fewer models), and when it cannot be read the host's list — this
     * package's fallback table — is handed back marked as a fallback, so the
     * editor says so rather than showing the copy as if it were the account's.
     */
    async listModels(context) {
      const access = sessionOf(context.auth)
      if (access === undefined) return undefined
      return await catalogModels({
        read: async () => toModelRecord(modelsFrom(await fetchCatalog(fetch, access)), contextOf(context)),
        fallback: () => markFallback(fallbackRecord(context)),
        log,
      })
    },

    /** The two pools. Reads only: `points/records` has no side effects. */
    async usage(context): Promise<UsageReport> {
      const auth = await context.getAuth()
      const access = sessionOf(auth)
      if (access === undefined) return { signIn: "expired", error: "账号里没有 session，请重新登录" }
      const points = await fetchPoints(fetch, access)
      if (!points.ok) {
        if (points.code === LOOMY_SIGNED_OUT_CODE) return { signIn: "expired", error: points.message }
        return { error: points.message }
      }
      // `points/records` does not state the day's ceiling (probed 2026-10-15:
      // it answers only the two balances). So the quota comes from the account
      // itself — stored with the sign-in when it was learned, or written back
      // by a check-in — and `quotaForNow` is what turns it into the
      // share-used window the host routes by. A quota from an earlier day is
      // dropped rather than carried over.
      const today = quotaForNow(points.data, rememberedQuota(auth), Date.now())
      // This is the reading the locked-permanent gate refuses on
      // (`balance.ts`): it means the day is spent even when the permanent
      // pool is not, and it is the same number the card shows.
      rememberDailyBalance(auth, today.daily)
      // `points/records` states the day's quota once a check-in has happened:
      // keep it, so the daily pool can be a window the host routes by.
      await rememberQuota(client, context.provider.id, auth, today.dailyQuota, today.dailyCycleDate)
      // The new-user tasks are shown beside the pools, and claimed as soon as
      // this read notices any are left: the host draws the card itself and
      // offers a plugin no button, so "claim when noticed" is what a button
      // would have been (`tasks.ts`). `options.claimTasks: false` keeps this
      // read-only. A read that fails just leaves the line out.
      const state = await taskStateFor(fetch, auth, access, Date.now(), claimTasksEnabled(options))
      const tasks = tasksWindow(state?.data)
      return usageReport(today, {
        ...(accountLabel(auth) === undefined ? {} : { user: accountLabel(auth) as string }),
        ...(tasks === undefined ? {} : { extraWindows: [tasks] }),
      })
    },

    /**
     * The vendor's own "first login of the day", which is its check-in —
     * and, on the same press, the new-user tasks the account has not
     * finished.
     *
     * The tasks ride here because this hook is the only write the host
     * offers and the only one a user can press on demand (`Check in now`).
     * Claiming them spends no model tokens: the service sets the flag and
     * adds the credits without checking that anything happened (`api.ts`).
     * An account with all eight done sends nothing, so the usual case costs
     * a single extra read.
     */
    async checkin(context) {
      const auth = await context.getAuth()
      const access = requireSession(auth, "签到")
      const webSession = webSessionOf(storedWebSession(auth))

      // 新手任务补领与每日签到解耦：没有网页 Cookie 时也要照常补领。
      let tasksMessage = ""
      const tasks = await claimOnboardingTasks(fetch, access)
      if (!tasks.ok) {
        if (tasks.code === LOOMY_SIGNED_OUT_CODE) {
          await log.warn(`新手任务被拒绝（不影响网页签到判定）：${tasks.message}`)
        } else {
          await log.warn(`新手任务领取失败：${tasks.message}`)
        }
      } else {
        forgetTaskReading(auth)
        const claimed = tasks.data.claimed.length
        if (claimed > 0 || tasks.data.error !== undefined) {
          tasksMessage = `；新手任务补领 ${claimed} 项 +${tasks.data.earned}，累计 ${tasks.data.earned}/${tasks.data.total}（${tasks.data.done}/8 项）${tasks.data.error ? `（因「${tasks.data.error.message}」中断）` : ""}`
        }
      }

      if (!webSession) {
        return {
          outcome: "failed",
          message: `未签到：Loomy 每日签到需网页会话 loomy_web_session（请在 loomy.xunfei.cn 网页登录后复制 Cookie，在账号「重新登录」里选「${LOOMY_WEB_SESSION_METHOD_LABEL}」填入；客户端 session 不能代替它）${tasksMessage}`,
        }
      }
      const result = await checkinDailyOnWeb(fetch, webSession)
      return { ...result, ...(result.message !== undefined ? { message: `${result.message}${tasksMessage}` } : {}) }
    },
  }
})

/** Stored web cookie, checked at the top level or in metadata (API-shaped auth). */
function storedWebSession(auth: StoredAuth | undefined): unknown {
  return auth?.webSession ?? (auth?.metadata as Record<string, unknown> | undefined)?.webSession
}
