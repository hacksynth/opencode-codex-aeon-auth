import test from "node:test"
import assert from "node:assert/strict"
import os from "node:os"
import path from "node:path"
import fs from "node:fs"
import { normalizeEffort, normalizeServiceTier, stripProviderPrefix, RPC_METHODS, resolveUpstreamModel, VIRTUAL_IMAGE_MODELS, NPM_CHAT, NPM_RESPONSES } from "../lib/constants.mjs"
import { decodeJwtPayload, extractTokenMeta, parseCodexAuthText, readMagpieCodexAuth, refreshOAuthToken, resolveUpstreamCredential } from "../lib/auth.mjs"
import { AeonChildSessionManager, iterNdjsonEnvelopes, normalizeToolOutputItems, truncateTextHeadTail } from "../lib/aeon-client.mjs"
import {
  parseResponsesRequest,
  parseChatRequest,
  parseAnthropicRequest,
  executeProtocolRequest,
  executeImagesRequest,
  imagesFromChatCompletion,
  resolveClientToolCall,
  extractToolOutputText,
  computeHistoryCharBudget,
  formatConversationToInput,
} from "../lib/translator.mjs"
import { CodexAeonPlugin, hasUsableCredits, magpieServiceTiers, magpieUsageWindows } from "../index.mjs"
import * as opencodeV1 from "../opencode.mjs"
import opencodeV2 from "../opencode2.mjs"

function makeFakeJwt(payload) {
  const hdr = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url")
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url")
  return `${hdr}.${body}.sig`
}

function makeMockAsbFetch({ replyChunks = ["PO", "NG"], reasoningChunks = ["thinking..."], model = "gpt-6.2-astra" } = {}) {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : {}
    calls.push({ url: String(url), method: body.method, request: body.request, accept: init.headers?.Accept || init.headers?.accept })

    if (body.method === RPC_METHODS.LIST_MODELS) {
      return Response.json({
        data: {
          values: [
            {
              id: "gpt-6.2-sol",
              displayName: "GPT-6.2-Sol",
              supportedReasoningEfforts: { values: [{ reasoningEffort: "low" }, { reasoningEffort: "ultra" }] },
              inputModalities: { values: ["INPUT_MODALITY_TEXT", "INPUT_MODALITY_IMAGE"] },
            },
            {
              id: "gpt-6.2-astra",
              displayName: "GPT-6.2-Astra",
              supportedReasoningEfforts: { values: [{ reasoningEffort: "high" }, { reasoningEffort: "ultra" }] },
              inputModalities: { values: ["INPUT_MODALITY_TEXT", "INPUT_MODALITY_IMAGE"] },
            },
          ],
        },
      })
    }

    if (body.method === RPC_METHODS.READ_RATE_LIMITS) {
      return Response.json({
        rateLimits: {
          planType: "PLAN_TYPE_PLUS",
          primary: { usedPercent: "12", windowDurationMins: "300", resetsAt: "1796766497" },
          secondary: { usedPercent: "45", windowDurationMins: "10080", resetsAt: "1796891824" },
          credits: { hasCredits: false, balance: "0" },
        },
      })
    }

    if (body.method === RPC_METHODS.PREWARM) {
      const reqTier = body.request?.serviceTier?.string || null
      const echoedTier = reqTier === "ultrafast" ? { null: {} } : reqTier ? { string: reqTier } : { null: {} }
      return Response.json({
        serviceTier: echoedTier,
        thread: {
          id: `thread-aeon-child-${calls.filter((c) => c.method === RPC_METHODS.PREWARM).length}`,
          threadSource: body.request.threadSource,
          model: body.request.model,
        },
      })
    }

    if (body.method === RPC_METHODS.ATTACH) {
      const enc = new TextEncoder()
      const frames = [
        { result: { notification: { turnStarted: { params: { threadId: body.request.threadId, turn: { id: "turn-1" } } } } } },
        ...reasoningChunks.map((d) => ({
          result: { notification: { itemReasoningSummaryTextDelta: { params: { threadId: body.request.threadId, turnId: "turn-1", itemId: "rs-1", delta: d } } } },
        })),
        ...replyChunks.map((d) => ({
          result: { notification: { itemAgentMessageDelta: { params: { threadId: body.request.threadId, turnId: "turn-1", itemId: "msg-1", delta: d } } } },
        })),
        {
          result: {
            notification: {
              threadTokenUsageUpdated: {
                params: {
                  threadId: body.request.threadId,
                  tokenUsage: { last: { inputTokens: "100", cachedInputTokens: "20", outputTokens: "8", reasoningOutputTokens: "4" } },
                },
              },
            },
          },
        },
        {
          result: {
            notification: {
              turnCompleted: { params: { threadId: body.request.threadId, turn: { id: "turn-1", status: "TURN_STATUS_COMPLETED", durationMs: "320" } } },
            },
          },
        },
      ]
      const stream = new ReadableStream({
        start(ctrl) {
          for (const f of frames) {
            ctrl.enqueue(enc.encode(`${JSON.stringify(f)}\n`))
          }
          ctrl.close()
        },
      })
      return new Response(stream, { status: 200, headers: { "Content-Type": "application/x-ndjson" } })
    }

    if (body.method === RPC_METHODS.ADD_USER_MESSAGE) {
      return Response.json({
        turn: { id: "turn-1", status: "TURN_STATUS_IN_PROGRESS" },
        admissionOutcome: "ADD_USER_MESSAGE_RESPONSE_ADMISSION_OUTCOME_STARTED",
        clientUserMessageId: body.request.clientUserMessageId,
      })
    }

    return Response.json({ ok: true })
  }
  return { fetchImpl, calls }
}

function makeMockImageFetch() {
  const enc = new TextEncoder()
  const result =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
  const fetchImpl = async (_url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : {}
    if (body.method === RPC_METHODS.PREWARM) {
      return Response.json({ thread: { id: "thread-image-1", model: body.request.model } })
    }
    if (body.method === RPC_METHODS.ADD_USER_MESSAGE) {
      return Response.json({ turn: { id: "turn-image-1", status: "TURN_STATUS_IN_PROGRESS" } })
    }
    if (body.method === RPC_METHODS.ATTACH) {
      const frames = [
        { result: { notification: { turnStarted: { params: { threadId: "thread-image-1", turn: { id: "turn-image-1" } } } } } },
        {
          result: {
            notification: {
              itemCompleted: {
                params: {
                  threadId: "thread-image-1",
                  turnId: "turn-image-1",
                  item: {
                    imageGeneration: { id: "exec-image-1", result, status: "completed" },
                    startedAtMs: "1",
                    completedAtMs: "2",
                  },
                },
              },
            },
          },
        },
        {
          result: {
            notification: {
              turnCompleted: { params: { threadId: "thread-image-1", turn: { id: "turn-image-1", status: "TURN_STATUS_COMPLETED" } } },
            },
          },
        },
      ]
      const stream = new ReadableStream({
        start(ctrl) {
          for (const f of frames) ctrl.enqueue(enc.encode(`${JSON.stringify(f)}\n`))
          ctrl.close()
        },
      })
      return new Response(stream, { status: 200, headers: { "Content-Type": "application/x-ndjson" } })
    }
    return Response.json({})
  }
  return { fetchImpl }
}

test("server-side image generation surfaces across protocols", async () => {
  const cred = { accessToken: "tok", accountId: "acct-1" }
  const { fetchImpl } = makeMockImageFetch()
  const mgr = new AeonChildSessionManager()

  const responsesReq = parseResponsesRequest({ model: "gpt-6.2-sol", input: "draw an apple", stream: false })
  const responsesBody = await (
    await executeProtocolRequest(responsesReq, cred, { fetchImpl, sessionManager: mgr, warmPool: false })
  ).json()
  assert.equal(responsesBody.output.length, 1)
  assert.equal(responsesBody.output[0].type, "image_generation_call")
  assert.equal(responsesBody.output[0].status, "completed")
  assert.match(responsesBody.output[0].result, /^iVBOR/)

  const chatReq = parseChatRequest({ model: "gpt-6.2-sol", messages: [{ role: "user", content: "draw an apple" }] })
  const chatBody = await (
    await executeProtocolRequest(chatReq, cred, { fetchImpl, sessionManager: mgr, warmPool: false })
  ).json()
  assert.equal(chatBody.choices[0].message.content, null)
  assert.match(chatBody.choices[0].message.images[0].image_url.url, /^data:image\/png;base64,/)

  const anthropicReq = parseAnthropicRequest({
    model: "gpt-6.2-sol",
    max_tokens: 100,
    messages: [{ role: "user", content: "draw an apple" }],
  })
  const anthropicBody = await (
    await executeProtocolRequest(anthropicReq, cred, { fetchImpl, sessionManager: mgr, warmPool: false })
  ).json()
  const imageBlock = anthropicBody.content.find((b) => b.type === "image")
  assert.ok(imageBlock)
  assert.equal(imageBlock.source.media_type, "image/png")
  assert.match(imageBlock.source.data, /^iVBOR/)

  const streamReq = parseResponsesRequest({ model: "gpt-6.2-sol", input: "draw an apple", stream: true })
  const streamRes = await executeProtocolRequest(streamReq, cred, { fetchImpl, sessionManager: mgr, warmPool: false })
  const sseText = await streamRes.text()
  assert.match(sseText, /"type":"image_generation_call"/)
  assert.match(sseText, /event: response\.output_item\.done/)
  assert.equal(sseText.includes('"type":"message"'), false)
})

