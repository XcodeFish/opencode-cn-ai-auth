// Trae CN's agent-v5 chat: POST /api/agent/v5/generate, the channel the
// official Trae CN 3.4.44 client chats on. Trae CN answers 4011
// access_rejected [U002] to the legacy v3 endpoints (llm_utils_chat,
// create_agent_task) since 2026-12-26 (plugins#2998), while its own App,
// speaking v5 with an encrypted ("masticate") body, still answers 200.
//
// This module turns an OpenAI-style chat request into a v5/generate request,
// follows the v5 agent loop inside the stream (ToolSearch -> DeferExecuteTool
// for the client's declared tools; continuation requests carrying
// tool_results with the context_id + history_id_list the stream handed back),
// and yields the v3-style events the plugin's `parts()` already reads.
//
// Wire format captured from the official Trae CN 3.4.44 (20261222) client
// on this machine (2026-12-27): the body is AES-256-GCM sealed with the same
// BASE_KEY agentv3.mjs uses, first 8 key bytes XORed with an 8-byte salt sent
// hex as x-request-pin, 12-byte nonce, x-requested-at (unix seconds) as AAD,
// body = base64(nonce || ciphertext || tag). The v5 gateway does not need
// X-Helios / X-Medusa / X-Neptune; the version headers (3.4.44 / 20261222)
// do matter (a wrong one answers 500 code 5900000 "V5 request failed").

import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { createCipheriv, randomBytes, randomUUID } from "node:crypto"
import { flatten } from "./agentv3.mjs"

export const V5_PATH = "/api/agent/v5/generate"
export const V5_CLIENT = { version: "3.4.44", code: "20261222" }
const BASE_KEY = Buffer.from("6195f24ca4d430f8a4833de7db8dac37d148a084e7464a351ffa68585c16b955", "hex")
const TEMPLATE_TEXT = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "v5template.json"), "utf8")

// hidden (is_invisible_to_user) Trae CN entries that are only aliases of a
// visible model: asked by their own name, v5 never answers them; asked as
// the visible model, they work. Both show as "Seed-Code" in Trae's lists.
const V5_ALIAS = {
  Doubao_1_6: "Doubao-Seed-Code",
  "doubao-for-auto": "Doubao-Seed-Code",
}

// the plugin's effort names to the levels v5's options.reasoning_effort_level
// takes (the v3 names map 1:1 on max/xhigh, but v5 names the top "extra_high")
const LEVELS = {
  max: "extra_high", xhigh: "extra_high", extra_high: "extra_high",
  low: "light", light: "light", minimal: "light",
  medium: "high", high: "high", default: "high",
}
const levelOf = (effort) => LEVELS[String(effort ?? "").toLowerCase()] || "high"

// a round that makes no progress for this long — no text, reasoning, tool
// call, usage or completion, only progress_notice chatter or silence — is
// ended as an error (some legacy models, Doubao_1_6 / doubao-for-auto, stay
// on their progress_notice forever); MAGPIE_TRAE_V5_STALL_MS overrides
const STALL_MS = (() => {
  const n = Number(process.env.MAGPIE_TRAE_V5_STALL_MS)
  return Number.isFinite(n) && n > 0 ? n : 30000
})()
const PROGRESS = new Set(["output_text_delta", "reasoning_delta", "tool_call_delta", "request_completion", "error", "token_usage"])

export function sealV5(plain, { salt = randomBytes(8), nonce = randomBytes(12), at = Math.floor(Date.now() / 1000) } = {}) {
  const key = Buffer.from(BASE_KEY)
  for (let i = 0; i < 8; i++) key[i] ^= salt[i]
  const c = createCipheriv("aes-256-gcm", key, nonce)
  c.setAAD(Buffer.from(String(at), "ascii"))
  const ct = Buffer.concat([c.update(Buffer.from(plain, "utf8")), c.final()])
  return { body: Buffer.concat([nonce, ct, c.getAuthTag()]).toString("base64"), pin: Buffer.from(salt).toString("hex"), at: String(at) }
}

