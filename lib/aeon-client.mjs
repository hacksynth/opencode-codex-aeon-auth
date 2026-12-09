import crypto from "node:crypto"
import {
  ASB_GRPC_URL,
  CHATGPT_WHAM_USAGE_URL,
  CODEX_ORIGINATOR,
  CODEX_PRODUCT_SKU,
  CODEX_USER_AGENT,
  DEFAULT_MODELS,
  DISPLAY_PREFIX,
  MAX_TOOL_OUTPUT_CHARS,
  RPC_METHODS,
  normalizeEffort,
  normalizeServiceTier,
} from "./constants.mjs"

export class AsbRpcError extends Error {
  constructor(message, { code, httpStatus, body, signIn } = {}) {
    super(message)
    this.name = "AsbRpcError"
    this.code = code
    this.httpStatus = httpStatus
    this.body = body
    if (signIn) this.signIn = signIn
  }
}

export function classifyCloudTurnError(ep) {
  const errObj = ep?.error && typeof ep.error === "object" ? ep.error : {}
  const infoStr = String(
    errObj?.codexErrorInfo?.string ||
    (typeof errObj?.codexErrorInfo === "string" ? errObj.codexErrorInfo : "") ||
    "",
  )
  const additional = String(errObj?.additionalDetails || "").trim()
  const baseMsg = String(errObj?.message || ep?.message || "Cloud turn error").trim()
  const msg = additional && !baseMsg.includes(additional)
    ? (/^reconnecting\b/i.test(baseMsg) ? additional : `${baseMsg}: ${additional}`)
    : baseMsg

  let httpStatus = 502
  let signIn
  if (/SERVER_OVERLOADED|OVERLOADED|CAPACITY/i.test(infoStr) || /at capacity|overloaded|try a different model/i.test(msg)) {
    httpStatus = 503
  } else if (/USAGE_LIMIT|RATE_LIMIT/i.test(infoStr) || /rate limit|too many requests|usage limit/i.test(msg)) {
    httpStatus = 429
  } else if (/UNAUTHORIZED|UNAUTHENTICATED|AUTH/i.test(infoStr) || /unauthorized|invalid_token/i.test(msg)) {
    httpStatus = 401
    signIn = "expired"
  } else if (/CONTEXT_WINDOW|TOO_LONG/i.test(infoStr) || /context.*length|too long/i.test(msg)) {
    httpStatus = 400
  }

  return { msg, infoStr, httpStatus, signIn }
}

export function buildAsbHeaders(cred, accept = "application/json") {
  if (!cred?.accessToken) {
    const err = new Error("Codex Aeon is not signed in (missing ChatGPT access_token)")
    err.signIn = "expired"
    throw err
  }
  const headers = {
    "Content-Type": "application/json",
    Accept: accept,
    Authorization: `Bearer ${cred.accessToken}`,
    "X-OpenAI-Product-Sku": CODEX_PRODUCT_SKU,
    originator: CODEX_ORIGINATOR,
    "User-Agent": CODEX_USER_AGENT,
  }
  if (cred.accountId) {
    headers["ChatGPT-Account-Id"] = cred.accountId
  }
  return headers
}

export async function callAsbUnary(method, request, cred, { fetchImpl = fetch, signal, grpcUrl = ASB_GRPC_URL } = {}) {
  const res = await fetchImpl(grpcUrl, {
    method: "POST",
    headers: buildAsbHeaders(cred, "application/json"),
    body: JSON.stringify({ method, request: request ?? {} }),
    signal,
    redirect: "error",
  })

  const rawText = await res.text()
  let parsed = null
  try {
    parsed = rawText ? JSON.parse(rawText) : {}
  } catch {
    parsed = null
  }

  if (!res.ok) {
    const msg = parsed?.message || parsed?.detail || parsed?.error?.message || rawText.slice(0, 300) || `HTTP ${res.status}`
    const signIn = res.status === 401 ? "expired" : undefined
    throw new AsbRpcError(`ASB ${method} failed (HTTP ${res.status}): ${msg}`, {
      code: parsed?.code,
      httpStatus: res.status,
      body: parsed ?? rawText,
      signIn,
    })
  }

  if (parsed && typeof parsed === "object" && "code" in parsed && "message" in parsed && !("thread" in parsed) && !("data" in parsed)) {
    throw new AsbRpcError(`ASB ${method} RPC error (${parsed.code}): ${parsed.message}`, {
      code: parsed.code,
      httpStatus: res.status,
      body: parsed,
    })
  }

  return parsed ?? {}
}

export async function listLiveModels(cred, { fetchImpl = fetch, signal, grpcUrl = ASB_GRPC_URL } = {}) {
  const res = await callAsbUnary(RPC_METHODS.LIST_MODELS, { limit: 100 }, cred, { fetchImpl, signal, grpcUrl })
  const values = res?.data?.values
  if (!Array.isArray(values) || values.length === 0) return []

  const defaultsById = new Map(DEFAULT_MODELS.map((m) => [m.id, m]))
  return values
    .filter((m) => m && !m.hidden && (m.id || m.model))
    .map((m) => {
      const id = String(m.id || m.model)
      const fallback = defaultsById.get(id)
      const displayName = String(m.displayName || fallback?.displayName || id)
      const efforts = Array.isArray(m.supportedReasoningEfforts?.values)
        ? m.supportedReasoningEfforts.values
            .map((e) => e?.reasoningEffort)
            .filter((x) => typeof x === "string" && x)
        : fallback?.efforts || ["low", "medium", "high", "xhigh", "max"]
      const modalities = Array.isArray(m.inputModalities?.values) ? m.inputModalities.values : null
      const image = modalities ? modalities.some((x) => String(x).includes("IMAGE")) : (fallback?.image ?? true)
      const rawTiers = [
        ...(Array.isArray(m.additionalSpeedTiers?.values) ? m.additionalSpeedTiers.values : []),
        ...(Array.isArray(m.serviceTiers?.values) ? m.serviceTiers.values.map((t) => t?.id) : []),
      ]
      const serviceTiers = [...new Set(rawTiers.map((t) => normalizeServiceTier(t, null)).filter(Boolean))]
      const familyMatch = id.match(/^gpt-([0-9]+(?:\.[0-9]+)?)/i)
      return {
        id,
        displayName,
        name: `${DISPLAY_PREFIX}${displayName}`,
        description: String(m.description || ""),
        context: fallback?.context || 272000,
        output: fallback?.output || 128000,
        efforts: efforts.length ? efforts : ["low", "medium", "high", "xhigh", "max"],
        defaultEffort: normalizeEffort(m.defaultReasoningEffort, fallback?.defaultEffort || "medium"),
        serviceTiers: serviceTiers.length ? serviceTiers : ["fast"],
        family: fallback?.family || (familyMatch ? familyMatch[1] : "other"),
        latest: fallback?.latest ?? false,
        image,
      }
    })
}

