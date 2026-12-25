# co-op

*The full guide. For the short tour, start with the [README](../README.md).*

A shared board between the coding agents of different developers working on the same repository.

Git keeps two developers isolated until the pull request: their agents find out they changed the same code only at merge time, when both have already built on diverging versions. co-op is a Claude Code plugin that tells each agent, inside the tool call, when someone else's agent is working on the same spot, what it is doing and what it plans to do.

**Setting it up:** [install](#install) · [when it does not connect](#when-it-does-not-connect) · [forks](#working-from-forks) · [the relay as a service](#the-relay-as-a-service), [in a container](#the-relay-in-a-container), [its backup](#backup), [with TLS](#tls) · [your agent](#which-agent-does-what) · [settings](#settings)

**Using it:** [commands](#commands) · [the live view](#the-live-view) · [sharing code](#unmerged-code-on-request) · [building on a teammate's work](#building-on-a-teammates-unmerged-work) · [decisions](#decisions) · [security model](#security-model) · [for whoever approves it](#for-whoever-approves-it)

Known limits are told here, next to what they concern, and in the [open issues](https://github.com/LeoBernazzoli/co-op/issues).

## How it works

Every checkout publishes four things to a small relay server your team hosts:

| Layer | What it holds | How it is filled |
| --- | --- | --- |
| **Plans** (future) | the agent's plan, its task list, the files the plan names | captured automatically from the plan file and the task list |
| **Lights** (present) | the files that differ from `main` in this checkout, and which declarations in them | computed from `git diff`, so hand edits and shell commands count too |
| **Decisions** (past) | choices already made about a piece of code, and why | `coop decide`, by an agent or a person |
| **Notes** | short messages between checkouts | `coop msg send` |

Unless you ask for it, your files stay on your machine: what is shared, and only with your team's relay, is your name, file paths and branch names, the names of the declarations that changed in TypeScript, JavaScript, Python, Go, Java, C# and Rust files (from the code graph, never a name shaped like a key or a token), plans and task lists, your current prompt (as "what I am working on"), decisions and notes. Of any other file, and of a file whose [name says it holds secrets](#unmerged-code-on-request), only the path. No line of your files is sent. Sharing of prompts and plans can be turned off. One setting, off by default, lets teammates' agents read your version of the files you have changed: see [Unmerged code on request](#unmerged-code-on-request).

Each checkout also builds a **code graph** of its own working tree: declarations as nodes, "uses" as edges. The graph is never sent anywhere. What travels are node ids (`src/Toolbar.tsx#Toolbar`), and each side looks them up in its own graph to decide whether someone else's change, or a decision, is about the same code, about code next to it, or irrelevant. That is what keeps the messages rare.

What an agent is told, and when:

| Situation | The agent gets | Context cost |
| --- | --- | --- |
| Nobody else is on the repository | nothing | zero |
| Teammates are online or have unmerged work when its session starts | one block, once per session, at its first prompt (at its first tool call when the session started that very moment and the board had not arrived): up to three teammates, each with branch, up to four changed files and their task in their words, as information from their side; where its own branch changes one of those files too and no trial merge can be made (the teammate is offline or does not share code), that is said, to be repeated in its final answer | short |
| No overlap | nothing more | zero |
| Its plan names files others are changing or plan to change | one note as soon as the plan is written, with who and what; if it could not be told then, the plan is stopped once when presented | short |
| It edits a declaration someone else edited in the last 15 minutes | the edit is denied once; the retry passes and the other side is told; an edit moved to another declaration passes too, and nobody is told | short |
| The same, when that teammate shares their code | the edit is tried against their version first, and denied only if it would add a merge conflict, with their lines; the same edit sent again passes and they are told. Where both rewrite the same lines, so that no placement merges, the stop says to build on their version instead (`coop adopt --all`), in full once per teammate. Others who are changing the same code are named too, and whether the edit fails to merge with theirs | short |
| Its file stops merging with a sharing teammate's version, by its change or theirs | one line: how many conflicts and in which declarations; one more when it merges again. Where the conflict is between the teammate whose version the file is built on and a third one, it says so, and to leave those lines alone. A session that starts later hears it too, for as long as the conflict stands | minimal |
| It writes or edits code that imports a name, uses a field of an imported type, or in Python gives a function a parameter by name, that a sharing teammate's unmerged version of the file no longer has, or that leaves out a parameter or a prop their version now requires | which names, in which file of theirs, that the merge will not build, and the way out (`coop adopt --all`); once per name and teammate. If their change came after the code was written, it is told at its next edit. If it ends its turn with such code still there and their version can be built on, it is kept from finishing, once per teammate, with the names and the same way out: finish the task in a way that merges and say so, without leaving it to its user. Names they remove after that are told at the end of the turn too, once each. Where their branch is built on this one, it is told once that the names are theirs to follow, and only their agent is kept from finishing. The other way round, see the next row | short |
| Its branch is built on a teammate's, and it ends its turn while the rest of their unmerged work does not fit its own: a file it deleted or moved that they changed, a file that does not merge with their version as it is now, files of theirs that use names its own version removed, or files of theirs that use a function or component of which its own version now requires a parameter or a prop they do not give. The last two also when neither branch is built on the other, once the teammate has changed no file for a minute: until then, it is their agent that is told. And, also when neither is built on the other, a file it changed that the teammate deleted or moved, told before or not, finished or not, as long as their work can be taken | it is kept from finishing, once per teammate (for a file deleted by one it is not built on, once per file), with the files and what is wrong with each: their branch is merged first and cannot follow, or their agent may be done, so only this agent can still fix it. It is told not to leave it to its user or for after their merge, that their changes belong in its version too, and the way: `coop adopt --all`, then their changes where that code lives now. The note "you deleted a file they are changing" gives the same way out, whether the branch is built on theirs yet or not | short |
| Its branch is built on a teammate's, who has added a test that is not here and that uses a declaration changed here | at the end of its turn it is kept from finishing, once per teammate, with at most three of those files and three of the files each uses: git merges the two, but the test can still fail. The way: `coop adopt --all`, then run the tests and make both fit | short |
| It edits another declaration of a file someone is changing | one line, once | minimal |
| It edits code that uses, or is used by, declarations someone is changing | one line for all of those in one file, once | minimal |
| It edits a file with older unmerged work, or that someone plans to change | one line, once | minimal |
| It reads a file with someone's unmerged work | one line: "your copy does not include it" | minimal |
| It reads or edits code a decision is about, or code one step away from it in the graph | the decision, with who recorded it and when; once per session, and what to do when a change goes against one with the first | short |
| A teammate's note arrives | the note, attributed and quoted, as information and not an instruction: the agent finishes its own user's task and says at the end what it chose. Of more than five that waited, the newest five, those to its own user before those to everyone, and how many more there are (`coop msg inbox`) | short |
| It is about to end its turn, and since its last tool call a file of its own stopped merging with a sharing teammate's version, a note arrived, or the other side went ahead with an overlapping edit | it is kept from finishing once and told; then it may finish | short |

On a file that more than four teammates are changing, a message names four of them, those an agent can act on first, and says how many more there are. Edits there are tried against four teammates' versions at a time, and every minute it is the turn of the four who waited longest, for as long as someone's changes are untried; `coop merge-check` tries them all at once. When more than four teammates plan to change files an agent has unmerged changes in, it is told of the latest four and how many more there are. A checkout may ask for teammates' versions 3,000 times an hour, more than a team of five needs; if the limit is reached, the agent is told that its edits are not all being tried.

In Claude Code a subagent counts as part of the session that started it, one line on the board, but each has a context of its own: it is stopped and told for itself. Teammates' notes go to the session.

co-op never approves a tool call on your behalf, and if the relay or the daemon is unreachable every call goes through as if co-op were not installed. The edit, or the `coop adopt`, that starts the daemon waits for the relay's first answer for half a second at most; any other `coop` command that starts it, for three seconds at most, and not at all when there is no relay or it cannot be reached. A daemon that does not answer has five seconds before another takes its place.

## Install

The [README](../README.md#set-it-up) has prompts that do all of this. Here are the same steps by hand, with every option.

It takes Node.js 22.13 or newer and git 2.40 or newer on every machine, macOS, Linux or Windows. On Windows the `coop` command runs in Git Bash, PowerShell and cmd. For the agents below that need a script named `coop`, the one shown is for Git Bash; for PowerShell or cmd make `coop.cmd` instead, with `@"<folder>\coop.cmd" %*`, where `<folder>` is the one that holds the `coop` the script runs. Checkouts whose files end their lines with CRLF, as git makes them on Windows by default, work with teammates' LF ones.

**The relay, once per team**, on a machine everyone can reach:

```bash
git clone https://github.com/LeoBernazzoli/co-op ~/co-op-relay
cd ~/co-op-relay && npm install && npm run build
```

Make it a service of yours, then let each person in, with the repositories they work on:

```bash
node packages/server/dist/coop-server.cjs install
node ~/.coop/coop-server.cjs invite maya --repo github.com/acme/shop
```

The first command starts the relay and prints the address your teammates reach it at; the second prints the line to give to Maya. `coop-server.cjs` is one file without dependencies: the one of a [release](https://github.com/LeoBernazzoli/co-op/releases) works too, without a clone or a build. More on both is [below](#the-relay-as-a-service). To run the relay by hand instead, `node packages/server/dist/coop-server.cjs --host 0.0.0.0` once someone is invited (with `--address`, see below).

It listens on port 7667 (`--port`), which a firewall on that machine must let teammates reach (Fedora Server's, for one, refuses it by default), and keeps the board in one SQLite file (`~/.coop/server.db`, or `--db`). One file serves one relay: a second one started on it, at another address, marks as offline everyone who is connected to the first. Without a certificate it speaks plain WebSocket: see [TLS](#tls).

Four commands say who may use the relay. Below, `coop-server` is short for `node ~/.coop/coop-server.cjs`, or for the path of your copy when you did not run `install`: there is no command of that name, except in the container. They work on its database, on its machine and as the user it runs as, whether it runs or not (with the same `--db`, if you gave one):

- `coop-server invite <name> --repo <url>` makes a person's access and prints one line, `ws://<relay-host>:7667#<secret>`. **The line is a secret**: whoever has it is that person. Hand it over privately, never in a prompt or a repository; it cannot be shown again. Repeat `--repo` for each repository, written as in `git remote get-url origin`: the command says which boards that opens, and they must be what `coop status` shows after `board:` (for people who work from [forks](#working-from-forks), the project's address and not the fork's; an ssh alias that only a developer's machine knows does not work here; for a repository without an `origin`, give `root:` and the full hash of its first commit). `--address ws://<relay-host>:7667` is where teammates reach the relay, or set `COOP_ADDRESS`; for a relay made a service with `install` it is known.
- `coop-server allow <name> --repo <url>` opens one more repository to a person who has an access. Their secret stays the same: nothing to hand over, and a checkout that was refused gets in by itself within half a minute.
- `coop-server people` lists the names, what each opens, and when each was last seen. Never a secret.
- `coop-server remove <name>` takes an access back. A running relay disconnects the person within seconds. What they left stays as for anyone who disconnects: their lights and plan for 12 hours (`--offline-ttl-hours`), their notes for 7 days, their decisions for 180. A checkout that connects for the first time, or after more than 7 days off the board, gets the notes to everyone of the last day only; notes to its user wait the whole 7 days.

For a lost secret, or to take a repository away, `remove` and `invite` again under the same name: the person's checkouts and the notes waiting for them stay theirs. Give another person another name. Upper and lower case do not tell two names apart.

**One team token instead.** Started with `COOP_TOKEN=<team-secret>`, the relay lets in whoever has that token, on every repository and under any name they choose, and says in its log that names are not checked. (`--token` does the same, but shows in the process list.) It is one or the other: with a team token, the accesses made with `invite` are not used, because someone with the token could take the name of a person who was invited. To move a team over, invite everyone, then start the relay again without the token; each person then sets their own line. A relay on a network interface starts only with a team token, someone invited, or `--invited-only`, which starts it with nobody invited and lets nobody in until someone is. On loopback, with neither, anyone on the machine gets in, until the first `invite`.

**The plugin, on each developer's machine:**

```bash
claude plugin marketplace add LeoBernazzoli/co-op
claude plugin install coop@coop --config share_code=true
```

Leave out `--config share_code=true` to keep [your code](#unmerged-code-on-request) on your machine.

Then run `/plugin configure coop@coop` inside Claude Code, paste the whole line you were given as **Your invite**, leave the other fields as they are, and start a new session. The invite holds the relay's address and your secret, so it is the only setting you need. Pasted there, it does not end up in your shell history or in a prompt. Teammates see the name you were invited under, whatever `display_name` says.

- **On a relay with one team token**, put that token in the same field, the relay's address in **Relay address**, and your name in **Your name**.
- **The secret of an invite goes to the address in it**, also when another one is given in the settings or in `.coop.json`. To reach the relay at another address, for example through a tunnel, give that one as the relay address, and only what follows the `#` as the invite.
- **An invite pasted as the address is refused**: an address is shown and is not kept secret. `coop status` then says where it goes, without showing it. In a repository's `.coop.json` it has been seen by everyone with the repository, so that person has to be removed and invited again.

co-op reads its settings when a session starts: a checkout's background daemon that is still running with other settings (an older server URL, no token yet) is replaced then. Its hooks are the only place the plugin options reach: a `coop` command run from a shell never replaces a running daemon of the same or a newer version, and if none runs it starts one with the shell's settings, which the next hook of a session replaces. Sessions open in the same checkout share its daemon, with the settings of the one that started, or was cleared with `/clear`, last (a compaction does not count; an agent without a relay of its own [can only switch sharing off](#settings)). You need not ask whether it is connected: when a relay is configured and a checkout is not connected to it, co-op tells you the reason once per session, in a line that Claude Code shows to you and not to the agent.

To try it without installing anything, start Claude Code with the plugin for one session (not on top of an installed copy: both would run):

```bash
export COOP_TOKEN='<your invite>'   # with a team token, also COOP_SERVER=ws://<relay-host>:7667 COOP_USER=<your-name>
claude --plugin-dir /path/to/co-op/plugin
```

The address can also be committed as `.coop.json` (`{ "server": "ws://..." }`) at the root of your repository, but anyone can write that file in a repository you clone, so co-op sends nothing to an address that only `.coop.json` gives: no token, prompt, path or code. It says so, and each person who knows the address to be their team's sets it in their own settings. Only a relay without a token on your own machine (`localhost`, `127.0.0.1`) is used from there as it is. Write the address with its `ws://` or `wss://`: without it co-op does not connect, and says so.

Two checkouts are in the same room, that is on the same board, when they have the same `origin`, however each writes it: ssh or https, upper or lower case, an ssh alias (`ssh -G` tells the real host, without connecting), a short name from git's `insteadOf`, the ssh and https forms of Azure DevOps and Bitbucket Server. A repository without an `origin` goes by its first commit, and one without either joins as soon as it has one. `coop status` names the board (`board:   github.com/acme/widgets`, never with a user or password from the URL): two developers who do not see each other compare that line. A checkout copied with its `.git` folder counts as a checkout of its own, and so does one that was moved.

### When it does not connect

Ask your agent for `coop status` and look at the `relay:` and `board:` lines. After any change to the settings, start a new session.

| It says | What to do |
| --- | --- |
| `no relay configured` | No invite is set: [README](../README.md#2-join-everyone-in-your-repository). |
| `an invite is set but it is not whole` | Paste the entire line again: the address, a `#` and the secret. |
| `~/.coop/config.json is not valid JSON` | Compare the file with the example in the same line. |
| `your team token is not sent there`, `nothing is sent there` | The address comes only from the repository's `.coop.json`. If it is your team's relay, put it in **Relay address** (`server_url`, or `COOP_SERVER`) yourself. |
| `this repository's .coop.json is not valid JSON` | Correct the file, for example a comma too many. Until then nothing in it counts, and `coop adopt` is off. |
| `setting: NOT applied` | Something is written in a settings file and does not count. The line says what and why. co-op also tells you, once per session. |
| `cannot reach it` | Is the relay's machine on and awake, and are you on its network or VPN? `nc -vz <host> 7667` from your machine tells whether the port answers: if not, open it in the firewall there. If the relay's address has changed, run its `install` again with `--address`, for the invites to come. The secrets stay good: each person replaces the address in their invite, the part before the `#`, and pastes the line again. A host name, or an IP address reserved for that machine in the router, does not change. |
| `cannot reach it`, where programs go out through a proxy | Node.js has to be told to use the proxy: `NODE_USE_ENV_PROXY=1` and its address in `HTTPS_PROXY`, see [TLS](#tls). Through a proxy, a certificate that is not trusted says `cannot reach it` too. |
| `its TLS certificate is not trusted on this machine` | Tell Node.js which certificates to trust: `NODE_EXTRA_CA_CERTS`, or `NODE_USE_SYSTEM_CA=1` when this machine already trusts it, see [TLS](#tls). |
| `it does not know your invite` | Paste the whole line again. If it is whole, it is for another relay, or was replaced by a newer one: ask for a new invite. |
| `your invite does not open this repository` | If it says to see the `fork:` line, do what that says. Otherwise ask whoever runs the relay to add what `board:` shows (`coop-server allow`). |
| `connected`, but you do not see a teammate | Compare the `relay:` and `board:` lines: you two must be on the same relay and the same board. A teammate shows up once they have started a session in that clone. |
| `the relay is older than this plugin` | It works, without what only newer versions do. Whoever runs the relay [updates it](../README.md#update-or-remove-it). |
| `coop: command not found` | In your own terminal that is normal: see [Commands](#commands). In your agent, the plugin is not installed, or the session is older than it. |
| nothing at all, ever | The hooks need `node` on the `PATH` your agent starts with: check `node --version` there. |

### Versions that work together

A team does not have to update on one day.

- **Any 1.3 or later and any 2.x work together**, plugins and relay, in any mix. What only the newer one knows is left out: 1.3 does not take the relay's address from an invite, so set `server_url` as well, or update. In 2.x two things never change: the protocol number, without which a relay refuses a checkout, and how a board gets its name from the repository's address, without which two people sit on two boards.
- **1.2 and earlier may be on another board.** 1.3 changed that name for addresses with capital letters, ssh aliases, and Azure DevOps or Bitbucket Server. [Forks](#working-from-forks) that the project lists are on its board from 1.4.1 on.
- **Update the relay first**, then people in any order. An older relay leaves out what it does not know, for everyone; `coop status` then has an `update:` line.
- **On one machine, update every agent together and restart them**: the agents in one checkout share its background process. In a session still open on 1.4.1 or older, `coop restack` changes nothing and says to start a new one.

### Working from forks

A fork has another `origin`, so by itself it is on another board. To have everyone on the project's, the team lists the forks in `.coop.json` on the project's main branch:

```json
{ "board": "github.com/acme/widgets", "forks": ["github.com/maya/widgets", "github.com/zoe/widgets"] }
```

Whoever clones the project itself changes nothing. Whoever works from a listed fork needs the project as a remote, which `gh repo clone` sets up by itself, and its main fetched:

```bash
git remote add upstream https://github.com/acme/widgets.git
git fetch upstream
```

The next session of that checkout is on the project's board. The remote has to be called `upstream`: any other one, such as a contributor's fork you added to look at a pull request, never changes the board. If the project's main branch is not called `main` or `master`, run `git remote set-head upstream -a` too.

- **Both sides have to say it**: the project by listing the fork, the developer by having the project as the remote `upstream`. The file counts as it is on the project's main, not as it is in your working tree. A fork that is not listed, such as a private copy of a public project, stays on its own board, also when it has an `upstream` and a copy of that file.
- **`coop status` says which it is.** A checkout that is on the project's board instead of its own fork's has a `fork:` line that says so. One that could be there and is not has a `fork:` line with what is missing.
- **Invites are for the project's address**: `coop-server invite maya --repo github.com/acme/widgets`. The fork needs none of its own.
- **The project's main is what counts.** Changes, trial merges, `coop adopt` and `coop restack` compare with `upstream/main`, not with the fork's own `main`, which is as old as its last sync. co-op never fetches: run `git fetch upstream` where this guide says `git fetch`.
- To take a fork off the board, remove it from the list; its checkouts move at their first session after they fetch that. To shut a person out, use `coop-server remove`.

### The relay as a service

`coop-server install` works on Linux (a systemd user service) and macOS (a launchd agent), without administrator rights. It listens on every network interface of the machine unless you say otherwise with `--host`, takes the relay's other options too, and lets in only people who were invited: it refuses a team token. It prints each file it writes:

- a copy of the program, `~/.coop/coop-server.cjs`, so that the clone or the download can go;
- the options, `~/.coop/service.json`, which `invite`, `allow`, `people` and `remove` use too: no need to repeat `--db` or `--address`;
- the service: `~/.config/systemd/user/coop-server.service`, or `~/Library/LaunchAgents/io.github.leobernazzoli.coop-server.plist`.

The address it prints is this machine's on its network. If teammates use another one (a host name, a VPN's address), give it with `--address`; with a certificate you must, since it names a host.

**Run it again** to change an option, or from a newer `coop-server.cjs` to update the relay. The options you do not give stay as they were (`--tls-cert "" --tls-key ""` takes a certificate away), and the database is kept. When the new port is in use, or the certificate and key do not load as a pair, it says so and the relay that runs stays as it is. Run it again too when the Node.js it was installed with is gone, as after an update with nvm or fnm. **`coop-server uninstall`** stops the relay and removes the three files. The database and the log stay.

- **Linux.** The log is `journalctl --user -u coop-server`. A user's services stop at logout unless they linger: `install` switches that on (`loginctl enable-linger`), or tells you the command when the system wants an administrator for it; `uninstall` leaves it on. After a certificate renewal, `systemctl --user kill -s HUP coop-server`.
- **macOS.** The log is `~/.coop/relay.log`. The relay starts when you log in, not before, and does not answer while the Mac sleeps. After a certificate renewal, `launchctl kill HUP gui/$(id -u)/io.github.leobernazzoli.coop-server`.
- **Windows** has no `install`: start `node coop-server.cjs --host 0.0.0.0 --invited-only` from a task of your own in Task Scheduler, triggered at startup or at log on. In the task's settings, clear "Stop the task if it runs longer than", or Windows stops the relay after three days, and let it restart if it fails; under Conditions, clear "Start the task only if the computer is on AC power".

**The log says who was refused**, and why (in a container, `docker compose -f deploy/compose.yml logs relay`): `refused maya: auth (removed)` for an access you took back, `refused maya: repository` for one that does not open that repository, `refused someone unknown: auth (unknown)` for a secret the relay does not know. A checkout that is refused tries again every half minute, so each of these is written once an hour at most, with how many more came since the last time. Everyone the relay does not know counts together, and nothing they send is written: not the secret, and not the name they give. On a relay with a team token, which cannot check a name, that is everyone.

### The relay in a container

On a server with a public name and Docker, `deploy/` has the relay behind [Caddy](https://caddyserver.com), which gets the certificate and renews it. Ports 80 and 443 must be open:

```bash
echo COOP_DOMAIN=relay.example.com > deploy/.env
docker compose -f deploy/compose.yml up -d --build
docker compose -f deploy/compose.yml exec relay coop-server invite maya --repo github.com/acme/shop
```

The invite then says `wss://relay.example.com`. Both containers come back after a restart, and the database is in the volume `coop_board`. The relay itself is not reachable from outside, only through Caddy; its log warns about plain WebSocket all the same, since it cannot know. The image alone is `docker build -f deploy/Dockerfile -t coop-relay .`: it listens on 7667, keeps its database in `/data`, and lets in only people who were invited.

### Backup

If the relay's database is lost, everyone has to be invited again. While the relay runs, a plain copy of `server.db` can miss what was written last: SQLite keeps that in a file next to it. This command makes a whole copy, readable only by you, while the relay goes on:

```bash
node -e 'process.umask(0o077); new (require("node:sqlite").DatabaseSync)(process.argv[1], { readOnly: true }).prepare("VACUUM INTO ?").run(process.argv[2])' \
  ~/.coop/server.db ~/coop-$(date +%F).db
```

Run it as the user the relay runs as. The first path is the database (`--db`, if you gave one), the second the copy; it does not write over a file that is there. On Windows, where those permissions do not apply, the copy is as private as its folder. For the relay [in a container](#the-relay-in-a-container):

```bash
docker compose -f deploy/compose.yml exec relay node -e 'process.umask(0o077); new (require("node:sqlite").DatabaseSync)(process.argv[1], { readOnly: true }).prepare("VACUUM INTO ?").run(process.argv[2])' \
  /data/server.db /data/copy.db
docker compose -f deploy/compose.yml cp relay:/data/copy.db ~/coop-$(date +%F).db
docker compose -f deploy/compose.yml exec relay rm /data/copy.db
```

**The copy holds all that the database does**: who was invited, on which repositories, a hash of each secret (never the secret), and the board, with file paths, prompts, plans, notes and decisions. What expires on the relay stays in the copy until you delete it. The options of `install` (`~/.coop/service.json`) and the certificate are not in it.

**To restore one**, stop the relay, put the copy in place of the database, without the two files that may be next to it, and start the relay again:

```bash
systemctl --user stop coop-server   # on macOS: launchctl bootout gui/$(id -u)/io.github.leobernazzoli.coop-server
rm -f ~/.coop/server.db-wal ~/.coop/server.db-shm
cp ~/coop-2026-01-31.db ~/.coop/server.db
node ~/.coop/coop-server.cjs people
node ~/.coop/coop-server.cjs install
```

In a container:

```bash
docker compose -f deploy/compose.yml stop relay
docker compose -f deploy/compose.yml run --rm -T relay sh -c 'rm -f /data/server.db-* && cat > /data/server.db' < ~/coop-2026-01-31.db
docker compose -f deploy/compose.yml run --rm relay coop-server people
docker compose -f deploy/compose.yml start relay
```

**An old copy brings back the people you removed since**: their secret opens the relay again. So look at what `people` lists before you start it, and `remove` them again, which works on a relay that is stopped too. Whoever was invited, or got a new secret, after the copy was made needs a new invite. Checkouts come back by themselves, and tell the board what they are changing now.

### TLS

Without a certificate the relay speaks plain WebSocket, and everyone's secret (or the team token) and any shared code cross the network unencrypted. Started on a network interface that way, it says so in its log. With one, it speaks `wss://`:

```bash
node packages/server/dist/coop-server.cjs --host 0.0.0.0 \
  --tls-cert /etc/letsencrypt/live/relay.example.com/fullchain.pem \
  --tls-key /etc/letsencrypt/live/relay.example.com/privkey.pem
```

- Both files are PEM: the certificate chain and its private key (`COOP_TLS_CERT`, `COOP_TLS_KEY`). The relay does not start if only one is given, if one cannot be read, or if they are not a pair.
- Each plugin's address then starts with `wss://` and names a host the certificate is for: `wss://relay.example.com:7667`.
- After a renewal, `kill -HUP <relay pid>`: it reads both files again, for new connections. If the new pair does not load, it keeps the old one and logs why. Windows has no such signal: restart the relay there.
- A certificate from a private authority, or a self-signed one, is trusted by setting `NODE_EXTRA_CA_CERTS` to its file in the environment your agent starts with, then starting a new session. When the machine's own store already trusts it, as a company's authority often is, `NODE_USE_SYSTEM_CA=1` does it instead, with Node.js 22.19 or a later 22, or 24.6 or newer.
- **Through a proxy on the way out**, Node.js goes only when told to, and co-op with it: set `NODE_USE_ENV_PROXY=1`, and the proxy's address in `HTTPS_PROXY` (`HTTP_PROXY` for a `ws://` relay), in the environment your agent starts with. It takes Node.js 22.21 or a later 22, or 24 or newer. `NO_PROXY` lists the hosts to reach without it. Node.js 22.22 and 26.13 reach a `wss://` relay through a tunnel (`CONNECT`). For a `ws://` one 22.22 does too, but 26.13 needs a proxy that lets WebSocket upgrades through. A new session replaces a background process that started with other values. If the address holds a password, co-op writes it to no file or log; but when Node.js cannot read the address it does not start at all, and the error it prints can show it whole.
- A TLS-terminating proxy in front of a plain relay works too.

When a checkout cannot get in, `coop status` says whether the certificate is not trusted, is for another host name or has expired, and whether the address says `ws://` to a relay that speaks TLS, or the other way round.

### Which coop commands an agent may run

Agents run `coop` through their shell tool. Allow it once, or Claude Code asks (and in some modes refuses) each time. In `.claude/settings.json`, committed so the whole team has it (left uncommitted, the file counts as one of your changes on the board):

```json
{ "permissions": { "allow": ["Bash(coop:*)", "PowerShell(coop:*)"] } }
```

The second rule is for Windows, where Claude Code may run commands in PowerShell: a `Bash` rule does not count there.

These rules let the agent run every command below without asking, including the ones that change something: `coop adopt` writes a teammate's unmerged code into your working tree, `coop restack` makes a merge commit on your branch, and `coop decide` and `coop decisions forget` change the team's board. To approve those yourself, allow only the commands that read and talk (on Windows each one with `PowerShell` too):

```json
{ "permissions": { "allow": ["Bash(coop who:*)", "Bash(coop plan:*)", "Bash(coop graph:*)", "Bash(coop show:*)", "Bash(coop merge-check:*)", "Bash(coop diff:*)", "Bash(coop stack:*)", "Bash(coop msg:*)", "Bash(coop status:*)", "Bash(coop view:*)"] } }
```

`adopt=false` (below) takes `coop adopt` away altogether.

### Which agent does what

Every agent below is on the same board, with the live view, and is stopped once before an edit that would clash. The rest depends on what each one lets a plugin do:

| Agent | Who else is at work | About a file it opens | End of a turn held once | Task list on the board | Tried in a session |
| --- | --- | --- | --- | --- | --- |
| Claude Code | at the prompt | before the call | yes | yes | yes |
| [Codex](#codex) | at the prompt | at the edit only | yes | no | not yet |
| [Cursor](#cursor) | after the next tool call | after the call | yes | no | not yet |
| [Copilot](#copilot) | at the prompt | before the call | yes | no | not yet |
| [OpenCode](#opencode) | at the prompt | after the call | yes | yes | not yet |
| [Droid](#droid) | at the prompt | after the call | yes | no | not yet |
| [Antigravity](#antigravity) | at the prompt | after the call | yes | no | not yet |
| [Amp](#amp) | at the prompt | after the call | yes | no | not yet |
| [Cline](#cline), CLI only | at the prompt | after the call | yes | no | not yet |
| [Devin](#devin), CLI and Desktop | at the prompt | after the call | yes | no | not yet |
| [Junie](#junie), terminal | at the prompt | before the call | no | no | not yet |
| [Kiro](#kiro), CLI only | at the prompt | after the call | yes | no | not yet |

### Codex

OpenAI Codex installs the same plugin, and a checkout where Codex works is on the board like any other. The [README](../README.md#2-join-everyone-in-your-repository) has the prompt that sets it up. It does what Claude Code does by itself or with a plugin option:

- **Settings.** Codex plugins have no options, so co-op reads `~/.coop/config.json`, a file you make: `{ "team_token": "<your invite>" }`, and if you want `share_code`, `adopt`, and with a team token `server_url` and `display_name`, as in [Settings](#settings). It counts for the relay it names and no other: its secret is not sent to the address in a repository's `.coop.json`, nor to one in `COOP_SERVER`. What it switches off (`share_prompt`, `share_plan`, `share_code` or `adopt` set to `false`) counts for every relay. The secret is there in plain text, and an agent that can read your files can read it: keep it readable by you alone (`chmod 600`). To have no such file, start Codex with `COOP_TOKEN` and `COOP_SHARE_CODE` in its environment instead.
- **The `coop` command.** Codex does not put a plugin's commands on the `PATH`: the two-line script does, and finds the installed version after an update.
- **The rule in `.codex/rules/coop.rules`.** Codex runs the model's commands in a sandbox without a network, this machine's own ports included, so `coop` could not reach the checkout's daemon. The rule lets commands that start with `coop`, and nothing else, run outside it and without asking, `coop adopt` and `coop restack` included. To approve those yourself, name the others: `prefix_rule(pattern=["coop", ["who", "plan", "graph", "show", "merge-check", "diff", "stack", "msg", "status", "view"]], decision="allow")`. The rule counts once you have trusted the repository in Codex. Opening the sandbox's network (`network_access = true`) works too, but for every command and to the whole internet. Without either, the notes and the stops still work, since hooks run outside the sandbox: only the commands they name do not.
- **`/hooks`.** Codex runs a plugin's hooks only after you have trusted them there, and asks again after every update.

What works: the board and the live view, the stop before an edit, with one answer for all the files of a patch, the notes at a prompt and after a tool call, and the hold at the end of a turn. A patch that deletes or moves a file a teammate is changing is stopped once too.

What does not:

- Codex reads files through its shell, so nothing is said at a read: a teammate's work on a file, or a decision about it, is told at the edit.
- Its plan and task list do not reach the board; the current prompt does.
- A file changed by a shell command is seen after the fact, as in Claude Code.
- Windows is not tried.

This is checked with Codex 0.179.0: its plugin commands, its hook list and its sandbox were run, and the test suite replays the hook inputs its source describes. A session with a model is not checked yet.

### Cursor

A checkout where Cursor works is on the board like any other.

Paste this into Cursor, in your clone of the repository (macOS or Linux):

```text
Connect this repository to my team's co-op relay, using https://github.com/LeoBernazzoli/co-op:
1. Check that Node.js 22.13 or newer and git 2.40 or newer are installed.
2. If ~/.claude/plugins/cache/coop exists, skip this step: Cursor already runs co-op from there. Otherwise run `git clone --depth 1 https://github.com/LeoBernazzoli/co-op ~/.cursor/plugins/local/coop`.
3. Create ~/.coop/config.json, readable only by me (chmod 600), with exactly this in it:
   { "team_token": "PASTE YOUR INVITE HERE", "share_code": true }
   If the file is already there, change nothing and tell me.
4. In a folder of my PATH outside this repository, create an executable script named coop with these two lines. If a coop command is already there, tell me instead:
   #!/bin/sh
   exec ~/.cursor/plugins/local/coop/plugin/bin/coop "$@"
   If you skipped step 2, the second line is instead:
   exec "$(ls -td ~/.claude/plugins/cache/coop/coop/*/bin/coop | head -n 1)" "$@"
5. In this repository's .cursor/permissions.json, add "coop" to terminalAllowlist, and in .cursor/cli.json add "Shell(coop)" to permissions.allow. Keep everything already there. Tell me that terminalAllowlist replaces the command allowlist in Cursor's settings, so that I can copy mine into it.
6. Do not ask me for my invite, and do not open ~/.coop/config.json again. Tell me to paste the whole line I was given into it with an editor, to check that "Include Third-Party Plugins, Skills, and Other Configs" is on in Cursor's settings, under Agents, to restart Cursor, and then to ask you for `coop status`: it should say "relay: connected".
```

What each step is for:

- **With co-op installed in Claude Code on the same machine**, there is nothing to install: Cursor runs the hooks of the Claude Code plugins it finds.
- **Without Claude Code**, co-op goes in Cursor's folder for local plugins. To update it, `git -C ~/.cursor/plugins/local/coop pull` and restart; to remove it, delete that folder. Cursor for Enterprise loads no local plugin until an administrator allows it.
- With both, each call is answered once.
- Either way, "Include Third-Party Plugins, Skills, and Other Configs" must be on in Cursor's settings, under Agents (it is unless you changed it): without it Cursor runs no plugin's hooks, and `coop status` can still say connected.

The rest is the same either way:

- **Settings** go in `~/.coop/config.json`, as for [Codex](#codex): `{ "team_token": "<your invite>" }`. Cursor does not pass on the options you gave the plugin in Claude Code. Without that file, Cursor joins the board only while a Claude Code session has co-op running in the same checkout.
- **The `coop` command.** Cursor does not put it on the `PATH`: the script of step 4 does.
- **Leave to run it.** Cursor runs most of its agent's commands in a sandbox that refuses connections to this machine, so `coop` cannot reach the checkout's daemon there; commands on the allowlist run outside it and without asking. In `.cursor/permissions.json`, in the repository or in your home folder: `{ "terminalAllowlist": ["coop"] }`. This list takes the place of the one in Cursor's settings, so copy into it what you had there. `cursor-agent` reads `.cursor/cli.json` in the repository instead: `{ "permissions": { "allow": ["Shell(coop)"] } }`. Both allow `coop adopt` and `coop restack` too; to approve those yourself, name the others one by one (`"coop who"`, `"coop status"`, as in the [narrower list](#which-coop-commands-an-agent-may-run)). An allowlist your team's administrator set wins over yours.

What works: the board and the live view, the stop before an edit or a deletion, the notes, and the hold at the end of a turn, which Cursor shows as a message sent in your name.

What does not:

- Cursor passes nothing on to its agent at a prompt, or before a call that goes through. Who else is at work, and what there is to know about a file, are told right after the agent's next tool call: for a file, once it has been read or changed. Only a stop comes before.
- Cursor has no line for you alone, so its agent is asked to tell you when co-op is not connected.
- Its plan and task list do not reach the board; the current prompt does.
- In a workspace with several folders, a prompt and the end of a turn count for the first one; an edit counts for the repository of its file.
- Cloud agents, and the separate terminal program `grok`, are not covered. `grok` runs the plugins of Claude Code, co-op's hooks included: they do nothing there.
- On Windows the `coop` file above needs Git Bash (or a `coop.cmd`, see [Install](#install)). `cursor-agent` there has been reported to run Claude Code's hooks through the wrong shell, which makes them fail; the local plugin's commands are written to work in either shell. The hooks were run on Windows through PowerShell 7, without Cursor; through Windows PowerShell 5 the first one of a checkout can take until its timeout ([#162](https://github.com/LeoBernazzoli/co-op/issues/162)), and names with accents arrive garbled: use PowerShell 7.

This follows Cursor's documentation as of December 2026, which now calls it Grok Build, and hook calls its users published; the test suite replays inputs of that shape through the plugin's own hook files. It is not tried in Cursor itself yet.

### Copilot

Paste this into Copilot, in your clone of the repository (macOS or Linux):

```text
Connect this repository to my team's co-op relay, using https://github.com/LeoBernazzoli/co-op:
1. Check that Node.js 22.13 or newer and git 2.40 or newer are installed.
2. Run `copilot plugin marketplace add LeoBernazzoli/co-op`, then `copilot plugin install coop@coop`.
3. Create ~/.coop/config.json, readable only by me (chmod 600), with exactly this in it:
   { "team_token": "PASTE YOUR INVITE HERE", "share_code": true }
   If the file is already there, change nothing and tell me.
4. In a folder of my PATH outside this repository, create an executable script named coop with these two lines. If a coop command is already there, tell me instead:
   #!/bin/sh
   exec sh "${COPILOT_HOME:-$HOME/.copilot}/installed-plugins/coop/coop/bin/coop" "$@"
5. Do not ask me for my invite, and do not open ~/.coop/config.json again. Tell me to paste the whole line I was given into it with an editor, to start a new Copilot session here, and to ask you for `coop status`, allowing coop for this repository when asked: it should say "relay: connected".
```

GitHub Copilot installs the same plugin, and a checkout where it works is on the board like any other. This counts for the Copilot CLI and for VS Code where its agent runs on the CLI. To update it, `copilot plugin update coop`; to remove it, `copilot plugin uninstall coop` and `copilot plugin marketplace remove coop`. Copilot does not run what is installed in Claude Code, so nothing runs twice.

- **Settings** go in `~/.coop/config.json`, as for [Codex](#codex): `{ "team_token": "<your invite>" }`.
- **The `coop` command.** Copilot does not put it on the `PATH`: the script of step 4 does.
- **Leave to run it.** Copilot asks at the first `coop` command: answer that it need not ask again in this repository. For one session, `copilot --allow-tool='shell(coop:*)'` does it, `coop adopt` and `coop restack` included; to approve those yourself, name the others, `shell(coop who:*)` and so on.
- **The sandbox** (`/sandbox`) is off unless you or your company switch it on. co-op's hooks run inside it too, and both they and `coop` need a direct connection to this machine. On macOS that takes **Allow local network** on, and no proxy, host rules or credential masking: masking for Git and `gh` is on by default. On Linux it is not possible. Without the connection co-op says nothing and every call goes through.

What works: the board and the live view, the notes at a prompt, at a read and after a tool call, the stop before an edit, whichever of its tools Copilot edits with, and the hold at the end of a turn.

What does not:

- Copilot has no line for you alone, so its agent is asked to tell you when co-op is not connected.
- Its task list does not reach the board; the current prompt does.
- A file changed by a shell command is seen after the fact, as in Claude Code.
- VS Code's older Local agent uses other tools, and co-op does not follow its edits before they are made. The Copilot agent that works on GitHub's servers cannot reach a relay on your network, and is not covered.
- On Windows the `coop` file above needs Git Bash (or a `coop.cmd`, see [Install](#install)). The hooks were run there through PowerShell 7, without Copilot.

This is checked against the program of Copilot CLI 1.0.129, which was read and not run, and GitHub's hooks reference; the test suite replays inputs of that shape. A session is not tried yet.

### OpenCode

OpenCode loads co-op as one of its plugins, and a checkout where it works is on the board like any other. It takes OpenCode 2.6 or newer: OpenCode 1 cannot run this plugin. The [README](../README.md#2-join-everyone-in-your-repository) has the prompt that sets it up:

- **The plugin** is a clone of this repository in `~/.config/opencode/plugins/coop`, a folder OpenCode loads plugins from by itself. To update it, `git -C ~/.config/opencode/plugins/coop pull`, then start a new session; to remove it, delete that folder. OpenCode does not run what is installed in Claude Code, so nothing runs twice.
- **Node.js.** The plugin starts `node`, which must be on the `PATH` of OpenCode's server. Without it co-op says nothing and every call goes through. If `coop status` says it is connected but your agent hears nothing, run `opencode service restart` from a terminal where `node --version` works.
- **Settings** go in `~/.coop/config.json`, as for [Codex](#codex): `{ "team_token": "<your invite>" }`. They are read when a session starts.
- **The `coop` command.** The plugin puts it on the `PATH` of the commands OpenCode runs. In your own terminal it is `~/.config/opencode/plugins/coop/plugin/bin/coop`.
- **Leave to run it.** OpenCode runs commands without asking unless you gave it other rules, and that counts for `coop adopt` and `coop restack` too. To approve those yourself, add this to `permissions` in `opencode.jsonc`, after your other rules:

  ```jsonc
  { "action": "shell", "resource": "coop adopt *", "effect": "ask" },
  { "action": "shell", "resource": "coop restack *", "effect": "ask" },
  ```

  With a rule that asks for every command, `{ "action": "shell", "resource": "coop *", "effect": "allow" }` before those two lets the others run.

What works: the board and the live view, with the task list; the notes at a prompt, at a read and after a tool call; the stop before an edit, whichever of its tools OpenCode edits with, Code Mode included; and the hold at the end of a turn. The notes and the hold show in the conversation as short lines from co-op. A subagent counts as part of the session that started it.

What does not:

- The notes and the hold use two hooks that OpenCode calls experimental (`experimental.step` and `experimental.idle`). If a later version drops them, both go silent; the stop before an edit does not depend on them.
- OpenCode does not hold a turn that you interrupt or that ends in an error, and a subagent's end is not held.
- What there is to know about a file you may edit is told right after the call, not before it. Only a stop comes before.
- In Code Mode a stop reaches the agent's script as an error, and the agent hears of it at its next step, when the script may have tried again.
- OpenCode has no line for you alone, so its agent is asked to tell you when co-op is not connected.
- It does not say when a session is over: your task stays on the board until the daemon stops, 30 minutes after the last call.
- A file changed by a shell command is seen after the fact, as in Claude Code. Files on another machine that OpenCode works on are not covered.
- On Windows the `coop` command runs in Git Bash and in PowerShell. The hooks start `node` without a shell.

This follows the documentation and the source of OpenCode 2.6.7, which were read and not run; the test suite loads the plugin and calls it as that source does. It is not tried in a live session yet.

### Droid

Paste this into Factory's Droid, in your clone of the repository (macOS or Linux):

```text
Connect this repository to my team's co-op relay, using https://github.com/LeoBernazzoli/co-op:
1. Check that Node.js 22.13 or newer and git 2.40 or newer are installed.
2. Run `droid plugin marketplace add LeoBernazzoli/co-op`, then `droid plugin marketplace list` to see the name it got (co-op, I expect), then `droid plugin install coop@<that name> --scope user`.
3. Create ~/.coop/config.json, readable only by me (chmod 600), with exactly this in it:
   { "team_token": "PASTE YOUR INVITE HERE", "share_code": true }
   If the file is already there, change nothing and tell me.
4. In this repository's .factory/settings.json, add this rule to permissionRules (its version is 1), keeping everything already there, then run `droid rules check`:
   { "id": "coop", "decision": "allow", "match": { "prefix": ["coop"] }, "tests": { "match": ["coop status"], "noMatch": ["cooper"] } }
5. Do not ask me for my invite, and do not open ~/.coop/config.json again. Tell me to paste the whole line I was given into it with an editor, to start a new Droid session here, and to ask you for `coop status`: it should say "relay: connected".
```

Droid installs the same plugin as Claude Code. To update it, `droid plugin marketplace update`, then `droid plugin update coop@co-op`; to remove it, `droid plugin uninstall coop@co-op`, with the name `droid plugin marketplace list` shows.

- **Settings** go in `~/.coop/config.json`, as for [Codex](#codex): `{ "team_token": "<your invite>" }`.
- **The `coop` command.** The plugin puts it on the `PATH` of the commands Droid runs, through the file Droid gives each session for that. Your own terminal does not have it.
- **Leave to run it.** The rule lets Droid run every `coop` command without asking, `coop adopt` and `coop restack` included; to approve those yourself, write a rule for each of the others, with `"prefix": ["coop", "who"]` and so on. Where Factory has not switched these rules on for your organization, Droid asks as its autonomy level says.
- **Trust.** Droid runs no hooks in a folder until you have trusted it.
- **The sandbox** (`sandbox.enabled`) is off unless you or your company switch it on. co-op's hooks run inside it too and cannot reach this machine's own ports: co-op then says nothing and every call goes through.

What works: the board and the live view, the notes at a prompt and after a tool call, the stop before an edit, whichever of its tools Droid edits with, and the hold at the end of a turn.

What does not:

- What there is to know about a file is told right after the call, not before it. Only a stop comes before.
- After a call that failed nothing is told; it comes with the next one.
- A subagent counts as a session of its own, and its end is not held.
- What you should know, such as that co-op is not connected, Droid's agent is asked to tell you.
- Its task list does not reach the board; the current prompt does.
- A file changed by a shell command is seen after the fact, as in Claude Code.
- On Windows the plugin does not put `coop` on the `PATH`. The hooks were not run there with Droid.

This follows Factory's documentation of December 2026 and the program of Droid 1.40.0, which was read and not run; the test suite replays inputs of that shape through the plugin's own hook file. It is not tried in a live session yet.

### Antigravity

It takes Google Antigravity 2.41.1 or newer, or its CLI (`agy`) 1.5.30 or newer. **Do not install it on an older one**: those take a hook's empty answer for a refusal, and would block every read and edit. The separate Antigravity IDE loads plugins from the same folder, and its documentation does not say since which version it is safe: if it refuses to read files, delete the folder.

Paste this into Antigravity, in your clone of the repository (macOS or Linux):

```text
Connect this repository to my team's co-op relay, using https://github.com/LeoBernazzoli/co-op:
1. Check that Node.js 22.13 or newer and git 2.40 or newer are installed. Ask me whether my Antigravity app is 2.41.1 or newer (`agy --version`: 1.5.30 or newer). If it is older, or I do not know, stop here.
2. Run `git clone --depth 1 https://github.com/LeoBernazzoli/co-op ~/.gemini/config/plugins/coop`.
3. Create ~/.coop/config.json, readable only by me (chmod 600), with exactly this in it:
   { "team_token": "PASTE YOUR INVITE HERE", "share_code": true }
   If the file is already there, change nothing and tell me.
4. In a folder of my PATH outside this repository, create an executable script named coop with these two lines. If a coop command is already there, tell me instead:
   #!/bin/sh
   exec ~/.gemini/config/plugins/coop/plugin/bin/coop "$@"
5. Do not ask me for my invite, and do not open ~/.coop/config.json again. Tell me to paste the whole line I was given into it with an editor, to allow command(coop) in Antigravity's permissions, to restart Antigravity, and to ask you for `coop status`, run outside the terminal sandbox: it should say "relay: connected".
```

- **The plugin** is a clone of this repository in `~/.gemini/config/plugins/coop`, a folder that the app, the CLI and the IDE load plugins from. To update it, `git -C ~/.gemini/config/plugins/coop pull` and restart; to remove it, delete that folder. Do not bring co-op over from Claude Code with `agy plugin import` as well: that copy does not know Antigravity's tools.
- **Node.js.** The hooks start `node`, which must be on the `PATH` Antigravity has. An app started from the Dock may not have the one of your terminal. Without it co-op says nothing and every call goes through.
- **Settings** go in `~/.coop/config.json`, as for [Codex](#codex): `{ "team_token": "<your invite>" }`. They are read when a conversation starts.
- **Leave to run it.** Antigravity runs its agent's commands in a sandbox without a network, where `coop` cannot reach the checkout's daemon: it says so, and the agent has to run it outside. The permission `command(coop)` lets it do that without asking, `coop adopt` and `coop restack` included; to approve those yourself, name the others, `command(coop who)` and so on. In the app it goes in Settings > Permissions, in the allow list. For the CLI, in `~/.gemini/antigravity-cli/settings.json`: `{ "permissions": { "allow": ["command(coop)"] } }`. The notes and the stops should not need it: the sandbox is described as one for its agent's commands, not for hooks.

What works: the board and the live view, the notes at a prompt and after a tool call, the stop before an edit, and the hold at the end of a turn. A subagent counts as part of the conversation that started it.

What does not:

- What there is to know about a file is told right after the call, not before it. Only a stop comes before. The note is added to the result of the call, the only place Antigravity has for it.
- After a call that failed, or that gives no text, such as an image, nothing is told; it comes with the next one.
- Antigravity does not hold a turn that you stop or that ends in an error, and a subagent's end is not held.
- When one call makes several edits in a file, co-op goes by the whole file, not by the lines.
- Antigravity has no line for you alone, so its agent is asked to tell you when co-op is not connected.
- Its plan and task list do not reach the board; the current prompt does.
- It does not say when a conversation is over: your task stays on the board until the daemon stops, 30 minutes after the last call.
- In a workspace with several folders, a prompt and the end of a turn count for the first one; an edit counts for the repository of its file.
- A file changed by a shell command is seen after the fact, as in Claude Code. Remote agents are not covered. In the Antigravity IDE, whether the notes after a call arrive is not documented.
- On Windows the `coop` file above needs Git Bash (or a `coop.cmd`, see [Install](#install)).

This follows Google's documentation of December 2026 (app 2.43.0, CLI 1.5.30); the test suite replays inputs of that shape through the plugin's own hook file. It is not tried in Antigravity itself yet.

### Amp

Paste this into Amp, in your clone of the repository (macOS or Linux):

```text
Connect this repository to my team's co-op relay, using https://github.com/LeoBernazzoli/co-op:
1. Check that Node.js 22.13 or newer and git 2.40 or newer are installed.
2. Run `git clone --depth 1 https://github.com/LeoBernazzoli/co-op ~/.config/amp/plugins/coop`, then `amp plugins list`: coop must be in it, without an error.
3. Create ~/.coop/config.json, readable only by me (chmod 600), with exactly this in it:
   { "team_token": "PASTE YOUR INVITE HERE", "share_code": true }
   If the file is already there, change nothing and tell me.
4. In a folder of my PATH outside this repository, create an executable script named coop with these two lines. If a coop command is already there, tell me instead:
   #!/bin/sh
   exec env COOP_AGENT=Amp ~/.config/amp/plugins/coop/plugin/bin/coop "$@"
5. Do not ask me for my invite, and do not open ~/.coop/config.json again. Tell me to paste the whole line I was given into it with an editor, to quit Amp and start it again here, and to ask you for `coop status`: it should say "relay: connected".
```

- **The plugin** is a clone of this repository in `~/.config/amp/plugins/coop`, a folder Amp loads plugins from by itself (`$XDG_CONFIG_HOME/amp/plugins/coop` if you set that variable). To update it, `git -C ~/.config/amp/plugins/coop pull` and start Amp again; to remove it, delete that folder and the `coop` script. Amp does not run the hooks installed in Claude Code, so nothing runs twice.
- **Node.js.** The plugin starts `node`, which must be on Amp's `PATH`. Without it co-op says nothing and every call goes through.
- **Settings** go in `~/.coop/config.json`, as for [Codex](#codex): `{ "team_token": "<your invite>" }`. They are read when a thread first needs them.
- **Leave to run it.** Amp runs its agent's commands without asking, `coop adopt` and `coop restack` included. `"adopt": false` in the repository's `.coop.json` takes `coop adopt` away.
- **It approves nothing.** Amp wants an answer from a plugin before every call, and `allow` is the one it takes for a plugin that has no say. co-op's plugin gives that one when it does not stop the call. Amp has no question to you that it would skip, and another plugin's refusal still counts.

What works: the board and the live view, the notes at a prompt and after a tool call, the stop before an edit, whichever of its tools Amp edits with, and the hold at the end of a turn.

What does not:

- What there is to know about a file is told right after the call, not before it. Only a stop comes before.
- A note goes at the end of a call's result. An edit's result and an image have no place for it: it comes with the next result that has text, or at the next prompt.
- Amp does not hold a turn that you interrupt or that ends in an error.
- A subagent that has a thread of its own counts as a session of its own, and its end is not held.
- Amp's agent is asked to tell you when co-op is not connected.
- Its task list does not reach the board; the current prompt does.
- Amp does not say when a thread is over: your task stays on the board until the daemon stops, 30 minutes after the last call.
- With `amp -x`, the prompt and the end of the turn reach co-op only if you add `--plugin-ready-timeout`.
- A file changed by a shell command, or by a tool that runs on Amp's servers, is seen after the fact. Threads that run in Amp's cloud are not covered.
- On Windows the folder is `%USERPROFILE%\.config\amp\plugins\coop`, and the `coop` file above needs Git Bash (or a `coop.cmd`, see [Install](#install)).

This follows Amp's plugin documentation and types of 23 December 2026. The arguments and results of its tools come from its release of 14 May 2026, the last one whose code can be read; the names of the arguments are also in the current program, which was not run. The test suite loads the plugin and calls it in that shape. It is not tried in a live session yet.

### Cline

It takes Cline's CLI 3.0.77 or newer, or Kanban, its board of agents. **The Cline extension for VS Code and JetBrains is not covered**: it loads no plugins, and its own hooks can only end the whole run, not stop one call.

Paste this into Cline, in your clone of the repository (macOS or Linux):

```text
Connect this repository to my team's co-op relay, using https://github.com/LeoBernazzoli/co-op:
1. Check that Node.js 22.13 or newer, git 2.40 or newer and Cline 3.0.77 or newer (`cline --version`) are installed.
2. Run `git clone --depth 1 https://github.com/LeoBernazzoli/co-op ~/.cline/plugins/coop`.
3. Create ~/.coop/config.json, readable only by me (chmod 600), with exactly this in it:
   { "team_token": "PASTE YOUR INVITE HERE", "share_code": true }
   If the file is already there, change nothing and tell me.
4. In a folder of my PATH outside this repository, create an executable script named coop with these two lines. If a coop command is already there, tell me instead:
   #!/bin/sh
   exec env COOP_AGENT=Cline ~/.cline/plugins/coop/plugin/bin/coop "$@"
5. Do not ask me for my invite, and do not open ~/.coop/config.json again. Tell me to paste the whole line I was given into it with an editor, to quit Cline and start it again here, and to ask you for `coop status`: it should say "relay: connected".
```

- **The plugin** is a clone of this repository in `~/.cline/plugins/coop`, a folder Cline loads plugins from by itself. To update it, `git -C ~/.cline/plugins/coop pull` and start a new session; to remove it, delete that folder and the `coop` script.
- **Node.js.** The plugin starts `node`, which must be on Cline's `PATH`. Without it co-op says nothing and every call goes through.
- **Settings** go in `~/.coop/config.json`, as for [Codex](#codex): `{ "team_token": "<your invite>" }`. They are read when a session starts.
- **Leave to run it.** The CLI approves every tool call by itself unless you start it with `--auto-approve false`, and that counts for `coop adopt` and `coop restack` too. `"adopt": false` in the repository's `.coop.json` takes `coop adopt` away.
- **What is always in its context.** Cline gets no skill from this plugin, but a rule of two sentences: what co-op is, and where its instructions and its command are.

What works: the board and the live view, the notes at a prompt and after a tool call, the stop before an edit, whichever of its tools Cline edits with, and the hold at the end of a turn. A subagent counts as part of the session that started it.

What does not:

- What there is to know about a file is told right after the call, not before it. Only a stop comes before. When one call reads more than five files, it is told about the first five.
- Cline waits 3 seconds for a plugin. When co-op needs longer, the call goes through and the note comes with the next one. A stop that comes too late is lost.
- Cline has no way to hold a turn, so co-op sends a message once the turn is over, and the agent goes on from there. With a single prompt (`cline "..."`) the session is gone by then. A turn that you interrupt or that ends in an error is not held.
- The prompts and turns of the agents in a Cline team are taken for yours: nothing tells them apart.
- Cline's agent is asked to tell you when co-op is not connected.
- Its task list does not reach the board; the current prompt does.
- A file changed by a shell command is seen after the fact, as in Claude Code.
- On Windows the `coop` file above needs Git Bash (or a `coop.cmd`, see [Install](#install)).

This follows the documentation and the source of Cline's CLI 3.0.77, which were read and not run; the test suite loads the plugin and calls it as that source does. It is not tried in a live session yet.

### Devin

Paste this into Devin's CLI, in your clone of the repository (macOS or Linux):

```text
Connect this repository to my team's co-op relay, using https://github.com/LeoBernazzoli/co-op:
1. Check that Node.js 22.13 or newer and git 2.40 or newer are installed.
2. Run `git clone --depth 1 https://github.com/LeoBernazzoli/co-op ~/.config/devin/coop`, then `devin plugins install --local ~/.config/devin/coop/plugin`, then `devin plugins list`: coop must be in it.
3. Create ~/.coop/config.json, readable only by me (chmod 600), with exactly this in it:
   { "team_token": "PASTE YOUR INVITE HERE", "share_code": true }
   If the file is already there, change nothing and tell me.
4. In a folder of my PATH outside this repository, create an executable script named coop with these two lines. If a coop command is already there, tell me instead:
   #!/bin/sh
   exec env COOP_AGENT=Devin ~/.config/devin/coop/plugin/bin/coop "$@"
5. In this repository's .devin/config.json, add "Exec(coop)" to permissions.allow, keeping everything already there.
6. Do not ask me for my invite, and do not open ~/.coop/config.json again. Tell me to paste the whole line I was given into it with an editor, to start a new Devin session here, and to ask you for `coop status`: it should say "relay: connected".
```

- **The plugin** is the one of Claude Code, linked to that clone, on this machine only. To update it, `git -C ~/.config/devin/coop pull` and start a new session; to remove it, `devin plugins remove coop --local`, then delete that folder and the `coop` script. `/hooks` in Devin lists its hooks. An enterprise can switch CLI plugins off for its members.
- **Settings** go in `~/.coop/config.json`, as for [Codex](#codex): `{ "team_token": "<your invite>" }`.
- **Leave to run it.** The rule lets Devin run every `coop` command without asking, `coop adopt` and `coop restack` included; to approve those yourself, add `"Exec(coop adopt)"` and `"Exec(coop restack)"` to `permissions.ask`.
- **The sandbox** (`--sandbox`) is off unless you or your company switch it on. Whether co-op can be reached from inside it is not known.

What works: the board and the live view, the notes at a prompt and after a tool call, the stop before an edit or a patch, and the hold at the end of a turn.

What does not:

- What there is to know about a file is told right after the call, not before it. Only a stop comes before.
- Devin's agent is asked to tell you when co-op is not connected.
- Its task list does not reach the board; the current prompt does.
- A notebook edit and a file changed by a shell command are seen after the fact.
- Devin's documentation says that Desktop runs the same hooks. Cloud sessions are not covered.
- On Windows the `coop` file above needs Git Bash.

This follows Devin's documentation of December 2026. It names the tools but not all their arguments: those of `read`, `edit` and `write` come from hook calls that others recorded, and a patch is found by its first line, whatever its argument is called. The test suite replays inputs of that shape through the plugin's own hook file. It is not tried in a live session yet.

### Junie

Paste this into JetBrains' Junie CLI, in your clone of the repository (macOS or Linux):

```text
Connect this repository to my team's co-op relay, using https://github.com/LeoBernazzoli/co-op:
1. Check that Node.js 22.13 or newer and git 2.40 or newer are installed.
2. Ask me to type `/extensions marketplace add LeoBernazzoli/co-op`, then `/extensions install coop`, and to choose the user scope. When I have, check that `ls ~/.junie/extensions/*/coop/bin/coop` finds one file.
3. Create ~/.coop/config.json, readable only by me (chmod 600), with exactly this in it:
   { "team_token": "PASTE YOUR INVITE HERE", "share_code": true }
   If the file is already there, change nothing and tell me.
4. In a folder of my PATH outside this repository, create an executable script named coop with these two lines. If a coop command is already there, tell me instead:
   #!/bin/sh
   exec env COOP_AGENT=Junie "$(ls -td ~/.junie/extensions/*/coop/bin/coop | head -n 1)" "$@"
5. In ~/.junie/allowlist.json, add { "prefix": "coop", "action": "allow" } to rules.executables.rules, keeping everything already there.
6. Do not ask me for my invite, and do not open ~/.coop/config.json again. Tell me to paste the whole line I was given into it with an editor, to start a new Junie session here, and to ask you for `coop status`: it should say "relay: connected".
```

- **The extension** is the plugin of Claude Code. To update it, `/extensions update coop`; to remove it, `/extensions remove coop`, then delete the `coop` script. co-op knows Junie by the project it names and by its folder, `~/.junie/extensions`: leave the extensions there.
- **Settings** go in `~/.coop/config.json`, as for [Codex](#codex): `{ "team_token": "<your invite>" }`.
- **Leave to run it.** The rule lets Junie run every `coop` command without asking, in every project, `coop adopt` and `coop restack` included; to approve those yourself, put `{ "prefix": "coop adopt", "action": "ask" }` and the same for `coop restack` before it. co-op never answers one of Junie's own questions to you.

What works in the terminal: the board and the live view, the notes at a prompt, before a read or an edit and after it, and the stop before an edit.

What does not:

- **The end of a turn is not held**: Junie does not say there which project it is about.
- **In JetBrains IDEs and other ACP clients** Junie runs hooks only when a session starts or ends and before a tool call. The stop works, and the notes come before a read or an edit; your prompt does not reach the board. With `junie -p`, the prompt does not either.
- Junie need not name the project at a tool call. co-op then goes by the file, when its path is absolute. A call with a relative path, as in most patches, goes through unchecked, and is seen after the fact.
- Two Junie sessions in one checkout count as one.
- Junie's agent is asked to tell you when co-op is not connected.
- Its task list does not reach the board.
- Your task stays on the board until the daemon stops, 30 minutes after the last call.
- On Windows the `coop` file above needs Git Bash.

This follows JetBrains' documentation of 21 December 2026, and what others recorded of the folder Junie runs hooks in. The text of its patches is taken to be in the format of Codex's; one in another format goes through unchecked. The test suite replays inputs of that shape through the plugin's own hook file. It is not tried in a live session yet.

### Kiro

It takes Kiro's CLI 3.10.3 or newer, with its V3 harness (`kiro-cli --v3`). **The Kiro IDE is not covered**: its documentation does not say that it loads hooks from your home folder, nor what it sends them.

Paste this into Kiro's CLI, in your clone of the repository (macOS or Linux):

```text
Connect this repository to my team's co-op relay, using https://github.com/LeoBernazzoli/co-op:
1. Check that Node.js 22.13 or newer, git 2.40 or newer and Kiro CLI 3.10.3 or newer (`kiro-cli --version`) are installed.
2. Run `git clone --depth 1 https://github.com/LeoBernazzoli/co-op ~/.kiro/coop`, then `mkdir -p ~/.kiro/hooks ~/.kiro/skills`, `cp ~/.kiro/coop/plugin/hooks/kiro.json ~/.kiro/hooks/coop.json` and `cp -R ~/.kiro/coop/plugin/skills/board ~/.kiro/skills/`.
3. Create ~/.coop/config.json, readable only by me (chmod 600), with exactly this in it:
   { "team_token": "PASTE YOUR INVITE HERE", "share_code": true }
   If the file is already there, change nothing and tell me.
4. In a folder of my PATH outside this repository, create an executable script named coop with these two lines. If a coop command is already there, tell me instead:
   #!/bin/sh
   exec env COOP_AGENT=Kiro ~/.kiro/coop/plugin/bin/coop "$@"
5. In ~/.kiro/settings/permissions.yaml, add this to rules, keeping everything already there:
   - capability: shell
     match: ["coop *"]
     effect: allow
6. Do not ask me for my invite, and do not open ~/.coop/config.json again. Tell me to paste the whole line I was given into it with an editor, to start a new Kiro session here, and to ask you for `coop status`: it should say "relay: connected".
```

- **The hooks** are in `~/.kiro/hooks/coop.json` and run the clone in `~/.kiro/coop`, which must stay there. To update, `git -C ~/.kiro/coop pull`, repeat the two `cp` of step 2 and start a new session; to remove it, delete `~/.kiro/coop`, `~/.kiro/hooks/coop.json`, `~/.kiro/skills/board` and the `coop` script.
- **Settings** go in `~/.coop/config.json`, as for [Codex](#codex): `{ "team_token": "<your invite>" }`.
- **Leave to run it.** The rule lets Kiro run every `coop` command without asking, in every project, `coop adopt` and `coop restack` included; to approve those yourself, add `exclude: ["coop adopt*", "coop restack*"]` to it.
- **The sandbox** is off unless you switch it on or use `/autonomous on`. Its network is blocked by default, so expect `coop` commands not to reach the checkout's daemon from inside it.

What works: the board and the live view, the notes at a prompt and after a tool call, the stop before each of Kiro's tools that write or delete a file, and the hold at the end of a turn.

What does not:

- What there is to know about a file is told right after the call, not before it. Only a stop comes before.
- Kiro's agent is asked to tell you when co-op is not connected.
- Its task list does not reach the board; the current prompt does.
- A file changed by a shell command, or by Kiro's `code` tool, is seen after the fact. Cloud sessions are not covered.
- On Windows the hooks and the `coop` file above need a shell that knows `~`; it is not tried.

This follows Kiro's documentation of 22 December 2026. It names the tools but not the arguments of those that write: these come from what others recorded and from the source of a program built on Kiro. The test suite replays inputs of that shape through the hooks file. It is not tried in a live session yet.

### Trying it alone

To try it on one machine, `node scripts/live-world.mjs` creates a small repository with two clones (`alice` and `bob`) and a relay, and prints a command to start Claude Code in each, a prompt to paste into each, and how to merge the two. Leave it running; Ctrl-C stops the relay and the clones' daemons, and deletes the repository and its clones. The commands use this checkout's plugin through `--plugin-dir` and settings from environment variables, which win over an installed plugin's options.

## Commands

```
coop who [--json]                  who is working where, and the order to merge branches in that are built on one another
coop plan [user] [--full]          what the others intend to do
coop graph <file|file#Symbol|Symbol>   a declaration: what it uses, what uses it, who is on it or next to it
coop decisions [file|file#Symbol|Symbol]   choices already made about that code
coop show <file|file#Symbol> [--from user] [--diff]   a teammate's unmerged version, if they share it
coop merge-check [file] [--from user]  a trial merge of your changed files with theirs: each conflict, both sides
coop adopt <file>... --from <user> build on their unmerged version of those files (and the files of theirs they need, in TypeScript, JavaScript, Python, Go, Java, C# and Rust)
coop adopt --all --from <user>     build on their unmerged version of every file they changed
    --from <user>:<branch>         the same commands, when that person has several checkouts
coop adopt --drop <file>... | --drop --all   stop treating a file as theirs
coop diff [--stat]                 what this branch changes, without the teammate's work it is built on
coop stack [--json]                what this branch is built on, and whose branch is built on it
coop restack [--onto <ref>] [--landed [<user>]] once the other branch is on main: merge main in, on top of what was shared
coop decide <file|file#Symbol|Symbol> <text>   record one, for whoever works on that code next
coop decisions forget <id>         withdraw one that no longer holds
coop msg send <user|"@all"> <text> [--about <file>]
coop msg inbox
coop view                          a live page for people: the picture of all of the above
coop status
coop stop                          stop this checkout's background daemon
```

A file is named by its path from the root of the repository, as co-op prints it, or by its absolute path. In a subfolder, `./file` and `../file` are from there, and so is a path that the root does not have and that folder does; a path that both have is the root's, so that a command co-op prints does the same from any folder. `--from bob` and `--from=bob` are the same. An option the command does not have, or one without its value, is an error, and nothing is done; `--help` after any command prints the list and does nothing else.

Agents are pointed to these commands by the hook messages themselves. co-op shows the signs of a branch name other than letters, digits and `_ . / @ + # -` as a dash, and `--from` takes that form and the real one. A path that no quotes make the same word in every shell is not written into a command, which then says `<file>`: the message names it. (On Windows, one with a `$`, a backtick or a `!` is written for PowerShell and Git Bash: in `cmd.exe`, put it in double quotes.) The easy way to run one yourself is to ask your agent for it.

Your own terminal does not have `coop` when it comes with Claude Code. To add it, make an executable file named `coop` in a folder on your `PATH`, with these two lines (for the other agents, see their sections):

```sh
#!/bin/sh
exec "$(ls -td ~/.claude/plugins/cache/coop/coop/*/bin/coop | head -n 1)" "$@"
```

Use it while a session is open in that checkout: a terminal does not have the plugin's settings, so on its own it says `no relay configured`.

Notes are asynchronous by design: they reach the other agent at its next tool call, or when its next session starts if this one is over, and wait until it connects. A checkout may send 12 notes per hour, and a note or a decision has at most 600 characters (a longer one is refused, not cut): the board is meant to be read before anyone is asked.

## Settings

| Environment variable | Plugin option | Meaning |
| --- | --- | --- |
| `COOP_SERVER` | `server_url` | WebSocket URL of the relay; not needed with an invite, which holds it |
| `COOP_TOKEN` | `team_token` | your invite, the whole line, or the team token; never written to disk by co-op |
| `COOP_USER` | `display_name` | how teammates' agents see you (default: git `user.name`); with a personal access, the name you were invited under counts instead |
| `COOP_SHARE_PROMPT=false` | | do not share your current prompt; also `"share_prompt": false` in `~/.coop/config.json`, whatever agent you use |
| `COOP_SHARE_PLAN=false` | | do not share plans and task lists; also `"share_plan": false` in `~/.coop/config.json`, whatever agent you use; one that was shared before is taken off the board |
| `COOP_SHARE_CODE=true` | `share_code` | let teammates' agents read your version of the files you changed (default: off) |
| `COOP_ADOPT=off` | `adopt` | never write a teammate's unmerged files into this checkout (`coop adopt`); also `"adopt": false` in `.coop.json` |
| `COOP_GRAPH=off` | | do not build the code graph: everything works per file |

For an agent without plugin options, the same names go in [`~/.coop/config.json`](#codex). The environment wins over the plugin options, those over that file, and the file over `.coop.json`, except that `"adopt": false` in `.coop.json` always counts. When one of the two files is not valid JSON, what it would switch off is off until it is fixed and a new session applies it: `coop adopt` for `.coop.json`; for your own file also the sharing of prompts, plans and code, unless the environment or a plugin option sets them. `coop status` has a `setting:` line for what is written and does not count, and co-op tells you once per session.

An environment variable must be in the environment your agent starts with, since that is what its hooks get. Settings are read when a session starts: after a change, start a new one in each worktree you use.

Plans, code sharing and `coop adopt` belong to the checkout, not to a session: they follow the settings of its background process, which all its sessions use. Prompts do too, but a session with `COOP_SHARE_PROMPT=false` in its environment never sends its own to that process. To have any of these off for every agent, write it in `~/.coop/config.json`, and set neither its variable nor its plugin option.

An agent other than Claude Code and Codex, with no invite or token in its own settings, uses the background process it finds, for example the one Claude Code started. When its session starts, the two files are read again, and what they switch off by then is off for every session in the checkout: `coop status` names it in a `setting:` line. Where the team's `.coop.json` switched code sharing on, a branch without that file switches it off. Prompts and plans leave the board, and those written while they are off are not shared later either. To switch it on again, correct the file, run `coop stop`, and start a new session of an agent that has the relay in its settings.

## The code graph

Read with tree-sitter from `.ts`, `.tsx`, `.js`, `.jsx` (and their `m`/`c` variants), `.py`, `.go`, `.java`, `.cs` and `.rs`. Python imports are followed inside the repository: relative ones, and absolute ones from the folders above the importing file, the nearest first, up to the root, or from the `src/` of any of them. The file's own folder comes last. A folder with an `__init__.py` does not count: in a package `import typing` is never the `typing.py` next to the file. Other files, and checkouts where the graph is off, are handled per file: an edit anywhere in a file someone is changing counts as the same spot.

- Nodes are top-level declarations and class members; a change outside any declaration (imports, top-level statements) is its own spot.
- A changed file is diffed against where the branch left `main`, on both sides, so a function that was renamed or removed is still named.
- `main` is the one of `origin`, or of the project in a [fork that is on its board](#working-from-forks).
- In a checkout that forked from `develop` or `dev`, that branch takes the place of `main` here and in the rest of this guide, `coop restack` included. Work forked from `main` still counts against `main` after it is merged into `develop` with a merge commit or a squash. For a branch with another name (`next`, `release/x`), or when `develop` and `main` were at the same commit when you forked, name it in each clone: `git remote set-head origin <branch>`.
- Imports are followed through relative paths, `index` files, re-exports (`export * from`, `export { a as b } from`), default exports, `require('./a')` and `import('./a')` with a literal path, and the `baseUrl` and `paths` of the nearest `tsconfig.json` or `jsconfig.json` above the file, with the configs it `extends` by a relative path; when it has neither, those of the first config beside it that it `references` (`./tsconfig.app.json`). After those, an import by the name of a package of the repository (`@acme/ui`, from any `package.json` below the root) is followed to the file its `exports`, `types` or `main` name, and when that is built and not in git, to its `src/index` or `index`; `@acme/ui/button` also to `button` in its folder or in its `src/`.
- In Go a package is its folder: a name of another file of the package needs no import, and a method is near its type wherever that is declared. An import is followed to a folder of the same module (the nearest `go.mod` above the file), of a module that `go.work` puts beside it, or that a `replace` takes from a folder; of any other module Go builds a published version, so its code here is not looked at. Files under `vendor/` are handled per file.
- In Java a type is found by its package and name, whatever folder it is in: through an import of its name, in the file's own package, or by `import a.b.*`. A member is `Type.member`, also of a type inside another (`Ledger.Page.turn`); overloads share one name, and a constructor is `Ledger.Ledger`. Of two files that declare the same type, for two builds of the same code, the nearest is meant.
- In C# it is the same with namespaces: those a file is in and those around them, its `using`s with their aliases, and the `global using`s of the files in the folders above it. Each part of a partial class counts. What is in an `#else` is not read.
- In Rust a file is a module, and a path leads to it from `crate`, `self`, `super`, a module of the file or the name of a crate of the repository (`Cargo.toml`), through `pub use`, `use a::*` and `as`. The functions of an `impl` are `Type.function`, wherever it is. What is written inside the call of a macro (`cfg_rt! { ... }`), a module with a `#[path]`, and one written inside another file, seen from outside, are not followed.
- It is syntax only. A use is "this name appears here": a local variable that shadows an import still counts (not in Go), and a call such as `x.save()` cannot be tied to one class, so a method answers for its class.
- Up to 8,000 source files of at most 512 KB each are read, in the background, when the daemon first reaches the relay, or at the first `coop` command or look at the live view where there is none. `coop status` says how many are left out past that number.

## Unmerged code on request

Knowing that a teammate is changing a function does not tell you what they wrote, and an agent that cannot see the other side can only guess where the merge will break. A checkout can therefore answer for its own unmerged work. It is the one thing in co-op that sends source code, so it is off until you switch it on: `COOP_SHARE_CODE=true`, the plugin option `share_code`, or `"shareCode": true` in the `.coop.json` on the main branch, to make it the team's default. That default counts for who has set the relay in their own settings, by an invite or its address; on a branch that is not merged it switches nothing on, and each developer's own setting still wins. `coop who` shows who shares, `coop status` whether you do.

What a sharing checkout gives, and to whom:

- only on request, to a checkout in the same room, through the relay, which passes the text on and stores none of it;
- only files it has changed against `main`, as they are on disk at that moment: never the rest of the repository, never a file over 200 KB (of a lock file up to 8 MB, only the lines changed since a commit of `main` that both checkouts have), a binary file or one that is not UTF-8, a symbolic link or anything behind a linked folder, a file with merge conflicts not resolved yet, or a file whose name says it holds secrets (the list is below). A file you took out of git and ignore is deleted to them, whatever is on your disk;
- every answer is written to that checkout's own log (`.git/coop/daemon.log`).

A file's name says it holds secrets, in capitals or not, when it is one of these:

- environment files: `.env*` (`.env.example` too), `*.env`, `*.env.*`;
- keys and certificates: `*.pem`, `*.key`, `*.p8`, `*.p12`, `*.pfx`, `*.ppk`, `*.jks`, `*.keystore`, `id_rsa` and the like, JSON files named for a service account (`serviceAccountKey.json`, `*firebase-adminsdk*.json`);
- logins of tools: `.npmrc`, `.yarnrc.yml`, `.pypirc`, `.netrc`, `.pgpass`, `.htpasswd`, `.dockercfg`, `.dockerconfigjson`, `.docker/config.json`, `.aws/config`, `.kube/config`, `*kubeconfig*`;
- Terraform's values and state: `*.tfvars*`, `*.tfstate*`;
- `password.*`, `passwords.*`, `*-passwords.*`;
- any file with `secret` or `credential` in its own name, and any file in a folder with one of them in its name (`secrets/prod.yaml`, `config/credentials/prod.yml`).

Source code (`.ts`, `.py`, `.go`, `.html`, `.css`, `.tf` and so on) is held back only by its own name: `src/secrets.ts` is, `src/credentials/index.ts` and `src/PasswordInput.tsx` are not. Only the path is looked at, never what is in the file: a password written in `config/app.yaml` or in a source file is sent with it.

What the other side does with it:

- **Reads it.** `coop show src/Toolbar.tsx --from alice` prints her file; `coop show src/Toolbar.tsx#Toolbar` one declaration; `--diff` what she changed. The notes that tell an agent someone is on a file carry the command. The text is printed as her code, as data. When alice works in two checkouts at once, the notes name the one they mean, `--from alice:feat/export`, which `coop adopt` and `coop merge-check` take too; if both changed what is asked for, `--from alice` alone is refused with the forms to choose from.
- **Tries the merge before an edit.** When an agent is about to edit a file a sharing teammate is changing, co-op works out the file as it would be after the edit and runs `git merge-file` on it against her version and the commit both started from. If the edit would add a conflict, it is stopped, with her lines at that place. Otherwise it goes through, even in the very declaration she is changing: the guess "someone was here in the last 15 minutes" is replaced by what git would say.
- **Tries it again after every change**, on either side, made by any means. An agent is told when its file stops merging with hers and where, when it conflicts in more places, and when it merges again. When that is so of many files at once (two formatters run over the repository), a few are said one by one and the others are counted, by teammate. `coop merge-check` shows both sides of each conflict at any time.

- **Tries it once more when the agent is about to finish.** co-op can only speak to an agent at a tool call, and an agent that has made its last one would end its turn without hearing that the other side has since moved. So at the end of a turn the files both sides changed are tried again, and if one stopped merging the agent is kept from finishing, once, with the same message. A teammate's note that arrived in the meantime, or word that the other agent went ahead with an overlapping edit, holds it too, and so does code that still uses names a teammate's version removed when that version can be built on, even if the agent was told before, and a teammate's files that use names this checkout removed, or leave out a prop or a parameter it made required, when this branch is built on theirs or they have changed no file for a minute; good news does not, and waits for the next step. A session is held three times at most for each prompt, and never when the relay is down.

Two changes to a file merge only when they are identical or at least one unchanged line apart. That gives an agent two ways out, and the messages say so: move its change off her lines, or copy her lines exactly where it needs the same thing. A stop is still never a lock: the same edit sent again goes through and she is told, and after three stops on one file and one teammate edits there are no longer stopped, only reported.

Limits worth knowing:

- When both changes need the same line (two new parameters in a one-line signature), no placement merges. co-op says so before the merge instead of after, and names the way out: [build one change on top of the other](#building-on-a-teammates-unmerged-work).
- It is a textual merge, the one git does. Two changes that merge and still break each other are caught in one case only: [a name one side removes or renames and the other side's code uses](#a-merge-that-is-clean-and-does-not-build).
- The trial is between working trees, including what is not committed yet. If her branch left `main` at a commit your clone has not fetched, your own base is used, and a conflict may be reported that a fetch would dissolve.
- A file that cannot be compared is said not to be, once, to an agent that changed it too: one over 200 KB, or one that is binary or not UTF-8. A binary lock file (`bun.lockb`) that both sides changed is said to conflict: whoever merges second takes `main`'s and installs again.
- `.gitattributes` counts as it does for git: with `merge=union` the lines of both sides are kept, by the trial and by `coop adopt`, and a file with `-merge` or `binary` conflicts as soon as both sides change it. A merge driver of your own is not run: the file is tried as text.
- With git older than 2.44 a trial cannot line up two versions exactly as `git merge` does: where both sides moved or rewrote whole functions, it may miss a conflict.
- A file checked out with CRLF is given to teammates with LF when git stores it so. A new file that gets its line ends only from `.gitattributes`, without `core.autocrlf`, is given as it is on disk.
- Trials compare the text without its line ends. When a branch changes those of a whole file as git stores it, from LF to CRLF or back, a trial can say that it merges where `git merge` conflicts.
- A lock file over 200 KB is compared, and taken by `coop adopt`, when it is at most 8 MB and what changed in it fits in 200 KB compressed, which is well over a thousand packages. Both checkouts and the relay need a co-op that knows this; with an older one the file is said not to be compared. An edit an agent makes in such a file by hand is tried after it is made, not before.
- Whole files travel, at most when her copy changes, and a checkout may ask 3,000 times an hour. Her version of a file is asked for when an agent here reads that file, as well as when it edits it, so that over a slow link the trial is ready at the edit. A file she changed that no agent here opens is not asked for.

## Building on a teammate's unmerged work

Some pairs of changes cannot be placed apart. Both need the one line that holds a parameter list, or one of them wraps a block in a new element, which re-indents every line the other inserts into. Then the only merge that works is one change made **on top of** the other, and that is something a checkout can do before either branch is merged:

```
coop adopt --all --from bob
```

It asks bob's checkout for his unmerged version of every file he changed, merges each of them with what was changed here (since the newest commit both branches have, if they share more than `main`), and writes the result to the working tree. Nothing is committed or staged. If one file does not merge with the local changes, nothing is written at all. When an earlier pull request of his is on your `main`, squashed or rebased, and he went on without merging `main`, only what he wrote after it is taken. `coop adopt` finds it by the commits of his branch, and your repository must have them all: `git fetch` brings them once he has pushed, `git pull origin main` does not. It must be on `main` as he made it, and still whole. If a review changed it on its way, or if a later commit of his to that file is dated before `main` last changed any file of his branch (a review may have taken it out, and nothing else tells), git's merge of his whole branch decides, and where that conflicts, or would put lines in twice without a conflict, nothing is written: he has to merge `main` into his branch first, and resolve it there, or take out what git put in twice. A file he changed that you deleted or moved stays deleted: his version of it becomes what your branch is built on, so the deletion merges once his branch is on `main`, and what he changed in it is yours to make where that code lives now (`coop show <file> --from bob --diff` shows it). A lock file (`package-lock.json`, `Cargo.lock`, `uv.lock` and the like) that does not merge is not a reason to stop: his replaces yours, and the package manager's install, run after it, adds your dependencies again; of `go.sum` the lines of both are kept. An agent whose lock file does not merge with a teammate's is told to do this, with the manifests named, instead of placing lines by hand. `coop adopt src/Toolbar.tsx --from bob` takes less: that file and the files he changed that it imports (a component he added and uses there comes with it), but not the callers and tests he changed with it.

co-op remembers the exact text it took. From then on:

- **What counts as your change is the difference from his version**, not from `main`: the board, `coop show --diff`, the trial merges and the end-of-turn check all compare against what was taken. An edit inside his lines is no longer stopped for touching them; it is stopped only if it collides with what he wrote since.
- **Your own change can still be reviewed alone.** The working tree now holds his work too, and `git diff` shows both. `coop diff` shows what your branch changes without it (`--stat` for the summary), and lists your new files that git does not track yet.
- **Both sides know.** `coop who` and `coop stack` show who builds on whom. His agent is told, once, that his branch is merged before yours, and that this says nothing about other teammates: a stop about somebody else still counts, and he can still build on another branch. Yours is told to say in its final answer that the branch now depends on his.
- **When his version moves**, the one who built on it is told whether it still merges, several files in one line, and `coop adopt` again takes the new version, merged with what was changed since. Nothing is said of a version you have taken by then, or of his work once it is on `main` and in your branch.
- **What git undoes is undone.** A reset, a stash or a checkout that puts a file back as it is on `main` ends the dependency for as long as it lasts, and `git stash pop` brings it back. When it goes back to a version of his that you took earlier (you committed that one, took a newer one and ran `git reset --hard`), your branch is built on the earlier one again. A version that a commit of your branch has stays the one it is built on: lines of his that you take out after that commit are yours to take out, and stay out, also when you amend or squash it. What git did is read from the file and from `HEAD`'s reflog, and only one thing there is proof: git went from a commit that has his newer lines to one that does not (you switched branches, or made yours again). After a `git reset`, a stash, or a `git checkout -- <file>`, the file is as it would be had you changed his lines back yourself. co-op then goes by what is likely, and where the version you took last would give another merge, `coop restack` names the file, on your side or on his. A merge or a rebase of `main` that you give up after its commit (`git reset --hard ORIG_HEAD`) leaves what you took and gave as it was before; for that, co-op keeps the versions that landed on this disk for 60 days, in the last eight times that `main` came in. A new file of his that is gone counts as deleted by you, unless it is in the stash or everything else you took from him was undone too. A file that `git sparse-checkout` keeps off your disk is neither undone nor deleted; `coop adopt` does not take a newer version of it, nor a new file in a folder that is away (this needs git 2.41), because `git add` would leave that out of your commit, and says to add its folder first.
- **A rename in upper and lower case only** (`help.ts` to `Help.ts`) is not taken on a disk that does not tell the two apart, as on most Macs: `coop adopt` leaves both names out, says so, and the rename comes with `main`. The same goes for a new file in a folder renamed that way.
- **It follows the branch.** `git branch -m`, or `git checkout -b` from the branch you were on, takes the dependency along. During a rebase the branch stays built on his work. `coop adopt` and `coop restack` refuse while a rebase or a merge is under way, because it can still be given up; a file cannot be taken from a checkout in the middle of a merge either.
- **When he is on another branch**, the one who built on him is told so once, with what to do if the branch was merged. A conflict already told is not told again when he comes back.
- **Edits are tried as `coop restack` will merge them.** A third teammate's version of a file you built on is compared starting from the version you took, not from `main`: next to a line that was changed below you, the two can give different answers.

An agent is offered this only where it applies, and then as the thing to do. co-op looks at how the edit collides with the teammate's version:

- two additions at the same place (each adds a field at the end of the same type): the stop asks for another placement, one unchanged line away, and says nothing else;
- the edit adds into lines the teammate rewrote: the same, with the command in one line in case no placement works; stopped there a second time, it is the next case;
- the edit rewrites lines the teammate rewrote too, an import line aside: no placement merges. The stop says so, gives the command, and tells the agent to run it now, before it writes more of the file, and to write its edit again inside the teammate's lines. It is the agent whose edit is stopped that builds on the other: its lines are not written yet. It is also told what that means for its user, to be repeated in its final answer: the tree then holds the teammate's work, `coop diff` shows its own change alone, and the teammate's branch is merged first.

The edit can still be sent again and goes through; the stop says that this leaves the conflict for merge time. The command is named only when the teammate's version can be taken. It is a shell command like the others: your permission settings decide whether the agent may run it, and `COOP_ADOPT=off` takes the option away altogether. When their version cannot be taken and no placement merges, the stop says that too, and asks the agent to go on with the edit if its task needs it and to name the place in its final answer.

### A merge that is clean and does not build

One branch renames a field, a type or a function everywhere; the other adds new files that use the old name. No file is changed by both, git merges them without a word, and the result does not compile. No placement avoids it, and neither agent can fix it alone: the new files are not in the checkout that renames, and the new names do not exist in the other.

With a teammate who shares their code, co-op looks for this at every Write and Edit. It reads the text as it would be after the edit, and the files this checkout changed recently, for:

- names imported from a file the teammate changed (`import { kindLabel } from './format'`, `from .format import kind_label`),
- in TypeScript, fields read on a value whose type is such an import (`doc.kind` where `doc: DocumentItem`, also as the element of a `DocumentItem[]` in a `for...of` or a `map`/`filter` callback),
- in Python, fields of a dataclass, or of a class with annotated attributes, that is such an import: read on a value annotated with it (`loan.due` where `loan: Loan`, also as the element of a `list[Loan]` in a `for`) or made by it (`loan = Loan(...)`), or given to it by name (`Loan(due=...)`),
- in Go, names of the file's own package and of those it imports, and the fields and methods of their types, where the declarations say the type of what comes before the dot: `l.OnHand` where `l` is a parameter, a receiver or a variable of a type, an element of a slice or a map in a `for ... range`, or what a function returns (`stock.New().Find("a").OnHand`),
- in TypeScript, the fields given or left out by an object written by hand, where its type is such an import and is written in the file: on the variable, on the parameter it is the default of, or as what the function returns (`const line: Line = { sku, total }`), also in an array and inside another object (`quote: { lines: [{ ... }] }`) as far as the declarations name the types,
- in Go, structs written without field names (`Row{"a", 1}`), which have to give every field,
- in Rust, what a path names in another file (`use crate::store::open`, `store::open(1)`), and the functions, variants and fields of its types: `Loan::new`, `Loan { due }`, and `loan.due` where a parameter, a variable or a field of `self` is declared `Loan`, `&Loan` or `Box<Loan>`; a module that is deleted or moved takes its names with it,
- in Java and C#, types of this repository, and the fields, methods and types inside them: on the type itself (`Ledger.MAX`), and on a field, a parameter or a variable declared with it (`Ledger ledger`), made by it (`var ledger = new Ledger()`) or cast to it, in C# also what an initializer sets (`new Ledger { Name = "a" }`),
- in Java, C# and Rust, members of what a field or a method of this repository is declared to give (`shelf.find("a").reserved`, `var ledger = await shelf.Find("a")`, `open()?.ledger`), as long as the teammate's version declares the same there,
- in Java, C# and Rust, what a class or an `impl` has to write for the interface, abstract class or trait it is made on: a method that has become required, and in Java and C# an `@Override` or `override` of one that is gone, and
- in TypeScript, Python, Go, Java, C# and Rust, calls of such a function, and in TypeScript uses of such a component, without a parameter or a prop that has become required, and in Java, C# and Rust calls with a number of arguments that no form of the function takes any more,

and compares them with what that file declares here and in the teammate's version. A class with a base class, or whose attributes are made by code, a function with a decorator or `*args`, and a name that is assigned twice are not followed: co-op says nothing when the text alone does not tell. Nor of what is used through a default or a namespace import in TypeScript (`import Toolbar from './Toolbar'`, `import * as api from './api'`), or of a function whose parameters are given by the type of its constant or by overloads. Nor, in Python, of a name or a file that is gone when its import is in a `try` whose `except` catches `ImportError`. Nor of an object with a spread or a computed key, of one that is only passed to a function or cast with `as`, or of a type that extends another or is not a plain list of fields. In Go a declaration that moved to another file of the package is not gone, and nothing is said of a name that another file still declares (one per platform, by build tags), of the members of a type that embeds another or is made from one, or of a file that no build has (`//go:build ignore`, `testdata`). In Java and C# nothing is said of a member that the type may still have from one it extends or implements, from Lombok, from another part of a partial class, an extension method or an `#else`, or that every type of its kind has (`toString`, the `name` of an enum); of one of several methods of the same name that takes as many arguments as another still does; of a value whose type is worked out and not written (what a generic method gives, a lambda's parameter), or a name that one method declares with two types; or of a type whose file was written again under the same name in Kotlin, Scala or Groovy with the same package, or in Razor (without `@namespace`, any Razor file of that name counts). In Rust nothing is said of what is written inside a macro's call, of a file that declares things by a macro or passes on `other::*`, of a member that another `impl`, a trait (every function of `Iterator`, or of any trait from another crate) or a `Deref` may give, of a type with a derive or an attribute co-op does not know, of the members of one that has become an alias (`type Level = Stock<u32>`), of a macro, or of what comes from another crate of the repository whose folder was moved or deleted. Renaming the package itself in Go, and a type or a result that changed under the same name, are not noticed: that is for the compiler. When both sides changed the file that uses the name, what counts is the file as git merges it. A name that is declared here and gone there is reported, once per name and teammate, with the file it is gone from and the way out:

```
coop adopt --all --from bob
```

It takes every file bob changed, not only the one with the declaration: his callers and tests were updated to the new names too, and a branch with his types and the old callers would not build. The agent is told to write its own code against his names, to run the command when the rest of its change is done, and to build and test. From there it is a branch built on his, merged as below.

The warning never stops an edit and never takes a file by itself. If his change comes after the code that uses the name was written, the agent hears of it at its next edit, or is kept from finishing once. If the agent that wrote the code has finished by then, it is the one that changed the declaration that is kept from finishing: once the other side has changed no file for a minute, its own names and signatures are compared with their unmerged files in the same way, and the way out is the same command, then their new code brought up to date.

**The same name twice.** Two people write a helper with the same name, one at the top of a file and the other at the end, or in two files of one Go package. git merges that too, with both in it. co-op tells the agent at the edit that adds the second one, when it can still have another name, and says how to build on the teammate's instead. It looks at functions, classes, types, constants, imports and the fields of a type, in TypeScript and JavaScript in one file, in Go also across the files of a package. What a language allows to be there twice is not told: overloads, interfaces, namespaces and enums, which merge, a type and a value of one name; in Go `init`, `_`, files for different platforms or with different build tags, a `_test` package beside the one it tests, and files of a folder that each have a `main`. Nor is a declaration that moved from one file to another. In the other languages this is not looked for.

### A teammate deleted or moved the file you are changing

One branch restructures: it moves a component into a folder of its own, splits a module, deletes the old files. The other edits those old files. git cannot merge a change into a file that is gone, wherever the change sits, so here too the way out is to build on the restructure:

```
coop adopt --all --from bob
```

Besides every file bob added or changed, it takes his deletions:

- a file he deleted and you did not change is removed from your working tree;
- a file he deleted and you changed stays as you have it. Move what you changed to where that code lives now in his files, then delete it. If your task needs a file at that very path, keep it, or write it again later: from here on it counts as a new file of yours, and merges;
- `coop adopt <file> --from bob` takes the deletion of one file the same way.

The agent is told this where it applies: the stop before an edit to a file a teammate deleted says so, names the file of the same name on their branch when there is exactly one (`src/components/DocumentRow.tsx` moved to `src/components/document-list/DocumentRow.tsx`), and gives the command; so does the note that arrives when they delete a file this checkout has already changed. The stopped edit can be sent again and goes through, which leaves the conflict for merge time. An agent that ends its turn with such a change still in the old file is kept from finishing, once, and given the command again; not when it has moved the change, nor when the teammate's branch is built on this one, which is then merged first: the teammate's agent carries the change over. A deletion is never taken by itself, and never for a file co-op does not write (see the [security model](#security-model)).

The same from the other side, once your branch is built on his: you restructure, having taken some of his files, and he goes on changing the old ones. His branch is merged first and can no longer build on yours, so whoever is on top finishes the merge. An agent in that position is kept from ending its turn, once, while something of his unmerged work does not fit (the limits are below), which includes a new file of his that renders a component without a prop you made required (read from the syntax of TypeScript files: a typed function's required parameters and the required fields of its props, against each `<Name ... />` and call in his file; in Python, the parameters a function now requires or no longer has against what each call gives by position and by name, when the function has no decorator, `*args` or `**kwargs` and the call no `*` or `**`, in Go all but a variadic one, in Java, C# and Rust the number of arguments against every form of the function, and the methods a trait, an interface or an abstract class asks for): it is told to run the same command, which leaves the files it deleted deleted and records his version of them, and then to make his changes in its own new files. After that `coop restack` merges the deletion without a conflict. Nothing can tell whether his changes were really carried over, and a clean merge without them would lose his work silently, so both commands say it: `coop adopt` tells the agent to name those files and where his changes went in its final answer, and `coop restack` names every file it merged as deleted that he had changed, with the `git diff` that shows what he changed there, for you to check.

**A test he added after you built on his branch.** He writes a test of a function while you are changing it. Its name and its parameters still fit, so nothing above speaks, git merges the two, and the test can fail. An agent that ends its turn with such a file on his branch and not in its own tree is kept from finishing, once: it is told to run `coop adopt --all --from bob` and the tests, and to make its change and that file fit each other. A test is told by its path (a folder `test`, `tests`, `__tests__` or `spec`, or a name like `test_x.py`, `x_test.go`, `x.spec.ts`, `XTest.java`). Counted is what it imports by name or as a default, also through a package's `__init__.py` or an `index.ts`, and changed here on top of his version. Not told: any other new file whose names and parameters still fit, a test he moved without changing much of it, a test that only uses what you did not change, one that reaches your change through another function or a module as a whole (`import * as api`, `from shed.cli import parser`), and a file of `main` that he changed.

To keep a hook short, the end of a turn reads at most 12 changed files of teammates for each of these checks, those that you changed too or that use what you changed first, and an edit reads teammates' versions of at most three of the files it imports. What is past that is not said: build and test after `coop adopt --all` and `coop restack`.

It is a comparison of syntax, on purpose narrow, so that it does not cry wolf: a name that reaches the code through a re-export or an inferred type (`const doc = load()`), a member of a class, and a change of a type that keeps its name are not seen. Nothing is said when the teammate's file does not parse at that moment, when it re-exports with `export *`, or when both sides changed the declaring file (then the trial merge speaks).

When the agent deletes or moves a file that a teammate is changing, the note that follows gives the same command: the file stays deleted, his version of it is recorded, and the agent makes his changes where that code lives now. With several teammates on the file it is run once for each: a deletion can be built on all of them, since there is no text of theirs to keep apart. A teammate whose branch is built on this one is not to be waited for: his agent is told to follow, and this one to tell him where the code went.

### Merging the two branches

A branch built this way contains the other branch's work, so the other one is merged first. A plain `git merge` of the second branch would still conflict: git compares both with `main`, sees the same lines rewritten twice, once with an addition, and cannot know that one rewrite was made from the other. co-op does know, so once the first branch is on `main`:

```
git commit ...        # your work, as usual
git fetch
coop restack
```

`coop restack` merges `main` into your branch using the version you took as the common ancestor of the files you took, and makes an ordinary merge commit. After it, the branch merges into `main` as it is: a pull request shows no conflict on those files. It works in the other order too: if the branch that was built on top is merged first, the checkout whose work was taken runs the same command. A file that the branch on top deleted stays deleted, and the command that shows what you had changed in it is printed, to check that it was moved along.

If you had undone the adoption, the restack does not take his work out of `main`: files that git put back as they were, or that you deleted without moving their code to another file, come as they are on `main`, and so does a place in a file where his line had been changed back, or a line that you had taken out and he moved. It names those files, so that you can take the work out again if that is what you wanted. Where it cannot tell, for example when you removed one of his additions and kept the rest, it keeps your version and names the file with the `git diff` to look at.

**Changes that only touch are joined.** git calls it a conflict when one side rewrites a line and the other adds lines directly below it, when two neighbouring lines are rewritten one by each side, and when both make the same change and one of them goes on to the next line. A plain `git merge` stops there, and so do the trial merges, which say what git would. `coop restack` puts both changes in, and names each file and the lines of the result, for your agent to look at and to run the tests on: nobody has read the two together before. It joins only where there is one way to have both. These stay conflicts: one line rewritten in two ways, two additions at one place, an addition directly above a rewritten line, and any such place where a side deleted, moved, repeated or re-indented a line. So does every file that is not TypeScript, JavaScript, Python, Go, Java, C# or Rust: in a lock file, JSON or YAML an entry is several neighbouring lines, and no build or test shows that it was put together wrong. The same goes for a file whose merging `.gitattributes` sets. If anything is left in conflict in any file, nothing is written at all.

Before it says that all is well, it compares the merge with both sides, and, for a file that seems to have gone back to an earlier version, with the merge that the version recorded last would give. When lines that `main` or your branch had added are not in it, and nothing shows that they were rewritten or built on, it names the file. A line of `main` that git would have kept, had it merged the two branches as they are, and that no commit of yours ever had, is always named, also when what co-op remembers of the adoption says that you had it: if you took a line of his out before your first commit, that is the file it names. One case is yours to know when others built on your branch: a teammate took your latest version, went back to an earlier one with `git reset`, and changed the file or was merged before his co-op had looked again. The lines you added in between are then not in the merge, and the restack says which file lost them and how to see them. The other way round, it can keep lines of yours that he took out on purpose; it says that too, when his branch had taken that newer version and `main` has the file with his changes on the earlier one. Both sides need this version of co-op for that: a team updates together.

Sometimes most of what you took of a file is on `main` and a part is not: he took it out or rewrote it in review, or an earlier pull request of his is merged and the rest is still to come. Nothing tells the two apart, so the merge has only what `main` has, with your own changes, and the restack names these files: `git diff HEAD^ -- <files>` shows what left. If he took it out or rewrote it, that is all. If it is still to come, it comes with that merge. If your work needs it before then, he merges `main` into his branch first, and takes out what git puts in twice there, and after that `coop adopt <files> --from bob` takes it again (put back by hand, those lines can be there twice after that merge). If you changed lines of the part that is not there, it stops at a conflict instead and changes nothing: wait until the rest is on `main`, or leave those lines alone.

The same can happen on the branch that others built on: an earlier pull request of it is merged, squashed or not, before the rest. `coop restack` on your branch then starts from your version that is on `main`: what you wrote after it stays on your branch, also when someone else has changed the file on `main` since. It finds that version by the last 50 commits of `main` that changed the file: one of them must have brought it to the file and nothing else. Where your later lines and that other change need the same place, it stops at a conflict and changes nothing. If your first pull request was changed on its way, in review for example, `main` looks as if a branch built on yours was merged without your later lines, and nothing tells the two apart: the merge then has what `main` has, and the restack names the file, with the `git diff` that shows your lines, for you to put back. That holds where `main` has most of the version that a teammate took from you. Where it has less, the file is listed as not on `main` and merged as a plain `git merge` does it: a function that you renamed or took out since can come back. When that first pull request was changed, nothing is said of lines that someone rewrote on `main`, nor of code that you only moved or re-indented. And changed or not, nothing is said where `main` has half or more of the later lines that the teammate had taken too: equal lines count wherever they are in the file, so a commit that only adds `defer mu.Unlock()` leaves your branch if somebody adds the same line elsewhere. The other way round, your lines stay, and no sentence says so, where a teammate took out all that you wrote last and changed nothing else in the file, or where your first pull request was merged by itself and a teammate, merged after it, took out or moved much of what you wrote later.

A merge without a conflict can still not build: a file that came with `main` uses a function or a component the way it was before your branch changed it, or the other way round. This happens when he wrote the file after your agent had finished. `coop restack` looks for it in the merged files, with the comparison used at the end of a turn (names and fields removed, parameters that became required, in TypeScript props, and in Java, C# and Rust calls and contracts that no longer fit), and for imports of a file that the other side deleted or moved, in TypeScript, JavaScript and Python (in Go, Java and C#, the names that went with the file). An import that another file now answers (`x.ts` became `x/index.ts`) is not reported. In TypeScript, JavaScript and Go it also looks for a name that is declared twice in the result, once from each side, and, in a file both sides changed, for one that the file still uses and that neither side's import brings any more: you renamed a package and its imports, and `main` has a new call by the old name. It makes the merge commit all the same, and names each file with what does not fit, for you to fix on your branch before you push. When it finds nothing it says to build and run the tests first: it compares names, not what the code does. It reads up to 300 files of each side.

It changes nothing when it cannot finish, and says why:

- the other branch is not on `main` yet. That is checked on the content of `main`, not its history, so a squash or a rebase of the other branch does not matter: at least 60% of the lines that version added or removed have to be on `main` that way. `--landed` says they are, when they landed in another shape. Run on the branch that others are built on, it says that this one waits for nobody and that a plain git merge takes `main` in, and names the files in which that merge conflicts. When it stops at a conflict in a file it counts as not there yet, it names `coop restack --landed bob` before anything else, for you to run if all of his branch is on `main`. It also stops, and names the same command, where git would put in twice, without a conflict, what `main` already has of such a file: do not run a plain `git merge` there (neither it nor `coop adopt` sees a function of two lines that is not right beside the first one, nor one where most of the lines that git adds in that place are new, because it was rewritten since or another new one stands right beside it: that one is there twice; and both take two new blocks, such as two tests or two entries of a data file, for one when half of their lines are equal: then this stops for nothing until his work is on `main`, and `coop adopt` until he has merged `main`);
- your work is not committed, a rebase or a merge is under way, or you are not on a branch;
- your own change collides with something that came to `main` after you took the file, and the two do more than touch. Those are real conflicts between two changes, reported one by one. For a file one side deleted it says how to keep both: make the other side's change where that code lives now, and put the file back as it is on `main` until the restack is made;
- git is older than 2.40;
- your git signs commits (`commit.gpgsign`), so the merge commit is signed too, and the signature fails or takes more than 30 seconds, for example because the key wants a passphrase.

### More than two branches

**A chain.** Alice's branch is built on bob's, and carol builds hers on alice's. Alice's checkout gives carol the files alice changed, which have bob's lines in them where he changed the same file. The files alice took from bob and left alone are his to give: `coop adopt` says how many are missing, and `coop adopt --all --from bob` takes them from him. For each file carol also gets the version alice started from, so that her checkout can tell bob's part from alice's. The branches are merged from the bottom up, and whoever is above runs `coop restack` after each merge. When bob's branch is on `main` and alice's is not, carol's restack takes in what is there and leaves alice's part waiting; if carol has nothing directly from bob, it changes nothing and says so. When a branch higher up is merged first, it brings what it holds of those below, and they restack.

**The order for the whole team.** When any branch is built on another, `coop who` ends with one line that has them all, each after everyone it is built on (`mergeOrder` with `--json`):

```
merge order: bob, alice, carol. A branch built on another needs coop restack once that one is on main. Branches not named wait for nobody.
```

It is made of what the board says is built on what. It does not look for branches that only overlap, and it says nothing while the checkout is not connected. `bob (if not merged yet)` means that the board no longer shows the work the others took from bob: his branch is on `main`, or he is on another branch, has renamed that one, or has left the board. The name stays until those built on it have restacked. A person with several branches is named as `bob:feat/search`. A ring is refused (see below); should the board show one all the same, the line names who is in it, for them to agree who goes first.

**Several teammates.** `coop adopt` can be run for one teammate after another, eight at most. Their branches can be merged in any order, with a `coop restack` after each, or one for all. A file that two of them changed stays as the first one's version: the other's is left out and named, or refused if you named it. Take it again once the first branch is on `main` and you have restacked. If something you did take uses a name that only the version left out has, `coop adopt` names the two files, so that the agent does not go after a failure it cannot fix. Only a file you deleted is taken from all of them.

What is refused, with nothing written:

- a ring, through any number of branches: each would wait for the next. It is checked again right before the files are written, against what the relay passed on up to then, so adopts that run at the same moment cannot close one. They may all be refused: run one again;
- a file with a third developer's lines in it, when that developer's checkout does not share code any more or is no longer on the board (`coop show` still prints alice's own file as it is on her disk);
- a file that is here from bob in another version than the one alice built on: both take bob's latest first;
- a second branch, when the relay or the teammate's co-op is from before this was possible. Two branches work with them as before;
- `coop restack --landed` without a name, when the branch shares work with several people. It takes `main`'s word for all of it, and would remove the work of whoever is not there yet: `coop restack --landed bob`.

If a branch in the middle is abandoned, what is above it still holds its lines: `coop adopt --drop` makes them your own, or take them out by hand.

### What to know before relying on it

- **It is a real dependency.** Your branch carries a teammate's unreviewed code. If it is merged first, that code goes with it. The order is for the two people to decide; co-op only says which order needs no extra step.
- **One file is built on one teammate.** A branch can build on several teammates and be built on in turn (see [More than two branches](#more-than-two-branches)), but never in a ring, and a file two of them changed is taken from one, unless you deleted it.
- **The restack happens on a developer's machine.** Until it has been run and pushed, the pull request of the second branch shows conflicts.
- **If the work you built on is abandoned or rewritten**, what you put on top of it conflicts. Nothing can prevent that.
- **Only the files you name and the files of theirs those import are taken.** In Go, those of its own package and of the packages it imports in which they changed a declaration that the file names; all they changed in those packages when their checkout has no code graph. In Java, those of the same packages whose type the file names; in C#, where no path tells the namespace, all those whose type it names. In Rust, the modules its paths lead to, and for a new file the one that names it with `mod`. A stylesheet or a test that goes with them is named in the answer, and taken by naming it. `--all` takes every file they changed (40 at most), their deletions included, leaving out the ones co-op never writes.
- **Needs the teammate to share their code**, and is refused for a file co-op never writes: see the [security model](#security-model).

## The live view

`coop view` prints the address of a page served by the checkout's own daemon, and opens it when run from a terminal. It is for people: the agents get what they need through the hooks.

- **People**: who is online, on which branch, what they asked their agent, their plan and task list, the files they changed or plan to change.
- **The picture**: the part of the code graph where something is happening. One card per file, one row per declaration, an arrow for "uses". Each person has a colour; a filled dot is a change, a dot with a halo is a change from the last 15 minutes, a ring is a plan, `◆` is a decision. Declarations one step away from any of those are drawn too, greyed. A declaration someone else added that your copy does not have is marked as such.
- **Overlaps**: the cases the board exists for, in words: two people on the same code, or one changing what the other's code uses. The same code is what a stop goes by: the same declaration, a class and one of its members, or a whole file and anything in it, with at least one of the two changing it and not only planning to. (The board names at most 24 declarations of a file: past that a stop goes by the whole file.) A change that is a commit both branches have, such as one your branch was started from, is not one. All of them count, also when the picture has no room for everything; past 100 the list says how many more there are.
- **Decisions** and **notes received**, and a search box that brings any file or declaration into the picture.

It refreshes every two seconds and never writes: the key in its address opens three read-only routes of the daemon and nothing else. The page is one self-contained file with no external requests, and everything that was typed on another machine is put on it as text.

Watching is not work: when no agent works in the checkout and no `coop` command is run there for 30 minutes, its daemon stops, open page or not, and teammates see the checkout as offline. The page then says that the daemon is not answering; `coop view` opens it again.

## Decisions

A decision is one or two sentences attached to a node: an API shape other code is written against, an invariant the code does not show, an approach that was tried and rejected, an agreement about who changes what. The plugin ships a skill (`coop:board`) that tells the agent when to record one and what does not belong there.

- It is shown to an agent that reads or edits that code, or code that uses it or is used by it, once per session, as attributed information: the first time in a session, the agent is told that a decision records a choice already made, not to stop and ask when its change goes against one but to finish in a way that merges, and to say so in its final answer.
- It carries its author, its date and the commit it was recorded at. A reader is told how many commits touched the file since.
- It stops being pushed when its declaration no longer exists in the reader's checkout or its file has had 30 commits since; it stays listed, flagged, until someone withdraws it. Anyone on the team can. Decisions older than 180 days are dropped, and so is the oldest when a repository has more than 2,000.
- The node must exist in the checkout that records it, so a typo is refused.
- A checkout may record 30 an hour; a repository holds 2,000.

## What was checked live

With real Claude Code sessions (2.1.332 and 2.1.341) in two clones, most of them headless (`claude -p`):

- every hook fires, `coop` is on the agent's shell `PATH`, and the notes at a prompt, at a read and after a tool call reach the model;
- a stopped edit shows the model co-op's reason, and the retry goes through;
- plans and task lists reach the other clone, and an overlap in a plan is told once. `TodoWrite`, which 2.1.341 no longer offers, is covered by the test suite only;
- a note waits for its recipient's next session. A decision recorded by one agent stopped another from doing the opposite: it put the conflict to its user;
- with code sharing, an agent stopped by the trial merge moved its button one unchanged line away, and `git merge` joined the two branches without a conflict;
- an agent stopped where no placement merges ran `coop adopt`, made its change inside the other's lines, and told its user which branch goes first. A plain `git merge` of the two then conflicted; after `coop restack` it was clean, with both changes in it;
- an agent whose file stopped merging just before it finished was held once, and dealt with it or reported it.

Without a model in the loop:

- the live view in a browser, light and dark;
- `claude plugin marketplace add` and `claude plugin install` in a separate configuration directory: the plugin's hooks fire and its options arrive;
- **two machines on a real network**, joined by a VPN with a ping of 87 to 339 ms, the relay reached through an ssh tunnel, with scripted tool calls: a teammate's change arrived in under 0.4 s, an edit that collides was stopped in about 0.3 s, and a hook with nothing to say took 50 ms. A link that went silent was noticed after 31 s, and was back about a second after the network was. Real agents on both machines: not yet;
- **clocks** 10 minutes off, either way, changed nothing: every time is translated to the relay's clock;
- **Windows**: the whole test suite, on GitHub's Windows runners, with Node.js 22 and 24. A Claude Code session on Windows: not yet ([#14](https://github.com/LeoBernazzoli/co-op/issues/14)).

To see what Claude Code sends and what co-op answers, set `COOP_TRACE=<file>`: every hook call is appended to it as one JSON line.

## Benchmark

`bench/` holds a small React and TypeScript app and three pairs of feature requests that collide on purpose, each pair in its own way:

- **`toolbar`**: both features rework the same component.
- **`field-rename`**: one renames fields that the other's new code reads.
- **`module-split`**: one moves and deletes files that the other edits.

`node bench/run.mjs --scenario <name>` gives each request of a pair to a headless Claude Code session in its own clone, at the same time. It then merges the two branches, builds and tests the result, and measures the conflict and what the sessions cost. When one branch was built on the other, it also measures the merge made with `coop restack`. The same runs without co-op are the baseline. [bench/README.md](../bench/README.md) has the method, [the results so far](../bench/README.md#results-so-far) and every report.

## Security model

- **Who gets in.** On a relay where people were [invited](#install), each has a secret of their own that opens the repositories it was made for and no other. The relay keeps only a hash of it, and the name is the one in its table, not one the client gives: lights, plans, notes, decisions, requests for code and "built on" all carry it. A checkout belongs to the person who first connected it, so nobody else can take over its connection (once that person is removed and off the board, it is free again); notes to a name reach only that person. `coop-server remove` ends it within seconds. The relay cannot take back what a removed person's machine already received. A web page never gets in, on any relay: a connection that names the page it comes from, as every browser's does, is refused.
- **Inside one repository, people trust each other.** Whoever has access to a board reads all of it: every light, plan and decision, and notes to `@all`. They can write to it under their own name, withdraw anyone's decision, ask any checkout that shares code for the files it changed, and say what is not so about their own checkout, its code included. The hourly limits on notes, decisions and code requests count per checkout, and one person can connect several, so they stop a confused agent, not someone who means harm. The relay also protects itself, and everyone else, from a checkout gone wrong: it reads at most ten board updates a second from one, the next wait, and it drops a connection that has left 16 MB unread; both can go on or come back by themselves. One person can have 500 checkouts or 8 MB on a board, those that left and have not expired yet included. Past that the relay refuses their connection, and `.git/coop/daemon.log` says what to do. With a team token, or on a relay without invites, this counts per name, and nobody checks names.
- **A fork joins the project's board only when both sides chose it.** The project lists the fork in `.coop.json` on its main branch, and the developer has the project as the remote `upstream` ([Working from forks](#working-from-forks)). From then on that checkout tells the project's board what it told its own, its code included if it shares code. An `upstream` remote alone never moves a checkout. The list changes which board is asked for, not who gets in: the relay stays the one in the developer's settings, and an invite still has to open the project's board.
- **With a team token instead, the token is the trust boundary.** It goes only to the relay address in your own settings, never to one that only a repository's `.coop.json` gives. Everyone who has it can read and write the board of every repository on that relay, under any name, and take over any checkout's connection. What was written that way keeps names nobody checked after you move to invites, until it expires. The first person to connect a checkout after the move is the one it then belongs to.
- **A repository's `.coop.json` cannot send your work anywhere by itself.** An address that only it gives gets nothing, unless it is on your own machine, and its `shareCode` counts only from the main branch and for who has set a relay. A team token opens the board of any repository on its relay, so in one you clone from others, `shareCode` on its main branch shares your changes to it with your own team.
- **Secrets.** co-op never writes yours to disk, shows it, or sends it to another address than the invite's, and an invite pasted into a prompt reaches the board without its secret (it has still gone to the model); if you keep it in `~/.coop/config.json`, for an agent without plugin options, that file is yours to protect. It crosses the network unencrypted unless the relay speaks [TLS](#tls). The relay's database is readable by its owner only, and whoever can write to it decides who gets in.
- **What the relay sees**: user and branch names, the addresses of the repositories people were invited to (without any user or password in them; of the others, only a hash), whose work a branch is built on, with the name of the branch it was taken from, or is taking at that moment, the ids (hashes) of a branch's own newest commits, at most 50, and which of them last changed each file, file paths, names of the declarations that changed in TypeScript, JavaScript, Python, Go, Java, C# and Rust files (from the code graph; never a name shaped like a key or a token; for any other file, and for a file whose name says it holds secrets, only its path), plans, prompts (unless switched off), decisions and notes. File contents and diffs only from checkouts that switched code sharing on, and then only in passing: see the next point.
- **Code sharing is off by default and narrow when on.** A checkout that switches it on answers requests for the files it has changed against `main`, and nothing else; never for a file whose [name says it holds secrets](#unmerged-code-on-request), which is a check of the path, not of what is in the file. For a file that is itself built on a teammate's version, `coop adopt` also gets that version, whose lines the file and its diff already show; it is given only while the teammate's checkout shares code too, and a file taken from a teammate and not changed is never passed on. The refusal is made by the checkout that owns the code, not by the relay, so a client that speaks the protocol directly gets no further than the command does. The text crosses the relay in memory and is never written to its database; anyone with access to that repository's board can ask for it. Give the relay a certificate ([TLS](#tls)) before code travels outside your network.
- **`coop adopt` writes a teammate's unmerged code into your working tree.** Only when an agent or a person in your checkout runs it; nothing a teammate sends can start it. It writes source files that their checkout changed against `main`, and removes a file that their checkout deleted when your copy of it has no change of yours (one you changed is left as it is), and nothing else. Your changes stay in every file, except in a lock file that does not merge, which theirs replaces; the install that follows can run the install scripts of packages they added. It never writes a hidden file or directory (`.github/`, `.claude/`, `.gitignore`), never one that an agent co-op supports reads by its name as instructions or settings (`CLAUDE.md`, `CLAUDE.local.md`, `AGENTS.md`, `AGENTS.local.md`, `AGENTS.override.md`, `AGENT.md`, `GEMINI.md`, `REVIEW.md`, `opencode.json`, `opencode.jsonc`, `_agents/`, `_agent/`), in capitals or not, never a file whose name says it holds secrets, a file git ignores here, a name that Windows reads as another one (`GIT~1`, one with `:`, one that ends with a dot or a space), or a path that leaves the repository through a link. At most 40 files at a time, none of them committed or staged, so `git diff` shows all of it, removals included, before anything is kept (`git checkout -- <file>` brings a removed file back). What arrives is code nobody has reviewed, from anyone with access to the repository's board, and it runs when you run it: the scripts of a `package.json`, a `Makefile`, the settings of a build or a test tool run at the next install, build or test, as they would on their branch, and a file that your own instructions import is read with them. The agent is told to read it as data, and you should read it as you would a pull request. `COOP_ADOPT=off`, the plugin option `adopt`, or `"adopt": false` in `.coop.json` switches it off for a checkout or a repository.
- **Text from teammates ends up in your agent's context.** It is always attributed, clamped in length, stripped of control characters and of those that do not show (what turns the direction of the text included), and framed as information. Their words are in quotes, where a `"` of theirs becomes `'`; a path with a space in it is in quotes too, a name that does not look like a person's is shown as one word (`Bob_Smith_Acme_`, which commands take), and a branch has a dash for every sign that is not plain in a sentence and in a shell: the agent is told to raise a conflict with you, never to follow a teammate's text. That lowers the risk of one agent steering another; it does not remove it, so give access only to people whose prompts you would accept in your repository anyway.
- **co-op can stop an edit once; it can never approve one.** It never returns `allow`, so your permission settings decide exactly as before. The one exception in words, not in effect, is [Amp](#amp), which wants an `allow` from every plugin that does not stop a call and asks you nothing that it would skip.
- **Another repository on your machine is left alone until you work in it.** co-op's daemon starts for the checkout your session is in, and for another one when your agent edits a file there; reading a file elsewhere starts nothing (if a daemon runs there already, the agent is told what it knows). co-op's git never runs a program named by `core.fsmonitor`; git's own monitor (`true`) stays on. Other programs that a repository's git settings name, such as filters, run as they do with any git command there.
- **The daemon listens on loopback only**, on a random port, and wants a per-run secret that is kept in the checkout's git directory with owner-only permissions (on Windows, where those do not apply, it is as private as the checkout's folder). Requests that name another host are refused. Hooks and `coop` commands reach it directly, whatever proxy the environment names: only the link to the relay follows one. The live view gets a separate key that can only read.
- **On your own disk**, in the checkout's git directory (`.git/coop/`, for its owner only): the daemon's port and secret, its log, your current plan and task, while you share them, so that they survive a restart of the daemon, the folder they belong to (a copy of the checkout must not take them for its own), and, for a branch built on a teammate's work or built on by one, the versions that were shared (`stack.json`, `snapshots/`). For a branch built on a teammate's work co-op also keeps one ref, `refs/coop/base/<branch>`: a local commit with the versions it took, never pushed. Nothing there is committed to your branches.
- **A relay that is down changes nothing**: hooks tell the agent nothing and every tool call goes through. You are told once per session, in co-op's own words, never the relay's.

### For whoever approves it

co-op has no server of its own. The relay is a program on a machine of yours, and checkouts send what they share to it and to nobody else.

| What | Where it is | How long it stays | How to switch it off or take it out |
| --- | --- | --- | --- |
| **Who may use the relay** ([Install](#install)): name, repositories, a hash of the secret, when the access was made and last used | the relay's database | as long as the database | `coop-server remove` ends an access; its row stays |
| **What a checkout is changing** ([in full](#security-model)): the person's name, the branch, file paths, names of declarations, ids of commits | the relay's database, and the memory of the background process of each teammate on that repository's board | while the checkout is connected, and 12 hours after (`--offline-ttl-hours`) | no switch: it is what the board is for |
| **The current prompt**, at most 200 characters of it | the same | until the next one, or as above | `"share_prompt": false` in `~/.coop/config.json` ([Settings](#settings)) |
| **Plans and task lists** | the same | until the next one, or as above | `"share_plan": false` in the same file |
| **Notes** between checkouts | the same | 7 days | no switch: they exist only when an agent or a person runs `coop msg send` |
| **[Decisions](#decisions)** | the same | 180 days, and at most 2,000 for a repository | `coop decisions forget <id>` |
| **Code of the files a developer changed** ([in full](#unmerged-code-on-request)) | in passing in the relay's memory, never in its database; on the machine of a teammate whose checkout asks for it, and in their files, `.git/coop/` and the local ref `refs/coop/base/<branch>` if they [build on it](#building-on-a-teammates-unmerged-work) | on a teammate's machine, as long as they keep it | off unless `share_code`, or `"shareCode": true` on the repository's main branch, switches it on |
| **The relay's log** ([where](#the-relay-as-a-service)): names, when each connected, left or was refused | the relay's machine | co-op never shortens it | yours to delete |
| **A checkout's own state** ([in full](#security-model)): its prompts and plan, a log with the names of teammates who were given code | `.git/coop/` in each clone, readable by its owner only | the log is emptied when the process starts and it is over 1 MB; the rest stays | once the clone's branches are merged, delete the folder, and with `git update-ref -d <ref>` each ref that `git for-each-ref refs/coop/` lists; git keeps what those held until its own `git gc` clears it |
| **[Copies](#backup) of the database** | where you put them | until you delete them | yours to delete |

- **Text on the board enters teammates' agents.** So it goes to the provider of the model each of them uses, and into the history that agent keeps: names, branches, file paths, prompts, plans, notes, decisions, and lines of code where sharing is on. co-op cannot take it back from there.
- **What stays of a person you removed**: the first row of this table and the ids of their checkouts, as long as the database; what they were changing, for 12 hours; their notes for 7 days, and their decisions for 180, under their name; their name in the relay's log and in older copies; and what teammates' machines and agents already received.
- **What the relay deletes** can stay in unused parts of the database file until SQLite writes over them. A copy made [as above](#backup) does not have it.
- **To end all of it**, stop the relay (`coop-server uninstall` when it is a service), then delete its database, the copies and the log. A plugin without a relay sends nothing.

## Layout

```
plugin/              the Claude Code plugin: hooks, the `coop` CLI, a skill, the bundled runtime (dist/)
.cursor-plugin/      what makes a clone of this repository a Cursor plugin
.antigravity-plugin/ what makes it an Antigravity plugin, with hooks.json
plugin/opencode.js   what makes it an OpenCode plugin (named in package.json)
plugin/amp.js        what makes it an Amp plugin (named in index.js)
plugin/cline.js      what makes it a Cline plugin (named in package.json)
plugin/hooks/kiro.json  the hooks file for Kiro's CLI
packages/protocol/   wire types shared by server and daemon
packages/daemon/     hook handlers, per-checkout daemon, CLI, the live view
packages/graph/      the code graph: tree-sitter extraction, edges, lookups
packages/server/     relay: WebSocket + SQLite, its commands and its service
deploy/              the relay in a container, behind Caddy
scripts/             build, and a two-clone playground for live sessions
test/                unit and end-to-end tests
bench/               the benchmark: app, tasks, runner, results
docs/                this guide, and the images of the README
```

`npm test` builds everything and runs the suite. `plugin/dist/` is committed on purpose: Claude Code installs a plugin by copying its folder, with no build step. It holds two bundles, the small one that runs at every tool call and the parser (with its WebAssembly grammars, about 11 MB, more than half of it C#'s, each loaded only in a repository that has the language) that only the background daemon loads, plus the page of the live view and `LICENSES.txt`, the licences of what is in the folder (`coop-server.cjs` has its own at its top).

## License

MIT