export function v5Headers(a, site, sealed) {
  const trace = randomBytes(16).toString("hex")
  const span = randomBytes(8).toString("hex")
  const { version, code } = V5_CLIENT
  return {
    "Content-Type": "application/json",
    Accept: "*/*",
    "User-Agent": "TraeClient/TTNet",
    Authorization: `Cloud-IDE-JWT ${a.token}`,
    "x-ide-token": a.token,
    "app-version": version,
    "package-type": "stable_cn",
    "x-app-id": site.appId,
    "x-app-version": version,
    "x-app-version-code": code,
    "x-ide-version": version,
    "x-ide-version-code": code,
    "x-ide-version-type": "stable",
    "x-device-id": String(a.deviceId ?? ""),
    "x-device-brand": String(site.brand || "All Series"),
    "x-device-cpu": "Intel",
    "x-device-type": "windows",
    "x-machine-id": String(a.machineId ?? ""),
    "x-os-version": "Windows 11 Pro",
    "x-user-region": "CN",
    "x-harness": "1",
    "x-bridge-transport": "aha",
    "x-agent-host-type": "0",
    "x-lgw-req-sdk-type": "3",
    "x-trae-exec-review-capability": "exec_review_v1",
    "x-custom-trace-id": trace,
    traceparent: `00-${trace}-${span}-01`,
    "x-flow-traceparent": `04-${trace}-${span}-01`,
    "x-request-id": "req_" + randomUUID(),
    "x-trae-request-id": "req_" + randomBytes(12).toString("hex"),
    "x-lscbd-aid": "787976",
    "x-ss-dp": "787976",
    "x-lscbd-platform": "windows",
    "x-ahanet-timeout": "86400",
    "x-tt-trace-id": `00-${trace}${span}-${trace}${span.slice(0, 6)}-01`,
    referer: "https://trae-api-cn.mchost.guru/api/agent/v5/generate",
    ...(sealed ? { "x-request-pin": sealed.pin, "x-requested-at": sealed.at, "x-requested-at-ms": String(Date.now()) } : {}),
  }
}

function beijingClock(now = new Date()) {
  const f = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit",
    weekday: "long", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
  })
  const p = Object.fromEntries(f.formatToParts(now).map((x) => [x.type, x.value]))
  const hh = p.hour === "24" ? "00" : p.hour
  return { date: `${p.year}-${p.month}-${p.day}`, stamp: `${p.year}${p.month}${p.day} ${hh}:${p.minute}:${p.second}, ${p.weekday}` }
}

// plainPrompt is flatten's reading, or for a conversation flatten can't carry
// (an image it couldn't place) the text of its messages joined as they stand
function plainPrompt(messages) {
  if (!Array.isArray(messages)) return ""
  const text = (c) => {
    if (typeof c === "string") return c
    if (Array.isArray(c)) return c.map(text).filter(Boolean).join("\n")
    if (c && typeof c === "object") return String(c.text ?? c.content ?? "")
    return ""
  }
  const blocks = []
  for (const m of messages) {
    if (!m || typeof m !== "object") continue
    const role = String(m.role ?? "user")
    const body = text(m.content).trim()
    if (body) blocks.push(role === "system" || role === "developer" ? body : `${role === "assistant" ? "Assistant" : "User"}: ${body}`)
  }
  return blocks.join("\n\n")
}

const declaredTools = (req) => {
  const out = new Map()
  if (!Array.isArray(req?.tools) || req.tool_choice === "none") return out
  for (const t of req.tools) {
    const fn = t?.function && typeof t.function === "object" ? t.function : t
    const name = String(fn?.name ?? "").trim()
    if (!name || out.has(name)) continue
    out.set(name, { name, description: String(fn?.description ?? ""), parameters: fn?.parameters ?? { type: "object", properties: {} } })
  }
  return out
}