export async function readAccountRateLimits(cred, { fetchImpl = fetch, signal, grpcUrl = ASB_GRPC_URL } = {}) {
  const res = await callAsbUnary(RPC_METHODS.READ_RATE_LIMITS, {}, cred, { fetchImpl, signal, grpcUrl })
  const rl = res?.rateLimits || res?.rateLimitsByLimitId?.values?.codex || null
  if (!rl) return null
  return rl
}

export async function readWhamUsage(cred, { fetchImpl = fetch, signal } = {}) {
  const res = await fetchImpl(CHATGPT_WHAM_USAGE_URL, {
    method: "GET",
    headers: {
      Accept: "application/json",
      Authorization: `Bearer ${cred.accessToken}`,
      ...(cred.accountId ? { "ChatGPT-Account-Id": cred.accountId } : {}),
      originator: CODEX_ORIGINATOR,
      "User-Agent": CODEX_USER_AGENT,
    },
    signal,
  })
  if (!res.ok) return null
  return res.json().catch(() => null)
}

export async function listThreads(cred, { limit = 20, fetchImpl = fetch, signal, grpcUrl = ASB_GRPC_URL } = {}) {
  const res = await callAsbUnary(RPC_METHODS.LIST_THREADS, { limit }, cred, { fetchImpl, signal, grpcUrl })
  if (Array.isArray(res?.data?.values)) return res.data.values
  if (Array.isArray(res?.data)) return res.data
  return []
}

export function extractServerRequestId(idObj) {
  if (typeof idObj === "string") return idObj
  if (idObj && typeof idObj === "object") {
    if (typeof idObj.string === "string" && idObj.string) return idObj.string
    if (idObj.integer !== undefined && idObj.integer !== null) return String(idObj.integer)
  }
  return ""
}

export function sanitizeToolCallId(raw) {
  const s = String(raw || "").trim()
  if (!s) return `call_${crypto.randomBytes(12).toString("hex")}`
  const cleaned = s.replace(/[^a-zA-Z0-9_-]/g, "_")
  return cleaned.slice(0, 128) || `call_${crypto.randomBytes(12).toString("hex")}`
}

export function truncateTextHeadTail(text, maxChars) {
  const s = typeof text === "string" ? text : String(text ?? "")
  const cap = Number(maxChars || 0)
  if (!cap || cap <= 0 || s.length <= cap) return s
  const markerTpl = (omitted) => `\n...[truncated ${omitted} chars of ${s.length} total]...\n`
  const estMarkerLen = markerTpl(s.length).length
  if (cap <= estMarkerLen + 32) {
    return s.slice(0, cap)
  }
  const budget = cap - estMarkerLen
  const headLen = Math.floor(budget * 0.6)
  const tailLen = Math.max(0, budget - headLen)
  const omitted = s.length - headLen - tailLen
  return `${s.slice(0, headLen)}${markerTpl(omitted)}${tailLen > 0 ? s.slice(s.length - tailLen) : ""}`
}

export function normalizeToolOutputItems(content, { maxChars = MAX_TOOL_OUTPUT_CHARS } = {}) {
  const items = []
  if (typeof content === "string") {
    items.push({ inputText: { text: truncateTextHeadTail(content, maxChars) } })
    return items
  }
  if (Array.isArray(content)) {
    const texts = []
    for (const part of content) {
      if (!part) continue
      if (typeof part === "string") {
        texts.push(part)
      } else if (typeof part.text === "string" && (!part.type || part.type === "text" || part.type === "input_text" || part.type === "output_text")) {
        texts.push(part.text)
      } else if (part.type === "image_url") {
        const url = typeof part.image_url === "string" ? part.image_url : part.image_url?.url
        if (url) items.push({ inputImage: { imageUrl: url } })
      } else if (part.type === "input_image" && part.image_url) {
        const url = typeof part.image_url === "string" ? part.image_url : part.image_url?.url
        if (url) items.push({ inputImage: { imageUrl: url } })
      } else if (part.type === "image" && part.source?.type === "base64" && part.source?.data) {
        const mt = part.source.media_type || "image/png"
        items.push({ inputImage: { imageUrl: `data:${mt};base64,${part.source.data}` } })
      } else {
        texts.push(JSON.stringify(part))
      }
    }
    if (texts.length > 0) {
      items.unshift({ inputText: { text: truncateTextHeadTail(texts.join("\n"), maxChars) } })
    }
  } else if (content !== null && content !== undefined) {
    items.push({ inputText: { text: truncateTextHeadTail(JSON.stringify(content), maxChars) } })
  }
  if (items.length === 0) {
    items.push({ inputText: { text: "" } })
  }
  return items
}

export async function respondDynamicToolCall(
  cred,
  { threadId, requestId, content, success = true, fetchImpl = fetch, signal, grpcUrl = ASB_GRPC_URL },
) {
  return callAsbUnary(
    RPC_METHODS.RESPOND_SERVER_REQUEST,
    {
      threadId,
      requestId: String(requestId),
      result: {
        dynamicToolCallResponse: {
          contentItems: { values: normalizeToolOutputItems(content) },
          success: Boolean(success),
        },
      },
    },
    cred,
    { fetchImpl, signal, grpcUrl },
  )
}

export async function rejectServerRequest(
  cred,
  { threadId, requestId, message = "Unsupported server request in stateless proxy", code = -32601, fetchImpl = fetch, signal, grpcUrl = ASB_GRPC_URL },
) {
  if (!threadId || !requestId) return
  try {
    await callAsbUnary(
      RPC_METHODS.RESPOND_SERVER_REQUEST,
      {
        threadId,
        requestId: String(requestId),
        error: { code, message },
      },
      cred,
      { fetchImpl, signal, grpcUrl },
    )
  } catch {
    // Best-effort rejection to avoid turn deadlock.
  }
}

