import assert from "node:assert/strict"
import { EventEmitter, on } from "node:events"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import plugin from "opencode-vibeguard"

const sample = "demo@example.test"
const config = {
  enabled: true,
  patterns: { builtin: ["email"], exclude: ["public@example.test"] },
}

async function setup(t, settings, history = []) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "vibeguard-unit-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  t.mock.method(os, "homedir", () => directory)
  const file = path.join(directory, "vibeguard.config.json")
  const previous = process.env.OPENCODE_VIBEGUARD_CONFIG
  process.env.OPENCODE_VIBEGUARD_CONFIG = file
  t.after(() => {
    if (previous === undefined) delete process.env.OPENCODE_VIBEGUARD_CONFIG
    else process.env.OPENCODE_VIBEGUARD_CONFIG = previous
  })
  if (settings) await writeFile(file, JSON.stringify(settings))
  const hooks = { session: {}, tool: {} }
  const bus = new EventEmitter()
  const domain = (name) => ({
    hook(kind, callback) { hooks[name][kind] = callback },
  })
  const cleanup = await plugin.setup({
    location: { directory }, session: { ...domain("session"), context: () => history }, tool: domain("tool"),
    event: { async *subscribe({ signal }) {
      for await (const [event] of on(bus, "deletion", { signal })) yield event
    } },
  })
  if (cleanup) t.after(cleanup)
  return { ...hooks, cleanup, bus }
}

function request(sessionID, text) {
  return {
    sessionID,
    model: { providerID: "test", id: "local" },
    system: [{ type: "text", text }],
    messages: [{ role: "user", content: [{ type: "text", text }] }],
    options: {},
  }
}

test("all four request kinds use the session's mappings, including title without an agent", async (t) => {
  const hooks = await setup(t, config)
  const tokens = []
  for (const kind of ["context", "compaction", "generate", "title"]) {
    const event = request("session-a", `${sample} public@example.test`)
    const original = event.messages
    await hooks.session[kind](event)
    const token = event.system[0].text.split(" ")[0]
    assert.match(token, /^__VG_EMAIL_[0-9a-f]{12}__$/)
    tokens.push(token)
    assert.equal(event.messages[0].content[0].text, `${token} public@example.test`)
    assert.equal(original[0].content[0].text, `${sample} public@example.test`)
  }
  assert.equal(new Set(tokens).size, 1)
  const other = request("session-b", sample)
  hooks.session.context(other)
  assert.notEqual(other.system[0].text, tokens[0])

  const execute = hooks.tool["execute.before"]
  const original = { nested: [tokens[0] + tokens[0], { text: tokens[0] }] }
  const call = { sessionID: "session-a", input: original, id: "call", tool: "echo" }
  execute(call)
  assert.deepEqual(call.input, { nested: [sample + sample, { text: sample }] })
  assert.equal(original.nested[1].text, tokens[0])
  for (const sessionID of ["session-b", undefined]) {
    const foreign = { sessionID, input: tokens[0] }
    execute(foreign)
    assert.equal(foreign.input, tokens[0])
  }
  const scalar = { sessionID: "session-a", input: tokens[0] }
  execute(scalar)
  assert.equal(scalar.input, sample)
  hooks.cleanup()
  scalar.input = tokens[0]
  execute(scalar)
  assert.equal(scalar.input, tokens[0])
})

test("replay redacts V2 tool and history payloads, not protocol fields or stored objects", async (t) => {
  const hooks = await setup(t, config)
  const event = request("session", sample)
  const file = { type: "file", name: sample, uri: "data:image/png;base64,AA==", mime: "image/png" }
  const proof = { example: { signature: sample } }
  const call = { type: "tool-call", name: "echo", id: sample, namespace: "demo", providerMetadata: proof }
  const result = (type, value) => ({ type: "tool-result", name: "echo", id: sample, result: { type, value } })
  const content = [
    { type: "reasoning", text: sample },
    { type: "compaction", provider: "demo", text: sample },
    { type: "compaction", provider: "demo", encrypted: sample },
    { type: "media", filename: sample, media: { mediaType: file.mime, source: { type: "base64", data: "AA==" } } },
    { ...call, input: { nested: [sample, 7] } }, { ...call, input: sample },
  ]
  const tools = [
    result("json", { entries: [sample, true] }),
    result("text", sample),
    result("content", [{ type: "text", text: sample }, file]),
    result("error", { error: { type: sample, message: sample, response: { body: sample } }, content: [file] }),
  ]
  event.messages = [
    { role: "system", content: [{ type: "text", text: sample }] },
    { role: "assistant", id: sample, content, metadata: { local: sample } },
    { role: "tool", content: tools },
  ]
  const stored = event.messages
  const snapshot = structuredClone(stored)
  hooks.session.context(event)
  const token = event.system[0].text
  const [system, assistant, tool] = event.messages
  assert.equal(system.content[0].text, token)
  assert.deepEqual(assistant, { ...stored[1], content: [
    { ...content[0], text: token }, { ...content[1], text: token }, content[2], { ...content[3], filename: token },
    { ...call, input: { nested: [token, 7] } }, { ...call, input: token },
  ] })
  assert.deepEqual(tool.content, [
    result("json", { entries: [token, true] }),
    result("text", token),
    result("content", [{ type: "text", text: token }, { ...file, name: token }]),
    result("error", { error: { type: sample, message: token, response: { body: token } }, content: [{ ...file, name: token }] }),
  ])
  assert.deepEqual(stored, snapshot)
})