// v5 compacts a prompt past roughly 190k input tokens, and refuses with 4026
// "no consumed history prefix available for compaction" when the request has
// no server-side history to compact: this bridge always flattens the
// conversation into one user message with history_id_list [], so nothing is
// ever consumed. Measured on deepseek-v4.1-flash: 189,825 prompt tokens
// answered, 193,190 refused. Keep the flattened prompt under 180k tokens:
// oldest turns are dropped (the first one kept beside the newest when it
// fits), and the tail of the text is kept when one message alone is over.
// MAGPIE_TRAE_V5_INPUT_TOKENS overrides the budget.
const INPUT_TOKENS = (() => {
  const n = Number(process.env.MAGPIE_TRAE_V5_INPUT_TOKENS)
  return Number.isFinite(n) && n > 0 ? n : 180000
})()
const CJK_CHAR = /[\u2e80-\u9fff\uf900-\ufaff\ufe30-\ufe4f\uff00-\uffef]/g
// rough token count: CJK ~0.56 a char (340k CJK chars = 189,825 tokens),
// other text ~0.18 (1M ASCII chars = 180,604), both rounded up
function v5Tokens(text) {
  const s = String(text ?? "")
  const cjk = (s.match(CJK_CHAR) || []).length
  return Math.ceil(cjk * 0.6 + (s.length - cjk) * 0.2)
}
function fitV5(req, flat, prompt, sees, tools) {
  // tool schemas ride the request as mcp_tools; JSON is token-dense
  const toolText = tools?.size ? JSON.stringify([...tools.values()]) : ""
  const budget = INPUT_TOKENS - Math.ceil(toolText.length * 0.35) - 200
  if (v5Tokens(prompt) <= budget || !Array.isArray(req?.messages)) return prompt
  const msgs = req.messages.filter((m) => m && typeof m === "object")
  const isSys = (m) => /^(system|developer)$/i.test(String(m.role ?? ""))
  const sys = msgs.filter(isSys)
  const rest = msgs.filter((m) => !isSys(m))
  const notice = { role: "system", content: "[Earlier messages were omitted: Trae CN's v5 input limit is about 190k tokens, and this bridge flattens the conversation into one message without server-side history.]" }
  const build = (kept) => {
    const f = flatten([...sys, notice, ...kept], { sees })
    return f ? (f.system ? `${f.system}\n\n${f.prompt ?? ""}` : String(f.prompt ?? "")) : plainPrompt([...sys, notice, ...kept])
  }
  let kept = []
  for (let i = rest.length - 1; i >= 0; i--) {
    const trial = [rest[i], ...kept]
    if (v5Tokens(build(trial)) > budget) break
    kept = trial
  }
  if (rest.length && kept.length && kept[0] !== rest[0] && !kept.includes(rest[0])) {
    const trial = [rest[0], ...kept]
    if (v5Tokens(build(trial)) <= budget) kept = trial
  }
  if (!kept.length && rest.length) kept = [rest[rest.length - 1]]
  let out = build(kept)
  if (v5Tokens(out) <= budget) return out
  // system plus the newest message alone exceed the budget: keep the tail
  const chars = [...out]
  let lo = 0
  let hi = chars.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (v5Tokens(chars.slice(mid).join("")) <= budget) hi = mid
    else lo = mid + 1
  }
  return chars.slice(lo).join("")
}