export async function prewarmAeonChild(
  cred,
  {
    model = "gpt-6.2-sol",
    serviceTier,
    developerInstructions,
    baseInstructions,
    dynamicTools,
    sandbox = "SANDBOX_MODE_DANGER_FULL_ACCESS",
    approvalPolicy = "ASK_FOR_APPROVAL_STRING_NEVER",
    disableApps = true,
    ephemeral = true,
    threadSource = "aeon_child",
    fetchImpl = fetch,
    signal,
    grpcUrl = ASB_GRPC_URL,
  } = {},
) {
  const tier = normalizeServiceTier(serviceTier, null)
  const req = {
    ephemeral,
    threadSource,
    model,
    deferredEnvironment: true,
    enableTokenUsageProjection: true,
  }
  if (tier) req.serviceTier = { string: tier }
  if (sandbox) req.sandbox = sandbox
  if (approvalPolicy) req.approvalPolicy = { string: approvalPolicy }
  if (disableApps) {
    req.config = { features: { flags: { apps: false } } }
  }
  if (Array.isArray(dynamicTools) && dynamicTools.length > 0) {
    req.dynamicTools = { values: dynamicTools }
  }
  if (developerInstructions) req.developerInstructions = String(developerInstructions)
  if (baseInstructions) req.baseInstructions = String(baseInstructions)

  const res = await callAsbUnary(RPC_METHODS.PREWARM, req, cred, { fetchImpl, signal, grpcUrl })
  const threadId = res?.thread?.id
  if (!threadId) {
    throw new AsbRpcError("ASB ThreadService/Prewarm returned no thread.id", { body: res })
  }
  let appliedServiceTier = tier
  if (res?.serviceTier && typeof res.serviceTier === "object") {
    if (typeof res.serviceTier.string === "string" && res.serviceTier.string.trim()) {
      appliedServiceTier = normalizeServiceTier(res.serviceTier.string, null)
    } else if ("null" in res.serviceTier) {
      appliedServiceTier = null
    }
  }
  return { threadId, thread: res.thread, appliedServiceTier, raw: res }
}

export async function resumeThread(cred, threadId, { wait = true, sharedAccess = false, fetchImpl = fetch, signal, grpcUrl = ASB_GRPC_URL } = {}) {
  return callAsbUnary(
    RPC_METHODS.RESUME,
    { threadId, wait, sharedAccess },
    cred,
    { fetchImpl, signal, grpcUrl },
  )
}

export async function interruptTurn(cred, threadId, turnId, { fetchImpl = fetch, grpcUrl = ASB_GRPC_URL } = {}) {
  if (!threadId || !turnId) return
  try {
    await callAsbUnary(RPC_METHODS.INTERRUPT_TURN, { threadId, turnId }, cred, { fetchImpl, grpcUrl })
  } catch {
    // Best-effort cancellation cleanup.
  }
}

/**
 * Parses an application/x-ndjson ReadableStream from ThreadService/Attach
 * into decoded ASB stream envelope objects.
 */
export async function* iterNdjsonEnvelopes(body, { maxLineBytes = 4 * 1024 * 1024, signal } = {}) {
  if (!body) return
  const reader = body.getReader()
  const decoder = new TextDecoder("utf-8")
  let buf = ""
  const abort = () => { void reader.cancel().catch(() => {}) }
  signal?.addEventListener("abort", abort, { once: true })
  if (signal?.aborted) abort()
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (value) {
        buf += decoder.decode(value, { stream: !done })
        if (buf.length > maxLineBytes) {
          throw new Error(`ASB NDJSON line exceeded ${maxLineBytes} bytes`)
        }
      } else if (done) {
        buf += decoder.decode()
      }

      let nl
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl).trim()
        buf = buf.slice(nl + 1)
        if (!line) continue
        yield JSON.parse(line)
      }

      if (done) {
        const tail = buf.trim()
        if (tail) yield JSON.parse(tail)
        return
      }
    }
  } finally {
    signal?.removeEventListener("abort", abort)
    await reader.cancel().catch(() => {})
    try {
      reader.releaseLock()
    } catch {}
  }
}

/**
 * Manages clean prewarmed standby aeon_child threads + stateful responseId -> threadId chains.
 * Standby threads are unused (0 turns), guaranteeing zero cross-conversation leakage.
 */
export class AeonChildSessionManager {
  constructor({
    maxStandby = 2,
    standbyTtlMs = 4 * 60 * 1000,
    maxChains = 200,
    pendingTtlMs = 10 * 60 * 1000,
    convTtlMs = 15 * 60 * 1000,
    maxConvThreads = 100,
  } = {}) {
    this.maxStandby = maxStandby
    this.standbyTtlMs = standbyTtlMs
    this.maxChains = maxChains
    this.pendingTtlMs = pendingTtlMs
    this.convTtlMs = convTtlMs
    this.maxConvThreads = maxConvThreads
    this.standby = [] // { key, threadId, appliedServiceTier, createdAt }
    this.chains = new Map() // responseId -> { threadId, model, accountId, updatedAt }
    this.replenishing = new Set()
    this.pendingTurns = new Map() // threadId -> PendingTurn
    this.pendingByCallId = new Map() // clientCallId -> PendingTurn
    this.convThreads = new Map() // prefixHash -> { threadId, accountId, model, appliedServiceTier, updatedAt, inFlight }
    this.activeThreadIds = new Set() // threadIds currently checked out for an in-flight turn
  }

  _key(cred, model, { developerInstructions = "", baseInstructions = "", dynamicTools = null, serviceTier = "" } = {}) {
    const toolSig =
      Array.isArray(dynamicTools) && dynamicTools.length > 0
        ? JSON.stringify(dynamicTools)
        : ""
    const h = crypto
      .createHash("sha256")
      .update(`${cred.accountId || ""}\0${model}\0${serviceTier || ""}\0${developerInstructions || ""}\0${baseInstructions || ""}\0${toolSig}`)
      .digest("hex")
      .slice(0, 16)
    return h
  }

