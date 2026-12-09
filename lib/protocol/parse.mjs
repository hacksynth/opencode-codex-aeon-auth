// Request parsing: OpenAI Responses, Chat Completions and Anthropic Messages into one request shape.
import {
  MAX_TOOL_OUTPUT_CHARS,
  normalizeEffort,
  normalizeServiceTier,
  resolveUpstreamModel,
  stripProviderPrefix,
} from "../constants.mjs"
import { truncateTextHeadTail } from "../aeon/tool-calls.mjs"
import { computeConfigFingerprint, computeHistoryCharBudget, computeTurnChainInfo, extractTextAndImages, extractToolOutputText, formatConversationToInput, splitInstructions } from "./conversation.mjs"
import { normalizeDynamicTools } from "./tools.mjs"

function resolveRequestServiceTier(body, defaults = {}) {
  const fallback = normalizeServiceTier(defaults.defaultServiceTier, null)
  const explicit = body?.service_tier !== undefined
    ? body.service_tier
    : body?.serviceTier !== undefined
      ? body.serviceTier
      : body?.speed !== undefined
        ? body.speed
        : defaults.headerServiceTier
  return normalizeServiceTier(explicit, fallback)
}

export function parseResponsesRequest(body, defaults = {}) {
  const model = stripProviderPrefix(body?.model || defaults.model || "gpt-6.2-sol")
  const upstreamModel = resolveUpstreamModel(model)
  const effort = normalizeEffort(
    body?.reasoning?.effort || body?.reasoning_effort || body?.effort,
    defaults.defaultEffort || "medium",
  )
  const serviceTier = resolveRequestServiceTier(body, defaults)
  const stream = body?.stream === true
  const previousResponseId = typeof body?.previous_response_id === "string" ? body.previous_response_id.trim() : ""

  const { dynamicTools, toolChoiceHint, toolRenameHint, customToolNames, toolNameMap, toolAliasMap, toolMetaMap } =
    normalizeDynamicTools(body?.tools, body?.tool_choice)
  // History names must match the renamed dynamic tools, or the model will
  // replay a reserved name and hit the backend's built-in tool again.
  const aliasNamespace = (namespace) => toolAliasMap.get(`ns::${namespace}`) || namespace
  const aliasName = (name, namespace = "") => {
    const target = String(name || "")
    const ns = String(namespace || "")
    return (ns && toolAliasMap.get(`${ns}::${target}`)) || toolAliasMap.get(target) || target
  }
  const aliasQualified = (name, namespace) => {
    const ns = String(namespace || "")
    const target = aliasName(name, ns)
    if (!ns) return target
    const wireNs = aliasNamespace(ns)
    return wireNs === ns && target === String(name || "") ? target : `${wireNs}.${target}`
  }
  const sysParts = []
  const devParts = []
  if (typeof body?.instructions === "string" && body.instructions.trim()) {
    sysParts.push(body.instructions.trim())
  }

  const turns = []
  const toolResults = []
  const input = body?.input
  if (typeof input === "string") {
    turns.push({ role: "user", text: input, images: [] })
  } else if (Array.isArray(input)) {
    for (const item of input) {
      if (!item) continue
      if (typeof item === "string") {
        turns.push({ role: "user", text: item, images: [] })
        continue
      }
      if (item.type === "function_call") {
        turns.push({ role: "assistant", text: `[Function Call ${aliasQualified(item.name, item.namespace)}]: ${item.arguments || "{}"}`, images: [] })
        continue
      }
      if (item.type === "function_call_output") {
        turns.push({ role: "tool", text: `[Function Output ${item.call_id || ""}]: ${extractToolOutputText(item.output ?? "")}`, images: [] })
        continue
      }
      if (item.type === "custom_tool_call") {
        const input = typeof item.input === "string" ? item.input : JSON.stringify(item.input ?? "")
        turns.push({ role: "assistant", text: `[Custom Tool Call ${aliasQualified(item.name, item.namespace)}]: ${extractToolOutputText(input)}`, images: [] })
        continue
      }
      if (item.type === "custom_tool_call_output") {
        turns.push({ role: "tool", text: `[Custom Tool Output ${item.call_id || ""}]: ${extractToolOutputText(item.output ?? "")}`, images: [] })
        continue
      }
      if (item.type === "image_generation_call") {
        // Do not replay megabytes of base64 on later turns; keep a lightweight marker.
        turns.push({ role: "assistant", text: `[Generated image${item.id ? ` ${item.id}` : ""}]`, images: [] })
        continue
      }
      if (item.type === "reasoning" || item.type === "item_reference") {
        continue
      }
      if (item.type === "input_text" && typeof item.text === "string") {
        turns.push({ role: "user", text: item.text, images: [] })
        continue
      }
      if (!item.role && item.type && item.type !== "message") {
        continue
      }
      const role = String(item.role || "user").toLowerCase()
      const { text, images } = extractTextAndImages(item.content, aliasName)
      if (role === "system") {
        if (text.trim()) sysParts.push(text.trim())
      } else if (role === "developer") {
        if (text.trim()) devParts.push(text.trim())
      } else {
        turns.push({ role, text, images })
      }
    }
    // Extract contiguous trailing tool output items for live RespondServerRequest continuation.
    for (let i = input.length - 1; i >= 0; i--) {
      const item = input[i]
      if (item && typeof item === "object" && (item.type === "function_call_output" || item.type === "custom_tool_call_output")) {
        toolResults.unshift({
          callId: String(item.call_id || ""),
          content: item.output ?? "",
          isError: false,
        })
      } else {
        break
      }
    }
  }

  const { baseInstructions, developerInstructions } = splitInstructions(
    sysParts,
    devParts,
    dynamicTools.length > 0,
    toolChoiceHint,
    toolRenameHint,
  )

  const outputSchema =
    body?.text?.format?.type === "json_schema" && body.text.format.schema && typeof body.text.format.schema === "object"
      ? body.text.format.schema
      : undefined

  const configFingerprint = computeConfigFingerprint({
    model,
    serviceTier,
    baseInstructions,
    developerInstructions,
    dynamicTools,
  })
  const chainInfo = computeTurnChainInfo({
    turns,
    configFingerprint,
    hasTrailingToolResults: toolResults.length > 0,
  })
  const historyMaxChars = computeHistoryCharBudget({
    model,
    baseInstructions,
    developerInstructions,
    dynamicTools,
  })

  return {
    protocol: "responses",
    model,
    upstreamModel,
    effort,
    serviceTier,
    stream,
    previousResponseId,
    baseInstructions,
    developerInstructions,
    dynamicTools,
    customToolNames,
    toolNameMap,
    toolAliasMap,
    toolMetaMap,
    toolResults,
    inputItems: formatConversationToInput(turns, { maxChars: historyMaxChars }),
    conversationPrefixHash: previousResponseId ? null : chainInfo.conversationPrefixHash,
    latestInputItems: previousResponseId ? null : chainInfo.latestInputItems,
    configFingerprint,
    filteredTurns: chainInfo.filteredTurns,
    outputSchema,
    reasoningSummary:
      body?.reasoning?.summary === "none" ? false : (defaults.reasoningSummary ?? true),
    includeUsage: true,
  }
}