// v5Request builds the sealed v5/generate request for the chat req asked of
// model (the config name, never its -max id) by account a. null when the
// conversation has nothing to ask.
export function v5Request(req, a, site, model, { effort = "", sees = true, log = null, fn = "" } = {}) {
  const flat = flatten(req?.messages, { sees })
  const whole = flat ? (flat.system ? `${flat.system}\n\n${flat.prompt ?? ""}` : String(flat.prompt ?? "")) : plainPrompt(req?.messages)
  if (!whole || !whole.trim()) return null
  const tools = declaredTools(req)
  const prompt = fitV5(req, flat, whole, sees, tools)
  const t = JSON.parse(TEMPLATE_TEXT)
  const umid = randomBytes(12).toString("hex")
  t.turn = { user_message_id: umid, conversation_id: randomUUID().replace(/-/g, ""), agent_run_id: "arun_" + randomBytes(10).toString("hex") }
  // model is already the config name: chatBody sends max?.base for a Max
  // request, and a model whose own name ends in -max (qwen3.8-max,
  // kimi-k3-max) is a config of its own, so nothing is trimmed here.
  // Trae CN still lists a few entries the picker hides (is_invisible_to_user):
  // Doubao_1_6 is the older name of Doubao-Seed-Code (the client's built-in
  // preset list still carries both as "Doubao-Seed-Code"), and
  // doubao-for-auto is its auto-routing channel; v5 only answers the visible
  // config, so they are asked as Doubao-Seed-Code. (v5 never answers a turn
  // for these two names itself: progress_notice forever, no reply text.)
  const raw = String(model ?? req?.model ?? "").trim().replace(/^trae-cn\//i, "")
  const cfg = V5_ALIAS[raw] ?? raw
  if (!cfg) return null
  const agent = t.run_context.agent
  agent.model_name = cfg
  agent.config_name = cfg
  // v5 routes by the agent the request is made as: a model listed only under
  // chat_v3, solo_work_lite or builder_v3 is refused (500 5900000 "V5 request
  // failed") when asked as solo_agent. fn is the function that lists the
  // model; it names the agent, as it did on v3 (solo_agent when none is given)
  const fnName = String(fn || "").trim()
  if (fnName) {
    agent.agent_type = fnName
    agent.agent_id = fnName
    agent.function = fnName
    agent.agent_name = fnName === "solo_agent" ? "Agent" : fnName
  }
  t.options.reasoning_effort_level = levelOf(effort)
  const um = t.input.user_message
  um.messages = [{ type: "text", text_content: prompt }]
  um.skill_list_changed = false
  um.materials.chat_memory_context = { user_profile: null, project_memory: null, recent_topics: [] }
  um.materials.session_initial_items = null
  t.history_id_list = []
  const rc = t.run_context.base_render_context.render_context
  const v = JSON.parse(rc.variables)
  const clock = beijingClock()
  Object.assign(v, {
    input: prompt, raw_input: prompt, conversation_name: "New chat",
    date: clock.date, current_time: clock.stamp,
    unique_user_id: String(a.deviceId || a.uid || ""),
    external_memory_context: JSON.stringify({ schemaVersion: 1, requestId: umid, settingsRevision: 0, enabled: false, status: "disabled", text: "" }),
    workspace_folder: "", workspace_folders: "", workspace_path: "", workspace_id: "",
    project_name: "", project_id_for_chat_memory: "", project_chat_memory_folder: "",
    chat_memory_folder: "", user_data_dir: "", upload_dir: "", home_dir: "/root",
    global_rule: "", workspace_rule: "", environment_context: "", runtime_environment_context: "",
  })
  rc.variables = JSON.stringify(v)
  const cap = t.run_context.capabilities
  if (tools.size) {
    // client tools ride as an MCP server's deferred tools: the model loads
    // their schema through Trae's ToolSearch, then asks for them through
    // DeferExecuteTool, whose arguments v5Events reads back as the call
    cap.available_tool_list = ["ToolSearch", "DeferExecuteTool"]
    cap.mcp_tool_names = { client: [...tools.keys()] }
    cap.mcp_tools = [{
      server_name: "client", server_label: null, description: null, defer_loading_server_name: "client",
      tools: [...tools.values()].map((fn) => ({
        name: fn.name, label: null, full_label: fn.name, description: fn.description,
        input_schema: typeof fn.parameters === "string" ? fn.parameters : JSON.stringify(fn.parameters),
      })),
    }]
  } else {
    cap.available_tool_list = []
    cap.mcp_tool_names = {}
    cap.mcp_tools = []
  }
  const sealed = sealV5(JSON.stringify(t))
  return {
    url: String(site.hosts.billing).replace(/\/+$/, "") + V5_PATH,
    headers: v5Headers(a, site, sealed),
    body: sealed.body,
    obj: t,
    cfg,
    tools: [...tools.keys()],
  }
}

// idleMs: reject when the gateway sends nothing at all for that long (a
// legacy model that stays on its progress_notice forever is ended as an
// error instead of holding the turn open; 0 turns the guard off)
async function* readSSE(stream, { idleMs = 0 } = {}) {
  const reader = stream.getReader()
  const dec = new TextDecoder()
  let buf = ""
  let event = ""
  let data = []
  const flush = () => {
    if (!data.length) { event = ""; return null }
    const raw = data.join("\n")
    data = []
    let v = raw
    try { v = JSON.parse(raw) } catch {}
    const out = { event: event || (v && typeof v === "object" ? String(v.event ?? v.type ?? "") : ""), data: v }
    event = ""
    return out
  }
  try {
    for (;;) {
      let timer = null
      const { value, done } = await (idleMs > 0
        ? Promise.race([
            reader.read(),
            new Promise((_, reject) => { timer = setTimeout(() => { const e = new Error("idle"); e.stall = true; reject(e) }, idleMs) }),
          ]).finally(() => { if (timer) clearTimeout(timer) })
        : reader.read())
      if (done) break
      buf += dec.decode(value, { stream: true })
      let i
      while ((i = buf.indexOf("\n")) >= 0) {
        let line = buf.slice(0, i)
        buf = buf.slice(i + 1)
        if (line.endsWith("\r")) line = line.slice(0, -1)
        if (!line) { const e = flush(); if (e) yield e; continue }
        if (line.startsWith(":")) continue
        if (line.startsWith("event:")) { event = line.slice(6).trim(); continue }
        if (line.startsWith("data:")) { data.push(line.slice(5).replace(/^ /, "")); continue }
      }
    }
    if (buf.trim()) {
      const line = buf.replace(/\r$/, "")
      if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""))
      else if (line.startsWith("event:")) event = line.slice(6).trim()
    }
    const e = flush()
    if (e) yield e
  } finally {
    try { await reader.cancel?.() } catch {}
    try { reader.releaseLock?.() } catch {}
  }
}

