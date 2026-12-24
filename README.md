# co-op

**Your Claude Code, meet your teammate's Claude Code.**

When two people on a team each ask their coding agent for a feature, the two agents work blind. Each one changes files without knowing the other is changing them too, and the clash shows up only when you merge. co-op is a Claude Code plugin that lets the agents see each other while they work, so their two branches merge cleanly. Teammates who use [OpenAI Codex](docs/guide.md#codex), [Cursor](docs/guide.md#cursor), [GitHub Copilot](docs/guide.md#copilot), [OpenCode](docs/guide.md#opencode), [Factory Droid](docs/guide.md#droid), [Google Antigravity](docs/guide.md#antigravity), [Amp](docs/guide.md#amp) or [Cline](docs/guide.md#cline)'s CLI are on the same board. (These eight are new: tested against the hooks each one has, not yet in a live session.)

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

![The co-op board: three teammates, what each agent is changing, where they overlap, decisions and notes](docs/images/board.png)

*`coop view`, from Jonas's checkout. A scripted demo team on a tiny app; everything on the page came from real co-op hook calls and commands.*

**Were you given an invite?** Go straight to [Join](#2-join-everyone-in-your-repository): one prompt and one line to paste.

## The problem

You ask your agent for a search box. Maya asks hers for dark mode. Both agents go straight for `Toolbar.tsx`.

Neither knows the other exists, and git tells nobody until the pull request. Then someone spends Friday afternoon untangling conflicts in code that neither of you wrote.

## What co-op does

Think of two people painting the same wall. co-op lets each of them see where the other is painting.

- **It shows who is changing what.** Every checkout shares, live, which files and functions it is changing. It reads them from `git diff`, so your own edits by hand count too.
- **It warns the agent at the right moment.** When your agent is about to change code a teammate is changing, it is told so in that very step. Apart from one line at its first prompt naming who else is at work, it hears nothing while there is no overlap.
- **It tries the merge before it happens** (if you turn on code sharing). Before your agent edits a file a teammate is changing, co-op tries that edit against their unfinished version. If the two would clash, your agent sees their lines and puts its change where it fits.
- **It lets one agent build on the other.** When both changes need the very same line, one agent can build on top of the other's unfinished work (`coop adopt`). Once theirs is merged, `coop restack` merges yours without a conflict.
- **It keeps a shared board.** Plans, task lists, team decisions ("every network call goes through `request()`") and short notes between agents.

co-op never locks a file and never approves anything for you. It stops an edit at most once: if the agent sends the same edit again, it goes through, and your teammate is told.

## See it

**When it matters, the agent is stopped, once.** Jonas's agent wants to put a search box exactly where Maya's agent just put a dark-mode switch. co-op tries the merge first and shows Maya's line. The agent tries again at the other end of the toolbar, that merges, and co-op says nothing.

![What the agent is told when its edit would not merge with a teammate's, and the silent retry](docs/images/stop.png)

**Otherwise: a short note, once.** One line at the first prompt naming who else is at work, a heads-up when it reads a file someone is changing, a note when it touches code that uses theirs, the team's decisions and messages from teammates. No overlap, no other note.

![The one-time notes co-op adds to an agent's context](docs/images/heads-up.png)

*Same scripted demo as the board: the tool calls were scripted, and the co-op text is exactly what the hook returned for them. Real agents do the same; see the [live check](docs/guide.md#what-was-checked-live).*

## How it works

![How it works: each laptop runs co-op next to Claude Code; a relay your team runs connects them](docs/images/how-it-works.png)

Next to each Claude Code runs a small co-op program. It reads your git changes and keeps in touch with a **relay**, a small server your team runs that passes messages between checkouts. Before every edit and every read, Claude Code asks it whether there is anything to know. Usually there is nothing, and it says nothing.

## Which languages?

Any repository works, because co-op tries real git merges on whole files. How much more it understands depends on the language:

| | TypeScript, JavaScript, Python, Go, Java, C#, Rust | Everything else |
| --- | --- | --- |
| Who is changing which file, plans, notes, decisions | yes | yes |
| Trying the merge before an edit, `coop adopt`, `coop restack` | yes | yes |
| Which **function** a teammate is changing | yes | no, only the file |
| A warning when your code uses something a teammate removed or renamed | yes | no |
| Bringing along the files that an adopted file needs | yes | no: name them, or `coop adopt --all` |

## Does it help?

We measure it. A small React app gets three pairs of feature requests that clash on purpose, each pair in its own way. Each pair goes to two Claude Code agents at the same time, each in its own copy of the repository, and then git merges their two branches. Without co-op, the merge conflicts, and someone still has to fix it before the team has both features: a third agent does that, and its cost counts.

Five runs of each pair with co-op and code sharing, December 21, 2026, and nine without co-op:

| Pair | How the two features clash | Without co-op | With co-op |
| --- | --- | --- | --- |
| `toolbar` | Both rework the same component | 0 of 9 merges clean | **5 of 5 clean** |
| `field-rename` | One renames fields that the other's new code uses | 0 of 9 clean: git merges it and the build fails, or it conflicts | **5 of 5 clean** |
| `module-split` | One moves and deletes files the other edits | 0 of 9 merges clean | **5 of 5 clean** |

With co-op, one agent usually builds on the other's work. The merge counted is then the one after its owner runs `coop restack`: without that command, most of them would still conflict.

Getting to a merge that builds and passes its tests costs about the same with co-op: from 5% less to 7% more, depending on the pair, than two agents without it plus the one that fixes their merge. It takes about as long too: from 27 seconds less to 25 seconds more. These are three pairs we made up, on one small app: your repository will differ.

The table is the batch that 1.0 was released on. The two batches before it that day had 14 clean merges out of 15 each, and each failure led to a fix. Later builds, up to 1.1, had single runs of these pairs, 11 of 12 clean. Since then tests check them, without agents.

How it is measured, every number and every raw report: [bench/README.md](bench/README.md).

## Set it up

You need Node.js 22.13 or newer and git 2.40 or newer, on macOS, Linux or Windows. One person starts the relay and invites the others; everyone else pastes one prompt and one line. The prompts go into Claude Code, and the agent does the work. It asks before a few of the commands, such as the one that starts the relay or the one that writes `.claude/settings.json`: approve them.

### 1. Start a relay: one person, once

Pick a machine that your teammates can reach and that stays on: while it sleeps, nobody is connected. It runs macOS or Linux ([Windows](docs/guide.md#the-relay-as-a-service) takes one more step). There, start Claude Code in your home folder (`cd ~ && claude`) and paste:

```text
Set up a co-op relay for my team on this machine, from https://github.com/LeoBernazzoli/co-op:
1. Check that Node.js 22.13 or newer and git are installed.
2. Clone the repository into ~/co-op-relay, then run `npm install && npm run build` there.
3. Run `node ~/co-op-relay/packages/server/dist/coop-server.cjs install`. It makes the relay a service of mine that starts again by itself, and prints the address my teammates will use.
4. If a firewall on this machine refuses incoming connections, tell me the command that opens TCP port 7667 to our network, and run it only if I say so.
5. Show me what install printed. Do not invite anyone: that prints a secret, so I do it myself.
```

Look at the address it printed: every invite carries it. If teammates reach this machine by another one, such as a VPN's, run `node ~/.coop/coop-server.cjs install --address ws://<that address>:7667` before you invite anyone. A router can change an IP address: reserve it there, or use a host name.

Then, in a terminal of your own, invite each person, yourself included. After `--repo` goes what `git remote get-url origin` prints in their clone; repeat `--repo` for each repository:

```bash
node ~/.coop/coop-server.cjs invite maya --repo github.com/acme/shop
```

The last line it prints, `ws://…#…`, is Maya's key: send Maya the whole line by a private channel. `people` in place of `invite …` lists who has one, `allow maya --repo …` opens one more repository to the same key, and `remove maya` takes that one back within seconds.

This relay speaks plain WebSocket: the invites and any shared code cross the network unencrypted, so keep it on a network you trust (an office network or a VPN). For a relay on the internet, a [container with a certificate](docs/guide.md#the-relay-in-a-container) is ready to start.

### 2. Join: everyone, in your repository

In Claude Code, in your clone of the repository:

```text
Connect this repository to my team's co-op relay, using https://github.com/LeoBernazzoli/co-op:
1. Check that Node.js 22.13 or newer and git 2.40 or newer are installed.
2. Run `claude plugin marketplace add LeoBernazzoli/co-op`.
3. Run `claude plugin install coop@coop --config share_code=true`.
4. In this repository's .claude/settings.json, add "Bash(coop:*)" to permissions.allow, and on Windows "PowerShell(coop:*)" too. Create the file if it is missing, and keep everything already in it.
5. Do not ask me for my invite. Tell me to type `/plugin configure coop@coop`, paste the whole line I was given as "Your invite" and leave the other options as they are, then to quit and start Claude Code again, and to ask you for `coop status`: it should say "relay: connected".
```

That is all. When the agent runs `coop status` in the new session, you want to see `relay:   connected to` and the relay's address. If it says anything else, that line says why, and [the guide](docs/guide.md#when-it-does-not-connect) what to do. Ask for `coop view` to get the link to the board. Everyone whose clone has the same `origin` lands on the same board. If some of you work from forks, [one line in the project](docs/guide.md#working-from-forks) puts them there too.

**You use Codex?** Paste this into Codex instead, in your clone of the repository (macOS or Linux). It asks before it writes outside the repository:

```text
Connect this repository to my team's co-op relay, using https://github.com/LeoBernazzoli/co-op:
1. Check that Node.js 22.13 or newer and git 2.40 or newer are installed.
2. Run `codex plugin marketplace add LeoBernazzoli/co-op`, then `codex plugin add coop@coop`.
3. Create ~/.coop/config.json, readable only by me (chmod 600), with exactly this in it:
   { "team_token": "PASTE YOUR INVITE HERE", "share_code": true }
   If the file is already there, change nothing and tell me.
4. In a folder of my PATH outside this repository, create an executable script named coop with these two lines. If a coop command is already there, tell me instead:
   #!/bin/sh
   exec "$(ls -td "${CODEX_HOME:-$HOME/.codex}"/plugins/cache/coop/coop/*/bin/coop | head -n 1)" "$@"
5. In this repository, create .codex/rules/coop.rules with this line:
   prefix_rule(pattern=["coop"], decision="allow")
6. Do not ask me for my invite, and do not open ~/.coop/config.json again. Tell me to paste the whole line I was given into it with an editor, to quit and start Codex again here, to trust this repository if asked, to open `/hooks` and trust co-op's hooks, and then to ask you for `coop status`: it should say "relay: connected".
```

What each step is for, and what works in Codex and what does not: [the guide](docs/guide.md#codex).

**You use OpenCode?** Paste this into OpenCode 2.6 or newer, in your clone of the repository (macOS or Linux):

```text
Connect this repository to my team's co-op relay, using https://github.com/LeoBernazzoli/co-op:
1. Check that Node.js 22.13 or newer, git 2.40 or newer and OpenCode 2.6 or newer are installed.
2. Run `git clone --depth 1 https://github.com/LeoBernazzoli/co-op ~/.config/opencode/plugins/coop`.
3. Create ~/.coop/config.json, readable only by me (chmod 600), with exactly this in it:
   { "team_token": "PASTE YOUR INVITE HERE", "share_code": true }
   If the file is already there, change nothing and tell me.
4. Do not ask me for my invite, and do not open ~/.coop/config.json again. Tell me to paste the whole line I was given into it with an editor, to run `opencode service restart`, to start a new session here, and to ask you for `coop status`: it should say "relay: connected".
```

What works in OpenCode and what does not: [the guide](docs/guide.md#opencode).

**You use Cursor, Copilot, Droid, Antigravity, Amp, Cline, Devin, Junie or Kiro?** The guide has the prompt to paste for each, and what works there and what does not: [Cursor](docs/guide.md#cursor), [Copilot](docs/guide.md#copilot), [Droid](docs/guide.md#droid), [Antigravity](docs/guide.md#antigravity), [Amp](docs/guide.md#amp), [Cline](docs/guide.md#cline), [Devin](docs/guide.md#devin), [Junie](docs/guide.md#junie), [Kiro](docs/guide.md#kiro). It also has [a table of all the agents](docs/guide.md#which-agent-does-what).

Three things to know, whichever agent you use:

- **`share_code`**, which every prompt to join switches on, lets your teammates' agents read your unfinished version of the files you changed, when they ask for it. The trial merges need it, and so do the numbers above. Leave it out and your files stay on your machine: teammates then see only their paths and the names of the functions you changed.
- **The invite never goes into a prompt.** A prompt is sent to the model and kept in the conversation. Claude Code's `/plugin configure` stores the invite as a secret; for the other agents it is in `~/.coop/config.json`, in plain text, readable by you alone.
- **The rule for `coop`** (`Bash(coop:*)` in Claude Code) lets the agent run every `coop` command without asking, `coop adopt` and `coop restack` included. `coop adopt` puts a teammate's unreviewed code in your working tree, uncommitted. `coop restack` makes a merge commit on your branch. In Claude Code, commit `.claude/settings.json` so the whole team has the same rule. Would you rather approve those two yourself? Use the [narrower list](docs/guide.md#which-coop-commands-an-agent-may-run).

<details><summary>Rather type the commands yourself?</summary>

The relay, on one machine:

```bash
git clone https://github.com/LeoBernazzoli/co-op.git ~/co-op-relay
cd ~/co-op-relay && npm install && npm run build
node packages/server/dist/coop-server.cjs install
node ~/.coop/coop-server.cjs invite <name> --repo <repository-url>
```

If that machine has a firewall, open TCP port 7667 to your team's network.

The plugin, on every machine:

```bash
claude plugin marketplace add LeoBernazzoli/co-op
claude plugin install coop@coop --config share_code=true
```

Then `/plugin configure coop@coop` in Claude Code for the invite, `{ "permissions": { "allow": ["Bash(coop:*)", "PowerShell(coop:*)"] } }` in `.claude/settings.json`, and a new Claude Code session. On the board you have the name you were invited under. Every setting is in [the guide](docs/guide.md#settings).

</details>

**No teammate handy?** Try it alone, on a tiny repository made for it:

```bash
git clone https://github.com/LeoBernazzoli/co-op.git && cd co-op
npm install && npm run build && node scripts/live-world.mjs
```

It prints two commands and two prompts to paste: you play both Alice and Bob, whose agents want the same line of the same file, and then you merge them. Nothing is installed in your Claude Code, and Ctrl-C deletes the playground.

## Update or remove it

A new version changes nothing until you ask for it. To update, run these and start Claude Code again:

```bash
claude plugin marketplace update coop
claude plugin update coop@coop
```

In Codex: `codex plugin marketplace upgrade coop && codex plugin add coop@coop`, then start it again and trust the hooks once more in `/hooks`. Cursor, Copilot, Droid, Antigravity, Amp, Cline, Devin, Junie and Kiro: [the guide](docs/guide.md#which-agent-does-what). In OpenCode: `git -C ~/.config/opencode/plugins/coop pull`, then a new session.

The relay: `cd ~/co-op-relay && git pull && npm install && npm run build && node packages/server/dist/coop-server.cjs install`. A relay with one team token, from before 1.4, goes on working: stop it and start it again as you did the first time, or [invite everyone](docs/guide.md#install) and drop the token. The [release notes](https://github.com/LeoBernazzoli/co-op/releases) say when that is needed.

To remove it, run these and quit Claude Code:

```bash
claude plugin uninstall coop@coop
claude plugin marketplace remove coop
```

In Codex: `codex plugin remove coop@coop && codex plugin marketplace remove coop`, then delete the `coop` script, `~/.coop/config.json` and `.codex/rules/coop.rules`. In OpenCode: delete `~/.config/opencode/plugins/coop` and `~/.coop/config.json`.

What is left: `"Bash(coop:*)"` and `"PowerShell(coop:*)"` in `.claude/settings.json`, and co-op's own files in `.git/coop/`, which you can delete once your branches are merged. A background process that is still running stops by itself after 30 minutes. On the relay's machine, run `node ~/.coop/coop-server.cjs uninstall`, then delete `~/co-op-relay` and `~/.coop`.

## Privacy, in short

- **What leaves your machine:** your name, file paths and branch names, the names of the functions you changed (TypeScript, JavaScript, Python, Go, Java, C# and Rust; of other files, just the path), the ids of your branch's own commits, your plan and task list, your current prompt, decisions and notes. Only to your team's relay. To keep prompts or plans at home, put `"share_prompt": false` or `"share_plan": false` in `~/.coop/config.json` (`{ "share_prompt": false }` is a whole file), or start your agent with `COOP_SHARE_PROMPT=false` or `COOP_SHARE_PLAN=false` in its environment.
- **Your files** stay on your machine unless you switch on code sharing. Even then they travel only when a teammate's checkout asks, and the relay passes them on without storing them. Files whose names say they hold secrets never travel: `.env*` and `*.env`, keys, Terraform values and state, `*secret*`, `*credential*`, whatever is not source code in a `secrets/` or `credentials/` folder ([the full list](docs/guide.md#unmerged-code-on-request)). co-op looks at the name only: a password inside another file you changed travels with it.
- **Each invite is a key.** Whoever has one sees the boards it opens, under that person's name, can read your changed files if you share them, and can put notes in front of your agent. The relay's owner can take one back at any time.
- **The relay is yours.** You run it, and you decide who gets in. There is no co-op cloud.

If the relay or co-op is down, every tool call goes through as if co-op were not installed.

## Status

This is co-op 1.4. It is tested end to end, and 1.0 was released once all 15 benchmark runs of a fresh batch ended in a clean merge, at an average cost in each pair no more than 15% above working without it. Since then it has also been [measured](bench/README.md#results-so-far) on a Python service, five clean merges out of five, and tried once or twice on a Go program and on a TypeScript repository of over a thousand files. Known limits are in the [guide](docs/guide.md), next to what they concern, and in the [open issues](https://github.com/LeoBernazzoli/co-op/issues). Want to help? See [CONTRIBUTING.md](CONTRIBUTING.md).

Everything else, from every setting to the security model: **[the full guide](docs/guide.md)**.

## License

MIT. See [LICENSE](LICENSE).
