// Codex Cloud app-server backend: auth headers, unary gRPC-JSON calls, errors and discovery (models, rate limits, threads).
import {
  ASB_GRPC_URL,
  CHATGPT_WHAM_USAGE_URL,
  CODEX_ORIGINATOR,
  CODEX_PRODUCT_SKU,
  CODEX_USER_AGENT,
  DEFAULT_MODELS,
  DISPLAY_PREFIX,
  RPC_METHODS,
  normalizeEffort,
  normalizeServiceTier,
} from "../constants.mjs"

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