test("Images API requests draw through the chat pipeline and return b64_json", async () => {
  const cred = { accessToken: "tok", accountId: "acct-1" }
  const { fetchImpl } = makeMockImageFetch()
  const mgr = new AeonChildSessionManager()

  const res = await executeImagesRequest(
    { model: "gpt-image-2", prompt: "draw an apple", n: 1 },
    cred,
    { fetchImpl, sessionManager: mgr, warmPool: false },
  )
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.ok(Number.isFinite(body.created))
  assert.equal(body.data.length, 1)
  assert.match(body.data[0].b64_json, /^iVBOR/)

  assert.deepEqual(
    imagesFromChatCompletion({ choices: [{ message: { images: [{ image_url: { url: "data:image/png;base64,QUJD" } }] } }] }),
    ["QUJD"],
  )
  assert.deepEqual(imagesFromChatCompletion({ choices: [{ message: { content: "hi" } }] }), [])
})

test("NDJSON envelope reader accepts multi-megabyte image lines split across chunks", async () => {
  const payload = "A".repeat(8 * 1024 * 1024)
  const line = JSON.stringify({ result: { event: { image: payload } } })
  const bytes = new TextEncoder().encode(line)
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(bytes.slice(0, 1_000_000))
      controller.enqueue(bytes.slice(1_000_000))
      controller.close()
    },
  })
  const envs = []
  for await (const env of iterNdjsonEnvelopes(body)) envs.push(env)
  assert.equal(envs.length, 1)
  assert.equal(envs[0].result.event.image.length, payload.length)
})

test("normalizeEffort, normalizeServiceTier, and stripProviderPrefix handle ultra, fast, priority, and prefixes", () => {
  assert.equal(normalizeEffort("ultra"), "ultra")
  assert.equal(normalizeEffort("EXTRA_HIGH"), "xhigh")
  assert.equal(normalizeEffort("unknown", "high"), "high")
  assert.equal(normalizeServiceTier("fast"), "fast")
  assert.equal(normalizeServiceTier("priority"), "fast")
  assert.equal(normalizeServiceTier("PRIORITY"), "fast")
  assert.equal(normalizeServiceTier("flex"), "flex")
  assert.equal(normalizeServiceTier("ultrafast"), "ultrafast")
  assert.equal(normalizeServiceTier("default", "fast"), null)
  assert.equal(normalizeServiceTier("standard", "fast"), null)
  assert.equal(normalizeServiceTier("auto", "fast"), null)
  assert.equal(normalizeServiceTier(null, "fast"), null)
  assert.equal(normalizeServiceTier(undefined, "fast"), "fast")
  assert.equal(stripProviderPrefix("codex-aeon/gpt-6.2-astra"), "gpt-6.2-astra")
  assert.equal(stripProviderPrefix("Codex Aeon · GPT-6.1 Terra"), "gpt-6.1-terra")
})

test("JWT decoding and auth.json parsing extract account_id, email, plan, exp", () => {
  const jwt = makeFakeJwt({
    exp: 1800000000,
    "https://api.openai.com/auth": { chatgpt_account_id: "acct-123", chatgpt_plan_type: "plus" },
    "https://api.openai.com/profile": { email: "dev@example.com" },
  })
  const decoded = decodeJwtPayload(jwt)
  assert.equal(decoded.exp, 1800000000)

  const meta = extractTokenMeta(jwt, "")
  assert.equal(meta.accountId, "acct-123")
  assert.equal(meta.email, "dev@example.com")
  assert.equal(meta.plan, "plus")
  assert.equal(meta.expires, 1800000000 * 1000)

  const parsed = parseCodexAuthText(JSON.stringify({ tokens: { access_token: jwt, refresh_token: "rt_1" } }))
  assert.equal(parsed.accountId, "acct-123")
  assert.equal(parsed.refreshToken, "rt_1")
})

test("Responses, Chat, and Anthropic parsers map model, effort, service_tier, instructions, and input", () => {
  const r = parseResponsesRequest(
    {
      model: "codex-aeon/gpt-6.2-astra",
      instructions: "Be brief",
      reasoning: { effort: "ultra" },
      service_tier: "priority",
      input: [{ role: "user", content: [{ type: "input_text", text: "hi" }] }],
      stream: true,
    },
    { defaultServiceTier: null },
  )
  assert.equal(r.model, "gpt-6.2-astra")
  assert.equal(r.effort, "ultra")
  assert.equal(r.serviceTier, "fast")
  assert.equal(r.baseInstructions, "Be brief")
  assert.equal(r.stream, true)
  assert.deepEqual(r.inputItems, [{ text: { text: "hi" } }])

  // Explicit service_tier: "default" overrides plugin default "fast"
  const rOptOut = parseResponsesRequest(
    { model: "gpt-6.2-sol", service_tier: "default", input: "hi" },
    { defaultServiceTier: "fast" },
  )
  assert.equal(rOptOut.serviceTier, null)

  // Missing service_tier inherits defaultServiceTier or headerServiceTier
  const c = parseChatRequest(
    {
      model: "gpt-6.2-sol",
      reasoning_effort: "max",
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: "hello" },
      ],
    },
    { defaultServiceTier: "fast" },
  )
  assert.equal(c.effort, "max")
  assert.equal(c.serviceTier, "fast")
  assert.equal(c.baseInstructions, "sys")

  const a = parseAnthropicRequest(
    {
      model: "gpt-6.2-astra",
      system: "anthro sys",
      output_config: { effort: "ultra" },
      messages: [{ role: "user", content: "ping" }],
    },
    { headerServiceTier: "fast" },
  )
  assert.equal(a.effort, "ultra")
  assert.equal(a.serviceTier, "fast")
  assert.equal(a.baseInstructions, "anthro sys")
})

test("virtual gpt-image-2 model is advertised and aliased to gpt-6.2-astra upstream", async () => {
  assert.equal(resolveUpstreamModel("gpt-image-2"), "gpt-6.2-astra")
  assert.equal(resolveUpstreamModel("codex-aeon/gpt-image-2"), "gpt-6.2-astra")
  assert.equal(resolveUpstreamModel("gpt-6.2-sol"), "gpt-6.2-sol")
  assert.ok(VIRTUAL_IMAGE_MODELS.some((m) => m.id === "gpt-image-2" && m.imageOutput === true))

  // The public model stays gpt-image-2 in the response; only the aeon call is rewritten.
  const r = parseResponsesRequest({ model: "gpt-image-2", input: "draw a cat", stream: false })
  assert.equal(r.model, "gpt-image-2")
  assert.equal(r.upstreamModel, "gpt-6.2-astra")

  const c = parseChatRequest({ model: "gpt-image-2", messages: [{ role: "user", content: "draw" }] })
  assert.equal(c.model, "gpt-image-2")
  assert.equal(c.upstreamModel, "gpt-6.2-astra")

  const a = parseAnthropicRequest({ model: "gpt-image-2", messages: [{ role: "user", content: "draw" }] })
  assert.equal(a.model, "gpt-image-2")
  assert.equal(a.upstreamModel, "gpt-6.2-astra")

  // Provider hook keeps the virtual model even when no account is signed in.
  const hooks = await CodexAeonPlugin({ magpie: { option: () => true } })
  const models = await hooks.provider.models({ models: [{ id: "gpt-6.2-astra", name: "Codex Aeon · GPT-6.2-Astra" }] }, {})
  assert.equal(models["gpt-image-2"].id, "gpt-image-2")
  assert.equal(models["gpt-image-2"].capabilities.output.image, true)
  // Magpie only lists a plugin's image models in Settings → Models → Images
  // when the model itself speaks an OpenAI-compatible SDK.
  assert.equal(models["gpt-image-2"].api.npm, NPM_CHAT)
  assert.equal(models["gpt-6.2-astra"].api.npm, NPM_RESPONSES)
})

