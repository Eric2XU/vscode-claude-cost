# claude-cost

One Claude Code plugin (a function-hook "mod", early-access API that may change between releases) in `plugin/`. After each reply it shows a footer line with session and turn cost, and it writes a per-session event log to `~/.claude/cost-meter/`. No model calls, no network, no extra token spend.

Repo root: `.claude-plugin/marketplace.json` makes the repo installable with `/plugin marketplace add`. Repo-level docs: `README.md`.

Setup: load the `plugin-authoring` skill to generate the mod API types under `plugin/.claude-plugin/types/` (gitignored). Grep them; the file is large.

## Code map

- `plugin/.claude-plugin/plugin.json`: plugin manifest.
- `plugin/hooks/register.ts`: entry point, hooks, groom (cleanup).
- `plugin/hooks/format.ts`: formatting, cache hit rate, cost split.
- `plugin/hooks/ledger.ts`: event log helpers, anomaly checks, retention.
- `plugin/hooks/*.test.ts`: tests.

## Accounting rules

- The session cost is exact: `$.session.usage().cost.usd`.
- A turn's cost is the growth of that total, so it includes subagents.
- Subagent tokens are buffered in `Totals.pending` and folded into the next main-loop turn, so a turn's tokens and cost cover the same work.
- `turn.complete` usage already sums every API response in the turn. Don't sum it again.
- Per-category dollars are estimates (`splitCost` price ratios). Never hardcode per-model prices.
- Cache hit rate = cacheRead / (input + cacheRead + cacheWrite), in both the footer and the log.

## Rules

- Never write prompts, replies, tokens or secrets to disk or to logs.
- Logs hold counts, costs, durations, ids, the model name, and tool names (never arguments). They may also hold enum-like engine fields (compaction trigger, cache miss causes). Never free text.
- Ask before editing `~/.claude/settings.json` or any other file outside this repo. Merge into such files; don't overwrite them.
- Use only the stable API surface. No `enabledApiProposals`.

## Verify

- `claude plugin validate plugin/.claude-plugin/plugin.json`
- `claude plugin test plugin`
- The retention tests need a Claude Code that has `$.fs.remove` (2.1.339 or newer). Check `claude --version`; if the `claude` on PATH is older, run the tests with a newer build.
- Report pass/fail and the first relevant error, not full logs.