  _prune() {
    const now = Date.now()
    this.standby = this.standby.filter((x) => now - x.createdAt < this.standbyTtlMs)
    if (this.chains.size > this.maxChains) {
      const oldest = [...this.chains.entries()].sort((a, b) => a[1].updatedAt - b[1].updatedAt)
      for (const [k] of oldest.slice(0, this.chains.size - this.maxChains)) {
        this.chains.delete(k)
      }
    }
    for (const [tid, pending] of this.pendingTurns.entries()) {
      if (!pending.inFlight && now - pending.updatedAt > this.pendingTtlMs) {
        this.clearPendingTurn(tid)
      }
    }
    for (const [hash, entry] of this.convThreads.entries()) {
      if (!entry.inFlight && now - entry.updatedAt > this.convTtlMs) {
        this.convThreads.delete(hash)
      }
    }
    if (this.convThreads.size > this.maxConvThreads) {
      const oldest = [...this.convThreads.entries()]
        .filter(([, v]) => !v.inFlight)
        .sort((a, b) => a[1].updatedAt - b[1].updatedAt)
      for (const [k] of oldest.slice(0, Math.max(0, this.convThreads.size - this.maxConvThreads))) {
        this.convThreads.delete(k)
      }
    }
  }

  getChain(responseId, accountId = "") {
    if (!responseId) return null
    const entry = this.chains.get(String(responseId)) || null
    if (!entry) return null
    if (entry.accountId && accountId && entry.accountId !== accountId) return null
    return entry
  }

  saveChain(responseId, threadId, model, accountId = "") {
    if (!responseId || !threadId) return
    this.chains.set(String(responseId), { threadId, model, accountId: accountId || "", updatedAt: Date.now() })
    this._prune()
  }

  deleteChainByThreadId(threadId) {
    if (!threadId) return
    for (const [respId, entry] of this.chains.entries()) {
      if (entry.threadId === threadId) {
        this.chains.delete(respId)
      }
    }
  }

  registerPendingToolCalls({ cred, threadId, turnId, model, appliedServiceTier, calls, answeredRequestIds }) {
    if (!threadId || !Array.isArray(calls) || calls.length === 0) return null
    const existing = this.pendingTurns.get(threadId)
    const pending = existing || {
      threadId,
      turnId: turnId || "",
      model: model || "",
      appliedServiceTier: appliedServiceTier ?? null,
      credAccountId: cred?.accountId || "",
      calls: new Map(),
      answeredRequestIds: new Set(),
      inFlight: false,
      updatedAt: Date.now(),
    }
    pending.turnId = turnId || pending.turnId
    pending.model = model || pending.model
    pending.appliedServiceTier = appliedServiceTier ?? pending.appliedServiceTier
    pending.inFlight = false
    pending.updatedAt = Date.now()
    if (answeredRequestIds) {
      for (const rid of answeredRequestIds) pending.answeredRequestIds.add(rid)
    }
    for (const c of calls) {
      pending.calls.set(c.callId, {
        callId: c.callId,
        requestId: c.requestId,
        name: c.name,
        answered: false,
      })
      this.pendingByCallId.set(c.callId, pending)
    }
    this.pendingTurns.set(threadId, pending)
    this._prune()
    return pending
  }

  matchPendingToolResults(cred, toolResults) {
    this._prune()
    if (!Array.isArray(toolResults) || toolResults.length === 0) return null
    const acct = cred?.accountId || ""
    for (let i = toolResults.length - 1; i >= 0; i--) {
      const cid = String(toolResults[i]?.callId || "")
      if (!cid) continue
      const pending = this.pendingByCallId.get(cid)
      if (!pending || pending.inFlight) continue
      if (pending.credAccountId && acct && pending.credAccountId !== acct) continue
      const callEntry = pending.calls.get(cid)
      if (callEntry && !callEntry.answered) {
        return pending
      }
    }
    return null
  }

  clearPendingTurn(threadId) {
    const pending = this.pendingTurns.get(threadId)
    if (!pending) return
    for (const cid of pending.calls.keys()) {
      if (this.pendingByCallId.get(cid) === pending) {
        this.pendingByCallId.delete(cid)
      }
    }
    this.pendingTurns.delete(threadId)
  }

  checkoutConversationThread(cred, prefixHash) {
    this._prune()
    if (!prefixHash) return null
    const entry = this.convThreads.get(prefixHash)
    if (!entry || entry.inFlight || this.activeThreadIds.has(entry.threadId)) return null
    if (entry.accountId && cred?.accountId && entry.accountId !== cred.accountId) return null
    entry.inFlight = true
    entry.updatedAt = Date.now()
    this.activeThreadIds.add(entry.threadId)
    return entry
  }

  saveConversationThread(prefixHash, { threadId, accountId, model, appliedServiceTier }) {
    if (!prefixHash || !threadId) return
    // Ensure a threadId is only indexed under its latest conversation state hash.
    for (const [h, existing] of this.convThreads.entries()) {
      if (existing.threadId === threadId && h !== prefixHash) {
        this.convThreads.delete(h)
      }
    }
    this.convThreads.set(prefixHash, {
      threadId,
      accountId: accountId || "",
      model: model || "",
      appliedServiceTier: appliedServiceTier ?? null,
      updatedAt: Date.now(),
      inFlight: false,
    })
    this._prune()
  }

  releaseConversationThread(prefixHash, { drop = false } = {}) {
    if (!prefixHash) return
    const entry = this.convThreads.get(prefixHash)
    if (!entry) return
    this.activeThreadIds.delete(entry.threadId)
    if (drop) this.convThreads.delete(prefixHash)
    else {
      entry.inFlight = false
      entry.updatedAt = Date.now()
    }
  }

