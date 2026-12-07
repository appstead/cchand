# AI Agent Instructions

Guidance for AI coding agents (Claude Code, Codex, Cursor, Aider, Copilot, JetBrains AI, …) in this
repository. If `AGENTS.md` exists it is a symlink to this file — edit only `CLAUDE.md`.

## Project

cchand moves one Claude Code session, with its context and unsaved work, between a laptop and a server (a droplet) and back, so work continues while the laptop is closed and can be answered from a phone. It is installed once, on the server (`npm i -g cchand && cchand init`), which serves the web UI; the laptop runs the same package as a client (`npx cchand connect`). Most important: never copy credentials or secrets, never leave two writers of one session, never lose a version on return. Status: planning, no code yet; the plan is `PLAN.md`, the UI mockup is in Penpot (see `PLAN.md` → «Інтерфейс»).

| | |
|---|---|
| Languages | TypeScript (strict), Node 22 |
| Frameworks | none: Node standard library only, no runtime dependencies |
| Data and infrastructure | Claude Code transcripts (`~/.claude/projects/*/*.jsonl`), git bundles, ssh, tmux |
| Repository shape | one package, one CLI and a web UI served by it |

Product scope and decisions: `PLAN.md`.

## Commands

Run from the repository root.

| Command | Purpose |
|---------|---------|
| `npm ci` | Install dependencies (dev only: `typescript`, `@types/node`) |
| `npm run build` | Compile `src/` to `dist/src` (what is published) |
| `node dist/src/cli.js <command>` | Run the built CLI |

**Gates**, in this order. No linter yet: the compiler's strict options are the lint.

| Gate | Command |
|------|---------|
| typecheck | `npm run typecheck` |
| test | `npm test` (compiles, then `node --test "dist/test/*.test.js"`) · one file: `npm run build && node --test dist/test/<name>.test.js` |
| build | `npm run build` |

## Architecture

Planned, see `PLAN.md`: a CLI (`push`, `pull`, `ls`, `init`, `login`, `connect`), a server with the web UI, the laptop client with its narrow API, git/tmux/ssh edges behind small interfaces.

**Invariants**

- **The laptop client has no "read a file" or "run a command" method.** The tunnel is a narrow API; see `.claude/rules/laptop-access.md`.
- **No credentials travel.** `~/.claude.json`, `.credentials.json`, MCP tokens and `.env` never leave their machine.
- **One writer per session.** `push` refuses an active session; `pull` requires the local transcript to be a prefix of the server's, otherwise it keeps both under different ids.

## Workflow settings

The rules and skills read these values. Change them here, never inside a skill.

| Setting | Value |
|---------|-------|
| Default branch | `main` |
| Remote | `origin` |
| Protected branches | `main`, `master`, `develop`, `release/*` |
| Branch names | `feat/<short-name>`, `fix/<short-name>` |
| Commit format | Conventional Commits — `type: summary`; types `feat` `fix` `refactor` `perf` `test` `docs` `build` `ci` `chore` |
| AI attribution in commits and PRs | none |
| Issue tracker and key | none |
| Testing policy | `with-change` — every behaviour change ships with tests |
| Test placement | mirrored `test/` tree, `node --test` |
| Coverage checker | none |
| Versioning | SemVer, not released yet; `version` is never edited by hand once releases are automated |
| Reports and plans | `docs/audits/` · `docs/plans/` |
| Human language | English for code, comments, logs, commits and PRs; `PLAN.md` is in Ukrainian; UI text in English, no i18n |

## Rules

`.claude/rules/*.md`. Claude Code loads each rule by itself; a rule with `paths:` frontmatter loads only
while matching files are in play. Other agents: read the matching rule files before starting a task.

| Rule | Loaded | Covers |
|------|--------|--------|
| `ai-rules.md` | always | Rule priority, Karpathy rules, facts over guesses, scope, safety, honest reporting, language, time, performance basics, testing policy |
| `principles.md` | always | SOLID, KISS, DRY, YAGNI, composition — language-agnostic, with per-language idioms |
| `refactoring.md` | always | Never mix refactor and feature; what is not refactoring |
| `git.md` | always | Commits, branches, history safety, attribution |
| `comments.md` | source files | Why-only comments, length limit, per-language syntax, what never to touch |
| `security.md` | source, Docker, IaC, CI, env files | Trust boundaries, injection, authz, secrets, crypto, SSRF, uploads, least privilege |
| `errors.md` | source files | Never lose an error, context, expected vs unexpected, client-facing shape, timeouts and retries |
| `testing.md` | test files | Test quality bar, determinism, doubles, placement, failing tests |
| `versioning.md` | version manifests | SemVer criteria, where each ecosystem keeps its version |
| `typescript.md` | `*.ts` | Strict TS, no runtime dependencies, boundaries as `unknown`, fakes for edges |
| `laptop-access.md` | always | The narrow API of the laptop client; what never travels |

Personal, machine-only preferences (gitignored, optional — priority 2 in `ai-rules.md`):
@AI_PERSONAL_RULES.local.md

## Skills and shorthands

`.claude/skills/<name>/SKILL.md`. A shorthand typed by the user runs its skill.

| Shorthand | Skill | Does |
|-----------|-------|------|
| `sbc` | `switch-branch-commit` | Move uncommitted work onto a new branch and commit it there; no push, no PR |
| `rmc` | `resolve-merge-conflicts` | Resolve merge / rebase / cherry-pick conflicts keeping both sides' intent, then run the gates |
| `dmmb` | `delete-merged-branches` | Find branches already in the default branch (incl. squash / rebase merges); delete after confirmation |
| `ca [path]` | `code-audit` | Read-only audit → tracker-ready cards in the reports directory |
| `wt` | `write-tests` | Write the tests the current branch is missing — plan first, then write and run |
| `kit` | `init-kit` | Fill this `CLAUDE.md` by scanning the repository; open questions listed with recommended answers |
| `tp <task>` · `tpmd <task>` | `task-plan` | Implementation plan for a ticket or description — in the chat, or written to the plans directory |
| `fix <bug>` | `bug-fix` | Reproduce → failing regression test → root cause → minimal fix → verify → report |
| — | `large-refactoring` | Plan and run a multi-step refactor (Strangler Fig, safety checklist) |
