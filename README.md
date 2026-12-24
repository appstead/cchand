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

## In Claudestrator

cchand is also a [Claudestrator](https://github.com/appstead/claudestrator) plugin: **Add plugin → cchand** in its
dashboard, then allow its program to run. What waits for you on your servers shows on Claudestrator's Home and in its
side rail; the pages are:

- **Sessions**: each server's sessions, this laptop's, those waiting for this laptop, and those of your other laptops,
  each with what is most often done with it: Send, Bring back, Take here. A session on a server opens beside the list
  with its conversation, the files Claude changed and the commands it ran. What Claude asks there has its answers as
  buttons, with the command or the change it asks about; a menu the page cannot read is answered in a terminal. Under
  **…** are its terminal, moving it to a laptop and stopping it. A search (`/`) finds sessions by name, project, folder
  or id; the menu beside it filters this laptop's by state and picks some to delete: they leave `claude --resume`'s
  list and wait 30 days in `~/.cchand/trash`, from where Undo puts them back.
- **Servers**: how each server is, the laptops connected to it, Claude's sign-in there, its Telegram bot and the way to
  the phone, and a switch that keeps this laptop reachable from the phone while Claudestrator is open. Beside them,
  this laptop: its name, the checkouts sessions come back to, and what the servers asked of it.
- **Tasks**: the tasks Claudestrator runs on the servers that are its machines, how far each is, with Answer, Stop,
  Resume and Bring here.

A server needs Node.js 22, git and tmux, found by a command run over ssh, and Claude Code. Where cchand is missing, the
plugin offers to install it: this laptop's own package, copied over ssh and installed with npm, after you agree and
never with sudo (parts 2 and 3 of the [guide](docs/guide.md) do it by hand). It starts `cchand serve` there when it is
not running (`cchand serve --ensure`), and reaches it through ssh, forwarding the server's owner socket to this laptop;
no port is opened on either side. It needs macOS or Linux and OpenSSH 6.7 or newer (for forwarding Unix sockets).

With several laptops, each connects to the server as itself (`~/.cchand/laptop.json`). A session moves from one to
another through the server: **Move to a laptop** (or **Send** to a laptop) leaves it waiting there, and **Take here** on
the other laptop takes it into that laptop's own checkout of the repository, on the branch `handoff/<id>`. The laptop
it left knows it moved on, and will not send it again over the newer copy.

Laptops connected to one server act as the same user there, so they trust each other as far as that user's ssh key
goes: cchand does not keep one laptop's sessions from another on the same server. The plugin on one laptop can send or
bring back another laptop's session only as the phone can, through the server, while that laptop keeps itself
reachable; every such request is in that laptop's own log.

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