test("Chat request with image modalities tells upstream to draw and keeps the prompt", () => {
  const c = parseChatRequest({
    model: "gpt-image-2",
    messages: [{ role: "user", content: [{ type: "text", text: "a tiny blue square" }] }],
    modalities: ["image", "text"],
    stream: false,
  })
  assert.equal(c.upstreamModel, "gpt-6.2-astra")
  assert.match(c.baseInstructions, /built-in image generation tool/)
  const rendered = JSON.stringify(c.inputItems)
  assert.match(rendered, /Generate an image: a tiny blue square/)

  // A plain chat request is not turned into an image request.
  const textOnly = parseChatRequest({
    model: "gpt-6.2-astra",
    messages: [{ role: "user", content: "hello" }],
  })
  assert.doesNotMatch(textOnly.baseInstructions || "", /built-in image generation tool/)
  assert.doesNotMatch(JSON.stringify(textOnly.inputItems), /Generate an image:/)
})

test("executeProtocolRequest streams OpenAI Responses SSE from aeon_child Attach + AddUserMessage with serviceTier", async () => {
  const { fetchImpl, calls } = makeMockAsbFetch()
  const parsed = parseResponsesRequest({
    model: "gpt-6.2-astra",
    reasoning: { effort: "ultra" },
    service_tier: "priority",
    input: "Reply PONG",
    stream: true,
  })

  const res = await executeProtocolRequest(
    parsed,
    { accessToken: "tok", accountId: "acct-1" },
    { fetchImpl, warmPool: false },
  )
  assert.equal(res.status, 200)
  assert.match(res.headers.get("content-type"), /text\/event-stream/)
  const text = await res.text()

  assert.match(text, /event: response\.created/)
  assert.match(text, /event: response\.reasoning_summary_text\.delta/)
  assert.match(text, /event: response\.output_text\.delta/)
  assert.match(text, /"delta":"PO"/)
  assert.match(text, /"delta":"NG"/)
  assert.match(text, /event: response\.completed/)
  assert.match(text, /"output_text":"PONG"/)
  assert.match(text, /"service_tier":"fast"/)

  // Verify RPC order: Prewarm(aeon_child, fast) -> Attach(application/x-ndjson) -> AddUserMessage(gpt-6.2-astra, ultra, fast)
  assert.equal(calls[0].method, RPC_METHODS.PREWARM)
  assert.equal(calls[0].request.threadSource, "aeon_child")
  assert.deepEqual(calls[0].request.serviceTier, { string: "fast" })
  assert.equal(calls[1].method, RPC_METHODS.ATTACH)
  assert.equal(calls[1].accept, "application/x-ndjson")
  assert.equal(calls[2].method, RPC_METHODS.ADD_USER_MESSAGE)
  assert.equal(calls[2].request.model, "gpt-6.2-astra")
  assert.equal(calls[2].request.effort, "ultra")
  assert.deepEqual(calls[2].request.serviceTier, { string: "fast" })
})

function makeMockToolLoopFetch({ expireRespond = false } = {}) {
  const calls = []
  let attachCount = 0
  let prewarmCount = 0
  const enc = new TextEncoder()

  const fetchImpl = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : {}
    calls.push({ url: String(url), method: body.method, request: body.request })

    if (body.method === RPC_METHODS.PREWARM) {
      prewarmCount++
      return Response.json({
        serviceTier: body.request?.serviceTier || { null: {} },
        thread: { id: `thread-tool-${prewarmCount}`, model: body.request.model },
      })
    }

    if (body.method === RPC_METHODS.ADD_USER_MESSAGE) {
      return Response.json({
        turn: { id: `turn-${prewarmCount}`, status: "TURN_STATUS_IN_PROGRESS" },
        admissionOutcome: "ADD_USER_MESSAGE_RESPONSE_ADMISSION_OUTCOME_STARTED",
        clientUserMessageId: body.request.clientUserMessageId,
      })
    }

    if (body.method === RPC_METHODS.RESPOND_SERVER_REQUEST) {
      if (expireRespond) {
        return Response.json({ code: 5, message: "thread not found" }, { status: 404 })
      }
      return Response.json({})
    }

    if (body.method === RPC_METHODS.ATTACH) {
      attachCount++
      const tid = body.request.threadId
      if (attachCount === 1) {
        // Turn 1: emit 2 parallel dynamicToolCall serverRequests and keep stream open until client parks/aborts
        const stream = new ReadableStream({
          start(ctrl) {
            const frames = [
              { result: { notification: { turnStarted: { params: { threadId: tid, turn: { id: "turn-1" } } } } } },
              {
                result: {
                  serverRequest: {
                    itemToolCall: {
                      id: { string: "mgr:req:1" },
                      params: { threadId: tid, turnId: "turn-1", callId: "exec-call-1", tool: "write", arguments: { file_path: "a.py", content: "print(1)" } },
                    },
                  },
                },
              },
              {
                result: {
                  serverRequest: {
                    itemToolCall: {
                      id: { string: "mgr:req:2" },
                      params: { threadId: tid, turnId: "turn-1", callId: "exec-call-2", tool: "read", arguments: { file_path: "b.py" } },
                    },
                  },
                },
              },
            ]
            for (const f of frames) ctrl.enqueue(enc.encode(`${JSON.stringify(f)}\n`))
            // Stay open until aborted by settle timer
            init.signal?.addEventListener("abort", () => {
              try { ctrl.error(new DOMException("Aborted", "AbortError")) } catch {}
            })
          },
        })
        return new Response(stream, { status: 200, headers: { "Content-Type": "application/x-ndjson" } })
      }

      // Attach #2 on thread-tool-1: replay answered serverRequest first (must be ignored!), then emit final answer.
      // Attach on fresh fallback thread-tool-2: emit turn-2 final answer directly.
      const isFallbackThread = tid !== "thread-tool-1"
      const activeTurnId = isFallbackThread ? `turn-${prewarmCount}` : "turn-1"
      const frames = [
        ...(!isFallbackThread
          ? [
              {
                result: {
                  serverRequest: {
                    itemToolCall: {
                      id: { string: "mgr:req:1" },
                      params: { threadId: tid, turnId: activeTurnId, callId: "exec-call-1", tool: "write", arguments: { file_path: "a.py", content: "print(1)" } },
                    },
                  },
                },
              },
            ]
          : []),
        { result: { notification: { itemAgentMessageDelta: { params: { threadId: tid, turnId: activeTurnId, itemId: "msg-2", delta: "DONE_WITH_TOOLS" } } } } },
        { result: { notification: { turnCompleted: { params: { threadId: tid, turn: { id: activeTurnId, status: "TURN_STATUS_COMPLETED" } } } } } },
      ]
      const stream = new ReadableStream({
        start(ctrl) {
          for (const f of frames) ctrl.enqueue(enc.encode(`${JSON.stringify(f)}\n`))
          ctrl.close()
        },
      })
      return new Response(stream, { status: 200, headers: { "Content-Type": "application/x-ndjson" } })
    }

    return Response.json({})
  }
  return { fetchImpl, calls }
}

