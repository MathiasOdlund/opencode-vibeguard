import { loadConfig } from "./config.js"
import { mapTextValues } from "./deep.js"
import { redactText } from "./engine.js"
import { buildPatternSet } from "./patterns.js"
import { redactRequest } from "./request.js"
import { restoreText } from "./restore.js"
import { PlaceholderSession } from "./session.js"

export default {
  id: "opencode-vibeguard",
  async setup(ctx) {
    const config = await loadConfig(ctx.location.directory)
    const debug = Boolean(process.env.OPENCODE_VIBEGUARD_DEBUG) || config.debug
    if (debug) {
      const counts = ["keywords", "regex", "exclude"]
        .map((key) => `${key}=${Array.isArray(config.patterns[key]) ? config.patterns[key].length : 0}`)
        .join(" ")
      console.error(`[opencode-vibeguard] ${config.enabled ? "enabled" : "disabled"} config=${config.loadedFrom} local=${config.loadedLocalFrom} ${counts}`)
    }
    if (!config.enabled) return
    const patterns = buildPatternSet(config.patterns)
    if (!patterns.keywords.length && !patterns.regex.length) return

    const sessions = new Map()
    const beforeRequest = (event) => {
      if (!event.sessionID) throw new Error("[opencode-vibeguard] Model request is missing its session ID")
      let session = sessions.get(event.sessionID)
      if (!session) {
        session = new PlaceholderSession(config)
        sessions.set(event.sessionID, session)
      }
      session.cleanup()
      let matches = 0
      redactRequest(event, (text) => {
        const result = redactText(text, patterns, session)
        matches += result.matches.length
        return result.text
      })
      if (debug && matches) console.error(`[opencode-vibeguard] Redacted ${matches} matches`)
    }

    // OpenCode scopes registrations to this plugin and disposes them on unload.
    for (const kind of ["context", "generate", "title"]) await ctx.session.hook(kind, beforeRequest)
    await ctx.session.hook("compaction", async (event) => {
      const first = event.messages[0]
      beforeRequest(event)
      if (event.result || first?.role !== "user" || !first.id) return
      const content = event.messages[0].content
      if (!first.content.some((part, i) => part.type === "text" && part.text !== content[i].text)) return

      // 2.4.3 can rebuild a prior text checkpoint from storage AFTER hooks
      // when shrinking a compaction request. Never send that unmasked retry.
      const history = await ctx.session.context({ sessionID: event.sessionID })
      const stored = history.find((message) => message.id === first.id)
      if (!stored || stored.type === "compaction") {
        throw new Error("[opencode-vibeguard] Compaction stopped: OpenCode may replay an unmasked stored checkpoint")
      }
    })
    await ctx.tool.hook("execute.before", (event) => {
      const session = sessions.get(event.sessionID)
      if (!session) return
      session.cleanup()
      event.input = mapTextValues(event.input, (text) => restoreText(text, session))
    })

    const controller = new AbortController()
    const deletions = ctx.event.subscribe({ types: ["session.deleted"], signal: controller.signal })
    void (async () => {
      for await (const event of deletions) sessions.delete(event.data.sessionID)
    })().catch(() => {
      if (!controller.signal.aborted) console.error("[opencode-vibeguard] Session deletion subscription failed")
    })

    // A session that never makes another request should not retain expired plaintext.
    const sweep = () => {
      for (const [id, session] of sessions) {
        session.cleanup()
        if (session.forward.size === 0) sessions.delete(id)
      }
    }
    const timer = config.ttlMs > 0 ? setInterval(sweep, 60_000).unref() : undefined
    return () => {
      controller.abort()
      if (timer) clearInterval(timer)
      sessions.clear()
    }
  },
}
