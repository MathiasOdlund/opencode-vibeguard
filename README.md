English | [中文](README-zh.md)

# VibeGuard for OpenCode 2

This is the OpenCode 2 port of [inkdust2021/opencode-vibeguard](https://github.com/inkdust2021/opencode-vibeguard). It replaces configured strings in model-bound text with session-specific placeholders, then translates known placeholders back to plaintext in tool arguments before execution. For example, an email can appear as `__VG_EMAIL_0123456789ab__` to the model while the local tool receives the actual address.

**Unlike the V1 plugin, this port does not rewrite completed assistant replies.** If the model quotes a placeholder, it stays a placeholder in the transcript. OpenCode 2 has request and tool hooks, but no provider-independent replacement for V1's `experimental.text.complete`.

## Install

Add the **fork**, not the upstream V1 npm package, to the `plugins` array in your project's `opencode.jsonc`:

```jsonc
{
  "plugins": ["github:MathiasOdlund/opencode-vibeguard"]
}
```

Alternatively, clone this repository and point `plugins` at its **directory**. Relative paths resolve from the OpenCode config file; do not point at `src/index.js`.

```jsonc
{
  "plugins": ["./opencode-vibeguard"]
}
```

## Configure

The plugin does nothing unless it finds an enabled configuration. Start with a synthetic value in a `vibeguard.config.json` file in the project where you run OpenCode:

```json
{
  "enabled": true,
  "patterns": {
    "keywords": [{ "value": "demo-private-address", "category": "PRIVATE" }]
  }
}
```

The lookup order is `OPENCODE_VIBEGUARD_CONFIG`, `./vibeguard.config.json`, `./.opencode/vibeguard.config.json`, then `~/.config/opencode/vibeguard.config.json`. See [the example configuration](./vibeguard.config.json.example) for regexes, built-in patterns, exclusions, a custom prefix, and mapping limits. Do not commit a config containing real secrets.

Keep secret keywords that must not be committed in the per-user file `~/.config/opencode/vibeguard.local.json`, outside your repository. For example (replace the placeholder locally, never commit the real value):

```json
{
  "patterns": {
    "keywords": [{ "value": "REPLACE_WITH_YOUR_SECRET", "category": "SECRET" }]
  }
}
```

After loading the first main config above, VibeGuard appends the local file's `patterns.keywords`, `patterns.regex`, and `patterns.exclude` arrays. Other local settings, including `builtin` and `enabled`, are ignored. The local file alone does not enable the plugin; missing or invalid local files are silently ignored.

Set `OPENCODE_VIBEGUARD_DEBUG=1` in the server environment or add `"debug": true` to the plugin config to log activation, main/local config paths, pattern entry counts, and match counts without logging pattern or matched values.

## What this protects

- Redaction works on the outgoing session request, not the database. User input and tool output can remain plaintext locally. Rules apply to message and system text and to string values in supported tool payloads, not JSON keys, tool schemas, authentication headers, or the bytes of attachments.
- Tool argument restoration is intentional: a tool can receive, store, or transmit the real value. Keep OpenCode permissions in place and use trusted tools. This is not a network filter.
- Mappings are in memory and scoped to a session. Restarting or unloading the plugin, expiration, or eviction can leave an old placeholder unresolvable.
- A new compaction normally runs with redacted history. If a previous checkpoint contains a match, OpenCode 2.4.3 can reload the unredacted checkpoint after the hook. VibeGuard stops that compaction rather than risk sending it.
- Reasoning signed by the provider (or carried as a native/encrypted copy) is replayed unchanged, because editing it would break the provider's proof. VibeGuard only restores placeholders in local tool input, so any value in such reasoning was written by the provider itself. Unsigned reasoning is redacted like other text.
- The hooks cover model calls made by an OpenCode **session**, not standalone generation by other plugins or opaque provider metadata.

See the OpenCode [server hooks](https://opencode.ai/docs/build/plugins/server) and [plugin migration guide](https://opencode.ai/docs/build/plugins/migrate-v1) for the V2 contracts.

## Run the tests

```sh
npm test                           # unit tests
node --test integration/opencode.mjs  # requires OpenCode 2.4.3 on PATH
```

The integration test starts a private OpenCode server and a loopback model provider. It checks the raw requests for the initial prompt, tool continuation, title, transient generation, compaction, and a turn after compaction. A real `read` call must open a plaintext-named file even though the provider sees only its placeholder. The test also checks that a repeat compaction with a sensitive checkpoint stops before another provider request. No provider account is required.