test("Chat Completions, Responses, and Anthropic native dynamicTools + RespondServerRequest loop", async () => {
  const cred = { accessToken: "tok", accountId: "acct-1" }

  // 1. OpenAI Chat Completions streaming parallel tool_calls -> RespondServerRequest continuation
  {
    const { fetchImpl, calls } = makeMockToolLoopFetch()
    const mgr = new AeonChildSessionManager()
    const chatTools = [
      { type: "function", function: { name: "write", description: "write file", parameters: { type: "object", properties: { file_path: { type: "string" } } } } },
      { type: "function", function: { name: "read", description: "read file", parameters: { type: "object", properties: { file_path: { type: "string" } } } } },
    ]

    const req1 = parseChatRequest({
      model: "codex-aeon/gpt-6.2-astra",
      messages: [
        { role: "system", content: "Agent system prompt" },
        { role: "user", content: "Create a.py and read b.py" },
      ],
      tools: chatTools,
      stream: true,
    })
    assert.equal(req1.dynamicTools.length, 2)
    assert.equal(req1.baseInstructions, "Agent system prompt")

    const res1 = await executeProtocolRequest(req1, cred, { fetchImpl, sessionManager: mgr, warmPool: false })
    const sse1 = await res1.text()
    assert.match(sse1, /"id":"exec-call-1"/)
    assert.match(sse1, /"name":"write"/)
    assert.match(sse1, /"id":"exec-call-2"/)
    assert.match(sse1, /"name":"read"/)
    assert.match(sse1, /"finish_reason":"tool_calls"/)

    // Verify Prewarm sent dynamicTools, sandbox=DANGER_FULL_ACCESS, apps disabled, baseInstructions
    assert.equal(calls[0].method, RPC_METHODS.PREWARM)
    assert.equal(calls[0].request.sandbox, "SANDBOX_MODE_DANGER_FULL_ACCESS")
    assert.equal(calls[0].request.config.features.flags.apps, false)
    assert.equal(calls[0].request.dynamicTools.values.length, 2)
    assert.equal(calls[0].request.baseInstructions, "Agent system prompt")

    // Step 2: client returns tool outputs -> must hit RespondServerRequest on SAME thread without second Prewarm!
    const req2 = parseChatRequest({
      model: "codex-aeon/gpt-6.2-astra",
      messages: [
        { role: "system", content: "Agent system prompt" },
        { role: "user", content: "Create a.py and read b.py" },
        {
          role: "assistant",
          content: null,
          tool_calls: [
            { id: "exec-call-1", type: "function", function: { name: "write", arguments: '{"file_path":"a.py"}' } },
            { id: "exec-call-2", type: "function", function: { name: "read", arguments: '{"file_path":"b.py"}' } },
          ],
        },
        { role: "tool", tool_call_id: "exec-call-1", content: "Wrote a.py" },
        { role: "tool", tool_call_id: "exec-call-2", content: "b.py contents" },
      ],
      tools: chatTools,
      stream: true,
    })
    assert.equal(req2.toolResults.length, 2)

    const res2 = await executeProtocolRequest(req2, cred, { fetchImpl, sessionManager: mgr, warmPool: false })
    const sse2 = await res2.text()
    assert.match(sse2, /"content":"DONE_WITH_TOOLS"/)
    assert.match(sse2, /"finish_reason":"stop"/)
    // Only 1 Prewarm total across both turns, and 2 RespondServerRequest calls!
    assert.equal(calls.filter((c) => c.method === RPC_METHODS.PREWARM).length, 1)
    const responds = calls.filter((c) => c.method === RPC_METHODS.RESPOND_SERVER_REQUEST)
    assert.equal(responds.length, 2)
    assert.equal(responds[0].request.requestId, "mgr:req:1")
    assert.equal(responds[1].request.requestId, "mgr:req:2")
  }

  // 2. OpenAI Responses function_call -> function_call_output continuation
  {
    const { fetchImpl, calls } = makeMockToolLoopFetch()
    const mgr = new AeonChildSessionManager()
    const req1 = parseResponsesRequest({
      model: "gpt-6.2-astra",
      instructions: "Codex instructions",
      tools: [{ type: "function", name: "write", description: "write", parameters: { type: "object", properties: {} } }],
      input: "Write a.py",
      stream: true,
    })
    const res1 = await executeProtocolRequest(req1, cred, { fetchImpl, sessionManager: mgr, warmPool: false })
    const sse1 = await res1.text()
    assert.match(sse1, /"type":"function_call"/)
    assert.match(sse1, /"call_id":"exec-call-1"/)
    assert.match(sse1, /event: response\.function_call_arguments\.done/)

    const req2 = parseResponsesRequest({
      model: "gpt-6.2-astra",
      instructions: "Codex instructions",
      tools: [{ type: "function", name: "write", description: "write", parameters: { type: "object", properties: {} } }],
      input: [
        { type: "function_call_output", call_id: "exec-call-1", output: "ok" },
        { type: "function_call_output", call_id: "exec-call-2", output: "ok2" },
      ],
      stream: false,
    })
    const res2 = await executeProtocolRequest(req2, cred, { fetchImpl, sessionManager: mgr, warmPool: false })
    const json2 = await res2.json()
    assert.equal(json2.output_text, "DONE_WITH_TOOLS")
    assert.equal(calls.filter((c) => c.method === RPC_METHODS.PREWARM).length, 1)
  }

  // 3. Anthropic Messages tool_use -> tool_result continuation
  {
    const { fetchImpl, calls } = makeMockToolLoopFetch()
    const mgr = new AeonChildSessionManager()
    const req1 = parseAnthropicRequest({
      model: "gpt-6.2-astra",
      system: "Claude Code system",
      tools: [{ name: "write", description: "write", input_schema: { type: "object", properties: {} } }],
      messages: [{ role: "user", content: "Write a.py" }],
      stream: true,
    })
    const res1 = await executeProtocolRequest(req1, cred, { fetchImpl, sessionManager: mgr, warmPool: false })
    const sse1 = await res1.text()
    assert.match(sse1, /"type":"tool_use"/)
    assert.match(sse1, /"id":"exec-call-1"/)
    assert.match(sse1, /"type":"input_json_delta"/)
    assert.match(sse1, /"stop_reason":"tool_use"/)

    const req2 = parseAnthropicRequest({
      model: "gpt-6.2-astra",
      system: "Claude Code system",
      tools: [{ name: "write", description: "write", input_schema: { type: "object", properties: {} } }],
      messages: [
        { role: "user", content: "Write a.py" },
        { role: "assistant", content: [{ type: "tool_use", id: "exec-call-1", name: "write", input: {} }] },
        {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "exec-call-1", content: "ok" },
            { type: "tool_result", tool_use_id: "exec-call-2", content: "ok2" },
          ],
        },
      ],
      stream: false,
    })
    const res2 = await executeProtocolRequest(req2, cred, { fetchImpl, sessionManager: mgr, warmPool: false })
    const json2 = await res2.json()
    assert.equal(json2.stop_reason, "end_turn")
    assert.ok(json2.content.some((b) => b.type === "text" && b.text === "DONE_WITH_TOOLS"))
    assert.equal(calls.filter((c) => c.method === RPC_METHODS.PREWARM).length, 1)
  }

  // 4. Expired parked thread gracefully falls back to fresh Prewarm + AddUserMessage
  {
    const { fetchImpl, calls } = makeMockToolLoopFetch({ expireRespond: true })
    const mgr = new AeonChildSessionManager()
    const tools = [{ type: "function", function: { name: "write", description: "write", parameters: { type: "object" } } }]
    const req1 = parseChatRequest({ model: "gpt-6.2-astra", messages: [{ role: "user", content: "go" }], tools, stream: false })
    const res1 = await executeProtocolRequest(req1, cred, { fetchImpl, sessionManager: mgr, warmPool: false })
    const j1 = await res1.json()
    assert.equal(j1.choices[0].finish_reason, "tool_calls")

    const req2 = parseChatRequest({
      model: "gpt-6.2-astra",
      messages: [
        { role: "user", content: "go" },
        { role: "assistant", content: null, tool_calls: [{ id: "exec-call-1", type: "function", function: { name: "write", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "exec-call-1", content: "wrote" },
      ],
      tools,
      stream: false,
    })
    const res2 = await executeProtocolRequest(req2, cred, { fetchImpl, sessionManager: mgr, warmPool: false })
    assert.equal(res2.status, 200)
    const j2 = await res2.json()
    assert.equal(j2.choices[0].message.content, "DONE_WITH_TOOLS")
    assert.equal(calls.filter((c) => c.method === RPC_METHODS.PREWARM).length, 2)
  }

  // 5. Stateless multi-turn Chat Completions reuses warm thread across Turn 1 -> Turn 2 without re-Prewarm
  {
    const { fetchImpl, calls } = makeMockAsbFetch({ replyChunks: ["FIRST_REPLY"] })
    const mgr = new AeonChildSessionManager()
    const tools = [{ type: "function", function: { name: "write", description: "write", parameters: { type: "object" } } }]

    const turn1 = parseChatRequest({
      model: "gpt-6.2-astra",
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: "Write python 1..100" },
      ],
      tools,
      stream: false,
    })
    const r1 = await executeProtocolRequest(turn1, cred, { fetchImpl, sessionManager: mgr, warmPool: false })
    assert.equal((await r1.json()).choices[0].message.content, "FIRST_REPLY")
    assert.equal(calls.filter((c) => c.method === RPC_METHODS.PREWARM).length, 1)

    const turn2 = parseChatRequest({
      model: "gpt-6.2-astra",
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: "Write python 1..100" },
        { role: "assistant", content: "FIRST_REPLY" },
        { role: "user", content: "Create the script" },
      ],
      tools,
      stream: false,
    })
    assert.ok(turn2.conversationPrefixHash)
    const r2 = await executeProtocolRequest(turn2, cred, { fetchImpl, sessionManager: mgr, warmPool: false })
    assert.equal(r2.status, 200)
    // Still only 1 Prewarm! Turn 2 sent only "Create the script" via AddUserMessage on the same thread.
    assert.equal(calls.filter((c) => c.method === RPC_METHODS.PREWARM).length, 1)
    const addCalls = calls.filter((c) => c.method === RPC_METHODS.ADD_USER_MESSAGE)
    assert.equal(addCalls.length, 2)
    assert.equal(addCalls[1].request.input.values[0].text.text, "Create the script")

    // Retrying/branching Turn 2 from Turn 1 prefix MUST NOT reuse mutated Thread 1!
    const turn2Retry = parseChatRequest({
      model: "gpt-6.2-astra",
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: "Write python 1..100" },
        { role: "assistant", content: "FIRST_REPLY" },
        { role: "user", content: "Do something else instead" },
      ],
      tools,
      stream: false,
    })
    const r2Retry = await executeProtocolRequest(turn2Retry, cred, { fetchImpl, sessionManager: mgr, warmPool: false })
    assert.equal(r2Retry.status, 200)
    assert.equal(calls.filter((c) => c.method === RPC_METHODS.PREWARM).length, 2)
  }
})