// resolveDeclared reads a name the model used (in ToolSearch's tool_names or
// DeferExecuteTool's toolName) to the client's declared tool: as written, by
// case, then as a label Trae's own agent knows (Read -> read_file) when one
// declared tool's name holds it or is held by it. null when none does.
const normName = (s) => String(s ?? "").toLowerCase().replace(/[^a-z0-9]/g, "")
function resolveDeclared(tools, raw) {
  const key = String(raw ?? "").trim()
  if (!key) return null
  const all = [...tools.values()]
  if (tools.has(key)) return tools.get(key)
  const k = key.toLowerCase(), n = normName(key)
  const hit = all.find((x) => x.name.toLowerCase() === k)
    ?? (n ? all.find((x) => normName(x.name) === n) : null)
  if (hit) return hit
  if (n.length >= 2) {
    const loose = all.filter((x) => { const xn = normName(x.name); return xn.includes(n) || n.includes(xn) })
    if (loose.length === 1) return loose[0]
  }
  return null
}

function toolSearchText(names, tools) {
  const all = [...tools.values()]
  const items = []
  const seen = new Set()
  for (const n of Array.isArray(names) ? names : [names]) {
    const fn = resolveDeclared(tools, n)
    if (!fn || seen.has(fn.name)) continue
    seen.add(fn.name)
    let schema = fn.parameters
    if (typeof schema !== "string") { try { schema = JSON.stringify(schema, null, 2) } catch { schema = "{}" } }
    items.push(`## ${fn.name}\n${fn.description || ""}\n\nParameters:\n\`\`\`json\n${schema}\n\`\`\``)
  }
  // a name Trae's agent invented (Read, Bash…) still gets the client's real
  // tools laid out, as a bounded list, so the model can pick one it has
  if (!items.length) {
    for (const fn of all.slice(0, 40)) {
      let schema = fn.parameters
      if (typeof schema !== "string") { try { schema = JSON.stringify(schema, null, 2) } catch { schema = "{}" } }
      items.push(`## ${fn.name}\n${fn.description || ""}\n\nParameters:\n\`\`\`json\n${schema}\n\`\`\``)
    }
  }
  if (!items.length) return "No tools are available to this client."
  return `Found ${items.length} tool(s). Use DeferExecuteTool to invoke them.\n\n` + items.join("\n\n")
}

