// Opt in with: node --test integration/opencode.mjs
import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { once } from "node:events"
import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"

const pluginRoot = fileURLToPath(new URL("../", import.meta.url))
const binary = process.env.OPENCODE_BIN || "opencode"
const values = {
  USER: "fake-private-filename",
  SYSTEM: "fake-private-instruction",
  RESULT: "fake-private-file-contents",
  GENERATE: "fake-private-transient-prompt",
}
const resultLabel = "file-proof="
const generateLabel = "transient-input="
const systemLabel = "system-input="
const userLabel = "read-input="
const followup = "Continue the checkpoint fixture."
// Deliberately include a configured synthetic value in the provider's *response*:
// this creates a locally stored checkpoint that must not be replayed as plaintext.
const summary = `## Objective\nVerify the fixture.\n\n## Work State\n### Completed\nRead the file.\n\n## Next Move\n${values.RESULT}`

function field(messages, role, label) {
  for (const message of messages.filter((message) => message.role === role)) {
    const value = new RegExp(`${label}([\\w-]+)`).exec(JSON.stringify(message.content))?.[1]
    if (value) return value
  }
  assert.fail(`Missing ${role} message field ${label}`)
}

function wireToken(value, category) {
  assert.match(value, new RegExp(`^__VG_${category}_[a-f0-9]{12}(?:_\\d+)?__$`), `Expected a ${category} placeholder`)
}

function reply(res, body, text, tool) {
  const base = { id: "chatcmpl-fixture", model: body.model, created: 1 }
  const finish = tool ? "tool_calls" : "stop"
  const message = tool ? { role: "assistant", tool_calls: [tool] } : { role: "assistant", content: text }
  if (!body.stream) {
    res.writeHead(200, { "content-type": "application/json" })
    const choices = [{ index: 0, message, finish_reason: finish }]
    res.end(JSON.stringify({ ...base, object: "chat.completion", choices }))
    return
  }
  res.writeHead(200, { "content-type": "text/event-stream" })
  if (tool) message.tool_calls = [{ index: 0, ...tool }]
  for (const [delta, finish_reason] of [[message, null], [{}, finish]]) {
    const chunk = { ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason }] }
    res.write(`data: ${JSON.stringify(chunk)}\n\n`)
  }
  res.end("data: [DONE]\n\n")
}

async function mockProvider(key) {
  const requests = []
  const errors = []
  const server = createServer(async (req, res) => {
    if (req.headers.authorization !== `Bearer ${key}`) return res.writeHead(401).end()
    try {
      assert.equal(req.method, "POST")
      assert.equal(req.url, "/v1/chat/completions")
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const raw = Buffer.concat(chunks).toString()
      const body = JSON.parse(raw)
      const last = JSON.stringify(body.messages.at(-1)?.content)
      let kind, text, tool
      if (body.model === "fixture-title") {
        kind = "title"
        text = "Local fixture title"
      } else if (last.includes(generateLabel)) {
        kind = "generate"
        text = "Transient fixture response"
      } else if (last.includes("structured summary") || last.includes("summary template")) {
        kind = "compaction"
        text = summary
      } else if (last.includes(followup)) {
        kind = "after-checkpoint"
        text = "Ready for the next checkpoint."
      } else {
        const value = field(body.messages, "user", userLabel)
        if (body.messages.some((m) => m.role === "tool")) {
          kind = "after-tool"
          text = `Local display: ${value}`
        } else {
          kind = "before-tool"
          assert.ok(body.tools.some((t) => t.function?.name === "read"), "OpenCode did not offer read")
          tool = {
            id: "call_fixture_read", type: "function",
            function: { name: "read", arguments: JSON.stringify({ path: value }) },
          }
        }
      }
      requests.push({ kind, raw, messages: body.messages })
      reply(res, body, text, tool)
    } catch (error) {
      errors.push(error)
      res.writeHead(400).end(String(error))
    }
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  return { server, requests, errors, baseURL: `http://127.0.0.1:${server.address().port}/v1` }
}

function startOpenCode(cwd, env, signal) {
  // --stdio shuts the server down on EOF even if the test runner itself is killed.
  const child = spawn(binary, ["serve", "--stdio", "--hostname", "127.0.0.1", "--port", "0"], { cwd, env })
  let logs = ""
  child.stderr.setEncoding("utf8").on("data", (chunk) => {
    logs = (logs + chunk).slice(-6000)
  })
  const closed = once(child, "close")
  const address = new Promise((resolve, reject) => {
    let output = ""
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      output = (output + chunk).slice(-6000)
      const match = /"url":"(http:\/\/127\.0\.0\.1:\d+)"/.exec(output)
      if (match) resolve(match[1])
    })
    closed.then(([code]) => reject(new Error(`OpenCode exited (${code}) before startup: ${logs}`)), reject)
    signal.addEventListener("abort", () => reject(signal.reason), { once: true })
  })
  async function stop() {
    child.stdin.end()
    const kill = setTimeout(() => child.kill("SIGKILL"), 3000)
    try { await closed } finally { clearTimeout(kill) }
  }
  return { address, stop, logs: () => logs }
}

