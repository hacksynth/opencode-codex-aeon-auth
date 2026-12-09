// Behaviour mirrored from openai/codex codex-rs/cloud-client: submission mode, idempotent retry,
// unary timeouts, image message limit, Attach stream recovery and explicit service tier reset.
import test from "node:test"
import assert from "node:assert/strict"
import {
  AeonChildSessionManager,
  addUserMessage,
  callAsbUnary,
  executeAeonChildStream,
  fitImagesToMessageLimit,
  listLiveModels,
} from "../lib/aeon-client.mjs"
import { ADD_USER_MESSAGE_MODE_START_IF_IDLE, RPC_METHODS } from "../lib/constants.mjs"

const cred = { accessToken: "tok", accountId: "acct" }
const enc = new TextEncoder()

const ndjson = (frames, { close = true } = {}) =>
  new Response(
    new ReadableStream({
      start(ctrl) {
        for (const f of frames) ctrl.enqueue(enc.encode(`${JSON.stringify(f)}\n`))
        if (close) ctrl.close()
      },
    }),
    { status: 200, headers: { "Content-Type": "application/x-ndjson" } },
  )

const started = (req, turnId = "turn-1") =>
  Response.json({
    turn: { id: turnId, status: "TURN_STATUS_IN_PROGRESS" },
    admissionOutcome: "ADD_USER_MESSAGE_RESPONSE_ADMISSION_OUTCOME_STARTED",
    clientUserMessageId: req.clientUserMessageId,
  })

const delta = (tid, d) => ({ result: { notification: { itemAgentMessageDelta: { params: { threadId: tid, turnId: "turn-1", itemId: "m", delta: d } } } } })
const done = (tid) => ({ result: { notification: { turnCompleted: { params: { threadId: tid, turn: { id: "turn-1", status: "TURN_STATUS_COMPLETED" } } } } } })

async function collect(gen) {
  const out = []
  for await (const ev of gen) out.push(ev)
  return out
}

test("addUserMessage asks for StartIfIdle and retries transient failures with the same id", async () => {
  const seen = []
  const fetchImpl = async (_u, init) => {
    const body = JSON.parse(init.body)
    seen.push(body.request)
    if (seen.length === 1) return Response.json({ code: 14, message: "unavailable" }, { status: 503 })
    if (seen.length === 2) throw new TypeError("fetch failed")
    return Response.json({
      turn: { id: "turn-1" },
      admissionOutcome: "ADD_USER_MESSAGE_RESPONSE_ADMISSION_OUTCOME_DUPLICATE",
      clientUserMessageId: body.request.clientUserMessageId,
    })
  }
  const res = await addUserMessage(cred, { threadId: "t", clientUserMessageId: "cum-1", input: { values: [] } }, { fetchImpl, retryDelaysMs: [1, 1] })
  assert.equal(res.turn.id, "turn-1")
  assert.equal(seen.length, 3)
  for (const r of seen) {
    assert.equal(r.mode, ADD_USER_MESSAGE_MODE_START_IF_IDLE)
    assert.equal(r.clientUserMessageId, "cum-1")
  }
})

test("addUserMessage maps a busy thread (NotIdle / steered) to HTTP 409 and does not retry 4xx", async () => {
  let n = 0
  const notIdle = async () => {
    n++
    return Response.json({ code: 9, message: "start-if-idle input was not admitted: NotIdle" }, { status: 400 })
  }
  await assert.rejects(addUserMessage(cred, { threadId: "t", clientUserMessageId: "x" }, { fetchImpl: notIdle, retryDelaysMs: [1, 1] }), (err) => {
    assert.equal(err.httpStatus, 409)
    assert.equal(err.code, "THREAD_BUSY")
    return true
  })
  assert.equal(n, 1)

  const steered = async () => Response.json({ turn: { id: "old" }, admissionOutcome: "ADD_USER_MESSAGE_RESPONSE_ADMISSION_OUTCOME_STEERED" })
  await assert.rejects(addUserMessage(cred, { threadId: "t", clientUserMessageId: "x" }, { fetchImpl: steered }), { httpStatus: 409 })
})

test("callAsbUnary is bounded by a timeout and listLiveModels caps the catalog size", async () => {
  const hang = (_u, init) =>
    new Promise((_resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")))
    })
  await assert.rejects(callAsbUnary(RPC_METHODS.READ_THREAD, {}, cred, { fetchImpl: hang, timeoutMs: 20 }), (err) => {
    assert.equal(err.httpStatus, 504)
    assert.equal(err.code, "DEADLINE_EXCEEDED")
    return true
  })

  const huge = async () => new Response(JSON.stringify({ data: { values: [{ id: "x", description: "a".repeat(1024 * 1024 + 10) }] } }))
  await assert.rejects(listLiveModels(cred, { fetchImpl: huge }), /exceeded/)
})

