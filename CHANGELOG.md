## [0.9.12] - 2026-12-31

### Loomy（0.9.12 实测更新）

- **桌面端身份头补齐**：聊天请求带 `charset=utf-8`、`X-Loomy-Device-ID`（按账号派生稳定 UUID）、`chatid`（按会话头稳定）与每请求新生成的 `msgid`，避免裸 Python 客户端特征被风控识别。
- **超大请求 413 重写**：上游把超大 body 报成 HTTP 400「请求有误，请重试；若多次出现请更新应用版本」时改写为 HTTP 413 与结构化错误码，客户端可正确识别。
- **模型列表对齐官方在架 6 个模型**：更新 `LOOMY_FALLBACK_MODELS`（`spark-x2.6`、`deepseek-v4.1-flash-1214`、`Hy4-Flash`、`GLM-5.3-Flash`、`qwen3.8-flash`、`auto`），移除会被上游静默替换的旧模型。
- **每日签到修正为真实网页签到**：改调网页端 `daily-check-in`（需 `loomy_web_session` Cookie 并按北京时间校验 `businessDate` 与 `status`），不再把初始化额度接口当作签到；新增「只更新网页会话（签到用，不影响登录）」登录方式合并保存 Cookie，无 Cookie 时如实返回未签到，并保留新手任务自动补领。

# Changelog

## [0.9.11] - 2026-12-27

### Fixed
- **Loomy**：聊天请求 Content-Type 补 `charset=utf-8`，避免中文响应按 GBK 解码乱码（官方 0.1.25 同款修复）。
- **Trae CN**：v3 `llm_utils_chat` 已下线，新增 `src/vendors/trae/v5bridge.mjs` / `v5template.json` / `agentv3.mjs`，`wire.ts` 优先走 `/api/agent/v5/generate`；旧 16/32 位设备号自动派生 15 位设备号（与官方 `ugDevice` 同规则），V5 失败自动回退 v3。

本文件按 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 的风格记录。

## [0.9.10] - 2026-12-26

### Fixed

- **Raccoon 聊天请求补齐桌面端全量指纹（200109「客户端异常调用」排查）**。
  `chatHeaders` 原来只带 `X-Client-Platform` / `X-Client-Version`（v1.0.35）与
  `Accept: text/event-stream`，是「半套指纹」：缺 AsyncOpenAI Python SDK 的
  `User-Agent` 与 `X-Stainless-*` 运行时头，也缺 `X-Client-Name` / `Channel` /
  `OS-Version`。现在按桌面端 v1.3.2 + AsyncOpenAI/Python 2.8.0 (CPython 3.12.13,
  asyncio, Windows/x64) 的形状发全量头，`Accept` 改回 SDK 默认的 `application/json`。
  同一份指纹也接进了 opencode 直连入口（`opencode/raccoon.ts` 的 `optionHeaders`）。
- **每轮 Session / Turn 成组出现**：新增 `src/vendors/raccoon/fingerprint.ts`。
  `X-RACCOON-Session-ID` 按账号 + 会话首条用户消息稳定派生（`sess-0-<8hex>`，
  2 小时 TTL，512 条上限）；`X-RACCOON-Turn-ID` 每请求新 UUID；固定
  `X-RACCOON-Call-Kind: main`。两者在 loader 返回的 fetch 包装里逐请求写入。
- **账号级节流与风控冷却**：同一账号两次 chat 之间至少 2s、滚动 60 分钟上限 48 次
  （上游实测约 50 次触发 200109）；收到 200109/200108 信封后按 3h → 4h → 12h
  阶梯冷却该账号，200113 限流转成 429 并提示稍后重试。冷却/超限时直接抛带中文
  说明的 `VendorError`，不再把信封原样丢给宿主。

## [0.9.9] - 2026-10-22

### Fixed

- **AStudio 账号登上了但额度/签到全是「账号里没有登录会话 Cookie」（用户实测）**。
  查宿主实存形状得到铁证：astudio 是 `{type:"api", key}` —— **扩展字段一个不剩**
  （同一台机器上 Loomy/Raccoon/TRAE 全是 `type:"oauth"` 且扩展字段在顶层）。
  根因是登录结果只给了 `key` 而**没有 `refresh`**：宿主对 API key 形状只保留
  `key`，对 OAuth 形状才保留顶层扩展字段（`docs/architecture.md` §4.6），而
  AStudio 的额度、签到、401 自愈全部依赖 Cookie 四件套 ⇒ 账号成了死的。
  现在按 Loomy 同款返回 OAuth 形状：`access` + `refresh: ""`（**仅为标记存储
  形状**，AStudio 无续期端点、本包也没有 `auth.refresh` 钩子）+ 正数 `expires`
  （SSO 会话的实测 Max-Age=31536000，见 `ASTUDIO_SSO_SESSION_TTL_MS` 的出处）。
- ⚠️ **已登录的旧账号必须重新登录一次**：那条记录只剩 `key`，Cookie 无从恢复
  （`magpie plugin logout astudio` 后重新 `plugin login astudio`；旧的死记录会
  让新账号落到 `astudio#xxxx` 槽位，所以先 logout 更干净）。

### Added

