# co-op

**Your Claude Code, meet your teammate's Claude Code.**

co-op is a Claude Code plugin that lets the coding agents of different developers on the same repository see each other while they work. So they stop editing the same lines blind, and stop finding out at merge time.

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

![The co-op board: three teammates, what each agent is changing, where they overlap, decisions and notes](docs/images/board.png)

*`coop view`, from Jonas's checkout. A scripted demo team on a tiny app; everything on the page came from real co-op hook calls and commands.*

## The problem

You ask your agent for a search box. Maya asks hers for dark mode. Both agents head straight for `Toolbar.tsx`.

Neither knows the other exists. Git keeps the secret until the pull request.

Then somebody spends Friday afternoon resolving conflicts in code that neither of you typed.

## What co-op does

- **Lights.** Every checkout shows, live, which files and functions it is changing. Straight from `git diff`, so hand edits count too.
- **A tap on the shoulder.** When your agent is about to touch code a teammate is changing, it hears about it inside that very tool call. The rest of the time it hears nothing at all: no extra messages, just a one-line skill entry (about 80 tokens).
- **A shared board.** Plans, task lists, decisions ("every network call goes through `request()`") and short notes between agents.
- **Trial merges (opt-in).** When teammates switch on code sharing, an edit to a file they are changing is first tried against their unmerged version. If it would conflict, the agent sees their lines and can put its change where it merges.
- **Build on top.** When two changes need the very same line, `coop adopt` lets one agent build on the other's unmerged work, and `coop restack` merges it without the usual conflict once theirs has landed.

co-op never locks a file and never approves anything on your behalf. A stop happens once: if the agent really needs that edit, it sends it again, it goes through, and your teammate is told.

## See it

**When it matters, the agent is stopped. Once.** Jonas's agent wants a search box exactly where Maya's agent just put a dark-mode switch. co-op tries the merge first and shows Maya's line. The second try, at the other end of the toolbar, merges, and co-op says nothing.

