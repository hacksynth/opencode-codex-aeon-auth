import test from "node:test"
import assert from "node:assert/strict"
import { parseChatRequest, executeProtocolRequest } from "../lib/translator.mjs"
import { AeonChildSessionManager, executeAeonChildStream, iterNdjsonEnvelopes } from "../lib/aeon-client.mjs"
import { RPC_METHODS } from "../lib/constants.mjs"

test("a paused client stops Attach consumption and cancellation closes its body", async () => {
  let pulls = 0, cancelled = false
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body)
    if (body.method === RPC_METHODS.PREWARM) return Response.json({ thread: { id: "memory-test" } })
    if (body.method === RPC_METHODS.ADD_USER_MESSAGE) return Response.json({ turn: { id: "turn-1" } })
    if (body.method !== RPC_METHODS.ATTACH) return Response.json({})
    return new Response(new ReadableStream({
      pull(controller) {
        pulls++
        if (pulls > 1000) return controller.close()
        const frame = { result: { notification: { itemAgentMessageDelta: { params: { threadId: "memory-test", turnId: "turn-1", itemId: "msg-1", delta: "x" } } } } }
        controller.enqueue(new TextEncoder().encode(JSON.stringify(frame) + "\n"))
      },
      cancel() { cancelled = true },
    }, { highWaterMark: 0 }), { headers: { "content-type": "application/x-ndjson" } })
  }
  const response = await executeProtocolRequest(parseChatRequest({ model: "gpt-6.2-sol", stream: true, messages: [{ role: "user", content: "hello" }] }),
    { accessToken: "fake" }, { fetchImpl, sessionManager: new AeonChildSessionManager(), warmPool: false, preCommitTimeoutMs: 0 })
  await new Promise(resolve => setTimeout(resolve, 30))
  const stalled = pulls
  await response.body.cancel()
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.ok(stalled <= 3, `consumed ${stalled} Attach chunks while client paused`)
  assert.equal(cancelled, true)
})

test("leaving the NDJSON iterator early cancels and unlocks the source", async () => {
  let cancelled = false
  const source = new ReadableStream({
    pull(controller) { controller.enqueue(new TextEncoder().encode('{}\n')) },
    cancel() { cancelled = true },
  })
  for await (const frame of iterNdjsonEnvelopes(source)) { assert.deepEqual(frame, {}); break }
  assert.equal(cancelled, true)
  assert.equal(source.locked, false)
})

test("returning before Attach iteration cancels its unread response", async () => {
  let cancelled = false
  const source = new ReadableStream({ cancel() { cancelled = true } }, { highWaterMark: 0 })
  const fetchImpl = async (_url, init) => {
    const { method } = JSON.parse(init.body)
    if (method === RPC_METHODS.PREWARM) return Response.json({ thread: { id: "unread-test" } })
    if (method === RPC_METHODS.ADD_USER_MESSAGE) return Response.json({ turn: { id: "turn-1" } })
    if (method === RPC_METHODS.ATTACH) return new Response(source, { headers: { "content-type": "application/x-ndjson" } })
    return Response.json({})
  }
  const iterator = executeAeonChildStream({ accessToken: "fake" }, {
    fetchImpl, inputItems: [{ text: "hello" }], warmPool: false, sessionManager: new AeonChildSessionManager(),
  })
  assert.equal((await iterator.next()).value.type, "thread_ready")
  await iterator.return()
  assert.equal(cancelled, true)
  assert.equal(source.locked, false)
})