- 存储形状闭环回归钉（`tests/astudio.plugin.test.ts`）：用宿主实存的 OAuth 形状
  驱动 `usage`，断言 Cookie 四件套真的发出去了；再用 key-only 形状断言「如实报
  缺 Cookie 且**不打**必然失败的控制面请求」。

## [0.9.8] - 2026-10-22

### Fixed

- **AStudio「点击完成安全验证没反应」的真凶：页面脚本里残留了已删除函数的调用**。
  0.9.7 把沙箱方案改回顶层触发时，旧代码的 `setupCaptcha(...)` 调用被留在页面
  脚本里，而该函数已随沙箱方案删除 ⇒ 浏览器执行到那一行抛
  `ReferenceError: setupCaptcha is not defined` ⇒ **它之后的全部绑定（两个滑块
  按钮、发送、登录）都没挂上** ⇒ 点击完全没反应，底部还停在初始文案。
  这个缺陷逃过了当时所有门禁：`tsc`/`biome` 只看 TS（页面脚本是字符串）、纯函数
  测试不执行浏览器脚本、**语法检查（`new Function(code)`）也抓不到**——它是运行时
  ReferenceError。现在删掉残留调用，并补上真正的护栏（见 Added）。
- **页面自诊断**：`securitypolicyviolation` 与 `window.onerror` 都写到状态条
  （下次任何 CSP 拦截或脚本错误都会**直接显示被拦的 URL / 错误原文**，不用再猜）；
  初始状态改成可操作的指引（不再是一直挂着的「正在准备…」）；点击「完成安全验证」
  立刻在按钮旁写「正在拉取安全验证…」。

### Added

- **`tests/astudio.page.test.ts`——把渲染出的页面脚本放进最小 DOM 桩里真的执行一遍**：
  未定义函数引用、访问 HTML 里不存在的 id、以及「脚本中途抛错导致后面按钮没挂上
  监听器」都会当场变红；另有一条回归钉禁止页面脚本再出现 `setupCaptcha(` 调用。
  **已做变异验证**：把 `setupCaptcha(...)` 放回去 → 3 条变红；还原 → 5 条全绿。

## [0.9.7] - 2026-10-22

### Fixed

- **AStudio 点「完成安全验证」完全没反应（用户实测，0.9.6 沙箱方案的修正）**。
  0.9.6 把极验滑块搬进沙箱 iframe 绕开了基座默认 CSP，但 GeeTest v3 在**不透明
  origin** 的沙箱里不可靠：滑块弹层被 iframe 视口裁剪、就绪时序与 postMessage
  往返都增加失败面 —— 实测就是「点了没反应」（错误只写在页面底部状态条，不在
  视野内）。现改为**与 JetHub 载体页同款**：滑块跑在顶层页面，载体页自带白名单
  CSP（`PageResponse.contentSecurityPolicy`，基座支持的通道）只多放行极验两个
  公开域 `*.geetest.com` / `*.geevisit.com`；`default-src 'none'`、
  `form-action 'none'`、`frame-ancestors 'none'`、`connect-src 'self'` 全部保留。
  同时删掉两个空白 380px 的沙箱 iframe（UI 上的大空档消失）。
- **失败原因写在按钮旁**（`cn-captcha-box`）而不只是底部状态条 —— 页面滚动后
  状态条常在视野外，这是「点击没反应」观感的直接来源。40s 超时、SDK 静态+动态
  双重加载、一次一枚验证（pending 期间忽略重复点击）都保留。

## [0.9.6] - 2026-10-22

### Fixed

- **AStudio 极验滑块在真实浏览器里彻底拉不起来（连 0.9.5 的动态兜底也 404 级失败，
  用户实测）**。真正的根因不在网络：本包 `core/local-page.ts` 给每个登录页默认加
  **CSP `script-src 'unsafe-inline'`** —— 只放行内联脚本，**外部 gt.js 被浏览器
  静默拦截**，静态与动态两次加载必然全失败；而同机 curl 一切正常（HTTP 200、
  9.6KB、0.1s），JetHub 载体页（无 CSP）也正常。这正是基座的既定架构：**厂商
  浏览器 SDK 必须跑在自带宽松 CSP 的沙箱 iframe 里**（Raccoon 的阿里云滑块就是
  这个模式），而不是往父页塞 vendor script——父页的 `scripts` 通道会被默认
  CSP 拦掉，两者是自相矛盾的设计（本次踩空暴露）。
- 修法照 Raccoon 模式：极验滑块整体搬进沙箱 frame（独立文档
  `/gee-frame`，CSP `script-src 'unsafe-inline' https:`，加载 gt.js）；父页拉
  极验配置后 `postMessage` 送入 frame（frame 是 opaque origin 读不到本机
  API），frame 把回执三件套 `emit` 回来；父页校验 `event.source` 必须是本页的
  frame 且 `event.origin === "null"`（防其它本机 frame 投递）。短信/密码两个
  Tab 各有一个 frame 槽位，`pendingSlot` 决定回执归属；40s 超时、错误路径全部
  复位可重试。父页的 vendor script 标签移除（SDK 只在 frame 里）。

## [0.9.5] - 2026-10-22

### Fixed

