[中文](./README.zh.md)

# opencode-idle-compact

An OpenCode server plugin (`@opencode/plugin` 2.4.x) that prevents unnecessary prompt-cache rewrite charges when returning to an idle, large session. After a provider's prompt cache expires, sending a new message to a long conversation forces the entire context to be written into cache again—often costing more than the model's output. This plugin intercepts the returning prompt and requests a session compaction before the main model processes the new message.

## How it decides

On every user prompt, the plugin checks four conditions before requesting compaction (`src/decide.ts`, `index.ts`):

- **Top-level sessions only**: Sub-agent sessions (those with a `parentID`) are skipped.
- **Idle duration (`idleMinutes`, default `31`)**: Time since the last assistant message (using `completed`, falling back to `streamed`, `firstToken`, or `created`) must be strictly greater than `idleMinutes`.
- **Context size (`minTokens`, default `60000`)**: The last assistant message's total input tokens (`input + cache.read + cache.write`) must be greater than or equal to `minTokens`.
- **No duplicate compaction**: Skips if the session has already been compacted (manually, automatically, or by this plugin) since the last assistant activity.

If any required session field, timestamp, or token count is missing, the plugin skips safely without blocking the prompt. Invalid option values fall back to their defaults.

## Install

Clone the repository (no build step is required):

```sh
git clone https://github.com/harrythex42/opencode-idle-compact.git
```

Add the plugin directory to `plugins` in `~/.config/opencode/opencode.jsonc` and restart OpenCode:

```jsonc
{
  "plugins": [
    {
      "package": "/path/to/opencode-idle-compact",
      "options": {
        "idleMinutes": 31,
        "minTokens": 60000
      }
    }
  ]
}
```

If you want to keep the default options (`idleMinutes: 31`, `minTokens: 60000`), you can pass the directory path string directly:

```jsonc
{
  "plugins": ["/path/to/opencode-idle-compact"]
}
```

<!-- TODO(author): add a "Results" section with real numbers from your own usage -->

## License

[MIT License](./LICENSE)
