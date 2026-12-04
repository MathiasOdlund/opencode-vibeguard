import { mapTextValues } from "./deep.js"

function mapFileName(part, key, redact) {
  return typeof part[key] === "string" ? { ...part, [key]: redact(part[key]) } : part
}

function mapToolContent(item, redact) {
  if (item.type === "text") return { ...item, text: redact(item.text) }
  return item.type === "file" ? mapFileName(item, "name", redact) : item
}

function mapResult(result, redact) {
  const value = result.value
  if (result.type === "content") {
    return { ...result, value: value.map((item) => mapToolContent(item, redact)) }
  }
  // Core lowers a failed local tool to { error: SessionError, content: Tool.Content[] }.
  if (result.type === "error" && typeof value?.error?.message === "string" && Array.isArray(value.content)) {
    const error = { ...value.error, message: redact(value.error.message) }
    if (typeof error.response?.body === "string") error.response = { ...error.response, body: redact(error.response.body) }
    return { ...result, value: { ...value, error, content: value.content.map((item) => mapToolContent(item, redact)) } }
  }
  return { ...result, value: mapTextValues(value, redact) }
}

function mapPart(part, redact) {
  switch (part.type) {
    case "text":
    case "compaction":
      return typeof part.text === "string" ? { ...part, text: redact(part.text) } : part
    case "reasoning": {
      const text = redact(part.text)
      // Some providers replay signed text or a native copy from metadata.
      // Reusing that proof with a different body is neither valid nor safe.
      if (text !== part.text && (part.encrypted !== undefined || part.providerMetadata !== undefined)) {
        throw new Error("[opencode-vibeguard] Request stopped: cannot safely redact provider-backed reasoning")
      }
      return { ...part, text }
    }
    case "tool-call":
      return { ...part, input: mapTextValues(part.input, redact) }
    case "tool-result":
      return { ...part, result: mapResult(part.result, redact) }
    case "media":
      return mapFileName(part, "filename", redact)
    default:
      return part
  }
}

function mapSystem(part, redact) {
  const updated = { ...part, text: redact(part.text) }
  const experimental = part.metadata?.experimental
  if (Array.isArray(experimental?.instructions)) {
    // The bundled claude-agent adapter can build its prompt from these
    // individual sources instead of the joined system text.
    updated.metadata = {
      ...part.metadata,
      experimental: {
        ...experimental,
        instructions: experimental.instructions.map((source) =>
          typeof source?.text === "string" ? { ...source, text: redact(source.text) } : source,
        ),
      },
    }
  }
  return updated
}

export function redactRequest(event, redact) {
  event.system = event.system.map((part) => mapSystem(part, redact))
  event.messages = event.messages.map((message) => ({
    ...message,
    content: message.content.map((part) => mapPart(part, redact)),
  }))
  if (event.model.providerID === "claude-agent") {
    // The adapter may already have copied these prompts in an earlier hook.
    for (const key of ["claudeCodeAgent", "claudeCodeInstructions"]) {
      if (typeof event.options[key] === "string") event.options[key] = redact(event.options[key])
    }
  }
}
