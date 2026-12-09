import test from "node:test"
import assert from "node:assert/strict"
import { AeonChildSessionManager, iterNdjsonEnvelopes } from "../lib/aeon-client.mjs"
import { makeMockAsbFetch } from "./helpers.mjs"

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
