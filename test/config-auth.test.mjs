import test from "node:test"
import assert from "node:assert/strict"
import os from "node:os"
import path from "node:path"
import fs from "node:fs"
import { normalizeEffort, normalizeServiceTier, stripProviderPrefix } from "../lib/constants.mjs"
import { decodeJwtPayload, extractTokenMeta, parseCodexAuthText, readMagpieCodexAuth, refreshOAuthToken, resolveUpstreamCredential } from "../lib/auth.mjs"
import { buildAsbHeaders } from "../lib/aeon/rpc.mjs"
import { makeFakeJwt } from "./helpers.mjs"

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

test("resolveUpstreamCredential sends the upstream account id, not Magpie's display label", async () => {
  const exp = Math.floor(Date.now() / 1000) + 3600
  const jwt = makeFakeJwt({
    exp,
    "https://api.openai.com/auth": { chatgpt_account_id: "acct-upstream" },
  })
  const resolved = await resolveUpstreamCredential(
    {
      type: "oauth",
      access: jwt,
      refresh: "",
      expires: exp * 1000,
      accountId: "person@example.com",
      metadata: { accountId: "acct-upstream", email: "person@example.com", source: "import" },
    },
    { allowLocalFallback: false },
  )
  assert.equal(resolved.accountId, "acct-upstream")
  assert.equal(buildAsbHeaders(resolved)["ChatGPT-Account-Id"], "acct-upstream")

  // The access token's claim is also authoritative when a record predates metadata.accountId.
  const fromClaimsOnly = await resolveUpstreamCredential(
    {
      type: "oauth",
      access: jwt,
      refresh: "",
      expires: exp * 1000,
      accountId: "person@example.com",
      metadata: { source: "import" },
    },
    { allowLocalFallback: false },
  )
  assert.equal(fromClaimsOnly.accountId, "acct-upstream")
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