- **AStudio 登录页点「完成安全验证」报 `window.initGeetest is not a function`
  （用户实测，接 0.9.4）**。极验配置请求修好之后，暴露出下一层：页面头部静态
  加载的 `gt.js`（极验官方 SDK）在用户浏览器里**没有加载成功**（弱网/代理抖动
  皆可），而移植时漏掉了 JetHub 载体页的第二重保险。现按 JetHub 同款补上
  `ensureGeetestSdk()` 动态兜底：用前检查 `typeof window.initGeetest ===
  "function"`，缺失就重新注入脚本并等待加载，失败时 promise 复位、下次点击
  可重试；加载后仍不可用才如实报「安全验证组件不可用」。静态标签保留
  （与 JetHub 完全一致的双重加载）。

## [0.9.4] - 2026-10-22

### Fixed

- **AStudio 登录页点「完成安全验证」报 `Unexpected token 'N', "Not found" is not
  valid JSON`（用户实测）**。根因是**一行路径写法**：本地页 URL 带随机前缀
  （`/2d4c2571…/`），页面里极验配置请求写成了**绝对路径** `fetch("/gee-captcha")`
  —— 前缀被丢掉，命中 404 的 `Not found` 纯文本，`r.json()` 当场抛上面的错，
  滑块永远拉不起来。运行时的 `cnPost`/`cnPoll` 参数本来就是相对路径（所以
  发送/登录按钮不受影响），唯独这里的原生 fetch 写成了绝对。改为相对
  `fetch("gee-captcha")`，并加回归护栏：渲染出的页面**不得**出现
  `fetch("/gee-captcha")`。

## [0.9.3] - 2026-10-22

### Added

- **AStudio 登录页升级为三合一载体页（与 JetHub 载体页同款三 Tab）**：
  微信扫码（讯飞公共 SSO，原有一条）/ **短信验证码**（`chat/gee-captcha` 拉极验
  配置 → 页面滑块 → `login/mobile/send-verify-code` → `login/phone-quick-login`）/
  **账号密码**（滑块 → `login/check-account`）。三个端点都吃 multipart 表单
  （与 JetHub 的 FormData 逐字一致：极验三件套入表单、`geetest_seccode` 先 base64；
  短信快速登录**无极验**；`code` 缺席也算成功）；会话标识解析与扫码同款互为兜底
  （`ssoSessionId` → `token` → `uid`）。**未注册手机号验证通过后自动完成注册开户**
  （收尾 `init-app` 同款）。页面只做 UI 与滑块，所有厂商请求由插件代理（页面拿不到
  凭据）；`gt.js` 走 vendor scripts 通道。登录成功三条路都顺手领一次弹窗奖励。

## [0.9.2] - 2026-10-22

### Fixed

- **Raccoon（商汤）：图片能力判据翻转为「默认支持 + 纯文本黑名单」**（自 JetHub
  2227e9b 移植）。远端 `model_catalog` 从未下发模态字段，`tags.vision` 是客户端
  选模偏好标签、不是能力契约（2026-09-29 实测 6 个可见模型全部能读图，两个模型
  的 tags 根本不含 vision ⇒ 当时的精确 id 白名单）；2026-10-21 远端滚动上架同族
  版本 `sn-deepseek-v4-1-flash-1017`，白名单查不到 ⇒ 图片被宿主替换成文本占位符、
  根本没发出去（实测该 id 带图 200、四象限纯色全对）⇒ 白名单式判据必然腐坏。
  现在判据为默认 image，只把实测确认的纯文本模型登记进 `RACCOON_TEXT_ONLY_MODELS`
  显式禁掉（当前空集），黑名单按基础 id 命中（剥 `-NNNN` 后缀，非 4 位数字不剥）；
  兜底表与远端解析共用同一判据（单测锁死不分叉）。已知代价：真正纯文本模型上线
  而未登记时上游可能静默忽略图片，新增黑名单必须先带图实测被明确拒绝。

## [0.9.1] - 2026-10-22

### Fixed

- **Loomy：`spark-x` 上下文窗口按真实的 262144 落地（远端虚报 1M）**。宿主按 1M
  放心打包，输入越过 256K 后上游收下请求但 0 输出并回 `finish_reason=length`
  —— 长会话表现为「有时候 token 截断」。硬证据：报障会话 4 次失败的 prompt
  总量逐 token 相同（= 262,138）；官方客户端本地表对这一个模型刻意降档
  （JetHub Gitee IKJW31）。**兜底表与远端解析两条路径都过覆盖表**（只改兜底表
  无效），查表键小写归一（上游改大小写即静默失效）。
- **Loomy：`qwen-3.8-max` 图片能力按实测覆盖**。远端漏报 `input_modalities`
  （下发 `['text']`），实测随机纯色 PNG 颜色问答 4/5 答对 —— 纯文本模型答不出
  颜色，读得到的答得出。同样两条路径都过覆盖表；`MiniMax-M3` 的疑似假声明
  **刻意不降级**（单账号证据不足以判死一个已声明的能力）。
