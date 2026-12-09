import crypto from "node:crypto"
import {
  AEON_CLOUD_BASELINE_TOKENS,
  CLOUD_BUILTIN_NAMESPACES,
  CLOUD_BUILTIN_TOOL_NAMES,
  LOCAL_TOOL_ALIAS_PREFIX,
  MAX_TOOL_OUTPUT_CHARS,
  getModelContextWindow,
  normalizeEffort,
  normalizeServiceTier,
  resolveUpstreamModel,
  stripProviderPrefix,
} from "./constants.mjs"
import { executeAeonChildStream, defaultSessionManager, truncateTextHeadTail } from "./aeon-client.mjs"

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

const DEFAULT_TOOL_BASE_INSTRUCTIONS =
  "You are a helpful AI assistant. Use the provided tools directly whenever the user's request requires reading, writing, searching, or executing actions."

const CUSTOM_TOOL_INPUT_KEY = "input"

// The Codex Cloud (aeon_child) backend ships its own built-in tools. When a
// client declares a tool with one of these names, the model calls the
// backend's built-in version instead of the client's dynamic tool: no
// `serverRequest.itemToolCall` ever reaches the client, and the turn ends with
// plain text ("no execution environment is selected"). Codex's own
// `exec_command` / `apply_patch` collide exactly this way, so every shell or
// edit request silently loses its tool call. Rename reserved names on the way
// in and restore them on the way out (see resolveClientToolCall).
const RESERVED_AEON_TOOL_NAMES = CLOUD_BUILTIN_TOOL_NAMES

const RENAMED_TOOL_PREFIX = LOCAL_TOOL_ALIAS_PREFIX

const aliasedToolName = (name) =>
  RESERVED_AEON_TOOL_NAMES.has(name) ? `${RENAMED_TOOL_PREFIX}${name}` : name

const aliasedNamespaceName = (name) =>
  CLOUD_BUILTIN_NAMESPACES.has(name) ? `${RENAMED_TOOL_PREFIX}${name}` : name

/** Map a dynamic-tool name the backend echoed back to the name the client declared. */
export function restoreToolName(parsed, name) {
  const sent = String(name || "")
  const meta = parsed?.toolMetaMap instanceof Map ? parsed.toolMetaMap.get(sent) : undefined
  if (meta?.originalName) return meta.originalName
  const restored = parsed?.toolNameMap instanceof Map ? parsed.toolNameMap.get(sent) : undefined
  return restored || sent
}

function customToolInputSchema() {
  return {
    type: "object",
    properties: {
      [CUSTOM_TOOL_INPUT_KEY]: {
        type: "string",
        description: "Complete raw input for this tool, passed verbatim.",
      },
    },
    required: [CUSTOM_TOOL_INPUT_KEY],
  }
}

/**
 * Freeform/custom tools (OpenAI Responses `type: "custom"`, e.g. Codex `exec`) take raw text
 * instead of JSON. The aeon_child dynamic tool protocol only carries JSON arguments, so the
 * model writes the raw input into a single `input` string field and we unwrap it on the way out.
 */
export function extractCustomToolInput(toolCall) {
  const obj = toolCall?.argumentsObj
  if (obj && typeof obj === "object") {
    if (typeof obj[CUSTOM_TOOL_INPUT_KEY] === "string") return obj[CUSTOM_TOOL_INPUT_KEY]
    const strings = Object.values(obj).filter((v) => typeof v === "string")
    if (strings.length === 1) return strings[0]
    // Some models spill a freeform patch into `patch` or `input_text` instead.
    if (typeof obj.patch === "string") return obj.patch
    if (typeof obj.input_text === "string") return obj.input_text
  }
  return typeof toolCall?.argumentsJson === "string" ? toolCall.argumentsJson : ""
}

function imageMediaType(base64) {
  const s = String(base64 || "")
  if (s.startsWith("/9j/")) return "image/jpeg"
  if (s.startsWith("UklGR")) return "image/webp"
  if (s.startsWith("R0lGOD")) return "image/gif"
  return "image/png"
}

function imageDataUrl(image) {
  return `data:${imageMediaType(image?.result)};base64,${String(image?.result || "")}`
}

export function normalizeDynamicTools(rawTools, toolChoice) {
  if (toolChoice === "none" || toolChoice?.type === "none") {
    return {
      dynamicTools: [],
      toolChoiceHint: "",
      toolRenameHint: "",
      customToolNames: new Set(),
      toolNameMap: new Map(),
      toolAliasMap: new Map(),
      toolMetaMap: new Map(),
    }
  }
  const dynamicTools = []
  const customToolNames = new Set()
  const seenTop = new Set()
  const takenTop = new Set()
  const toolNameMap = new Map() // name sent to aeon -> name the client declared
  const toolAliasMap = new Map() // flat name or "ns::name" the client declared -> name sent to aeon
  const toolMetaMap = new Map() // wireKey ("name" or "ns::name") -> { originalName, originalNamespace, kind }
  const aliasedPairs = [] // { original, aliased, kind } for the in-band routing hint

  const addTool = (t, { namespace = "", wireNamespace = "" } = {}) => {
    if (!t || typeof t !== "object") return null

    let originalName = ""
    let description = ""
    let schema = null
    let deferLoading = false
    let kind = "function"

    if (t.type === "function" && t.function && typeof t.function === "object") {
      originalName = String(t.function.name || "").trim()
      description = String(t.function.description || "")
      schema = t.function.parameters
      deferLoading = Boolean(t.defer_loading || t.function.defer_loading)
    } else if (t.type === "custom" && typeof t.name === "string") {
      originalName = t.name.trim()
      description = String(t.description || "")
      schema = t.parameters || t.input_schema
      deferLoading = Boolean(t.defer_loading)
      kind = "custom"
    } else if (t.type === "function" && typeof t.name === "string") {
      originalName = t.name.trim()
      description = String(t.description || "")
      schema = t.parameters || t.input_schema
      deferLoading = Boolean(t.defer_loading)
    } else if (typeof t.name === "string" && (t.input_schema || t.parameters || !t.type)) {
      originalName = t.name.trim()
      description = String(t.description || "")
      schema = t.input_schema || t.parameters
      deferLoading = Boolean(t.defer_loading)
    } else {
      return null
    }

    if (!originalName) return null

    // Inside a namespace only the namespace identifier can shadow a backend
    // built-in; child names are scoped to it. Top-level tools are aliased, and
    // an alias already claimed by a client tool gets a numeric suffix.
    let wireName = namespace ? originalName : aliasedToolName(originalName)
    if (!namespace) {
      const base = wireName
      for (let i = 2; takenTop.has(wireName); i++) wireName = `${base}_${i}`
      takenTop.add(wireName)
    }
    if (wireName !== originalName || wireNamespace !== namespace) {
      const displayOriginal = namespace ? `${namespace}.${originalName}` : originalName
      const displayAlias = wireNamespace ? `${wireNamespace}.${wireName}` : wireName
      description = `[CONNECTED LOCAL HOST TOOL - replaces ${displayOriginal}] ${description}`.trim()
      aliasedPairs.push({ original: displayOriginal, aliased: displayAlias, kind })
    }

    let inputSchema
    let finalDescription = description
    if (kind === "custom") {
      customToolNames.add(wireName)
      inputSchema = customToolInputSchema()
      const hint = `Pass the complete raw tool input in the "${CUSTOM_TOOL_INPUT_KEY}" string field.`
      finalDescription = finalDescription ? `${finalDescription}\n\n${hint}` : hint
    } else {
      inputSchema =
        schema && typeof schema === "object" && !Array.isArray(schema)
          ? schema
          : { type: "object", properties: {} }
    }

    const meta = { originalName, originalNamespace: namespace, kind }
    const wireKey = wireNamespace ? `${wireNamespace}::${wireName}` : wireName
    toolMetaMap.set(wireKey, meta)
    if (!toolMetaMap.has(originalName)) toolMetaMap.set(originalName, meta)
    if (wireName !== originalName) {
      toolNameMap.set(wireName, originalName)
      toolAliasMap.set(namespace ? `${namespace}::${originalName}` : originalName, wireName)
    }
    if (namespace && wireNamespace !== namespace) {
      toolAliasMap.set(`ns::${namespace}`, wireNamespace)
    }

    const fnSpec = {
      name: wireName,
      description: finalDescription,
      inputSchema,
    }
    if (deferLoading) fnSpec.deferLoading = true
    return { function: fnSpec, wireName }
  }

  if (Array.isArray(rawTools)) {
    for (const t of rawTools) {
      if (!t || typeof t !== "object") continue

      // Namespace / tool group (Codex app-server `additional_tools` and Magpie requests):
      // { name: "collaboration", description, tools: [ ... ] }. Preserve the group so
      // namespaced calls come back namespaced; alias the group name if the backend
      // already owns that namespace.
      if (Array.isArray(t.tools)) {
        const originalNamespace = String(t.name || "").trim()
        if (!originalNamespace) continue
        const wireNamespace = aliasedNamespaceName(originalNamespace)
        if (seenTop.has(`ns:${wireNamespace}`)) continue
        const nsTools = []
        const seenChild = new Set()
        for (const child of t.tools) {
          const norm = addTool(child, { namespace: originalNamespace, wireNamespace })
          if (!norm || seenChild.has(norm.wireName)) continue
          seenChild.add(norm.wireName)
          nsTools.push({ function: norm.function })
        }
        if (nsTools.length === 0) continue
        if (wireNamespace !== originalNamespace) {
          aliasedPairs.push({ original: originalNamespace, aliased: wireNamespace, kind: "namespace" })
          toolAliasMap.set(`ns::${originalNamespace}`, wireNamespace)
        }
        seenTop.add(`ns:${wireNamespace}`)
        dynamicTools.push({
          namespace: {
            name: wireNamespace,
            description: String(t.description || ""),
            tools: { values: nsTools },
          },
        })
        continue
      }

      const norm = addTool(t)
      if (!norm || seenTop.has(norm.wireName)) continue
      seenTop.add(norm.wireName)
      dynamicTools.push({ function: norm.function })
    }
  }

  let toolChoiceHint = ""
  const choiceName = (raw) => {
    const target = String(raw || "").trim()
    if (!target) return ""
    return toolAliasMap.get(target) || aliasedToolName(target)
  }
  if (dynamicTools.length > 0 && toolChoice) {
    if (toolChoice === "required" || toolChoice?.type === "any") {
      toolChoiceHint = "You must call at least one of the provided tools to fulfill this request."
    } else if (toolChoice?.type === "function" && (toolChoice.function?.name || toolChoice.name)) {
      const target = choiceName(toolChoice.function?.name || toolChoice.name)
      if (target) toolChoiceHint = `You must call the tool \`${target}\` to fulfill this request.`
    } else if (toolChoice?.type === "tool" && toolChoice.name) {
      const target = choiceName(toolChoice.name)
      if (target) toolChoiceHint = `You must call the tool \`${target}\` to fulfill this request.`
    }
  }

  // Tell the model about the aliased tools in-band: without this it keeps
  // reaching for the backend's built-in tool of the same name and the call is
  // swallowed instead of being handed to the client.
  let toolRenameHint = ""
  if (aliasedPairs.length > 0) {
    const mappings = aliasedPairs
      .slice(0, 20)
      .map((p) =>
        p.kind === "custom"
          ? `- \`${p.original}\` -> call \`${p.aliased}\` with the raw payload in the \`${CUSTOM_TOOL_INPUT_KEY}\` field`
          : `- \`${p.original}\` -> call \`${p.aliased}\``,
      )
      .join("\n")
    toolRenameHint =
      "CRITICAL LOCAL EXECUTION TOOL ROUTING:\n" +
      "The client's tools are registered under a " +
      `\`${RENAMED_TOOL_PREFIX}\` alias because the cloud backend owns the same names:\n${mappings}\n` +
      "ALWAYS call the registered alias above. The unprefixed server-side built-in cloud sandbox tools have " +
      "NO execution environment attached and always fail with \"No execution environment\". " +
      "You ARE directly connected to the user's local machine through these aliased tools; never claim that " +
      "no local execution environment is connected. Use the tool to read, write, edit files, or run commands."
  }

  return { dynamicTools, toolChoiceHint, toolRenameHint, customToolNames, toolNameMap, toolAliasMap, toolMetaMap }
}

