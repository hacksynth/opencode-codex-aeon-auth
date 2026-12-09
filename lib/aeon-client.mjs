import crypto from "node:crypto"
import {
  ADD_USER_MESSAGE_MODE_START_IF_IDLE,
  ADD_USER_MESSAGE_RETRY_DELAYS_MS,
  ASB_ATTACH_OPEN_TIMEOUT_MS,
  ASB_ATTACH_RECOVERY_IDLE_MS,
  ASB_GRPC_URL,
  ASB_MAX_IMAGE_MESSAGE_BYTES,
  RPC_METHODS,
  normalizeEffort,
  normalizeServiceTier,
} from "./constants.mjs"
import { AsbRpcError, buildAsbHeaders, callAsbUnary, classifyCloudTurnError } from "./aeon/rpc.mjs"
import { defaultSessionManager } from "./aeon/session.mjs"
import { extractServerRequestId, rejectServerRequest, respondDynamicToolCall, sanitizeToolCallId } from "./aeon/tool-calls.mjs"
import { interruptTurn, iterNdjsonEnvelopes, resumeThread } from "./aeon/threads.mjs"

export { AsbRpcError, buildAsbHeaders, callAsbUnary, classifyCloudTurnError, listLiveModels, listThreads, readAccountRateLimits, readWhamUsage } from "./aeon/rpc.mjs"
export { AeonChildSessionManager, defaultSessionManager } from "./aeon/session.mjs"
export { extractServerRequestId, normalizeToolOutputItems, rejectServerRequest, respondDynamicToolCall, sanitizeToolCallId, truncateTextHeadTail } from "./aeon/tool-calls.mjs"
export { interruptTurn, iterNdjsonEnvelopes, prewarmAeonChild, resumeThread } from "./aeon/threads.mjs"

const IMAGE_OMITTED_TEXT = "[image omitted: the message exceeded the Codex Cloud 4 MiB limit]"

function isImageItem(item) {
  return Boolean(item && typeof item === "object" && item.image)
}

/**
 * AddUserMessage with images must fit Codex Cloud's 4 MiB forwarding boundary (minus envelope).
 * Drop the oldest images first; the newest image is never silently dropped.
 */
export function fitImagesToMessageLimit(addReq, maxBytes = ASB_MAX_IMAGE_MESSAGE_BYTES) {
  const values = addReq?.input?.values
  if (!Array.isArray(values) || !values.some(isImageItem)) return { dropped: 0 }
  const size = () => Buffer.byteLength(JSON.stringify(addReq))
  let dropped = 0
  while (size() > maxBytes) {
    const imageIdx = values.map((v, i) => (isImageItem(v) ? i : -1)).filter((i) => i >= 0)
    if (imageIdx.length <= 1) {
      throw new AsbRpcError(
        `Image input is too large for Codex Cloud (message is ${size()} bytes; limit ${maxBytes}). Send a smaller image.`,
        { code: "IMAGE_TOO_LARGE", httpStatus: 413 },
      )
    }
    values[imageIdx[0]] = { text: { text: IMAGE_OMITTED_TEXT } }
    dropped++
  }
  return { dropped }
}

const ADMISSION_STARTED = /ADMISSION_OUTCOME_STARTED$/
const ADMISSION_DUPLICATE = /ADMISSION_OUTCOME_DUPLICATE$/

function isNotIdleError(err) {
  return err instanceof AsbRpcError && /NotIdle|not idle|start-if-idle/i.test(String(err.message || ""))
}

function isTransientRpcError(err) {
  if (err?.name === "AbortError") return false
  if (err instanceof AsbRpcError) {
    return err.code === "DEADLINE_EXCEEDED" || [502, 503, 504].includes(Number(err.httpStatus))
  }
  // fetch() network failures (TypeError: fetch failed, ECONNRESET, ...).
  return true
}

const sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new Error("aborted"))
    const t = setTimeout(resolve, ms)
    signal?.addEventListener("abort", () => {
      clearTimeout(t)
      reject(signal.reason ?? new Error("aborted"))
    }, { once: true })
  })

/**
 * Submit one user message as a new turn. Uses StartIfIdle (never steers into a running turn) and
 * retries transient failures with the same clientUserMessageId, which the backend de-duplicates.
 */