  async acquireThread(
    cred,
    {
      model,
      serviceTier,
      developerInstructions,
      baseInstructions,
      dynamicTools,
      warmPool = true,
      previousResponseId,
      fetchImpl = fetch,
      signal,
      grpcUrl = ASB_GRPC_URL,
    },
  ) {
    this._prune()
    const tier = normalizeServiceTier(serviceTier, null)
    if (previousResponseId) {
      const existing = this.getChain(previousResponseId, cred?.accountId || "")
      if (existing) {
        await resumeThread(cred, existing.threadId, { wait: true, fetchImpl, signal, grpcUrl }).catch(() => {})
        return { threadId: existing.threadId, reused: true, chained: true, appliedServiceTier: tier }
      }
    }

    const canStandby = Boolean(warmPool)
    const key = this._key(cred, model, {
      developerInstructions,
      baseInstructions,
      dynamicTools,
      serviceTier: tier || "",
    })
    if (canStandby) {
      const idx = this.standby.findIndex((x) => x.key === key)
      if (idx >= 0) {
        const picked = this.standby.splice(idx, 1)[0]
        this._replenishAsync(cred, {
          model,
          serviceTier: tier,
          developerInstructions,
          baseInstructions,
          dynamicTools,
          fetchImpl,
          grpcUrl,
        })
        return { threadId: picked.threadId, reused: true, chained: false, appliedServiceTier: picked.appliedServiceTier ?? tier }
      }
    }

    const pre = await prewarmAeonChild(cred, {
      model,
      serviceTier: tier,
      developerInstructions,
      baseInstructions,
      dynamicTools,
      fetchImpl,
      signal,
      grpcUrl,
    })

    if (canStandby) {
      this._replenishAsync(cred, {
        model,
        serviceTier: tier,
        developerInstructions,
        baseInstructions,
        dynamicTools,
        fetchImpl,
        grpcUrl,
      })
    }

    return { threadId: pre.threadId, reused: false, chained: false, appliedServiceTier: pre.appliedServiceTier }
  }

  _replenishAsync(cred, { model, serviceTier, developerInstructions, baseInstructions, dynamicTools, fetchImpl, grpcUrl }) {
    const tier = normalizeServiceTier(serviceTier, null)
    const key = this._key(cred, model, {
      developerInstructions,
      baseInstructions,
      dynamicTools,
      serviceTier: tier || "",
    })
    if (this.replenishing.has(key)) return
    if (this.standby.filter((x) => x.key === key).length >= 1) return
    if (this.standby.length >= this.maxStandby) return

    this.replenishing.add(key)
    prewarmAeonChild(cred, {
      model,
      serviceTier: tier,
      developerInstructions,
      baseInstructions,
      dynamicTools,
      fetchImpl,
      grpcUrl,
    })
      .then((res) => {
        this._prune()
        if (this.standby.length < this.maxStandby) {
          this.standby.push({ key, threadId: res.threadId, appliedServiceTier: res.appliedServiceTier, createdAt: Date.now() })
        }
      })
      .catch(() => {})
      .finally(() => {
        this.replenishing.delete(key)
      })
  }
}

export const defaultSessionManager = new AeonChildSessionManager()

/**
 * Full end-to-end streaming execution on an aeon_child thread:
 *   - Tool-call continuation path: Attach -> ThreadService/RespondServerRequest (resumes parked turn)
 *   - Standard turn path: Prewarm/Resume -> ThreadService/Attach (application/x-ndjson) -> ThreadService/AddUserMessage
 * Yields normalized events (deltas, native dynamic tool calls, usage, turn_completed).
 */
