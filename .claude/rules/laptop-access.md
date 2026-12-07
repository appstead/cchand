# Access to the laptop (security invariant of cchand)

Always on. The tunnel gives the server a narrow API, not the laptop's disk (see `PLAN.md` → «Доступ до ноута»).

- The client answers only `list`, `get-session <id>`, `get-code <id>`, `confirm-handoff <id>`, `put-session`, `put-code`. Never add a method that reads an arbitrary file or runs an arbitrary command.
- `confirm-handoff` records the handoff only for a session of this machine whose transcript still has the hash `get-session` gave, and that nobody is writing.
- `get-session` carries the transcript and the user's settings by the allowlist of `src/settings.ts`, nothing else; `get-code` only the session's own repository as a git bundle.
- The tunnel is `ssh -R` from the laptop to a Unix socket; the client's own socket is 0600 in a 0700 folder.
- A session id is matched against a strict pattern (UUID) and then looked up in the client's own list; a path from the server is never opened.
- Never read, send or log `~/.claude.json`, `.credentials.json`, MCP configs with tokens, `~/.ssh`, `.env`. Secrets are named by file and kind, never by value, in messages and logs.
- `put-*` writes only under `~/.claude/projects` and the session's repo, checks hashes and the transcript prefix, and never overwrites: the old version is kept as a copy.
- Paths in any archive or manifest: reject `..`, absolute paths, `\`, `C:`, and unknown fields.
- Every request the server makes is written to the laptop's log.
- A change to this list needs a test of the refusal (foreign path, `..`, a secret in the work) in the same commit.