- **Loomy：聊天链路的 200 + 业务码 `100002` 重建为 401**（JetHub E-1）。Loomy
  的业务失败恒 HTTP 200，宿主的聊天链路只认状态码 —— 原先登录态失效只会报
  「响应不是合法 OpenAI 应答」，账号永远不会被标记过期。现在 JSON 形态
  （非 event-stream）的 200+100002 重建为 401 + 原响应体；SSE 内嵌形态不做
  （与 JetHub 同一边界）。

## [0.9.0] - 2026-10-21

### Added

- **新厂商 AStudio（讯飞 AstronStudio 桌面端）**：第四个 provider（`astudio`）。
  协议移植自 JetHub 的 astudio provider（MIT；其事实由 2026-10-15 ~ 2026-10-20
  真机实测钉住），双域架构 —— 推理网关（OpenAI 兼容，`Bearer`）与账号控制面
  （`Cookie: ssoSessionId=…`）分离，对话、模型目录、积分余额、每日签到（弹窗奖励
  `client-popups`，含新手礼包）全部接入。事实与未验证边界见 `docs/vendors.md` §5。
- **微信扫码登录零配置**：走讯飞公共 SSO（`scanlogin/qrcode|uids|bind`），本包自备
  8 位 `fd`，不需要 AStudio 客户端、不需要任何厂商自有常量 —— 四家厂商里唯一
  「装上就能登」的登录方式。该微信号未开通 AStudio 时如实提示先去客户端绑定
  手机号（信封的「成功」只是请求状态，反复重扫没有用）。
- **401 自愈链**：磁盘会话无 TTL、无 refresh token，唯一失效信号是推理端点 401；
  `loader.fetch` 在 401 时拿存活的 Cookie 重问 `bot/models/configs`（幂等纯读）换新
  凭据、写回账号并重试一次。同值不重试（同 token 同 401 是确定性失败），重取失败
  原样交还 401 让宿主标记账号，绝不吞失效信号。没有 `auth.refresh` 钩子 ——
  不实现假的续期。
- 思考档位只声明远端 `supported_reasoning_levels` 下发过的集合（上游对非法档位
  不报错、按最大档计费执行）；图片能力以远端 `input_modalities` 为判据。
- `magpie plugin --json` 的 `astudio` 图标为自绘最小 SVG data URI（无官方矢量 mark
  可取，与 JetHub 同款取舍）。
- OpenCode V2 子入口 `opencode/astudio`（`ASTUDIO_ACCESS_TOKEN` 环境变量 / 手填
  token / 扫码三种接入）。
- 测试 +59：信封两形态、`api_key` 优先级（`is_current` → `is_default` → 首条非空，
  空值跳过）、裸 slug 解码（含 `-`/`_` 的 base64url）、分池与 `componentType`
  取证字段、扫码状态机（pending/scanned/unbound/超时）、401 自愈三格判据、
  额度窗口全部 `aside` 的口径。

## [0.8.1] - 2026-10-16

### Fixed

- **登录必然失败：0.7.1 加的 PKCE 把控制台切到了本包换不了令牌的那条流程**。
  控制台用「有没有 `code_challenge`」**挑选流程**：带上它，回调变成
  `?authCodeInfo={AuthCode:…}`，换令牌要用 `{ClientID, AuthCode, CodeVerifier,
  DeviceInfo, IDEVersion}` 打 `/trae/api/v3/oauth/ExchangeToken` —— 这个 body 从本包
  复现不出来（照官方客户端 `exchangeTokenByAuthCode` 逐字段填，服务端仍回
  `10101 无效参数`；换字段名 / client_id / PlatformCode 也一样）。JetHub 与插件市场的
  `@magpie-community/opencode-trae-auth` 都**不带 PKCE**，走回调直带 `refreshToken`、
  打 `POST {host}/cloudide/api/v3/trae/oauth/ExchangeToken`（体
  `{ClientID, RefreshToken, ClientSecret, UserID}`）那条 —— 形状被接受（假令牌回
  `20101` 而不是 `10101`）。现在登录 URL 不带 PKCE，回到这条路；真收到 `authCodeInfo`
  时**不发请求**，如实说明并请用户重试。0.7.1 的推理与 0.7.2 的定位见
  `docs/vendors.md` §4：那次真正修好问题的是 0.7.2（回调地址形状），PKCE 是错的搭车项。
- **回调页在宿主放弃等待时就关了，于是慢一点的授权变成 `ERR_CONNECTION_REFUSED`**。
  `callback` 以前在 `finally` 里立刻 `server.close()`：用户只要在授权页多停一会儿，
  回跳就打到一个已经没人监听的端口。现在页面不随流程关闭，迟到的回调照样完成登录；
  如果宿主已经不再等待，回调页**自己把账号写进 `client.auth.set`**，不必再登一次。
- **回调页现在属于插件进程，而不是某一次登录**：地址固定（端口首选 18080，即厂商
  客户端的端口，JetHub 同款；被占用则退一个空端口），`login_trace_id` 决定一跳属于
  哪次尝试。以前每次 `authorize()` 都起一个随机端口、又在自己的流程结束时关掉它，
  所以第二次点登录会换地址，浏览器里那张旧标签页回跳必然打到死端口。认不出的
  trace id 给一页「这次授权已过期，请重新发起」，而不是 404。