test("AeonChildSessionManager isolates standby pool by serviceTier and reflects server downgrade", async () => {
  const { fetchImpl } = makeMockAsbFetch()
  const mgr = new AeonChildSessionManager({ maxStandby: 4 })
  const cred = { accessToken: "tok", accountId: "acct-1" }

  const a = await mgr.acquireThread(cred, { model: "gpt-6.2-astra", serviceTier: "fast", warmPool: true, fetchImpl })
  assert.equal(a.appliedServiceTier, "fast")
  // Wait for async replenish
  await new Promise((r) => setTimeout(r, 20))

  // Acquiring default tier must NOT reuse the fast standby thread
  const b = await mgr.acquireThread(cred, { model: "gpt-6.2-astra", serviceTier: null, warmPool: true, fetchImpl })
  assert.equal(b.reused, false)
  assert.equal(b.appliedServiceTier, null)

  // Acquiring fast again DOES reuse the fast standby thread
  const c = await mgr.acquireThread(cred, { model: "gpt-6.2-astra", serviceTier: "fast", warmPool: true, fetchImpl })
  assert.equal(c.reused, true)
  assert.equal(c.appliedServiceTier, "fast")

  // Server downgrade (ultrafast -> null) is reflected in appliedServiceTier
  const d = await mgr.acquireThread(cred, { model: "gpt-6.2-astra", serviceTier: "ultrafast", warmPool: false, fetchImpl })
  assert.equal(d.appliedServiceTier, null)

  // Standby pool also prewarms and isolates threads with baseInstructions + dynamicTools
  const toolsA = [{ function: { name: "read", description: "read", inputSchema: { type: "object" } } }]
  const toolsB = [{ function: { name: "write", description: "write", inputSchema: { type: "object" } } }]
  const t1 = await mgr.acquireThread(cred, {
    model: "gpt-6.2-astra",
    serviceTier: "fast",
    baseInstructions: "Agent sys",
    dynamicTools: toolsA,
    warmPool: true,
    fetchImpl,
  })
  assert.equal(t1.reused, false)
  await new Promise((r) => setTimeout(r, 20))
  const t2 = await mgr.acquireThread(cred, {
    model: "gpt-6.2-astra",
    serviceTier: "fast",
    baseInstructions: "Agent sys",
    dynamicTools: toolsA,
    warmPool: true,
    fetchImpl,
  })
  assert.equal(t2.reused, true)
  const t3 = await mgr.acquireThread(cred, {
    model: "gpt-6.2-astra",
    serviceTier: "fast",
    baseInstructions: "Agent sys",
    dynamicTools: toolsB,
    warmPool: true,
    fetchImpl,
  })
  assert.equal(t3.reused, false)
})

test("Package entries match OpenCode 1.x, OpenCode 2.x, and Magpie pure provider plugin shape", async () => {
  // OpenCode 1.x requires opencode.mjs to export only plugin functions (no non-function default object)
  const v1Exports = Object.entries(opencodeV1)
  assert.equal(v1Exports.length, 1)
  assert.equal(v1Exports[0][0], "CodexAeonPlugin")
  assert.equal(typeof v1Exports[0][1], "function")

  // OpenCode 2.x expects default export { id, setup }
  assert.equal(opencodeV2.id, "opencode-codex-aeon-auth")
  assert.equal(typeof opencodeV2.setup, "function")

  const hooks = await CodexAeonPlugin({ magpie: { option: () => true } })
  assert.equal(hooks.auth.provider, "codex-aeon")
  assert.equal(hooks.auth.rotating, true)
  assert.ok(Array.isArray(hooks.auth.methods) && hooks.auth.methods.length === 2)
  assert.ok(Array.isArray(hooks.auth.options) && hooks.auth.options.length === 4)
  assert.ok(hooks.auth.options.some((o) => o.key === "fast_mode"))
  assert.ok(!hooks.auth.options.some((o) => o.key === "local_proxy"))

  const cfg = {}
  await hooks.config(cfg)
  assert.equal(cfg.provider["codex-aeon"].npm, "@ai-sdk/openai")
  assert.equal(Object.keys(cfg.provider["codex-aeon"].models).length, 9)
  assert.equal(cfg.provider["codex-aeon"].models["gpt-6.2-astra"].name, "Codex Aeon · GPT-6.2-Astra")
  assert.deepEqual(cfg.provider["codex-aeon"].models["gpt-image-2"].modalities.output, ["image"])
  assert.equal(cfg.provider["codex-aeon"].models["gpt-image-2"].provider.npm, NPM_CHAT)
  assert.equal(cfg.provider["codex-aeon"].models["gpt-6.2-astra"].provider.npm, NPM_RESPONSES)
})