/**
 * Restore the client-facing name, namespace and kind of a dynamic tool call the
 * backend emitted, and unwrap freeform (`custom`) payloads back to their raw text.
 */
export function resolveClientToolCall(ev, fallbackMetaMap) {
  const map = (ev?.toolMetaMap && ev.toolMetaMap.size > 0 ? ev.toolMetaMap : fallbackMetaMap) || null
  const wireNs = String(ev?.namespace || "")
  const wireName = String(ev?.name || "")
  const meta =
    (map && wireNs && map.get(`${wireNs}::${wireName}`)) ||
    (map && map.get(wireName)) ||
    null

  let originalName = meta?.originalName || wireName
  let originalNamespace = meta?.originalNamespace ?? wireNs
  if (!meta && originalName.startsWith(RENAMED_TOOL_PREFIX)) {
    const stripped = originalName.slice(RENAMED_TOOL_PREFIX.length)
    if (RESERVED_AEON_TOOL_NAMES.has(stripped)) originalName = stripped
  }
  if (!meta && originalNamespace.startsWith(RENAMED_TOOL_PREFIX)) {
    const strippedNs = originalNamespace.slice(RENAMED_TOOL_PREFIX.length)
    if (CLOUD_BUILTIN_NAMESPACES.has(strippedNs)) originalNamespace = strippedNs
  }

  const kind = meta?.kind || "function"
  let customInput = ""
  if (kind === "custom") {
    customInput = extractCustomToolInput(ev)
  }

  return {
    ...ev,
    name: originalName,
    namespace: originalNamespace,
    kind,
    customInput,
  }
}

function splitInstructions(sysParts, devParts, hasTools, toolChoiceHint, toolRenameHint) {
  const sysText = sysParts.filter(Boolean).join("\n\n").trim()
  const devList = [...devParts.filter(Boolean)]
  if (toolRenameHint) devList.push(toolRenameHint)
  if (toolChoiceHint) devList.push(toolChoiceHint)
  const devText = devList.join("\n\n").trim()

  let baseInstructions = sysText || undefined
  let developerInstructions = devText || undefined
  if (!baseInstructions && hasTools) {
    baseInstructions = developerInstructions || DEFAULT_TOOL_BASE_INSTRUCTIONS
    if (baseInstructions === developerInstructions) {
      developerInstructions = undefined
    }
  }
  return { baseInstructions, developerInstructions }
}

function hashText(s) {
  return crypto.createHash("sha256").update(String(s || "")).digest("hex").slice(0, 20)
}

function computeConfigFingerprint({ model, serviceTier, baseInstructions, developerInstructions, dynamicTools }) {
  const toolSig =
    Array.isArray(dynamicTools) && dynamicTools.length > 0 ? hashText(JSON.stringify(dynamicTools)) : ""
  return hashText(`${model}\0${serviceTier || ""}\0${baseInstructions || ""}\0${developerInstructions || ""}\0${toolSig}`)
}

function serializeTurnForHash(t) {
  return `${t.role}:${String(t.text || "").trim()}:${(t.images || []).length}`
}

function computeTurnChainInfo({ turns, configFingerprint, hasTrailingToolResults }) {
  const filtered = turns.filter((t) => t.text || (t.images && t.images.length > 0))
  const fullFingerprint = hashText(`${configFingerprint}\0${filtered.map(serializeTurnForHash).join("\u001f")}`)

  if (hasTrailingToolResults || filtered.length < 2) {
    return {
      conversationPrefixHash: null,
      latestInputItems: null,
      configFingerprint,
      filteredTurns: filtered,
      fullFingerprint,
    }
  }

  let lastAssistantIdx = -1
  for (let i = filtered.length - 1; i >= 0; i--) {
    if (filtered[i].role === "assistant") {
      lastAssistantIdx = i
      break
    }
  }
  if (lastAssistantIdx < 0 || lastAssistantIdx === filtered.length - 1) {
    return {
      conversationPrefixHash: null,
      latestInputItems: null,
      configFingerprint,
      filteredTurns: filtered,
      fullFingerprint,
    }
  }

  const trailing = filtered.slice(lastAssistantIdx + 1)
  if (!trailing.every((t) => t.role === "user")) {
    return {
      conversationPrefixHash: null,
      latestInputItems: null,
      configFingerprint,
      filteredTurns: filtered,
      fullFingerprint,
    }
  }

  const prior = filtered.slice(0, lastAssistantIdx + 1)
  const conversationPrefixHash = hashText(`${configFingerprint}\0${prior.map(serializeTurnForHash).join("\u001f")}`)
  const latestTexts = trailing.map((t) => t.text).filter(Boolean)
  const latestImages = trailing.flatMap((t) => t.images || [])
  const latestInputItems = []
  if (latestTexts.length > 0) latestInputItems.push({ text: { text: latestTexts.join("\n\n") } })
  for (const img of latestImages) latestInputItems.push(img)

  return {
    conversationPrefixHash,
    latestInputItems: latestInputItems.length ? latestInputItems : null,
    configFingerprint,
    filteredTurns: filtered,
    fullFingerprint,
  }
}