export function parseChatRequest(body, defaults = {}) {
  const model = stripProviderPrefix(body?.model || defaults.model || "gpt-6.2-sol")
  const upstreamModel = resolveUpstreamModel(model)
  const effort = normalizeEffort(
    body?.reasoning_effort || body?.reasoning?.effort || body?.effort,
    defaults.defaultEffort || "medium",
  )
  const serviceTier = resolveRequestServiceTier(body, defaults)
  const stream = body?.stream === true
  const includeUsage = body?.stream_options?.include_usage !== false

  const { dynamicTools, toolChoiceHint, toolRenameHint, customToolNames, toolNameMap, toolAliasMap, toolMetaMap } =
    normalizeDynamicTools(body?.tools, body?.tool_choice)
  const aliasName = (name) => toolAliasMap.get(String(name || "")) || name
  const sysParts = []
  const devParts = []
  const turns = []
  const toolResults = []
  const messages = Array.isArray(body?.messages) ? body.messages : []
  for (const msg of messages) {
    if (!msg) continue
    const role = String(msg.role || "user").toLowerCase()
    const { text, images } = extractTextAndImages(msg.content, aliasName)
    if (role === "system") {
      if (text.trim()) sysParts.push(text.trim())
    } else if (role === "developer") {
      if (text.trim()) devParts.push(text.trim())
    } else if (role === "tool") {
      turns.push({
        role: "tool",
        text: `[Tool ${aliasName(msg.name || msg.tool_call_id || "")}]: ${truncateTextHeadTail(text, MAX_TOOL_OUTPUT_CHARS)}`,
        images,
      })
    } else {
      let combined = text
      if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
        const calls = msg.tool_calls.map((c) => `[Tool Call ${aliasName(c.function?.name)}]: ${c.function?.arguments || "{}"}`).join("\n")
        combined = combined ? `${combined}\n${calls}` : calls
      }
      turns.push({ role, text: combined, images })
    }
  }

  // Extract contiguous trailing role="tool" messages for live RespondServerRequest continuation.
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]
    if (msg && String(msg.role || "").toLowerCase() === "tool") {
      toolResults.unshift({
        callId: String(msg.tool_call_id || ""),
        content: msg.content ?? "",
        isError: false,
      })
    } else {
      break
    }
  }

  let { baseInstructions, developerInstructions } = splitInstructions(
    sysParts,
    devParts,
    dynamicTools.length > 0,
    toolChoiceHint,
    toolRenameHint,
  )

  // Magpie's /v1/images/generations pipeline turns an image request into a
  // Chat Completions call with `modalities: ["image", ...]` and the raw prompt
  // as the latest user message. The backend draws natively, but only when it
  // is actually told to; a bare prompt would come back as prose.
  const wantsImage =
    Array.isArray(body?.modalities) && body.modalities.some((m) => String(m).toLowerCase().includes("image"))
  if (wantsImage) {
    const imageInstructions =
      "This request must produce an image. Call the platform's built-in image generation tool now, " +
      "using the user's prompt verbatim — do not rewrite, expand, translate, or embellish it. " +
      "Do not answer with a description, do not use exec or the code interpreter, and do not write code that calls an image tool."
    baseInstructions = baseInstructions ? `${baseInstructions}\n\n${imageInstructions}` : imageInstructions
    for (let i = turns.length - 1; i >= 0; i--) {
      if (turns[i].role === "user" && String(turns[i].text || "").trim()) {
        turns[i] = { ...turns[i], text: `Generate an image: ${turns[i].text}` }
        break
      }
    }
  }

  const outputSchema =
    body?.response_format?.type === "json_schema" && body.response_format.json_schema?.schema
      ? body.response_format.json_schema.schema
      : undefined

  const configFingerprint = computeConfigFingerprint({
    model,
    serviceTier,
    baseInstructions,
    developerInstructions,
    dynamicTools,
  })
  const chainInfo = computeTurnChainInfo({
    turns,
    configFingerprint,
    hasTrailingToolResults: toolResults.length > 0,
  })
  const historyMaxChars = computeHistoryCharBudget({
    model,
    baseInstructions,
    developerInstructions,
    dynamicTools,
  })

  return {
    protocol: "chat",
    model,
    upstreamModel,
    effort,
    serviceTier,
    stream,
    previousResponseId: "",
    baseInstructions,
    developerInstructions,
    dynamicTools,
    customToolNames,
    toolNameMap,
    toolAliasMap,
    toolMetaMap,
    toolResults,
    inputItems: formatConversationToInput(turns, { maxChars: historyMaxChars }),
    conversationPrefixHash: chainInfo.conversationPrefixHash,
    latestInputItems: chainInfo.latestInputItems,
    configFingerprint,
    filteredTurns: chainInfo.filteredTurns,
    outputSchema,
    reasoningSummary: defaults.reasoningSummary ?? true,
    includeUsage,
  }
}

