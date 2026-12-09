// Standby thread pool and responseId / conversation -> thread chains.
import crypto from "node:crypto"
import { ASB_GRPC_URL, normalizeServiceTier } from "../constants.mjs"
import { prewarmAeonChild, resumeThread } from "./threads.mjs"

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