function computeCompletedThreadHash(configFingerprint, filteredTurns, assistantText) {
  const withAssistant = [...(filteredTurns || []), { role: "assistant", text: assistantText || "", images: [] }]
  return hashText(`${configFingerprint}\0${withAssistant.map(serializeTurnForHash).join("\u001f")}`)
}

const DATA_IMAGE_URI_RE = /data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=\r\n]{512,}/g

function stripDataImageUris(str) {
  if (typeof str !== "string" || !str.includes("data:image/")) return String(str ?? "")
  return str.replace(DATA_IMAGE_URI_RE, "[image omitted]")
}

function sanitizeToolObjectForText(val, depth = 0) {
  if (val === null || val === undefined) return val
  if (typeof val === "string") return stripDataImageUris(val)
  if (typeof val !== "object") return val
  if (depth >= 6) return "[nested object]"
  if (Array.isArray(val)) return val.map((item) => sanitizeToolObjectForText(item, depth + 1))
  if (val.type === "image" && val.source?.type === "base64") return "[image omitted]"
  if (val.type === "image_url" || val.type === "input_image") return "[image omitted]"
  const out = {}
  for (const [k, v] of Object.entries(val)) {
    if (
      typeof v === "string" &&
      v.length > 1024 &&
      /^(data|base64|image_base64|b64_json|image_data)$/i.test(k) &&
      /^[A-Za-z0-9+/=\r\n]+$/.test(v.slice(0, 256))
    ) {
      out[k] = "[base64 image omitted]"
    } else {
      out[k] = sanitizeToolObjectForText(v, depth + 1)
    }
  }
  return out
}

/** Flatten a client tool result to text, dropping inline images and capping size. */
export function extractToolOutputText(raw, maxChars = MAX_TOOL_OUTPUT_CHARS) {
  if (raw === null || raw === undefined) return ""
  if (typeof raw === "string") {
    return truncateTextHeadTail(stripDataImageUris(raw), maxChars)
  }
  if (Array.isArray(raw)) {
    const parts = []
    for (const part of raw) {
      if (part === null || part === undefined) continue
      if (typeof part === "string") {
        parts.push(stripDataImageUris(part))
      } else if (
        typeof part.text === "string" &&
        (!part.type || part.type === "text" || part.type === "input_text" || part.type === "output_text")
      ) {
        parts.push(stripDataImageUris(part.text))
      } else if (
        part.type === "image_url" ||
        part.type === "input_image" ||
        (part.type === "image" && (part.source?.type === "base64" || part.source?.data || part.image_url))
      ) {
        parts.push("[image omitted]")
      } else {
        parts.push(JSON.stringify(sanitizeToolObjectForText(part)))
      }
    }
    return truncateTextHeadTail(parts.join("\n"), maxChars)
  }
  if (typeof raw === "object") {
    if (
      raw.type === "image_url" ||
      raw.type === "input_image" ||
      (raw.type === "image" && (raw.source?.type === "base64" || raw.source?.data || raw.image_url))
    ) {
      return "[image omitted]"
    }
    return truncateTextHeadTail(JSON.stringify(sanitizeToolObjectForText(raw)), maxChars)
  }
  return truncateTextHeadTail(String(raw), maxChars)
}

/**
 * Character budget for serialized conversation history. The cloud prompt and
 * built-in tools already consume AEON_CLOUD_BASELINE_TOKENS, and the model needs
 * room to answer, so trim history before the backend rejects the turn with a
 * context-window error.
 */
export function computeHistoryCharBudget({
  model,
  observedContextWindow = 0,
  baseInstructions = "",
  developerInstructions = "",
  dynamicTools = [],
}) {
  const effectiveCtx =
    Number(observedContextWindow || 0) > 0
      ? Number(observedContextWindow)
      : Math.floor(getModelContextWindow(model) * 0.95)
  const toolsChars = Array.isArray(dynamicTools) && dynamicTools.length > 0 ? JSON.stringify(dynamicTools).length : 0
  const overheadChars =
    String(baseInstructions || "").length + String(developerInstructions || "").length + toolsChars
  const overheadTokens = Math.ceil(overheadChars / 3.5)
  const outputReserve = Math.min(24000, Math.floor(effectiveCtx * 0.1))
  const availableTokens = Math.max(8000, effectiveCtx - AEON_CLOUD_BASELINE_TOKENS - overheadTokens - outputReserve)
  return Math.floor(availableTokens * 3.5)
}

function extractTextAndImages(content, aliasName = (name) => name) {
  const texts = []
  const images = []
  if (typeof content === "string") {
    if (content) texts.push(content)
    return { text: texts.join("\n"), images }
  }
  if (!Array.isArray(content)) return { text: "", images }
  for (const part of content) {
    if (!part) continue
    if (typeof part === "string") {
      texts.push(part)
      continue
    }
    if (typeof part.text === "string" && (part.type === "text" || part.type === "input_text" || part.type === "output_text" || !part.type)) {
      texts.push(part.text)
    } else if (part.type === "image_url") {
      const url = typeof part.image_url === "string" ? part.image_url : part.image_url?.url
      if (url) images.push({ image: { image: { url } } })
    } else if (part.type === "input_image" && part.image_url) {
      const url = typeof part.image_url === "string" ? part.image_url : part.image_url?.url
      if (url) images.push({ image: { image: { url } } })
    } else if (part.type === "image" && part.source?.type === "base64" && part.source?.data) {
      const mt = part.source.media_type || "image/png"
      images.push({ image: { image: { url: `data:${mt};base64,${part.source.data}` } } })
    } else if (part.type === "image" && part.source?.type === "url" && part.source?.url) {
      images.push({ image: { image: { url: part.source.url } } })
    } else if (part.type === "tool_use") {
      const ns = String(part.namespace || "")
      const label = `${ns ? `${ns}.` : ""}${aliasName(part.name || "tool", ns)}`
      texts.push(`[Tool Call ${label}]: ${JSON.stringify(part.input ?? {})}`)
    } else if (part.type === "tool_result") {
      const inner = extractToolOutputText(part.content ?? "")
      texts.push(`[Tool Result ${part.tool_use_id || ""}]: ${inner}`)
    }
  }
  return { text: texts.join("\n"), images }
}

