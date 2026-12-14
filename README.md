<p align="center">
  <img src="docs/assets/social-preview.png" alt="cchand: pass your Claude Code session from laptop to cloud, and back" width="100%">
</p>

# <img src="docs/assets/icon.svg" alt="" width="36" align="top"> cchand

cchand moves one Claude Code session — its conversation and its unsaved work — from your laptop to your own server and
back. On the server the session runs in tmux while the laptop is closed; you follow it and answer it from a browser or
from Telegram on your phone.

- **Send** a session with its transcript, unsaved work and your Claude settings (by an allowlist).
- **Answer** it from the web UI or a Telegram Mini App, with a notification when Claude needs you.
- **Bring it back**: the conversation returns in place, the server's work arrives on a `handoff/<id>` branch. Your
  checkout and uncommitted files stay untouched, and no copy is overwritten.

Credentials never travel: `~/.claude.json`, `.credentials.json`, MCP configurations with tokens, `~/.ssh` and `.env`
files stay on their machine. The server reaches the laptop only through a narrow API, not its disk.

## What you need

- A laptop with macOS or Linux and a Linux server you reach over ssh with a key.
- Node.js 22 or newer and git on both; Claude Code on both; tmux on the server.
- A Claude account: the server signs in on its own.

## Install

cchand is not on npm yet, so build the package from the repository:

```sh
git clone https://github.com/appstead/cchand.git
cd cchand
npm ci
npm run build
npm pack            # writes cchand-0.0.0.tgz
```

Then install it on the server and on the laptop, sign Claude in on the server and start the web UI:
**[step-by-step guide](docs/guide.md)**.

## Development

```sh
npm ci
npm run typecheck
npm test
npm run build
```

The design and its decisions are in [PLAN.md](PLAN.md) (in Ukrainian).

## License

[AGPL-3.0-or-later](LICENSE)

The hands in the artwork are from [Fluent Emoji](https://github.com/microsoft/fluentui-emoji), [MIT](docs/assets/LICENSE-fluent-emoji.txt).
