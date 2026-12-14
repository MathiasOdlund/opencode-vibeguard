import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { loadConfig } from "../src/config.js"
import { redactText } from "../src/engine.js"
import plugin from "../src/index.js"
import { buildPatternSet } from "../src/patterns.js"
import { PlaceholderSession } from "../src/session.js"

async function setup(t, main, local) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "vibeguard-config-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  t.mock.method(os, "homedir", () => directory)
  const previous = process.env.OPENCODE_VIBEGUARD_CONFIG
  const previousDebug = process.env.OPENCODE_VIBEGUARD_DEBUG
  delete process.env.OPENCODE_VIBEGUARD_CONFIG
  delete process.env.OPENCODE_VIBEGUARD_DEBUG
  t.after(() => {
    if (previous === undefined) delete process.env.OPENCODE_VIBEGUARD_CONFIG
    else process.env.OPENCODE_VIBEGUARD_CONFIG = previous
    if (previousDebug === undefined) delete process.env.OPENCODE_VIBEGUARD_DEBUG
    else process.env.OPENCODE_VIBEGUARD_DEBUG = previousDebug
  })
  const file = path.join(directory, "vibeguard.config.json")
  const localFile = path.join(directory, ".config", "opencode", "vibeguard.local.json")
  if (main !== undefined) await writeFile(file, JSON.stringify(main))
  if (local !== undefined) {
    await mkdir(path.dirname(localFile), { recursive: true })
    await writeFile(localFile, typeof local === "string" ? local : JSON.stringify(local))
  }
  return { directory, file, localFile }
}

const main = {
  enabled: true,
  patterns: {
    builtin: ["email"],
    keywords: [{ value: "project-private", category: "PRIVATE" }],
    regex: [{ pattern: "project-[0-9]+", category: "ID" }],
    exclude: ["project-123"],
  },
}
const local = {
  enabled: false, debug: true, placeholder_prefix: "IGNORED", session: { ttl: "0s" },
  patterns: {
    builtin: ["ipv4"],
    keywords: [{ value: "local-private", category: "SECRET" }],
    regex: [{ pattern: "local-[0-9]+", category: "ID" }],
    exclude: ["local-123"],
  },
}

test("local patterns append to the first main config without merging other settings or builtin", async (t) => {
  const { directory, file, localFile } = await setup(t, main, local)
  await mkdir(path.join(directory, ".opencode"))
  await writeFile(path.join(directory, ".opencode", "vibeguard.config.json"), JSON.stringify({ enabled: false }))
  const config = await loadConfig(directory)
  assert.equal(config.loadedFrom, file)
  assert.equal(config.loadedLocalFrom, localFile)
  assert.equal(config.enabled, true)
  assert.equal(config.debug, false)
  assert.equal(config.prefix, "__VG_")
  assert.equal(config.ttlMs, 3600000)
  assert.deepEqual(config.patterns, {
    builtin: main.patterns.builtin,
    keywords: [...main.patterns.keywords, ...local.patterns.keywords],
    regex: [...main.patterns.regex, ...local.patterns.regex],
    exclude: [...main.patterns.exclude, ...local.patterns.exclude],
  })
})

for (const [name, value] of [["missing", undefined], ["invalid JSON", "{invalid"], ["non-object", "42"]]) {
  test(`${name} local config leaves the main config unchanged and logs nothing`, async (t) => {
    const { directory, file } = await setup(t, main, value)
    const log = t.mock.method(console, "error", () => {})
    const config = await loadConfig(directory)
    assert.equal(config.loadedFrom, file)
    assert.deepEqual(config.patterns, main.patterns)
    assert.equal(config.loadedLocalFrom, "")
    assert.equal(config.enabled, true)
    assert.equal(log.mock.callCount(), 0)
  })
}

test("local config alone does not enable the plugin or load patterns", async (t) => {
  const { directory } = await setup(t, undefined, { enabled: true, patterns: local.patterns })
  const config = await loadConfig(directory)
  assert.equal(config.enabled, false)
  assert.equal(config.loadedFrom, "")
  assert.equal(config.loadedLocalFrom, "")
  assert.deepEqual(config.patterns, {})
  assert.equal(await plugin.setup({ location: { directory } }), undefined)
})

test("local arrays work without main patterns and non-array entries are ignored", async (t) => {
  const { directory, localFile } = await setup(t, { enabled: true }, {
    patterns: { keywords: local.patterns.keywords, regex: "ignored", exclude: null },
  })
  const config = await loadConfig(directory)
  assert.equal(config.loadedLocalFrom, localFile)
  assert.deepEqual(config.patterns, { keywords: local.patterns.keywords })
})

test("buildPatternSet and redactText mask a local keyword and respect a local exclusion", async (t) => {
  const { directory } = await setup(t, main, local)
  const config = await loadConfig(directory)
  const patterns = buildPatternSet(config.patterns)
  const session = new PlaceholderSession(config)
  const result = redactText("local-private local-123", patterns, session)
  assert.match(result.text, /^__VG_SECRET_[0-9a-f]{12}__ local-123$/)
  assert.equal(result.matches.length, 1)
  assert.equal(session.lookup(result.matches[0].placeholder), "local-private")
})

test("debug reports config paths and entry counts, never pattern values", async (t) => {
  const { directory, file, localFile } = await setup(t, { ...main, enabled: false, debug: true }, local)
  const log = t.mock.method(console, "error", () => {})
  await plugin.setup({ location: { directory } })
  assert.equal(log.mock.callCount(), 1)
  assert.deepEqual(log.mock.calls[0].arguments, [
    `[opencode-vibeguard] disabled config=${file} local=${localFile} keywords=2 regex=2 exclude=2`,
  ])
})

test("debug reports empty config paths and zero counts without a main config", async (t) => {
  const { directory } = await setup(t)
  process.env.OPENCODE_VIBEGUARD_DEBUG = "1"
  const log = t.mock.method(console, "error", () => {})
  await plugin.setup({ location: { directory } })
  assert.deepEqual(log.mock.calls[0].arguments, [
    "[opencode-vibeguard] disabled config= local= keywords=0 regex=0 exclude=0",
  ])
})
