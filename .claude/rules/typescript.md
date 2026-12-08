---
paths:
  - "**/*.{ts,mts,cts}"
---

# TypeScript (cchand)

- Strict compiler: `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`. No `any`.
- No runtime dependencies: Node's standard library only (`node:fs`, `node:child_process`, `node:http`, `node:test`). A dev dependency (the TypeScript compiler) is the only exception.
- Data from outside arrives as `unknown` and is narrowed once, at the boundary: session JSONL lines, the tunnel's requests, manifests, hook payloads, `claude auth status` output, ssh output.
- Edges (fs, child processes, ssh, git, clock) come in as small interfaces where a test needs a fake; tests run with `node --test` and a fake ssh, never a real server.
- Functions with 3+ positional parameters take an options object.
- Branded types for ids and paths that must not be mixed (`SessionId`, absolute vs relative path).
- Every `put-*`/`get-*` request of the laptop client and every archive path is validated by an allowlist (see `laptop-access.md`), never by a denylist.
- No `*Sync` I/O in the server and the client.
