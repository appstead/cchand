# cchand: install, set up, use

cchand moves one Claude Code session — its conversation and its unsaved work — from your laptop to your own server
and back. On the server the session runs in tmux while the laptop is closed; you follow it and answer it from a
browser or from Telegram on your phone.

This guide takes you from nothing to a session that runs on the server, tells your phone when it needs you, and comes
back to the laptop. Do the parts in order the first time; each ends with a check, so you know it worked before going
on.

- [What you need](#what-you-need)
- [1. Build cchand](#1-build-cchand)
- [2. Install it on the server](#2-install-it-on-the-server)
- [3. Sign Claude in on the server](#3-sign-claude-in-on-the-server)
- [4. Start the web UI](#4-start-the-web-ui)
- [5. Install it on the laptop and open the UI](#5-install-it-on-the-laptop-and-open-the-ui)
- [6. Connect the laptop](#6-connect-the-laptop)
- [7. Send a session to the server](#7-send-a-session-to-the-server)
- [8. Work with it on the server](#8-work-with-it-on-the-server)
- [9. Bring it back to the laptop](#9-bring-it-back-to-the-laptop)
- [10. Telegram: notifications and the phone](#10-telegram-notifications-and-the-phone)
- [The command line, without the UI](#the-command-line-without-the-ui)
- [What travels and what never does](#what-travels-and-what-never-does)
- [Day to day](#day-to-day)
- [When something goes wrong](#when-something-goes-wrong)
- [Stopping and removing it](#stopping-and-removing-it)
- [Not there yet](#not-there-yet)

In the commands below, `myserver` is your server's name in `~/.ssh/config` on the laptop; put yours in its place.

## What you need

**The server** — a Linux machine you reach over ssh (tested: Ubuntu, aarch64):

| What | Why | Check |
|------|-----|-------|
| Node.js 22 or newer | runs cchand | `node --version` |
| git | the session's code arrives as a git bundle | `git --version` |
| tmux | the session runs in it | `tmux -V` |
| Claude Code (`claude`) | runs the session | `claude --version` |
| A Claude account | the server signs in on its own (part 3); nothing of the laptop's sign-in goes there | — |

`cchand`, `claude`, `node`, `git` and `tmux` must be found by a **non-interactive** ssh command, which reads less of
your shell's setup than a login does. Part 2 checks this.

**The laptop** — macOS or Linux:

| What | Check |
|------|-------|
| Node.js 22 or newer, and npm | `node --version` |
| git | `git --version` |
| ssh to the server **with a key, no password prompt** | `ssh -o BatchMode=yes myserver true && echo ok` prints `ok` |
| Claude Code, with the sessions you want to move | `claude --version` |

If the ssh check asks for a password or fails, set up a key first (`ssh-keygen`, then `ssh-copy-id myserver`) and a
`Host myserver` block in `~/.ssh/config`.

**For the phone (part 10, optional):** a Telegram account, and on the server one of: `cloudflared`, `ngrok`, or your
own server with https.

## 1. Build cchand

cchand is not on npm yet. Build a package from the repository, on the laptop:

```sh
git clone git@github.com:appstead/cchand.git
cd cchand
npm ci
npm run build
npm pack            # writes cchand-0.0.0.tgz
```

**Check:** `ls cchand-*.tgz` shows the file.

## 2. Install it on the server

Copy the package over and install it globally, where non-interactive ssh finds it (`/usr/local/bin` with the default
npm prefix):

```sh
scp cchand-0.0.0.tgz myserver:
ssh myserver 'sudo npm install -g ./cchand-0.0.0.tgz && rm cchand-0.0.0.tgz'
```

If you install npm packages without sudo, under your own prefix, link the commands into a folder on the
non-interactive PATH, for example `sudo ln -s ~/.local/npm/bin/cchand /usr/local/bin/cchand` (the same for `claude`
if it lives there).

**Check** — from the laptop, everything is found:

```sh
ssh myserver 'command -v cchand claude node git tmux'
```

Five paths, one per line. A missing line means that program is not on the non-interactive PATH: fix that before
going on.

Give git on the server your name, so the commits Claude makes there are yours (without it they fail, or Claude
makes them under a name of its own):

```sh
ssh myserver 'git config --global user.name "Your Name" && git config --global user.email "you@example.com"'
```

Use the same name and email as on the laptop (`git config user.name`, `git config user.email` in your project).

## 3. Sign Claude in on the server

cchand runs Claude on the server with a folder of its own, `~/.cchand/claude`, so it never touches the server's own
`~/.claude` (or another tool's sign-in there). Sign in to that folder once:

```sh
ssh -t myserver 'CLAUDE_CONFIG_DIR=~/.cchand/claude claude auth login'
```

Open the link it prints, approve, paste the code back, and wait for the success message.

Then let Claude finish its first run in that folder — choosing a theme, the notes on safety — so that a session
started later in tmux does not stop on those screens with nobody to answer:

```sh
ssh -t myserver 'mkdir -p /tmp/cchand-first && cd /tmp/cchand-first && CLAUDE_CONFIG_DIR=~/.cchand/claude claude'
```

Answer its screens until you see the prompt, type `/exit`, and remove the folder:
`ssh myserver 'rm -rf /tmp/cchand-first'`.

(You can also sign in from the UI: **Settings → Claude account on the server → Sign in**; part 5 shows it.)

**Check:**

```sh
ssh myserver 'CLAUDE_CONFIG_DIR=~/.cchand/claude claude auth status'
```

says you are signed in.

## 4. Start the web UI

The UI is a page `cchand serve` gives on the server. It listens only on the server's loopback (or a Tailscale
address), never on a public address: you reach it over ssh.

Start it in tmux, so it keeps running after you log out:

```sh
ssh myserver 'cchand serve --ensure'
```

It starts `cchand serve` in the tmux session `cchand-ui`, its output going to `~/.cchand/serve.log`, unless one runs
already; run it as often as you like. (The Claudestrator plugin does this itself; `--print` makes it print what the
plugin reads.) By hand it is the same as
`tmux new-session -d -s cchand-ui 'cchand serve >> ~/.cchand/serve.log 2>&1'`.

Then make a pairing code for your browser:

```sh
ssh myserver 'cchand pair'
```

It prints `Pairing code: XXXX-XXXX (one browser, within 10 minutes)`. Keep it for part 5. Each `cchand pair` makes a
new code and ends the one before.

Options of `cchand serve`:

| Option | Default | Meaning |
|--------|---------|---------|
| `--port <n>` | `7433` | the port on the server |
| `--listen <address>` | `127.0.0.1` | `127.0.0.1`, `::1`, or the server's Tailscale address (`100.x.y.z`); nothing else is accepted |
| `--ensure` | | start it in tmux unless it runs, and return (the options above go to the serve it starts) |
| `--print` | | with `--ensure`: print `~/.cchand/owner.json` as one JSON line |

**Check:** `ssh myserver 'tail -5 ~/.cchand/serve.log'` shows `cchand UI: http://127.0.0.1:7433`.

After a reboot of the server, run `cchand serve --ensure` again.

Besides the page, `serve` listens on a Unix socket, `~/.cchand/owner.sock`, for tools of the server's own user. It asks
for a token made new each time `serve` starts and written, with the socket's path, to `~/.cchand/owner.json` (only you
can read either); both go when `serve` stops. A laptop reads that file over ssh and keeps the token in memory only.

## 5. Install it on the laptop and open the UI

Install the same package on the laptop:

```sh
npm install -g ./cchand-0.0.0.tgz        # in the repository folder from part 1
cchand --version                          # 0.0.0
```

Open a tunnel to the UI and keep this terminal open while you use the page:

```sh
ssh -N -L 7433:127.0.0.1:7433 myserver
```

Open <http://localhost:7433> in the browser. On **Pair this browser**, enter the pairing code from part 4 and press
**Pair**. The
browser keeps a cookie; next time only the tunnel is needed.

If the code ran out, make another: `ssh myserver 'cchand pair'`.

**Check:** the page shows **Sessions**, **Server** and **Settings** on the left, and at the bottom left
**Claude signed in**. If it does not, open **Settings → Claude account on the server → Sign in**: open the claude.ai
link it shows, approve, copy the code claude.ai gives, paste it into the page.

## 6. Connect the laptop

The server can see the laptop's sessions only while the laptop is connected. In a second terminal on the laptop:

```sh
cchand connect --to myserver
```

It prints `connected to myserver as <name>` and keeps running; leave it open. Ctrl-C disconnects. The laptop is shown
by its host name; give it another with `--name "work mac"` (kept for next time). Several laptops can connect to one
server: each has its own tunnel there, and a session sent from one goes back to that one. A second `connect` to the same
server from the same laptop is refused while the first runs.

What the server can do through it is narrow: list your sessions, take the one you send, give one back — nothing else
(it cannot read other files or run commands on the laptop). Every request it makes is written to
`~/.cchand/client.log` on the laptop.

If the laptop sleeps or the network drops, `connect` reconnects by itself. While the laptop is away, the UI shows the
last list it saw and marks the laptop **offline**; sessions already on the server keep running. With several laptops,
each has its own line at the bottom left, its own tab in **Sessions**, and its own banner while it is away.

**Check:** the page's bottom left says **<name> connected**, and **Sessions** lists your laptop's sessions.

## 7. Send a session to the server

A session can be sent when:

- its folder is in a git repository with at least one commit, on a branch (not a detached HEAD);
- nobody is writing it: close `claude` in that session on the laptop and wait two minutes after its last message;
- it is not on a server already.

Commit what you can first — it is not required: unsaved work goes too, as a temporary commit.

In **Sessions**, find the session (the **Laptop** filter helps) and press **Send**. The dialog checks:

- **Not active on the laptop**;
- **Laptop connected**;
- **Server ready** — `claude` installed and signed in;
- **Unsaved work** — it goes as a WIP commit; if it holds something that looks like a credential, the send stops and
  names the file and the kind (never the value).

Press **Send**. Four steps run: checking Claude on the server, taking the session, its settings and its code from the
laptop, starting Claude in tmux, marking the session handed on the laptop. At the end: **Sent**, and the command to
join the session's terminal.

Claude on the server asks once per session whether it trusts the folder (and its repository); cchand answers **Yes**
for the folder it made itself. If any other screen comes up, the dialog says **Claude shows a screen cchand did not
recognize**: open the session and look (part 8).

From now on the laptop knows the session is away: if you open it there with `claude --resume`, Claude shows a
warning that the session runs on the server and how to bring it back.

**Check:** the session now shows **server** in **Where**.

## 8. Work with it on the server

Open the session (**Open** in **Sessions**, or from **Server**). You see:

- its state — **Running**, **Waiting for you**, or **Idle**;
- the end of the conversation: what you wrote and what Claude answered (tool calls are left out; a message that looks
  like it holds a credential is shown as hidden);
- **Changes** — the files the server changed compared with what arrived;
- a box to **reply**: the text goes to Claude as if typed in its terminal;
- **Stop session** — ends Claude on the server (its tmux session); the session and its work stay there, and you bring
  it back to the laptop to go on with it.

To use the full terminal instead, join the tmux session from the laptop:

```sh
ssh -t myserver tmux attach-session -t =cchand-<session id>
```

Detach with Ctrl-b, then d — that leaves Claude running. Closing Claude there (`/exit`) ends it like **Stop session**.

On the server the session's code lives in its own git worktree, `~/.cchand/work/<session id>`, on the branch
`handoff/<session id>` of a clone in `~/.cchand/repos/<repository name>`. Your remote (GitHub etc.) is not touched.

## 9. Bring it back to the laptop

The laptop it came from must be connected (part 6): a session goes back to the laptop that sent it, named on its row
(**from <name>**). Open the session and press **Bring back to <name>** (or **Bring back** in
**Server**). Steps: checking the laptop is connected, stopping Claude and saving the server's work, giving the code
and the transcript to the laptop, cleaning up on the server.

On the laptop afterwards:

- **The conversation** is in place: `claude --resume <session id>` in the project folder goes on from where the server
  stopped. The laptop's previous copy of the transcript is kept beside it, never overwritten.
- **The code** the server wrote is on the branch `handoff/<session id>` of your repository. Your checkout and your
  uncommitted files are untouched. To look at it and take it:

  ```sh
  git log --oneline handoff/<session id>
  git stash push -u && git switch handoff/<session id>
  ```

  The first commits on that branch are the unsaved work that went with the send.

- **If the laptop's copy was written while the session was away** (two writers), both are kept: the laptop's as it
  was, the server's as a new session with a new id, shown in the result (`claude --resume <new id>`). Nothing is lost
  either way.

**Check:** the session shows **laptop** again in **Sessions**.

## 10. Telegram: notifications and the phone

With this the server tells you in Telegram when Claude needs an answer or has finished, and the bot opens the same UI
on your phone as a Telegram Mini App.

### 10.1 Make a bot

1. In Telegram, open **@BotFather**, send `/newbot`, choose a name and a username ending in `bot`.
2. It answers with a token like `123456789:AA…`. Keep it secret: whoever has it controls the bot.

Use a bot only for cchand. If another program also reads the same bot, only one of them gets the messages; cchand
then stops its bot and says so in Settings.

### 10.2 Give the token to the server

In the UI: **Settings → Telegram bot**, paste the token, **Save**. The page shows `Bot @yourbot is running.` and never
shows the token again; it is kept on the server in `~/.cchand/env`, readable only by you.

From a terminal instead (it is read without echo, never as an argument):

```sh
ssh -t myserver 'cchand telegram token'
```

and then restart the UI (see [Day to day](#day-to-day)), as a running `cchand serve` reads the token at start.

### 10.3 Turn on a tunnel

Telegram opens the Mini App from the internet, so the UI needs an https address. Only the Mini App comes in through
it: pairing a browser and the browser's cookie work only over ssh or Tailscale, never through the tunnel, and through
it the page can do only what the phone screens need.

In **Settings → Tunnel for the Mini App**, choose one:

| Choice | Install on the server | Notes |
|--------|-----------------------|-------|
| **cloudflared** | `cloudflared` (pkg.cloudflare.com) | No account. A new `trycloudflare.com` address at each start; the bot follows it by itself. Cloudflare ends the TLS. |
| **ngrok** | `ngrok`, then `ngrok config add-authtoken <token>` | Needs an ngrok account. ngrok ends the TLS. |
| **ssh** (your own server) | a server with Caddy or nginx serving https on a name you own, proxying to a port on its loopback and passing the request's `Host` (nginx: `proxy_set_header Host $host;`; Caddy does it by itself) | Fill in its ssh host, its https address, and that port. The cchand server runs `ssh -R` to it with a key. Only you can read what passes. |

Save. **Check:** the card shows the tunnel's https address.

### 10.4 Pair your Telegram

1. **Settings → Telegram bot → Pair your Telegram.** The page shows `/start 123456` and a `t.me/…` link, valid for 10
   minutes.
2. On the phone, tap the link (or send the bot `/start 123456`).
3. The bot answers **Paired with cchand.** Reload the Settings page: it shows **Answers <your name>**.

The bot answers only that one Telegram account and stays silent for everyone else. **Pair again** replaces whom it
answers; **Unpair** ends it.

### 10.5 Choose the notifications

After pairing, Settings shows the switches:

| Switch | You get | Default |
|--------|---------|---------|
| Claude needs your answer | ❓ Needs your answer · *project*, with Claude's question | on |
| Claude finished | ✅ Claude finished · *project* | on |
| A session handed over or brought back, and conflicts | ➡️ Handed to the server · ⬅️ Back on the laptop · ⚠️ Conflict on return | on |
| Claude's sign-in on the server expired | 🔑 Claude's sign-in on the server ended | on |
| A laptop connected or went away | 💻 <name> connected / went away | off |

Messages about a session carry an **Open** button that opens it in the Mini App.

### 10.6 Use the phone

Open the Mini App from the bot's chat: the **cchand** button by the message field, `/open`, or **Open** under a
notification. It shows the same sessions as the browser, laid out for the phone:

- the list of sessions, on the server and on the laptop;
- a session: its state, the conversation, the changes, a reply box, **Stop session**, **Bring back to laptop**;
- **Send a session…** to send one from the laptop (the laptop must be connected);
- Settings: the notification switches and Claude's sign-in.

The phone's sign-in lasts while you use it; after two hours without use, or after the UI restarts, the page asks you
to close it and open it again from the bot.

The bot's token, a new pairing and the tunnel are changed only from the browser; the phone can change the
notification switches, sign Claude in, and unpair.

## The command line, without the UI

Everything in parts 7–9 can be done from the laptop's terminal too, straight over ssh; the UI and `connect` are not
needed for it (the server must still be set up as in parts 2–3).

| Command (on the laptop) | Does |
|-------------------------|------|
| `cchand ls` | lists this laptop's sessions |
| `cchand push --to myserver` | in a project folder: sends its most recent session |
| `cchand push <session id> --to myserver` | sends that session |
| `cchand pull` | in the project folder: brings back its session that is away |
| `cchand pull <session id> --from myserver` | brings back that session |
| `cchand push --to myserver --for <laptop>` | sends the session to wait on the server for another laptop (its name or id) |
| `cchand take <session id> --from myserver [--into <checkout>]` | on that laptop: takes it |
| `cchand push <session id> --to myserver --fork` | sends a copy under a new id of a session that went on elsewhere |

`push` prints the command to join the session on the server; `pull` prints where the server's work is and how to take
it, as in part 9.

**From one laptop to another.** `push --for` does not start Claude on the server: the session waits there until the
other laptop runs `take` (the server never reaches into a laptop). `take` finds that laptop's own checkout of the same
repository by its `origin` (the one its sessions use, or the one you chose before, kept in `~/.cchand/checkouts.json`)
and asks for `--into <path>` when there is none or several. As with `pull`, the work arrives as the branch
`handoff/<session id>`; your checkout and its working tree are untouched, and a copy of the session already there is
kept, the one taken becoming a session of its own. A session that runs on the server goes the same way from the UI or
the phone: **Move to laptop…** stops Claude there and lets it wait (**Run here again** undoes it). Afterwards, `pull` on the first laptop says where the session went on, and opening it there
warns; `push --fork` sends that laptop's copy anyway, under a new id.

On the server:

| Command | Does |
|---------|------|
| `cchand serve [--port n] [--listen address]` | the web UI (part 4) |
| `cchand serve --ensure` | the same in tmux, unless it runs already |
| `cchand pair` | a new pairing code for a browser |
| `cchand telegram` | whether a bot token is stored |
| `cchand telegram token` | stores a bot token (typed or piped, never an argument) |
| `cchand telegram token --clear` | removes it |

`accept`, `release`, `park`, `unpark`, `parked`, `bundle`, `taken`, `laptop` and `hook` are run by cchand itself; you
do not need them.

## What travels and what never does

**Goes to the server:** the session's transcript; your `CLAUDE.md`, skills, agents, commands and hooks from your
Claude settings (by an allowlist); the session's repository as a git bundle, with its unsaved work as a WIP commit.

**Never goes:** `~/.claude.json`, `.credentials.json`, MCP configurations with tokens, `.env` files, `~/.ssh`.
Unsaved work and settings are scanned for credentials (cloud, GitHub, Slack, Stripe, npm, Anthropic, OpenAI, Atlassian
keys, private keys, passwords in URLs, files named like credential stores); a finding stops the send and names the
file and the kind, never the value.

**Comes back:** the transcript (the laptop's copy is kept beside it) and the server's commits on `handoff/<id>`.

One session has one writer at a time: a session being written is not sent, and the laptop warns if you open one that
is away.

Hooks from your settings that name a path of the laptop will not find it on the server; `push` lists them.

## Day to day

Once set up, a typical day:

1. On the laptop: `ssh -N -L 7433:127.0.0.1:7433 myserver` and `cchand connect --to myserver` (two terminals).
2. Close Claude in the session, wait two minutes, **Send** it from the UI.
3. Close the laptop. Answer from the phone when the bot says so.
4. Back at the laptop: run the two commands of step 1, **Bring back**, `claude --resume <id>`.

Restart the UI (after a new token or an update):

```sh
ssh myserver "tmux kill-session -t cchand-ui; cchand serve --ensure"
```

If you run `cchand serve` as a service of your own (systemd and the like), restart that instead
(`systemctl --user restart cchand`): until it is, the old serve keeps the port, and a new one cannot start. A restart
does not touch running sessions. The phone opens the Mini App again from the bot; the browser stays paired.

Update cchand: build a new package (part 1) and install it on both machines as in parts 2 and 5, then restart the
UI.

Logs:

| Where | What |
|-------|------|
| server `~/.cchand/serve.log` | the UI, the bot, the tunnel |
| server `~/.cchand/events.jsonl` | what the sessions did (needs an answer, stopped, handed, returned) |
| laptop `~/.cchand/client.log` | every request the server made to the laptop |

## When something goes wrong

| You see | Why, and what to do |
|---------|---------------------|
| `session … is being written: close claude first` | Claude wrote it in the last two minutes. Close it on the laptop and wait. |
| Bring back: `claude is writing the session right now` | Claude on the server wrote to it in the last two minutes (the dialog says **Claude is writing it**). Wait, then press it again. |
| `… is not in a git repository` / no commits / detached HEAD | Only sessions of a git repository with a commit, on a branch, can go. `git init && git commit`, or `git switch <branch>`. |
| The send stops on credentials, naming a file | Remove the credential from the uncommitted work (or move it to an ignored `.env`), then send again. |
| `… cannot take a session yet` / **Claude not signed in** | Sign in on the server (part 3 or the UI's Claude login). |
| **<name> is not connected** | `cchand connect --to myserver` is not running on that laptop, or it is asleep. |
| **Claude shows a screen cchand did not recognize** | Claude asks something cchand does not answer on its own. Join with `ssh -t myserver tmux attach-session -t =cchand-<id>`, answer it, detach with Ctrl-b d. |
| The page on localhost asks to pair again | The cookie was lost, or another local page on `localhost` replaced it (cookies are per host, not per port). `ssh myserver 'cchand pair'` and pair again. |
| Settings: **another process polls this bot** | Another program uses the same bot token. Stop it, or make cchand its own bot, then restart the UI. |
| Settings: **Telegram does not know this bot token** | The token was revoked or mistyped. Store a new one. |
| Settings: **cloudflared is not installed** (or ngrok) | Install it on the server, or choose another tunnel. |
| Mini App: **this page's sign-in is out of date** / **was used already** | Close the Mini App and open it again from the bot. |
| Mini App: **the bot is not paired with you** | Pair from the browser's Settings (part 10.4). |
| The bot sends nothing | Check: paired (Settings), the switch is on, `tail ~/.cchand/serve.log` on the server for Telegram errors. |
| Bring back: **both copies went on** | The laptop's copy was written while the session was away. Both are kept; resume the server's under the new id shown. |
| Commits made on the server fail, or carry a name that is not yours | git on the server has no identity: set it as in part 2. |
| `pull`: `session … was not sent from here` | Name the server: `cchand pull <id> --from myserver`. |

## Stopping and removing it

- Disconnect the laptop: Ctrl-C in `cchand connect`. Close the UI tunnel: Ctrl-C in `ssh -N -L`.
- Stop the UI: `ssh myserver 'tmux kill-session -t cchand-ui'`. Sessions on the server keep running.
- Stop one session on the server without bringing it back: **Stop session**, or
  `ssh myserver tmux kill-session -t =cchand-<id>`.
- New bot token: in @BotFather, `/revoke`, then store the new one (10.2). Remove it: **Settings → Telegram bot →
  Remove**.
- Remove cchand from the server: bring every session back first, then
  `ssh myserver 'sudo npm uninstall -g cchand'`. `~/.cchand` holds the server's copies of transcripts and
  repositories and the Claude sign-in for cchand; delete it (`rm -rf ~/.cchand`) only when nothing there is needed.
- Remove it from the laptop: `npm uninstall -g cchand`. `~/.cchand` there holds the records of sessions that are away
  and the log.

## Not there yet

- Not on npm: install from a package you build (part 1). `cchand init` and `cchand login` are planned and say
  "not implemented yet".
- Allow / Deny of Claude's permission requests from the phone: answer by text, or join the terminal.
- On bring back, choosing one version instead of keeping both.
- One paired Telegram account per server.