test("signed or natively copied reasoning is replayed unchanged instead of stopping the session", async (t) => {
  const hooks = await setup(t, config)
  const event = request("session", "safe")
  const signed = { type: "reasoning", text: sample, providerMetadata: { demo: { signature: "opaque" } } }
  const encrypted = { type: "reasoning", text: sample, encrypted: "opaque" }
  const plain = { type: "reasoning", text: sample }
  event.messages = [{ role: "assistant", content: [signed, encrypted, plain] }]
  hooks.session.context(event)
  const [first, second, third] = event.messages[0].content
  assert.deepEqual(first, signed)
  assert.deepEqual(second, encrypted)
  assert.match(third.text, /^__VG_EMAIL_[0-9a-f]{12}__$/)
})

test("alternate system instruction representations contain only masked text", async (t) => {
  const hooks = await setup(t, config)
  const event = request("session", sample)
  event.model.providerID = "claude-agent"
  event.options = { claudeCodeAgent: sample, claudeCodeInstructions: sample, unrelated: sample }
  const source = { key: "instructions/user", text: sample }
  event.system[0].metadata = { experimental: { instructions: [source] } }
  hooks.session.generate(event)
  const { text, metadata } = event.system[0]
  assert.notEqual(text, sample)
  assert.deepEqual(metadata.experimental.instructions, [{ key: source.key, text }])
  assert.deepEqual(event.options, { claudeCodeAgent: text, claudeCodeInstructions: text, unrelated: sample })
  assert.equal(source.text, sample)
})

test("compaction fails closed if the core could rebuild masked checkpoint text from disk", async (t) => {
  const history = [{ type: "user", id: "prompt" }, { type: "compaction", id: "checkpoint" }]
  const hooks = await setup(t, config, history)
  const event = request("session", sample)
  event.messages[0].id = "checkpoint"
  await assert.rejects(hooks.session.compaction(event), /Compaction stopped/)
  const ordinary = request("session", sample)
  ordinary.messages[0].id = "prompt"
  await hooks.session.compaction(ordinary)
  assert.notEqual(ordinary.messages[0].content[0].text, sample)
})

test("custom pattern matching a token fragment cannot mask an issued token twice", async (t) => {
  const hooks = await setup(t, {
    enabled: true, placeholder_prefix: "$VG+",
    patterns: { regex: [{ pattern: "[a-f0-9]{12}", category: "TOKEN" }] },
  })
  const original = "0123456789ab"
  const event = request("session", original)
  hooks.session.context(event)
  const token = event.system[0].text
  assert.match(token, /^\$VG\+TOKEN_[a-f0-9]{12}__$/)
  event.system[0].text = `${token} ${original}`
  hooks.session.context(event)
  assert.equal(event.system[0].text, `${token} ${token}`)
})

test("deleting a session releases its mappings even with expiry disabled", async (t) => {
  const hooks = await setup(t, { ...config, session: { ttl: "0s" } })
  const event = request("gone", sample)
  hooks.session.context(event)
  const token = event.system[0].text
  hooks.bus.emit("deletion", { type: "session.deleted", data: { sessionID: "gone" } })
  await new Promise((resolve) => setImmediate(resolve))
  const call = { sessionID: "gone", input: token }
  hooks.tool["execute.before"](call)
  assert.equal(call.input, token)
})

for (const [name, settings] of [["missing", undefined], ["disabled", { ...config, enabled: false }], ["empty rules", { enabled: true }]]) {
  test(`configuration: ${name} registers no hooks`, async (t) => {
    const hooks = await setup(t, settings)
    assert.deepEqual(hooks.session, {})
    assert.deepEqual(hooks.tool, {})
    assert.equal(hooks.cleanup, undefined)
  })
}