- 没有 `login_trace_id` 的回调按**猜测**处理：只有一次登录在等就直接算它的；猜错
  （旧标签页那枚已作废的令牌换不到令牌）时把这次登录放回去继续等，而不是被一张
  僵尸标签页顶成失败 —— 这个缺陷是在真实 magpie 上跑出来的。两次登录同时等待时
  没有 trace id 无法区分，宁可给一页「请重新发起」，也不押一个。
- 认领有 TTL（15 分钟），过期的答案不再兑换；监听器 `unref`，不会拖住进程。
- 每次到达 `/authorize` 的请求都写一条日志（可达 / 已带答案），下次「登录没反应」
  有据可查，不必猜网络。

## [0.8.0] - 2026-10-16

### Changed

- **TRAE 的 provider id 由 `trae` 改为 `trae-cn`，为的是直接吃下插件市场里既有的 TRAE CN
  登录。** magpie 的登录态按 provider id 存（`plugin-auth.json` 的 `trae-cn` /
  `trae-cn#<slot>`），一个 provider 由哪个插件服务是可选的
  （`magpie plugin use` 写进 `plugins.json` 的 `prefer`）。`@magpie-community/opencode-trae-auth`
  用的正是 `trae-cn`，而它存下来的字段（`access` / `refresh` / `expires` / `accountId` /
  `uid` / `deviceId` / `machineId`）与本包 `session.ts` 读的那一组一致，所以那边的
  账号在本包这里**不用迁移、不用重新登录**，设备指纹也原样保留（签到按设备限次，
  这一点关键）。装上本包后跑一次
  `magpie plugin use opencode-cn-ai-auth trae-cn`（或在插件页改「服务方」）即可由本包服务。
  宿主没有读别的 provider 账号的接口，因此除 id 对齐外没有第二条零复制的通路；账号永远
  留在 `plugin-auth.json` 里，与插件装不装无关。

### 迁移

- **0.7.x 登录过的 `trae` 账号需要重新登录一次**（`magpie plugin login trae-cn`）：id 换了，
  旧账号不再被读取。若你此前用上面那家社区插件登录过 Trae CN，则无需重新登录。
- OpenCode 侧同理由 `trae` 改为 `trae-cn`：`options` 与子入口路径
  （`opencode-cn-ai-auth/opencode/trae`）不变，模型引用从 `trae/<模型>` 改为
  `trae-cn/<模型>`。

## [0.7.3] - 2026-10-16

### Fixed

- **`ERR_CONNECTION_REFUSED`：回调到达时本机已经没人监听**。截图里的地址其实带着控制台
  产出的 `authCodeInfo`，也就是授权本身成功了，只是那一跳没接住。两个成因都修了：
  (a) 以前任何落在 `/authorize` 的请求（探活、刷新、favicon）都会被当成回调，于是登录
  被判失败、服务器被关掉，真正带授权码的那一跳只能打到死端口——现在只有带答案的请求
  （`authCodeInfo` / `code` / `refreshToken` / `userJwt` / `error_code`）才算数，其它回一页
  「等待浏览器完成授权」并继续等；(b) `magpie plugin login` 提示的「把最后停在的地址粘
  回来」这条兜底此前被忽略——现在宿主把整串地址（或一枚裸授权码）交给 `callback` 时会
  当作真实回调处理，仍校验 `loginTraceID`，浏览器连不上回环地址不再是死路。
- 控制台拒绝授权时按 `error_code` / `error_msg` 如实报出（例如设备数超限），不再显示成
  含糊的「回调未携带登录凭据」。

## [0.7.2] - 2026-10-16

### Fixed

- **Trae 登录的「登录失败 / 网络错误」定位到真正的根因：回调地址的形状**。控制台页面
  挂载时先用 `^http://127.0.0.1:(\d+)/authorize$` 校验 `auth_callback_url`，不匹配就
  直接切到失败屏（`ep(3)`），而且这一步发生在 `CheckLogin` 之前——所以本机连一个请求
  都收不到，看起来像网络问题。本包此前用 `PageServer` 的随机路径前缀
  （`http://127.0.0.1:<port>/<token>/authorize`），正好不匹配。现在 Trae 改用
  `PageServer` 新增的 `raw` 模式：回调就是源站根路径的 `/authorize`，并以 URL 里下发的
  `login_trace_id` 做校验（控制台原样回传，其它本机进程伪造的回调对不上）。
  无头 Chrome 对照实验：同一串参数只改回调形状，带前缀复现失败屏，根路径则出现正常
  登录界面（手机号 +86 / 获取验证码 / 抖音 / 苹果 / 企业账号）。
- 顺带补齐官方客户端同款的 `hide_saas_login=true`（solo 客户端才带）。

## [0.7.1] - 2026-10-16

### Fixed