export function parseAnthropicRequest(body, defaults = {}) {
  const model = stripProviderPrefix(body?.model || defaults.model || "gpt-6.2-sol")
  const upstreamModel = resolveUpstreamModel(model)
  let effort = normalizeEffort(defaults.defaultEffort, "medium")
  if (body?.output_config?.effort) {
    effort = normalizeEffort(body.output_config.effort, effort)
  } else if (body?.thinking?.type === "disabled") {
    effort = "low"
  } else if (body?.thinking?.type === "enabled") {
    if (effort === "low" || effort === "medium") {
      effort = "high"
    }
  } else if (body?.effort) {
    effort = normalizeEffort(body.effort, effort)
  }
  const serviceTier = resolveRequestServiceTier(body, defaults)
  const stream = body?.stream === true

  const { dynamicTools, toolChoiceHint, toolRenameHint, customToolNames, toolNameMap, toolAliasMap, toolMetaMap } =
    normalizeDynamicTools(body?.tools, body?.tool_choice)
  const aliasName = (name) => toolAliasMap.get(String(name || "")) || name
  const sysParts = []
  if (typeof body?.system === "string" && body.system.trim()) {
    sysParts.push(body.system.trim())
  } else if (Array.isArray(body?.system)) {
    const sys = extractTextAndImages(body.system).text.trim()
    if (sys) sysParts.push(sys)
  }

  const turns = []
  const toolResults = []
  const messages = Array.isArray(body?.messages) ? body.messages : []
  for (const msg of messages) {
    if (!msg) continue
    const role = String(msg.role || "user").toLowerCase()
    const { text, images } = extractTextAndImages(msg.content, aliasName)
    turns.push({ role, text, images })
  }

  // Extract tool_result blocks from the final user message for live RespondServerRequest continuation.
  const lastMsg = messages[messages.length - 1]
  if (lastMsg && String(lastMsg.role || "").toLowerCase() === "user" && Array.isArray(lastMsg.content)) {
    const trailingNotes = []
    for (const block of lastMsg.content) {
      if (block?.type === "tool_result") {
        toolResults.push({
          callId: String(block.tool_use_id || ""),
          content: block.content ?? "",
          isError: block.is_error === true,
        })
      } else if (block?.type === "text" && typeof block.text === "string" && block.text.trim()) {
        trailingNotes.push(block.text.trim())
      }
    }
    if (toolResults.length > 0 && trailingNotes.length > 0) {
      const lastRes = toolResults[toolResults.length - 1]
      const suffix = `\n\n${trailingNotes.join("\n")}`
      if (typeof lastRes.content === "string") lastRes.content += suffix
      else if (Array.isArray(lastRes.content)) lastRes.content = [...lastRes.content, { type: "text", text: suffix }]
      else lastRes.content = `${JSON.stringify(lastRes.content ?? "")}${suffix}`
    }
  }

  const { baseInstructions, developerInstructions } = splitInstructions(
    sysParts,
    [],
    dynamicTools.length > 0,
    toolChoiceHint,
    toolRenameHint,
  )

  const configFingerprint = computeConfigFingerprint({
    model,
    serviceTier,
    baseInstructions,
    developerInstructions,
    dynamicTools,
  })
  const chainInfo = computeTurnChainInfo({
    turns,
    configFingerprint,
    hasTrailingToolResults: toolResults.length > 0,
  })
  const historyMaxChars = computeHistoryCharBudget({
    model,
    baseInstructions,
    developerInstructions,
    dynamicTools,
  })

  return {
    protocol: "anthropic",
    model,
    upstreamModel,
    effort,
    serviceTier,
    stream,
    previousResponseId: "",
    baseInstructions,
    developerInstructions,
    dynamicTools,
    customToolNames,
    toolNameMap,
    toolAliasMap,
    toolMetaMap,
    toolResults,
    inputItems: formatConversationToInput(turns, { maxChars: historyMaxChars }),
    conversationPrefixHash: chainInfo.conversationPrefixHash,
    latestInputItems: chainInfo.latestInputItems,
    configFingerprint,
    filteredTurns: chainInfo.filteredTurns,
    outputSchema: undefined,
    reasoningSummary: defaults.reasoningSummary ?? true,
    includeUsage: true,
  }
}