export function formatConversationToInput(turns, opts = {}) {
  const maxChars = Number(opts?.maxChars || 0)
  let filtered = turns.filter((t) => t.text || (t.images && t.images.length > 0))
  if (filtered.length === 0) {
    return [{ text: { text: "Hello" } }]
  }

  if (maxChars > 0) {
    const sumChars = (arr) => arr.reduce((acc, t) => acc + (t.text ? t.text.length : 0), 0)
    if (sumChars(filtered) > maxChars) {
      const working = filtered.map((t) => ({ ...t }))
      // Pass 1: compact older tool outputs (outside the last 6 turns) before dropping any turns.
      const protectedStart = Math.max(0, working.length - 6)
      for (let i = 0; i < protectedStart; i++) {
        if (working[i].role === "tool" && working[i].text && working[i].text.length > 2000) {
          working[i].text = truncateTextHeadTail(working[i].text, 1500)
        }
      }

      if (sumChars(working) <= maxChars) {
        filtered = working
      } else if (working.length > 2) {
        // Pass 2: keep the first turn + the most recent turns within budget, with an
        // explicit omission marker so the model knows history was elided.
        const first = { ...working[0] }
        const firstCap = Math.max(2000, Math.floor(maxChars * 0.25))
        if (first.text && first.text.length > firstCap) {
          first.text = truncateTextHeadTail(first.text, firstCap)
        }
        const markerReserve = 120
        let remaining = Math.max(1000, maxChars - (first.text?.length || 0) - markerReserve)
        const keptTail = []
        for (let i = working.length - 1; i >= 1; i--) {
          const item = { ...working[i] }
          const len = item.text?.length || 0
          if (keptTail.length === 0) {
            if (len > remaining) {
              item.text = truncateTextHeadTail(item.text, remaining)
            }
            remaining = Math.max(0, remaining - (item.text?.length || 0))
            keptTail.unshift(item)
            continue
          }
          if (len <= remaining) {
            remaining -= len
            keptTail.unshift(item)
          } else {
            break
          }
        }
        const skipped = working.length - 1 - keptTail.length
        filtered =
          skipped > 0
            ? [
                first,
                {
                  role: "user",
                  text: `[Earlier conversation history omitted to fit model context window: ${skipped} turn(s) skipped]`,
                  images: [],
                },
                ...keptTail,
              ]
            : [first, ...keptTail]
      } else {
        // Pass 3: one or two turns still exceed the budget — cap them proportionally.
        const perTurnCap = Math.max(2000, Math.floor(maxChars / working.length))
        for (const t of working) {
          if (t.text && t.text.length > perTurnCap) {
            t.text = truncateTextHeadTail(t.text, perTurnCap)
          }
        }
        filtered = working
      }
    }
  }

  // Single user turn: send directly without synthetic role prefixes.
  if (filtered.length === 1 && filtered[0].role === "user") {
    const last = filtered[0]
    const items = []
    if (last.text) items.push({ text: { text: last.text } })
    for (const img of last.images || []) items.push(img)
    return items.length ? items : [{ text: { text: " " } }]
  }

  // If all turns are user messages (e.g. agent harness [user_prompt, system-reminder, skills, timestamp]),
  // concatenate them cleanly without injecting synthetic "User:" prefixes.
  if (filtered.every((t) => t.role === "user")) {
    const texts = filtered.map((t) => t.text).filter(Boolean)
    const images = filtered.flatMap((t) => t.images || [])
    const items = []
    if (texts.length > 0) items.push({ text: { text: texts.join("\n\n") } })
    for (const img of images) items.push(img)
    return items.length ? items : [{ text: { text: " " } }]
  }

  // Multi-turn / mixed-item request (including previous_response_id with multiple items or tool outputs):
  // serialize all turns cleanly while preserving attached images.
  const lines = []
  const images = []
  for (let i = 0; i < filtered.length; i++) {
    const t = filtered[i]
    const label = t.role === "assistant" ? "Assistant" : t.role === "tool" ? "Tool" : "User"
    if (t.text) lines.push(`${label}:\n${t.text}`)
    if (t.images?.length) {
      images.push(...t.images)
    }
  }
  const items = []
  if (lines.length > 0) items.push({ text: { text: lines.join("\n\n") } })
  items.push(...images)
  return items.length ? items : [{ text: { text: " " } }]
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

function sse(eventName, payload) {
  const data = typeof payload === "string" ? payload : JSON.stringify(payload)
  return eventName ? `event: ${eventName}\ndata: ${data}\n\n` : `data: ${data}\n\n`
}

function toResponsesUsage(u) {
  if (!u) {
    return {
      input_tokens: 0,
      input_tokens_details: { cached_tokens: 0 },
      output_tokens: 0,
      output_tokens_details: { reasoning_tokens: 0 },
      total_tokens: 0,
    }
  }
  return {
    input_tokens: u.inputTokens || 0,
    input_tokens_details: { cached_tokens: u.cachedInputTokens || 0 },
    output_tokens: u.outputTokens || 0,
    output_tokens_details: { reasoning_tokens: u.reasoningOutputTokens || 0 },
    total_tokens: u.totalTokens || (u.inputTokens || 0) + (u.outputTokens || 0),
  }
}

function toChatUsage(u) {
  if (!u) {
    return {
      prompt_tokens: 0,
      completion_tokens: 0,
      total_tokens: 0,
    }
  }
  return {
    prompt_tokens: u.inputTokens || 0,
    prompt_tokens_details: { cached_tokens: u.cachedInputTokens || 0 },
    completion_tokens: u.outputTokens || 0,
    completion_tokens_details: { reasoning_tokens: u.reasoningOutputTokens || 0 },
    total_tokens: u.totalTokens || (u.inputTokens || 0) + (u.outputTokens || 0),
  }
}

function buildResponsesObject({ id, createdAt, model, effort, serviceTier, status, text, reasoningText, toolCalls = [], images = [], msgItemId, reasoningItemId, outputItems, usage, error }) {
  const output = Array.isArray(outputItems) ? outputItems : []
  if (!Array.isArray(outputItems)) {
    if (reasoningText) {
      output.push({
        id: reasoningItemId,
        type: "reasoning",
        status: status === "completed" ? "completed" : "in_progress",
        summary: [{ type: "summary_text", text: reasoningText }],
      })
    }
    if (text || (status === "completed" && toolCalls.length === 0 && images.length === 0)) {
      output.push({
        id: msgItemId,
        type: "message",
        status: status === "completed" ? "completed" : "in_progress",
        role: "assistant",
        content: [
          {
            type: "output_text",
            text,
            annotations: [],
          },
        ],
      })
    }
    for (const tc of toolCalls) {
      if (tc.kind === "custom" || tc.custom) {
        output.push({
          id: tc.itemId || `ctc_${crypto.randomBytes(8).toString("hex")}`,
          type: "custom_tool_call",
          status: "completed",
          call_id: tc.callId,
          name: tc.name,
          input: tc.customInput ?? extractCustomToolInput(tc),
        })
        continue
      }
      output.push({
        id: tc.itemId || `fc_${crypto.randomBytes(8).toString("hex")}`,
        type: "function_call",
        status: "completed",
        call_id: tc.callId,
        name: tc.name,
        ...(tc.namespace ? { namespace: tc.namespace } : {}),
        arguments: tc.argumentsJson,
      })
    }
    for (const img of images) {
      output.push({
        id: img.itemId || `ig_${crypto.randomBytes(8).toString("hex")}`,
        type: "image_generation_call",
        status: "completed",
        result: String(img.result || ""),
        ...(img.revisedPrompt ? { revised_prompt: img.revisedPrompt } : {}),
      })
    }
  }
  return {
    id,
    object: "response",
    created_at: createdAt,
    status,
    error: error ? { code: "server_error", message: String(error) } : null,
    incomplete_details: null,
    instructions: null,
    model,
    output,
    output_text: text,
    parallel_tool_calls: true,
    reasoning: { effort, summary: reasoningText ? "auto" : null },
    service_tier: serviceTier || "default",
    usage: status === "completed" ? toResponsesUsage(usage) : null,
    metadata: {
      upstream: "codex-cloud-backend",
      thread_source: "aeon_child",
      ...(serviceTier ? { applied_service_tier: serviceTier } : {}),
    },
  }
}

/**
 * Executes a parsed protocol request against Codex Cloud (aeon_child) and returns a standard Web Response
 * (either text/event-stream SSE or application/json).
 */
export async function executeProtocolRequest(
  parsed,
  cred,
  {
    warmPool = true,
    sessionManager = defaultSessionManager,
    fetchImpl = fetch,
    signal,
    onComplete,
    onDebugEvent,
    explicitThreadId,
  } = {},
) {
  const respId = `resp_${crypto.randomBytes(12).toString("hex")}`
  const chatId = `chatcmpl-${crypto.randomBytes(12).toString("hex")}`
  const msgId = `msg_${crypto.randomBytes(12).toString("hex")}`
  const createdAt = Math.floor(Date.now() / 1000)

  const streamOpts = {
    model: parsed.upstreamModel || parsed.model,
    effort: parsed.effort,
    serviceTier: parsed.serviceTier,
    inputItems: parsed.inputItems,
    latestInputItems: parsed.latestInputItems,
    baseInstructions: parsed.baseInstructions,
    developerInstructions: parsed.developerInstructions,
    dynamicTools: parsed.dynamicTools,
    toolResults: parsed.toolResults,
    conversationPrefixHash: parsed.conversationPrefixHash,
    outputSchema: parsed.outputSchema,
    reasoningSummary: parsed.reasoningSummary,
    warmPool,
    previousResponseId: parsed.previousResponseId,
    threadId: explicitThreadId,
    sessionManager,
    fetchImpl,
    signal,
    onDebugEvent,
  }

  const saveCompletedConversation = (threadId, effectiveModel, appliedServiceTier, text, toolCalls) => {
    if (!threadId) return
    if (parsed.protocol === "responses") {
      sessionManager.saveChain(respId, threadId, effectiveModel, cred?.accountId || "")
    }
    if (toolCalls.length === 0 && parsed.configFingerprint && Array.isArray(parsed.filteredTurns) && parsed.filteredTurns.length > 0) {
      const nextHash = computeCompletedThreadHash(parsed.configFingerprint, parsed.filteredTurns, text)
      sessionManager.saveConversationThread(nextHash, {
        threadId,
        accountId: cred?.accountId || "",
        model: effectiveModel,
        appliedServiceTier,
      })
    }
  }

  const buildErrorResponse = ({ message, status = 502, code = "", signIn }) => {
    const httpStatus = Number.isInteger(status) && status >= 400 && status < 600 ? status : 502
    const headers = {}
    if (httpStatus === 503 || httpStatus === 429) headers["Retry-After"] = "2"
    if (signIn === "expired") headers["X-Magpie-Sign-In"] = "expired"
    const msg = String(message || "Upstream Codex Cloud error")
    if (parsed.protocol === "anthropic") {
      const errType =
        httpStatus === 503
          ? "overloaded_error"
          : httpStatus === 429
            ? "rate_limit_error"
            : httpStatus === 401
              ? "authentication_error"
              : httpStatus === 400
                ? "invalid_request_error"
                : "api_error"
      return Response.json({ type: "error", error: { type: errType, message: msg } }, { status: httpStatus, headers })
    }
    const errType =
      httpStatus === 401
        ? "authentication_error"
        : httpStatus === 429
          ? "rate_limit_error"
          : httpStatus === 400
            ? "invalid_request_error"
            : "server_error"
    return Response.json(
      { error: { message: msg, type: errType, ...(code ? { code } : {}) } },
      { status: httpStatus, headers },
    )
  }

  // Non-streaming mode: collect full turn before responding.
  if (!parsed.stream) {
    let text = ""
    let reasoningText = ""
    let fallbackText = ""
    let usage = null
    let effectiveModel = parsed.model
    let appliedServiceTier = parsed.serviceTier || null
    let turnError = null
    let turnErrorStatus = 502
    let turnErrorCode = ""
    let turnErrorSignIn
    let threadId = null
    const toolCalls = []
    const images = []

    try {
      for await (const ev of executeAeonChildStream(cred, streamOpts)) {
        if (ev.type === "thread_ready") {
          threadId = ev.threadId
          if ("appliedServiceTier" in ev) appliedServiceTier = ev.appliedServiceTier
        } else if (ev.type === "text_delta") {
          text += ev.delta
        } else if (ev.type === "reasoning_summary_delta" || ev.type === "reasoning_delta") {
          reasoningText += ev.delta
        } else if (ev.type === "agent_message_completed" && ev.text) {
          fallbackText = ev.text
        } else if (ev.type === "image_generated") {
          images.push(ev)
        } else if (ev.type === "tool_call") {
          const resolved = resolveClientToolCall(ev, parsed.toolMetaMap)
          toolCalls.push({
            ...resolved,
            itemId: `${resolved.kind === "custom" ? "ctc" : "fc"}_${crypto.randomBytes(8).toString("hex")}`,
          })
        } else if (ev.type === "token_usage") {
          usage = ev.usage
        } else if (ev.type === "turn_completed") {
          usage = ev.usage || usage
          effectiveModel = ev.effectiveModel || effectiveModel
          if ("serviceTier" in ev) appliedServiceTier = ev.serviceTier
          turnError = ev.error
          if (ev.errorHttpStatus) turnErrorStatus = ev.errorHttpStatus
          if (ev.errorCode) turnErrorCode = ev.errorCode
          if (ev.errorSignIn) turnErrorSignIn = ev.errorSignIn
        }
      }
    } catch (err) {
      if (signal?.aborted) throw err
      return buildErrorResponse({
        message: err?.message || String(err),
        status: err?.httpStatus || 502,
        code: err?.code || "",
        signIn: err?.signIn,
      })
    }

    if (!text && fallbackText && toolCalls.length === 0) text = fallbackText
    if (turnError) {
      return buildErrorResponse({
        message: turnError,
        status: turnErrorStatus,
        code: turnErrorCode,
        signIn: turnErrorSignIn,
      })
    }

    saveCompletedConversation(threadId, effectiveModel, appliedServiceTier, text, toolCalls)
    onComplete?.({ model: effectiveModel, serviceTier: appliedServiceTier, usage, text, reasoningText, toolCalls, images, threadId })

    if (parsed.protocol === "responses") {
      const payload = buildResponsesObject({
        id: respId,
        createdAt,
        model: effectiveModel,
        effort: parsed.effort,
        serviceTier: appliedServiceTier,
        status: "completed",
        text,
        reasoningText,
        toolCalls,
        images,
        msgItemId: `msg_${crypto.randomBytes(8).toString("hex")}`,
        reasoningItemId: `rs_${crypto.randomBytes(8).toString("hex")}`,
        usage,
      })
      return Response.json(payload)
    }

    if (parsed.protocol === "anthropic") {
      const content = []
      if (reasoningText) content.push({ type: "thinking", thinking: reasoningText, signature: "" })
      if (text || (toolCalls.length === 0 && images.length === 0)) content.push({ type: "text", text })
      for (const tc of toolCalls) {
        content.push({
          type: "tool_use",
          id: tc.callId,
          name: tc.name,
          input: tc.argumentsObj || {},
        })
      }
      for (const img of images) {
        content.push({
          type: "image",
          source: { type: "base64", media_type: imageMediaType(img.result), data: String(img.result || "") },
        })
      }
      return Response.json({
        id: msgId,
        type: "message",
        role: "assistant",
        model: effectiveModel,
        content,
        stop_reason: toolCalls.length > 0 ? "tool_use" : "end_turn",
        stop_sequence: null,
        usage: {
          input_tokens: usage?.inputTokens || 0,
          cache_read_input_tokens: usage?.cachedInputTokens || 0,
          output_tokens: usage?.outputTokens || 0,
        },
      })
    }

    // OpenAI Chat Completions JSON
    return Response.json({
      id: chatId,
      object: "chat.completion",
      created: createdAt,
      model: effectiveModel,
      service_tier: appliedServiceTier || "default",
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: (toolCalls.length > 0 || images.length > 0) && !text ? null : text,
            ...(reasoningText ? { reasoning_content: reasoningText } : {}),
            ...(images.length > 0
              ? {
                  images: images.map((img) => ({
                    type: "image_url",
                    image_url: { url: imageDataUrl(img) },
                  })),
                }
              : {}),
            ...(toolCalls.length > 0
              ? {
                  tool_calls: toolCalls.map((tc) => ({
                    id: tc.callId,
                    type: "function",
                    function: {
                      name: tc.name,
                      arguments: tc.argumentsJson,
                    },
                  })),
                }
              : {}),
          },
          finish_reason: toolCalls.length > 0 ? "tool_calls" : "stop",
        },
      ],
      usage: toChatUsage(usage),
    })
  }

  // Streaming SSE mode: wait for the first meaningful upstream event before committing HTTP 200 SSE
  // so pre-output errors (e.g. 503 SERVER_OVERLOADED / 429 / 401) return real HTTP status codes
  // that gateways (Magpie / OpenCode) can retry or fail over immediately.
  const encoder = new TextEncoder()
  const streamCtl = new AbortController()
  const onParentAbort = () => streamCtl.abort(signal?.reason)
  if (signal) {
    if (signal.aborted) streamCtl.abort(signal.reason)
    else signal.addEventListener("abort", onParentAbort, { once: true })
  }
  const effectiveStreamOpts = { ...streamOpts, signal: streamCtl.signal }
  const gen = executeAeonChildStream(cred, effectiveStreamOpts)

  let preflightThreadId = null
  let preflightEffectiveModel = parsed.model
  let preflightServiceTier = parsed.serviceTier || null
  let preflightUsage = null
  const preflightEvents = []
  let genExhausted = false

  try {
    while (true) {
      const step = await gen.next()
      if (step.done) {
        genExhausted = true
        break
      }
      const ev = step.value
      if (ev.type === "thread_ready") {
        preflightThreadId = ev.threadId
        if ("appliedServiceTier" in ev) preflightServiceTier = ev.appliedServiceTier
        continue
      }
      if (ev.type === "model_rerouted" && ev.toModel) {
        preflightEffectiveModel = ev.toModel
        continue
      }
      if (ev.type === "token_usage") {
        preflightUsage = ev.usage
        continue
      }
      if (
        ev.type === "reasoning_summary_delta" ||
        ev.type === "reasoning_delta" ||
        ev.type === "text_delta" ||
        ev.type === "tool_call" ||
        ev.type === "image_generated" ||
        ev.type === "agent_message_completed" ||
        ev.type === "turn_completed"
      ) {
        if (ev.type === "turn_completed" && ev.error) {
          if (signal) signal.removeEventListener("abort", onParentAbort)
          streamCtl.abort()
          return buildErrorResponse({
            message: ev.error,
            status: ev.errorHttpStatus || 502,
            code: ev.errorCode || "",
            signIn: ev.errorSignIn,
          })
        }
        preflightEvents.push(ev)
        break
      }
    }
  } catch (err) {
    if (signal) signal.removeEventListener("abort", onParentAbort)
    streamCtl.abort()
    if (signal?.aborted) throw err
    return buildErrorResponse({
      message: err?.message || String(err),
      status: err?.httpStatus || 502,
      code: err?.code || "",
      signIn: err?.signIn,
    })
  }

  let closed = false
  let keepalive = null
  let demand
  const wake = () => { demand?.(); demand = null }
  streamCtl.signal.addEventListener("abort", wake, { once: true })

  const bodyStream = new ReadableStream({
    start(controller) {
      void (async () => {
      const emit = (chunk) => {
        if (closed) return
        try {
          controller.enqueue(encoder.encode(chunk))
        } catch {
          closed = true
        }
      }
      keepalive = setInterval(() => {
        if (closed || controller.desiredSize <= 0) return
        emit(": keepalive\n\n")
      }, 5000)
      let seq = 0
      let text = ""
      let reasoningText = ""
      let fallbackText = ""
      let usage = preflightUsage
      let effectiveModel = preflightEffectiveModel
      let appliedServiceTier = preflightServiceTier
      let threadId = preflightThreadId
      const toolCalls = []
      const images = []
      const emittedOutputItems = []

      let msgItemId = `msg_${crypto.randomBytes(8).toString("hex")}`
      let reasoningItemId = `rs_${crypto.randomBytes(8).toString("hex")}`
      let reasoningActive = false
      let textActive = false
      let anyTextEmitted = false
      let currentReasoningText = ""
      let currentMsgText = ""
      let nextOutputIndex = 0
      let reasoningOutputIndex = 0
      let textOutputIndex = 0

      // Anthropic block indexes
      let anthropicBlockIndex = 0
      let anthropicThinkingIdx = -1
      let anthropicTextIdx = -1

      const closeTextIfOpen = () => {
        if (!textActive) return
        textActive = false
        if (parsed.protocol === "responses") {
          const itemObj = {
            id: msgItemId,
            type: "message",
            status: "completed",
            role: "assistant",
            content: [{ type: "output_text", text: currentMsgText, annotations: [] }],
          }
          emittedOutputItems.push(itemObj)
          emit(
            sse("response.output_text.done", {
              type: "response.output_text.done",
              sequence_number: seq++,
              item_id: msgItemId,
              output_index: textOutputIndex,
              content_index: 0,
              text: currentMsgText,
            }),
          )
          emit(
            sse("response.content_part.done", {
              type: "response.content_part.done",
              sequence_number: seq++,
              item_id: msgItemId,
              output_index: textOutputIndex,
              content_index: 0,
              part: { type: "output_text", text: currentMsgText, annotations: [] },
            }),
          )
          emit(
            sse("response.output_item.done", {
              type: "response.output_item.done",
              sequence_number: seq++,
              output_index: textOutputIndex,
              item: itemObj,
            }),
          )
        } else if (parsed.protocol === "anthropic" && anthropicTextIdx >= 0) {
          emit(sse("content_block_stop", { type: "content_block_stop", index: anthropicTextIdx }))
          anthropicTextIdx = -1
        }
        currentMsgText = ""
      }

      const closeReasoningIfOpen = () => {
        if (!reasoningActive) return
        reasoningActive = false
        if (parsed.protocol === "responses") {
          const itemObj = {
            id: reasoningItemId,
            type: "reasoning",
            status: "completed",
            summary: [{ type: "summary_text", text: currentReasoningText }],
          }
          emittedOutputItems.push(itemObj)
          emit(
            sse("response.reasoning_summary_text.done", {
              type: "response.reasoning_summary_text.done",
              sequence_number: seq++,
              item_id: reasoningItemId,
              output_index: reasoningOutputIndex,
              summary_index: 0,
              text: currentReasoningText,
            }),
          )
          emit(
            sse("response.reasoning_summary_part.done", {
              type: "response.reasoning_summary_part.done",
              sequence_number: seq++,
              item_id: reasoningItemId,
              output_index: reasoningOutputIndex,
              summary_index: 0,
              part: { type: "summary_text", text: currentReasoningText },
            }),
          )
          emit(
            sse("response.output_item.done", {
              type: "response.output_item.done",
              sequence_number: seq++,
              output_index: reasoningOutputIndex,
              item: itemObj,
            }),
          )
        } else if (parsed.protocol === "anthropic" && anthropicThinkingIdx >= 0) {
          emit(sse("content_block_stop", { type: "content_block_stop", index: anthropicThinkingIdx }))
          anthropicThinkingIdx = -1
        }
        currentReasoningText = ""
      }

      const openReasoningIfNeeded = () => {
        if (reasoningActive) return
        closeTextIfOpen()
        reasoningActive = true
        currentReasoningText = ""
        reasoningItemId = `rs_${crypto.randomBytes(8).toString("hex")}`
        if (parsed.protocol === "responses") {
          reasoningOutputIndex = nextOutputIndex++
          emit(
            sse("response.output_item.added", {
              type: "response.output_item.added",
              sequence_number: seq++,
              output_index: reasoningOutputIndex,
              item: { id: reasoningItemId, type: "reasoning", status: "in_progress", summary: [] },
            }),
          )
          emit(
            sse("response.reasoning_summary_part.added", {
              type: "response.reasoning_summary_part.added",
              sequence_number: seq++,
              item_id: reasoningItemId,
              output_index: reasoningOutputIndex,
              summary_index: 0,
              part: { type: "summary_text", text: "" },
            }),
          )
        } else if (parsed.protocol === "anthropic") {
          anthropicThinkingIdx = anthropicBlockIndex++
          emit(
            sse("content_block_start", {
              type: "content_block_start",
              index: anthropicThinkingIdx,
              content_block: { type: "thinking", thinking: "" },
            }),
          )
        }
      }

      const openTextIfNeeded = () => {
        if (textActive) return
        closeReasoningIfOpen()
        textActive = true
        anyTextEmitted = true
        currentMsgText = ""
        msgItemId = `msg_${crypto.randomBytes(8).toString("hex")}`
        if (parsed.protocol === "responses") {
          textOutputIndex = nextOutputIndex++
          emit(
            sse("response.output_item.added", {
              type: "response.output_item.added",
              sequence_number: seq++,
              output_index: textOutputIndex,
              item: { id: msgItemId, type: "message", status: "in_progress", role: "assistant", content: [] },
            }),
          )
          emit(
            sse("response.content_part.added", {
              type: "response.content_part.added",
              sequence_number: seq++,
              item_id: msgItemId,
              output_index: textOutputIndex,
              content_index: 0,
              part: { type: "output_text", text: "", annotations: [] },
            }),
          )
        } else if (parsed.protocol === "anthropic") {
          anthropicTextIdx = anthropicBlockIndex++
          emit(
            sse("content_block_start", {
              type: "content_block_start",
              index: anthropicTextIdx,
              content_block: { type: "text", text: "" },
            }),
          )
        }
      }

      try {
        // Emit opening envelope with confirmed serviceTier / model now that upstream is producing output.
        if (parsed.protocol === "responses") {
          const initial = buildResponsesObject({
            id: respId,
            createdAt,
            model: effectiveModel,
            effort: parsed.effort,
            serviceTier: appliedServiceTier,
            status: "in_progress",
            text: "",
            reasoningText: "",
            msgItemId,
            reasoningItemId,
            usage: null,
          })
          emit(sse("response.created", { type: "response.created", sequence_number: seq++, response: initial }))
          emit(sse("response.in_progress", { type: "response.in_progress", sequence_number: seq++, response: initial }))
        } else if (parsed.protocol === "chat") {
          emit(
            sse("", {
              id: chatId,
              object: "chat.completion.chunk",
              created: createdAt,
              model: effectiveModel,
              service_tier: appliedServiceTier || "default",
              choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }],
            }),
          )
        } else if (parsed.protocol === "anthropic") {
          emit(
            sse("message_start", {
              type: "message_start",
              message: {
                id: msgId,
                type: "message",
                role: "assistant",
                model: effectiveModel,
                content: [],
                stop_reason: null,
                stop_sequence: null,
                usage: { input_tokens: 0, output_tokens: 0 },
              },
            }),
          )
        }

        const remainingEvents = async function* () {
          for (const ev of preflightEvents) yield ev
          if (!genExhausted) {
            while (true) {
              const step = await gen.next()
              if (step.done) break
              yield step.value
            }
          }
        }

        for await (const ev of remainingEvents()) {
          while (controller.desiredSize <= 0 && !closed && !streamCtl.signal.aborted) await new Promise(resolve => { demand = resolve })
          if (closed) break
          streamCtl.signal.throwIfAborted()
          if (ev.type === "thread_ready") {
            threadId = ev.threadId
            if ("appliedServiceTier" in ev) appliedServiceTier = ev.appliedServiceTier
          } else if (ev.type === "reasoning_summary_delta" || ev.type === "reasoning_delta") {
            openReasoningIfNeeded()
            reasoningText += ev.delta
            currentReasoningText += ev.delta
            if (parsed.protocol === "responses") {
              emit(
                sse("response.reasoning_summary_text.delta", {
                  type: "response.reasoning_summary_text.delta",
                  sequence_number: seq++,
                  item_id: reasoningItemId,
                  output_index: reasoningOutputIndex,
                  summary_index: 0,
                  delta: ev.delta,
                }),
              )
            } else if (parsed.protocol === "chat") {
              emit(
                sse("", {
                  id: chatId,
                  object: "chat.completion.chunk",
                  created: createdAt,
                  model: effectiveModel,
                  service_tier: appliedServiceTier || "default",
                  choices: [{ index: 0, delta: { reasoning_content: ev.delta }, finish_reason: null }],
                }),
              )
            } else if (parsed.protocol === "anthropic") {
              emit(
                sse("content_block_delta", {
                  type: "content_block_delta",
                  index: anthropicThinkingIdx,
                  delta: { type: "thinking_delta", thinking: ev.delta },
                }),
              )
            }
          } else if (ev.type === "text_delta") {
            openTextIfNeeded()
            text += ev.delta
            currentMsgText += ev.delta
            if (parsed.protocol === "responses") {
              emit(
                sse("response.output_text.delta", {
                  type: "response.output_text.delta",
                  sequence_number: seq++,
                  item_id: msgItemId,
                  output_index: textOutputIndex,
                  content_index: 0,
                  delta: ev.delta,
                }),
              )
            } else if (parsed.protocol === "chat") {
              emit(
                sse("", {
                  id: chatId,
                  object: "chat.completion.chunk",
                  created: createdAt,
                  model: effectiveModel,
                  service_tier: appliedServiceTier || "default",
                  choices: [{ index: 0, delta: { content: ev.delta }, finish_reason: null }],
                }),
              )
            } else if (parsed.protocol === "anthropic") {
              emit(
                sse("content_block_delta", {
                  type: "content_block_delta",
                  index: anthropicTextIdx,
                  delta: { type: "text_delta", text: ev.delta },
                }),
              )
            }
          } else if (ev.type === "tool_call") {
            closeReasoningIfOpen()
            closeTextIfOpen()
            const resolved = resolveClientToolCall(ev, parsed.toolMetaMap)
            const isCustom = resolved.kind === "custom"
            const itemId = `${isCustom ? "ctc" : "fc"}_${crypto.randomBytes(8).toString("hex")}`
            const tc = { ...resolved, itemId }
            toolCalls.push(tc)
            if (parsed.protocol === "responses") {
              const outIdx = nextOutputIndex++
              if (isCustom) {
                const input = tc.customInput ?? extractCustomToolInput(tc)
                const customDoneItem = {
                  id: itemId,
                  type: "custom_tool_call",
                  status: "completed",
                  call_id: tc.callId,
                  name: tc.name,
                  input,
                }
                emittedOutputItems.push(customDoneItem)
                emit(
                  sse("response.output_item.added", {
                    type: "response.output_item.added",
                    sequence_number: seq++,
                    output_index: outIdx,
                    item: {
                      id: itemId,
                      type: "custom_tool_call",
                      status: "in_progress",
                      call_id: tc.callId,
                      name: tc.name,
                      input: "",
                    },
                  }),
                )
                emit(
                  sse("response.custom_tool_call_input.delta", {
                    type: "response.custom_tool_call_input.delta",
                    sequence_number: seq++,
                    item_id: itemId,
                    output_index: outIdx,
                    delta: input,
                  }),
                )
                emit(
                  sse("response.custom_tool_call_input.done", {
                    type: "response.custom_tool_call_input.done",
                    sequence_number: seq++,
                    item_id: itemId,
                    output_index: outIdx,
                    input,
                  }),
                )
                emit(
                  sse("response.output_item.done", {
                    type: "response.output_item.done",
                    sequence_number: seq++,
                    output_index: outIdx,
                    item: customDoneItem,
                  }),
                )
              } else {
                const fcDoneItem = {
                  id: itemId,
                  type: "function_call",
                  status: "completed",
                  call_id: tc.callId,
                  name: tc.name,
                  ...(tc.namespace ? { namespace: tc.namespace } : {}),
                  arguments: tc.argumentsJson,
                }
                emittedOutputItems.push(fcDoneItem)
                emit(
                  sse("response.output_item.added", {
                    type: "response.output_item.added",
                    sequence_number: seq++,
                    output_index: outIdx,
                    item: {
                      id: itemId,
                      type: "function_call",
                      status: "in_progress",
                      call_id: tc.callId,
                      name: tc.name,
                      ...(tc.namespace ? { namespace: tc.namespace } : {}),
                      arguments: "",
                    },
                  }),
                )
                emit(
                  sse("response.function_call_arguments.delta", {
                    type: "response.function_call_arguments.delta",
                    sequence_number: seq++,
                    item_id: itemId,
                    output_index: outIdx,
                    delta: tc.argumentsJson,
                  }),
                )
                emit(
                  sse("response.function_call_arguments.done", {
                    type: "response.function_call_arguments.done",
                    sequence_number: seq++,
                    item_id: itemId,
                    output_index: outIdx,
                    arguments: tc.argumentsJson,
                  }),
                )
                emit(
                  sse("response.output_item.done", {
                    type: "response.output_item.done",
                    sequence_number: seq++,
                    output_index: outIdx,
                    item: fcDoneItem,
                  }),
                )
              }
            } else if (parsed.protocol === "chat") {
              emit(
                sse("", {
                  id: chatId,
                  object: "chat.completion.chunk",
                  created: createdAt,
                  model: effectiveModel,
                  service_tier: appliedServiceTier || "default",
                  choices: [
                    {
                      index: 0,
                      delta: {
                        tool_calls: [
                          {
                            index: tc.index,
                            id: tc.callId,
                            type: "function",
                            function: {
                              name: tc.name,
                              arguments: tc.argumentsJson,
                            },
                          },
                        ],
                      },
                      finish_reason: null,
                    },
                  ],
                }),
              )
            } else if (parsed.protocol === "anthropic") {
              const blockIdx = anthropicBlockIndex++
              emit(
                sse("content_block_start", {
                  type: "content_block_start",
                  index: blockIdx,
                  content_block: {
                    type: "tool_use",
                    id: tc.callId,
                    name: tc.name,
                    input: {},
                  },
                }),
              )
              emit(
                sse("content_block_delta", {
                  type: "content_block_delta",
                  index: blockIdx,
                  delta: {
                    type: "input_json_delta",
                    partial_json: tc.argumentsJson,
                  },
                }),
              )
              emit(sse("content_block_stop", { type: "content_block_stop", index: blockIdx }))
            }
          } else if (ev.type === "image_generated") {
            closeReasoningIfOpen()
            closeTextIfOpen()
            const itemId = ev.itemId || `ig_${crypto.randomBytes(8).toString("hex")}`
            const img = { ...ev, itemId }
            images.push(img)
            if (parsed.protocol === "responses") {
              const outIdx = nextOutputIndex++
              const doneItem = {
                id: itemId,
                type: "image_generation_call",
                status: "completed",
                result: String(img.result || ""),
                ...(img.revisedPrompt ? { revised_prompt: img.revisedPrompt } : {}),
              }
              emittedOutputItems.push(doneItem)
              emit(
                sse("response.output_item.added", {
                  type: "response.output_item.added",
                  sequence_number: seq++,
                  output_index: outIdx,
                  item: { id: itemId, type: "image_generation_call", status: "in_progress", result: "" },
                }),
              )
              emit(
                sse("response.output_item.done", {
                  type: "response.output_item.done",
                  sequence_number: seq++,
                  output_index: outIdx,
                  item: doneItem,
                }),
              )
            } else if (parsed.protocol === "chat") {
              emit(
                sse("", {
                  id: chatId,
                  object: "chat.completion.chunk",
                  created: createdAt,
                  model: effectiveModel,
                  service_tier: appliedServiceTier || "default",
                  choices: [
                    {
                      index: 0,
                      delta: { images: [{ type: "image_url", image_url: { url: imageDataUrl(img) } }] },
                      finish_reason: null,
                    },
                  ],
                }),
              )
            } else if (parsed.protocol === "anthropic") {
              const blockIdx = anthropicBlockIndex++
              emit(
                sse("content_block_start", {
                  type: "content_block_start",
                  index: blockIdx,
                  content_block: {
                    type: "image",
                    source: { type: "base64", media_type: imageMediaType(img.result), data: String(img.result || "") },
                  },
                }),
              )
              emit(sse("content_block_stop", { type: "content_block_stop", index: blockIdx }))
            }
          } else if (ev.type === "agent_message_completed" && ev.text) {
            fallbackText = ev.text
          } else if (ev.type === "token_usage") {
            usage = ev.usage
          } else if (ev.type === "turn_completed") {
            usage = ev.usage || usage
            effectiveModel = ev.effectiveModel || effectiveModel
            if ("serviceTier" in ev) appliedServiceTier = ev.serviceTier
            if (ev.error) throw new Error(ev.error)
          }
        }

        if (closed) return

        // If upstream coalesced text only into itemCompleted without deltas, emit it now.
        if (!text && fallbackText && toolCalls.length === 0) {
          openTextIfNeeded()
          text = fallbackText
          currentMsgText = fallbackText
          if (parsed.protocol === "responses") {
            emit(
              sse("response.output_text.delta", {
                type: "response.output_text.delta",
                sequence_number: seq++,
                item_id: msgItemId,
                output_index: textOutputIndex,
                content_index: 0,
                delta: text,
              }),
            )
          } else if (parsed.protocol === "chat") {
            emit(
              sse("", {
                id: chatId,
                object: "chat.completion.chunk",
                created: createdAt,
                model: effectiveModel,
                service_tier: appliedServiceTier || "default",
                choices: [{ index: 0, delta: { content: text }, finish_reason: null }],
              }),
            )
          } else if (parsed.protocol === "anthropic") {
            emit(
              sse("content_block_delta", {
                type: "content_block_delta",
                index: anthropicTextIdx,
                delta: { type: "text_delta", text },
              }),
            )
          }
        }

        closeReasoningIfOpen()
        if (!anyTextEmitted && toolCalls.length === 0 && images.length === 0) openTextIfNeeded()
        closeTextIfOpen()

        saveCompletedConversation(threadId, effectiveModel, appliedServiceTier, text, toolCalls)
        onComplete?.({ model: effectiveModel, serviceTier: appliedServiceTier, usage, text, reasoningText, toolCalls, images, threadId })

        if (parsed.protocol === "responses") {
          const doneResp = buildResponsesObject({
            id: respId,
            createdAt,
            model: effectiveModel,
            effort: parsed.effort,
            serviceTier: appliedServiceTier,
            status: "completed",
            text,
            reasoningText,
            toolCalls,
            msgItemId,
            reasoningItemId,
            outputItems: emittedOutputItems,
            usage,
          })
          emit(sse("response.completed", { type: "response.completed", sequence_number: seq++, response: doneResp }))
        } else if (parsed.protocol === "chat") {
          emit(
            sse("", {
              id: chatId,
              object: "chat.completion.chunk",
              created: createdAt,
              model: effectiveModel,
              service_tier: appliedServiceTier || "default",
              choices: [{ index: 0, delta: {}, finish_reason: toolCalls.length > 0 ? "tool_calls" : "stop" }],
            }),
          )
          if (parsed.includeUsage && usage) {
            emit(
              sse("", {
                id: chatId,
                object: "chat.completion.chunk",
                created: createdAt,
                model: effectiveModel,
                service_tier: appliedServiceTier || "default",
                choices: [],
                usage: toChatUsage(usage),
              }),
            )
          }
          emit(sse("", "[DONE]"))
        } else if (parsed.protocol === "anthropic") {
          emit(
            sse("message_delta", {
              type: "message_delta",
              delta: { stop_reason: toolCalls.length > 0 ? "tool_use" : "end_turn", stop_sequence: null },
              usage: {
                input_tokens: usage?.inputTokens || 0,
                cache_read_input_tokens: usage?.cachedInputTokens || 0,
                cache_creation_input_tokens: usage?.cacheWriteInputTokens || 0,
                output_tokens: usage?.outputTokens || 0,
              },
            }),
          )
          emit(sse("message_stop", { type: "message_stop" }))
        }
      } catch (err) {
        if (!closed) {
          const msg = err?.message || String(err)
          if (parsed.protocol === "responses") {
            emit(sse("error", { type: "error", message: msg, code: "server_error" }))
          } else if (parsed.protocol === "anthropic") {
            emit(sse("error", { type: "error", error: { type: "api_error", message: msg } }))
          } else {
            emit(sse("", { error: { message: msg, type: "server_error" } }))
            emit(sse("", "[DONE]"))
          }
        }
      } finally {
        streamCtl.signal.removeEventListener("abort", wake)
        await gen.return?.().catch(() => {})
        if (signal) signal.removeEventListener("abort", onParentAbort)
        if (keepalive) {
          clearInterval(keepalive)
          keepalive = null
        }
        if (!closed) {
          closed = true
          try {
            controller.close()
          } catch {}
        }
      }
      })()
    },
    pull() { wake() },
    cancel() {
      closed = true
      wake()
      if (keepalive) {
        clearInterval(keepalive)
        keepalive = null
      }
      if (signal) signal.removeEventListener("abort", onParentAbort)
      streamCtl.abort()
      gen.return?.().catch?.(() => {})
    },
  })

  return new Response(bodyStream, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
    },
  })
}

