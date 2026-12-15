# co-op

*The full guide. For the short tour, start with the [README](../README.md).*

A shared board between the coding agents of different developers working on the same repository.

Git keeps two developers isolated until the pull request: their agents find out they changed the same code only at merge time, when both have already built on diverging versions. co-op is a Claude Code plugin that tells each agent, inside the tool call, when someone else's agent is working on the same spot, what it is doing and what it plans to do.

> **Status: early.** Lights, plans, decisions, notes, the code graph, the live view and unmerged code on request work, down to the declaration for TypeScript and JavaScript and per file for everything else. They pass an end-to-end test suite that drives the real hook binary, and the main paths were checked with live Claude Code sessions (see [What was checked live](#what-was-checked-live)). So far it has only been run on one machine with two clones, not by a team on a network. In the first pair of benchmark runs it made the overlap known and negotiated early, but it did not prevent the merge conflict; with unmerged code on request, the five runs so far still conflicted, in one or two files instead of six to nine: see [Benchmark](#benchmark).

## How it works

Every checkout publishes four things to a small relay server your team hosts:

| Layer | What it holds | How it is filled |
| --- | --- | --- |
| **Plans** (future) | the agent's plan, its task list, the files the plan names | captured automatically from the plan file and the task list |
| **Lights** (present) | the files that differ from `main` in this checkout, and which declarations in them | computed from `git diff`, so hand edits and shell commands count too |
| **Decisions** (past) | choices already made about a piece of code, and why | `coop decide`, by an agent or a person |
| **Notes** | short messages between checkouts | `coop msg send` |

Unless you ask for it, your files stay on your machine: what is shared, and only with your team's relay, is your name, file paths and branch names, the names of the declarations that changed in TypeScript and JavaScript files (from the code graph, never a name shaped like a key or a token), plans and task lists, your current prompt (as "what I am working on"), decisions and notes. Of any other file, and of a file whose name says it holds secrets (`.env*`, keys, `*secret*`, `*credential*`), only the path. No line of your files is sent. Sharing of prompts and plans can be turned off. One setting, off by default, lets teammates' agents read your version of the files you have changed: see [Unmerged code on request](#unmerged-code-on-request).

Each checkout also builds a **code graph** of its own working tree: declarations as nodes, "uses" as edges. The graph is never sent anywhere. What travels are node ids (`src/Toolbar.tsx#Toolbar`), and each side looks them up in its own graph to decide whether someone else's change, or a decision, is about the same code, about code next to it, or irrelevant. That is what keeps the messages rare.

What an agent is told, and when:

| Situation | The agent gets | Context cost |
| --- | --- | --- |
| No overlap | nothing | zero |
| Its plan names files others are changing or plan to change | one note as soon as the plan is written, with who and what; if it could not be told then, the plan is stopped once when presented | short |
| It edits a declaration someone else edited in the last 15 minutes | the edit is denied once; the retry passes and the other side is told | short |
| The same, when that teammate shares their code | the edit is tried against their version first, and denied only if it would add a merge conflict, with their lines; the same edit sent again passes and they are told | short |
| Its file stops merging with a sharing teammate's version, by its change or theirs | one line: how many conflicts and in which declarations; one more when it merges again | minimal |
| It edits another declaration of a file someone is changing | one line, once | minimal |
| It edits code that uses, or is used by, a declaration someone is changing | one line, once | minimal |
| It edits a file with older unmerged work, or that someone plans to change | one line, once | minimal |
| It reads a file with someone's unmerged work | one line: "your copy does not include it" | minimal |
| It reads or edits code a decision is about, or code one step away from it in the graph | the decision, with who recorded it and when; once per session | short |
| A teammate's note arrives | the note, attributed and quoted | short |
| It is about to end its turn, and since its last tool call a file of its own stopped merging with a sharing teammate's version, a note arrived, or the other side went ahead with an overlapping edit | it is kept from finishing once and told; then it may finish | short |

co-op never approves a tool call on your behalf, and if the relay or the daemon is unreachable every call goes through as if co-op were not installed.

## Install

Requires Node.js 22.13 or newer and git on every machine.

**The relay, once per team**, on a machine everyone can reach:

```bash
npm install && npm run build
```

```bash
COOP_TOKEN=<team-secret> node packages/server/dist/coop-server.cjs --host 0.0.0.0
```

It listens on port 7667 (`--port`) and keeps the board in one SQLite file (`~/.coop/server.db`, or `--db`). The token can also be given as `--token`, but then it shows in the process list. It speaks plain WebSocket: put it behind your VPN or a TLS-terminating proxy if it leaves your network.

**The plugin, on each developer's machine**, from a clone of this repository:

```bash
claude plugin marketplace add /path/to/co-op
```

```bash
claude plugin install coop@coop --config server_url=ws://<relay-host>:7667 --config display_name=<your-name>
```

Then set the team token with `/plugin configure coop@coop` inside Claude Code, so it does not end up in your shell history, and start a new session. co-op reads its settings when a session starts: a checkout's background daemon that is still running with other settings (an older server URL, no token yet) is replaced then. Its hooks are the only place the plugin options reach: a `coop` command run from a shell never replaces a running daemon of the same or a newer version, and if none runs it starts one with the shell's settings, which the next hook of a session replaces. Sessions open in the same checkout share its daemon, with the settings of the one that started, or was cleared with `/clear`, last (a compaction does not count). If `coop status` says `NOT connected`, it says why.

To try it without installing anything, start Claude Code with the plugin for one session (not on top of an installed copy: both would run):

```bash
export COOP_SERVER=ws://<relay-host>:7667 COOP_TOKEN=<team-secret> COOP_USER=<your-name>
claude --plugin-dir /path/to/co-op/plugin
```

The server URL can instead be committed as `.coop.json` (`{ "server": "ws://..." }`) at the root of your repository. Two checkouts are in the same room when they share the same `origin` URL.

### Which coop commands an agent may run

Agents run `coop` through their shell tool. Allow it once, or Claude Code asks (and in some modes refuses) each time. In `.claude/settings.json`, committed so the whole team has it (left uncommitted, the file counts as one of your changes on the board):

```json
{ "permissions": { "allow": ["Bash(coop:*)"] } }
```

That rule lets the agent run every command below without asking, including the ones that change something: `coop adopt` writes a teammate's unmerged code into your working tree, `coop restack` makes a merge commit on your branch, and `coop decide` and `coop decisions forget` change the team's board. To approve those yourself, allow only the commands that read and talk:

```json
{ "permissions": { "allow": ["Bash(coop who:*)", "Bash(coop plan:*)", "Bash(coop graph:*)", "Bash(coop show:*)", "Bash(coop merge-check:*)", "Bash(coop stack:*)", "Bash(coop msg:*)", "Bash(coop status:*)", "Bash(coop view:*)"] } }
```

`adopt=false` (below) takes `coop adopt` away altogether.

### Trying it alone

To try it on one machine, `node scripts/live-world.mjs` creates a small repository with two clones (`alice` and `bob`), starts a relay and prints their paths, the relay URL and the token. Leave it running; Ctrl-C stops the relay and the clones' daemons, and deletes the repository and its clones. Start one Claude Code session in each clone with those values: `COOP_SERVER=<relay-url> COOP_TOKEN=live-token COOP_USER=alice claude`. The variables win over the installed plugin's options; without an installed plugin, add `--plugin-dir /path/to/co-op/plugin`.

## Commands

```
coop who [--json]                  who is working where
coop plan [user] [--full]          what the others intend to do
coop graph <file|file#Symbol|Symbol>   a declaration: what it uses, what uses it, who is on it or next to it
coop decisions [file|file#Symbol|Symbol]   choices already made about that code
coop show <file|file#Symbol> [--from user] [--diff]   a teammate's unmerged version, if they share it
coop merge-check [file] [--from user]  a trial merge of your changed files with theirs: each conflict, both sides
coop adopt <file>... --from <user> build on their unmerged version of those files (and the files of theirs they import)
coop adopt --drop <file>... | --all    stop treating a file as theirs
coop stack [--json]                what this branch is built on, and whose branch is built on it
coop restack [--onto <ref>] [--landed] once the other branch is on main: merge main in, on top of what was shared
coop decide <file|file#Symbol|Symbol> <text>   record one, for whoever works on that code next
coop decisions forget <id>         withdraw one that no longer holds
coop msg send <user|@all> <text> [--about <file>]
coop msg inbox
coop view                          a live page for people: the picture of all of the above
coop status
coop stop                          stop this checkout's background daemon
```

Agents are pointed to these commands by the hook messages themselves, and you can run them in a terminal. Notes are asynchronous by design: they reach the other agent at its next tool call, or wait until it connects. A checkout may send 12 notes per hour: the board is meant to be read before anyone is asked.

## Settings

| Environment variable | Plugin option | Meaning |
| --- | --- | --- |
| `COOP_SERVER` | `server_url` | WebSocket URL of the relay |
| `COOP_TOKEN` | `team_token` | team secret; never written to disk by co-op |
| `COOP_USER` | `display_name` | how teammates' agents see you (default: git `user.name`) |
| `COOP_SHARE_PROMPT=false` | | do not share your current prompt (environment only) |
| `COOP_SHARE_PLAN=false` | | do not share plans and task lists (environment only) |
| `COOP_SHARE_CODE=true` | `share_code` | let teammates' agents read your version of the files you changed (default: off) |
| `COOP_ADOPT=off` | `adopt` | never write a teammate's unmerged files into this checkout (`coop adopt`); also `"adopt": false` in `.coop.json` |
| `COOP_GRAPH=off` | | do not build the code graph: everything works per file |

An environment variable must be in the environment Claude Code starts with, since that is what its hooks get. Settings are read when a session starts: after a change, start a new one.

## The code graph

Read with tree-sitter from `.ts`, `.tsx`, `.js`, `.jsx` (and their `m`/`c` variants). Other files, and checkouts where the graph is off, are handled per file: an edit anywhere in a file someone is changing counts as the same spot.

- Nodes are top-level declarations and class members; a change outside any declaration (imports, top-level statements) is its own spot.
- A changed file is diffed against where the branch left `main`, on both sides, so a function that was renamed or removed is still named.
- Imports are followed through relative paths, `index` files, re-exports (`export * from`, `export { a as b } from`), default exports, and the `baseUrl` and `paths` of the root `tsconfig.json` or `jsconfig.json`.
- It is syntax only. A use is "this name appears here": a local variable that shadows an import still counts, and a call such as `x.save()` cannot be tied to one class, so a method answers for its class. `extends` in tsconfig, per-package tsconfigs, `require()` and dynamic `import()` are not followed.
- Up to 8,000 source files of at most 512 KB each are read, in the background, when the daemon starts.

## Unmerged code on request

Knowing that a teammate is changing a function does not tell you what they wrote, and an agent that cannot see the other side can only guess where the merge will break. A checkout can therefore answer for its own unmerged work. It is the one thing in co-op that sends source code, so it is off until you switch it on: `COOP_SHARE_CODE=true`, the plugin option `share_code`, or `"shareCode": true` in a committed `.coop.json` to make it the team's default (each developer's own setting still wins). `coop who` shows who shares, `coop status` whether you do.

What a sharing checkout gives, and to whom:

- only on request, to a checkout in the same room, through the relay, which passes the text on and stores none of it;
- only files it has changed against `main`, as they are on disk at that moment: never the rest of the repository, never a file over 200 KB, a binary file, a symbolic link, or a file whose name says it holds secrets (`.env*`, keys, `*secret*`, `*credential*`);
- every answer is written to that checkout's own log (`.git/coop/daemon.log`).

What the other side does with it:

- **Reads it.** `coop show src/Toolbar.tsx --from alice` prints her file; `coop show src/Toolbar.tsx#Toolbar` one declaration; `--diff` what she changed. The notes that tell an agent someone is on a file carry the command. The text is printed as her code, as data.
- **Tries the merge before an edit.** When an agent is about to edit a file a sharing teammate is changing, co-op works out the file as it would be after the edit and runs `git merge-file` on it against her version and the commit both started from. If the edit would add a conflict, it is stopped, with her lines at that place. Otherwise it goes through, even in the very declaration she is changing: the guess "someone was here in the last 15 minutes" is replaced by what git would say.
- **Tries it again after every change**, on either side, made by any means. An agent is told when its file stops merging with hers and where, when it conflicts in more places, and when it merges again. `coop merge-check` shows both sides of each conflict at any time.

- **Tries it once more when the agent is about to finish.** co-op can only speak to an agent at a tool call, and an agent that has made its last one would end its turn without hearing that the other side has since moved. So at the end of a turn the files both sides changed are tried again, and if one stopped merging the agent is kept from finishing, once, with the same message. A teammate's note that arrived in the meantime, or word that the other agent went ahead with an overlapping edit, holds it too; good news does not, and waits for the next step. A session is held three times at most, and never when the relay is down.

Two changes to a file merge only when they are identical or at least one unchanged line apart. That gives an agent two ways out, and the messages say so: move its change off her lines, or copy her lines exactly where it needs the same thing. A stop is still never a lock: the same edit sent again goes through and she is told, and after three stops on one file and one teammate edits there are no longer stopped, only reported.

Limits worth knowing:

- When both changes need the same line (two new parameters in a one-line signature), no placement merges. co-op says so before the merge instead of after, and names the way out: [build one change on top of the other](#building-on-a-teammates-unmerged-work).
- It is a textual merge, the one git does. Two changes that merge and still break each other (one renames what the other calls) are what the graph's "uses" notes are for.
- The trial is between working trees, including what is not committed yet. If her branch left `main` at a commit your clone has not fetched, your own base is used, and a conflict may be reported that a fetch would dissolve.
- Whole files travel, at most when her copy changes, and a checkout may ask 600 times an hour.

## Building on a teammate's unmerged work

Some pairs of changes cannot be placed apart. Both need the one line that holds a parameter list, or one of them wraps a block in a new element, which re-indents every line the other inserts into. Then the only merge that works is one change made **on top of** the other, and that is something a checkout can do before either branch is merged:

```
coop adopt src/Toolbar.tsx --from bob
```

It asks bob's checkout for his unmerged version of the file and of the files he changed that it imports (a component he added and uses there comes with it), merges each of them with what was changed here, and writes the result to the working tree. Nothing is committed or staged. If one file does not merge with the local changes, nothing is written at all.

co-op remembers the exact text it took. From then on:

- **What counts as your change is the difference from his version**, not from `main`: the board, `coop show --diff`, the trial merges and the end-of-turn check all compare against what was taken. An edit inside his lines is no longer stopped for touching them; it is stopped only if it collides with what he wrote since.
- **Both sides know.** `coop who` and `coop stack` show who builds on whom. His agent is told, once, that his branch is the one to merge first; yours is told to say in its final answer that the branch now depends on his.
- **When his version moves**, the one who built on it is told whether it still merges, and `coop adopt` again takes the new version, merged with what was changed since.

An agent is offered this only where it applies: the stop that says an edit would not merge names the command when the teammate's version can be taken. It is a shell command like the others: your permission settings decide whether the agent may run it, and `COOP_ADOPT=off` takes the option away altogether.

### Merging the two branches

A branch built this way contains the other branch's work, so the other one is merged first. A plain `git merge` of the second branch would still conflict: git compares both with `main`, sees the same lines rewritten twice, once with an addition, and cannot know that one rewrite was made from the other. co-op does know, so once the first branch is on `main`:

```
git commit ...        # your work, as usual
git fetch
coop restack
```

`coop restack` merges `main` into your branch using the version you took as the common ancestor of the files you took, and makes an ordinary merge commit. After it, the branch merges into `main` as it is: a pull request shows no conflict on those files. It works in the other order too: if the branch that was built on top is merged first, the checkout whose work was taken runs the same command.

It changes nothing when it cannot finish, and says why:

- the other branch is not on `main` yet. That is checked on the content of `main`, not its history, so a squash or a rebase of the other branch does not matter: at least 60% of the lines that version added or removed have to be on `main` that way. `--landed` says they are, when they landed in another shape;
- your work is not committed, or you are not on a branch;
- your own change collides with something that came to `main` after you took the file. Those are real conflicts between two changes, reported one by one;
- git is older than 2.40.

### What to know before relying on it

- **It is a real dependency.** Your branch carries a teammate's unreviewed code. If it is merged first, that code goes with it. The order is for the two people to decide; co-op only says which order needs no extra step.
- **One branch on top of one other.** A branch built on someone's work cannot be built on by a third, and cannot take from a second teammate.
- **The restack happens on a developer's machine.** Until it has been run and pushed, the pull request of the second branch shows conflicts.
- **If the work you built on is abandoned or rewritten**, what you put on top of it conflicts. Nothing can prevent that.
- **Only the files you name and the files of theirs those import are taken.** A stylesheet or a test that goes with them is named in the answer, and taken by naming it.
- **Needs the teammate to share their code**, and is refused for a file co-op never writes: see the [security model](#security-model).

## The live view

`coop view` prints the address of a page served by the checkout's own daemon, and opens it when run from a terminal. It is for people: the agents get what they need through the hooks.

- **People**: who is online, on which branch, what they asked their agent, their plan and task list, the files they changed or plan to change.
- **The picture**: the part of the code graph where something is happening. One card per file, one row per declaration, an arrow for "uses". Each person has a colour; a filled dot is a change, a dot with a halo is a change from the last 15 minutes, a ring is a plan, `◆` is a decision. Declarations one step away from any of those are drawn too, greyed. A declaration someone else added that your copy does not have is marked as such.
- **Overlaps**: the cases the board exists for, in words: two people on the same declaration, or one changing what the other's code uses.
- **Decisions** and **notes received**, and a search box that brings any file or declaration into the picture.

It refreshes every two seconds and never writes: the key in its address opens three read-only routes of the daemon and nothing else. The page is one self-contained file with no external requests, and everything that was typed on another machine is put on it as text.

## Decisions

A decision is one or two sentences attached to a node: an API shape other code is written against, an invariant the code does not show, an approach that was tried and rejected, an agreement about who changes what. The plugin ships a skill (`coop:board`) that tells the agent when to record one and what does not belong there.

- It is shown to an agent that reads or edits that code, or code that uses it or is used by it, once per session, as attributed information: the agent is told to raise it with its user before going against it, never to obey it.
- It carries its author, its date and the commit it was recorded at. A reader is told how many commits touched the file since.
- It stops being pushed when its declaration no longer exists in the reader's checkout or its file has had 30 commits since; it stays listed, flagged, until someone withdraws it. Anyone on the team can. Decisions older than 180 days are dropped.
- The node must exist in the checkout that records it, so a typo is refused.
- A checkout may record 30 an hour; a repository holds 2,000.

## What was checked live

With Claude Code 2.1.332, in headless sessions (`claude -p`) in two clones:

- the plugin loads from `--plugin-dir`, every hook fires (the one at the end of a turn included, and a hold there does continue a headless session), and `coop` is on the agent's shell `PATH`;
- a denied edit shows co-op's reason to the model, and the retry goes through;
- notes added at a read, after a tool call and with a prompt all reach the model, and it relays them to its user;
- a plan file written in plan mode is captured, readable with `coop plan`, and an overlap is flagged right after the write;
- a queued note is delivered when its recipient starts a session;
- an agent editing a component that uses another one, changed moments before in the other clone, gets the one-line "uses ... which alice is changing" note with its edit, and `coop graph` shows the same from the shell;
- told only that the team had settled something about a component, an agent loaded the `coop:board` skill by itself and recorded it with `coop decide`; in the other clone, an agent asked to do the opposite was shown the decision when it read the file, changed nothing and put the conflict to its user;
- with code sharing on in both clones: one agent added a button to a toolbar; the other, asked for another button there, read the first one's version with `coop show` on its own, was stopped by the trial merge when it put its button right next to hers, moved it one unchanged line away, and told its user why. `git merge` then joined the two branches without a conflict;
- building on top: in one clone a scripted change rewrote a toolbar's signature, wrapped its buttons in a new element, added a component it imports and changed the call in the app. In the other, an agent was asked for a new prop and a button in the same toolbar. It read the other version on its own, was stopped on both files, ran `coop adopt` for both (three files came, the new component among them), made its change inside the other's lines, and told its user that the working tree now held the teammate's work, which parts were theirs, that their branch had to be merged first, and to commit, `git fetch` and `coop restack` after that. A plain `git merge` of the two branches then conflicted in both files; after `coop restack` it was clean, with both changes in it. That session cost $0.13;
- the end of a turn, in a headless session: an agent made its one edit, and before it answered, a scripted change in the other clone put a button in the same place. It was held, ran `coop merge-check`, and went on from there. Asked for a button "right after New", it left it where its user wanted it and reported the conflict with the ways out; asked only for a button in the toolbar, it moved it, checked again, and the two branches merged. The second end of turn was not held.

Also checked, without a model in the loop:

- the live view in a browser, in the light and the dark scheme: the picture, selection, search and a plan, on a two-clone playground;
- `claude plugin marketplace add` and `claude plugin install coop@coop --config ...` against this repository, in a separate Claude Code configuration directory: the plugin is copied with its runtime, its hooks fire, and the options arrive as `CLAUDE_PLUGIN_OPTION_SERVER_URL` and `CLAUDE_PLUGIN_OPTION_DISPLAY_NAME`.

Not checked live yet, because headless sessions do not have these tools: the stop when a plan is presented (`ExitPlanMode`) and the task-list tools (`TodoWrite`, `TaskCreate`, `TaskUpdate`). Their handling is covered by the test suite only, with input shapes taken from the tool definitions.

To see what Claude Code sends and what co-op answers, set `COOP_TRACE=<file>`: every hook call is appended to it as one JSON line.

## Benchmark

`bench/` holds a small React and TypeScript app and two feature requests that land on the same part of its UI. `node bench/run.mjs` gives each request to a headless Claude Code session in its own clone, at the same time, merges the two branches and measures what happens. [bench/README.md](../bench/README.md) has the method and the numbers.

So far there are ten runs on the same app, the same prompts and the same model: four without co-op, one with it, and five with it and [code sharing](#unmerged-code-on-request). **None produced a clean merge. Every run with code sharing left a smaller conflict than every run without it:**

| | Without co-op | With co-op | With co-op and code sharing |
| --- | --- | --- | --- |
| Runs | 4 | 1 | 5 |
| Clean merges | 0 | 0 | 0 |
| Files git could not merge | 6 to 9 | 6 | 1 to 2 |
| Hunks git could not merge | 9 to 13 | 11 | 2 to 3 |
| Conflicting lines | 156 to 320 | 253 | 38 to 75 |
| Files both agents changed | 10 to 11 | 9 | 9 to 12 |
| Cost of the two sessions, mean | $2.62 | $3.07 | $3.49 |

Each branch built and passed its tests alone in all ten. Two of the ten were measured after the fact, because the runner died once the sessions had finished; [bench/README.md](../bench/README.md) says how, and why their numbers stand.

Ten runs of one app, one pair of tasks and one model, on one day, are not a general result. Within that, the two groups do not overlap, and the traces show why.

**Without code sharing**, each agent knew within seconds what the other was asked and which declarations it was changing; they wrote to each other and recorded what they agreed. But both features had to add to the same lines, and knowing that someone is changing a declaration does not give you their version of it to build on, so each agent retried the edit it had been stopped at. They agreed on how to resolve the conflicts instead of avoiding them.

**With code sharing**, every file both agents changed merged cleanly except the toolbar component and, in three runs of five, its tests. The agents read each other's diff of the shared files before writing next to them. co-op stopped 26 edits in the five runs; the eight that were not on the toolbar or its tests were all followed by a different edit, and those files merged. Other edits in files the other side was changing went through with the note that the trial merge said they merged, and they did. In one run an agent copied the other's new, unmerged hook byte for byte instead of writing its own, said so, and the two copies merged as one file.

**What is left** is the toolbar, where no placement works: both features have to rewrite the same one-line parameter list, and one of them re-indents the markup the other inserts into. The agents were stopped there, said the two versions could not merge as text and how to resolve them, and went ahead. Avoiding that conflict takes one agent building on the other's version instead of beside it. co-op can do that now ([building on a teammate's unmerged work](#building-on-a-teammates-unmerged-work)), and the runner measures the merge made that way next to the plain one, but **none of the ten runs had it**: whether agents take that way out on this task, and what the merged result is worth, has not been measured.

**The end-of-turn check** was added after an early run in which one agent had made its last tool call seconds before the other wrote the conflicting file. In the four runs that had it, it looked eight times and held no agent, rightly: each already knew everything that was true when it finished. So it has run without getting in the way, and without a case that shows what it is for. It also cannot do anything about the other gap these runs showed twice: a conflict written after the other session has ended.

**The price** is about a third more in session cost than without co-op, and in every run with code sharing one of the two sessions running longer than any session without co-op, by 51 seconds to 2 minutes 37 seconds.

## Security model

- **The team token is the trust boundary.** Everyone who has it can read the board of every repository on that relay and write to it: lights, plans, decisions, notes. co-op never writes the token to disk.
- **What the relay sees**: user and branch names, file paths, names of the declarations that changed in TypeScript and JavaScript files (from the code graph; never a name shaped like a key or a token; for any other file, and for a file whose name says it holds secrets, only its path), plans, prompts (unless switched off), decisions and notes. File contents and diffs only from checkouts that switched code sharing on, and then only in passing: see the next point.
- **Code sharing is off by default and narrow when on.** A checkout that switches it on answers requests for the files it has changed against `main`, and nothing else. The refusal is made by the checkout that owns the code, not by the relay, so a client that speaks the protocol directly gets no further than the command does. The text crosses the relay in memory and is never written to its database; anyone with the team token can ask for it. Put the relay behind TLS before code travels outside your network.
- **`coop adopt` writes a teammate's unmerged code into your working tree.** Only when an agent or a person in your checkout runs it; nothing a teammate sends can start it. It writes source files that their checkout changed against `main` and nothing else: never a hidden file or directory (`.github/`, `.claude/`, `.gitignore`), never a file an agent reads as instructions (`CLAUDE.md`, `AGENTS.md`, `GEMINI.md`), never a file whose name says it holds secrets, a file git ignores here, or a path that leaves the repository through a link. At most 40 files at a time, none of them committed or staged, so `git diff` shows all of it before anything is kept. What arrives is code nobody has reviewed, from anyone who holds the team token: the agent is told to read it as data, and you should read it as you would a pull request. `COOP_ADOPT=off`, the plugin option `adopt`, or `"adopt": false` in `.coop.json` switches it off for a checkout or a repository.
- **Text from teammates ends up in your agent's context.** It is always attributed, clamped in length, stripped of control characters and framed as information: the agent is told to raise a conflict with you, never to follow a teammate's text. That lowers the risk of one agent steering another; it does not remove it, so share the token only with people whose prompts you would accept in your repository anyway.
- **co-op can stop an edit once; it can never approve one.** It never returns `allow`, so your permission settings decide exactly as before.
- **The daemon listens on loopback only**, on a random port, and wants a per-run secret that is kept in the checkout's git directory with owner-only permissions. Requests that name another host are refused. The live view gets a separate key that can only read.
- **On your own disk**, in the checkout's git directory (`.git/coop/`): the daemon's port and secret, its log, your current plan and task, so that they survive a restart of the daemon, and, for a branch built on a teammate's work or built on by one, the versions that were shared (`stack.json`, `snapshots/`, owner-only). co-op also keeps one ref per such branch, `refs/coop/base/<branch>`, a local commit that is never pushed. Nothing there is committed to your branches.
- **A relay that is down changes nothing**: hooks answer with nothing and every tool call goes through.

## Layout

```
plugin/              the Claude Code plugin: hooks, the `coop` CLI, a skill, the bundled runtime (dist/)
packages/protocol/   wire types shared by server and daemon
packages/daemon/     hook handlers, per-checkout daemon, CLI, the live view
packages/graph/      the code graph: tree-sitter extraction, edges, lookups
packages/server/     relay: WebSocket + SQLite
scripts/             build, and a two-clone playground for live sessions
test/                unit and end-to-end tests
bench/               the benchmark: app, tasks, runner, results
docs/                this guide, and the images of the README
```

`npm test` builds everything and runs the suite. `plugin/dist/` is committed on purpose: Claude Code installs a plugin by copying its folder, with no build step. It holds two bundles, the small one that runs at every tool call and the parser (with its WebAssembly grammars, about 3 MB) that only the background daemon loads, plus the page of the live view.

## License

MIT