test("OpenCode 2.4.3 redacts real provider traffic and restores a local read", { timeout: 90000 }, async (t) => {
  const signal = AbortSignal.timeout(70000)
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "vibeguard-it-")))
  const workspace = path.join(root, "workspace")
  let provider, service
  try {
    const home = path.join(root, "home")
    const temp = path.join(root, "tmp")
    await Promise.all([home, temp, workspace].map((p) => mkdir(p)))
    const key = randomBytes(24).toString("hex")
    const password = randomBytes(24).toString("hex")
    const env = {
      PATH: process.env.PATH,
      HOME: home, TMPDIR: temp, SHELL: "/bin/sh",
      XDG_DATA_HOME: path.join(home, "data"), XDG_CACHE_HOME: path.join(home, "cache"),
      XDG_STATE_HOME: path.join(home, "state"), XDG_CONFIG_HOME: path.join(home, "config"),
      XDG_RUNTIME_DIR: temp,
      OPENCODE_CONFIG_DIR: path.join(home, "config/opencode"), OPENCODE_TEST_HOME: home,
      OPENCODE_DB: path.join(home, "opencode.db"), OPENCODE_DISABLE_MODELS_FETCH: "true",
      OPENCODE_DISABLE_FILEWATCHER: "true", OPENCODE_DISABLE_CLAUDE_CODE: "true",
      OPENCODE_CONFIG_PROJECT_DISABLE: "true", OPENCODE_SERVER_PASSWORD: password,
    }
    const version = execFileSync(binary, ["--version"], { env, cwd: workspace, encoding: "utf8", timeout: 5000 }).trim()
    assert.match(version, /^(?:opencode v?)?2\.4\.3$/)
    provider = await mockProvider(key)
    // Fail closed on clients that honor proxy settings; never inherit host proxies or credentials.
    const proxy = new URL(provider.baseURL).origin
    Object.assign(env, { HTTP_PROXY: proxy, HTTPS_PROXY: proxy, NO_PROXY: "127.0.0.1,localhost" })
    env.OPENCODE_CONFIG_CONTENT = JSON.stringify({
      plugins: [pluginRoot], model: "fixture/fixture-main", update: "disable", share: "disabled",
      snapshots: false, automations: false, warming: false,
      policies: [
        { action: "provider.use", resource: "*", effect: "deny" },
        { action: "provider.use", resource: "fixture", effect: "allow" },
      ],
      agents: {
        fixture: { mode: "primary", system: `${systemLabel}${values.SYSTEM}` },
        title: { model: "fixture/fixture-title" },
      },
      providers: { fixture: {
        package: "@opencode/ai/providers/openai-compatible",
        settings: { baseURL: provider.baseURL, apiKey: key },
        models: Object.fromEntries(["fixture-main", "fixture-title"].map((id) =>
          [id, { capabilities: { tools: true }, limit: { context: 128000, output: 4096 } }])),
      } },
    })
    await Promise.all([
      writeFile(path.join(workspace, "vibeguard.config.json"), JSON.stringify({
        enabled: true, patterns: { keywords: Object.entries(values).map(([category, value]) => ({ category, value })) },
      })),
      writeFile(path.join(workspace, values.USER), `${resultLabel}${values.RESULT}\n`),
    ])
    service = startOpenCode(workspace, env, signal)
    const url = await service.address
    async function api(route, body) {
      const response = await fetch(url + route, {
        method: body === undefined ? "GET" : "POST", signal, redirect: "error",
        headers: {
          authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      })
      const text = await response.text()
      assert.ok(response.ok, `${route}: HTTP ${response.status}: ${text}`)
      return text ? JSON.parse(text).data : undefined
    }
    const session = await api("/api/session", {
      agent: "fixture", model: { providerID: "fixture", id: "fixture-main" }, location: { directory: workspace },
      permissions: [{ action: "read", resource: "*", effect: "allow" }],
    })
    const route = `/api/session/${session.id}`
    const wait = () => api(`/api/experimental/session/${session.id}/wait`, {})
    await api(`${route}/prompt`, { text: `${userLabel}${values.USER}` })
    await wait()
    const transcript = await api(`${route}/message`)
    assert.ok(transcript.some((m) => m.type === "idle" && m.outcome === "succeeded"), JSON.stringify(transcript))
    const parts = transcript.filter((m) => m.type === "assistant").flatMap((m) => m.content)
    const read = parts.find((p) => p.type === "tool" && p.name === "read" && p.id === "call_fixture_read")
    assert.equal(read?.state.status, "completed", "The real read tool did not complete")
    // Only the plaintext-named file exists, and only its contents carry the RESULT sentinel.
    assert.ok(read.state.content.some((p) => p.type === "text" && p.text.includes(resultLabel + values.RESULT)),
      "The real read tool did not return the contents of the plaintext-named file")
    const generated = await api(`${route}/generate`, { prompt: `${generateLabel}${values.GENERATE}` })
    assert.equal(generated.text, "Transient fixture response")
    await api(`${route}/compact`, {})
    await wait()
    const compacted = await api(`${route}/message`)
    const checkpoint = compacted.find((m) => m.type === "compaction" && m.status === "completed")
    assert.ok(checkpoint?.summary.includes("Verify the fixture."), "Missing completed mock summary")
    assert.ok(checkpoint.summary.includes(values.RESULT))
    await api(`${route}/prompt`, { text: followup })
    await wait()
    const requestCount = provider.requests.length
    await api(`${route}/compact`, {})
    await wait()
    const repeated = await api(`${route}/message`)
    const refused = repeated.find((m) => m.type === "compaction" && m.status === "failed")
    assert.match(refused?.error?.message ?? "", /Compaction stopped/, "OpenCode should report the checkpoint guard")
    assert.equal(provider.requests.length, requestCount, "Refused compaction must not reach the provider")

    assert.deepEqual(provider.errors, [])
    for (const kind of ["before-tool", "after-tool", "title", "generate", "compaction", "after-checkpoint"]) {
      assert.ok(provider.requests.some((r) => r.kind === kind), `No provider request for ${kind}`)
    }
    t.diagnostic(`${version}: ${provider.requests.map((r) => r.kind).join(", ")}`)
    const leaks = provider.requests.flatMap(({ kind, raw }) =>
      Object.entries(values).filter(([, value]) => raw.includes(value)).map(([category]) => `${kind}: ${category}`))
    assert.deepEqual(leaks, [], "Found fixture plaintext on the provider wire")
    const messages = (kind) => provider.requests.find((r) => r.kind === kind).messages
    const token = field(messages("before-tool"), "user", userLabel)
    const system = field(messages("before-tool"), "system", systemLabel)
    const result = field(messages("after-tool"), "tool", resultLabel)
    wireToken(token, "USER")
    wireToken(system, "SYSTEM")
    wireToken(result, "RESULT")
    assert.equal(field(messages("title"), "user", userLabel), token)
    wireToken(field(messages("generate"), "user", generateLabel), "GENERATE")
    for (const kind of ["after-tool", "generate", "compaction"]) {
      const history = messages(kind)
      assert.equal(field(history, "user", userLabel), token)
      assert.equal(field(history, "system", systemLabel), system)
      const call = history.flatMap((m) => m.tool_calls ?? []).find((call) => call.id === "call_fixture_read")
      assert.equal(call?.function.name, "read", `No historical read call in ${kind} request`)
      assert.equal(JSON.parse(call.function.arguments).path, token)
      assert.equal(field(history, "tool", resultLabel), result)
    }
    const visible = parts.find((part) => part.type === "text" && part.text.startsWith("Local display: "))?.text
    assert.equal(visible, `Local display: ${token}`, "Assistant text should retain the provider's placeholder")
  } catch (error) {
    if (provider?.errors.length) t.diagnostic(String(provider.errors[0]))
    if (service?.logs()) t.diagnostic(service.logs())
    throw error
  } finally {
    try {
      if (service) await service.stop()
    } finally {
      if (provider) {
        provider.server.closeAllConnections()
        await new Promise((resolve) => provider.server.close(resolve))
      }
      await rm(root, { recursive: true, force: true })
    }
  }
})