- **Trae 的浏览器登录改用 PKCE，修掉「点登录就显示登录失败 / 网络错误」**。用户报障的
  那一屏是**控制台自己页面**的状态：无头 Chrome 复现确认，控制台只有在
  `GetRefreshToken` / `ExchangeToken` 成功之后才会跳转到本机回调页，出错时本机一个请求
  都收不到。对照本机安装的官方客户端（Trae CN 1.107.1 的 `product.json`）后确认差异：
  它用 `code_challenge` + `code_challenge_method=S256`，`plugin_version` 取
  `tronBuildVersion`（`2.3.91092`），`x_app_version` 取 `appVersion`（`3.4.2`），并在
  回调后用 `CodeVerifier` 到 `POST /trae/api/v3/oauth/ExchangeToken` 换令牌；本包此前
  用的是 JetHub 时代那套没有 PKCE 的老参数（`plugin_version` 还是 `2.3.62834`），于是
  控制台走了它已经不再签发令牌的老分支。现在按官方客户端构造 URL、回调里认
  `authCodeInfo.AuthCode` 并带校验串换取；老的 refreshToken 回调仍作为兜底保留。
- 回调里同时带着授权码与 token 时两条路都能走（优先用授权码），带授权码却没有校验串时
  明确报错而不是静默失败。

## [0.7.0] - 2026-10-16

### Added

- **新增第三家 provider：TRAE（字节跳动）**，`provider id = trae`，只做国内版客户端。
  与另两家不同，Trae 的 `POST /api/agent/v3/llm_utils_chat` **不是 OpenAI 兼容通道**：
  请求体要转成 SOLO 形状（强制 `stream`、注入 `function` 通道、`model` 与 `config_name`
  双写、字符串 `content` 变 `[{type:"text"}]`、assistant 的 `tool_calls[].function` 改名
  `function_call`、`tools[].function.parameters` 序列化成 JSON 字符串），响应要从 SOLO
  私有 SSE（`output` / `token_usage` / `done` / `error`）转回 OpenAI chunk。两件事都在
  `loader` 返回的 `fetch` 里做（`src/vendors/trae/wire.ts`），非流式请求由该层聚合。
- **模型目录按通道合并**：`batch_get_detail_param` 一次查多个通道，同一模型出现在多个
  通道时取信息更全的一条（能声明推理档位的胜出，否则按 `TRAE_CHANNELS` 优先），并把
  每个模型来自哪个通道记住 —— 模型只在列出它的通道里可调用，发错通道会在流内回
  `4001`。过滤与官方选择器一致：非 `chat_completion`、已停用、对用户隐藏的条目剔除。
- **一键签到**：`auth.checkin` 先查 `checkin_credits/status`（活动未开放报
  `ineligible`，当天已领报 `done`，都不发写请求），再 `claim`；因为 claim 响应不含
  积分数，成功后再查一次 status 取实际所得，避免卡片显示「成功 +0」。业务码 `9074`
  如实报失败并给重试提示（不自动换设备重试），字符串形式的 `"9074"` 也认。
- **登录**：浏览器授权 + 本机回环回调。回调参数是 `auth_callback_url`，回调直接回传
  token（不是 OAuth 的 `?code=`）；授权页的 PKCE 分支如实报「流程暂不支持」而不是
  「缺凭据」。登录态里带两个 32 位 hex 设备指纹（`machineId` / `deviceId`），续期时
  原样保留 —— 换值会看起来像新机器，也会让按设备计次的签到额度翻倍。
- **OpenCode 子入口** `opencode/trae.ts`：Trae 在 OpenCode 侧同样需要改写请求与响应，
  因此适配器（`opencode/adapter.ts`）新增 `bridge` 能力（安装 `http.request` /
  `http.response` 两个 hook）与 `credentialEnv`（粘贴 token 时从环境变量读设备指纹）。
  改写复用 Magpie 侧同一份 `wire.ts`。**OpenCode 不消费 `auth.checkin`，一键签到只在
  Magpie 侧**。
- 图标取自厂商自己页面声明的 `<link rel="icon">`（48x48 PNG）；`docs/vendors.md` §4
  记录了 Trae 的协议事实与出处，§5 第 11–16 条记录尚未验证的边界（含「Magpie 是否
  消费合成的流式 Response」与「OpenCode 的 hook 能否替换对象」两个待探针的前提）。

### Fixed

- **流式改写把控制器关两次**：`bridgeResponse` 在读流出错时先 `error()` 再在 `finally`
  里 `close()`，后者会抛 `Invalid state` 并掩盖真实原因；现在错误路径只 `error()`。
- **`fetch(request)` 形态被改成 GET**：宿主直接交一个 `Request` 时，改写后的请求会落到
  fetch 的默认方法 GET 上，而带 body 的 GET 会被拒；现在方法与 abort signal 都从该
  Request 上读取。
- **未知模型每个请求都重读目录**：懒读目录原先以「这个模型不在表里」为条件，于是已下架
  或回退表里的模型会让每一次对话都多一次目录请求；改为「本次实例还没成功读过」。
- **昵称不再被 latin-1 回转改坏**：实测该回转修不回文档里的乱码形态，却会把正常名字
  改坏（`🙂boy` → `=Bboy`、`Москва` → 控制字符、`José` → 替换字符，而这三者都恰好
  通过了「可打印且无替换字符」的判据）。现在可打印的名字原样保留，只有空名字或带控制
  字符时才用 `用户+uid末4位` 占位。

## [0.6.0] - 2026-10-16

### Fixed