test("readMagpieCodexAuth reads codex entry from Magpie logins.json", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-aeon-logins-"))
  const loginsPath = path.join(tmpDir, "logins.json")
  const jwt = makeFakeJwt({
    exp: 1800001234,
    "https://api.openai.com/auth": { chatgpt_account_id: "acct-magpie", chatgpt_plan_type: "plus" },
  })
  fs.writeFileSync(
    loginsPath,
    JSON.stringify([
      { id: "1", agent: "claude", user: "a@b.c", auth: {} },
      { id: "2", agent: "codex", user: "iris@example.com", plan: "plus", auth: { tokens: { access_token: jwt, account_id: "acct-magpie" } } },
    ]),
  )
  try {
    const got = readMagpieCodexAuth(loginsPath)
    assert.ok(got)
    assert.equal(got.source, "magpie-codex")
    assert.equal(got.email, "iris@example.com")
    assert.equal(got.accountId, "acct-magpie")
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test("Borrowed local Codex auth never burns external rotating refresh_token, and owned refreshes coalesce single-flight", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-aeon-auth-"))
  const authPath = path.join(tmpDir, "auth.json")
  const soonExpSec = Math.floor(Date.now() / 1000) + 30 // within 2 min refresh window
  const localJwt = makeFakeJwt({
    exp: soonExpSec,
    "https://api.openai.com/auth": { chatgpt_account_id: "acct-local" },
  })
  fs.writeFileSync(
    authPath,
    JSON.stringify({ tokens: { access_token: localJwt, refresh_token: "rt_external_do_not_burn" } }),
  )

  let refreshCalls = 0
  const spyFetch = async () => {
    refreshCalls++
    const freshJwt = makeFakeJwt({
      exp: Math.floor(Date.now() / 1000) + 3600,
      "https://api.openai.com/auth": { chatgpt_account_id: "acct-owned" },
    })
    await new Promise((r) => setTimeout(r, 25))
    return Response.json({ access_token: freshJwt, refresh_token: "rt_rotated_2" })
  }

  try {
    // 1. Borrowed codex-cli auth must sync fresher access_token without touching refresh_token or calling OAuth endpoint
    const resolvedLocal = await resolveUpstreamCredential(
      {
        type: "oauth",
        access: "old-tok",
        refresh: "",
        expires: 1,
        metadata: { source: "codex-cli", authPath },
      },
      { allowLocalFallback: false, fetchImpl: spyFetch },
    )
    assert.equal(resolvedLocal.accessToken, localJwt)
    assert.equal(resolvedLocal.refreshToken, "")
    assert.equal(resolvedLocal.refreshed, false)
    assert.equal(refreshCalls, 0)

    // 2. Concurrent owned OAuth refreshes with same refresh_token coalesce into 1 upstream call
    const [r1, r2] = await Promise.all([
      refreshOAuthToken("rt_owned_1", spyFetch),
      refreshOAuthToken("rt_owned_1", spyFetch),
    ])
    assert.equal(refreshCalls, 1)
    assert.equal(r1.refreshToken, "rt_rotated_2")
    assert.equal(r2.refreshToken, "rt_rotated_2")
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test("Interleaved reasoning/text SSE opens distinct items/blocks and filters stale turnId events", async () => {
  const enc = new TextEncoder()
  const fetchImpl = async (_url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : {}
    if (body.method === RPC_METHODS.PREWARM) {
      return Response.json({ serviceTier: { null: {} }, thread: { id: "thread-interleave", model: body.request.model } })
    }
    if (body.method === RPC_METHODS.ADD_USER_MESSAGE) {
      return Response.json({ turn: { id: "turn-2", status: "TURN_STATUS_IN_PROGRESS" } })
    }
    if (body.method === RPC_METHODS.ATTACH) {
      const frames = [
        // Stale events from turn-1 must be ignored
        { result: { serverRequest: { itemToolCall: { id: { string: "stale:1" }, params: { turnId: "turn-1", callId: "stale-call", tool: "write", arguments: {} } } } } },
        { result: { notification: { error: { params: { turnId: "turn-1", message: "stale error", willRetry: false } } } } },
        { result: { notification: { threadTokenUsageUpdated: { params: { turnId: "turn-1", tokenUsage: { last: { inputTokens: "999", outputTokens: "999" } } } } } } },
        // Real turn-2 interleaved reasoning -> text -> reasoning -> text
        { result: { notification: { turnStarted: { params: { turn: { id: "turn-2" } } } } } },
        { result: { notification: { itemReasoningSummaryTextDelta: { params: { turnId: "turn-2", delta: "R1" } } } } },
        { result: { notification: { itemAgentMessageDelta: { params: { turnId: "turn-2", delta: "T1" } } } } },
        { result: { notification: { itemReasoningSummaryTextDelta: { params: { turnId: "turn-2", delta: "R2" } } } } },
        { result: { notification: { itemAgentMessageDelta: { params: { turnId: "turn-2", delta: "T2" } } } } },
        { result: { notification: { threadTokenUsageUpdated: { params: { turnId: "turn-2", tokenUsage: { last: { inputTokens: "50", cachedInputTokens: "10", outputTokens: "12" } } } } } } },
        { result: { notification: { turnCompleted: { params: { turn: { id: "turn-2", status: "TURN_STATUS_COMPLETED" } } } } } },
      ]
      const stream = new ReadableStream({
        start(ctrl) {
          for (const f of frames) ctrl.enqueue(enc.encode(`${JSON.stringify(f)}\n`))
          ctrl.close()
        },
      })
      return new Response(stream, { status: 200, headers: { "Content-Type": "application/x-ndjson" } })
    }
    return Response.json({})
  }

  // OpenAI Responses interleaved SSE
  const rParsed = parseResponsesRequest({ model: "gpt-6.2-astra", input: "hi", stream: true })
  const rRes = await executeProtocolRequest(rParsed, { accessToken: "tok", accountId: "acct-1" }, { fetchImpl, warmPool: false, sessionManager: new AeonChildSessionManager() })
  const rText = await rRes.text()
  assert.ok(!rText.includes("stale-call"))
  const addedMatches = [...rText.matchAll(/event: response\.output_item\.added\ndata: ([^\n]+)/g)].map((m) => JSON.parse(m[1]))
  assert.equal(addedMatches.length, 4)
  assert.deepEqual(addedMatches.map((x) => x.output_index), [0, 1, 2, 3])
  assert.deepEqual(addedMatches.map((x) => x.item.type), ["reasoning", "message", "reasoning", "message"])
  const completedMatch = rText.match(/event: response\.completed\ndata: ([^\n]+)/)
  const completedObj = JSON.parse(completedMatch[1]).response
  assert.equal(completedObj.output.length, 4)
  assert.equal(completedObj.usage.input_tokens, 50)

  // Anthropic interleaved SSE + cache_read_input_tokens
  const aParsed = parseAnthropicRequest(
    {
      model: "gpt-6.2-astra",
      thinking: { type: "enabled" },
      messages: [
        { role: "user", content: [{ type: "text", text: "hi" }, { type: "image", source: { type: "url", url: "https://example.com/a.png" } }] },
      ],
      stream: true,
    },
    { defaultEffort: "ultra" },
  )
  // Must NOT downgrade defaultEffort "ultra" to "high" when thinking.type === "enabled"
  assert.equal(aParsed.effort, "ultra")
  assert.equal(aParsed.inputItems.length, 2)
  assert.equal(aParsed.inputItems[1].image.image.url, "https://example.com/a.png")

  const aRes = await executeProtocolRequest(aParsed, { accessToken: "tok", accountId: "acct-1" }, { fetchImpl, warmPool: false, sessionManager: new AeonChildSessionManager() })
  const aText = await aRes.text()
  const blockStarts = [...aText.matchAll(/event: content_block_start\ndata: ([^\n]+)/g)].map((m) => JSON.parse(m[1]))
  assert.deepEqual(blockStarts.map((x) => x.index), [0, 1, 2, 3])
  assert.deepEqual(blockStarts.map((x) => x.content_block.type), ["thinking", "text", "thinking", "text"])
  const msgDelta = JSON.parse(aText.match(/event: message_delta\ndata: ([^\n]+)/)[1])
  assert.equal(msgDelta.usage.cache_read_input_tokens, 10)
})

test("parseResponsesRequest preserves multi-item input with previous_response_id and ignores reasoning items", () => {
  const parsed = parseResponsesRequest({
    model: "gpt-6.2-astra",
    previous_response_id: "resp_prev",
    input: [
      { type: "reasoning", id: "rs_1", content: [{ type: "output_text", text: "internal" }] },
      { type: "function_call_output", call_id: "c1", output: "out1" },
      { type: "function_call_output", call_id: "c2", output: "out2" },
    ],
  })
  assert.equal(parsed.toolResults.length, 2)
  assert.match(parsed.inputItems[0].text.text, /out1/)
  assert.match(parsed.inputItems[0].text.text, /out2/)
  assert.ok(!parsed.inputItems[0].text.text.includes("internal"))
})

test("SERVER_OVERLOADED with willRetry=true fails fast with HTTP 503 instead of returning HTTP 200 SSE", async () => {
  const enc = new TextEncoder()
  let interrupted = 0
  const fetchImpl = async (_url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : {}
    if (body.method === RPC_METHODS.PREWARM) {
      return Response.json({ serviceTier: { null: {} }, thread: { id: "thread-overloaded", model: body.request.model } })
    }
    if (body.method === RPC_METHODS.ADD_USER_MESSAGE) {
      return Response.json({ turn: { id: "turn-ov", status: "TURN_STATUS_IN_PROGRESS" } })
    }
    if (body.method === RPC_METHODS.INTERRUPT_TURN) {
      interrupted++
      return Response.json({})
    }
    if (body.method === RPC_METHODS.ATTACH) {
      const frames = [
        { result: { notification: { turnStarted: { params: { turn: { id: "turn-ov" } } } } } },
        {
          result: {
            notification: {
              error: {
                params: {
                  turnId: "turn-ov",
                  willRetry: true,
                  error: {
                    message: "Reconnecting... 1/5",
                    additionalDetails: "Selected model is at capacity. Please try a different model.",
                    codexErrorInfo: { string: "CODEX_ERROR_INFO_STRING_SERVER_OVERLOADED" },
                  },
                },
              },
            },
          },
        },
      ]
      const stream = new ReadableStream({
        start(ctrl) {
          for (const f of frames) ctrl.enqueue(enc.encode(`${JSON.stringify(f)}\n`))
          init.signal?.addEventListener("abort", () => {
            try { ctrl.error(new DOMException("Aborted", "AbortError")) } catch {}
          })
        },
      })
      return new Response(stream, { status: 200, headers: { "Content-Type": "application/x-ndjson" } })
    }
    return Response.json({})
  }

  // OpenAI Responses streaming returns real HTTP 503 JSON before committing SSE
  const rParsed = parseResponsesRequest({ model: "gpt-6.2-astra", input: "hi", stream: true })
  const rRes = await executeProtocolRequest(rParsed, { accessToken: "tok", accountId: "acct-1" }, { fetchImpl, warmPool: false, sessionManager: new AeonChildSessionManager() })
  assert.equal(rRes.status, 503)
  assert.equal(rRes.headers.get("retry-after"), "2")
  const rJson = await rRes.json()
  assert.match(rJson.error.message, /at capacity/i)
  assert.equal(rJson.error.code, "CODEX_ERROR_INFO_STRING_SERVER_OVERLOADED")
  assert.ok(interrupted >= 1)

  // Anthropic Messages streaming returns real HTTP 503 overloaded_error JSON
  const aParsed = parseAnthropicRequest({ model: "gpt-6.2-astra", messages: [{ role: "user", content: "hi" }], stream: true })
  const aRes = await executeProtocolRequest(aParsed, { accessToken: "tok", accountId: "acct-1" }, { fetchImpl, warmPool: false, sessionManager: new AeonChildSessionManager() })
  assert.equal(aRes.status, 503)
  const aJson = await aRes.json()
  assert.equal(aJson.type, "error")
  assert.equal(aJson.error.type, "overloaded_error")
  assert.match(aJson.error.message, /at capacity/i)
})

test("normalizeDynamicTools preserves namespace groups and aliases reserved tool/namespace names", () => {
  const parsed = parseResponsesRequest({
    model: "gpt-6.2-astra",
    input: "hi",
    tools: [
      {
        type: "function",
        name: "exec_command",
        description: "run",
        parameters: { type: "object", properties: { cmd: { type: "string" } }, required: ["cmd"] },
      },
      {
        name: "collaboration",
        description: "Tools for spawning and managing sub-agents.",
        tools: [
          { type: "function", name: "spawn_agent", parameters: { type: "object", properties: {} } },
          { type: "function", name: "wait_agent", parameters: { type: "object", properties: {} } },
        ],
      },
      {
        type: "custom",
        name: "exec",
        description: "Run JavaScript code to orchestrate tool calls",
        format: { type: "grammar", syntax: "lark", definition: "start: /.+/" },
      },
    ],
  })

  const topNames = parsed.dynamicTools.filter((t) => t.function).map((t) => t.function.name)
  // exec_command / exec are the cloud backend's built-in names, so they are
  // registered under a client_ alias and restored on the way out.
  assert.deepEqual(topNames, ["client_exec_command", "client_exec"])
  const group = parsed.dynamicTools.find((t) => t.namespace)
  assert.equal(group.namespace.name, "client_collaboration")
  assert.deepEqual(group.namespace.tools.values.map((t) => t.function.name), ["spawn_agent", "wait_agent"])

  const exec = parsed.dynamicTools.find((t) => t.function?.name === "client_exec")
  assert.equal(exec.function.inputSchema.properties.input.type, "string")
  assert.deepEqual(exec.function.inputSchema.required, ["input"])
  assert.match(exec.function.description, /raw tool input/)
  assert.equal(parsed.customToolNames.has("client_exec"), true)
  assert.equal(parsed.toolNameMap.get("client_exec"), "exec")
  assert.equal(parsed.toolNameMap.get("client_exec_command"), "exec_command")
  assert.equal(parsed.toolAliasMap.get("exec"), "client_exec")
  assert.equal(parsed.toolAliasMap.get("exec_command"), "client_exec_command")
  assert.equal(parsed.toolAliasMap.get("ns::collaboration"), "client_collaboration")
  assert.equal(parsed.toolMetaMap.get("client_collaboration::spawn_agent").originalNamespace, "collaboration")
  const instructions = [parsed.baseInstructions, parsed.developerInstructions].filter(Boolean).join("\n")
  assert.match(instructions, /client_exec_command/)
  assert.match(instructions, /NO execution environment/)

  // Nested freeform tools inside a group are preserved as namespaced custom tools too.
  const nested = parseResponsesRequest({
    model: "gpt-6.2-astra",
    input: "hi",
    tools: [
      {
        type: "namespace",
        name: "functions",
        tools: [{ type: "custom", name: "exec", description: "js" }],
      },
    ],
  })
  const nestedGroup = nested.dynamicTools.find((t) => t.namespace)
  assert.equal(nestedGroup.namespace.name, "client_functions")
  assert.deepEqual(nestedGroup.namespace.tools.values.map((t) => t.function.name), ["exec"])
  assert.equal(nested.customToolNames.has("exec"), true)
  assert.equal(nested.toolMetaMap.get("client_functions::exec").kind, "custom")
})

test("resolveClientToolCall restores names, namespaces, and freeform payloads", () => {
  const parsed = parseResponsesRequest({
    model: "gpt-6.2-astra",
    input: "hi",
    tools: [
      {
        type: "namespace",
        name: "collaboration",
        tools: [{ type: "function", name: "spawn_agent", parameters: { type: "object", properties: {} } }],
      },
      { type: "custom", name: "exec", format: { type: "text" } },
    ],
  })

  const fn = resolveClientToolCall(
    { name: "spawn_agent", namespace: "client_collaboration", argumentsObj: { task: "x" }, argumentsJson: '{"task":"x"}' },
    parsed.toolMetaMap,
  )
  assert.equal(fn.name, "spawn_agent")
  assert.equal(fn.namespace, "collaboration")
  assert.equal(fn.kind, "function")

  const custom = resolveClientToolCall(
    { name: "client_exec", namespace: "", argumentsObj: { input: "console.log(1)" }, argumentsJson: '{"input":"console.log(1)"}' },
    parsed.toolMetaMap,
  )
  assert.equal(custom.name, "exec")
  assert.equal(custom.kind, "custom")
  assert.equal(custom.customInput, "console.log(1)")

  // Without metadata, only reserved names are unaliased.
  assert.equal(resolveClientToolCall({ name: "client_shell" }, null).name, "shell")
  assert.equal(resolveClientToolCall({ name: "client_my_custom" }, null).name, "client_my_custom")
})

test("tool outputs are capped head+tail and inline data URIs are stripped", () => {
  const big = "A".repeat(2000)
  const out = extractToolOutputText(big, 500)
  assert.equal(out.length, 500)
  assert.match(out, /truncated \d+ chars of 2000 total/)

  const withImage = `before data:image/png;base64,${"A".repeat(600)} after`
  assert.equal(extractToolOutputText(withImage).includes("data:image"), false)

  const parts = extractToolOutputText([{ type: "text", text: "hello" }, { type: "image_url", image_url: { url: "x" } }])
  assert.match(parts, /hello/)
  assert.match(parts, /\[image omitted\]/)

  const items = normalizeToolOutputItems("B".repeat(1000), { maxChars: 200 })
  assert.match(items[0].inputText.text, /truncated/)
  assert.equal(truncateTextHeadTail("short", 100), "short")
})

test("history stays within the model budget and oversized tool results are truncated", () => {
  const turns = []
  for (let i = 0; i < 30; i++) {
    turns.push({ role: i % 2 ? "assistant" : "user", text: `turn ${i} ${"x".repeat(1000)}`, images: [] })
  }
  const items = formatConversationToInput(turns, { maxChars: 12000 })
  const text = items[0].text.text
  assert.ok(text.length < 14000, `history should be trimmed, got ${text.length}`)
  assert.match(text, /Earlier conversation history omitted/)
  assert.match(text, /turn 29 /)

  const parsed = parseResponsesRequest({
    model: "gpt-6.2-sol",
    input: [{ type: "function_call_output", call_id: "c1", output: "Z".repeat(200000) }],
  })
  const serialized = parsed.inputItems[0].text.text
  assert.ok(serialized.length < 100000)
  assert.match(serialized, /truncated/)
})

test("computeHistoryCharBudget scales with the model context window", () => {
  const base = { baseInstructions: "", developerInstructions: "", dynamicTools: [] }
  const astra = computeHistoryCharBudget({ model: "gpt-6.2-astra", ...base })
  const sol = computeHistoryCharBudget({ model: "gpt-6.2-sol", ...base })
  assert.ok(astra > 0)
  assert.ok(sol > astra)
})

function makeMockCustomToolFetch() {
  const calls = []
  let attachCount = 0
  const enc = new TextEncoder()

  const fetchImpl = async (_url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : {}
    calls.push({ method: body.method, request: body.request })

    if (body.method === RPC_METHODS.PREWARM) {
      return Response.json({ thread: { id: "thread-custom-1", model: body.request.model } })
    }
    if (body.method === RPC_METHODS.ADD_USER_MESSAGE) {
      return Response.json({ turn: { id: "turn-custom-1", status: "TURN_STATUS_IN_PROGRESS" } })
    }
    if (body.method === RPC_METHODS.RESPOND_SERVER_REQUEST) {
      return Response.json({})
    }
    if (body.method === RPC_METHODS.ATTACH) {
      attachCount++
      if (attachCount === 1) {
        const stream = new ReadableStream({
          start(ctrl) {
            const frames = [
              { result: { notification: { turnStarted: { params: { threadId: "thread-custom-1", turn: { id: "turn-custom-1" } } } } } },
              {
                result: {
                  serverRequest: {
                    itemToolCall: {
                      id: { string: "custom:req:1" },
                      params: {
                        threadId: "thread-custom-1",
                        turnId: "turn-custom-1",
                        callId: "custom-call-1",
                        tool: "client_exec",
                        arguments: { input: "console.log(1)" },
                      },
                    },
                  },
                },
              },
            ]
            for (const f of frames) ctrl.enqueue(enc.encode(`${JSON.stringify(f)}\n`))
            init.signal?.addEventListener("abort", () => {
              try { ctrl.error(new DOMException("Aborted", "AbortError")) } catch {}
            })
          },
        })
        return new Response(stream, { status: 200, headers: { "Content-Type": "application/x-ndjson" } })
      }

      const frames = [
        { result: { notification: { itemAgentMessageDelta: { params: { threadId: "thread-custom-1", turnId: "turn-custom-1", itemId: "msg-2", delta: "OK" } } } } },
        { result: { notification: { turnCompleted: { params: { threadId: "thread-custom-1", turn: { id: "turn-custom-1", status: "TURN_STATUS_COMPLETED" } } } } } },
      ]
      const stream = new ReadableStream({
        start(ctrl) {
          for (const f of frames) ctrl.enqueue(enc.encode(`${JSON.stringify(f)}\n`))
          ctrl.close()
        },
      })
      return new Response(stream, { status: 200, headers: { "Content-Type": "application/x-ndjson" } })
    }
    return Response.json({})
  }
  return { fetchImpl, calls }
}

test("freeform custom tools stream custom_tool_call events and resume from custom_tool_call_output", async () => {
  const cred = { accessToken: "tok", accountId: "acct-1" }
  const { fetchImpl, calls } = makeMockCustomToolFetch()
  const mgr = new AeonChildSessionManager()
  const tools = [
    {
      type: "custom",
      name: "exec",
      description: "Run JavaScript code to orchestrate tool calls",
      format: { type: "grammar", syntax: "lark", definition: "start: /.+/" },
    },
  ]

  const req1 = parseResponsesRequest({
    model: "gpt-6.2-astra",
    instructions: "Codex instructions",
    tools,
    input: "run it",
    stream: true,
  })
  const res1 = await executeProtocolRequest(req1, cred, { fetchImpl, sessionManager: mgr, warmPool: false })
  const sse1 = await res1.text()
  assert.match(sse1, /"type":"custom_tool_call"/)
  assert.match(sse1, /event: response\.custom_tool_call_input\.done/)
  assert.match(sse1, /"input":"console\.log\(1\)"/)
  assert.match(sse1, /"name":"exec"/) // client-facing name is restored
  assert.equal(sse1.includes('"type":"function_call"'), false)
  const prewarm = calls.find((c) => c.method === RPC_METHODS.PREWARM)
  assert.equal(prewarm.request.dynamicTools.values[0].function.name, "client_exec")
  assert.equal(prewarm.request.dynamicTools.values[0].function.inputSchema.properties.input.type, "string")

  const req2 = parseResponsesRequest({
    model: "gpt-6.2-astra",
    instructions: "Codex instructions",
    tools,
    input: [{ type: "custom_tool_call_output", call_id: "custom-call-1", output: "1" }],
    stream: false,
  })
  assert.equal(req2.toolResults.length, 1)
  assert.equal(req2.toolResults[0].callId, "custom-call-1")

  const res2 = await executeProtocolRequest(req2, cred, { fetchImpl, sessionManager: mgr, warmPool: false })
  const json2 = await res2.json()
  assert.equal(json2.output_text, "OK")
  const responds = calls.filter((c) => c.method === RPC_METHODS.RESPOND_SERVER_REQUEST)
  assert.equal(responds.length, 1)
  assert.equal(responds[0].request.requestId, "custom:req:1")
  assert.equal(calls.filter((c) => c.method === RPC_METHODS.PREWARM).length, 1)
})

test("Magpie sees Codex speed tiers, credits, and site like its built-in subscription", async () => {
  // Fast is "priority" to Magpie; flex and unknown tiers are not offered; image models get none.
  assert.deepEqual(magpieServiceTiers({ serviceTiers: ["fast", "ultrafast", "flex", "priority"] }), ["priority", "ultrafast"])
  assert.deepEqual(magpieServiceTiers({ serviceTiers: ["fast"], imageOutput: true }), [])
  assert.deepEqual(magpieServiceTiers({}), [])
  // The gateway's "priority" maps back to aeon's fast tier.
  assert.equal(normalizeServiceTier("priority"), "fast")

  const hooks = await CodexAeonPlugin({ magpie: { option: () => false } })
  const models = await hooks.provider.models({ models: [{ id: "gpt-6.2-astra", name: "Codex Aeon · GPT-6.2-Astra", serviceTiers: ["fast", "ultrafast"] }] }, {})
  assert.deepEqual(models["gpt-6.2-astra"].serviceTiers, ["priority", "ultrafast"])
  assert.deepEqual(models["gpt-image-2"].serviceTiers, [])

  assert.equal(hasUsableCredits({ hasCredits: true, balance: "12.5" }), true)
  assert.equal(hasUsableCredits({ hasCredits: true, unlimited: true, balance: "0" }), true)
  assert.equal(hasUsableCredits({ hasCredits: true, balance: "0" }), false)
  assert.equal(hasUsableCredits({ hasCredits: false, balance: "50" }), false)
  assert.equal(hasUsableCredits(undefined), false)

  const cfg = {}
  await hooks.config(cfg)
  assert.equal(cfg.provider["codex-aeon"].website, "https://chatgpt.com/codex")
  const plain = {}
  await (await CodexAeonPlugin({})).config(plain)
  assert.equal(plain.provider["codex-aeon"].website, undefined)
})

test("usage windows are display-only: a used-up Codex window doesn't bench the Aeon account", () => {
  // Shape of a live ReadAccountRateLimits reply on a Pro account whose weekly
  // Codex quota is used up while Aeon turns still answer.
  const rl = {
    credits: { balance: "0", hasCredits: false, unlimited: false },
    limitId: "codex",
    planType: "PLAN_TYPE_PRO",
    primary: { resetsAt: "1797066014", usedPercent: "100", windowDurationMins: "10080" },
    rateLimitReachedType: "RATE_LIMIT_REACHED_TYPE_RATE_LIMIT_REACHED",
  }
  assert.deepEqual(magpieUsageWindows(rl), [
    { name: "7d", used: 100, resetsAt: 1797066014, span: 604800, aside: true },
  ])
  const both = magpieUsageWindows({
    primary: { usedPercent: "12", windowDurationMins: "300" },
    secondary: { usedPercent: "40", windowDurationMins: "10080", resetsAt: "1797066014" },
  })
  assert.deepEqual(both.map((w) => [w.name, w.used, w.aside, w.credits]), [["5h", 12, true, undefined], ["7d", 40, true, undefined]])
  assert.deepEqual(magpieUsageWindows(null), [])
})