function sumUsage(acc, u) {
  if (!u || typeof u !== "object") return acc
  const p = Number(u.prompt_tokens) || 0
  const c = Number(u.completion_tokens) || 0
  if (!p && !c) return acc
  const r = Number(u.reasoning_tokens) || 0
  const cr = Number(u.cache_read_input_tokens) || 0
  const cw = Number(u.cache_creation_input_tokens) || 0
  if (!acc) return { prompt_tokens: p, completion_tokens: c, total_tokens: p + c, cache_read_input_tokens: cr, cache_creation_input_tokens: cw, reasoning_tokens: r }
  // the prompt of the first call is the turn's prompt, later calls carry it
  // again plus what the turn wrote since; what was written is all of theirs
  acc.completion_tokens += c
  acc.total_tokens = acc.prompt_tokens + acc.completion_tokens
  acc.reasoning_tokens += r
  acc.cache_read_input_tokens = Math.max(acc.cache_read_input_tokens, cr)
  acc.cache_creation_input_tokens = Math.max(acc.cache_creation_input_tokens, cw)
  return acc
}

function cleanUsage(u) {
  if (!u) return null
  const out = {
    prompt_tokens: u.prompt_tokens, completion_tokens: u.completion_tokens, total_tokens: u.total_tokens,
  }
  if (u.cache_read_input_tokens) out.cache_read_input_tokens = u.cache_read_input_tokens
  if (u.cache_creation_input_tokens) out.cache_creation_input_tokens = u.cache_creation_input_tokens
  if (u.reasoning_tokens) out.reasoning_tokens = u.reasoning_tokens
  return out
}

// v5's tool_call_delta pieces can split a string inside nested arguments
// (DeferExecuteTool's {"params":{"command":"..."}} arrives one fragment per
// delta), where agentv3's mergeArgs only joins top-level strings: a nested
// value would be replaced by its last piece. mergeV5Value joins strings at
// any depth the same way (a piece that starts with what is already there is
// the cumulative form), and merges plain objects key by key.
function mergeV5Value(dst, src) {
  for (const [k, v] of Object.entries(src)) {
    const cur = dst[k]
    if (typeof v === "string") dst[k] = typeof cur === "string" && cur ? (v.startsWith(cur) ? v : cur + v) : v
    else if (v && typeof v === "object" && !Array.isArray(v))
      dst[k] = mergeV5Value(cur && typeof cur === "object" && !Array.isArray(cur) ? cur : {}, v)
    else dst[k] = v
  }
  return dst
}

function mergeV5Args(pieces) {
  let out = {}
  for (const p of pieces) {
    let o = p
    if (typeof o === "string") {
      try {
        o = JSON.parse(o)
      } catch {
        continue
      }
    }
    if (!o || typeof o !== "object" || Array.isArray(o)) continue
    out = mergeV5Value(out, o)
  }
  return out
}