- 用量卡片的「新手任务」一行在签到领完之后仍显示领取前的 N/8：任务读数的 10 分钟缓存
  没有在领取后失效，而签到与卡片刷新只差几秒，于是「今日已签到」和「已领 0 / 还有
  10000 分可领」会同时出现（用户报的「好像没有一键完成新手任务」）。现在签到领完会
  丢掉该账号的读数，下一次读即拿到新状态。

### Added

- Loomy 的新手任务在用量卡片**读到未完成时自动领取**。宿主自己画卡片、不给插件任何
  可按的东西（窗口是纯展示对象，签到行的两个按钮在账号「今日已签到」后消失），所以
  「已签到 + 任务没领」在界面上没有入口；`auth.usage` 是唯一必然会跑到的钩子。读到
  还有未完成就顺手领掉，同一次刷新的读数直接变成 8/8、那一行随之消失，用户不需要点
  任何东西。只在有未完成时尝试（读数 10 分钟缓存一次）、幂等（已领完 0 个请求）、
  被拒时停下并记录已领部分；`options.claimTasks: false` 可关掉，让额度读取回到只读。

## [0.5.0] - 2026-10-15

### Fixed

- **手机号（或扫码）新登录的账号，今日额度不显示百分比、不参与选号**。根因是登录时
  `POST /points/first-login` 拿到的 `dailyQuota` 被丢掉了，而 `usage` 依赖的
  `points/records` **并不返回它**（2026-10-15 实测：只回两个余额，遍历 `recordType`
  与 `pageSize` 都一样）——代码注释里「签到后 `/points/records` 会带上配额」的假设
  是错的。现在配额随登录结果一起交给宿主存下（宿主 `save()` 保留 `refresh`/`access`/
  `expires` 之外的字段），新账号第一眼就有百分比。这次调用套了 8s 上限
  （`LOOMY_SIGN_IN_QUOTA_DEADLINE_MS`）：拿不到就照常登录、只是不带配额。

### Added

- Loomy 的新手任务（8 项 / 10000 分）随每日签到一起补领：`auth.checkin` 里先领当日
  额度，再把没完成的任务逐个领掉。服务端不校验前置行为（JetHub 2026-09-26 实测，
  没发对话、没生成 PPT 也全过），所以是纯 API 直领，不花模型 token；**已领完的账号
  一个 `complete` 请求都不发**，只多一次只读任务表。
- 领取是幂等的（`alreadyCompleted` 算成功）、按表顺序串行、**中途被拒就停手**不再发
  剩余请求，中断原因写进签到消息；`100002` 仍抛 `SignInExpiredError` 让宿主标记账号。
- 任务分**不计入 `credit`**（那是「今日额度」，把 10000 永久积分报在那儿等于谎报每日
  额度），只写进签到消息，带任务标题与累计进度。
- 用量卡片新增一行**新手任务**进度（`新手任务 2/8 · 已领 1500 / 还有 8500 分可领`，
  `aside: true`，8/8 领完时不显示）。签到返回的消息宿主只在失败时显示，所以「一键
  领取」的结果此前对用户不可见；这一行按账号缓存 10 分钟读 `GET /onboarding/tasks`。

### Known

- 触发方式：`magpie accounts checkin`（实测对 loomy 生效，不受开关影响），或在
  Settings › Daily check-in › Plugins 打开 Loomy 的开关后用卡片上的 `Check in now`
  与每日自动签到。宿主对 loomy 的插件签到**默认关闭**（`PluginCheckinOn` 只对
  WorkBuddy / Trae CN / MiniMax / Qoder 有继承默认值），需要用户开一次。

## [0.3.0] - 2026-10-15

### Added

- Loomy 的短信登录默认可用，不再要求用户自备 AccessKey：随包客户端常量对
  `account.xfinfr.com` 的短信端点同样有效（2026-10-15 实测 `sendMsgCode` 回
  `000000`），用户配置的 `accessKeyId`/`accessKeySecret` 改为可选覆盖。
- `options.smsLogin: false` 可关闭 Loomy 的短信登录方式。
- 短信登录页改成「验证码输入框 + 获取验证码按钮」同一行，手机号单独一行；按钮点击后
  进入 60 秒倒计时（读服务端返回的 `retryAfterMs`），倒计时中禁用并显示剩余秒数。
- 短信登录页自带两道闸：同号码 60 秒冷却、一次登录最多发 3 条（服务端实测无频控）。
  冷却按号码记账，填错号码可以立刻改正后重发，切回未过期的号码仍会继续倒计时。

## [0.2.1] - 2026-10-13

### Fixed

- 修复 Loomy 微信扫码在长轮询重复给出 `405 + wx_code` 时，把同一枚一次性 code 二次
  提交给 `bind/auth`、被服务回 `270101 第三方鉴权失败` 的问题：换到 `rcode` 后标记
  该次扫码已兑换，后续确认帧不再重放。补回归测试（同一 code 的两帧确认只提交一次）。
- 微信第三方登录失败的裸 `desc` 不再原样透出：`270101` / `270202` / `270301` /
  `270401` 翻成可照做的中文（`270101` 引导「重新扫码，不行就改用短信验证码登录」），
  原始 `code` 仍保留在 `VendorError.code`。

## [0.2.0] - 2026-10-11

### Added