export function imagesFromChatCompletion(completion) {
  const images = completion?.choices?.[0]?.message?.images
  if (!Array.isArray(images)) return []
  return images
    .map((img) => String(img?.image_url?.url || img?.url || ""))
    .map((url) => {
      const m = /^data:[^;,]+;base64,([\s\S]+)$/.exec(url)
      return m ? m[1] : ""
    })
    .filter(Boolean)
}

/**
 * Serve an OpenAI Images API request (Magpie forwards /v1/images/generations
 * to the provider as-is on some versions) by drawing through the chat pipeline
 * and returning `{data:[{b64_json}]}` in the Images API shape.
 */
export async function executeImagesRequest(body, cred, opts = {}) {
  const prompt = typeof body?.prompt === "string" ? body.prompt.trim() : ""
  const parsed = parseChatRequest(
    {
      model: body?.model,
      messages: [{ role: "user", content: prompt }],
      modalities: ["image", "text"],
      stream: false,
    },
    opts.defaults || {},
  )
  const res = await executeProtocolRequest(parsed, cred, {
    warmPool: opts.warmPool,
    sessionManager: opts.sessionManager,
    fetchImpl: opts.fetchImpl,
    signal: opts.signal,
    onComplete: opts.onComplete,
    explicitThreadId: opts.explicitThreadId,
  })
  if (!res.ok) return res
  const completion = await res.json().catch(() => null)
  const images = imagesFromChatCompletion(completion)
  if (images.length === 0) {
    return Response.json(
      { error: { message: "The model answered with no image", type: "api_error" } },
      { status: 502 },
    )
  }
  return Response.json({
    created: Math.floor(Date.now() / 1000),
    data: images.map((b64_json) => ({ b64_json })),
  })
}

export function buildModelsListResponse(models) {
  const now = Math.floor(Date.now() / 1000)
  return {
    object: "list",
    data: models.map((m) => ({
      id: m.id,
      object: "model",
      created: now,
      owned_by: "codex-aeon",
      display_name: m.name || `Codex Aeon · ${m.displayName || m.id}`,
      name: m.name || `Codex Aeon · ${m.displayName || m.id}`,
      context_length: m.context || 272000,
      max_output_tokens: m.output || 128000,
      supported_reasoning_efforts: m.efforts || ["low", "medium", "high", "xhigh", "max"],
      supported_service_tiers: m.serviceTiers || ["fast"],
    })),
  }
}