export async function* executeAeonChildStream(
  cred,
  {
    model = "gpt-6.2-sol",
    effort = "medium",
    serviceTier,
    inputItems,
    latestInputItems,
    developerInstructions,
    baseInstructions,
    dynamicTools,
    toolResults,
    conversationPrefixHash,
    outputSchema,
    reasoningSummary = true,
    warmPool = true,
    previousResponseId,
    threadId: explicitThreadId,
    toolCallSettleMs = 250,
    sessionManager = defaultSessionManager,
    fetchImpl = fetch,
    signal,
    grpcUrl = ASB_GRPC_URL,
    onDebugEvent,
  },
) {
  if ((!Array.isArray(inputItems) || inputItems.length === 0) && (!Array.isArray(toolResults) || toolResults.length === 0)) {
    throw new Error("AddUserMessage requires at least one input item")
  }

  const startedAt = Date.now()
  const requestedServiceTier = normalizeServiceTier(serviceTier, null)

  async function openAttach(tid, ctl) {
    const attachRes = await fetchImpl(grpcUrl, {
      method: "POST",
      headers: buildAsbHeaders(cred, "application/x-ndjson"),
      body: JSON.stringify({
        method: RPC_METHODS.ATTACH,
        request: { threadId: tid },
      }),
      signal: ctl.signal,
      redirect: "error",
    })

    if (!attachRes.ok) {
      const errText = await attachRes.text().catch(() => "")
      throw new AsbRpcError(`ASB ThreadService/Attach failed (HTTP ${attachRes.status}): ${errText.slice(0, 300)}`, {
        httpStatus: attachRes.status,
        body: errText,
        signIn: attachRes.status === 401 ? "expired" : undefined,
      })
    }

    const ct = (attachRes.headers.get("content-type") || "").split(";")[0].trim().toLowerCase()
    if (ct !== "application/x-ndjson" || !attachRes.body) {
      throw new AsbRpcError(`ASB ThreadService/Attach expected application/x-ndjson, got ${ct || "empty"}`, {
        httpStatus: attachRes.status,
      })
    }
    return attachRes
  }

  // Shared NDJSON envelope pump supporting both notifications and native dynamicToolCall serverRequests.
  async function* pumpAttachStream({ attachRes, attachCtl, threadId, turnIdRef, appliedServiceTier, answeredRequestIds }) {
    let latestUsage = null
    let reroutedModel = null
    let completed = false
    let parkedForTools = false
    let retryErrorCount = 0
    const collectedToolCalls = []
    const seenNewReqIds = new Set()
    let settleTimer = null

    const clearSettle = () => {
      if (settleTimer) {
        clearTimeout(settleTimer)
        settleTimer = null
      }
    }

    const schedulePark = () => {
      clearSettle()
      parkedForTools = true
      const delay = Math.max(0, Number(toolCallSettleMs) || 0)
      if (delay === 0) {
        attachCtl.abort()
      } else {
        settleTimer = setTimeout(() => {
          settleTimer = null
          attachCtl.abort()
        }, delay)
      }
    }

    try {
      for await (const env of iterNdjsonEnvelopes(attachRes.body, { signal: attachCtl.signal })) {
        if (onDebugEvent) {
          try {
            onDebugEvent(env)
          } catch {}
        }

        if (env && typeof env === "object" && "error" in env) {
          const msg = env.error?.message || "ASB stream error"
          throw new AsbRpcError(msg, { code: env.error?.code, body: env.error })
        }

        // Native ServerRequest handling (dynamicTools -> itemToolCall)
        const sr = env?.result?.serverRequest
        if (sr && typeof sr === "object") {
          if (sr.itemToolCall) {
            const tc = sr.itemToolCall
            const reqId = extractServerRequestId(tc.id)
            const p = tc.params || {}
            if (turnIdRef.value && p.turnId && p.turnId !== turnIdRef.value) {
              continue
            }
            if (reqId && (answeredRequestIds.has(reqId) || seenNewReqIds.has(reqId))) {
              continue
            }
            if (reqId) seenNewReqIds.add(reqId)
            if (p.turnId && !turnIdRef.value) turnIdRef.value = p.turnId
            const callId = sanitizeToolCallId(p.callId || reqId)
            const name = String(p.tool || "")
            const rawArgs = p.arguments
            let argumentsObj = {}
            let argumentsJson = "{}"
            if (typeof rawArgs === "string") {
              argumentsJson = rawArgs
              try {
                const parsed = JSON.parse(rawArgs)
                argumentsObj = parsed && typeof parsed === "object" ? parsed : {}
              } catch {
                argumentsObj = {}
              }
            } else if (rawArgs && typeof rawArgs === "object") {
              argumentsObj = rawArgs
              argumentsJson = JSON.stringify(rawArgs)
            }
            const toolCallEv = {
              type: "tool_call",
              index: collectedToolCalls.length,
              callId,
              requestId: reqId,
              name,
              namespace: p.namespace || "",
              argumentsObj,
              argumentsJson,
              threadId,
              turnId: p.turnId || turnIdRef.value || "",
            }
            collectedToolCalls.push(toolCallEv)
            yield toolCallEv
            schedulePark()
            continue
          }

          // Reject unexpected non-dynamic-tool approval requests so the cloud turn never hangs.
          const otherKey = Object.keys(sr)[0]
          const otherReqId = extractServerRequestId(sr[otherKey]?.id)
          if (otherReqId && !answeredRequestIds.has(otherReqId)) {
            answeredRequestIds.add(otherReqId)
            rejectServerRequest(cred, {
              threadId,
              requestId: otherReqId,
              message: "Use the provided client dynamic tools instead of built-in cloud sandbox tools.",
              fetchImpl,
              grpcUrl,
            }).catch(() => {})
          }
          continue
        }

        const notif = env?.result?.notification
        if (!notif || typeof notif !== "object") continue

        if (notif.error?.params) {
          const ep = notif.error.params
          if (turnIdRef.value && ep.turnId && ep.turnId !== turnIdRef.value) continue
          const { msg, infoStr, httpStatus, signIn } = classifyCloudTurnError(ep)
          yield { type: "error", message: msg, code: infoStr, httpStatus, raw: ep }
          const shouldFailFast =
            !ep.willRetry ||
            httpStatus === 503 ||
            httpStatus === 429 ||
            httpStatus === 401 ||
            httpStatus === 400 ||
            ++retryErrorCount >= 2
          if (shouldFailFast) {
            if (ep.willRetry && threadId && turnIdRef.value) {
              interruptTurn(cred, threadId, turnIdRef.value, { fetchImpl, grpcUrl }).catch(() => {})
            }
            throw new AsbRpcError(msg, {
              code: infoStr || ep.error?.code,
              httpStatus,
              body: ep,
              signIn,
            })
          }
          continue
        }

        if (notif.turnStarted?.params) {
          const p = notif.turnStarted.params
          const tid = p.turn?.id || turnIdRef.value
          if (!turnIdRef.value && tid) turnIdRef.value = tid
          if (turnIdRef.value && tid && tid !== turnIdRef.value) continue
          yield { type: "turn_started", threadId, turnId: turnIdRef.value, turn: p.turn }
          continue
        }

        if (notif.modelRerouted?.params) {
          const p = notif.modelRerouted.params
          if (turnIdRef.value && p.turnId && p.turnId !== turnIdRef.value) continue
          reroutedModel = p.toModel || reroutedModel
          yield {
            type: "model_rerouted",
            fromModel: p.fromModel || model,
            toModel: p.toModel || "",
            reason: p.reason || "",
          }
          continue
        }

        if (notif.itemReasoningSummaryPartAdded?.params) {
          const p = notif.itemReasoningSummaryPartAdded.params
          if (turnIdRef.value && p.turnId && p.turnId !== turnIdRef.value) continue
          yield {
            type: "reasoning_summary_part_added",
            itemId: p.itemId || "",
            summaryIndex: Number(p.summaryIndex || 0),
          }
          continue
        }

        if (notif.itemReasoningSummaryTextDelta?.params) {
          const p = notif.itemReasoningSummaryTextDelta.params
          if (turnIdRef.value && p.turnId && p.turnId !== turnIdRef.value) continue
          if (typeof p.delta === "string" && p.delta.length > 0) {
            yield {
              type: "reasoning_summary_delta",
              delta: p.delta,
              itemId: p.itemId || "",
              summaryIndex: Number(p.summaryIndex || 0),
            }
          }
          continue
        }

        if (notif.itemReasoningTextDelta?.params) {
          const p = notif.itemReasoningTextDelta.params
          if (turnIdRef.value && p.turnId && p.turnId !== turnIdRef.value) continue
          if (typeof p.delta === "string" && p.delta.length > 0) {
            yield {
              type: "reasoning_delta",
              delta: p.delta,
              itemId: p.itemId || "",
              contentIndex: Number(p.contentIndex || 0),
            }
          }
          continue
        }

        if (notif.itemAgentMessageDelta?.params) {
          const p = notif.itemAgentMessageDelta.params
          if (turnIdRef.value && p.turnId && p.turnId !== turnIdRef.value) continue
          if (typeof p.delta === "string" && p.delta.length > 0) {
            yield {
              type: "text_delta",
              delta: p.delta,
              itemId: p.itemId || "",
            }
          }
          continue
        }

        if (notif.itemCompleted?.params) {
          const p = notif.itemCompleted.params
          if (turnIdRef.value && p.turnId && p.turnId !== turnIdRef.value) continue
          if (p.item?.imageGeneration) {
            // Server-side image generation result (the cloud built-in
            // image_gen__imagegen tool). `result` is base64 image data.
            const ig = p.item.imageGeneration
            if (typeof ig.result === "string" && ig.result) {
              yield {
                type: "image_generated",
                itemId: String(ig.id || ""),
                result: ig.result,
                revisedPrompt: String(ig.revisedPrompt || ig.revised_prompt || ""),
              }
            }
            continue
          }
          if (p.item?.agentMessage) {
            yield {
              type: "agent_message_completed",
              itemId: p.item.agentMessage.id || "",
              text: p.item.agentMessage.text || "",
              phase: p.item.agentMessage.phase || null,
            }
          }
          continue
        }

        if (notif.threadTokenUsageUpdated?.params) {
          const p = notif.threadTokenUsageUpdated.params
          if (turnIdRef.value && p.turnId && p.turnId !== turnIdRef.value) continue
          const last = p.tokenUsage?.last
          if (last) {
            latestUsage = {
              inputTokens: Number(last.inputTokens || 0),
              cachedInputTokens: Number(last.cachedInputTokens || 0),
              cacheWriteInputTokens: Number(last.cacheWriteInputTokens || 0),
              outputTokens: Number(last.outputTokens || 0),
              reasoningOutputTokens: Number(last.reasoningOutputTokens || 0),
              totalTokens:
                Number(last.totalTokens || 0) ||
                Number(last.inputTokens || 0) + Number(last.outputTokens || 0),
            }
            yield { type: "token_usage", usage: latestUsage }
          }
          continue
        }

        if (notif.turnCompleted?.params) {
          const p = notif.turnCompleted.params
          const tid = p.turn?.id
          if (turnIdRef.value && tid && tid !== turnIdRef.value) continue
          completed = true
          clearSettle()
          const classified = p.turn?.error ? classifyCloudTurnError({ error: p.turn.error }) : null
          yield {
            type: "turn_completed",
            threadId,
            turnId: tid || turnIdRef.value,
            status: p.turn?.status || "TURN_STATUS_COMPLETED",
            stopReason: collectedToolCalls.length > 0 ? "tool_calls" : "stop",
            toolCalls: collectedToolCalls,
            durationMs: Number(p.turn?.durationMs || Date.now() - startedAt),
            error: classified ? classified.msg : null,
            errorHttpStatus: classified ? classified.httpStatus : null,
            errorCode: classified ? classified.infoStr : null,
            errorSignIn: classified ? classified.signIn : undefined,
            usage: latestUsage,
            effectiveModel: reroutedModel || model,
            serviceTier: appliedServiceTier,
          }
          break
        }
      }
    } catch (err) {
      if (!parkedForTools || signal?.aborted) {
        throw err
      }
    } finally {
      clearSettle()
    }

    if (parkedForTools && collectedToolCalls.length > 0 && !completed) {
      sessionManager.registerPendingToolCalls({
        cred,
        threadId,
        turnId: turnIdRef.value,
        model: reroutedModel || model,
        appliedServiceTier,
        calls: collectedToolCalls,
        answeredRequestIds,
      })
      yield {
        type: "turn_completed",
        threadId,
        turnId: turnIdRef.value,
        status: "TURN_STATUS_IN_PROGRESS",
        stopReason: "tool_calls",
        toolCalls: collectedToolCalls,
        durationMs: Date.now() - startedAt,
        error: null,
        usage: latestUsage,
        effectiveModel: reroutedModel || model,
        serviceTier: appliedServiceTier,
      }
      return { parkedForTools: true, completed: false }
    }

    if (!completed && !attachCtl.signal.aborted) {
      yield {
        type: "turn_completed",
        threadId,
        turnId: turnIdRef.value,
        status: "TURN_STATUS_COMPLETED",
        stopReason: "stop",
        toolCalls: [],
        durationMs: Date.now() - startedAt,
        error: null,
        usage: latestUsage,
        effectiveModel: reroutedModel || model,
        serviceTier: appliedServiceTier,
      }
    }
    return { parkedForTools: false, completed: true }
  }

  // --- Path 1: Resume parked cloud turn by delivering client tool results via RespondServerRequest ---
  let effectivePreviousResponseId = previousResponseId
  const matchedPending = sessionManager.matchPendingToolResults(cred, toolResults)
  if (matchedPending) {
    matchedPending.inFlight = true
    const attachCtl = new AbortController()
    const onParentAbort = () => attachCtl.abort()
    if (signal) {
      if (signal.aborted) attachCtl.abort()
      else signal.addEventListener("abort", onParentAbort, { once: true })
    }

    let resumed = false
    let parkedAgain = false
    const threadId = matchedPending.threadId
    const turnIdRef = { value: matchedPending.turnId || null }
    let attachRes
    try {
      attachRes = await openAttach(threadId, attachCtl)
      const byCallId = new Map(toolResults.map((r) => [String(r.callId), r]))
      const toAnswer = [...matchedPending.calls.values()].filter((c) => !c.answered)
      for (const entry of toAnswer) {
        const resItem = byCallId.get(entry.callId)
        entry.answered = true
        matchedPending.answeredRequestIds.add(entry.requestId)
        await respondDynamicToolCall(cred, {
          threadId,
          requestId: entry.requestId,
          content: resItem ? resItem.content : "Tool call was not executed by the client.",
          success: resItem ? !resItem.isError : false,
          fetchImpl,
          signal: attachCtl.signal,
          grpcUrl,
        })
      }
      resumed = true

      yield {
        type: "thread_ready",
        threadId,
        reused: true,
        resumedToolTurn: true,
        prewarmMs: Date.now() - startedAt,
        requestedServiceTier,
        appliedServiceTier: matchedPending.appliedServiceTier,
      }
      yield { type: "attached", threadId }

      const pump = pumpAttachStream({
        attachRes,
        attachCtl,
        threadId,
        turnIdRef,
        appliedServiceTier: matchedPending.appliedServiceTier,
        answeredRequestIds: matchedPending.answeredRequestIds,
      })
      const outcome = yield* pump
      parkedAgain = Boolean(outcome?.parkedForTools)

      if (!parkedAgain) {
        sessionManager.clearPendingTurn(threadId)
      }
      return
    } catch (err) {
      sessionManager.clearPendingTurn(threadId)
      sessionManager.deleteChainByThreadId(threadId)
      // If RespondServerRequest/Attach failed BEFORE streaming began (e.g. cloud turn expired),
      // fall through cleanly to Path 2 fresh-thread replay; otherwise propagate the live stream error.
      if (resumed || signal?.aborted || !Array.isArray(inputItems) || inputItems.length === 0) {
        throw err
      }
      effectivePreviousResponseId = ""
    } finally {
      if (signal) signal.removeEventListener("abort", onParentAbort)
      attachCtl.abort()
      if (signal?.aborted && !parkedAgain && threadId && turnIdRef.value) {
        interruptTurn(cred, threadId, turnIdRef.value, { fetchImpl, grpcUrl }).catch(() => {})
      }
      await attachRes?.body?.cancel().catch(() => {})
    }
  }

  // --- Path 2: Standard turn (reuse matched multi-turn thread if safe, else Prewarm -> Attach -> AddUserMessage) ---
  let appliedServiceTier = requestedServiceTier
  let threadId = explicitThreadId
  let reused = false
  let checkedOutConvHash = null
  let effectiveInputItems = inputItems

  if (!threadId && !effectivePreviousResponseId && conversationPrefixHash && Array.isArray(latestInputItems) && latestInputItems.length > 0) {
    const conv = sessionManager.checkoutConversationThread(cred, conversationPrefixHash)
    if (conv) {
      checkedOutConvHash = conversationPrefixHash
      threadId = conv.threadId
      reused = true
      appliedServiceTier = conv.appliedServiceTier
      effectiveInputItems = latestInputItems
      await resumeThread(cred, threadId, { wait: true, fetchImpl, signal, grpcUrl }).catch(() => {})
    }
  }

  const runTurnOnThread = async function* ({ tid, isReused, tierApplied, itemsToSend, isConvReuse }) {
    const attachCtl = new AbortController()
    const onParentAbort = () => attachCtl.abort()
    if (signal) {
      if (signal.aborted) attachCtl.abort()
      else signal.addEventListener("abort", onParentAbort, { once: true })
    }

    const turnIdRef = { value: null }
    let parkedForTools = false
    let admitted = false
    let attachRes
    try {
      attachRes = await openAttach(tid, attachCtl)
      const clientUserMessageId = crypto.randomUUID()
      const addReq = {
        threadId: tid,
        clientUserMessageId,
        model,
        effort: normalizeEffort(effort, "medium"),
        input: { values: itemsToSend },
      }
      if (requestedServiceTier) {
        addReq.serviceTier = { string: requestedServiceTier }
      }
      if (reasoningSummary) {
        addReq.summary = { string: "REASONING_SUMMARY_STRING_AUTO" }
      }
      if (developerInstructions) {
        addReq.developerInstructions = String(developerInstructions)
      }
      if (outputSchema && typeof outputSchema === "object") {
        addReq.outputSchema = outputSchema
      }

      const addRes = await callAsbUnary(RPC_METHODS.ADD_USER_MESSAGE, addReq, cred, {
        fetchImpl,
        signal: attachCtl.signal,
        grpcUrl,
      })
      admitted = true
      turnIdRef.value = addRes?.turn?.id || null

      yield {
        type: "thread_ready",
        threadId: tid,
        reused: isReused,
        prewarmMs: Date.now() - startedAt,
        requestedServiceTier,
        appliedServiceTier: tierApplied,
      }
      yield { type: "attached", threadId: tid }
      yield {
        type: "admitted",
        threadId: tid,
        turnId: turnIdRef.value,
        admissionOutcome: addRes?.admissionOutcome || "",
        ownerCluster: addRes?.ownerCluster || "",
        clientUserMessageId,
      }

      const pump = pumpAttachStream({
        attachRes,
        attachCtl,
        threadId: tid,
        turnIdRef,
        appliedServiceTier: tierApplied,
        answeredRequestIds: new Set(),
      })
      const outcome = yield* pump
      parkedForTools = Boolean(outcome?.parkedForTools)
      return { admitted, parkedForTools }
    } catch (err) {
      if (isConvReuse && !admitted && !signal?.aborted) {
        return { admitted: false, parkedForTools: false, fallbackNeeded: true }
      }
      throw err
    } finally {
      if (signal) signal.removeEventListener("abort", onParentAbort)
      attachCtl.abort()
      if (signal?.aborted && !parkedForTools && tid && turnIdRef.value) {
        interruptTurn(cred, tid, turnIdRef.value, { fetchImpl, grpcUrl }).catch(() => {})
      }
      await attachRes?.body?.cancel().catch(() => {})
    }
  }

  if (checkedOutConvHash && threadId) {
    try {
      const gen = runTurnOnThread({
        tid: threadId,
        isReused: true,
        tierApplied: appliedServiceTier,
        itemsToSend: effectiveInputItems,
        isConvReuse: true,
      })
      const outcome = yield* gen
      if (!outcome?.fallbackNeeded) {
        // Thread has advanced past checkedOutConvHash once admitted; always drop the old prefix hash
        // so branching/retrying from the previous turn never reuses the mutated thread.
        sessionManager.releaseConversationThread(checkedOutConvHash, { drop: true })
        return
      }
      // Cached thread expired server-side: drop it and fall back cleanly to fresh Prewarm.
      sessionManager.releaseConversationThread(checkedOutConvHash, { drop: true })
      threadId = null
      reused = false
      effectiveInputItems = inputItems
    } catch (err) {
      sessionManager.releaseConversationThread(checkedOutConvHash, { drop: true })
      throw err
    }
  }

  if (!threadId) {
    const acquired = await sessionManager.acquireThread(cred, {
      model,
      serviceTier: requestedServiceTier,
      developerInstructions,
      baseInstructions,
      dynamicTools,
      warmPool,
      previousResponseId: effectivePreviousResponseId,
      fetchImpl,
      signal,
      grpcUrl,
    })
    threadId = acquired.threadId
    reused = acquired.reused
    if ("appliedServiceTier" in acquired) {
      appliedServiceTier = acquired.appliedServiceTier
    }
  } else {
    await resumeThread(cred, threadId, { wait: true, fetchImpl, signal, grpcUrl }).catch(() => {})
    reused = true
  }

  const gen = runTurnOnThread({
    tid: threadId,
    isReused: reused,
    tierApplied: appliedServiceTier,
    itemsToSend: effectiveInputItems,
    isConvReuse: false,
  })
  yield* gen
}
