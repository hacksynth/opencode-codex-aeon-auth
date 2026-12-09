// aeon_child thread lifecycle (prewarm, resume, interrupt) and the Attach NDJSON stream reader.
import { ASB_GRPC_URL, RPC_METHODS, normalizeServiceTier } from "../constants.mjs"
import { AsbRpcError, callAsbUnary } from "./rpc.mjs"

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
// Image-generation envelopes carry the whole base64 PNG inline, so a line can
// legitimately run to tens of megabytes; keep a generous cap only to bound memory.
export async function* iterNdjsonEnvelopes(body, { maxLineBytes = 64 * 1024 * 1024 } = {}) {
  if (!body) return
  const reader = body.getReader()
  const decoder = new TextDecoder("utf-8")
  let buf = ""
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (value) {
        buf += decoder.decode(value, { stream: !done })
      } else if (done) {
        buf += decoder.decode()
      }

      let nl
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl).trim()
        buf = buf.slice(nl + 1)
        if (line.length > maxLineBytes) {
          throw new Error(`ASB NDJSON line exceeded ${maxLineBytes} bytes`)
        }
        if (!line) continue
        yield JSON.parse(line)
      }

      if (buf.length > maxLineBytes) {
        throw new Error(`ASB NDJSON line exceeded ${maxLineBytes} bytes`)
      }

      if (done) {
        const tail = buf.trim()
        if (tail) yield JSON.parse(tail)
        return
      }
    }
  } finally {
    try {
      reader.releaseLock()
    } catch {}
  }
}