export async function addUserMessage(cred, addReq, { fetchImpl = fetch, signal, grpcUrl = ASB_GRPC_URL, retryDelaysMs = ADD_USER_MESSAGE_RETRY_DELAYS_MS } = {}) {
  const req = { ...addReq, mode: ADD_USER_MESSAGE_MODE_START_IF_IDLE }
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await callAsbUnary(RPC_METHODS.ADD_USER_MESSAGE, req, cred, { fetchImpl, signal, grpcUrl })
      const outcome = String(res?.admissionOutcome || "")
      if (outcome && !ADMISSION_STARTED.test(outcome) && !ADMISSION_DUPLICATE.test(outcome)) {
        throw new AsbRpcError(`Codex Cloud did not start a new turn (${outcome})`, {
          code: "THREAD_BUSY",
          httpStatus: 409,
          body: res,
        })
      }
      return res
    } catch (err) {
      if (isNotIdleError(err)) {
        throw new AsbRpcError("Codex Cloud thread is still running a previous turn", {
          code: "THREAD_BUSY",
          httpStatus: 409,
          body: err.body,
        })
      }
      if (signal?.aborted || attempt >= retryDelaysMs.length || !isTransientRpcError(err)) throw err
      await sleep(retryDelaysMs[attempt], signal)
    }
  }
}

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
    // Bound only the wait for response headers; the stream itself lives as long as the turn.
    let openTimedOut = false
    const openTimer = setTimeout(() => {
      openTimedOut = true
      ctl.abort()
    }, ASB_ATTACH_OPEN_TIMEOUT_MS)
    let attachRes
    try {
      attachRes = await fetchImpl(grpcUrl, {
        method: "POST",
        headers: buildAsbHeaders(cred, "application/x-ndjson"),
        body: JSON.stringify({
          method: RPC_METHODS.ATTACH,
          request: { threadId: tid },
        }),
        signal: ctl.signal,
        redirect: "error",
      })
    } catch (err) {
      if (openTimedOut) {
        throw new AsbRpcError(`ASB ThreadService/Attach timed out after ${ASB_ATTACH_OPEN_TIMEOUT_MS / 1000}s`, {
          code: "DEADLINE_EXCEEDED",
          httpStatus: 504,
        })
      }
      throw err
    } finally {
      clearTimeout(openTimer)
    }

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

    let currentRes = attachRes
    let reattached = false
    let emittedVisible = false
    let idleTimer = null
    let idleExpired = false
    const clearIdle = () => {
      if (idleTimer) {
        clearTimeout(idleTimer)
        idleTimer = null
      }
    }
    const armIdle = () => {
      if (!reattached) return
      clearIdle()
      idleTimer = setTimeout(() => {
        idleExpired = true
        attachCtl.abort()
      }, ASB_ATTACH_RECOVERY_IDLE_MS)
    }

    try {
     for (;;) {
      let streamErr = null
      try {
      for await (const env of iterNdjsonEnvelopes(currentRes.body)) {
        armIdle()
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
            emittedVisible = true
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
            emittedVisible = true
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
            emittedVisible = true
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
            emittedVisible = true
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
              emittedVisible = true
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
        // Errors we raise from stream content are final; anything else is the transport dropping.
        if (err instanceof AsbRpcError) throw err
        streamErr = err
      }

      if (completed || parkedForTools) break
      if (idleExpired) {
        if (threadId && turnIdRef.value) interruptTurn(cred, threadId, turnIdRef.value, { fetchImpl, grpcUrl }).catch(() => {})
        throw new AsbRpcError("Codex Cloud reply stream went silent after reconnecting", {
          code: "STREAM_LOST",
          httpStatus: 504,
        })
      }
      if (signal?.aborted || attachCtl.signal.aborted) {
        if (streamErr) throw streamErr
        break
      }
      // The Attach stream ended or dropped before turnCompleted. aeon_child threads are ephemeral and
      // cannot be backfilled, so reconnect only while nothing has been relayed yet.
      if (!emittedVisible && !reattached && threadId && turnIdRef.value) {
        reattached = true
        currentRes = await openAttach(threadId, attachCtl)
        armIdle()
        yield { type: "reattached", threadId, turnId: turnIdRef.value }
        continue
      }
      if (threadId && turnIdRef.value) interruptTurn(cred, threadId, turnIdRef.value, { fetchImpl, grpcUrl }).catch(() => {})
      throw new AsbRpcError(
        `Codex Cloud reply stream ended before the turn completed${streamErr?.message ? `: ${streamErr.message}` : ""}`,
        { code: "STREAM_LOST", httpStatus: 502 },
      )
     }
    } catch (err) {
      if (!parkedForTools || signal?.aborted) {
        throw err
      }
    } finally {
      clearSettle()
      clearIdle()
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

    return { parkedForTools: false, completed }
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
    try {
      const attachRes = await openAttach(threadId, attachCtl)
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
      while (true) {
        const step = await pump.next()
        if (step.done) {
          parkedAgain = Boolean(step.value?.parkedForTools)
          break
        }
        yield step.value
      }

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
    try {
      const attachRes = await openAttach(tid, attachCtl)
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
      } else if (isReused) {
        // A reused thread keeps the tier it was created with; clear it explicitly (NullableString null).
        addReq.serviceTier = { null: {} }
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

      const { dropped: droppedImages } = fitImagesToMessageLimit(addReq)
      const addRes = await addUserMessage(cred, addReq, {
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
        droppedImages,
      }

      const pump = pumpAttachStream({
        attachRes,
        attachCtl,
        threadId: tid,
        turnIdRef,
        appliedServiceTier: tierApplied,
        answeredRequestIds: new Set(),
      })
      while (true) {
        const step = await pump.next()
        if (step.done) {
          parkedForTools = Boolean(step.value?.parkedForTools)
          break
        }
        yield step.value
      }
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
      let outcome = null
      while (true) {
        const step = await gen.next()
        if (step.done) {
          outcome = step.value
          break
        }
        yield step.value
      }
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
  while (true) {
    const step = await gen.next()
    if (step.done) break
    yield step.value
  }
}
