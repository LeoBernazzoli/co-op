# co-op

**Catch the merge conflict before your coding agent writes it.**

Two people's agents on one repository work blind: git shows the clash only when you merge. co-op is a plugin for Claude Code and eleven other coding agents that tries that merge first. Before your agent edits a file a teammate is changing, co-op tries the edit against their unfinished version, if they share it. If the two would clash, your agent sees their lines and puts its change where it fits, or builds on theirs.

In our last measurement, 15 of 15 merges were clean after `coop restack` (5 of 15 before it), against 0 of 27 without co-op: two Claude Code agents at a time, one building on the other in every run, three pairs of features made to clash, one small app, code sharing on ([details](#does-it-help)).

**Were you given an invite?** Go straight to [Join](#2-join-everyone-in-your-repository): one prompt and one line to paste. **On your own?** [Try it alone](#try-it-alone).

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

![What the agent is told when its edit would not merge with a teammate's, and the silent retry](docs/images/stop.png)

*Jonas's agent wants to put a search box exactly where Maya's agent just put a dark-mode switch. co-op shows it Maya's line. The agent tries the other end of the toolbar, that merges, and co-op says nothing. The tool calls are scripted; the answers are the hook's own.*

Teammates on Codex, Cursor (now Grok Build), GitHub Copilot, OpenCode, Factory Droid, Google Antigravity, Amp, Devin, Cline, Junie or Kiro (the last three in the terminal) share the same board. These eleven are covered by the test suite. Codex is also tried in a live session, the others not yet ([what works in each](docs/guide.md#which-agent-does-what)).

## What co-op does

- **It tries the merge before the edit.** This needs code sharing.
- **It lets one agent build on the other's unfinished work** (`coop adopt`), when both changes need the very same line. Once that work is on main, `coop restack` merges main into your branch, and the lines you took are no conflict. `coop who` gives the order to merge such branches in.
- **It shows who is changing what**, live: which files and functions. Edits by hand count too.
- **It warns the agent** in the very step that would change code a teammate is changing. With code sharing, also when it has used a name they removed: git would merge that, and it would not build.
- **It keeps a shared board.** Plans, task lists, team decisions ("every network call goes through `request()`") and short notes between agents.

co-op never locks a file and never approves anything for you. It stops an edit at most once: sent again, it goes through, and your teammate is told.

## See it

**No clash: a short note, once.** At its first prompt the agent hears who else is at work. After that, it is told when it reads a file someone is changing or touches code that uses theirs, and gets the team's decisions and messages. No overlap, no other note.

![The one-time notes co-op adds to an agent's context](docs/images/heads-up.png)

**The board, for people:** `coop view`, here from Jonas's checkout.

![The co-op board: three teammates, what each agent is changing, where they overlap, decisions and notes](docs/images/board.png)

*The three pictures are one scripted demo on a tiny app. For real agents: the [live check](docs/guide.md#what-was-checked-live).*

## How is it different?

| Linked products checked in December 2026 | What it does | co-op |
| --- | --- | --- |
| **A git worktree or clone for each agent** | Keeps the agents out of each other's files. A clash shows at the merge. | Works on top of them: tries that merge before the edit. |
| **A merge queue**, such as [GitHub's](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/configuring-pull-request-merges/managing-a-merge-queue) | Tests each pull request with the latest main and those ahead of it. One that conflicts leaves the queue. | Works earlier, while the code is written. It does not test main: use both. |
| **Announced plans, file reservations** | Agents say what they will change, and the others plan around it. | Shares plans too, but goes by the changes themselves. Reserves nothing. |
| **A board inside one product**, such as [Projects in Grok Build](https://cursor.com/blog/projects-multiplayer), formerly Cursor | One team's people and agents share tasks and context. Their agents can spot an overlap and agree who goes first. | A board for different agents (Claude Code and Codex tried live), on your own relay, with the trial merge. |

## How it works

![How it works: each laptop runs co-op next to Claude Code; a relay your team runs connects them](docs/images/how-it-works.png)

Next to each agent runs a small co-op program. It reads your git changes and keeps in touch with a **relay**, a small server your team runs that passes messages between checkouts. Before every edit, and in most agents at every read, the agent asks it whether there is anything to know.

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

Five runs of each pair with co-op and code sharing, December 24, 2026 (a build from the day before 1.5.0), and nine without co-op, December 18 to 21:

| Pair | How the two features clash | Without co-op | With co-op |
| --- | --- | --- | --- |
| `toolbar` | Both rework the same component | 0 of 9 merges clean | **5 of 5 clean** |
| `field-rename` | One renames fields that the other's new code uses | 0 of 9 clean: git merges it and the build fails, or it conflicts | **5 of 5 clean** |
| `module-split` | One moves and deletes files the other edits | 0 of 9 merges clean | **5 of 5 clean** |

With co-op, one agent usually builds on the other's work. The merge counted is then the one after its owner runs `coop restack`: without that command, most of them would still conflict.

Getting to a merge that builds and passes its tests costs about the same with co-op: from 17% less to 6% more, depending on the pair, than two agents without it plus the one that fixes their merge. It takes about as long too: from 57 seconds less to 25 seconds more. These are three pairs we made up, on one small app: your repository will differ.

The batch that 1.0 was released on had 15 clean merges out of 15 too, the two before it 14 each. Single runs of later builds, up to 1.1, were clean 11 times out of 12.

How it is measured, every number and every raw report: [bench/README.md](bench/README.md).

## Set it up

You need Node.js 22.13 or newer and git 2.40 or newer, on macOS, Linux or Windows. One person starts the relay and invites the others. The prompts go into Claude Code, which asks before a few commands, such as the ones that start the relay or write `.claude/settings.json`: approve them.

### 1. Start a relay: one person, once

Pick a machine that your teammates can reach and that stays on: while it sleeps, nobody is connected. It runs macOS or Linux (on Windows, step 3 does not work: you [set up the service by hand](docs/guide.md#on-each-system)). There, start Claude Code in your home folder (`cd ~ && claude`) and paste:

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
4. If nobody on my team has done it yet, add "Bash(coop:*)" to permissions.allow in this repository's .claude/settings.json, and on Windows "PowerShell(coop:*)" too. Create the file if it is missing, and keep everything already in it.
5. Do not ask me for my invite. Tell me to type `/plugin configure coop@coop`, paste the whole line I was given as "Your invite" and leave the other options as they are, then to quit and start Claude Code again, and to ask you for `coop status`: it should say "relay: connected".
```

That is all. When the agent runs `coop status` in the new session, you want to see `relay:   connected to` and the relay's address. If it says anything else, that line says why and often what to do. [The guide](docs/guide.md#when-it-does-not-connect) has more on the common cases. Ask for `coop view` to get the link to the board. Everyone whose clone has the same `origin` lands on the same board. If some of you work from forks, [one line in the project](docs/guide.md#working-from-forks) puts them there too.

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
   exec env COOP_AGENT=Codex "$(ls -td "${CODEX_HOME:-$HOME/.codex}"/plugins/cache/coop/coop/*/bin/coop | head -n 1)" "$@"
5. In this repository, create .codex/rules/coop.rules with this line:
   prefix_rule(pattern=["coop"], decision="allow")
6. Do not ask me for my invite, and do not open ~/.coop/config.json again. Tell me to paste the whole line I was given into it with an editor, to quit and start Codex again here, to trust this repository if asked, to open `/hooks` and trust co-op's hooks, and then to ask you for `coop status`: it should say "relay: connected".
```

What each step is for, what works in Codex and what does not: [the guide](docs/guide.md#codex).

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

**You use one of the others?** The guide has the prompt for each, what works and what does not: [Cursor (now Grok Build)](docs/guide.md#cursor), [Copilot](docs/guide.md#copilot), [Droid](docs/guide.md#droid), [Antigravity](docs/guide.md#antigravity), [Amp](docs/guide.md#amp), [Cline](docs/guide.md#cline), [Devin](docs/guide.md#devin), [Junie](docs/guide.md#junie), [Kiro](docs/guide.md#kiro).

Three things to know, whichever agent you use:

- **`share_code`**, which every prompt to join switches on, lets your teammates' agents read your unfinished version of the files you changed, when they ask for it. The trial merges need it. Leave it out and your files stay on your machine: teammates then see only their paths and the names of the functions you changed.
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

### Try it alone

On a tiny repository made for it:

```bash
git clone https://github.com/LeoBernazzoli/co-op.git && cd co-op
npm install && npm run build && node scripts/live-world.mjs
```

It prints two commands and two prompts to paste: you play both Alice and Bob, whose agents want the same line of the same file, and then you merge them. Nothing is installed in your Claude Code, and Ctrl-C deletes the playground.

## Update or remove it

A [new version](https://github.com/LeoBernazzoli/co-op/releases) changes nothing until you ask for it. Update the relay first, then people in any order: versions from 1.3 on [work together](docs/guide.md#versions-that-work-together).

For Claude Code, run these and start it again:

```bash
claude plugin marketplace update coop
claude plugin update coop@coop
```

In Codex: `codex plugin marketplace upgrade coop && codex plugin add coop@coop`, then start it again and trust the hooks once more in `/hooks`. In OpenCode: `git -C ~/.config/opencode/plugins/coop pull`, then a new session. The other agents: [the guide](docs/guide.md#which-agent-does-what). If your `coop` script is from before 2.0, write it again as the setup prompt of your agent has it now: it says which agent you use.

The relay: `cd ~/co-op-relay && git pull && npm install && npm run build && node packages/server/dist/coop-server.cjs install`. A relay with one team token, from before 1.4, goes on working: stop it and start it again as you did the first time, or [invite everyone](docs/guide.md#install) and drop the token.

To go back to an older version in Claude Code, keep your invite at hand, since the first of these deletes it, and your other options with it: `claude plugin marketplace remove coop`, `claude plugin marketplace add LeoBernazzoli/co-op#v1.6.0`, `claude plugin install coop@coop --config share_code=true` (without `--config …` if you do not share your code), then `/plugin configure coop@coop`. You stay on that version until you remove the marketplace and add `LeoBernazzoli/co-op` again.

To remove it, run these and quit Claude Code:

```bash
claude plugin uninstall coop@coop
claude plugin marketplace remove coop
```

In Codex: `codex plugin remove coop@coop && codex plugin marketplace remove coop`, then delete the `coop` script, `~/.coop/config.json` and `.codex/rules/coop.rules`. In OpenCode: delete `~/.config/opencode/plugins/coop` and `~/.coop/config.json`.

What is left: `~/.claude/plugins/cache/coop`, which you can delete, `"Bash(coop:*)"` and `"PowerShell(coop:*)"` in `.claude/settings.json`, and what co-op keeps in each clone (`.git/coop/` and refs under `refs/coop/`), which you can [delete](docs/guide.md#for-whoever-approves-it) once your branches are merged. A background process that is still running stops by itself after 30 minutes. On the relay's machine, run `node ~/.coop/coop-server.cjs uninstall`, then delete `~/co-op-relay` and `~/.coop`.

## Privacy, in short

- **What leaves your machine:** your name, file paths and branch names, the names of the functions you changed (TypeScript, JavaScript, Python, Go, Java, C# and Rust; of other files, just the path), the ids of your branch's own commits, whose work that branch is built on, your plan and task list, your current prompt, decisions and notes. Only to your team's relay. To keep prompts or plans at home, put `"share_prompt": false` or `"share_plan": false` in `~/.coop/config.json` (`{ "share_prompt": false }` is a whole file), or, for the prompts alone, start your agent with `COOP_SHARE_PROMPT=false` in its environment.
- **Your files** stay on your machine unless you switch on code sharing. Even then they travel only when a teammate's checkout asks, and the relay passes them on without storing them. Files whose names say they hold secrets never travel: `.env*` and `*.env`, keys, Terraform values and state, `*secret*`, `*credential*`, whatever is not source code in a `secrets/` or `credentials/` folder ([the full list](docs/guide.md#files-whose-name-says-they-hold-secrets)). co-op looks at the name only: a password inside another file you changed travels with it.
- **Each invite is a key.** Whoever has one sees the boards it opens, under that person's name, can read your changed files if you share them, and can put notes in front of your agent. The relay's owner can take one back at any time.
- **The relay is yours.** You run it, and you decide who gets in. There is no co-op cloud.

If the relay or co-op is down, every tool call goes through as if co-op were not installed.

## Status

This is co-op 2.0, tested end to end. Beyond the pairs above, it was [measured](bench/README.md#results-so-far) on a Python service, five clean merges out of five after `coop restack`, and tried once or twice on a Go program and a TypeScript repository of over a thousand files. With five agents at once we made three runs: with `coop restack`, four of five branches merged without a conflict in the first two, and all five in the third, after corrections. Known limits are in the [open issues](https://github.com/LeoBernazzoli/co-op/issues) and **[the full guide](docs/guide.md)**, with everything else. Want to help? See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

MIT. See [LICENSE](LICENSE).