test("fitImagesToMessageLimit drops the oldest images first and rejects a single oversized image", () => {
  const img = (n) => ({ image: { image: { url: `data:image/png;base64,${"A".repeat(n)}` } } })
  const req = { input: { values: [{ text: { text: "hi" } }, img(600), img(600), img(600)] } }
  const { dropped } = fitImagesToMessageLimit(req, 1000)
  assert.equal(dropped, 2)
  assert.ok(req.input.values[1].text.text.includes("image omitted"))
  assert.ok(req.input.values[2].text.text.includes("image omitted"))
  assert.ok(req.input.values[3].image)

  assert.throws(() => fitImagesToMessageLimit({ input: { values: [img(5000)] } }, 1500), { httpStatus: 413 })
  // Text-only messages are not subject to the image limit.
  assert.deepEqual(fitImagesToMessageLimit({ input: { values: [{ text: { text: "x".repeat(5000) } }] } }, 1500), { dropped: 0 })
})

test("a dropped Attach stream is reopened when nothing was relayed yet", async () => {
  let attaches = 0
  const fetchImpl = async (_u, init) => {
    const body = JSON.parse(init.body)
    if (body.method === RPC_METHODS.PREWARM) return Response.json({ thread: { id: "th-r" } })
    if (body.method === RPC_METHODS.ADD_USER_MESSAGE) return started(body.request)
    if (body.method === RPC_METHODS.ATTACH) {
      attaches++
      if (attaches === 1) return ndjson([]) // ends before any output
      return ndjson([delta("th-r", "po"), delta("th-r", "ng"), done("th-r")])
    }
    return Response.json({})
  }
  const events = await collect(
    executeAeonChildStream(cred, {
      inputItems: [{ text: { text: "ping" } }],
      warmPool: false,
      sessionManager: new AeonChildSessionManager(),
      fetchImpl,
    }),
  )
  assert.equal(attaches, 2)
  assert.ok(events.some((e) => e.type === "reattached"))
  assert.equal(events.filter((e) => e.type === "text_delta").map((e) => e.delta).join(""), "pong")
  assert.equal(events.at(-1).type, "turn_completed")
})

test("a stream that drops after output fails with 502 and interrupts the turn instead of faking success", async () => {
  const methods = []
  const fetchImpl = async (_u, init) => {
    const body = JSON.parse(init.body)
    methods.push(body.method)
    if (body.method === RPC_METHODS.PREWARM) return Response.json({ thread: { id: "th-d" } })
    if (body.method === RPC_METHODS.ADD_USER_MESSAGE) return started(body.request)
    if (body.method === RPC_METHODS.ATTACH) return ndjson([delta("th-d", "partial")])
    return Response.json({})
  }
  await assert.rejects(
    collect(
      executeAeonChildStream(cred, {
        inputItems: [{ text: { text: "ping" } }],
        warmPool: false,
        sessionManager: new AeonChildSessionManager(),
        fetchImpl,
      }),
    ),
    (err) => {
      assert.equal(err.httpStatus, 502)
      assert.equal(err.code, "STREAM_LOST")
      return true
    },
  )
  await new Promise((r) => setTimeout(r, 10))
  assert.ok(methods.includes(RPC_METHODS.INTERRUPT_TURN))
  assert.equal(methods.filter((m) => m === RPC_METHODS.ATTACH).length, 1)
})

test("a reused thread with no requested tier clears the tier explicitly", async () => {
  const adds = []
  const fetchImpl = async (_u, init) => {
    const body = JSON.parse(init.body)
    if (body.method === RPC_METHODS.ADD_USER_MESSAGE) {
      adds.push(body.request)
      return started(body.request)
    }
    if (body.method === RPC_METHODS.ATTACH) return ndjson([delta(body.request.threadId, "ok"), done(body.request.threadId)])
    return Response.json({})
  }
  await collect(
    executeAeonChildStream(cred, {
      threadId: "th-existing",
      inputItems: [{ text: { text: "hi" } }],
      sessionManager: new AeonChildSessionManager(),
      fetchImpl,
    }),
  )
  await collect(
    executeAeonChildStream(cred, {
      threadId: "th-existing",
      serviceTier: "fast",
      inputItems: [{ text: { text: "hi" } }],
      sessionManager: new AeonChildSessionManager(),
      fetchImpl,
    }),
  )
  assert.deepEqual(adds[0].serviceTier, { null: {} })
  assert.equal(adds[1].serviceTier.string, "fast")
})