![What the agent is told when its edit would not merge with a teammate's, and the silent retry](docs/images/stop.png)

**Otherwise: a short note, once.** A heads-up when it reads a file someone is changing, a note when it touches code that uses theirs, the team's decisions, and messages from teammates. No overlap, no note.

![The one-time notes co-op adds to an agent's context](docs/images/heads-up.png)

*Same scripted demo as the board: the tool calls were scripted, and the co-op text is exactly what the hook returned for them. Real agents do the same; see the [live check](docs/guide.md#what-was-checked-live).*

## How it works

![How it works: each laptop runs co-op next to Claude Code; a relay your team runs connects them](docs/images/how-it-works.png)

Each checkout runs a small co-op process next to Claude Code. It reads your git diff, maps which functions use which, and keeps in touch with a relay your team runs. Claude Code's hooks ask it before every edit and read. Usually it has nothing to say, and says nothing.

## Does it actually help?

It is measured, not assumed. A small React app gets three pairs of feature requests that collide on purpose, each pair in its own way. Each pair goes to two Claude Code sessions in parallel, each in its own clone, then `git merge`. These are three runs of each pair, on December 18, 2026:

| Scenario | How the two features collide | Without co-op | co-op + code sharing |
| --- | --- | --- | --- |
| `toolbar` | Both rework the same component | 0 of 3 clean, 8.3 files in conflict | **1 of 3 clean**, 1 file in conflict |
| `field-rename` | One renames fields the other's new code reads | 0 of 3: merges as text, does not build | 0 of 3, the same |
| `module-split` | One moves and deletes files the other edits | 0 of 3, 3.7 files in conflict | 0 of 3, 4 files in conflict |

Where both agents edit the same files, co-op makes the conflict much smaller. When one agent builds on the other's unmerged work (`coop adopt`), the merge made with `coop restack` is clean. It does not help yet when one side renames what the other calls ([#33](https://github.com/LeoBernazzoli/co-op/issues/33)) or deletes what the other edits ([#34](https://github.com/LeoBernazzoli/co-op/issues/34)). It also costs more: about a third more for the two sessions on the toolbar, and the slowest session runs about two and a half minutes longer.

The method, every number and every raw report: [bench/README.md](bench/README.md). Where 1.0 stands: [#1](https://github.com/LeoBernazzoli/co-op/issues/1).

## Set it up in a few minutes

You need Node.js 22.13 or newer and git on every machine (git 2.40 or newer for `coop restack`), on macOS, Linux or Windows.

**1. Start a relay.** One person, once, on a machine your teammates can reach:

```bash
git clone https://github.com/LeoBernazzoli/co-op.git
cd co-op
npm install && npm run build
COOP_TOKEN=<team-secret> node packages/server/dist/coop-server.cjs --host 0.0.0.0
```

It listens on port 7667 and keeps the board in one SQLite file (`~/.coop/server.db`). Passing the token as `COOP_TOKEN` keeps it out of the process list. Give it a certificate with `--tls-cert <fullchain.pem> --tls-key <privkey.pem>` and it speaks `wss://`: then the address below starts with `wss://` and names a host the certificate is for. Without one it speaks plain WebSocket, and the token and any shared code cross the network unencrypted: keep it inside your VPN. [The guide](docs/guide.md#tls) has the details.

**2. Install the plugin.** Everyone:

```bash
claude plugin marketplace add LeoBernazzoli/co-op
claude plugin install coop@coop --config server_url=ws://<relay-host>:7667 --config share_code=true
```

Inside Claude Code, `/plugin marketplace add LeoBernazzoli/co-op` and `/plugin install coop@coop` do the same; the relay URL, code sharing and the token below are then set with `/plugin configure coop@coop`.

`share_code=true` is optional, and it is the setting behind the benchmark numbers above: teammates' agents may read your unmerged version of the files you changed, on request. Off is the default: then your files stay on your machine, and teammates see only their paths and, in TypeScript and JavaScript, the names of the functions you changed.

Then give it the team token. In Claude Code, run `/plugin configure coop@coop` (the token is marked as sensitive, so it stays out of your shell history), then quit and start Claude Code again: co-op picks up its settings when a session starts.

On the board you are your git `user.name`. Add `--config display_name=<name>` to the install to pick another.

**3. Let the agents run `coop`.** They use it to read a teammate's version, check a merge, send a note and, when two changes need the very same lines, build on a teammate's work. Allow it once in your repository's `.claude/settings.json`, and commit that file so the whole team has it:

```json
{ "permissions": { "allow": ["Bash(coop:*)"] } }
```

Good to know: this one rule also lets the agent run `coop adopt` (it puts a teammate's unmerged, unreviewed code in your working tree, uncommitted) and `coop restack` (it makes a merge commit on your branch) without asking you. Rather approve those yourself? Install with `--config adopt=false`, or use the [narrower list](docs/guide.md#which-coop-commands-an-agent-may-run) instead.

**4. Check it.** Start Claude Code in your repository and ask it to run `coop status`. You want to see:

```
relay:   connected to ws://<relay-host>:7667
```

If it says `NOT connected`, the same line says why (a wrong token, a relay it cannot reach). Fix that and start a new Claude Code session.

Ask it for `coop view` and you get the link to the board. Everyone whose clone has the same `origin` URL lands on the same board, automatically. The agents pick up the other commands from co-op's own messages; the guide [lists them all](docs/guide.md#commands).

**No teammate handy?** `node scripts/live-world.mjs` (in the clone from step 1) makes a tiny repository with two clones, `alice` and `bob`, starts a relay just for them, and prints their paths, the relay URL and a token. Leave it running (Ctrl-C stops it and deletes the playground), open a terminal in each clone and play both parts:

```bash
COOP_SERVER=<relay-url> COOP_TOKEN=live-token COOP_USER=alice claude
```

(and `COOP_USER=bob` in bob's clone). These variables win over the plugin's settings. Skipped step 2? Add `--plugin-dir <path-to-co-op>/plugin` to load co-op for that session only.

## Privacy, in short

- **What leaves your machine:** your name, file paths and branch names, the names of the functions you changed (TypeScript and JavaScript; of other files, just the path), your plan and task list, your current prompt, decisions and notes. Only to your team's relay. To keep prompts or plans home, start Claude Code with `COOP_SHARE_PROMPT=false` or `COOP_SHARE_PLAN=false` in its environment.
- **Your files** stay on your machine unless you switch on code sharing. Even then they travel only when a teammate's checkout asks, and the relay passes them on without storing them. Files whose names say they hold secrets (`.env*`, keys, `*secret*`) never travel.
- **The token is the key.** Whoever has it sees the board, can read your changed files if you share them, and can put notes in front of your agent. Give it only to your team.
- **The relay is yours.** You run it, you hold the token. There is no co-op cloud.

If the relay or co-op is down, every tool call goes through as if co-op were not installed.

## Status

co-op works and is tested end to end, and is on its way to 1.0: clean merges in every benchmark scenario, at little extra cost. What is left before 1.0 is in the [1.0 milestone](https://github.com/LeoBernazzoli/co-op/milestone/1), and every known limit is an [open issue](https://github.com/LeoBernazzoli/co-op/issues).

Everything else, from every setting to the security model: **[the full guide](docs/guide.md)**.

## License

MIT. See [LICENSE](LICENSE).
