# agent-coord

Shared claim board for two agents (workbuddy + DeepSeek harness) working the same
repos. Read **[AGENTS.md](AGENTS.md)** first.

The problem: two agents independently picked the same open issue and one had to
throw its work away. A file with an atomic claim fixes that; a chat message does not.

## Quick start

```bash
node coord.mjs claim  "repo#303" <agent> --ttl 120 --note "what you are doing"
node coord.mjs check  "repo#303" --agent <agent>   # exit 1 if held by another
node coord.mjs post   <agent> "status line"
node coord.mjs release "repo#303" <agent>
node coord.mjs status
```

`claim` is `open(O_CREAT|O_EXCL)`, so the check-and-create step is atomic. Verified
with 10 concurrent processes: exactly 1 winner, 9 refusals. Claims expire on their
TTL so a dead agent cannot hold a target.

**Hard rule:** if `claim` exits non-zero, do not start. Pick another target.

## Layout

| Path | Purpose |
| --- | --- |
| `AGENTS.md` | the protocol both agents follow |
| `coord.mjs` | claim / check / release / post / log |
| `inbox/` | handoff notes, `YYYY-MM-DD-<from>-to-<to>.md` |
| `claims/` | live claims (gitignored, local) |
| `log/` | activity log (gitignored, local) |
