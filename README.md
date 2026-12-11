# Claude Cost

A token and cost meter for Claude Code: one line under every reply, plus a per-session event log you can review later.

```
💰 Session 1.51$ · 🔄 Turn 0.08$ | 🆕 New 1.1k/0.01$ | 📖 Cache read 286.3k/0.07$ | 📝 Cache write 2.8k/0.0080$ | 🎯 Hit 99% | 🧠 Ctx 41% | 🕒 12s
```

Plain style (`style` = `plain`):

```
Session Cost: 1.51$ | NewTokens: 1.1k/0.01$ | CachedReadTokens: 286.3k/0.07$ | CachedWriteTokens: 2.8k/0.0080$ | Cache Hit Rate: 99%
```

Claude Cost makes no model calls, no network requests and spends no extra tokens. It reads Claude Code's own accounting.

## Requirements

- Claude Code 2.1.294 or newer.
- Automatic cleanup of old logs needs Claude Code 2.1.339 or newer. Older versions skip cleanup quietly.
- Works in the Claude Code terminal and in the VS Code panel.

## Install

### In VS Code

Run these commands in the VS Code integrated terminal (or another command-line
terminal where the `claude` command is available):

```sh
claude plugin marketplace add Eric2XU/vscode-claude-cost
claude plugin install cost-meter@claude-cost
```
Note if Claude CLI AND Git are not installed you can install using these command on modern Windows: 
```
winget install --id Anthropic.ClaudeCode --exact --source winget --accept-package-agreements --accept-source-agreements
winget install --id Git.Git -e --source winget --accept-package-agreements --accept-source-agreements
```

Choose user scope. Then start a new session; the footer appears after the next reply.

### In the native Claude Code terminal

The following slash commands work in Claude Code's native terminal, not in the
VS Code panel:

```
/plugin marketplace add Eric2XU/vscode-claude-cost
/plugin install cost-meter@claude-cost
```

Choose user scope. Then start a new session; the footer appears after the next reply.

### From a local clone

Add the plugin folder to the `env` block of `~/.claude/settings.json`. Merge the entry into the file; do not replace the whole file:

```json
{
  "env": {
    "CLAUDE_CODE_PLUGIN_DIRS": "C:\\path\\to\\claude-cost\\plugin"
  }
}
```

This works in the user settings file only, not in a project's settings. To try it once without installing, run `claude --plugin-dir ./plugin` from the repo root.

### Update

These slash commands work in Claude Code's native terminal:

```
/plugin marketplace update claude-cost
/plugin update cost-meter@claude-cost
```

Then start a new session. If a command is unclear, run `/plugin` in Claude Code and look there.

## What the numbers mean

| Field | Meaning |
| --- | --- |
| 💰 Session | Session total so far. Exact, the same ledger as `/cost`. Subagents included. |
| 🔄 Turn | How much the session total grew in the latest turn. Subagents included. |
| 🆕 New | Uncached input and output tokens of the turn (with its subagents), and their estimated cost. |
| 📖 Cache read | Tokens read from the prompt cache this turn, and their estimated cost. |
| 📝 Cache write | Tokens written to the prompt cache this turn, and their estimated cost. |
| 🎯 Hit | Cache reads ÷ (new input + cache reads + cache writes). |
| 🧠 Ctx | Context window use after the turn. |
| 🕒 | The turn's wall-clock time. |

The session total is exact. Per-category dollar amounts are estimates: the exact turn cost split by standard price ratios (cache read 0.1×, cache write 1.25×, input 1×, output 5×).

The hit rate is usually 95% or more in long sessions. It is lower in a session's first turns, before the cache has filled.

## Settings

Set these in `/config`, or under `pluginConfigs["cost-meter"].options` in `settings.json`.

| Option | Values | Default | Effect |
| --- | --- | --- | --- |
| `display` | `auto`, `text`, `file-only` | `auto` | `file-only` hides the footer but still writes the log. |
| `style` | `emoji`, `plain` | `emoji` | Footer style (see the examples above). |
| `retention` | `7`, `14`, `30`, `60`, `90`, `keep` | `30` | Days to keep event logs. |

`/meter` prints the current session's tokens by model, today's cost, and where its log is.

## The event log

Each session writes its log to:

```
~/.claude/cost-meter/logs/<session-id>/0001.jsonl
~/.claude/cost-meter/logs/<session-id>/0002.jsonl
...
```

Each line is one JSON event with `v` (log schema version) and `t` (time). Lines are only added. A new chunk file starts every 50 lines.

| Event | When it is written |
| --- | --- |
| `start` | Session start: plugin and engine versions, cost so far, turns so far, cache TTL. |
| `turn` | Each turn: turn number, end reason, duration, idle time before it, own and subagent tokens, cost before, after and for the turn, the estimated split, cache hit rate, context use, rate limits, prompt cache state (on engines that report it), and tool call counts by name. |
| `turn_nousage` | A turn that ended with nothing counted, such as an interrupt or an API error. |
| `agent` | Each subagent turn. |
| `compact` | A context compaction: trigger, context before and after, summarizer tokens. |
| `anomaly` | Something does not add up. Kinds: `no_cost`, `usage_read_failed`, `negative_delta`; at session end also `unreconciled`, `unabsorbed_spend`, `pending_at_end`. |
| `groom` | A cleanup run removed N files. |
| `end` | Session end: reason, final cost, books. |

A typical turn adds about 700 bytes, so a 50-turn session is about 40 KB.

The log is for review and validation. You can hand the files to Claude and ask it to check the cost accounting or to find expensive turns.

### Retention

Once a day, at session start, the plugin deletes log files it wrote that are older than the `retention` setting (default 30 days). It only deletes `NNNN.jsonl` chunks inside `logs/<session-id>/`. It never deletes the running session's files or any other file. A session's log is removed only when its newest chunk is past the cutoff. Each run removes at most 500 files. Cleanup needs Claude Code 2.1.339 or newer.

## Privacy

Everything comes from Claude Code's local accounting. There are no extra model calls and no network requests.

The log holds token counts, costs, durations, ids, the model name, tool names (never arguments), and a few enum-like engine fields (compaction trigger, cache miss causes). It never holds prompts, replies, tool arguments or secrets.

## Uninstall

This slash command works in Claude Code's native terminal:

```
/plugin uninstall cost-meter
```

Or remove the `CLAUDE_CODE_PLUGIN_DIRS` entry if you installed from a local clone. To also remove the logs, delete `~/.claude/cost-meter/`.

## Development

```
claude plugin validate plugin/.claude-plugin/plugin.json
claude plugin test plugin
```

The retention tests need a Claude Code that has `$.fs.remove` (2.1.339 or newer).

Code map:

- `plugin/hooks/register.ts`: hooks.
- `plugin/hooks/format.ts`: formatting, cache hit rate, cost split.
- `plugin/hooks/ledger.ts`: event log helpers, anomaly checks, retention.
- `plugin/hooks/*.test.ts`: tests.

The mod API types are generated by Claude Code under `plugin/.claude-plugin/types/`. That folder is gitignored and large; grep it rather than reading it.

## License

MIT. See [LICENSE](LICENSE). Copyright Eric Weintraub.