- 增加 OpenCode V2 适配层：`opencode/loomy` 与 `opencode/raccoon` 导出标准的
  `{ id, setup }` 插件对象，注册模型、登录方式、请求鉴权和凭据续期。
- 增加 OpenCode 适配器、登录、页面隔离和 QR/SMS 状态机的回归测试。

### Fixed

- 修复 Loomy 非 2xx 响应被当作空模型目录的问题，区分登录失效与供应商错误。
- 修复 Raccoon 短信并发请求覆盖状态的问题，增加 generation、过期请求和幂等验证保护。
- 修复 Loomy QR 绑定在二维码换代、旧页面和结算后仍可提交的问题。
- 将 Raccoon 验证码脚本移入 opaque-origin sandbox iframe，并增加 CSP 与严格消息校验。
- 更新文档和发布元数据，明确 Magpie 根入口与 OpenCode V2 子入口的兼容范围。

## [0.1.0] - 2026-10-09

### Added

- 首个版本：Loomy（讯飞）与 Raccoon（商汤小浣熊）两个 provider，共享基座 `src/core`。
- 一个包、两个 provider id：`loomy` 与 `raccoon`，由同一个入口 `index.ts` 导出两个插件工厂。
- 无运行时依赖、零构建，宿主 Bun 直接加载 TypeScript 源。
- Loomy：`options.lockPermanent` 锁定永久积分，今日额度用完即在 `loader.fetch`
  放行前拒绝（429 + 额度措辞），宿主据此把账号 bench 到窗口重置（`core/gate.ts`）。
- Loomy：两条登录路径（短信 / 微信）与签到都会初始化当日额度，与官方客户端一致。
- 基座：`core/gate.ts`（拒绝形状）、`core/request.ts`（wire 改写）、
  `core/login-page.ts` + `core/local-page.ts`（一次性回环登录页）。
- 基座：`core/stored.ts` 统一登录态的两种存储形状（OAuth 顶层字段 / API key 的
  `metadata`），厂商 `session.ts` 一律经它读账号字段。
- 基座：`core/catalog.ts` 统一 `provider.models` 的三条宿主规则（空目录=交回宿主
  原有列表、读失败=交回打上 `fellBack` 标记的内置表、登录态被拒=原样上抛），
  两家厂商不再各写一份。
- 门禁：`bun run check` 除入口形状外，还机械校验依赖方向（`core` 不 import 厂商、
  厂商之间不 import），把架构文档 §2 的规则从评审约定变成可执行检查。
- 门禁：`bun run check` 同时校验 `auth.icon` 的形状。宿主只保留 `https://` 网址与
  `data:image/` URI，**裸图标名会被静默丢弃**（无报错、界面上只是没有图标），
  已实测确认（magpie `0.1.1137`），因此做成检查而不是只写在文档里。
- 图标：两个 provider 各自带厂商自己页面声明的 logo（`LOOMY_ICON` /
  `RACCOON_ICON`），仓库不携带品牌资源；各厂商图标互不相同，一处配错只影响一家。
- CI：`.github/workflows/ci.yml` 在 push 与 PR 上跑同一条 `bun run verify`
  （`bun install --frozen-lockfile` + 临时 HOME），本地与 CI 不会跑成两套规则。
- 文档：README 补齐架构设计（含 Mermaid 分层图与聊天请求时序图）、开发规范、
  目录职责、分层与 Issue 模板;`.github/ISSUE_TEMPLATE/` 提供 bug / 功能与新厂商 /
  文档三张表单。

### Fixed

- 模型 `id` 全为空白时不再注册（Loomy `/models`、Raccoon `model_catalog`）：
  空白 id 会在宿主里变成不可路由的空模型。
- Loomy 的今日额度窗口以前永远停在"上限未知"、不参与选号：签到写下的
  `dailyQuota` 只存不读。现在 usage 会把它读回来（`usage.ts` 的 `quotaForNow`），
  缺少 `dailyConsumed` 时按服务端自己的算式 `quota − dailyBalance` 补出用量；
  属于已经重置那一天的上限会被丢掉，不带进新的一天。
- Raccoon 的组织码 / 手机号 / user id 现在也从 `metadata` 读：宿主把 API key 形状
  的登录态重建成 `{ type, key, metadata }`，只读顶层的写法会让这类账号静默丢掉
  组织码（`X-Org-Code` 为空，请求打到个人账号）并退回默认账号名。
- 文档更正：原先写「`X-Magpie-Sign-In: expired`（服务端 `100002`）标记 Loomy
  失效」与实现不符（插件从未设置该响应头）。实际由 `usage` / `provider.models` /
  `auth.checkin` 返回 `signIn: "expired"` 上报；聊天链路只认 401，403 刻意不翻译
  （理由与实测出处见 `docs/vendors.md` §4 第 8 条）。
- 文档更正：原先在 `docs/developing.md` §4 写「图标沿用社区内置图标名
  （`spark-color` 等）」作为 provider 图标，与宿主实现不符——`auth.icon` 只认
  `https://` 与 `data:image/`，内置图标名只对 `registry.json` 的市场条目有效。
  现在分开写：provider 用厂商自己托管的图片，市场卡片才用内置图标名（§4.1）。