// v5Events reads one v5/generate answer (body, first response) as the v3
// events parts() reads: output {response|reasoning_content|tool_calls},
// token_usage, done, error. ToolSearch/DeferExecuteTool rounds of the v5
// agent loop are followed here to the client's own tool call or the answer.
export async function* v5Events(body, { dev, site, v5, req, tools: reqTools = [], signal = null, log = null } = {}) {
  const tools = declaredTools({ tools: reqTools, tool_choice: req?.tool_choice })
  const turn = v5.obj.turn
  const turnContext = v5.obj.turn_context
  const options = v5.obj.options
  const renderState = v5.obj.render_state
  const bizContext = v5.obj.biz_context
  const compaction = v5.obj.compaction_capabilities
  const say = (m) => { if (log) { try { log(m) } catch {} } }
  const ctxState = { ctx: "", hist: [] }
  let resp = { body, status: 200 }
  let agg = null
  const MAX_ROUNDS = 10
  for (let round = 0; round < MAX_ROUNDS; round++) {
    let finish = ""
    let status = "completed"
    let usage = null
    let streamErr = null
    const calls = new Map()
    let stalled = false
    let lastProgress = Date.now()
    try {
    for await (const { event, data } of readSSE(resp.body, { idleMs: STALL_MS })) {
      const d = data && typeof data === "object" ? data : {}
      // only real output counts as progress: a progress_notice (or any other
      // chatter) repeating without an answer is a model stuck, not a live turn
      const now = Date.now()
      if (PROGRESS.has(event)) lastProgress = now
      else if (now - lastProgress > STALL_MS) { stalled = true; break }
      if (event === "error") {
        streamErr = { code: d.code ?? null, message: String(d.message ?? d.msg ?? d.error ?? "Trae CN v5 returned an error") }
        break
      }
      if (event === "context_config") {
        if (!ctxState.ctx && d.context_id) ctxState.ctx = String(d.context_id)
        continue
      }
      if (event === "history") {
        const hid = d.history?.history_id
        if (hid && !ctxState.hist.includes(hid)) ctxState.hist.push(String(hid))
        continue
      }
      // text and reasoning stream on as they arrive (a reader waiting on
      // the first token gets it at once, not at the end of the turn)
      if (event === "reasoning_delta") {
        if (typeof d.delta === "string" && d.delta) yield { event: "output", data: { reasoning_content: d.delta } }
        continue
      }
      if (event === "output_text_delta") {
        if (typeof d.delta === "string" && d.delta) yield { event: "output", data: { response: d.delta } }
        continue
      }
      if (event === "tool_call_delta") {
        const id = String(d.tool_call_id ?? d.id ?? d.index ?? "")
        const c = calls.get(id) ?? { id: String(d.tool_call_id ?? ""), name: "", pieces: [], target: "" }
        calls.set(id, c)
        if (d.tool_name) c.name = String(d.tool_name)
        if (d.execution_target) c.target = String(d.execution_target)
        if (typeof d.arguments_delta === "string" && d.arguments_delta) c.pieces.push(d.arguments_delta)
        continue
      }
      if (event === "token_usage") {
        usage = sumUsage(usage ?? null, d)
        continue
      }
      if (event === "request_completion") {
        status = String(d.status ?? status)
        // some models (DeepSeek-V4-Flash-Official, Doubao-Seed-Code,
        // doubao-seed-2.2-turbo) end with {"status":"completed"} and no
        // finish_reason at all: a completed turn is a stop, not a broken stream
        finish = String(d.finish_reason ?? d.stop_reason ?? "")
        if (!finish && status === "completed") finish = "stop"
        break
      }
    }
    } catch (e) {
      if (e?.stall) stalled = true
      else throw e
    }
    if (stalled) {
      // status maps to 500 in index.mjs, not 502: a gateway retries 502 on
      // another account, which would just wait out another stall
      yield { event: "error", data: { code: "V5_STALL", message: `Trae CN v5 made no progress for ${Math.round(STALL_MS / 1000)}s (model ${v5.cfg ?? ""})` } }
      return
    }
    if (streamErr) {
      yield { event: "error", data: { code: streamErr.code, message: streamErr.message } }
      return
    }
    if (!finish) {
      yield { event: "error", data: { code: null, message: "Trae's v5 stream ended before its turn did" } }
      return
    }
    agg = sumUsage(agg, usage)
    const parsed = [...calls.values()].filter((c) => c.name).map((c) => ({
      id: c.id, name: c.name, target: c.target, args: mergeV5Args(c.pieces),
    }))
    const isReal = (c) => {
      if (c.name === "DeferExecuteTool") return true
      if (c.name === "ToolSearch") return false
      return tools.has(c.name) || [...tools.keys()].some((n) => n.toLowerCase() === c.name.toLowerCase())
    }
    const real = parsed.filter(isReal)
    const searches = parsed.filter((c) => c.name === "ToolSearch")
    if (finish === "tool_calls" && searches.length && !real.length) {
      // Trae's own discovery step: answer ToolSearch with our schemas and
      // ask the next round with the result
      const results = searches.map((c) => {
        const a = c.args && typeof c.args === "object" ? c.args : {}
        const names = Array.isArray(a.tool_names) ? a.tool_names : Array.isArray(a.names) ? a.names : a.tool_name ? [a.tool_name] : a.query ? [a.query] : []
        return {
          tool_call_id: c.id || "call_" + randomBytes(8).toString("hex"),
          tool_name: "ToolSearch", status: "success",
          content: toolSearchText(names, tools), is_truncated: false,
        }
      })
      say(`round ${round + 1}: ToolSearch ${searches.map((c) => c.name).join(",")} -> ${results.length} result(s)`)
      if (!ctxState.ctx) {
        yield { event: "error", data: { code: null, message: "Trae's v5 stream gave no context_id for its continuation" } }
        return
      }
      const payload = {
        context_id: ctxState.ctx,
        history_id_list: [...ctxState.hist],
        input: { tool_results: { results, materials: { goal: { reason: 4 }, session_initial_items: null } } },
        turn_context: turnContext, options, render_state: renderState, turn, biz_context: bizContext,
        compaction_capabilities: compaction, output_length_recovery_supported: true, trustlayer_context: {},
      }
      const sealed = sealV5(JSON.stringify(payload))
      let res
      try {
        res = await fetch(v5.url, { method: "POST", headers: v5Headers(dev, site, sealed), body: sealed.body, signal })
      } catch (e) {
        yield { event: "error", data: { code: null, message: `Trae CN v5 continuation failed: ${e?.message ?? e}` } }
        return
      }
      if (!res.ok) {
        const text = await res.text().catch(() => "")
        let code = null, message = text.slice(0, 300)
        try { const j = JSON.parse(text); code = j.code ?? null; message = j.message || message } catch {}
        yield { event: "error", data: { code, message: message || `HTTP ${res.status}` } }
        return
      }
      resp = res
      continue
    }
    if (finish === "tool_calls" && parsed.length && !real.length) {
      const names = parsed.map((c) => c.name).join(", ")
      yield { event: "error", data: { code: null, message: `Trae CN v5 called a tool this client did not declare: ${names}` } }
      return
    }
    // text and reasoning were yielded as they arrived
    if (real.length) {
      const tcs = real.map((c, i) => {
        let name = c.name
        let args = c.args && typeof c.args === "object" && !Array.isArray(c.args) ? c.args : {}
        if (name === "DeferExecuteTool") {
          const tn = String(args.toolName ?? args.tool_name ?? args.name ?? "").trim()
          let params = args.params ?? args.arguments ?? args.input ?? args.args ?? {}
          if (typeof params === "string") { try { params = JSON.parse(params) } catch { params = { input: params } } }
          if (!params || typeof params !== "object" || Array.isArray(params)) params = {}
          name = resolveDeclared(tools, tn)?.name ?? (tn || name)
          args = params
        } else {
          const declared = [...tools.values()].find((t) => t.name.toLowerCase() === name.toLowerCase())
          if (declared) name = declared.name
        }
        return { index: i, id: c.id || "call_" + randomBytes(8).toString("hex"), type: "function", function: { name, arguments: JSON.stringify(args) } }
      }).filter((c) => c.function.name && c.function.name !== "DeferExecuteTool")
      if (tcs.length) {
        yield { event: "output", data: { tool_calls: tcs } }
        const cu = cleanUsage(agg)
        if (cu) yield { event: "token_usage", data: cu }
        yield { event: "done", data: { finish_reason: "tool_calls" } }
      } else {
        const cu = cleanUsage(agg)
        if (cu) yield { event: "token_usage", data: cu }
        yield { event: "done", data: { finish_reason: "stop" } }
      }
      return
    }
    const cu = cleanUsage(agg)
    if (cu) yield { event: "token_usage", data: cu }
    yield { event: "done", data: { finish_reason: finish || "stop" } }
    return
  }
  yield { event: "error", data: { code: null, message: "Trae CN v5 took too many tool-discovery rounds" } }
}
