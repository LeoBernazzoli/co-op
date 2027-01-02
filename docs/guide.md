# co-op

*The full guide. For the short tour, start with the [README](../README.md).*

A shared board between the coding agents of different developers working on the same repository.

Git keeps two developers isolated until the pull request: their agents find out they changed the same code only at merge time, when both have already built on diverging versions. co-op is a plugin for Claude Code and [eleven other coding agents](#which-agent-does-what) that tells each one, inside the tool call, when someone else's agent is working on the same spot, what it is doing and what it plans to do.

| You want to | Read |
| --- | --- |
| set it up | [Install](#install), [your agent](#which-agent-does-what), [from a fork](#working-from-forks) |
| know why it does not connect | [When it does not connect](#when-it-does-not-connect) |
| know what a message means, or why an edit was stopped | [What an agent is told, and when](#what-an-agent-is-told-and-when), [when an edit is stopped](#when-an-edit-is-stopped) |
| see who is doing what | [The live view](#the-live-view), [commands](#commands) |
| merge a branch that was built on a teammate's | [Merging the two branches](#merging-the-two-branches), [what to know before relying on it](#what-to-know-before-relying-on-it) |
| know what leaves your machine | [What leaves your machine](#what-leaves-your-machine), [security model](#security-model), [for whoever approves it](#for-whoever-approves-it) |
| switch something off, or be asked first | [Settings](#settings), [all of it, for a while or in one repository](#to-switch-it-off-for-a-while-or-in-one-repository), [which coop commands an agent may run](#which-coop-commands-an-agent-may-run) |
| update it, go back, or remove it | [Updating, going back and removing](#updating-going-back-and-removing) |
| run the relay | [as a service](#the-relay-as-a-service), [in a container](#the-relay-in-a-container), [with TLS](#tls), [its backup](#backup), [who may use it](#inviting-and-removing-people) |

Known limits are told here, next to what they concern, and in the [open issues](https://github.com/LeoBernazzoli/co-op/issues).

## How it works

Each **checkout**, a clone or worktree of the repository on one machine, tells a small server what is changing in it. That server is the **relay**, and your team hosts it. co-op then tells the agent in each checkout what the others are changing.

You work as usual. Say bob's agent is about to edit a function that alice's agent changed a few minutes ago. co-op stops that edit once, and says who is on it and what she is doing. His agent then works on another place, or [sends the edit again](#when-an-edit-is-stopped).

co-op never approves a tool call on your behalf. If the relay is unreachable, or the **daemon** (co-op's background process in a checkout), every call goes through as if co-op were not installed.

Every checkout publishes these four things, and its agent's current prompt. Together they are the repository's **board**:

| Layer | What it holds | How it is filled |
| --- | --- | --- |
| **Plans** (future) | the agent's plan, its task list, the files the plan names | captured automatically from the plan file and the task list |
| **Lights** (present) | the files that differ from `main` in this checkout, and which declarations in them (functions, classes and so on) | computed from `git diff`, so hand edits and shell commands count too |
| **Decisions** (past) | choices already made about a piece of code, and why | `coop decide`, by an agent or a person |
| **Notes** | short messages between checkouts | `coop msg send` |

#### What leaves your machine

Unless you ask for it, your files stay on your machine: no line of them is sent. What is shared, and only with your team's relay ([the list in detail](#what-the-relay-sees)):

- your name, branch names, ids (hashes) of commits, file paths, and the names of declarations that changed;
- plans, task lists and your current prompt (as "what I am working on"), which you can [turn off](#settings);
- decisions and notes.

Of a file that you told git to leave alone (`git update-index --skip-worktree` or `--assume-unchanged`), nothing but its path leaves, and that only when a commit of your branch changed it.

One setting, off by default, lets teammates' agents read your version of the files you have changed: [code sharing](#unmerged-code-on-request).

#### How co-op knows what is related

Each checkout builds a [**code graph**](#the-code-graph) of its own files: declarations as nodes, "uses" as the links between them. The graph is never sent anywhere. What travels are node ids, such as `src/Toolbar.tsx#Toolbar`.

Each side looks them up in its own graph. That tells whether someone else's change, or a decision, is about the same code, about code next to it, or irrelevant.

#### What an agent is told, and when

While nobody else is online or has unmerged work, the agent is told nothing, with three exceptions. They are a decision that concerns the code it reads or edits, a note that waited for it, and a [pushed branch](#when-a-pushed-branch-waits-for-its-review) that its edit conflicts with.

Each message takes little of its context, the text its model reads: one line, or a short text.

| When | The agent gets |
| --- | --- |
| Its session starts, and teammates are online or have unmerged work | one block, once per session; nothing more until something overlaps |
| Its plan names files others are changing or plan to change | one message as soon as the plan is written, with who and what |
| It reads a file with someone's unmerged work | one line: "What you are reading may not include their work" |
| It edits a declaration that someone online edited in the last 15 minutes | the edit is stopped once |
| It edits code that uses, or is used by, declarations someone is changing | one line for those it uses and one for those that use it, once, with who is changing them |
| It edits another declaration of a file someone is changing, or a file with older unmerged work or that of someone offline, or one that someone plans to change | one line, once; after a read that named them, only what a trial merge says of the edit |
| Its file stops merging with the version of a teammate who shares code, by its change or theirs | one line: how many conflicts and in which declarations; one more when it merges again |
| Its edit leaves a file that git would not merge with [a branch that a teammate pushed](#when-a-pushed-branch-waits-for-its-review) and that is not on `main` yet | one line, once per session for each file: which branch, which lines, the command that shows its change, and the names of up to three more such branches |
| It writes or edits code that needs a name which a teammate who shares code has removed | which names, and the way out |
| It reads or edits a file with a [decision](#decisions), or edits code one step away from it in the graph | the decision, with who recorded it and when, once per session |
| A teammate's note arrives | the note, quoted, with who sent it |
| Its context is compacted | one short text, only if something it was told still stands: the files that do not merge, those it was stopped at and went on, and whose work its branch is built on |
| It is about to end its turn, and since its last tool call one of these came up: a change of its own stopped merging with a sharing teammate's version; a note arrived; a teammate who shares no code went ahead with an overlapping edit | it is kept from finishing once and told; then it may finish |

After a `/rewind` in Claude Code co-op does not know that the agent has lost what it was told, and does not say it again: ask it for `coop who`, which says who changes what, and `coop merge-check`, which says what does not merge.

That is enough to start with. For the rarer cases, see [What an agent is told, in detail](#what-an-agent-is-told-in-detail).

## Install

The [README](../README.md#set-it-up) has prompts that do all of this. Here are the same steps by hand, with every option.

Every machine needs Node.js 22.13 or newer and git 2.40 or newer, on macOS, Linux or Windows ([what differs there](#on-windows)). The newest Claude Code that co-op was tried with is 2.1.341; an older one may lack a command the setup uses.

One person starts the **relay**, the small server that connects your team, and invites the others. Then each developer installs the plugin. The next two sections are enough to start.

#### The relay, once per team

On a machine everyone can reach:

```bash
git clone --depth 1 https://github.com/LeoBernazzoli/co-op ~/co-op-relay && cd ~/co-op-relay && npm install && npm run build
```

On Windows, use Git Bash: the PowerShell that comes with Windows does not know `&&`, and Command Prompt makes a folder that is called `~`.

Make it a service of yours, then let each person in, with the repositories they work on:

```bash
node packages/server/dist/coop-server.cjs install
node ~/.coop/coop-server.cjs invite maya --repo github.com/acme/shop
```

The first command starts the relay and prints the address your teammates reach it at. The second prints the line to give to Maya, her **invite**. Send it privately: it is [a secret](#inviting-and-removing-people).

- **Teammates reach this machine at another address than the one printed**, such as a host name or a VPN's address. Before you invite anyone, run `node ~/.coop/coop-server.cjs install --address ws://<that address>:7667`: every invite holds the address.
- **This machine has a firewall.** It must let teammates reach port 7667 (`--port` for another one). Fedora Server's, for one, refuses it by default.
- **There is no certificate yet.** The relay speaks plain WebSocket, which is not encrypted: see [TLS](#tls).
- **This machine runs Windows.** It has no `install`: see [what to do instead](#on-each-system).

#### The plugin, on each developer's machine

```bash
claude plugin marketplace add LeoBernazzoli/co-op
claude plugin install coop@coop --config share_code=true
```

Leave out `--config share_code=true` to keep [your code](#unmerged-code-on-request) on your machine.

1. Run `/plugin configure coop@coop` inside Claude Code, started in a terminal. In VS Code, type `/plugins` and choose **Configure options** instead. For the desktop app, do it in a terminal.
2. Paste the whole line you were given as **Your invite**, and leave the other fields as they are.
3. If you are the first on your team, [allow `coop`](#which-coop-commands-an-agent-may-run) in the repository's `.claude/settings.json`, commit that file and push it to `main`. The others get it with `git pull`.
4. Start a new session.

The invite holds the relay's address and your secret, so it is the only setting you need. Pasted there, it does not end up in your shell history or in a prompt. Teammates see the name you were invited under, whatever `display_name` says.

You need not ask whether it is connected. When a relay is configured and a checkout is not connected to it, co-op tells you the reason once per session. Claude Code shows that line to you and not to the agent. [What to do then](#when-it-does-not-connect).

Teammates who use another agent find its steps [below](#which-agent-does-what).

#### On Windows

- **The `coop` command** runs in Git Bash, PowerShell and cmd.
- **Some agents need a script named `coop`.** The one shown in [their sections](#which-agent-does-what) is for Git Bash. For PowerShell or cmd make `coop.cmd` instead:

  ```bat
  @echo off
  setlocal
  set "COOP_AGENT=<agent>"
  call "<folder>\coop.cmd" %*
  ```

  There `<agent>` is the name from `COOP_AGENT=` in that script (such as `Kiro`) and `<folder>` is the one that holds the `coop` the script runs (keep the quotes so spaces in the path work). `setlocal` keeps `COOP_AGENT` from staying set in cmd after the command finishes. For Codex the version is in its name: write the new one there after an update.
- **Line ends.** Checkouts whose files end their lines with CRLF, as git makes them on Windows by default, work with teammates' LF ones.

### When it does not connect

Ask your agent for `coop status` and look at the `relay:` and `board:` lines. After any change to the settings, start a new session.

| It says | What to do |
| --- | --- |
| `no relay configured` | No invite is set: [README](../README.md#2-join-everyone-in-your-repository). If you did set it and started your agent again, its hooks do not find `node`: see the last row. |
| `an invite is set but it is not whole`, `its address is not valid` | Paste the entire line again, with nothing before or after it: the address with its `ws://` or `wss://`, a `#` and the secret. |
| `~/.coop/config.json is not valid JSON` | Compare the file with the example in the same line. |
| `your team token is not sent there`, `nothing is sent there` | The address comes only from the repository's `.coop.json`. If it is your team's relay, put it in **Relay address** (`server_url`, or `COOP_SERVER`) yourself. |
| `this repository's .coop.json is not valid JSON` | Correct the file, for example a comma too many. Until then nothing in it counts, and `coop adopt` is off. |
| `setting: NOT applied` | Something is written in a settings file and does not count. The line says what and why. co-op also tells you, once per session. |
| `NOT connected to … yet` | It is still trying for the first time. Ask again after 15 seconds: then the line says why. |
| `cannot reach it` | Is the relay's machine on and awake, and are you on its network or VPN? `nc -vz -w 5 <host> 7667` from your machine (on a Mac `-G 5`; on Windows, in PowerShell, `Test-NetConnection <host> -Port 7667`) tells whether the port answers. If not, run `node ~/.coop/coop-server.cjs install` there again, which starts the relay if it had stopped. Then open the port in the firewall there. |
| `cannot reach it`, and the relay's address has changed | On its machine, run `install` again with `--address`, for the invites to come. The secrets stay good: each person replaces the address in their invite, the part before the `#`, and pastes the line again. To fill in **Relay address** is not enough: the address in the invite counts. Who no longer has the line asks for a new invite. A host name, or an IP address reserved for that machine in the router, does not change. |
| `cannot reach it`, where programs go out through a proxy | Node.js has to be told to use the proxy: `NODE_USE_ENV_PROXY=1` and its address in `HTTPS_PROXY`, see [TLS](#through-a-proxy-on-the-way-out). Through a proxy, a certificate that is not trusted says `cannot reach it` too. |
| `git names no origin and no commit here` | The repository has none yet, or git refuses to work in this folder. Run `git status` there: it says which, and mostly what to do. When the folder belongs to another user, as in a container, that is the `git config --global --add safe.directory …` that it prints. co-op connects by itself once git works. |
| `its TLS certificate is not trusted on this machine` | Tell Node.js which certificates to trust: `NODE_EXTRA_CA_CERTS`, or `NODE_USE_SYSTEM_CA=1` when this machine already trusts it, see [TLS](#a-certificate-your-machines-do-not-trust). |
| `it sends its TLS certificate without the rest of the chain` | Nothing is wrong with your machine. Whoever runs the relay gives `--tls-cert` the file with the whole chain, `fullchain.pem` and not `cert.pem`, and starts it again: see [TLS](#tls). When an authority of your own signed the certificate, set `NODE_EXTRA_CA_CERTS` to the authority's certificate: see [TLS](#a-certificate-your-machines-do-not-trust). |
| `it does not know your invite` | Paste the whole line again. If it is whole, it is for another relay, or was replaced by a newer one: ask for a new invite. |
| `your invite does not open this repository` | If it says to see the `fork:` line, do what that says. If `board:` is your own fork, do not have it added: see [Working from forks](#working-from-forks). If the repository is your team's, ask whoever runs the relay to add what `board:` shows (`coop-server allow`). If it is not, nothing is missing: the relay gets your name, the branch's and a hash of the repository's address, and refuses them. `claude plugin disable coop@coop --scope local`, run in that clone, ends the message and that too. |
| `git: coop restack … needs git 2.40 or newer` | `coop restack` does not work with it, so a branch built on a teammate's work runs into conflicts at its merge that this command avoids. Before 2.38, co-op also says nothing of [pushed branches](#when-a-pushed-branch-waits-for-its-review), and stops an edit of a file that a teammate moved as if it were deleted. Install a newer git (on a Mac `brew install git`, on Ubuntu from `ppa:git-core/ppa`), then start a new session: `git --version` has to show the new one there. co-op also tells you, once per session. |
| `connected`, but you do not see a teammate | Compare the `relay:` and `board:` lines: you two must be on the same relay and the same board. A teammate shows up once they have started a session in that clone. |
| `the relay is older than this plugin` | It works, without what only newer versions do. Whoever runs the relay [updates it](../README.md#update-or-remove-it). |
| `coop: command not found` | In your own terminal that is normal: see [Commands](#commands). In your agent, the plugin is not installed, or the session is older than it. |
| `node: command not found` under a hook that failed, or nothing at all, ever | The hooks need `node` on the `PATH` your agent starts with: check `node --version` there. |

### Which coop commands an agent may run

Agents run `coop` through their shell tool. Allow it once, or Claude Code asks (and in some modes refuses) each time. In `.claude/settings.json`, committed so the whole team has it (left uncommitted, the file counts as one of your changes on the board):

```json
{ "permissions": { "allow": ["Bash(coop:*)", "PowerShell(coop:*)"] } }
```

The second rule is for Windows, where Claude Code may run commands in PowerShell: a `Bash` rule does not count there.

These rules let the agent run [every command](#commands) without asking, including the ones that change something:

- `coop adopt` writes a teammate's unmerged code into your working tree;
- `coop restack` makes a merge commit on your branch;
- `coop decide` and `coop decisions forget` change the team's board.

To approve those yourself, allow only the commands that read and talk (on Windows each one with `PowerShell` too):

```json
{ "permissions": { "allow": ["Bash(coop who:*)", "Bash(coop plan:*)", "Bash(coop graph:*)", "Bash(coop show:*)", "Bash(coop merge-check:*)", "Bash(coop diff:*)", "Bash(coop stack:*)", "Bash(coop msg:*)", "Bash(coop status:*)", "Bash(coop view:*)"] } }
```

`adopt=false` ([Settings](#settings)) takes `coop adopt` away altogether.

### Which agent does what

Every agent below is on the same board, with the live view, and is stopped once before an edit that would clash. The rest depends on what each one lets a plugin do:

| Agent | Who else is at work | About a file it opens | End of a turn held once | Task list on the board | Tried in a session |
| --- | --- | --- | --- | --- | --- |
| Claude Code | at the prompt | before the call | yes | yes | yes |
| [Codex](#codex) | at the prompt | at the edit only | yes | no | [once](#codex) |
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

What is the same for all of them but Claude Code:

- **Settings** go in [`~/.coop/config.json`](#the-file-coopconfigjson), which the setup prompt makes. They are read when a session starts.
- **A stop comes before the edit**, but for what its section names. Where the table says "after the call", anything else there is to know about a file is told right after the agent read or changed it.
- **Your current prompt is on the board**, the agent's plan is not, and its task list only where the table says so. A file changed by a shell command is seen after the fact, as in Claude Code: see [Trials after the edit](#trials-after-the-edit).
- **A message for you alone**, such as that co-op is not connected, goes through the agent, which is asked to tell you. Only Codex has a line for you, as Claude Code does.
- **The hooks need `node`** on the `PATH` the agent starts with. Without it, in OpenCode, Antigravity, Amp and Cline, co-op says nothing and every call goes through. For the others see the last row of [When it does not connect](#when-it-does-not-connect).
- **The rule that lets it run `coop` without asking** counts for `coop adopt` and `coop restack` too. Each section says how to approve those two yourself, where the agent has a way.
- **OpenCode, Antigravity, Amp and Junie do not say when a session is over.** Your task stays on the board until the [daemon](#how-it-works) stops, 30 minutes after the last call, and with unmerged changes as long as those.
- **On Windows** the `coop` script of a setup prompt needs Git Bash, or a `coop.cmd`: see [On Windows](#on-windows).
- **"Not yet" in the last column** means that nobody has tried it in a live session. The test suite replays calls in the shape the agent sends them. The last line of each section says where that shape comes from.

### Updating, going back and removing

A [new version](https://github.com/LeoBernazzoli/co-op/releases) changes nothing until you ask for it. Update the relay first, then people in any order: the [README](../README.md#update-or-remove-it) has the commands for the relay and for Claude Code.

**If the relay runs in a container:** use the commands in [The relay in a container](#the-relay-in-a-container) instead of the service command from the README.

- **Codex:** quit it, then `codex plugin marketplace upgrade coop && codex plugin add coop@coop`. Start it again and trust the hooks once more in `/hooks`.
- **The other agents:** their [sections](#which-agent-does-what) say how to update and how to remove co-op.
- **Your `coop` script is from before 2.0.** Replace it with the one in your agent's setup prompt, which also tells co-op which agent you use.
- **A relay with one team token, from before 1.4,** goes on working. Stop it and start it again as you did the first time, or [invite everyone](#inviting-and-removing-people) and drop the token.

**To go back to an older version in Claude Code**, keep your invite at hand: the first of these commands deletes it, and your other options with it.

```bash
claude plugin marketplace remove coop
claude plugin marketplace add LeoBernazzoli/co-op#v1.6.0
claude plugin install coop@coop --config share_code=true
```

Leave out `--config share_code=true` if you do not share your code. Then run `/plugin configure coop@coop`. You stay on that version until you remove the marketplace and add `LeoBernazzoli/co-op` again.

#### To switch it off for a while, or in one repository

- **For a while, in one checkout:** ask your agent for `coop stop`. From then on the sessions open there hear nothing of co-op, and the checkout shares nothing; what it was changing stays on the board for 12 hours, as of someone offline. The next session started or resumed there switches it on again, and so does any other `coop` command. A `/clear` in one that is open does not. Each worktree is a checkout of its own. (In Antigravity, a new conversation switches it on again, as a new session does in the other agents; a further prompt in one that was open does not.)
- **In one repository, in Claude Code:** do the same, then run `claude plugin disable coop@coop --scope local` in that clone and start a new session. To undo it, the same with `enable`.
- **For longer, with another agent:** remove it as [Removing it, and what it leaves](#removing-it-and-what-it-leaves) and [its section](#which-agent-does-what) say.

Without `coop stop`, co-op's background process goes on for up to 30 minutes after the last call. Until then it shares what you change, as before.

#### Removing it, and what it leaves

Two things come first. A branch that is [built on a teammate's work](#once-your-branch-is-built-on-his) still needs `coop restack` for its merge. And ask your agent for `coop stop` in each clone it is open in, or co-op [goes on for a while](#to-switch-it-off-for-a-while-or-in-one-repository). Then:

- **Claude Code:** the [README](../README.md#update-or-remove-it) has the two commands, which delete your invite and your options too. Left are `~/.claude/plugins/cache/coop`, which you can delete once no session is open, `"Bash(coop:*)"` and `"PowerShell(coop:*)"` in `.claude/settings.json`, and the [`coop` script](#coop-in-your-own-terminal) if you made one.
- **Codex:** remove it with `codex plugin remove coop@coop && codex plugin marketplace remove coop`. Then delete the `coop` script, `~/.coop/config.json` and `.codex/rules/coop.rules`.
- **The other agents:** as [their sections](#which-agent-does-what) say. Then delete what the setup prompt made: the `coop` script, the rule for `coop` in the agent's settings, and `~/.coop/config.json` once no agent needs it.
- **Each clone**, and each of its worktrees, once your branches are merged. This deletes co-op's [own files](#what-co-op-keeps-in-a-checkout) and refs there, and nothing of yours:

  ```bash
  rm -rf "$(git rev-parse --git-path coop)"
  git for-each-ref --format='delete %(refname)' refs/coop/ | git update-ref --stdin
  ```

  In PowerShell on Windows:

  ```powershell
  Remove-Item -LiteralPath (git rev-parse --git-path coop) -Recurse -Force
  git for-each-ref --format='%(refname)' refs/coop/ | ForEach-Object { git update-ref -d $_ }
  ```

- **The repository**, when the whole team stops: `.coop.json`, if you made one.
- **The relay's machine:** run `node ~/.coop/coop-server.cjs uninstall`, then delete `~/co-op-relay` and `~/.coop`, which holds your own `config.json` too. On Linux, `loginctl disable-linger` if no other service of yours needs it. On Windows, [remove the task](#on-each-system) instead of `uninstall`.

### Versions that work together

A team does not have to update on one day. **Update the relay first**, then people in any order. An older relay leaves out what it does not know, for everyone; `coop status` then has an `update:` line.

- **Any 1.3 or later and any 2.x work together**, plugins and relay, in any mix. What only the newer one knows is left out.
- **Up to 1.5, a relay or a plugin passes on only 40 of the files that a branch took from a teammate's.** With more of them, merge the teammate's branch first, as `coop adopt` says, until all are updated.
- **1.3 does not take the relay's address from an invite.** Set `server_url` as well, or update.
- **1.2 and earlier may be on another board.** 1.3 changed how a board is named for addresses with capital letters or ssh aliases, and for Azure DevOps or Bitbucket Server. [Forks](#working-from-forks) that the project lists are on its board from 1.4.1 on.
- **In 2.x two things never change.** One is the protocol number: a relay refuses a checkout with another one. The other is how a board gets its name from the repository's address: with two names, two people sit on two boards. One kind of address is an exception: up to 2.0.9, a repository of a group named `scm` on GitLab, such as `gitlab.com/scm/team/repo`, or of an organization named `scm` on Azure DevOps, such as `dev.azure.com/scm/web/_git/shop`, shared the board of another repository. After the update it has its own. Such a team updates on one day, and with invites whoever runs the relay opens the repository again with `coop-server allow`.
- **On one machine, update every agent together and restart them**: the agents in one checkout share its background process. In a session still open on 1.4.1 or older, `coop restack` changes nothing and says to start a new one. The first session on 1.5 or later does not take over a plan or task list saved by 1.4.1 or older: teammates see them again when your agent writes new ones. One on 2.0.3 or later keeps the tasks of a plan saved by 2.0.2 or older, not its title, text and planned files. A task list begun on 1.5 or 1.6 goes on, but those versions did not save which task is which: if one was deleted from it, or two sessions had a list, teammates may see the wrong task as done.

### Trying it alone

`node scripts/demo.mjs`, in a clone of this repository after `npm install`, shows in one terminal what co-op does when two people change the same line. It needs no agent and no account. The two edits are scripted; git, the relay, the daemons, the hook and what they print are real. It works in a temporary folder, does not use your settings of git or co-op, and deletes the folder at the end, also after Ctrl-C.

To play the two people yourself on one machine, run `node scripts/live-world.mjs` in a clone of this repository, once it is built ([the commands](../README.md#try-it-alone)). It creates a small repository with two clones (`alice` and `bob`) and a relay, and prints:

- a command to start Claude Code in each
- a prompt to paste into each
- how to merge the two

Leave it running. Ctrl-C stops the relay and the clones' daemons, and deletes the repository and its clones. The `co-op` folder you cloned stays: delete it yourself.

Each command starts a real Claude Code session on your account. They set variables the way `sh` does, and on Windows the script prints them for PowerShell instead: paste them there, not into `cmd`.

The commands that start Claude Code use the plugin of the clone you ran the script in, through `--plugin-dir`. Their settings come from environment variables, which win over an installed plugin's options.

#### To try it without installing anything

If you have a team token, export `COOP_SERVER='ws://<relay-host>:7667'` and `COOP_USER='<your-name>'` first.

Start Claude Code with the plugin for one session (it replaces an installed copy for that session):

```bash
export COOP_TOKEN='<your invite>'
claude --plugin-dir /path/to/co-op/plugin
```

In PowerShell the first line is `$env:COOP_TOKEN = '<your invite>'`, and the same for the others.

## Commands

co-op's messages point your agent to the command it needs. The easy way to run one yourself is to ask your agent for it.

```
coop who [--json]                  who is working where, and the order to merge branches in that are built on one another
coop plan [user] [--full]          what the others intend to do; <user>:<branch> when that person has several checkouts
coop graph <file|file#Symbol|Symbol> [--json]   a declaration: what it uses, what uses it, who is on it or next to it
coop decisions [file|file#Symbol|Symbol] [--json]   choices already made about that code; with no name, the 20 newest of all
coop show <file|file#Symbol> [--from user] [--diff] [--all]   a teammate's unmerged version, if they share it; --all: a long one whole
coop merge-check [file] [--from user] [--exit-code] [--json]  a trial merge of your changed files with theirs: each conflict, both sides (--exit-code: 0 merges, 1 conflict, 2 not known)
coop adopt <file>... --from <user> [--no-deps] [--json] build on their unmerged version of those files (and the files of theirs they need, in TypeScript, JavaScript, Python, Go, Java, C# and Rust; --no-deps: without those)
coop adopt --all --from <user> [--json] build on their unmerged version of the files they changed
    --from <user>:<branch>         the same commands, when that person has several checkouts
coop adopt --drop <file>... | --drop --all [--json]   stop treating a file as theirs
coop diff [--stat]                 what this branch changes, without the teammate's work it is built on
coop stack [--json]                what this branch is built on, and whose branch is built on it
coop restack [--onto <ref>] [--landed [<user>]] [--json] once the other branch is on main: merge main in, on top of what was shared
coop decide <file|file#Symbol|Symbol> <text>   record one, for whoever works on that code next
coop decisions forget <id> [--json] withdraw one that no longer holds
coop msg send <user|"@all"> <text> [--about <file>]
coop msg inbox
coop view [--open|--no-open]       a live page for people: the picture of all of the above
coop status
coop stop                          switch co-op off in this checkout, until the next session starts there or the next coop command
coop version
```

An option the command does not have, or one without its value, is an error, and nothing is done. `--help` after any command prints the list and does nothing else. In `coop decide` and `coop msg send`, what comes after the name is the text, words with a dash included, apart from `--about <file>`.

`--json` prints the result as JSON, for a script. Its fields may change with a new version. `coop decisions`, `coop merge-check`, `coop adopt` and `coop restack` end with 1 when they fail, with `--json` too.

#### Naming a file or a person

- **A file** is named by its path from the root of the repository, as co-op prints it, or by its absolute path.
- **In a subfolder**, `./file` and `../file` are from there. So is a path that the root does not have and that folder does. A path that both have is the root's, so that a command co-op prints does the same from any folder.
- **A person:** `--from bob` and `--from=bob` are the same.
- **A branch name** is shown with a dash for every sign other than letters, digits and `_ . / @ + # -`. `--from` takes that form and the real one.
- **A path that cannot be quoted for every shell** is not written into a command. The command then says `<file>`, and the message names the path.
- **On Windows**, a path with a `$`, a backtick or a `!` is written for PowerShell and Git Bash. In `cmd.exe`, put it in double quotes.

#### `coop` in your own terminal

When co-op comes with Claude Code, your own terminal does not have `coop`. To add it, make an executable file named `coop` in a folder on your `PATH`, with these two lines (for the other agents, see [their sections](#which-agent-does-what)):

```sh
#!/bin/sh
exec "$(ls -td ~/.claude/plugins/cache/coop/coop/*/bin/coop | head -n 1)" "$@"
```

Use it while a session is open in that checkout. A terminal does not have the plugin's settings, so on its own it says `no relay configured`.

#### Notes to a teammate

Send a note with `coop msg send`; nobody waits for the answer. The note arrives at the other agent's next tool call, or when its next session starts if this one is over. Until that agent connects, the note waits. On a relay where people were [invited](#inviting-and-removing-people), a note to a name that was never invited to this repository is refused, and the sender is told so.

A note goes to a person: every checkout of theirs gets it. One sent to `alice:feat/export` starts with `(for feat/export)`, and arrives also when none of them is on that branch any more.

A checkout may send 12 notes per hour: the board is meant to be read before anyone is asked. A note or a [decision](#decisions) has at most 600 characters. A longer one is refused, not cut.

## Settings

In Claude Code, set the plugin options with `/plugin configure coop@coop`. For an agent without plugin options, the names in the column "Plugin option" go in [`~/.coop/config.json`](#the-file-coopconfigjson). Each setting in the table can also be given as an environment variable. The variable must be in the environment your agent starts with: that is what its hooks get.

Settings are read when a session starts: [after a change](#when-you-change-a-setting), start a new one in each worktree you use.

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

#### The file `~/.coop/config.json`

An agent without plugin options has its settings in this file, which you make. Your invite is all it needs: `{ "team_token": "<your invite>" }`. You can add `share_code` and `adopt`, and with a team token `server_url` and `display_name`, as in the table above. The file can also hold a single setting: `{ "share_prompt": false }`.

- **It counts for the relay it names and no other.** Its secret is not sent to the address in a repository's `.coop.json`, nor to one in `COOP_SERVER`.
- **What it switches off counts for every relay:** `share_prompt`, `share_plan`, `share_code` or `adopt` set to `false`.
- **The secret is there in plain text**, and an agent that can read your files can read it. Keep the file readable by you alone (`chmod 600`).

#### When you change a setting

Start a new session. It also replaces a **daemon**, co-op's background process in a checkout, that still runs with other settings, such as an older server URL or no token yet.

- **Several sessions are open in the same checkout.** They share its daemon. It has the settings of the session that started, or was cleared with `/clear`, last. A compaction does not count. An agent without a relay of its own [can only switch sharing off](#an-agent-without-a-relay-in-its-own-settings).
- **You run a `coop` command from a shell.** The plugin options reach only co-op's hooks, not your shell. The command never replaces a running daemon of the same or a newer version. If a session still runs an older one, and your shell has no invite, the command says so and changes nothing. If none runs, it starts one with the shell's settings, which the next hook of a session replaces.

#### Which setting counts

The environment wins over the plugin options, those over `~/.coop/config.json`, and that file over the repository's `.coop.json`. One exception: `"adopt": false` in `.coop.json` always counts.

- **One of the two files is not valid JSON.** co-op cannot tell what it switches off. So everything it can switch off is off, until the file is fixed and a new session applies it. For `.coop.json` that is `coop adopt`. For your own file it is also the sharing of prompts, plans and code, unless the environment or a plugin option sets them.
- **A setting in one of the files does not count.** `coop status` has a `setting:` line that says which and why, and co-op tells you once per session.

#### Settings of a checkout, not of a session

Plans, code sharing and `coop adopt` belong to the checkout. They follow the settings of its background process, which all its sessions use. Prompts do too, but a session with `COOP_SHARE_PROMPT=false` in its environment never sends its own to that process.

To have any of these off for every agent, write it in `~/.coop/config.json`, and set neither its variable nor its plugin option.

#### An agent without a relay in its own settings

An agent other than Claude Code and Codex may have no invite or token in its own settings. It then uses the background process it finds, for example the one Claude Code started. When its session starts, `~/.coop/config.json` and `.coop.json` are read again.

- **What they switch off at that moment** is off for every session in the checkout. `coop status` names it in a `setting:` line.
- **The team's `.coop.json` switched code sharing on.** A branch without that file switches it off.
- **Prompts and plans that are switched off** leave the board. Those written while they are off are not shared later either.
- **To switch it on again**, correct the file and run `coop stop`. Then start a new session of an agent that has the relay in its settings.

#### The relay's address in the settings

With a whole invite you set no address: the invite holds it. When you do set one, write it with its `ws://` or `wss://`: without it co-op does not connect, and says so.

- **You reach the relay at another address**, for example through a tunnel. Give that one as the relay address, and only what follows the `#` as the invite. The secret of a whole invite goes to the address in it, also when another one is given in the settings or in `.coop.json`. When your own settings give another one, `coop status` and the first message of a session name both, and say which one is used.
- **You pasted an invite as the address.** It is refused: an address is shown and is not kept secret. `coop status` then says where it goes, without showing it.
- **An invite is in a repository's `.coop.json`.** Everyone with the repository has seen it, so the person it was for has to be removed and invited again.

The address can also be committed as `.coop.json` (`{ "server": "ws://..." }`) at the root of your repository. But anyone can write that file in a repository you clone. So co-op sends nothing to an address that only `.coop.json` gives: no token, prompt, path or code.

co-op tells you when it holds back like this. Each person who knows the address to be their team's then sets it in their own settings. Only a relay without a token on your own machine (`localhost`, `127.0.0.1`) is used from there as it is.

## What an agent is told, in detail

[The table](#what-an-agent-is-told-and-when) has the common cases, and is enough to start with. Look here when a message makes you wonder.

#### When a session starts

The block names up to three teammates, each with the branch, up to four changed files and their task in their words. It is given as information from their side.

First come those who changed a file that this branch changed too and with whom no [trial merge](#when-an-edit-is-stopped) can be made. Then come the others who share a file with it, then who is online.

- **When it comes:** at the first prompt. If the session started that very moment and the board had not arrived, at the first tool call. At a later prompt it names only who was given another task since: it may be the one you are giving.
- **Its own branch changes one of those files too**, and the teammate is offline or does not share code. No [trial merge](#when-an-edit-is-stopped) can be made then. The block says so, for the agent to repeat in its final answer.
- **Work that is on `main` and in this branch by now** is not named, also while its author has not fetched yet. co-op knows it by its commits, in the last 500 of `main`. After a squash only its author's checkout can tell, so of someone offline the block says what was unmerged "when they went offline".

#### When an edit is stopped

The same edit sent again passes, and the other side is told: by its own trial merge when this checkout shares its code and the two do not merge, else that the file may conflict. An edit moved to another declaration passes too, and nobody is told.

- **The teammate shares their code.** co-op first makes a **trial merge**: it takes the file as it would be after the edit, merges it with their version, and writes nothing. It stops the edit only if that would add a merge conflict, and shows their lines. When these are not the teammate's own but those of a newer `main` that this branch does not have, the stop says to merge `main` first instead, and to run `git fetch` before that when your clone does not have it either.
- **Both rewrite the same lines**, so that no placement of the edit merges. The stop says to [build on their version](#building-on-a-teammates-unmerged-work) instead: `coop adopt --all` brings the files they changed into this checkout, merged with its own changes. It says this in full once per teammate, and not at all when a conflict of that file is marked as `main`'s: it cannot be taken then.
- **Others are changing the same code.** The stop names them too. Where they share code, it says whether the edit fails to merge with theirs.
- **A plan** is stopped once, when it is presented, if its overlaps could not be told as it was written.

#### When a file stops merging later

A file can stop merging with a teammate's version after the edit, by a change on either side. The agent is told, and told again when it merges once more: see [Trials after the edit](#trials-after-the-edit).

- **A session that starts after that** hears of the conflict too, for as long as it stands. When you go back and forth between two of your branches that both conflict, a session hears of it once on each, until your file or the teammate's version changes. While the teammate is offline nothing can be tried again, so it counts until the file changes here.
- **It stops merging with several teammates' versions**, or several of them deleted it. When one message gives the way out for more than one of them, a line after the notes names the one to build on, as a rule who changed it last, since the file can be [built on one of them](#building-on-several-teammates) only.
- **The teammate's checkout no longer has the changes that conflicted.** The agent is told once, with the name of their branch. The conflict is gone, unless the changes went to `main` or are only put aside: committed on a branch, as after a `git worktree remove`, or in a stash while they run the tests without them. The board does not tell these apart.
- **That conflict is not with your change.** The file is built on one teammate's version, and that version conflicts with another teammate's, or with what the first one does on another branch. The message says so, and tells the agent to leave those lines alone. The same goes for lines that this branch has from a newer `main` and that a teammate on an older one changed too. That conflict is theirs to solve, when they merge `main`, and the agent is not kept from finishing for it. If the file has a conflict of the agent's own too, the message marks the place that is `main`'s or of the version it took. co-op asks git: a conflict that would be gone once the teammate had merged `main` and kept their own lines is not the agent's. Where the place of one is not sure, beside one of the agent's own, it counts as the agent's: for example where `main` only took lines out.
- **Her branch starts from a commit of `main` that your clone does not have**, and yours has committed something in the file or gave it to a teammate. That change may be on `main` already, and conflict only for this. The conflict is told in full all the same, and the message first says to run `git fetch`. After it the file is tried again by itself. A fetch that does not bring that commit is not asked for again: count the conflict as real.

#### When the merge is clean and does not build

With a teammate who shares their code, co-op also looks for code that git would merge and that would not build:

- it uses something that a file no longer has in their unmerged version: a name it imports or the file itself, a field of an imported type, or in Python a parameter given by name;
- it leaves out a parameter, or a prop of a component, that their version now requires.

As it writes or edits such code, the agent is told which names, and in which file of theirs. It is told that the merge will not build, and the way out (`coop adopt --all`). When this is said, and to whom: [When the warning comes](#when-the-warning-comes).

#### When the agent is about to finish

co-op can only speak to an agent at a tool call. An agent that has made its last one would not hear that the other side has since moved. So the files both sides changed are tried once more when it is about to finish. The agent is kept from finishing, once for each of these:

- a file stopped merging, and not only because `main` and the teammate's version conflict: that is theirs to solve, when they merge `main`;
- a conflict that it was told [to leave to the teammate](#trials-after-the-edit) is still there, and it can build on the teammate's version;
- a teammate's note arrived in the meantime;
- the agent of a teammate who shares no code went ahead with an overlapping edit;
- its code still uses [names that a teammate's version removed](#when-the-warning-comes), and that version can be built on. The agent is held for this even if it was told of the names earlier;
- a teammate's unmerged work does not fit its own, as described next.

Good news does not hold the agent, and waits for the next step. In all, a session is held three times at most for each prompt, and never when the relay is down.

**When a teammate's work does not fit.** When its branch is built on a teammate's, theirs is merged first, so only this agent can still make the two fit. It is kept from finishing, once per teammate and once more each time it has taken their newer version since, while some of their unmerged work does not fit its own:

1. a file it deleted or moved, and they changed;
2. a file where a change of its own does not merge with their version as it is now;
3. files of theirs that use names its own version removed;
4. files of theirs that use a function or a component without a parameter or a prop that its own version now requires.

It is told the files, what is wrong with each, and the way out. That is to run `coop adopt --all`, then make their changes in the place where that code is now. Their changes belong in its version too, so it is told not to leave this to its user or for after their merge.

- **Neither branch is built on the other.** Cases 3 and 4 count too, once the teammate has changed no file for a minute. Their agent may be done, and then only this one can still fix it. Until then, their agent is told.
- **The teammate [deleted or moved a file](#a-teammate-deleted-or-moved-the-file-you-are-changing) that this agent changed.** This counts also when neither branch is built on the other, and then once per file. It counts as long as their work can be taken, finished or not, also if the agent was told before.
- **It deleted a file they are changing.** The note that says so gives the same way out, whether its branch is built on theirs yet or not, unless it [leaves the file to the teammate](#you-deleted-or-moved-a-file-he-is-changing).
- **Several teammates have a version of the same file that does not fit.** The way out is given for one of them, as a rule who changed it last, since the file can be [built on one of them](#building-on-several-teammates). One sentence names the others, at most four and how many more, once and without the command: the agent keeps what their versions use as well, or tells its user which branch has to follow. If the agent deleted the file, the way out is given for all: it can take what each of them changed. Nothing is said of others who deleted a file that the one named deleted too, or added the same test: what is left there is between their branches.
- **The teammate it is built on added a test** that is not here and uses a declaration changed here. git merges the two, but the test can still fail. The agent is kept once per teammate, and told at most three of those files and three of the files each uses. The way out: run `coop adopt --all`, then run the tests and make both fit.

#### When a note or a decision arrives

A note is information and not an instruction. The agent finishes its own user's task and says at the end what it chose.

- **More than five notes waited.** The agent gets the newest five, those to its own user before those to everyone, and how many more there are (`coop msg inbox`). Of more than ten in five minutes it gets the number only.
- **Many decisions apply to one file.** The agent is told three at a time and nine in all, then only that there are more (`coop decisions <path>`).
- **The first decision of a session** comes with [what to do](#decisions) when a change goes against one.

#### When a pushed branch waits for its review

Your teammate pushes a branch, opens a pull request and starts the next one. The first branch is on nobody's board any more, but your clone has it after a `git fetch`. After an edit, co-op tries the file against such branches, the way `git merge` would, and tells the agent of a conflict. It never stops an edit for one. It works without code sharing, without the relay, and for teammates who do not use co-op.

co-op looks at the remote branches your clone has (`refs/remotes/origin/`, or `upstream/` in a [fork that is on the project's board](#working-from-forks)). It never fetches: what was pushed after your last `git fetch` is not seen. A branch that was closed, replaced by another or reverted on `main` still counts, until `git fetch --prune` takes it out of your clone or it is 14 days old. A branch counts when:

- its last commit is at most 14 days old, it changed at most 5,000 files, and it is among the first 50, counted from the newest of each author;
- it is not yours: your clone has no branch of that name, your branch does not have its commits, and nothing on it that `main` does not have was committed under your `user.email`;
- it is not one that GitHub's merge queue made to test a pull request (`gh-readonly-queue/`);
- no teammate who is online is on it, and your branch has no files taken from it: then the board tells more;
- if both it and `main` have changed a file since it left `main`, it merges with `main` without a conflict and no part of it is on `main` already.

**The pull request of a fork** is a branch of the fork, so a clone of the project does not have it and nothing is told. On GitHub, `git config --add remote.origin.fetch '+refs/pull/*/head:refs/remotes/origin/pr/*'` makes `git fetch` bring every pull request, as `origin/pr/<number>` (in a fork on the project's board: `remote.upstream.fetch` and `upstream/pr/*`). `git fetch --prune` does not take out the closed ones: they count until they are 14 days old.

When in doubt co-op says nothing. So these conflicts are not told:

- one in a file that either side moved, added or deleted, that your branch took from a teammate, or that a shell command changed;
- a second one in the same file and session, also when it is with another branch;
- one with a branch that yours is built on, once yours has merged a newer `main`;
- one with a branch on top of another that was squashed into `main`, until it is rebased or has merged `main`;
- one with a branch after the first four, in that order, that changed the file, or in a fifth file of one edit;
- any while a merge is under way, in a partial clone, where git would download what it needs to compare, and with git older than 2.38.

#### Many teammates at once

- **More than four are changing one file.** A message names four of them, those an agent can act on first, and says how many more there are.
- **Edits in such a file** are tried against four teammates' versions at a time. Every minute it is the turn of whoever changed it last and of the three others who waited longest, for as long as someone's changes are untried. `coop merge-check` tries them all at once.
- **More than four plan to change files the agent has unmerged changes in.** It is told of the latest four and how many more there are.
- **The hourly limit.** A checkout may ask for teammates' versions 3,000 times an hour, more than a team of five needs. If it reaches that, the agent is told that its edits are not all being tried.
- **Subagents.** In Claude Code a subagent counts as part of the session that started it, one line on the board. Each has a context of its own, so it is stopped and told for itself. Neither the session nor its subagents are told of its own plan when they carry it out in another worktree. The plan a subagent wrote in its own worktree is told to the others. Teammates' notes go to the session.

#### When a call has to wait

A call that has to start the daemon waits for the relay's first answer. An edit waits half a second at most. A `coop` command, `coop adopt` too, waits three seconds at most. Neither waits when there is no relay or it cannot be reached. A daemon that does not answer has five seconds before another takes its place. What a call did not wait for is told with the next one, as it is then.

To know what an edit uses, co-op has to read your code. Soon after a start an edit waits for that too, when a teammate has changes or the team has decisions: 1.2 seconds at most, the wait for the relay included. The edited file, the files it imports and those with a change or a decision are read first. Reading all of it took 7 seconds with 7,900 files on a Mac. Until then an edit is told nothing about a name that comes through more than one index file, and in Java and C# about any name it uses. What no longer builds is told at the end of the turn, once all is read.

At each prompt co-op looks at your files again first. A branch you switched to or a stash you made in your own terminal then counts for the edits that follow. This took 20 to 60 ms with 5,000 files, more the first time in a new clone or worktree, and waits 1.2 seconds at most. What you do there while the agent works on a prompt is seen after the agent's next edit or command, or within 20 seconds.

## Unmerged code on request

With **code sharing** on in your checkout, teammates' agents can read your version of the files you changed. Before one of them edits such a file, co-op [tries the merge](#trial-merges) with your version. Without it, their agents are told that you are changing a function, not what you wrote, and can only guess where the merge will break.

Code sharing is the one thing in co-op that sends source code, so it is off until you switch it on:

- **For yourself:** `COOP_SHARE_CODE=true` or the plugin option `share_code` ([Settings](#settings)).
- **As the team's default:** `"shareCode": true` in the `.coop.json` on the main branch. It counts for who has set the relay in their own settings, by an invite or its address, once their branch has that file too. On a branch that is not merged it switches nothing on, and each developer's own setting still wins.

`coop who` shows who shares, `coop status` whether you do.

#### What a sharing checkout gives

It gives files only on request, to a checkout on the same [board](#how-it-works). They go through the relay, which passes the text on and stores none of it. Every file it gives is written to that checkout's own log (`git rev-parse --git-path coop/daemon.log` says where it is), with the name of who got it.

It gives only files it has changed against `main`, as they are on disk at that moment. It never gives:

- the rest of the repository;
- a file over 200 KB, unless it is a lock file (up to 8 MB) or one its agent has edited or taken from a teammate (up to 1 MB; a deletion does not count, nor an edit that was stopped, refused or failed): of these, only the lines changed since a commit of `main` that both checkouts have, or a declaration asked for by its name, whole, when it is at most 200 KB;
- a binary file or one that is not UTF-8;
- a symbolic link or anything behind a linked folder;
- a file with merge conflicts not resolved yet;
- a file that you [told git to leave alone](#what-leaves-your-machine);
- a file [whose name says it holds secrets](#files-whose-name-says-they-hold-secrets);
- a file [that a git filter keeps in another form](#files-that-a-git-filter-keeps-in-another-form).

If you took a file out of git and ignore it, teammates get it as deleted, whatever is on your disk.

#### Files whose name says they hold secrets

co-op never sends a file whose name, in capitals or not, is one of those below. It looks only at the path, never at what is in the file. A password written in `config/app.yaml` or in a source file is sent with it.

- environment files: `.env*` (`.env.example` too), `*.env`, `*.env.*`, `.dev.vars*` (Cloudflare), `local.settings.json` (Azure Functions);
- keys and certificates: `*.pem`, `*.key`, `*.p8`, `*.p12`, `*.pfx`, `*.ppk`, `*.jks`, `*.keystore`, `id_rsa*`, `id_dsa*`, `id_ecdsa*` and `id_ed25519*` but not their `.pub`, JSON files named for a service account (`serviceAccountKey.json`, `*firebase-adminsdk*.json`), `rootkey.csv` (AWS), and the passwords of an Android signing key, `key.properties` and `keystore.properties`;
- logins of tools: `.npmrc`, `.yarnrc.yml`, `.pypirc`, `.netrc`, `_netrc`, `.pgpass`, `pgpass.conf`, `.htpasswd`, `.dockercfg`, `.dockerconfigjson`, `.docker/config.json`, `.aws/config`, `.kube/config`, `*kubeconfig*`, `kaggle.json`, `wp-config.php` (WordPress), `*.publishsettings` (Azure), `sftp-config.json` and `.vscode/sftp.json` (SFTP in Sublime Text and VS Code), and `auth.json` (Composer) only at the top of the repository;
- Terraform's values and state: `*.tfvars*`, `*.tfstate*`;
- `password.*`, `passwords.*`, `*-passwords.*`;
- any file with `secret` or `credential` in its own name, and any file in a folder with one of them in its name (`secrets/prod.yaml`, `config/credentials/prod.yml`).

Source code (`.ts`, `.py`, `.go`, `.html`, `.css`, `.tf` and so on) is held back only when its own name has `secret`, `credential`, `.tfvars` or `.tfstate` in it, starts with `.env` or `.dev.vars`, or is `wp-config.php`. `src/secrets.ts` is held back. `src/credentials/index.ts`, `src/passwords.ts` and `src/prod.env.ts` are not.

#### Files that a git filter keeps in another form

A `filter` in `.gitattributes` makes git store something else than what is on disk: encrypted (git-crypt), a pointer (Git LFS), or without the values it takes out. co-op never sends the text of a file that has one, nor the names of the declarations in it. A plan file that has one is not shared either. A teammate sees the path, and gets the change with `main`.

- **The attribute decides.** co-op does not run the filter to see what it does, so a file that it would leave as it is (a notebook without output, under nbstripout) is not sent either. Line ends (`autocrlf`, `eol`) and encodings are no filter.
- **On a branch from before the filter's line in `.gitattributes`** git sees no filter, stores the file as it is on disk, and co-op counts it as an ordinary file. Merge `main` there first.
- **When you set a filter for a file that is already on the board,** co-op stops sending its text from that moment. The names go when other declarations in it change, or when co-op's background process starts again.
- **While git writes the files**, as at a switch of branch, your board stays as it was, and versions wait until it is done, a minute at most. A commit that waits for its message or its hooks holds back nothing.
- **What an agent or a person types** is not such a file: a prompt, a task list, a note or a decision goes out as written, also when it quotes one.
- **The checkout that has the file decides**, so each teammate needs a co-op that does this.

#### Reading a teammate's version

- `coop show src/Toolbar.tsx --from alice` prints her file;
- `coop show src/Toolbar.tsx#Toolbar` prints one declaration;
- `--diff` prints what she changed.

Of a file she deleted or moved, it names the file of the same name on her branch, when there is exactly one, with the command that shows it. That is a hint, by the name alone. Otherwise it says to look in `coop who`, which lists the files she changed.

The text is printed as her code, as data. The notes that tell an agent someone is on a file carry the command, except for a file [whose name says it holds secrets](#files-whose-name-says-they-hold-secrets).

**When alice works in two checkouts at once**, the notices and their `--from` commands name the one they mean: `alice:feat/export`. `coop show`, `coop adopt`, `coop merge-check` and `coop msg send` take that form. If both changed what is asked for, `coop show` and `coop adopt` refuse `--from alice` alone, with the forms to choose from. `coop merge-check` tries both.

#### Trial merges

Say alice shares her code, and your agent is about to edit a file she is changing. co-op works out the file as it would be after the edit. Then it runs `git merge-file` on it against her version and the commit both started from.

- **The edit would add a conflict.** It is stopped, with her lines at that place.
- **It would not.** It goes through, even in the very declaration she is changing. Without her code, co-op [stops an edit](#when-an-edit-is-stopped) because someone was there in the last 15 minutes. With it, co-op goes by what git would say.

Two changes to a file merge only when they are identical or at least one unchanged line apart. That gives an agent two ways out, and the messages say so: move its change off her lines, or copy her lines exactly where it needs the same thing.

When both changes need the same line (two new parameters in a one-line signature), no placement merges. co-op says so before the merge instead of after, and names the way out: [build one change on top of the other](#building-on-a-teammates-unmerged-work).

A stop is still never a lock: the same edit sent again goes through and she is told. Only when your agent asked for her version with `coop adopt` first, and she had no change left to take, is the edit tried afresh. After three stops on one file and one teammate, edits there are no longer stopped. She is told of them. Your agent hears of it again only if the file then conflicts in more places: `coop merge-check` shows what conflicts.

#### Trials after the edit

co-op tries the merge again after every change, on either side, made by any means. An agent is told when its file stops merging with hers and where, when it conflicts in more places, when either of them deletes it or puts it back while it conflicts, and when it merges again.

- **To look for yourself**, run `coop merge-check` at any time. It shows both sides of each conflict, and marks the lines that are not your change but `main`'s (`main's`) or of a version you took (`carol's, as you took it`). Of a file that one of you deleted or moved it waits longer than a note does for git to tell whether the change is carried over, and says "not tried" when git still has not. It says so too of a teammate who changed the same file and shares no code, or went offline in the last 12 hours. An offline checkout that is on no branch, as a finished CI run leaves it, is not counted. With `--exit-code` (for scripts and hooks, also with `--json`), it ends with `0` when your changes merge with those of everyone on the board who changed the same files (or nobody did), `1` when a change of yours conflicts (`main's` and `as you took it` do not count), and `2` when that is not known (the relay is not connected, a file was not tried, or something else went wrong). In CI, check out the whole history (`fetch-depth: 0`): in a shallow clone the commits it came with do not count as your change, and the answer is `0`. As a git hook:

  ```sh
  #!/bin/sh
  # .git/hooks/pre-push: a conflict stops the push, and a relay that is away does not
  coop merge-check --exit-code
  [ $? -ne 1 ]
  ```
- **Part of your branch is on `main` already, squashed or rebased, you went on on the same branch, and she changed that part since.** The two changes fit, but git conflicts once her branch is on `main` and yours has not merged `main` before that. No edit is stopped for it. The note at the edit and `coop merge-check` say that the file merges "once you have merged main", with the command. Your agent is told of it once, also when she makes her change later. On her side they say "once they have merged main": there is nothing for her to do.
- **A shell command wrote, moved or deleted the file** (`cat > file`, `sed -i`, a script). Nothing stops it before. If the file then conflicts with hers, the answer to that same command says so, as after an edit. When that takes longer than 1.2 seconds, or the command changed more than twelve files that teammates change too, it is told after a later call. With a teammate who shares no code nothing can be tried: your agent is told that both are changing the same code, for at most four files at a time, and so is theirs.
- **Both wrote the same lines, and both are still at work.** One of the two is told to build on the other's version. The other one is told to leave its change as it is and go on, and to build on hers only if the conflict is still there when the rest of its task is done. Which of two checkouts goes on is always the same. Someone who changed no file for a minute does not count as at work.
- **Many files stop merging, or merge again, at once**, for example after two formatters ran over the repository. The agent is told of a few one by one, and of the others how many there are, by teammate, with the names of the first four that stop merging.

#### The trial at the end of a turn

The files both sides changed are tried once more when an agent is about to finish. It is kept from finishing, once, when one of them stopped merging, and in a few cases more: [When the agent is about to finish](#when-the-agent-is-about-to-finish).

#### Limits of a trial merge

- **It is a textual merge**, the one git does. Two changes can merge and still break each other. co-op catches only [some of these cases](#a-merge-that-is-clean-and-does-not-build). Examples are a name that one side removed or renamed, a parameter or a prop that is now required, and the same name added twice.
- **It is between working trees**, including what is not committed yet. If her branch left `main` at a commit your clone has not fetched, your own base is used. Commits of yours that are on that `main` with a merge commit, or as they were, do not count as your change: her checkout says which. After a squash or a rebase git does not know them there, and co-op may report a conflict that a fetch would dissolve, and [says so](#when-a-file-stops-merging-later). It may also when her co-op, or the relay, is 2.0.5 or older. A fetch does not always bring that commit, for example in a shallow clone or after a force-push to `main`: then count the conflict as real.
- **Only while her checkout is online**, because the relay keeps no code. It goes offline when her computer sleeps, and 30 minutes after the last tool call, prompt or `coop` command in it. An edit that would clash with her unfinished work is then not stopped. For 12 more hours your agent gets one line that names her when it edits a file she changed.
- **Only the branch a checkout is on counts.** Your teammate opens a pull request and starts the next branch: the first one is no longer on the board. A conflict with it is told [from what your clone has fetched](#when-a-pushed-branch-waits-for-its-review), after the edit, and it cannot be taken with `coop adopt`.
- **`main` moved a file after one of you branched.** The file has two names then. To git it is one file, but no trial compares the two versions, and no edit is stopped for it. Once your clone has fetched that `main`, your agent is told on the older branch, one time and after the edit, when a teammate changed the file under its new name, and that it has to merge `main` first. If your versions were in conflict and the teammate then merged that `main`, your agent hears this instead of "no longer has the changes"; while your clone has not fetched it, it still hears the latter. A teammate who moved the file on their own branch too is not named here before that branch has merged `main`: the two versions are tried. The agent on the newer `main` is not told. In a partial clone this is said only of a file that `main` moved without changing it, and with `--filter=tree:0` of none: git would download the others to compare them.
- **Your branches share commits that are not on `main` yet.** Both checkouts and the relay need 1.4.1 or later. With an older one the trial starts from `main`, and may report a conflict that git does not have.
- **You amend or rebase commits that she has checked out.** What she still has of the ones you made in this clone, on that branch or on a lower one of its stack, does not count as her change. It does once you moved or copied the commit to another branch, or folded it into another one, and while that lower branch has commits yours does not have yet. Her agent can still be told of a conflict with yours, though she changed nothing, until she takes the new commits.
- **With git older than 2.44** a trial cannot line up two versions exactly as `git merge` does. Where both sides moved or rewrote whole functions, it may miss a conflict.
- **With git older than 2.43** `.gitattributes` does not count for a file that one side moved or deleted: with `-merge` there, co-op may miss a conflict.
- **`.gitattributes` counts as it does for git.** With `merge=union` the lines of both sides are kept, by the trial and by `coop adopt`. A file with `-merge` or `binary` conflicts as soon as both sides change it. For a file she moved, the new path counts, and with git older than 2.41 such a file is tried as text. A merge driver of your own is not run: the file is tried as text.

**Files that cannot be compared, and large files**

- **A binary file, one that is not UTF-8, or one over 200 KB that no agent edits**, such as a bundle that a build writes, is not compared. Nor is one over 1 MB that is not a lock file. An agent that changed it too is told so, once.
- **A file [that a git filter keeps in another form](#files-that-a-git-filter-keeps-in-another-form)**, as with Git LFS or git-crypt, is neither compared nor taken by `coop adopt`: it comes with `main`. An agent that changed it too is told so, once.
- **A submodule** is a repository of its own, with its own board. An edit inside it is compared there, and `coop` commands about it are run in its folder. In the outer repository, two branches that move it to different commits are not compared.
- **A lock file over 200 KB, or another one that agents on both sides edit** with their editing tool, is compared, and taken by `coop adopt`, when it is at most 8 MB (1 MB if it is not a lock file) and what changed in it fits in 200 KB compressed. In a lock file that is well over a thousand packages. After a restart of co-op's background process, such a file counts again from the next edit. Up to 32 MB of teammates' versions are compared at a time: a large file beyond that is said not to be compared, and is tried again later. One `coop adopt` takes up to 48 MB. `coop show` prints one declaration of such a file, or its `--diff`, never all of it.
- **Both checkouts need a co-op that compares large files:** for a lock file any 2.0, for another file one later than 2.0.3. The relay has to be 1.4 or later. With an older one such a file is said not to be compared.
- **A binary lock file** (`bun.lockb`) that both sides changed is said to conflict. Whoever merges second takes `main`'s and installs again.

**Line ends**

- **A file checked out with CRLF** is given to teammates with LF when git stores it so.
- **A new file that gets its line ends only from `.gitattributes`**, without `core.autocrlf`, is given as it is on disk.
- **One of you has LF in a file that git stores with CRLF**, for example because an agent wrote the whole file anew. To git every line of it has changed, so it conflicts with any other change to the file. co-op says so, and whose line ends are the reason.
- **Two cases are not seen**, and there a trial can say that it merges where `git merge` conflicts: a branch that commits CRLF into a file that git stores with LF, and a file that git stores with CRLF although `.gitattributes` has `text` or `eol` for it.

**What is asked for, and how often**

- Whole files travel. Normally a file is sent again only when her copy of it has changed, or when what she built on has landed. Once a conflict in it was told, it is also sent again when her branch has a new commit. A checkout may ask 3,000 times an hour ([what happens past that](#many-teammates-at-once)).
- Her version of a file is asked for when an agent here reads that file, as well as when it edits it. So the trial is ready at the edit, also over a slow link.
- A file she changed is not asked for while no agent here opens it or writes code that imports it. The exception is a file that one of you deleted and the other changes, imports or deleted too, or that she deleted and an agent here reads. Where its code went can only be told from all that both of you changed, so all her changed files are asked for, up to 100.

## Building on a teammate's unmerged work

Some pairs of changes conflict wherever you put them. For example, both need the one line that holds a parameter list. Or one of them wraps a block in a new element, which re-indents every line the other inserts into. Then the only merge that works is one change made **on top of** the other. You can do that before either branch is merged:

```
coop adopt --all --from bob
```

This asks bob's checkout for his unmerged version of every file he changed. What his agent edits is there at once. What he changes himself, in an editor or with git, is there within 20 seconds: until then the command can say that he has no unmerged change.

It merges each of them with your changes, and writes the result to your working tree (the files on your disk). Nothing is committed or staged. Bob has to [share his code](#unmerged-code-on-request).

Your branch then contains his work, so his is merged first. After that you run `coop restack`: see [Merging the two branches](#merging-the-two-branches).

If one file does not merge with your changes, nothing is written at all. Make it merge first (`coop merge-check <file>` shows both sides), then run the command again. With `--all`, one that waits for a file [left out](#rarer-cases-when-you-take-his-version) does not stop the others: the answer says that it waits and that it conflicts.

To take less, name a file: `coop adopt src/Toolbar.tsx --from bob`. You get that file and the files he changed that it imports, such as a component he added and uses there. The callers and tests he changed with it do not come. What you name is taken even if a file it needs is left out for a conflict with `main`: the answer then names the two. If the conflict is in the file you named, nothing is written.

#### When your agent is told to build on a teammate

An agent is offered this only where it applies, and then as the thing to do. The reason can be that it uses [a name that is gone](#a-merge-that-is-clean-and-does-not-build) or changes [a file that is gone](#a-teammate-deleted-or-moved-the-file-you-are-changing). Or one of its edits is stopped, because it would conflict with a teammate's version. For a stopped edit, co-op looks at how the two changes collide:

- **Both rewrite the same lines.** No placement of the edit merges. The stop says so and gives the command. The agent is told to run it now, before it writes more of the file. Then it writes its edit again inside the teammate's lines. While the file conflicts with that version already, nothing of it can be taken: the stop then says to undo that change first, and to make it again after. Of several teammates it names the one with the fewest such conflicts. An edit of import lines only is not this case.
- **Both add something at the same place**, such as a field at the end of the same type. The stop asks for another placement, one unchanged line away, and says nothing else.
- **The edit adds into lines the teammate rewrote**, or takes those lines as they are now and adds right above or below them, or has its own in or right beside the place of lines the teammate took out. The stop asks for the same, and adds the command in one line in case no placement works. A second stop says what the first case says where the edit goes into or next to lines the teammate rewrote, or among lines they took out. In the other two cases a line further is enough, and it asks for that again.
- **No placement merges, and the teammate's version cannot be taken.** The stop says that too. It asks the agent to go on with the edit if its task needs it, and to name the place in its final answer. This is also so when you have not changed that file yet and the teammate's version of it conflicts with `main`.

The agent whose edit is stopped is the one that builds on the other: its lines are not written yet. It is told to say in its final answer what this means for you. Your tree then holds the teammate's work, `coop diff` shows your own change alone, and the teammate's branch is merged first.

The same edit can be sent again, and goes through. That leaves the conflict for the merge, and the teammate's agent is told.

The stop names the command only when the teammate's version can be taken. It is a shell command like the others: your permission settings decide whether the agent may run it. [`COOP_ADOPT=off`](#settings) takes the option away altogether.

**With GitButler, and with jj, which leaves HEAD detached**, stops, warnings and `coop show` work as usual. `coop adopt` is not offered, and refuses: HEAD is not on your branch, so co-op could not restack it later. To build on a teammate, use a git worktree on a plain branch.

#### Once your branch is built on his

co-op remembers the exact text it took. From then on:

- **What counts as your change is the difference from his version**, not from `main`. The board, `coop show --diff`, the [trial merges](#unmerged-code-on-request) and the check at the end of a turn all compare with what was taken.
- **An edit inside his lines is no longer stopped**, unless it collides with what he wrote since.
- **Your own change can still be reviewed alone.** `git diff` shows his work and yours together. `coop diff` shows what your branch changes without his (`--stat` for the summary). It also lists your new files that git does not track yet. A link to a folder, such as a `node_modules` linked into a worktree, is not counted as one.
- **Both sides know.** `coop who` and `coop stack` show who builds on whom. Your agent is told to say in its final answer that the branch now depends on his.
- **His agent is told, once,** that his branch is merged before yours, and once more if co-op's background process started again since. It is told too that this says nothing about other teammates. A stop about somebody else still counts, and he can still build on another branch.
- **When his version moves**, your agent is told whether it still merges, several files in one line. `coop adopt` again takes the new version, merged with what you changed since. Nothing is said of a version you have taken by then, or of his work once it is on `main` and in your branch.
- **When he is on another branch**, your agent is told so once for each file you took (four at most, then how many more), with what to do if the first one was merged. A conflict already told is not told again when he comes back. What he does to such a file there is tried from `main`, as git will merge it, and taking it is not offered: what you have from the first branch would go. `coop adopt --all` leaves the file out and says why, and refuses it if you name it. Take it again once that work is on `main` and you have restacked, or run `coop adopt --drop <file>` first if he gave it up, or if that branch was merged without it. The same work squashed whole onto a new branch is not other work, however much he reworked it before. Reworked, and then squashed only in part, changed on the way, or with a new file of his renamed, it looks like other work: keep what you took, and once it is on `main` run `coop restack --landed bob`. A lock file is left out with the manifest it belongs to. Once what you took is on the `main` that his new branch starts from, or he changes none of it there, that branch does not come before yours: neither agent is told so, and a conflict with it is one between two branches like any other. Your agent is still kept from finishing for it, and told to run `coop restack` first. `coop stack` names the branch of each file that came from another one than the one he is on. Both checkouts and the relay need 2.0 or later, and 2.0.4 or later when his new branch starts from a `main` that has what you took. With an older one the trial starts from the version you took, and may be wrong until he is back, and his new branch can still be said to come first.
- **When you rename your branch** (`git branch -m`) or start a new one from it (`git checkout -b`), the dependency goes along, in the same worktree. So it does with a commit that you move to another branch (`git cherry-pick`, or a new branch and `git reset`), if nothing of it was left out on the way. A file of his that comes along without a commit does not bring it: it stayed on your disk at `git checkout`, or came from the stash or by `git checkout <branch> -- <file>`. On that branch it counts as your own change: run `coop adopt` there too. During a rebase the branch stays built on his work.
- **When the branch goes on in another worktree** of your clone, or a new one starts there from it (`git worktree add -b`), co-op does not know there what you took. `coop restack` says that a plain `git merge` is what the branch needs, as far as that checkout knows, and git can then conflict over his lines: it names the files. So run `coop restack` in the worktree where you ran `coop adopt`, and keep that one until his work is on `main`. If it is gone, settle the conflict by hand: keep the lines of `main`, and make your change on them.
- **When carol changes a file you built on**, your edits are tried as `coop restack` will merge them. Her version is compared starting from the version you took, not from `main`. Next to a line that bob changed, the two can give different answers.

### Merging the two branches

Your branch now contains bob's work, so his branch is merged first. Once it is on `main`, commit your work as usual, then run:

```
git fetch
coop restack
```

`coop restack` merges `main` into your branch and makes an ordinary merge commit. After this restack, your branch merges into `main` as it is: a pull request shows no conflict on the files you took.

- **It merged.** Build and test, then push. If it names files or lines, look at them first: [changes that touch](#changes-that-only-touch), [lines that may be missing](#when-it-names-a-file-for-you-to-check), [a part of his work that is not on `main`](#when-only-part-of-bobs-work-is-on-main), [code that does not fit](#when-the-merge-does-not-build).
- **It changed nothing.** It says [why](#when-it-changes-nothing).
- **Your team rebases**, or merges with GitHub's "Rebase and merge". A rebase drops the merge commit, and git can then conflict on the shared files again. First make your branch one commit on top of `main`: the restack ends with the command for it. If you had pushed the branch, the next push has to be forced, as after any rebase.

A plain `git merge` would still conflict. Git compares both branches with `main` and sees the same lines rewritten twice, once with an addition. It cannot know that one was made from the other. co-op knows: for the files you took, it gives git the version you took as the starting point of both sides (their common ancestor).

#### When it changes nothing

- **Bob's branch is not on `main` yet.** Run the commands again once it is. If it is merged already, see [below](#when-co-op-does-not-see-that-bobs-branch-is-merged).
- **His work comes by another branch than `main`.** Name that branch: `coop restack --onto <branch>`. That is so when somebody merges the branches of several worktrees or subagents into one before `main`, and when bob and you work on the same branch in two clones: `coop restack --onto origin/<branch>`, once he has pushed.
- **Your work is not committed**, a rebase or a merge is under way, or you are not on a branch.
- **Your change collides with one that came to `main` after you took the file**, and the two do more than [touch](#changes-that-only-touch). These real conflicts are reported one by one. If one is left in any file, nothing is written at all. Take your change off those lines, commit, run the same command again, and then make your change again on the result. If `main` gave the file another name than your branch did, give yours that name first.
- **Such a collision is in a file that one side deleted.** It says how to keep both. The change that was made to the file has to go where that code lives now: before the restack if you deleted the file, after it if `main` did. Until the restack is made, the file has to be as it is on `main`: put it back if you deleted it, delete it if `main` did.
- **Your git is older than 2.40.** Install a newer one, start a new session and run the commands again.
- **The merge commit cannot be signed.** It is signed when your git signs commits (`commit.gpgsign`). The signature fails or takes more than 30 seconds, for example because the key wants a passphrase.

#### When co-op does not see that bob's branch is merged

co-op looks at the content of `main`, not at its history, so a squash or a rebase does not matter. A file counts as on `main` when at least 60% of the lines that his version added or removed are there that way.

- **His work is on `main` in another shape.** Say so with `coop restack --landed bob`. When your branch shares work with several people, `--landed` without a name is refused. It would count the work of all of them as merged. The work of whoever is not on `main` yet would be removed from your branch.
- **Somebody else's code on `main` looks almost like his**, such as two short functions that differ by a name. Equal lines count whoever wrote them, so the file can count as there too early. What is his alone then leaves your branch until his merge, and the restack [names the file](#when-only-part-of-bobs-work-is-on-main).
- **It stops at a conflict in a file that it counts as not there.** It names that command before anything else. Run it if all of his branch is on `main`. If only a part is, as when a stack of pull requests is merged one by one, wait for the rest.
- **Git would put in twice, without a conflict, what `main` already has of such a file.** It stops and names that command too. Do not run a plain `git merge` there.

This last check, which `coop adopt` makes too, has limits:

- **A line alone** whose second copy is not right beside the first is not seen: it is there twice. The same goes for two lines when one of them was in the file before, or when `main` or your branch had one of them more than once.
- **A function in a place where most of the lines that git adds are new** is not seen either, and is there twice. This happens when the function was rewritten since, or when another new one stands right beside it.
- **Two new blocks with half of their lines equal**, such as two tests or two entries of a data file, look like one block. So do two equal new lines that each of you wrote. Then `coop restack` stops without need until his work is on `main`, and `coop adopt` until he has merged `main`.

#### Changes that only touch

A plain `git merge` stops at some places where both changes can stay. So do the [trial merges](#unmerged-code-on-request), which say what git would. `coop restack` puts both changes in when:

- one side rewrites a line and the other adds lines directly below it
- two neighbouring lines are rewritten, one by each side
- both sides make the same change, and one of them goes on to the next line

It names each file and the lines of the result. Nobody has read the two together before: your agent looks at them and runs the tests. It joins only where there is one way to have both. These stay conflicts:

- one line rewritten in two ways
- two additions at one place
- an addition directly above a rewritten line
- any such place where a side deleted, moved, repeated or re-indented a line
- any such place in a file for which `.gitattributes` sets how to merge
- any such place in a file that is not TypeScript, JavaScript, Python, Go, Java, C# or Rust: lock files, JSON, YAML, `.vue` and `.svelte` too

#### When it names a file for you to check

Before it says that all is well, `coop restack` compares the merge with both sides. Lines that `main` or your branch had added can be missing from the merge. When nothing shows that they were rewritten or built on, it names the file.

A file can seem to have gone back to an earlier version. Then `coop restack` also tries the merge from the version that was taken last. It names the file when that gives another result.

- **You had undone what you took from bob.** The restack does not take his work out of `main`. It names the files, for you to take the work out again if you want. These come as they are on `main`:
  - files that git put back as they were
  - new files of his that you deleted without moving their code to another file (a file that `main` already had stays deleted, and is named too)
  - places where his line had been changed back
  - lines that you had taken out and he moved
- **co-op cannot tell what you meant**, for example when you removed one of his additions and kept the rest. It keeps your version and names the file, with a `git diff` to look at.
- **The merge lacks a line of `main` that no commit of yours ever had.** Where a plain `git merge` would have kept it, the file is always named, also when co-op's record says that you had it. You see this if you took a line of his out before your first commit.

#### When only part of bob's work is on `main`

Most of what you took of a file is on `main`, and a part is not. Nothing tells co-op why. So the merge has only what `main` has, with your own changes, and the restack names these files. `git diff HEAD^ -- <files>` shows what left.

- **He took it out or rewrote it in review.** There is nothing more to do.
- **An earlier pull request of his is merged, and the rest is still to come.** The rest comes with its own merge.
- **Your work needs the rest before then.** Bob first merges `main` into his branch, and takes out what git puts in twice there. After that, `coop adopt <files> --from bob` takes it again. Lines that you put back by hand can be there twice once the rest is merged.
- **You changed lines of the part that is not there.** The restack stops at a conflict and changes nothing. Wait until the rest is on `main`, or leave those lines alone.

A new file of his can be missing from `main` altogether. The restack keeps it in your branch, also with `--landed`, and names it. If all of his branch is merged, he renamed or dropped the file before that. Your agent is told to move what uses it to where that code is now, to delete it, and to run `coop adopt --drop <file>`. If not, the file comes with its own merge.

#### When a teammate built on your branch

If alice built on your branch, yours is merged first and waits for nobody: a plain `git merge` takes `main` in. `coop restack` then only says so, and names the files in which that merge conflicts, or leaves lines twice without a conflict. You need it in two cases:

- **Her branch is merged first after all.** Run the same commands in your checkout. A file that she deleted stays deleted. The command that shows what you had changed in it is printed: check that it was moved along.
- **An earlier pull request of yours is merged, squashed or not, before the rest.** The restack starts from your version that is on `main`. What you wrote after it stays on your branch, also when someone else has changed the file on `main` since. If your later lines and that other change need the same place, it stops at a conflict and changes nothing.

In these cases, look at the result:

- **That earlier pull request was changed on its way**, in review for example. co-op cannot tell this from a branch built on yours that was merged without your later lines. So the merge has what `main` has. When `main` lacks most of what alice took from you last, the restack names the file, with the `git diff` that shows your lines, for you to put back. When `main` has half or more of it, a line that was rewritten is not named, also when alice rewrote it herself. `git diff HEAD^ -- <file>` shows it.
- **The same, but `main` does not have most of the version that alice took from you.** The file is listed as not on `main`, and merged as a plain `git merge` does it. A function that you renamed or took out since can come back.
- **Alice took your latest version, then went back to an earlier one with `git reset`.** She changed the file, or was merged, before her co-op had looked again. The lines you added in between are not in the merge. The restack says which file lost them and how to see them.
- **Alice took lines of yours out on purpose.** The merge can keep them. The restack says so when her branch had taken your newer version and `main` has the file with her changes on the earlier one. It says nothing when she took out all that you wrote last and changed nothing else in the file: your lines are then in the merge.

For the last two, both sides need this version of co-op: a team updates together.

After such an earlier pull request, it cannot tell or does not say:

- **Which version of yours is on `main`**, unless a commit brought that version to the file and nothing else. It looks at the last 50 commits of `main` that changed the file.
- **Code that you only moved or re-indented**, when that pull request was changed on its way.
- **Lines of yours that a commit on `main` rewrote once they were there.** That is a later change, and the merge has it. After "Rebase and merge", a reviewer's own commit looks the same.
- **Later lines of yours that are missing**, when alice had taken them too and `main` has half or more of them. It does not matter whether the pull request was changed. Equal lines count wherever they are in the file: a commit that only adds `defer mu.Unlock()` leaves your branch if somebody adds the same line elsewhere.
- **Lines of yours that stay though alice took them out.** That pull request was merged by itself. She was merged after it, and took out or moved much of what you wrote later.

#### When the merge does not build

A file from `main` can use a function or a component as it was before your branch changed it, or the other way round. Git sees no conflict there. This happens when bob wrote the file after your agent had finished.

`coop restack` looks for this in the merged files, up to 300 of each side. It makes the merge commit all the same, and names each file with what does not fit. Fix it on your branch before you push. When it finds nothing, it says to build and run the tests first: it compares names, not what the code does. It looks for:

- **Names and fields that were removed, and parameters that became required**, as [at the end of a turn](#a-merge-that-is-clean-and-does-not-build). In TypeScript also props. In Java, C# and Rust also calls and contracts that no longer fit. A contract is the methods a type must have for its interface, abstract class or trait.
- **Imports of a file that the other side deleted or moved**, in TypeScript, JavaScript and Python. In Go, Java and C#, the names that went with the file. An import that another file now answers (`x.ts` became `x/index.ts`) is not reported.
- **A name declared twice in the result**, once from each side, in TypeScript, JavaScript and Go.
- **A name still in use that neither side's import brings any more**, in the same languages, in a file both sides changed. For example, you renamed a package and its imports, and `main` has a new call by the old name.
- **A name of the file's own that one side renamed or removed and the other still uses**, in TypeScript and JavaScript, in a file both sides changed.
- **A file that both sides moved**, to two names, when [the result has both](#you-both-deleted-or-moved-it).
- **A file that he moved and you kept under its old name**, when it is still that file. One of your own at that path is not named.

### What to know before relying on it

Before you build on a teammate's branch, agree on whose is merged first. co-op only says which order needs no extra step.

- **It is a real dependency.** Your branch carries a teammate's unreviewed code. If your branch is merged first, that code goes with it.
- **The restack happens on a developer's machine.** Until it has been run and pushed, the pull request of the second branch shows conflicts.
- **The work you built on can be abandoned or rewritten.** What you put on top of it then conflicts. Nothing can prevent that.
- **A branch can build on several teammates and be built on in turn**, [within limits](#more-than-two-branches).
- **The teammate has to share their code.** A file that co-op never writes is refused: see the [security model](#security-model).

#### Which files `coop adopt` takes

It takes only the files you name and the files your teammate changed that those import. `--all` takes the files they changed, their deletions included. It leaves out the ones co-op never writes, and those that [do not fit `main` yet](#rarer-cases-when-you-take-his-version). If they changed more than 200, it takes none and says so: name the files you need, up to 200 at a time. What counts as imported by a file depends on its language:

- **TypeScript, JavaScript and Python**: the files that its import lines name.
- **Go**: files of its own package, and of the packages it imports, in which they changed a declaration that it names. When their checkout has no [code graph](#the-code-graph), all they changed in those packages.
- **Java**: files of its own package, and of those it imports, whose type it names.
- **C#**: all files whose type it names, in any folder.
- **Rust**: the modules its paths lead to. For a new file, also the one that names it with `mod`.

A stylesheet or a test that goes with them is named in the answer. Name it to take it.

### Rarer cases when you take his version

- **A file of his conflicts with what is already on `main`.** Only he can solve that, by merging `main` into his branch. The command leaves that file out, and with it his other files that would not build here without it: a test of a function he added there, or a file where he renamed something that the one left out, as you have it, still uses. It takes the rest, and says which files wait for which. [What this comparison does not see](#what-this-comparison-does-not-see) can still keep your branch from building meanwhile. The files come when he has merged `main` and you run the command again, or with `coop restack` once his branch is on `main`. When there is nothing else to take, nothing is written.
- **His branch starts from a newer `main` than yours.** What you take can then use a function that is new there, or lack one that your older files still use. Where [the comparison](#what-this-comparison-does-not-see) sees it, the command says that your build can fail, and names such a file. `coop restack` brings what is missing, at the latest once his branch is on `main`. Do not merge `main` to get it sooner: with his work in your branch, git can put lines in twice without a conflict.
- **A file you took imports one that your branch deleted or moved.** In TypeScript, JavaScript and Python the command names each such import. Your agent is told to correct it, because his branch is merged first. An import that leads nowhere on his side too is not named: that one is his to correct.
- **You deleted or moved a file he changed.** It stays deleted: see [below](#you-deleted-or-moved-a-file-he-is-changing).
- **A lock file does not merge** (`package-lock.json`, `Cargo.lock`, `uv.lock` and the like). This does not stop the command: his replaces yours. Then run the package manager's install, which adds your dependencies again. Of `go.sum`, the lines of both are kept.
- **An agent whose lock file does not merge with a teammate's** is told to do this too, instead of placing lines by hand. The message names the manifests, the files that list the dependencies. That is after an install. When the agent edits the lock file itself, the stop before that edit speaks as for any other file.
- **A file that another tool writes does not merge**: a route tree, test snapshots, a database schema. The message says to take `main`'s version after the first merge and to run that tool again, not to place lines by hand. When the agent edits the file itself, the stop before that edit speaks as for any other file. co-op knows such a file when its first lines say that a tool generated it and that it is not to be edited. "Generated by" alone is not enough: that also heads what a tool wrote once for people to go on with, such as a `build.gradle` of `gradle init`. `linguist-generated` in `.gitattributes` says it of any other file, and `-linguist-generated` that a file is not one.
- **Your branches share more than `main`.** Your changes are counted from the newest commit that both have.
- **A rebase or a merge is under way in your checkout.** `coop adopt` and `coop restack` refuse, because it can still be given up. So it is with a cherry-pick, a revert or a stash that left conflicts. Finish it first, then run the command again. The commands say so, and to leave it to the other session when one in the same folder is doing it. `coop restack` names a second way, for when you are bringing in `main` with his work on it: give it up (`git merge --abort` or `git rebase --abort`) and run `coop restack` instead, which spares you the conflicts over that work. Not while another session has uncommitted changes in the folder: `git rebase --abort` throws them away, `git merge --abort` those that are staged. A file cannot be taken from his checkout either while he is in the middle of a merge.
- **He renamed a file in upper and lower case only** (`help.ts` to `Help.ts`). On a disk that does not tell the two apart, as on most Macs, `coop adopt` leaves both names out and says so. The rename comes with `main`. The same goes for a new file in a folder renamed that way.
- **`git sparse-checkout` keeps a file off your disk.** The file counts as neither undone nor deleted. `coop adopt` does not take a newer version of it, because `git add` would leave that out of your commit. It says to add its folder first. The same goes for a new file in a folder that is away (this needs git 2.41).

#### An earlier pull request of his is already on `main`

It was squashed or rebased, and bob went on without merging `main` into his branch. `coop adopt` then takes only what he wrote after it, when three things hold:

- **Your repository has all the commits of his branch.** co-op looks among them for the newest one whose work is on `main`. `git fetch` brings them once he has pushed. `git pull origin main` does not.
- **That work is on `main` as he made it, and still whole.** It is not if a review changed it on its way.
- **What he changed in the same file since then is newer than the last change on `main` to any file of his branch.** co-op compares the dates of the commits. If his is the older one, a review may have taken that change out, and nothing else tells.

Otherwise git's merge of his whole branch decides. Where that conflicts, or would put lines in twice without a conflict, `coop adopt` does not take the file. He has to merge `main` into his branch first. There he resolves the conflict, or takes out what git put in twice.

#### When git undoes what you took

What git undoes is undone for co-op too. A reset, a stash or a checkout can put a file back as it is on `main`. That ends the dependency on his version until most of it, or the text you had there, is in the file again: `git stash pop` brings it back. What you write in between is a change to `main`'s file, as if you had never taken his.

- **You go back to a version of his that you took earlier.** You committed that one, took a newer one, and ran `git reset --hard`. Your branch is built on the earlier one again.
- **You take some of the lines he added out after you committed them.** They are yours to take out, and stay out. If you take out all that he did in a file, or change a line of his back, `coop restack` brings it in again with `main` and names the file: take it out once more after that.
- **You amend or squash a commit that has a version of his.** A version that a commit of your branch has stays the one it is built on.
- **A new file of his is gone from your disk.** It counts as deleted by you, unless it is in the stash, or everything else you took from him was undone too.
- **A file he deleted is back on your disk.** It counts as the one it was, on `main` or in a version of his that you had, also after you change lines in it. With half of its old lines or fewer in it, it is a new file of yours.
- **You give up a merge or a rebase of `main` after its commit** (`git reset --hard ORIG_HEAD`). What you took and gave is as it was before. For that, co-op keeps on this disk the versions that landed: for 60 days, and for the last eight times that `main` came in.

co-op reads what git did from the file and from `HEAD`'s reflog (git's list of the commits your checkout was on). What they can tell:

- **Only one thing there is proof:** git went from a commit that has his newer lines to one that does not. You switched branches, or made yours again.
- **A `git reset`, a stash or a `git checkout -- <file>` leaves no proof.** The file is as it would be had you changed his lines back yourself. co-op then goes by what is likely. Where the version you took last would give another merge, `coop restack` names the file, whether you run it or he does.

### A merge that is clean and does not build

Bob renames a field, a type or a function everywhere. You add new files that use the old name. No file is changed by both, so git merges them without a word, and the result does not compile. No placement avoids it. Neither agent can fix it alone: your new files are not in his checkout, and his new names do not exist in yours.

With a teammate who shares their code, co-op looks for this at every Write and Edit. Your agent is told which name is gone, from which file, and the way out:

1. Write its own code against bob's names.
2. When the rest of its change is done, run the command below.
3. Build and test.

```
coop adopt --all --from bob
```

`--all` takes the files bob changed, not only the one with the declaration. He updated his callers and tests to the new names too, and a branch with his types and the old callers would not build. From there your branch is [built on his](#once-your-branch-is-built-on-his).

#### When the warning comes

It comes as your agent writes or edits such code, once per name and teammate. It never stops an edit and never takes a file by itself.

- **His change comes after your code was written.** Your agent hears of it at its next edit. Where your file only uses something that names his, such as a component whose props he declares, that is the next edit of that file, or the end of the turn.
- **He is still going through his own callers.** A line that his version of that file also still has is his to update, so your agent hears nothing of it. It does once he has updated the file and your version brings an old use back, has committed the change, or has changed no file for a minute. A line of your own with the old name is told at once.
- **Your agent ends its turn with such code still there**, and his version can be built on. It is kept from finishing, once per teammate, with the names and the same way out. It is told to finish the task in a way that merges and say so, without leaving it to its user.
- **He removes more names after that.** Those are told at the end of the turn too, once each.
- **Several teammates changed that file.** It can be [built on one of them](#building-on-several-teammates) only, so the way out is given for one: as a rule, who changed it last. Other names that only another one removed are told without it.
- **His branch is built on yours.** Your agent is told once to keep its names: his agent has to adapt to them. Only his agent is kept from finishing.
- **Your agent has finished by then.** Then bob's agent is kept from finishing instead, if your checkout has changed no file for a minute. co-op compares the names and signatures (what a function takes) that he changed with your unmerged files, in the same way. His agent is told to run the same command for your branch, and then to bring your new code up to date.
- **Both of you changed the file that uses the name, or one of you moved it.** What counts is the file as git merges it, at the path where git puts it. That includes a name whose import he took out and your lines still use (TypeScript, JavaScript, Python).
- **He renamed or removed something in the very file you are changing**, and your lines there still use it (TypeScript, JavaScript). The two changes are far enough apart for git to merge them, and the result uses a name that nothing declares. The same when one of you moved that file, and git carries the other's change to its new place. Where your agent is the one who moved it, it hears of that at the end of its turn.

#### The same name twice

Two people write a helper with the same name, at two ends of a file or in two files of one Go package. git merges that too, with both in it. co-op tells the agent at the edit that adds the second one, when it can still have another name. It also says how to build on the teammate's instead.

It looks at functions, classes, types, constants, imports and the fields of a type. In TypeScript and JavaScript it looks in one file, in Go also across the files of a package. In the other languages this is not looked for.

What is not told:

- What a language allows to be there twice: overloads, interfaces, namespaces and enums, which merge, and a type and a value of one name.
- In Go: `init`, `_`, and files for different platforms or with different build tags. Also a `_test` package beside the one it tests, and files of a folder that each have a `main`.
- A declaration that moved from one file to another.
- A name that one of you imports and the other declares.

#### What co-op compares

co-op reads the file as it would be after the edit, and the files this checkout changed recently. For each name they use from another file, it compares two versions of that other file: the teammate's, and the one at the commit where their branch left `main`. So what `main` itself added or removed is not taken for their change. In TypeScript, Python, Go, Java, C# and Rust, it also looks for calls without a parameter that has become required. The rest depends on the language.

**TypeScript, JavaScript and Python**

- Names imported from a file the teammate changed: `import { kindLabel } from './format'`, `from .format import kind_label`. Also a name used through its module: `api.load`, `api.Options` or `<api.Row />` after `import * as api from './api'`, `views.index` after `from . import views`.
- In CommonJS the names in `const { load } = require('./api')`, and those read on the module: `require('./api').load`, or `api.load` after `const api = require('./api')`. co-op looks for them in `module.exports = { load }` and `exports.load = ...`. The export can also be a function with names added to it (`module.exports = read`, `module.exports.stream = ...`), if its file only calls that function otherwise.
- The same names when they come through an index with `export * from './format'` or `from .format import *`, and in TypeScript and JavaScript those that such an index gives itself. co-op then asks whether another file behind that index gives the name in the merge, his new ones included. It says nothing when it cannot read one of them: a package that is not in the repository, a file that uses `module.exports`.
- In TypeScript and JavaScript also `ui.Button`, where an index has `export * as ui from './ui'` and the file takes `ui` from that index.
- A file they import that he deleted or moved, when nothing else is at that path after the merge.
- An import of theirs that leads nowhere from where he moved the file it is in: your agent adds `import { size } from './format'` to `src/Row.tsx`, which on his branch is `src/list/Row.tsx`.

**TypeScript and JavaScript**

- The names that the file itself declares outside every function, class and block: functions, classes, types, constants, also those of a pattern (`const { load, save } = store`). co-op looks for them in the file as git merges it, when both of you changed it.
- In React Native apps, an import without a platform suffix (`./Button`) follows every platform file present (`.ios`, `.android`, `.native`, `.web`, including `index.ios.tsx` inside a folder) alongside the plain file.

**TypeScript**

- Fields and methods read on a value whose type is imported from such a file: `doc.kind` where `doc: DocumentItem`. Also on an element of a `DocumentItem[]`, in a `for...of`, in callbacks of `map`, `filter`, `find`, `some`, `every`, `forEach`, `flatMap`, `sort` or `toSorted` (both parameters) and `reduce` (the second parameter), and after `filter`, `slice`, `sort`, `toSorted`, `reverse` or `toReversed`. Also a field named by its type: `Row['title']`.
- The same where the value is a field of the class that the code is in (`this.cart.total()`): one with a type, one made in place (`cart = new Cart()`), or a parameter of its constructor (`constructor(private readonly cart: Cart)`).
- The same fields where the file takes the value out of a typed object, as a component does with its props (`function Row({ doc }: { doc: DocumentItem })`), out of React state (`useState<DocumentItem>()`), or takes the field itself with a pattern (`const { kind } = doc`).
- Members of an enum imported from such a file: `Status.Active`.
- Keys of an object that such a file declares as a constant, with or without `as const` or `satisfies`: `ROUTES.cart` of `export const ROUTES = { home: '/', cart: '/cart' } as const`.
- Members of a class imported from such a file: its fields, methods and getters on a value typed with it (`cart.total()` where `cart: Cart`) or made by it (`const cart = new Cart()`), and its static ones on the class itself (`Cart.of()`).
- Fields given or left out by an object written by hand, when the file names its type and imports it from such a file. The type is on the variable (`const line: Line = { sku, total }`), on the parameter that the object is the default of, or is what the function returns.
- Both of these through a function that the file imports, when its declaration names the type: what it gives (`const doc = load()`, `await load()`, where `load(): Promise<DocumentItem>`), and an object written by hand that it takes (`save({ sku, total })`), also by the constructor of an imported class.
- The same for an object in an array or inside another object (`quote: { lines: [{ ... }] }`), as far as the declarations name the types.
- Components used without a prop that has become required. co-op reads a typed function's required parameters and the required fields of its props, against each `<Name ... />` and call.
- A prop given to a component whose props type no longer has it: `<Card title="a" />`, where `Card({ size }: Row)`. That type is exported, by the component's file or by another that it imports.

**Python**

- Fields of an imported dataclass, of an imported class with annotated attributes, or of a pydantic model whose only base is `BaseModel` imported from `pydantic` (without aliases, `alias_generator`, or an `extra` other than `"forbid"`, `"ignore"`, `Extra.forbid`, or `Extra.ignore` in its configuration). They are read on a value annotated with it (`loan.due` where `loan: Loan`), an element of a `list[Loan]` or a `tuple[Loan, ...]` in a `for`, or a value made by it (`loan = Loan(...)`). In a method this includes `self.loan.due` and `loan.due` in a `for loan in self.loans` when the class body declares `loan: Loan` or `loans: list[Loan]`, respectively. A type inside `Annotated[Loan, ...]`, `Optional[Loan]` or quotes (`list["Loan"]`) is read as that type. Or they are given to it by name (`Loan(due=...)`).
- Methods and attributes of an imported class that has no base class and no decorator: `loan.renew()`, and `loan.due` where a method of the class sets `self.due`. They are read on the same values as the fields above, or on the class itself (`Loan.parse(text)`).
- Members and methods of an imported enum, read on the enum itself: `Status.ACTIVE`, also in a `case`. Its only base is `Enum`, `IntEnum`, `StrEnum`, `Flag` or `IntFlag` of the standard library, alone or with `str` or `int` beside it.
- The parameters a function now requires or no longer has, against what each call gives by position and by name. Of a class they are those of its own `__init__`: `Loan(book, days=3)`.

**Go**

- Names of the file's own package and of the packages it imports.
- Fields and methods of their types, where the declarations say the type of what comes before the dot. In `l.OnHand`, that is a parameter, a receiver, a variable, an element of a slice or a map (`levels[0].OnHand`, or in a `for ... range`), also of one whose type has a name (`type Levels []Level`), of a part of a slice or array (`levels[1:]`), or of the slice the builtin `append` gives. It can be a value received from a channel (`<-jobs` or `for job := range jobs`). It can also be what a function returns: `stock.New().Find("a").OnHand`. The same on a field of a struct written without a name, as the cases of a table test hold it (`tests := []struct{ level stock.Level }{...}`, then `tt.level.Free()`, `tests[i].level.Free()`, in a `for ... range` over a slice, array or map of one, or inside `t.Run`).
- Structs written without field names (`Row{"a", 1}`), which have to give every field.

**Java and C#**

- Types of this repository, and the fields, methods and types inside them. co-op follows them on the type itself (`Ledger.MAX`). It also follows them on a field, a parameter or a variable that is declared with the type (`Ledger ledger`). The same goes for one made by it (`var ledger = new Ledger()`) or cast to it.
- A method, constant or enum constant that a file has from all of a class (`import static shop.Money.*`, `using static Shop.Money`), unless something of the file or a possible base member is nearer. It says nothing for a member read on a value (`other.round(2)`), a named argument or an initializer.
- A member used on the element of a list or array in `for (var line : order.lines())` or `foreach (var line in order.Lines)`, when the declaration gives its element type.
- In C#, also what an initializer sets: `new Ledger { Name = "a" }`.
- In C#, a constant or nested type named directly after `is` (`order.Status is Status.Done`, `item is Order.Line`), when nothing here shadows the type name.
- An `@Override` or `override` of a method that is gone. In Java also one that the class has from further up, through other types of this repository.
- In Java, a method that a class here has from the class it is made on, when it is called as `check(order)`, `this.check(order)` or `super.check(order)`, in the class that is made on it or in one made on that. co-op says nothing when an interface that the class writes beside that one has a method of that name, or may because it is not in the repository, when a class around the place has a method of that name, when a static import brings one, or may because the class of its `*` is not in the repository, when two of the classes around the place have a base, or in `new Other() { ... }` and in an enum.

**Rust**

- What a path names in another file: `use crate::store::open`, `store::open(1)`.
- What `use crate::store::*` or `use super::*` brings, when the file has the name in no other way. With two or more such lines, exactly one of the modules has to have the name. co-op says nothing when one of them cannot be read to the end: another crate, the standard library, the variants of an enum, a module with a macro or with `pub use serde::*`.
- The functions, variants and fields of its types: `Loan::new`, `Loan { due }`. Also `loan.due`, where a parameter, a variable or a field of `self` is declared `Loan`, `&Loan` or `Box<Loan>`.
- The same on the elements of a list in a loop, when a parameter or a `let` is declared `Vec<Loan>`, `[Loan]` or `[Loan; 3]` (with any `&` or `&mut`): `for loan in loans`, `&loans`, `&mut loans`, `loans.iter()`, `loans.iter_mut()` or `loans.into_iter()`. It says nothing for `loans.iter().enumerate()`, a `HashMap`, a list of `Option<Loan>`, a `Vec` the file declares itself, or where one function uses a name for two types.
- Members of a name bound directly by `Some(x)` or `Ok(x)` in `if let`, `while let`, `let ... else` or `match`, where the type of the value can be followed and the constructor is not shadowed by another import.
- A module that is deleted or moved takes its names with it.

**Java, C# and Rust**

- Members of what a field, a method or a Java enum constant of this repository is declared to give: `shelf.find("a").reserved`, `Status.PAID.label()`, `var ledger = await shelf.Find("a")`, `open()?.ledger`. The teammate's version has to declare the same there.
- A method that has become required by the interface, abstract class or trait that a class or an `impl` is made on. In Java also by one further up, as far as interfaces and abstract classes of this repository lead to it.
- Calls with a number of arguments that no form of the function takes any more. In Java also calls of a method that is gone while a field of its name is still there (`order.total()`).

#### What this comparison does not see

It compares syntax, and is narrow on purpose: where the text alone does not tell, it says nothing. So build and test after `coop adopt --all` and after `coop restack`.

**In any language**

- A type or a result that changed under the same name. The compiler tells you that.
- What is on `main` already. co-op compares with work that is not merged yet, so on a branch that stays open for days, merge `main` often and build. Only `coop adopt` looks at `main` too, when [the teammate's branch starts from a newer one](#rarer-cases-when-you-take-his-version).
- A teammate's file that does not parse at that moment.
- A declaring file that both sides changed, unless he moved or deleted it. The [trial merge](#unmerged-code-on-request) speaks only when the two changes collide. If they merge, your agent may hear nothing of a name that is gone.
- A caller that a teammate never updated, when both of you end your turns within a minute of his last change and he has not committed it. The next edit after that minute tells you.
- A declaring file that a teammate changed on a newer `main` than your clone has: the version their change starts from is not here. `git fetch` brings it.
- A declaring file where a teammate's change conflicts with the `main` your branch is on. That is theirs to resolve when they merge `main`, and it is compared from then on.
- What is past the reading limits. They keep co-op's hooks short, the checks that your agent waits for:
  - Of the files this checkout changed, co-op looks at the one being edited and at most 12 more: those changed last, among those that use a file a teammate changed. In Go, Java and C# all files of a package count as such, and those that name nothing of his file come after the others. At the end of a turn, those that only use something that names his file come last. Files that one of the two deleted or moved are counted apart, at most 12 of them too, so that a folder that was moved leaves room for the others.
  - At an edit, co-op reads teammates' versions of at most three of the files that the edited file imports.
  - At the end of a turn, it reads at most 12 changed files of teammates for each check, here and in the [next section](#a-teammate-deleted-or-moved-the-file-you-are-changing). Those you changed too, or that use what you changed, come first. At most 12 more, from which your files take no name that it compares (`import Page from './Page'`), are asked for only to see whether they were deleted.
  - When bob has changed more than 100 files, or you 500, no import is told of a file that one of you deleted or moved.

**TypeScript, JavaScript and Python**

- A name that reaches the code through an inferred type: `const doc = load()` where `load` does not say what it returns, and `const doc = store.load()`.
- A name that an index passes on by name (`export { size } from './format'`), when he removed it from `format.ts` and left that line: his own branch does not build then.
- A member of a class, except those of TypeScript and Python above.
- A name that is gone from a teammate's Python file that has an `import *` itself, or a `__getattr__` of the module: it may come from there. What is in a class, an enum or a type that the file itself declares is compared all the same.

**TypeScript and JavaScript**

- A name of the file's own, gone from the merged file, that the file may still have in another way:
  - Something in it has the same name, wherever it is: a parameter, a local variable, an import.
  - The code asks for it first (`typeof load`), or names it in a line with `window` or `globalThis`.
  - It is one that JavaScript, a browser, a test runner or TypeScript gives (`fetch`, `document`, `expect`, `Partial`).
  - The file has no `import`, `export` or `require`: another script can declare it.
- A name of the file's own, when both of you moved the file to the same place.
- An import that he took out of a file and your lines there still use, when the file it comes from has not changed. Only `coop restack` looks for it.
- A name that is gone from a file that became a folder's index (`cart.ts` is now `cart/index.ts`).
- What is used through a default import: `import Toolbar from './Toolbar'`, or `require('./api')` of a file whose export is one function or class. co-op tells only when the whole file is gone, at the end of the turn, and when a default export that the file calls or draws now asks for more: a prop or a parameter.
- A name used through its module (`api.load` after `import * as api`), when:
  - The code asks for it first: `if (api.load)`, `'load' in api`, `api.load?.()`.
  - Something else in the file is called `api` too, wherever it is.
  - The file gives the module its names itself: `vi.mock('./api', () => ({ load }))`, `declare module './api'`.
  - The name is only in a text, or not there at all: `jest.spyOn(api, 'load')`, `api['load']`, `{ ...api }`.
  - It is a name further down (`api.Status.Active`), or comes from an index that has `import * as ui` and `export { ui }` apart.
- What else changed about such a name: a parameter or a prop it now requires, a field of an `api.Options`. co-op tells only that the name is gone.
- In CommonJS, a name of a file that may give more than its text says: `module.exports = { ...rest }`, `module.exports = make()`, `Object.assign(exports, more)`, `exports[name] = ...`, or a class with names added to it. Also a `require()` inside a function or an `if`, and a name that the code asks for first (`if (api.load)`, `api.load?.()`).
- An import by a package's name (`@acme/ui/button`) whose source was moved or deleted, when the file that `package.json` names is built and not in git. Only the build says where the sources are.

**TypeScript**

- A function whose parameters are given by the type of its constant or by overloads.
- A call that gives more arguments than a function takes in the other version. Only `coop adopt` looks for it, when it leaves a file out or what it takes needs a newer `main`.
- An object with a spread or a computed key, or one that is only passed to a method or cast with `as`.
- A type that is not a plain list of fields and methods. It may be made on others of this repository that are, by their names: `extends Row`, `Row & { ... }`, `Omit<Row, 'id'>`, not `Pick`. Of one made on a type of a package, or on anything else, co-op cannot tell what it still has. Then co-op compares neither the fields read on its values (`doc.kind`) nor the objects written for it. The same goes for a component whose props have such a type. Of a type made on one of another file co-op tells what is gone, not what has become required.
- A member of a class whose text does not tell everything it has:
  - It has a base class that is not in this repository or not named (`extends mixin(Base)`), an index signature, a computed name (`[key]() {}`, except one of `Symbol`), or a method that returns `this is ...`.
  - It is only declared (`declare class`), shares its name with an interface or a namespace, or its file gives it more from outside (`Object.assign(Cart.prototype, more)`).
- A member of a class that became `private` or `protected`, and a parameter that a method now requires.
- A member read on a field that the class has from its base class (`this.cart.total()`), on a value typed with type arguments (`box: Box<Item>`), or after a check that may say more of the value than its type (`cart instanceof Order`, `isOrder(cart)`).
- A member of an enum that is only declared (`declare enum`), is written in two parts, shares its name with a namespace, or became something else, such as a type or the result of a call.
- A key of a constant object whose text does not tell every key it has: with a spread, a computed key, a type of its own (`const ROUTES: Routes = { ... }`, `as Routes`), made by a call, or that its file adds to (`ROUTES.cart = 1`, `Object.assign(ROUTES, more)`). Also the keys of an object inside it (`ROUTES.shop.cart`), `ROUTES['cart']`, and a key taken with a pattern (`const { cart } = ROUTES`).

**Python**

- What a class has (its fields, methods and attributes) when it has a base class, or when they are made by code. The exceptions are an enum as described above, when it has no decorator and its file calls no `setattr()` on it, and a pydantic `BaseModel` as described above, when it has no decorator, aliases, `alias_generator`, or `extra` other than `"forbid"`, `"ignore"`, `Extra.forbid`, or `Extra.ignore`.
- A function with a decorator, `*args` or `**kwargs`, and a call with `*` or `**`.
- What a call of a class asks for, when the class or its `__init__` has a decorator (a dataclass has one), when it has a `__new__` or a metaclass other than `ABCMeta`, when it is an enum, or when it has its `__init__` from a base class.
- A parameter that a method now requires.
- A method or an attribute of a class, in these cases:
  - It is a method of a dataclass or of a pydantic model: of these only the fields are compared.
  - The class has a `__new__`, `__getattr__` or `__slots__`, an `if` or a loop in its body, or it or its file makes attributes by code (`setattr()`, `__dict__`).
  - His version of the class still uses it on `self`, or something else in that file sets it (`loan.due = None`).
  - Your code asks first (`hasattr()`, `getattr()`, `isinstance()`, `type() is` / `type() ==`, or `match` with a class pattern in the same function), or catches the `AttributeError`.
  - Its name starts with `_`.
- A name that is assigned twice, unless it is gone altogether.
- In a file with an `import *` or a `__getattr__` of the module: a class above the `import *`, every class when the file writes names by code (`globals()[name] = ...`, `setattr(sys.modules[__name__], ...)`), and a parameter that a function no longer has.
- A field that a dataclass now requires, in a call that makes one without it.
- A name or a file that is gone, when its import is in a `try` whose `except` catches `ImportError`, or in a `with` that has `suppress(ImportError)`, `pytest.raises(ImportError)` or `self.assertRaises(ImportError)`.

**Go**

- A declaration that moved to another file of the package: it is not gone.
- A name that another file still declares (one per platform, by build tags).
- The members of a type that embeds another or is made from one.
- A new parameter of a variadic function (one that takes any number of arguments), when the call already gives enough of them.
- A call that gives more arguments than a function takes in the other version. Only `coop adopt` looks for it, when it leaves a file out or what it takes needs a newer `main`.
- A file that no build has (`//go:build ignore`, `testdata`).
- A new name for the package itself. The compiler tells you that too.

**Java and C#**

- A member that the type may still have from one it extends or implements, or from Lombok. The same goes for another part of a partial class, an extension method and an `#else`.
- A member that every type of its kind has: `toString`, the `name` of an enum.
- A type that shares its name with one inside a type that the file's classes extend or implement (`Line` beside `Base.Line`), unless the file imports it by name.
- One of several methods of the same name, when another still takes as many arguments.
- A value whose type is worked out and not written: what a generic method gives, a lambda's parameter.
- In Java, what a method call gives that its declaration does not say. One narrow exception follows a receiver by the first argument's type: `verify(mail).send("bob")` is followed only for Mockito's `verify`, imported by name or through `org.mockito.Mockito.*`, or called as `Mockito.verify(mail)` after importing `org.mockito.Mockito`. Another `verify`, including one declared in the file or imported from another class, is not followed.
- A name that one method declares with two types.
- A type whose file was written again under the same name in Kotlin, Scala or Groovy, with the same package. Also in Razor: without `@namespace`, any Razor file of that name counts.

**Rust**

- A macro, and what is written inside a macro's call.
- A file that declares things by a macro.
- A name that is gone from a teammate's file that has a `pub use other::*` itself, or a `use other::*` when your file is a module inside his, and co-op cannot read all that it brings: another crate, the variants of an enum, a path it does not find, two files that pass on each other's names. It may come from there.
- A member that another `impl`, a `Deref` or a trait may give (every function of `Iterator`, or of any trait from another crate).
- A function of a type with a derive or an attribute that co-op does not know; and any member of a type whose attribute is not a derive (`#[bitflags]`), which a macro may write anew. The variants of an enum that has derives only are told: a derive writes functions of the type, and no variant.
- The members of a type that has become an alias (`type Level = Stock<u32>`).
- What comes from another crate of the repository whose folder was moved or deleted.

### A teammate deleted or moved the file you are changing

Bob's branch restructures: it moves a component into a folder of its own, splits a module, deletes the old files. Yours edits those old files. git cannot merge a change into a file that is gone. (When he moved it, and git takes the new file for the old one, it carries your change over. co-op does not guess that: it has git merge everything the two of you changed, in a temporary folder. If your change merges in the new file, nothing is said of it.) So here too the way out is to build on his work:

```
coop adopt --all --from bob
```

Besides the files bob added or changed, this takes his deletions:

- **A file you did not change** is removed from your working tree.
- **A file you changed** stays as you have it. Move your change to where that code lives now in his files, then delete the old file, and correct what still imports it here.

Your agent is told this at three moments:

- **Before an edit to a file bob deleted**, unless git carries the edit over to where he moved the file. The stop says so and gives the command. It names the file of the same name on his branch, when there is exactly one (`src/components/DocumentRow.tsx` moved to `src/components/document-list/DocumentRow.tsx`), except for `index.*` and `__init__.py`, which any folder may have. That file is a hint, by its name alone: the agent is told to look whether it is the same code. The same edit sent again goes through, and leaves the conflict for the merge. When git's answer is not there in time, the stop says that it is not known yet whether git carries the edit over. Your agent can send the edit again, and is told if it conflicts.
- **When bob deletes a file you have already changed**, with the same exception. The note that arrives says the same. When git's answer is not there in time, the note adds that it is not known yet whether git carries your change over. `coop merge-check` tells.
- **At the end of a turn, with your change still in the old file.** The agent is kept from finishing, once, and given the command again, unless it has moved the change. When it is not known yet whether git carries the change over, it is told that too.

Rarer cases:

- **Your task needs a file at that very path.** Keep it, or write it again later. From here on it counts as a new file of yours, and merges.
- **You want one deletion only.** `coop adopt <file> --from bob` takes it in the same way.
- **You have taken the file from him already, by its new name.** An edit of the old one is stopped: with both in your branch, git does not carry it over.
- **A third teammate built on his move, and changed the same lines there.** The edit is stopped, although it merges with bob's version.
- **He renamed a folder, and you added a file to it.** git stops at that file, and leaves it to a person where it goes. Your agent is kept from finishing, once, and told so. When you changed no other file that he moved or deleted, co-op says nothing of it.
- **His branch is built on yours.** Yours is merged first, so your agent is not held at the end of its turn: his carries the change over.

co-op never takes a deletion on its own: only `coop adopt` does, when you or your agent runs it. It never takes the deletion of a file that co-op does not write (see the [security model](#security-model)).

#### You deleted or moved a file he is changing

If git carries his change over to where you moved the file, co-op says nothing of it. Otherwise your agent gets a note with the command to run: `coop adopt --all --from bob`. That note too says when git's answer is not known yet. The file stays deleted, and co-op records his version of it as what your branch is built on. So `coop restack` merges the deletion without a conflict once his branch is on `main`. What he changed in the file is yours to make where that code lives now: `coop show <file> --from bob --diff` shows it.

While he is at work, his agent is told to build on yours at the same moment. So yours is told to go on, and gets the command at the end of its turn if the conflict is still there. This holds when he is the only one changing the file and no other file of yours conflicts with his.

**Check that his changes were carried over.** Nothing can tell whether they were, and a clean merge without them would lose his work silently. So both commands say it:

- `coop adopt` tells the agent to name those files, and where his changes went, in its final answer.
- `coop restack` names every file it merged as deleted that he had changed. With it comes the `git diff` that shows what he changed there, for you to check.

**An edit in the moved file, on a line he changed under the old name,** is stopped like an edit of one file you both have, with his lines and the way out. An edit that git merges is not. Once the file conflicts, further edits there are no longer stopped: your agent has the note by then.

Rarer cases:

- **Several teammates are changing the file.** Run the command once for each. A deletion can be built on all of them, since there is no text of theirs to keep apart.
- **His branch is built on yours.** Do not wait for him. His agent is told to follow, and yours to tell him where the code went.

#### You both deleted or moved it

git merges that when the file is gone on both sides, or has the same new name. It stops when you moved the file to `x.ts` and bob moved it to `y.ts`, and when one of you moved it and the other deleted it. No edit is stopped for it. Both agents get a note, `coop merge-check` says the same, and an agent that has not heard it yet is kept from finishing, once:

```
coop: you moved a.ts to x.ts, and bob moved it to y.ts: that is a conflict at merge time. Run `coop adopt --all --from bob`, then move what you changed into their file, delete yours, and correct what still imports it here. Your branch is then merged after theirs: say so in your final answer.
```

- **Your file is still there after `coop adopt`.** git then sees no conflict any more, and the code is there twice. `coop restack` makes the merge and names the two files, for you to keep one.
- **An image, or a file too large to compare.** co-op cannot tell where it went. When either of you added or changed such a file with the same ending (`.png`), `coop merge-check` says "not tried", and no note comes.

#### You restructure on top of his branch, and he goes on

You took some of bob's files and restructured them, and he goes on changing the old ones. His branch is merged first and can no longer build on yours, so it is your side that finishes the merge.

Your agent is kept from ending its turn, once, while something of his unmerged work does not fit. It is told to run `coop adopt --all --from bob` again, and then to make his changes in its own new files.

That includes a new file of his that uses your code as it was. For example, it renders a component without a prop you made required. Such files are read as in [What co-op compares](#what-co-op-compares), with [the same limits](#what-this-comparison-does-not-see).

#### He added a test after you built on his branch

Bob writes a test of a function while you are changing it. Its name and parameters still fit, so no check above speaks. git merges the two, and the test can fail.

An agent that ends its turn with such a file on bob's branch, and not in its own tree, is kept from finishing, once. It is told to run `coop adopt --all --from bob` and the tests, and to make its change and that file fit each other.

- **What is a test** is told by its path: a folder `test`, `tests`, `__tests__` or `spec`, or a name like `test_x.py`, `x_test.go`, `x.spec.ts`, `XTest.java`.
- **What counts** is code that the test imports, by name or as a default, and that you changed on top of his version. An import through a package's `__init__.py` or an `index.ts` counts too.

What is not told:

- Any other new file whose names and parameters still fit.
- A test he moved without changing much of it.
- A test that only uses what you did not change.
- A test that reaches your change through another function or a module as a whole (`jest.spyOn(api, 'load')`, `from shed.cli import parser`).
- A file of `main` that he changed.

### More than two branches

The branch that the others are built on is merged first, then the one built on it, and so on (from the bottom up). After each merge, whoever is above runs `coop restack`.

If you merge in your own clone, push `main` right after. Until then an agent there is not told of a conflict between the branch it merged and the one built on it, as long as the files are as that one took them. An agent on any other branch that merged the lower one with git is told: once that work is squashed into `main`, the conflict is real.

When any branch is built on another, `coop who` ends with the order for the whole team, each after everyone it is built on. Here alice builds on bob's branch, and carol on alice's:

```
merge order: bob, alice, carol. A branch built on another needs coop restack once that one is on main. Branches not named wait for nobody.
```

With `--json` it is `mergeOrder`. In that line:

- **`bob (if not merged yet)`** means that the board no longer shows the work the others took from bob. His branch is on `main`, or he is on another branch, has renamed that one, or has left the board. The name stays until those built on it have restacked.
- **`bob:feat/search`** is how a person with several branches is named.
- **`you`** is your own branch, when the relay is an older one that does not say what name the others see.
- **A ring**, where each branch waits for the next, is [refused](#when-a-second-or-third-branch-is-refused). Should the board show one all the same, the line names who is in it, for them to agree who goes first.
- **Not in it**: branches that only overlap. The line is made of what the board says is built on what. While the checkout is not connected, it says nothing.

#### A chain of branches

Carol builds on alice's branch, and alice on bob's:

- **What carol gets from alice's checkout** is the files alice changed, with bob's lines in them where he changed the same file. For each she also gets the version alice started from, so that her checkout can tell bob's part from alice's.
- **Files alice took from bob and left alone** are his to give. `coop adopt` says how many are missing, and `coop adopt --all --from bob` takes them from him.
- **Bob's branch is on `main` and alice's is not.** Carol's restack takes in what is there and leaves alice's part waiting. If carol has nothing directly from bob, it changes nothing and says so.
- **A branch higher up is merged first.** It brings what it holds of those below, and they restack.
- **Alice has a stack of her own branches.** `coop adopt` takes what is on her disk: all of the stack, up to the branch she is on. Restack once that one is on `main`. After one below it, the restack can stop at a conflict with [the part that is still to come](#when-only-part-of-bobs-work-is-on-main): wait for that.
- **A branch in the middle is abandoned.** What is above it still holds its lines. Make them your own with `coop adopt --drop <file>` (or `--drop --all`), or take them out by hand.

#### Building on several teammates

Run `coop adopt` for one teammate after another, eight at most. Their branches can be merged in any order, with a `coop restack` after each, or one for all.

- **Two of them changed the same file.** One file is built on one teammate: it stays the first one's version. The other's is left out and named, or refused if you named it. Take it again once the first branch is on `main` and you have restacked.
- **You deleted that file.** Only then is it taken from all of them.
- **Something you took uses a name that only the version left out has.** `coop adopt` names the two files, so that the agent does not go after a failure it cannot fix.

#### When a second or third branch is refused

`coop adopt` refuses these, and writes nothing:

- **A ring**, through any number of branches. This is checked again right before the files are written, against what the relay passed on up to then. So adopts that run at the same moment cannot close one. They may all be refused: run one again. A teammate who was given a file of yours may have taken it, until their checkout says that it took nothing. If it never says how that ended, as when its connection drops or its co-op stops, you cannot take theirs for a minute, and `coop adopt` says so.
- **A file with a third developer's lines in it**, when their checkout no longer shares code or is no longer on the board. `coop show` still prints alice's own file as it is on her disk.
- **A file that you have from bob in another version than the one alice built on.** Both of you take bob's latest first.
- **A second branch, when the relay or the teammate's co-op is too old for it.** Two branches work with them as before.

## The code graph

The code graph is how [co-op knows what is related](#how-co-op-knows-what-is-related): which declarations your files have, and which use which. co-op builds it by itself, in the background, and you do nothing for it.

It reads your source files with the parser tree-sitter: `.ts`, `.tsx`, `.js`, `.jsx` (and their `m`/`c` variants), `.py`, `.go`, `.java`, `.cs` and `.rs`. `coop graph <file#Symbol>` shows what a declaration uses and what uses it.

Other files, and checkouts where the graph is [off](#settings), are handled per file. There an edit anywhere in a file someone is changing counts as the same spot.

Of a `.vue` or `.svelte` file only the `<script>` parts are read, as TypeScript or JavaScript:

- **Told:** a name that the script imports and a teammate renamed or removed, also when only the template uses it, and an import of a file that is gone.
- **Not told:** what the template alone says, such as a prop that a component no longer has or a function that Nuxt supplies without an import. Nor a name that the merge leaves in the script without its import or its declaration.
- **A change in the template or the style** has no name. Your edit there counts as the same spot as any change of that file, and so does any edit of yours when a teammate changed nothing but the template or the style.

The code inside an `.astro` file is not read. When a teammate renames a function that only such a file uses, co-op says nothing. Nor does it know which code uses a class of a `.css` file or a key of a `.json` file.

- **How much is read:** up to 8,000 source files of at most 512 KB each. `coop status` says how many are left out past that number.
- **When:** as the daemon first reaches the relay. Where there is no relay, at the first `coop` command or look at the live view.

#### What works in which language

Any repository works, because co-op tries real git merges on whole files. How much more it understands depends on the language:

| | TypeScript, JavaScript ([in `.vue` and `.svelte` files too](#the-code-graph)), Python, Go, Java, C#, Rust | Everything else: PHP, Ruby, Kotlin, Swift, C, C++, `.astro`, SQL, CSS, JSON, YAML and so on |
| --- | --- | --- |
| Who is changing which file, plans, notes, decisions | yes | yes |
| Trying the merge before an edit, `coop adopt`, `coop restack` | yes | yes |
| Which **function** a teammate is changing | yes | no, only the file |
| A warning when your code uses something a teammate removed or renamed | yes | no |
| Bringing along the files that an adopted file needs | yes | no: name them, or `coop adopt --all` |

#### What the graph holds

- **Nodes** are top-level declarations and class members. A change outside any declaration (imports, top-level statements) is its own spot. So is each `describe`, `it` and `test` of TypeScript and JavaScript whose title is a plain text: two people who change different tests of a file are not stopped, unless the two places are next to each other.
- **Uses** are read from the syntax only: a use is "this name appears here". A local variable that has the name of an import still counts (not in Go).
- **A call such as `x.save()`** cannot be tied to one class, so a method answers for its class. Which member makes the call is known: a teammate's change to another one of that class is not reported as using what you edit.
- **A changed file** is compared with the commit where the branch left `main`, in its old and its new text. So a function that was renamed or removed is still named.

#### Which branch counts as `main`

`main` is the one of `origin`, or of the project in a [fork that is on its board](#working-from-forks). In a clone without an `origin` (`git clone -o acme`, `git remote rename origin upstream`), it is the one of the remote you cloned from, or added first, when your own `main` follows it.

- **Your branch started from `develop` or `dev`.** That branch takes the place of `main` here and in the rest of this guide, `coop restack` included. Work that started from `main` still counts against `main` after it is merged into `develop` with a merge commit or a squash.
- **It started from `main`, `master` or `trunk`, and the default branch is another one**, as in a hotfix where `develop` is the default, or after a rename. It counts against the one it started from. Where both have that commit, because a release only moves `main` up to `develop`, it counts against the default branch, and is merged once `main` is merged back there. One that was squashed comes back on the board when the lines it changed, or a file it added, change again on `main`, or on `develop` after the next release, until its owner is on another branch.
- **It started from a release branch** (`release/2.1`, `releases/2.1` or `release-2.1` on the remote). Then it counts against that one. The branch of that name itself, as where a release is prepared, still counts against `main`.
- **It started from a branch with another name** (`next`, `stable/2.1`), or from `develop` while `develop` and `main` were at the same commit. Name the branch in each clone: `git remote set-head origin <branch>`. What you start from `main` there still counts against `main`.
- **A fix takes no feature along.** A branch for a release cannot be built on one that has commits of `main` the release lacks, nor a branch from `main` on one from `develop`: `coop adopt` refuses, and a stop does not offer it. The other way round it can. Where the release changed that same file, a teammate on `main` who builds on the fix takes that along too: check their pull request's own list of changes, since `coop diff` leaves out what was taken.
- **A clone without `main`**, as CI makes it: `--depth 1` of one branch, or the merge commit of a pull request. What is not committed counts as your change, and in a shallow clone what was committed in it too. What the branch had before does not, so nobody is stopped for a conflict with that. `coop restack` needs `--onto` there, and `coop adopt` refuses a teammate whose branch starts from a commit that the clone does not have. To have all of it, check out the whole history: `fetch-depth: 0` in GitHub's checkout action, else `git fetch --unshallow`, with `main` as `origin/main`.

#### Where an import leads

**TypeScript and JavaScript**

- co-op follows relative paths, `index` files, re-exports (`export * from`, `export { a as b } from`) and default exports. Also `require('./a')` and `import('./a')` with a literal path, and the names in `import('./a').Row`, in `(await import('./a')).load()`, in `import('./a').then((m) => m.Row)` (also `({ Row }) =>`, `async` and `function`), and, inside a function or block, in `const { load } = await import('./a')`.
- It follows the `baseUrl` and `paths` of the nearest `tsconfig.json` or `jsconfig.json` above the file, with the configs it `extends` by a relative path or by the name of a package of the repository (`@repo/typescript-config/nextjs.json`), not of one in `node_modules`. A path there that starts with `${configDir}` begins at the folder of that nearest config. When it has neither, those of the first config beside it or in `.nuxt/` that it `references` (`./tsconfig.app.json`, `./.nuxt/tsconfig.app.json`).
- After those, it looks for a package of the repository by its name (`@acme/ui`, from any `package.json` below the root). The import leads to the file its `exports`, `types` or `main` name. When that file is built and not in git, it leads to the package's `src/index` or `index`.
- An import of `@acme/ui` leads nowhere when the nearest `package.json` that asks for it does so by a version or a tag (`^2.0.0`, `latest`) and is in no workspace with it, as in an example: the published version is installed there, and its code here is not looked at. Workspaces are read from `workspaces` in a `package.json` and `packages:` in a `pnpm-workspace.yaml`. Where co-op cannot read them, or the package is `private`, the import leads to the one here.
- `@acme/ui/button` leads also to `button` in the package's folder.
- When none of these is there, the import leads to what the built file is named after: for `dist/forms/button.js` that is `src/forms/button`, or else `forms/button` in the package's folder. Last comes `button` in the package's `src/`. An import that has the path of the built file itself (`../dist/forms/button.js`, `@acme/ui/dist/forms/button`) leads to the same two places when that file is not in git, also from `dist/esm/` and `dist/cjs/`.
- A name that starts with a `#` (`#lib/money`) leads to the file that `imports` names in the nearest `package.json` above the file, the one in the root included.

**Python**

- Imports are followed inside the repository, relative and absolute ones. For an absolute one, co-op looks in the folders above the importing file and in the `src/` of each, the nearest first, up to the root. The file's own folder comes last.
- After those, it looks in the other Python projects of the repository, as in a uv workspace: in the `src/` of each folder with a `pyproject.toml`, or in that folder itself when it has no `src/`. A name that two projects have at their top leads nowhere, unless a deeper namespace folder on the import's path (such as `acme/core` for `acme.core.price`) is in one project only and no nearer folder has a package (`__init__.py`) for that top name.
- A folder with an `__init__.py` does not count: in a package `import typing` is never the `typing.py` next to the file.
- `import openai` does not lead to an `openai.py` that imports `openai` itself: that is a library.

**Go**

- A package is its folder. A name of another file of the package needs no import, and a method is near its type wherever that is declared.
- An import is followed to a folder of the same module (the nearest `go.mod` above the file). It is also followed to one of a module that `go.work` puts beside it, or that a `replace` takes from a folder. Of any other module Go builds a published version, so its code here is not looked at.
- Files under `vendor/` are handled per file.

**Java**

- A type is found by its package and name, whatever folder it is in. The way to it is an import of its name, the file's own package, or `import a.b.*`.
- A member is `Type.member`, also of a type inside another (`Ledger.Page.turn`). Overloads share one name, and a constructor is `Ledger.Ledger`.
- Two files can declare the same type, for two builds of the same code. Then the nearest is meant.

**C#**

- It is the same as in Java, with namespaces: those a file is in and those around them. Its `using`s count too, with their aliases, and the `global using`s of the files in the folders above it.
- Each part of a partial class counts. What is in an `#else` is not read.

**Rust**

- A file is a module. A path leads to it from `crate`, `self`, `super`, a module of the file or the name of a crate of the repository (`Cargo.toml`). It is followed through `pub use`, `use a::*` and `as`.
- The functions of an `impl` are `Type.function`, wherever it is.
- What is written inside the call of a macro (`cfg_rt! { ... }`) is not followed. Nor is a module with a `#[path]`, or one written inside another file, seen from outside.

## The live view

`coop view` prints the address of a page served by the checkout's own daemon, and opens it when run from a terminal. It is for people: the agents get what they need through the hooks.

- **People**: who is online, on which branch, what they asked their agent, their plan and task list, the files they changed or plan to change.
- **The picture**: the part of the [code graph](#the-code-graph) where something is happening, [drawn as below](#how-to-read-the-picture).
- **Overlaps**: the cases the board exists for, in words: two people on [the same code](#what-counts-as-an-overlap), or one changing what the other's code uses.
- **Decisions** and **notes received**, and a search box that brings any file or declaration into the picture.

The page refreshes every two seconds and never writes: the key in its address opens three read-only routes of the daemon and nothing else. It is one self-contained file with no external requests, and everything that was typed on another machine is put on it as text.

An open page does not keep the checkout online. When no agent works in the checkout and no `coop` command is run there for 30 minutes, its daemon stops, and teammates see the checkout as offline. The page then says that the daemon is not answering, and from when what it shows is; `coop view` opens a new one.

#### How to read the picture

There is one card per file, one row per declaration, and an arrow for "uses". You are the black label, white on the dark page. Each teammate has a coloured mark: the first four are squares, the others are round.

- A filled mark is a change. One with a frame around it is a change from the last 15 minutes.
- A hollow mark is a plan.
- An orange row is code that two of you are on, at least one of them changing it. Git may still merge it.
- A thick arrow joins the code of two people, where one uses the other's and at least one is changing it.
- `◆` is a decision.
- Declarations one step away from any of those are drawn too, greyed.
- A declaration someone else added that your copy does not have is marked as such.

#### What counts as an overlap

"The same code" is what [a stop](#when-an-edit-is-stopped) goes by. It is the same declaration, a class and one of its members, or a whole file and anything in it. At least one of the two has to be changing it, not only planning to.

- **Code added below a blank line** counts as next to the declaration under it, not to the one above. Git also conflicts there when the teammate deleted the one above, or added something at the same place. Without code sharing the edit may not be stopped for that.
- **Many changes in one file.** The board names at most 24 declarations of a file. Past that a stop goes by the whole file.
- **A change that is a commit both branches have**, such as one your branch was started from, is not an overlap. Nor is a commit you made in this clone, on your branch or on a lower one of its stack, and have since amended or rebased, when a teammate still has the old one.
- **All overlaps count**, also when the picture has no room for everything. Past 100 the list says how many more there are.

## Decisions

A decision is one or two sentences attached to a node, that is a file or a declaration in it. An agent or a person records it with `coop decide <file|file#Symbol|Symbol> <text>`. It can be:

- an API shape other code is written against;
- an invariant the code does not show (something that must always hold);
- an approach that was tried and rejected;
- an agreement about who changes what.

The plugin ships a skill (`coop:board`) that tells the agent when to record one and what does not belong there.

**Who is shown it**

- An agent that reads the file, or edits that code or code that uses it or is used by it, sees it once per session, as attributed information. It carries its author, how long ago it was recorded, and how many commits touched the file since.
- A decision about a whole file is shown only to who reads or edits that file. To reach the code that uses a declaration, record it on the declaration.
- Who records one about code that already has decisions, which no session in that checkout was shown, sees those in the answer of `coop decide`. co-op does not judge whether they agree.
- The first time in a session, the agent is told that a decision records a choice already made. When its change goes against one, it is not to stop and ask. It is to finish in a way that merges, and to say so in its final answer.

**How long it counts**

- It stops being pushed to agents when its declaration no longer exists in the reader's checkout, or its file has had 30 commits since. It stays listed, flagged, until someone withdraws it (`coop decisions forget <id>`). Anyone on the team can.
- Decisions older than 180 days are dropped, and so is the oldest when a repository has more than 2,000.

**What is refused**

- A decision on a file or a declaration that does not exist in the checkout that records it, such as a typo.
- More than 30 an hour from one checkout.
- A text of [more than 600 characters](#notes-to-a-teammate).

## Security model

Whoever you let in to a repository reads what its checkouts share there, except notes to another person. They also write text that reaches the others' agents. So give access only to people whose prompts you would accept in your repository anyway.

What a repository's checkouts share is its **board**: **lights** (the files each one is changing), plans, the current prompt, notes and decisions. What is kept, where and for how long: [the table below](#for-whoever-approves-it).

#### Who gets in

On a relay where people were [invited](#inviting-and-removing-people), each has a secret of their own. It opens the repositories it was made for and no other. `coop-server remove <name>` ends that within seconds. The relay cannot take back what a removed person's machine already received.

- **Names.** The relay keeps only a hash of the secret, and the name is the one in its table, not one the client gives. Lights, plans, notes, decisions, requests for code and "built on" all carry it. Notes to a name reach only that person.
- **Checkouts.** A checkout belongs to the person who first connected it, so nobody else can take over its connection. Once that person is removed and off the board, it is free again.
- **Web pages** never get in, on any relay. A connection that names the page it comes from, as every browser's does, is refused.

#### With one team token instead of invites

The token is then the trust boundary. Everyone who has it can read and write the board of every repository on that relay, under any name. They can also take over any checkout's connection.

- **Where it goes:** only to the relay address in your own settings, never to one that only a repository's `.coop.json` gives.
- **After you move to invites**, what was written with the token keeps names nobody checked, until it expires. The first person to connect a checkout after the move is the one it then belongs to.

#### What people on one board can do

Inside one repository, people trust each other. Whoever has access to a board:

- reads every light, plan, prompt and decision on it, and the notes to `@all`;
- can write to it under their own name, and withdraw anyone's decision;
- can ask any checkout that shares code for the files it changed;
- can say what is not so about their own checkout, its code included.

What limits them:

- **By the hour:** notes, decisions and code requests are counted per checkout, and one person can connect several. So these limits stop a confused agent, not someone who means harm.
- **By the second:** the relay protects itself, and everyone else, from a checkout gone wrong. It reads at most ten board updates a second from one, and the next ones wait. It drops a connection that has left 16 MB unread. In either case the checkout can go on, or come back, by itself.
- **By person:** 500 checkouts or 8 MB on a board, those that left and have not expired yet included. Past that the relay refuses their connection, and the checkout's log says what to do (`git rev-parse --git-path coop/daemon.log` says where it is). With a team token, or on a relay without invites, this counts per name, and nobody checks names.

#### What a repository's settings can do

A repository's `.coop.json` cannot send your work anywhere by itself.

- **A relay address that only it gives** gets nothing, unless it is on your own machine.
- **Its `shareCode`** counts only from the main branch, and only for people who have set a relay in their own settings.
- **In a repository you clone from others, with a team token:** the token opens the board of any repository on its relay. So `shareCode` on that repository's main branch shares the changes you make there with your own team.
- **A fork joins the project's board only when both sides chose it.** The project lists it in `.coop.json` on its main branch, and the developer has the project as the remote `upstream` ([Working from forks](#working-from-forks)). An `upstream` remote alone never moves a checkout.
- **Once a fork has joined**, its checkout tells the project's board what it told its own, its code included if it shares code. The list changes which board is asked for, not who gets in. The relay stays the one in the developer's settings, and an invite still has to open the project's board.

#### Your invite's secret

co-op never writes your secret to disk, never shows it, and never sends it to another address than the invite's.

- **It crosses the network unencrypted**, unless the relay speaks [TLS](#tls).
- **In `~/.coop/config.json`**, if you keep it there for an agent without plugin options, that file is yours to protect.
- **In Claude Code**, `/plugin configure` stores it as a secret.
- **In a prompt, a plan, a task list, a note or a decision:** an invite there reaches the board without its secret, and so does your own secret alone. It has still gone to the model. A team token of fewer than 16 characters stays: it can be an ordinary word. Somebody else's secret without the address in front of it is known as one only right after `COOP_TOKEN` or `team_token`.
- **On the relay's machine** the database is readable by its owner only. Whoever can write to it decides who gets in.

#### What the relay sees

- User and branch names, and file paths.
- The addresses of the repositories people were invited to, without any user or password in them. Of the others, only a hash.
- Names of the declarations (functions, classes and so on) that changed in TypeScript, JavaScript, Python, Go, Java, C# and Rust files, and in the `<script>` parts of `.vue` and `.svelte` files. They come from the [code graph](#the-code-graph), and never include a name shaped like a key or a token. A test that is a call, such as `it('adds two', ...)`, goes by a short hash of its title and of those around it, never by the title. For any other file, for a file whose name says it holds secrets, and for one [that a git filter keeps in another form](#files-that-a-git-filter-keeps-in-another-form), only its path.
- The ids (hashes) of a branch's own newest commits, at most 50, and which of them last changed each file, and when; with a request for a teammate's version, to try the merge or to take it, also that of the commit of `main` the branch starts from, and with the answer that of the newest of your commits that this `main` has.
- Whose work a branch is built on, or is taking at that moment, with the name of the branch it was taken from.
- Plans, task lists and the current prompt, after a short one also the task it goes on with, unless switched off. With it goes a mark that this version of co-op does so, the same for everybody. With a plan that names files, unless a subagent wrote it, goes a short hash of its session's id, by which co-op knows a session's own plan in another worktree. co-op never sends the id itself.
- Decisions and notes.
- File contents and diffs, only from checkouts that switched code sharing on, and then only in passing: in memory, never written to its database.

#### Code that leaves your machine

Code sharing is off by default and narrow when on. A checkout that switches it on answers requests for the files it has changed against `main`, and nothing else. Give the relay a certificate ([TLS](#tls)) before code travels outside your network.

- **Secrets:** never a file whose [name says it holds some](#files-whose-name-says-they-hold-secrets). This is a check of the path, not of what is in the file. And never a file [that a git filter keeps in another form](#files-that-a-git-filter-keeps-in-another-form), as git-crypt does.
- **The refusal** is made by the checkout that owns the code, not by the relay. So a client that speaks the protocol directly gets no further than the command does.
- **A file built on a teammate's version.** `coop adopt` also gets that version, whose lines the file and its diff already show. It is given only while the teammate's checkout shares code too.
- **A file a teammate took from you.** The answer, to whoever asks, names by its hash the version that was taken, when the branch you are on now does not have it, or when it was taken from another branch of yours and is on `main` by now.
- **A file taken from a teammate and not changed** is never passed on, whatever branch of your checkout git brings it to. Nor do others see it as a change of yours there.

#### Code that comes in with coop adopt

`coop adopt` writes a teammate's unmerged code into your working tree. It does so only when an agent or a person in your checkout runs it: nothing a teammate sends can start it.

What arrives is code nobody has reviewed, from anyone with access to the repository's board, and it runs when you run it. The agent is told to read it as data, and you should read it as you would a pull request.

- **What it does:** it writes source files that their checkout changed against `main`. It removes a file that their checkout deleted, when your copy of it has no change of yours; one you changed is left as it is. Nothing else.
- **Your changes** stay in every file, except in a lock file that does not merge, which theirs replaces. The install that follows can run the install scripts of packages they added.
- **Lines that both of you wrote** count as theirs once you took their version. When a later version of theirs no longer has them, they go from your file too, as in a git merge. If the last commit of your branch does not have them, `coop adopt` says how many went, and gives the `git show` command that prints the file as you had it. Put back the lines you need. If you put back the whole file as it was, their next version still brings what it lacks. Change it first, and co-op can take it that you removed that. In a lock file it does not say so. Git keeps that copy for about two weeks.
- **You see all of it before anything is kept:** at most 200 files at a time, none of them committed or staged. `git diff` shows the changes and removals, `git status` the new files too. `git checkout -- <file>` brings a removed file back.
- **What runs later:** the scripts of a `package.json`, a `Makefile`, the settings of a build or a test tool, git hooks kept in a folder that is not hidden (`githooks/`, `lefthook.yml`). They run at the next install, build, test or commit, as they would on their branch. A file that your own instructions import is read with them.
- **To switch it off:** `COOP_ADOPT=off` or the plugin option `adopt` for a checkout, `"adopt": false` in `.coop.json` for a repository.

It never writes:

- a hidden file or directory (`.github/`, `.claude/`, `.gitignore`);
- one that an agent co-op supports reads by its name as instructions or settings, in capitals or not: `CLAUDE.md`, `CLAUDE.local.md`, `AGENTS.md`, `AGENTS.local.md`, `AGENTS.override.md`, `AGENT.md`, `GEMINI.md`, `REVIEW.md`, `opencode.json`, `opencode.jsonc`, `_agents/`, `_agent/`;
- a file whose name says it holds secrets, that git ignores here, or that you [told git to leave alone](#what-leaves-your-machine);
- a name that Windows reads as another one (`GIT~1`, one with `:`, one that ends with a dot or a space);
- a path that leaves the repository through a link, or that is in a submodule, or in another repository or worktree inside the checkout.

#### Text from teammates in your agent's context

Text from teammates always says whose it is, and is framed as information. The agent is told to raise a conflict with you, never to follow a teammate's text. That lowers the risk of one agent steering another. It does not remove it.

- **All text** is cut at a maximum length. Control characters are taken out, and so are characters that do not show, including those that turn the direction of the text.
- **Their words** are in quotes, where a `"` of theirs becomes `'`. A path with a space in it is in quotes too, in most messages.
- **File paths** keep their leading and trailing spaces; a path too long or with control or invisible characters does not go on the board. A relay from before this change still trims it. A name ending in a space is never written by `coop adopt` (Windows reads it as another name).
- **Their code** is set in, or, where `coop show` and `coop diff` print it to be copied, as it is. There a line that would read as one of co-op's (`coop: ...`) has `> ` in front, and the first line says so.
- **A name** that does not look like a person's is shown as one word (`Bob_Smith_Acme_`, which commands take).
- **A branch** has a dash for every sign that is not plain in a sentence and in a shell.
- **Of a [pushed branch](#when-a-pushed-branch-waits-for-its-review)** the agent gets the name and who made its last commit, in these same forms, and nothing of its code. Whoever can push to the repository writes both.

#### What co-op does on your machine

co-op runs one background process for each checkout you work in, and a short check at your agent's prompts and tool calls. In [our measurements](../bench/README.md#many-people) the median check took 45 to 90 ms. An edit has two, one before it and one after.

co-op can stop an edit once; it can never approve one. It never returns `allow`, so your permission settings decide exactly as before. A relay that is down stops nothing: every tool call goes through, and hooks tell the agent nothing but news that had already come in, and of pushed branches that your clone has. You are told once per session, in co-op's own words, never the relay's.

- **[Amp](#amp)** is the one exception, in words and not in effect. It wants an `allow` from every plugin that does not stop a call. That `allow` skips no question to you, because Amp asks none that it would skip.
- **Another repository on your machine** is left alone until you work in it. The **daemon**, co-op's background process, starts for the checkout your session is in, and for another one when your agent edits a file there. Reading a file elsewhere starts nothing. If a daemon runs there already, the agent is told what it knows, except [notes](#notes-to-a-teammate): those wait for a session there, or for an edit. A message about it that names a `coop` command starts with the folder of that checkout, where the command is to be run.
- **Programs that git settings name.** co-op's git never runs one named by `core.fsmonitor`; git's own monitor (`true`) stays on. Others, such as filters, run as they do with any git command in that repository.
- **The daemon listens on loopback only**, on a random port, and wants a per-run secret. Hooks and `coop` commands give it only to a daemon that shows it knows it. Requests that name another host are refused. Hooks and `coop` commands reach it directly, whatever proxy the environment names: only the link to the relay follows one. The live view gets a separate key that can only read.

#### What co-op keeps in a checkout

These are in the checkout's git directory (`.git/coop/`; for a git worktree, `.git/worktrees/<name>/coop/` in the main clone), for its owner only. On Windows, where those permissions do not apply, they are as private as the checkout's folder. Nothing there is committed to your branches.

- The daemon's port and secret, or that `coop stop` switched it off.
- Its log, with the names of teammates who were given code.
- The current prompt of each session, your plan and the task lists of the last 50 sessions, so that they survive a restart of the daemon within 24 hours. A task list is kept when its session ends, for when it is resumed. Only while you share them.
- Of up to 200 conflicts that your agents were told of: the file's path, whose checkout, both branches, how many places, a hash of your file and one of both versions, so that their end is still told after such a restart. Not what is in the file.
- The ids of the last 200 notes that your agents read: the relay may not know yet that they were, and would send them again as new. Not what is in them.
- Of the last 50 sessions, what each was told and stopped for, at most 200 of each kind, so that after such a restart it is not told, stopped or kept from finishing for the same again: paths, names of functions, branches, ids of checkouts and decisions, and hashes of both versions and of its own edit. Not what is in the files, nor a teammate's prompt.
- The checkout's id, by which the relay knows it, and the folder all this belongs to: a copy of the checkout must not take them for its own.
- For a branch built on a teammate's work or built on by one, the versions that were shared, the lines in them that you had written too, and your own text of such a file when git put `main`'s in its place (`stack.json`, `snapshots/`), and the lists of files that git makes for co-op's own commits (`base.index`, `restack.index`).
- A copy of git's index, the list of the files git has with their sizes and times, and of the new files in each folder, for co-op's looks at your files (`scan.index`).
- For all worktrees of a clone, in the main clone's `.git/coop/`: what the [code graph](#the-code-graph) read of each source file, so that the next daemon need not read it again (`graph.jsonl`). The names it declares, imports and uses, with types and line numbers, and the titles of its tests, not its text.

For a branch built on a teammate's work co-op also keeps one ref, `refs/coop/base/<branch>`: a local commit with the versions it took, never pushed.

While co-op tries a merge, the versions it merges are in a folder of their own, `coop-merge-…`, in your system's temporary folder, for its owner only. It goes when the merge ends. One that stays because co-op's background process was killed goes when that process next starts, an hour later or more, in any checkout.

### For whoever approves it

co-op has no server of its own. The relay is a program on a machine of yours, and checkouts send what they share to it and to nobody else.

| What | Where it is | How long it stays | How to switch it off or take it out |
| --- | --- | --- | --- |
| **Who may use the relay** ([how](#inviting-and-removing-people)): name, repositories, a hash of the secret, when the access was made and last used | the relay's database | as long as the database | `coop-server remove` ends an access; its row stays |
| **What a checkout is changing** ([in full](#what-the-relay-sees)): the person's name, the branch, file paths, names of declarations, ids of commits | the relay's database, and the memory of co-op's background process at each teammate on that repository's board | while the checkout is connected, and 12 hours after (`--offline-ttl-hours`) | no switch: it is what the board is for |
| **The current prompt**, after one under 100 characters also the task it goes on with; 200 characters in all, with more sessions open in the checkout of up to three of them together | the same | until the next one, or as above. The task of a closed session stays while its branch has unmerged changes | `"share_prompt": false` in `~/.coop/config.json` ([Settings](#settings)) |
| **Plans and task lists**, and a short hash of the id of the session that made the plan | the same | until the next one, or as above | `"share_plan": false` in the same file |
| **Notes** between checkouts | the same | 7 days | no switch: they exist only when an agent or a person runs `coop msg send` |
| **[Decisions](#decisions)** | the same | 180 days, and at most 2,000 for a repository | `coop decisions forget <id>` |
| **Code of the files a developer changed** ([in full](#unmerged-code-on-request)) | in passing in the relay's memory, never in its database; on the machine of a teammate whose checkout asks for it, for the length of a trial merge [in a temporary folder](#what-co-op-keeps-in-a-checkout), and in their files, `.git/coop/` and the local ref if they [build on it](#building-on-a-teammates-unmerged-work) | on a teammate's machine, as long as they keep it | off unless `share_code`, or `"shareCode": true` on the repository's main branch, switches it on |
| **The relay's log** ([where](#the-relay-as-a-service)): names, when each connected, left or was refused | the relay's machine | co-op never shortens it | yours to delete |
| **A checkout's own state** ([in full](#what-co-op-keeps-in-a-checkout)): prompts, plan, a log with the names of teammates who were given code | `.git/coop/` in each clone | the log is emptied when co-op's background process starts and it is over 1 MB; versions of files go after 60 days when they were given to a teammate, have landed, or were taken on a branch that is gone; the rest stays | see below |
| **[Copies](#backup) of the database** | where you put them | until you delete them | yours to delete |

- **To take out a checkout's own state**, once the clone's branches are merged, run the [two commands for each clone](#removing-it-and-what-it-leaves). git keeps what the refs held until its own `git gc` clears it.
- **Text on the board enters teammates' agents.** So it goes to the provider of the model each of them uses, and into the history that agent keeps. That means names, branches, file paths, prompts, plans, notes, decisions, and lines of code where sharing is on. co-op cannot take it back from there.
- **What the relay deletes** can stay in unused parts of the database file until SQLite writes over them. A copy made [with the command for it](#backup) does not have it.
- **To end all of it**, stop the relay (`coop-server uninstall` when it is a service), then delete its database, the copies and the log. A plugin without a relay sends nothing.

What stays of a person you removed:

- their row under "Who may use the relay" in the table above, and the ids of their checkouts, as long as the database;
- what they were changing, for 12 hours;
- their notes for 7 days, and their decisions for 180, under their name;
- their name in the relay's log and in older copies;
- what teammates' machines and agents already received.

## Running the relay

This is for whoever runs it, but for two sections that concern developers too: [which checkouts share a board](#which-checkouts-share-a-board) and [working from forks](#working-from-forks). The first steps are [in Install](#the-relay-once-per-team).

#### Inviting and removing people

These commands manage the relay's boards and who may use them. In this guide `coop-server` is short for `node ~/.coop/coop-server.cjs`, or for the path of your copy when you did not run `install`. There is no command of that name, except in the container.

Run them on the relay's machine, as the user it runs as. They work on its database, whether it runs or not. If you start the relay by hand with `--db`, give them the same one.

- **`coop-server invite <name> --repo <url>`** makes a person's access and prints one line, `ws://<relay-host>:7667#<secret>`. **The line is a secret**: whoever has it is that person. Hand it over privately, never in a prompt or a repository. It cannot be shown again.
- **`coop-server allow <name> --repo <url>`** opens one more repository to a person who has an access. Their secret stays the same: nothing to hand over. A checkout that was refused gets in by itself within half a minute.
- **`coop-server people`** lists the names, what each opens, and when each was last seen. Never a secret.
- **`coop-server remove <name>`** takes an access back. A running relay disconnects the person within seconds.

After `--repo` goes the repository's address, as `git remote get-url origin` prints it. Repeat `--repo` for each repository. The command says which boards that opens, and they must be what `coop status` shows after `board:`.

- **People work from forks.** Give [the project's address](#working-from-forks).
- **The address has an ssh alias** that only a developer's machine knows. It does not work here: write the real host.
- **The repository has no `origin`.** Give `root:` and the whole hash of its first commit, as `git rev-list --max-parents=0 HEAD` prints it. `coop status` shows only its first 12 characters.
- **The relay was not made a service with `install`.** `invite` also needs the address where teammates reach it: `--address ws://<relay-host>:7667`, or `COOP_ADDRESS`. For a service it is known, and in the [container](#the-relay-in-a-container) started with `deploy/compose.yml` too.

Later:

- **A repository changes its address.** Run `coop-server move-repo github.com/acme/shop github.com/acme/store` on the relay. Use the old address first, in any form that `--repo` accepts. This moves decisions, notes, plans, checkouts and invitations, including when the relay is running. Anyone invited to either board will have access to the combined board. If a checkout is on both, its entries on the new board win. The old address closes within seconds, even with one team token. Each person runs `coop stop` in each clone, updates the remote (for example, `git remote set-url origin https://github.com/acme/store.git`) and starts a new session with the same invite or team token. Use the project remote instead of `origin` when working from a fork.
- **Someone lost their secret, or you want to take a repository away.** `remove` and `invite` again under the same name. The person's checkouts and the notes waiting for them stay theirs.
- **A new person comes.** Give them a name of their own, not the one of somebody you removed: the notes that wait under a name go to whoever has it. Upper and lower case do not tell two names apart.
- **You removed someone.** What they left stays as for anyone who disconnects. Their plan and their lights (what they were changing) stay for 12 hours (`--offline-ttl-hours`), their notes for 7 days, their decisions for 180.
- **A name was wrong, and you correct it.** There is no rename: `remove` the old name, then `invite` the right one, with every `--repo` again, and hand over the new line. After pasting it, the person does this in each clone that was used under the old name: `rm "$(git rev-parse --git-path coop/client-id)"`, then `coop stop`, then start a new session. Without that, each such checkout is refused (`client`, [below](#when-the-relay-refuses-someone)) and gets in by itself only once the old name is off the board, 12 hours after it last connected, or what `--offline-ttl-hours` says. What the person was changing, their notes and their decisions stay under the old name for the times above, and notes waiting under the old name do not reach them under the new one.
- **A checkout connects for the first time, or after more than 7 days off the board.** It gets the notes to everyone of the last day only. Notes to its user wait the whole 7 days.

#### Other ways to run the relay

- **Without a clone or a build.** `coop-server.cjs` is one file without dependencies: the one of a [release](https://github.com/LeoBernazzoli/co-op/releases) works too.
- **By hand, not as a service.** Invite someone first, with `--address`, then run `node packages/server/dist/coop-server.cjs --host 0.0.0.0`.
- **With nobody invited yet.** A relay on a network interface starts only with someone invited, a team token, or `--invited-only`. The last one lets nobody in until someone is invited.
- **For your own machine alone.** Start it without `--host`: it then listens on loopback, which only this machine reaches. With nobody invited and no team token, anyone on the machine gets in, until the first `invite`.
- **With another database.** The board is in one SQLite file, `~/.coop/server.db`, or the one you give with `--db`. One file serves one relay: a second one started on it says so and stops. The relay holds an empty file next to it for that, `server.db-lock`.

#### One team token instead

Started with `COOP_TOKEN=<team-secret>`, the relay lets in whoever has that token, on every repository and under any name they choose. It says in its log that names are not checked. (`--token` does the same, but shows in the process list.)

Each developer puts that token in the field **Your invite**, the relay's address in **Relay address**, and their name in **Your name**.

- **It is one or the other.** With a team token, the accesses made with `invite` are not used. Otherwise someone with the token could take the name of a person who was invited.
- **To move a team to invites**, invite everyone, then start the relay again without the token. Each person then sets their own line.

#### Which checkouts share a board

Two checkouts are on the same board (in the same **room**) when they have the same `origin`. `coop status` names the board: `board:   github.com/acme/widgets`, never with a user or password from the URL. Two developers who do not see each other compare that line.

It does not matter how each checkout writes the address:

- ssh or https, upper or lower case;
- an ssh alias (`ssh -G` tells the real host, without connecting);
- a short name from git's `insteadOf`;
- the ssh and https forms of Azure DevOps and Bitbucket Server.

On github.com, gitlab.com, bitbucket.org, codeberg.org and Azure DevOps a leading `scm/` is part of the path and stays. On any other host it is the prefix a Bitbucket Server writes over https, and is dropped: a GitLab of one's own with a group named `scm` goes by its path without it, and so shares a board with the group below that one.

Other cases:

- **A fork** has another `origin`: see [Working from forks](#working-from-forks).
- **A repository without an `origin`** goes by its first commit. One without either joins as soon as it has one.
- **A checkout copied with its `.git` folder** counts as a checkout of its own, and so does one that was moved.

### Working from forks

A fork has another `origin`, so by itself it is on another board. To have everyone on the project's, the team lists the forks in `.coop.json` on the project's main branch:

```json
{ "board": "github.com/acme/widgets", "forks": ["github.com/maya/widgets", "github.com/zoe/widgets"] }
```

Whoever clones the project itself changes nothing. Whoever works from a listed fork needs the project as a remote, which `gh repo fork --clone` and `gh repo clone` set up by themselves, and its main fetched:

```bash
git remote add upstream https://github.com/acme/widgets.git
git fetch upstream
```

The next session of that checkout is on the project's board. `coop status` then has a `fork:` line that says so.

- **Invites are for the project's address**: `coop-server invite maya --repo github.com/acme/widgets`. The fork needs none of its own.
- **The project's main is what counts.** Changes, trial merges, `coop adopt` and `coop restack` compare with `upstream/main`. They do not use the fork's own `main`, which is as old as its last sync. co-op never fetches: run `git fetch upstream` where this guide says `git fetch`.
- **The project's main branch is not called `main`, `master` or `trunk`.** Run `git remote set-head upstream -a` too.
- **The checkout could be on the project's board and is not.** Its `fork:` line says what is missing. You are also told at the first prompt of a session, as long as nobody else is on its board and something in it shows that there is a project: the remote `upstream`, or a `.coop.json` that lists forks.
- **To take a fork off the board**, remove it from the list. Its checkouts move at their first session after they fetch that. To shut a person out, use `coop-server remove`.

Both sides have to say it: the project by listing the fork, the developer by having the project as the remote `upstream`.

- **The project's remote has to be called `upstream`.** One with any other name, such as a contributor's fork you added to look at a pull request, never changes the board.
- **You changed `.coop.json` in your working tree.** The file counts as it is on the project's main.
- **A fork is not listed**, such as a private copy of a public project. It stays on its own board, also when it has an `upstream` and a copy of that file.

### The relay as a service

`coop-server install` makes the relay a service of yours that starts again by itself. [Install](#the-relay-once-per-team) has the commands. It works on Linux (a systemd user service) and macOS (a launchd agent), without administrator rights. On a Linux without systemd, or where it does not answer your user (after `su`, for example), it says so and changes nothing: start the relay there with `--host 0.0.0.0 --invited-only` from a service of your own.

- **Who gets in:** only people who were invited. It refuses a team token.
- **Where it listens:** on every network interface of the machine, unless you say otherwise with `--host`. It takes the relay's other options too.
- **The address it prints** is this machine's on its network. For another one, give `--address`, [as above](#the-relay-once-per-team). With a certificate you must, since it names a host.

It prints each file it writes:

- a copy of the program, `~/.coop/coop-server.cjs`, so that the clone or the download can go;
- the options, `~/.coop/service.json`, which `invite`, `allow`, `people` and `remove` use too: no need to repeat `--db` or `--address`;
- the service: `~/.config/systemd/user/coop-server.service`, or `~/Library/LaunchAgents/io.github.leobernazzoli.coop-server.plist`.

#### Changing, updating or removing it

On Windows, [the task](#on-each-system) takes the place of `install` and `uninstall`.

Run `install` again to change an option, or from a newer `coop-server.cjs` to update the relay. The options you do not give stay as they were, and the database is kept. To see which version a relay is, run `node ~/.coop/coop-server.cjs --version`, or read the line `coop-server <version> listening on` in its log, which also has the time it started.

- **To take a certificate away**, give `--tls-cert "" --tls-key ""` and the new address, `--address ws://<relay-host>:7667`. Without it, new invites still say `wss://`.
- **To change the port** when you had given an `--address`, give that again too, with the new port.
- **The Node.js it was installed with is gone**, as after an update with nvm or fnm. Run `install` again.
- **The new port is in use or needs an administrator, `--host` is not an address of this machine, the certificate and key do not load as a pair, a file cannot be written (a full disk), or the new relay does not start.** `install` says so, and the relay that ran goes on as it was.
- **To remove the service**, `coop-server uninstall` stops the relay and removes the three files above. The database and the log stay. When the relay cannot be stopped, it says so and removes nothing: run it again once that is solved.

#### On each system

**Linux**

- The log is `journalctl --user -u coop-server`.
- A user's services stop at logout unless they linger. `install` switches that on (`loginctl enable-linger`), or tells you the command when the system wants an administrator for it. `uninstall` leaves it on.
- After a certificate renewal, run `systemctl --user kill -s HUP coop-server`. For a certificate from certbot, [a hook](#a-certificate-from-lets-encrypt) does it.

**macOS**

- The log is `~/.coop/relay.log`.
- The relay starts when you log in, not before, and does not answer while the Mac sleeps.
- After a certificate renewal, run `launchctl kill HUP gui/$(id -u)/io.github.leobernazzoli.coop-server`.

**Windows** has no `install`. Make a task in Task Scheduler instead, in PowerShell and as the person who will run `invite`: the relay keeps its database in that person's `.coop` folder. An administrator is not needed. In the folder that has `coop-server.cjs` (`packages\server\dist` in a clone):

```powershell
New-Item -ItemType Directory -Force "$HOME\.coop"
Copy-Item coop-server.cjs "$HOME\.coop"

$options = '--host 0.0.0.0 --invited-only'
$action = New-ScheduledTaskAction -Execute cmd.exe -Argument "/c node `"$HOME\.coop\coop-server.cjs`" $options >> `"$HOME\.coop\relay.log`" 2>&1"
$trigger = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit 0 -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask coop-server -Action $action -Trigger $trigger -Settings $settings -Force
Start-ScheduledTask coop-server
```

The relay then starts when you log on, not before, in a window of its own. Leave that window open. `http://127.0.0.1:7667/health` says `ok` while it runs. [Invite people](#inviting-and-removing-people) with `node "$HOME\.coop\coop-server.cjs"`, and with `--address`.

- **The log** is `.coop\relay.log` in your home folder: `Get-Content "$HOME\.coop\relay.log" -Tail 20`.
- **To stop the relay**, end its process. Ending the task is not enough: the relay goes on without it.

  ```powershell
  Stop-Process -Id (Get-NetTCPConnection -LocalPort 7667 -State Listen).OwningProcess
  ```

- **To start it again**, also after it ended by itself, run `Start-ScheduledTask coop-server`. Windows does that only when you log on.
- **To update it**, stop it, copy the newer `coop-server.cjs` over the one in `.coop`, and start it.
- **To change an option**, or to add [a certificate](#tls), stop it and run the commands above again with other `$options`.
- **To remove it**, stop it and run `Unregister-ScheduledTask coop-server -Confirm:$false`. The database and the log stay, in `.coop`.

#### When the relay refuses someone

The log says who was refused, and why (also [in a container](#the-relay-in-a-container)):

- `refused maya: auth (removed)`: you took that access back.
- `refused maya: repository`: her access does not open that repository.
- `refused someone unknown: auth (unknown)`: the relay does not know the secret.
- `refused maya: client`: that checkout was first used with another person's invite, as after a name is corrected ([above](#inviting-and-removing-people)). Nothing to change on the relay: she does what that point says in that clone, or waits until the old name is off the board.
- `refused maya: version`: her plugin and the relay speak different protocol versions. Update the older of the two.
- `refused maya: checkouts`: she has as many checkouts on that board as one person can. She runs `coop stop` in the ones not in use; each leaves the board some hours after it disconnects (`--offline-ttl-hours`).
- `refused maya: message`: the relay could not handle a message from her, something on its side, for example a full disk. Look in the relay's log at that time.

A checkout that is refused tries again every half minute. So each of these is written once an hour at most, with how many more came since the last time.

Everyone the relay does not know counts together, and nothing they send is written: not the secret, and not the name they give. On a relay with a team token, which cannot check a name, that is everyone.

### The relay in a container

This is for a server with a public name and Docker. `deploy/` has the relay behind [Caddy](https://caddyserver.com), which gets the certificate and renews it. Ports 80 and 443 must be open. In a clone of the co-op repository:

```bash
echo COOP_DOMAIN=relay.example.com > deploy/.env
docker compose -f deploy/compose.yml up -d --build
docker compose -f deploy/compose.yml exec relay coop-server invite maya --repo github.com/acme/shop
```

The invite then says `wss://relay.example.com`. The relay itself is not reachable from outside, only through Caddy. Both containers come back after a restart, and the database is in the volume `coop_board`. To see that the relay works: `docker compose -f deploy/compose.yml ps` says `healthy` for it while it answers `/health`, and `caddy` starts only once it does.

To update a relay that already runs in a container, pull the newer source and rebuild it in place:

```bash
cd <the co-op clone>
git pull
docker compose -f deploy/compose.yml up -d --build
```

Compose reuses the existing `coop_board` volume, so the invited people, decisions and the rest of the database stay. `docker compose -f deploy/compose.yml exec relay coop-server people` names the same people before and after the update. `docker compose -f deploy/compose.yml logs relay` shows the new version in its `coop-server <version> listening on` line.

- **The log:** `docker compose -f deploy/compose.yml logs relay`. It warns about plain WebSocket all the same, since the relay cannot know that it is behind Caddy.
- **The image alone:** `docker build -f deploy/Dockerfile -t coop-relay .` makes it. It listens on 7667, keeps its database in `/data`, and lets in only people who were invited. Set another port and the certificate through the environment (`COOP_PORT`, `COOP_TLS_CERT` and `COOP_TLS_KEY`), since the check behind `healthy` does not see options given to `coop-server`.
- **In Kubernetes:** a Service named `coop` sets `COOP_PORT` to a `tcp://` address, so start the relay with `--port 7667` (which wins over `COOP_PORT`), or set `enableServiceLinks: false` for the pod.

### Backup

If the relay's database is lost, everyone has to be invited again. This command makes a whole copy, readable only by you, while the relay goes on:

```bash
node -e 'process.umask(0o077); new (require("node:sqlite").DatabaseSync)(process.argv[1], { readOnly: true }).prepare("VACUUM INTO ?").run(process.argv[2])' \
  ~/.coop/server.db ~/coop-$(date +%F).db
```

Run it as the user the relay runs as. The first path is the database (`--db`, if you gave one), the second the copy. It does not write over a file that is there.

- **A plain copy of `server.db`** can miss what was written last while the relay runs: SQLite keeps that in a file next to it.
- **On Windows**, where those permissions do not apply, the copy is as private as its folder. The command above is for Git Bash. In PowerShell:

  ```powershell
  node -e 'new (require(`node:sqlite`).DatabaseSync)(process.argv[1], { readOnly: true }).prepare(`VACUUM INTO ?`).run(process.argv[2])' "$HOME\.coop\server.db" "$HOME\coop-$(Get-Date -Format yyyy-MM-dd).db"
  ```

For the relay [in a container](#the-relay-in-a-container):

```bash
docker compose -f deploy/compose.yml exec relay node -e 'process.umask(0o077); new (require("node:sqlite").DatabaseSync)(process.argv[1], { readOnly: true }).prepare("VACUUM INTO ?").run(process.argv[2])' \
  /data/server.db /data/copy.db
docker compose -f deploy/compose.yml cp relay:/data/copy.db ~/coop-$(date +%F).db
docker compose -f deploy/compose.yml exec relay rm /data/copy.db
```

**The copy holds all that the database does**: who was invited, on which repositories, and a hash of each secret (never the secret). It also holds the board, with file paths, prompts, plans, notes and decisions. What expires on the relay stays in the copy until you delete it. The options of `install` (`~/.coop/service.json`) and the certificate are not in it.

#### Restoring a copy

Stop the relay and put the copy in place of the database, without the `-wal` and `-shm` files that may be next to it. Then start the relay again.

**On a new machine**, `uninstall` the relay on the old one first: that stops it and leaves the database. Make the copy after that. Then [install the relay](#the-relay-once-per-team) on the new machine, without inviting anyone, and give the old one's options again: they are not in the copy. If its address is another one, each person replaces the part before the `#` in their invite. The secrets stay good.

**Do not let both run.** Those who still have the old address would work on there without the others, and co-op cannot tell them: to each side the others look offline. What they write there, such as notes and decisions, is not in the copy. Once the old relay is stopped, they hear that it cannot be reached.

**An old copy brings back the people you removed since**: their secret opens the relay again. So look at what `people` lists before you run the last command, which starts the relay. `remove` them again: that works on a relay that is stopped too.

On **Linux**, stop the relay with:

```bash
systemctl --user stop coop-server
```

On **macOS**, stop it with:

```bash
launchctl bootout gui/$(id -u)/io.github.leobernazzoli.coop-server
```

On either system, continue only after the relay has stopped:

```bash
rm -f ~/.coop/server.db-wal ~/.coop/server.db-shm
cp ~/coop-2026-01-31.db ~/.coop/server.db
node ~/.coop/coop-server.cjs people
node ~/.coop/coop-server.cjs install
```

On Windows, in PowerShell, after you [stopped the relay](#on-each-system):

```powershell
Remove-Item "$HOME\.coop\server.db-wal", "$HOME\.coop\server.db-shm" -ErrorAction SilentlyContinue
Copy-Item "$HOME\coop-2026-01-31.db" "$HOME\.coop\server.db"
node "$HOME\.coop\coop-server.cjs" people
Start-ScheduledTask coop-server
```

In a container:

```bash
docker compose -f deploy/compose.yml stop relay
docker compose -f deploy/compose.yml run --rm -T relay sh -c 'rm -f /data/server.db-* && cat > /data/server.db' < ~/coop-2026-01-31.db
docker compose -f deploy/compose.yml run --rm relay coop-server people
docker compose -f deploy/compose.yml start relay
```

Whoever was invited, or got a new secret, after the copy was made needs a new invite. Checkouts come back by themselves, and tell the board what they are changing now.

### TLS

Without a certificate the relay speaks plain WebSocket. Everyone's secret (or the team token) and any shared code then cross the network unencrypted. Started on a network interface that way, it says so in its log. With a certificate, it speaks `wss://`:

```bash
node packages/server/dist/coop-server.cjs --host 0.0.0.0 \
  --tls-cert /etc/coop-server/fullchain.pem \
  --tls-key /etc/coop-server/privkey.pem
```

- **The two files** are PEM: the certificate chain and its private key (`COOP_TLS_CERT`, `COOP_TLS_KEY`). Of the files of Let's Encrypt, these are `fullchain.pem` and `privkey.pem`, and the relay's user [may not read them](#a-certificate-from-lets-encrypt) where certbot keeps them. `cert.pem` has the certificate without the one that signed it: a browser mostly opens such a relay, and co-op cannot. The relay starts with it all the same, and its log and `install` say so. The relay does not start if only one is given, if one cannot be read, or if they are not a pair.
- **Each plugin's address** then starts with `wss://` and names a host the certificate is for: `wss://relay.example.com:7667`.
- **The relay is [a service](#the-relay-as-a-service).** Give `install` the same two options, and `--address`. On Windows they go into the `$options` of [the task](#on-each-system).
- **In PowerShell**, write the command on one line, without the `\`.
- **After a renewal**, run `kill -HUP <relay pid>`, or [the command for a service](#on-each-system). The relay reads both files again, for new connections. If the new pair does not load, it keeps the old one and logs why. Windows has no such signal: restart the relay there.
- **Certificate expiry** of the TLS certificate is written to the relay's log at start and after each `SIGHUP`, with a warning if the certificate has expired. A relay runs for months, so it looks at the certificate it uses once a day: from a fortnight before its end (or its last quarter, for a certificate that lasts a few days) the log says until when it is valid and that the relay has to be told once the files are renewed, with `SIGHUP` or by starting it again on Windows.
- **A TLS-terminating proxy** in front of a plain relay works too. Invite someone before you start the relay, or start it with `--invited-only`. To a relay on loopback, whoever comes through a proxy on its machine is somebody on that machine, and with nobody invited it lets them in.
- **A checkout cannot get in.** `coop status` says whether the certificate is not trusted, comes without the rest of its chain, is for another host name or has expired. It also says when the address has `ws://` and the relay speaks TLS, or the other way round.

#### A certificate from Let's Encrypt

certbot keeps its certificates in `/etc/letsencrypt/live`, which only the administrator can open, and the relay runs as an ordinary user. When it may not read a file, it says as which user it runs. Do not open that folder, and do not run the relay as root: let certbot hand the relay a copy after each renewal, and tell it to read the files again.

This is for the relay [as a service](#the-relay-as-a-service) on Linux. Save these lines as `/etc/letsencrypt/renewal-hooks/deploy/coop-server`, with your own `user` and `live`:

```sh
#!/bin/sh
# Whose service the relay is, and its certificate.
user=relay
live=/etc/letsencrypt/live/relay.example.com
set -e
# certbot runs this for each certificate that it renews.
[ "$RENEWED_LINEAGE" = "$live" ] || exit 0
install -d -m 755 /etc/coop-server
install -m 400 -o "$user" "$live/fullchain.pem" "$live/privkey.pem" /etc/coop-server
ask() { runuser -u "$user" -- env XDG_RUNTIME_DIR="/run/user/$(id -u "$user")" systemctl --user "$@" coop-server; }
if ask is-active --quiet; then ask kill -s HUP; fi
```

certbot runs it as root. Run it once yourself, for the certificate you have now:

```bash
sudo chmod 755 /etc/letsencrypt/renewal-hooks/deploy/coop-server
sudo RENEWED_LINEAGE=/etc/letsencrypt/live/relay.example.com /etc/letsencrypt/renewal-hooks/deploy/coop-server
```

Then, as the relay's user, give `install` the two copies, `--tls-cert /etc/coop-server/fullchain.pem --tls-key /etc/coop-server/privkey.pem`, and `--address`. Only that user and root can read them. After a renewal the relay's log says `TLS certificate and key read again`. To try that now, run the second command again.

#### A certificate your machines do not trust

For a certificate from a private authority, or a self-signed one, set one of these in the environment your agent starts with. Then start a new session.

- `NODE_EXTRA_CA_CERTS`, set to the file of the authority's certificate, or of the self-signed certificate itself.
- `NODE_USE_SYSTEM_CA=1`, when the machine's own store already trusts it, as a company's authority often is. It takes Node.js 22.19 or a later 22, or 24.6 or newer.

#### Through a proxy on the way out

Node.js goes through a proxy only when told to, and co-op with it. Set these in the environment your agent starts with, then start a new session. That session replaces a background process that started with other values.

- `NODE_USE_ENV_PROXY=1`. It takes Node.js 22.21 or a later 22, or 24 or newer.
- `HTTPS_PROXY`, the proxy's address (`HTTP_PROXY` for a `ws://` relay).
- `NO_PROXY`, the hosts to reach without it.

What to expect:

- **For a `wss://` relay**, Node.js 22.22 and 26.13 reach it through a tunnel (`CONNECT`).
- **For a `ws://` relay**, Node.js 22.22 uses a tunnel too, but 26.13 needs a proxy that lets WebSocket upgrades through.
- **The proxy's address holds a password.** co-op writes it to no file or log. But when Node.js cannot read the address, it does not start at all, and the error it prints can show it whole.

## The other agents, one by one

What counts for all of them is [above](#which-agent-does-what). Each section has the prompt that sets the agent up, and what is particular to it.

### Codex

OpenAI Codex installs the same plugin. The [README](../README.md#2-join-everyone-in-your-repository) has the prompt that sets it up. What each step is for:

- **Settings.** To have no `~/.coop/config.json`, start Codex with `COOP_TOKEN` and `COOP_SHARE_CODE` in its environment instead.
- **The `coop` command.** Codex does not put a plugin's commands on the `PATH`: the two-line script of step 4 does. It finds the installed version after an update.
- **Permission to run `coop`.** Codex runs the model's commands in a sandbox: they have no network, not even this machine's own ports. So `coop` could not reach the checkout's [daemon](#how-it-works). The rule in `.codex/rules/coop.rules` lets commands that start with `coop`, and nothing else, run outside the sandbox and without asking.
  - To approve `coop adopt` and `coop restack` yourself, put this line in that file instead. It allows only the commands that read and talk: `prefix_rule(pattern=["coop", ["who", "plan", "graph", "show", "merge-check", "diff", "stack", "msg", "status", "view"]], decision="allow")`.
  - The rule counts once you have trusted the repository in Codex.
  - Opening the sandbox's network (`network_access = true`) works too, but for every command and to the whole internet.
  - With neither the rule nor the open network, the notes and the stops still work, since hooks run outside the sandbox. Only the `coop` commands they name do not work.
- **`/hooks`.** Codex runs a plugin's hooks only after you have trusted them there, and asks again after every update.

What is particular:

- Codex reads files through its shell, so nothing is said at a read. A teammate's work on a file, or a decision about it, is told at the edit.
- A patch over several files gets one answer for all of them. One that deletes or moves a file a teammate is changing is stopped once too.
- Files on another machine that Codex works on are not covered.
- Windows is not tried.

This is checked with Codex 0.179.0: its plugin commands, its hook list and its sandbox were run. The test suite replays the hook inputs its source describes. One session with a model (GPT-6.3 Astra, on macOS, 27 December 2026) was followed from its hook log. Codex heard of a teammate's change, took it with `coop adopt` and built on it. An edit that would clash was stopped before it was written. Sent again, it passed, and the end of the turn was held until Codex had made it fit. After `coop restack` the two branches merged clean. The setup prompt of the README was not part of that session: its invite and rule were in place already.

### Cursor

Cursor's documentation now calls Cursor itself Grok Build (December 2026). Paste this into Cursor, in your clone of the repository (macOS or Linux):

```text
Connect this repository to my team's co-op relay, using https://github.com/LeoBernazzoli/co-op:
1. Check that Node.js 22.13 or newer and git 2.40 or newer are installed.
2. If ~/.claude/plugins/cache/coop exists, skip this step: Cursor already runs co-op from there. Otherwise run `git clone --depth 1 https://github.com/LeoBernazzoli/co-op ~/.cursor/plugins/local/coop`.
3. Create ~/.coop/config.json, readable only by me (chmod 600), with exactly this in it:
   { "team_token": "PASTE YOUR INVITE HERE", "share_code": true }
   If the file is already there, change nothing and tell me.
4. In a folder of my PATH outside this repository, create an executable script named coop with these two lines. If a coop command is already there, tell me instead:
   #!/bin/sh
   exec env COOP_AGENT=Cursor ~/.cursor/plugins/local/coop/plugin/bin/coop "$@"
   If you skipped step 2, the second line is instead:
   exec env COOP_AGENT=Cursor "$(ls -td ~/.claude/plugins/cache/coop/coop/*/bin/coop | head -n 1)" "$@"
5. Run `git fetch`. If .cursor/permissions.json allows coop on origin/main but not here, skip this step and tell me to run `git pull`. If it does in neither, add "coop" to its terminalAllowlist, and "Shell(coop)" to permissions.allow in .cursor/cli.json, keeping everything already there, and tell me to commit both files and push them to main, so that my teammates get the rule too.
   In any case, tell me that terminalAllowlist replaces the command allowlist in Cursor's settings, and that I can copy mine into ~/.cursor/permissions.json: what is in the repository counts for everybody.
6. Do not ask me for my invite, and do not open ~/.coop/config.json again. Tell me to paste the whole line I was given into it with an editor, to check that "Include Third-Party Plugins, Skills, and Other Configs" is on in Cursor's settings, under Agents, to restart Cursor, and then to ask you for `coop status`: it should say "relay: connected".
```

What each step is for:

- **With co-op installed in Claude Code on the same machine**, there is nothing to install: Cursor runs the hooks of the Claude Code plugins it finds.
- **Without Claude Code**, co-op goes in Cursor's folder for local plugins. To update it, `git -C ~/.cursor/plugins/local/coop pull` and restart. To remove it, delete that folder. Cursor for Enterprise loads no local plugin until an administrator allows it.
- **With both**, each call is answered once.
- **Either way**, "Include Third-Party Plugins, Skills, and Other Configs" must be on in Cursor's settings, under Agents. It is on unless you changed it. Without it Cursor runs no plugin's hooks, and `coop status` can still say connected.
- **Settings.** Cursor does not pass on the options you gave the plugin in Claude Code. Without `~/.coop/config.json`, Cursor joins the board only while a Claude Code session has co-op running in the same checkout.
- **The `coop` command.** Cursor does not put it on the `PATH`: the script of step 4 does.
- **Permission to run `coop`.** Cursor runs most of its agent's commands in a sandbox that refuses connections to this machine. There `coop` cannot reach the checkout's [daemon](#how-it-works). Commands on the allowlist run outside it and without asking.
  - In `.cursor/permissions.json`, in the repository or in your home folder: `{ "terminalAllowlist": ["coop"] }`. This list takes the place of the one in Cursor's settings. Cursor puts the two files together: the one in the repository is for the whole team, so copy what you had in the settings into the one in your home folder.
  - `cursor-agent` reads `.cursor/cli.json` in the repository instead: `{ "permissions": { "allow": ["Shell(coop)"] } }`.
  - To approve `coop adopt` and `coop restack` yourself, allow the others one by one instead (`"coop who"`, `"coop status"`, as in the [narrower list](#which-coop-commands-an-agent-may-run)).
  - An allowlist your team's administrator set wins over yours.

What is particular:

- Cursor passes nothing on to its agent at a prompt. Who else is at work is told right after the agent's next tool call.
- The [hold](#when-the-agent-is-about-to-finish) at the end of a turn shows as a message sent in your name.
- A deletion is stopped as an edit is.
- In a workspace with several folders, a prompt and the end of a turn count for the first one. An edit counts for the repository of its file.
- Cloud agents, and the separate terminal program `grok`, are not covered. `grok` runs the plugins of Claude Code, co-op's hooks included: they do nothing there.
- On Windows, use PowerShell 7: the hooks were run through it, without Cursor. Through Windows PowerShell 5 the first one of a checkout can take until its timeout ([#162](https://github.com/LeoBernazzoli/co-op/issues/162)), and names with accents arrive garbled.
- `cursor-agent` on Windows has been reported to run Claude Code's hooks through the wrong shell, which makes them fail. The local plugin's commands are written to work in either shell.

This follows Cursor's documentation as of December 2026, and hook calls its users published.

### Copilot

This is for the GitHub Copilot CLI, and for VS Code where its agent runs on the CLI. Paste this into Copilot, in your clone of the repository (macOS or Linux):

```text
Connect this repository to my team's co-op relay, using https://github.com/LeoBernazzoli/co-op:
1. Check that Node.js 22.13 or newer and git 2.40 or newer are installed.
2. Run `copilot plugin marketplace add LeoBernazzoli/co-op`, then `copilot plugin install coop@coop`.
3. Create ~/.coop/config.json, readable only by me (chmod 600), with exactly this in it:
   { "team_token": "PASTE YOUR INVITE HERE", "share_code": true }
   If the file is already there, change nothing and tell me.
4. In a folder of my PATH outside this repository, create an executable script named coop with these two lines. If a coop command is already there, tell me instead:
   #!/bin/sh
   exec env COOP_AGENT=Copilot sh "${COPILOT_HOME:-$HOME/.copilot}/installed-plugins/coop/coop/bin/coop" "$@"
5. Do not ask me for my invite, and do not open ~/.coop/config.json again. Tell me to paste the whole line I was given into it with an editor, to start a new Copilot session here, and to ask you for `coop status`, allowing coop for this repository when asked: it should say "relay: connected".
```

- **The plugin** is the one of Claude Code. To update it, `copilot plugin update coop`. To remove it, `copilot plugin uninstall coop` and `copilot plugin marketplace remove coop`. Copilot does not run what is installed in Claude Code, so nothing runs twice.
- **The `coop` command.** Copilot does not put it on the `PATH`: the script of step 4 does.
- **Permission to run `coop`.** Copilot asks at the first `coop` command: answer that it need not ask again in this repository. For one session, `copilot --allow-tool='shell(coop:*)'` does it. To approve `coop adopt` and `coop restack` yourself, allow the [others](#which-coop-commands-an-agent-may-run) by name instead: `shell(coop who:*)` and so on.
- **The sandbox** (`/sandbox`) is off unless you or your company switch it on. co-op's hooks run inside it too. Both they and `coop` need a direct connection to this machine. Without it co-op says nothing and every call goes through.
  - On macOS the connection needs **Allow local network** on, and no proxy, host rules or credential masking. Masking for Git and `gh` is on by default.
  - On Linux it is not possible.

What is particular:

- VS Code's older Local agent uses other tools, and co-op does not follow its edits before they are made.
- The Copilot agent that works on GitHub's servers cannot reach a relay on your network, and is not covered.
- On Windows the hooks were run through PowerShell 7, without Copilot.

This follows the program of Copilot CLI 1.0.129, which was read and not run, and GitHub's hooks reference.

### OpenCode

It takes OpenCode 2.6 or newer: OpenCode 1 cannot run this plugin. Paste this into OpenCode, in your clone of the repository (macOS or Linux):

```text
Connect this repository to my team's co-op relay, using https://github.com/LeoBernazzoli/co-op:
1. Check that Node.js 22.13 or newer, git 2.40 or newer and OpenCode 2.6 or newer are installed.
2. Run `git clone --depth 1 https://github.com/LeoBernazzoli/co-op ~/.config/opencode/plugins/coop`.
3. Create ~/.coop/config.json, readable only by me (chmod 600), with exactly this in it:
   { "team_token": "PASTE YOUR INVITE HERE", "share_code": true }
   If the file is already there, change nothing and tell me.
4. Do not ask me for my invite, and do not open ~/.coop/config.json again. Tell me to paste the whole line I was given into it with an editor, to run `opencode service restart`, to start a new session here, and to ask you for `coop status`: it should say "relay: connected".
```

- **The plugin** is a clone of this repository in `~/.config/opencode/plugins/coop`, a folder OpenCode loads plugins from by itself. To update it, `git -C ~/.config/opencode/plugins/coop pull`, then start a new session. To remove it, delete that folder. OpenCode does not run what is installed in Claude Code, so nothing runs twice.
- **Node.js** must be on the `PATH` of OpenCode's server. If `coop status` says it is connected but your agent hears nothing, run `opencode service restart` from a terminal where `node --version` works.
- **The `coop` command.** The plugin puts it on the `PATH` of the commands OpenCode runs, on Windows in Git Bash and in PowerShell. In your own terminal it is `~/.config/opencode/plugins/coop/plugin/bin/coop`.
- **Permission to run `coop`.** OpenCode runs commands without asking unless you gave it other rules. To approve `coop adopt` and `coop restack` yourself, add this to `permissions` in `opencode.jsonc`, after your other rules:

  ```jsonc
  { "action": "shell", "resource": "coop adopt *", "effect": "ask" },
  { "action": "shell", "resource": "coop restack *", "effect": "ask" },
  ```

  If you have a rule that asks for every command, put `{ "action": "shell", "resource": "coop *", "effect": "allow" }` before those two: it lets the others run.

What is particular:

- The notes and the hold show in the conversation as short lines from co-op. They use two hooks that OpenCode calls experimental (`experimental.step` and `experimental.idle`). If a later version drops them, both go silent; the stop before an edit does not depend on them.
- A turn that you interrupt, or that ends in an error, is not held. A subagent counts as part of the session that started it, and its end is not held.
- In Code Mode a stop reaches the agent's script as an error. The agent hears of it at its next step, when the script may have tried again.
- Files on another machine that OpenCode works on are not covered.
- On Windows the hooks start `node` without a shell.

This follows the documentation and the source of OpenCode 2.6.7, which were read and not run.

### Droid

Paste this into Factory's Droid, in your clone of the repository (macOS or Linux):

```text
Connect this repository to my team's co-op relay, using https://github.com/LeoBernazzoli/co-op:
1. Check that Node.js 22.13 or newer and git 2.40 or newer are installed.
2. Run `droid plugin marketplace add LeoBernazzoli/co-op`, then `droid plugin marketplace list` to see the name it got (co-op, I expect), then `droid plugin install coop@<that name> --scope user`.
3. Create ~/.coop/config.json, readable only by me (chmod 600), with exactly this in it:
   { "team_token": "PASTE YOUR INVITE HERE", "share_code": true }
   If the file is already there, change nothing and tell me.
4. Run `git fetch`. If .factory/settings.json has a rule for coop on origin/main but not here, skip this step and tell me to run `git pull`. If it has one in neither, add this one to permissionRules (its version is 1), keeping everything already there, run `droid rules check`, and tell me to commit the file and push it to main, so that my teammates get the rule too:
   { "id": "coop", "decision": "allow", "match": { "prefix": ["coop"] }, "tests": { "match": ["coop status"], "noMatch": ["cooper"] } }
5. Do not ask me for my invite, and do not open ~/.coop/config.json again. Tell me to paste the whole line I was given into it with an editor, to start a new Droid session here, and to ask you for `coop status`: it should say "relay: connected".
```

- **The plugin** is the one of Claude Code. To update it, `droid plugin marketplace update`, then `droid plugin update coop@co-op`. To remove it, `droid plugin uninstall coop@co-op`. After the `@` goes the name that `droid plugin marketplace list` shows.
- **The `coop` command.** The plugin puts it on the `PATH` of the commands Droid runs, through the file Droid gives each session for that. Your own terminal does not have it, and Droid on Windows does not either.
- **Permission to run `coop`.** To approve `coop adopt` and `coop restack` yourself, write a rule for each of the [others](#which-coop-commands-an-agent-may-run) instead, with `"prefix": ["coop", "who"]` and so on. Where Factory has not switched these rules on for your organization, Droid asks as its autonomy level says.
- **Trust.** Droid runs no hooks in a folder until you have trusted it.
- **The sandbox** (`sandbox.enabled`) is off unless you or your company switch it on. co-op's hooks run inside it too and cannot reach this machine's own ports. co-op then says nothing and every call goes through.

What is particular:

- After a call that failed nothing is told; it comes with the next one.
- A subagent counts as a session of its own, and its end is not held.
- On Windows the hooks were not run with Droid.

This follows Factory's documentation of December 2026 and the program of Droid 1.40.0, which was read and not run.

### Antigravity

It takes Google Antigravity 2.41.1 or newer, or its CLI (`agy`) 1.5.30 or newer. **Do not install it on an older one**: those take a hook's empty answer for a refusal, and would block every read and edit. The separate Antigravity IDE loads plugins from the same folder. Its documentation does not say since which version it is safe. If it refuses to read files, delete co-op's folder there, `~/.gemini/config/plugins/coop`.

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
   exec env COOP_AGENT=Antigravity ~/.gemini/config/plugins/coop/plugin/bin/coop "$@"
5. Do not ask me for my invite, and do not open ~/.coop/config.json again. Tell me to paste the whole line I was given into it with an editor, to allow command(coop) in Antigravity's permissions, to restart Antigravity, and to ask you for `coop status`, run outside the terminal sandbox: it should say "relay: connected".
```

- **The plugin** is a clone of this repository in `~/.gemini/config/plugins/coop`, a folder that the app, the CLI and the IDE load plugins from. To update it, `git -C ~/.gemini/config/plugins/coop pull` and restart. To remove it, delete that folder. Do not bring co-op over from Claude Code with `agy plugin import` as well: that copy does not know Antigravity's tools.
- **Node.js.** An app started from the Dock may not have the `PATH` of your terminal.
- **Permission to run `coop`.** Antigravity runs its agent's commands in a sandbox without a network. There `coop` cannot reach the checkout's [daemon](#how-it-works): it says so, and the agent has to run it outside. The permission `command(coop)` lets it do that without asking.
  - In the app it goes in Settings > Permissions, in the allow list.
  - For the CLI, in `~/.gemini/antigravity-cli/settings.json`: `{ "permissions": { "allow": ["command(coop)"] } }`.
  - To approve `coop adopt` and `coop restack` yourself, allow the [others](#which-coop-commands-an-agent-may-run) by name instead: `command(coop who)` and so on.
  - The notes and the stops should not need it: the sandbox is described as one for its agent's commands, not for hooks.

What is particular:

- A note is added to the result of a call, the only place Antigravity has for it. After a call that failed, or that gives no text, such as an image, nothing is told; it comes with the next one.
- A turn that you stop, or that ends in an error, is not held. A subagent counts as part of the conversation that started it, and its end is not held.
- When one call makes several edits in a file, co-op goes by the whole file, not by the lines.
- In a workspace with several folders, a prompt and the end of a turn count for the first one. An edit counts for the repository of its file.
- Remote agents are not covered.
- In the Antigravity IDE, whether the notes after a call arrive is not documented.

This follows Google's documentation of December 2026 (app 2.43.0, CLI 1.5.30).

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

- **The plugin** is a clone of this repository in `~/.config/amp/plugins/coop`, a folder Amp loads plugins from by itself (`$XDG_CONFIG_HOME/amp/plugins/coop` if you set that variable, `%USERPROFILE%\.config\amp\plugins\coop` on Windows). To update it, `git -C ~/.config/amp/plugins/coop pull` and start Amp again. To remove it, delete that folder and the `coop` script. Amp does not run the hooks installed in Claude Code, so nothing runs twice.
- **Settings** are read when a thread first needs them.
- **Permission to run `coop`.** Amp runs its agent's commands without asking. `"adopt": false` in the repository's `.coop.json` takes `coop adopt` away.
- **It approves nothing.** Amp wants an answer from a plugin before every call, and `allow` is the one it takes for a plugin that has no say. co-op's plugin gives that one when it does not stop the call. Amp itself asks you nothing before a call, so this answer skips no question. Another plugin's refusal still counts.

What is particular:

- A note goes at the end of a call's result. An edit's result and an image have no place for it: it comes with the next result that has text, or at the next prompt.
- A turn that you interrupt, or that ends in an error, is not held. A subagent that has a thread of its own counts as a session of its own, and its end is not held.
- With `amp -x`, the prompt and the end of the turn reach co-op only if you add `--plugin-ready-timeout`.
- A file changed by a tool that runs on Amp's servers is seen after the fact. Threads that run in Amp's cloud are not covered.

This follows Amp's plugin documentation and types of 23 December 2026. The arguments and results of its tools come from its release of 14 May 2026, the last one whose code can be read. The names of the arguments are also in the current program, which was not run.

### Cline

It takes Cline's CLI 3.0.77 or newer, or Kanban, its board of agents. **The Cline extension for VS Code and JetBrains is not covered**: it loads no plugins. Its own hooks can only end the whole run, not stop one call.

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

- **The plugin** is a clone of this repository in `~/.cline/plugins/coop`, a folder Cline loads plugins from by itself. To update it, `git -C ~/.cline/plugins/coop pull` and start a new session. To remove it, delete that folder and the `coop` script.
- **Permission to run `coop`.** The CLI approves every tool call by itself unless you start it with `--auto-approve false`. `"adopt": false` in the repository's `.coop.json` takes `coop adopt` away.
- **What is always in its context.** Cline gets no skill (instructions that an agent reads when it needs them) from this plugin. It gets a rule of three sentences instead: what co-op is, and where its instructions and its command are.

What is particular:

- Cline waits 3 seconds for a plugin. When co-op needs longer, the call goes through and the note comes with the next one. A stop that comes too late is lost.
- When one call reads more than five files, it is told about the first five.
- Cline has no way to hold a turn, so co-op sends a message once the turn is over. The agent goes on from there. With a single prompt (`cline "..."`) the session is gone by then.
- A turn that you interrupt, or that ends in an error, is not held. A subagent counts as part of the session that started it.
- The prompts and turns of the agents in a Cline team are taken for yours: nothing tells them apart.

This follows the documentation and the source of Cline's CLI 3.0.77, which were read and not run.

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
5. Run `git fetch`. If .devin/config.json allows coop on origin/main but not here, skip this step and tell me to run `git pull`. If it does in neither, add "Exec(coop)" to its permissions.allow, keeping everything already there, and tell me to commit the file and push it to main, so that my teammates get the rule too.
6. Do not ask me for my invite, and do not open ~/.coop/config.json again. Tell me to paste the whole line I was given into it with an editor, to start a new Devin session here, and to ask you for `coop status`: it should say "relay: connected".
```

- **The plugin** is the one of Claude Code, linked to the clone of step 2, on this machine only. To update it, `git -C ~/.config/devin/coop pull` and start a new session. To remove it, `devin plugins remove coop --local`, then delete `~/.config/devin/coop` and the `coop` script. `/hooks` in Devin lists its hooks. An enterprise can switch CLI plugins off for its members.
- **Permission to run `coop`.** To approve `coop adopt` and `coop restack` yourself, add `"Exec(coop adopt)"` and `"Exec(coop restack)"` to `permissions.ask`.
- **The sandbox** (`--sandbox`) is off unless you or your company switch it on. Whether co-op can be reached from inside it is not known.

What is particular:

- A notebook edit is seen after the fact.
- Devin's documentation says that Desktop runs the same hooks. Cloud sessions are not covered.

This follows Devin's documentation of December 2026. It names the tools but not all their arguments. Those of `read`, `edit` and `write` come from hook calls that others recorded. A patch is found by its first line, whatever its argument is called.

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

- **The extension** is the plugin of Claude Code. To update it, `/extensions update coop`. To remove it, `/extensions remove coop`, then delete the `coop` script. co-op knows Junie by the project it names and by its folder, `~/.junie/extensions`: leave the extensions there.
- **Permission to run `coop`.** The rule counts in every project. To approve `coop adopt` and `coop restack` yourself, put `{ "prefix": "coop adopt", "action": "ask" }` and the same for `coop restack` before it. co-op never answers one of Junie's own questions to you.

What is particular:

- **The end of a turn is not [held](#when-the-agent-is-about-to-finish)**: Junie does not say there which project it is about.
- **In JetBrains IDEs and other ACP clients**, Junie runs hooks only when a session starts or ends and before a tool call. (ACP, the Agent Client Protocol, is how these programs run an agent.) The stop works, and the notes come before a read or an edit. Your prompt does not reach the board. With `junie -p`, the prompt does not either.
- Junie can leave out the project at a tool call. co-op then goes by the file, when its path is absolute. A call with a relative path, as in most patches, goes through unchecked, and is seen after the fact.
- Two Junie sessions in one checkout count as one.

This follows JetBrains' documentation of 21 December 2026, and what others recorded of the folder Junie runs hooks in. The text of its patches is taken to be in the format of Codex's. One in another format goes through unchecked.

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

- **The hooks** are in `~/.kiro/hooks/coop.json` and run the clone in `~/.kiro/coop`, which must stay there. To update, `git -C ~/.kiro/coop pull`, repeat the two `cp` of step 2 and start a new session. To remove it, delete `~/.kiro/coop`, `~/.kiro/hooks/coop.json`, `~/.kiro/skills/board` and the `coop` script.
- **Permission to run `coop`.** The rule counts in every project. To approve `coop adopt` and `coop restack` yourself, add `exclude: ["coop adopt*", "coop restack*"]` to it.
- **The sandbox** is off unless you switch it on or use `/autonomous on`. Its network is blocked by default, so expect `coop` commands not to reach the checkout's [daemon](#how-it-works) from inside it.

What is particular:

- A deletion is stopped as an edit is. A file changed by Kiro's `code` tool is seen after the fact. Cloud sessions are not covered.
- On Windows the hooks and the `coop` script need a shell that knows `~`; it is not tried.

This follows Kiro's documentation of 22 December 2026. It names the tools but not the arguments of those that write. These come from what others recorded and from the source of a program built on Kiro.

## How it compares

The products linked here were read about on their own pages in December 2026, not installed or run.

| | What it does | co-op |
| --- | --- | --- |
| **A git worktree or clone for each agent** | Keeps the agents out of each other's files. A clash shows at the merge. | Works on top of them: tries that merge before the edit. |
| **A conflict checker for local worktrees**, such as [Clash](https://github.com/clash-sh/clash) | Merges the latest commits of the worktrees on one machine, and asks you before a write to a file that conflicts or has uncommitted changes in another one. No server. | Tries the edit itself against a teammate's unfinished version, if they share it, through your own relay. Then helps the agent out: `coop adopt`, `coop restack`. |
| **A hosted warning service**, such as [AgentMash](https://github.com/agentmash-dev/agentmash-cli) | Tells an agent that a teammate's agent changed the same file or, in JavaScript and TypeScript, renamed a function that it edits. Nothing to host. | Runs on your own relay and, with code sharing on, tries the edit as a git merge. |
| **A merge queue**, such as [GitHub's](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/configuring-pull-request-merges/managing-a-merge-queue) | Tests each pull request with the latest main and those ahead of it. One that conflicts leaves the queue. | Works earlier, while the code is written. It does not test main: use both. |
| **Announced plans**, such as [Foremerge](https://github.com/naw103/foremerge), **or file reservations** | Agents say what they will change, and the others plan around it. | Shares plans too, but goes by the changes themselves. Reserves nothing. |
| **A board inside one product**, such as [Projects in Grok Build](https://cursor.com/blog/projects-multiplayer), formerly Cursor | One team's people and agents share tasks and context. Their agents can spot an overlap and agree who goes first. | A board for different agents (Claude Code and Codex tried live), on your own relay, with the trial merge. |

**If you work alone** with several agents, each in a git worktree of its own, co-op treats each worktree like a teammate, under your own name. You still run a relay, and this use has not been measured. A checker for local worktrees needs no server. Open each agent in its own worktree: the checks after a command and at the end of a turn look at the checkout in which the session was opened, not at another one that it edits by path.

## What was checked live

With real Claude Code sessions (2.1.332 and 2.1.341) in two clones, most of them headless (`claude -p`):

- every hook fires, `coop` is on the agent's shell `PATH`, and the notes at a prompt, at a read and after a tool call reach the model;
- a stopped edit shows the model co-op's reason, and the retry goes through;
- plans and task lists reach the other clone, and an overlap in a plan is told once. `TodoWrite`, which 2.1.341 no longer offers, is covered by the test suite only;
- a note waits for its recipient's next session. A decision recorded by one agent stopped another from doing the opposite: it put the conflict to its user;
- with code sharing, an agent stopped by the trial merge moved its button one unchanged line away, and `git merge` joined the two branches without a conflict;
- an agent stopped where no placement merges ran `coop adopt`, made its change inside the other's lines, and told its user which branch goes first. A plain `git merge` of the two then conflicted; after `coop restack` it was clean, with both changes in it;
- an agent whose file stopped merging just before it finished was held once, and dealt with it or reported it.

One session of Codex is described [in its section](#codex).

Without a model in the loop:

- the live view in a browser, light and dark;
- `claude plugin marketplace add` and `claude plugin install` in a separate configuration directory: the plugin's hooks fire and its options arrive;
- **two machines on a real network**, joined by a VPN with a ping of 87 to 339 ms, the relay reached through an ssh tunnel, with scripted tool calls: a teammate's change arrived in under 0.4 s, an edit that collides was stopped in about 0.3 s, and a hook with nothing to say took 50 ms. A link that went silent was noticed after 31 s, and was back about a second after the network was. Real agents on both machines: not yet;
- **clocks** 10 minutes off, either way, changed nothing: every time is translated to the relay's clock;
- **Windows**: the whole test suite, on GitHub's Windows runners, with Node.js 22 and 24. A Claude Code session on Windows: not yet ([#14](https://github.com/LeoBernazzoli/co-op/issues/14)).

To see what Claude Code sends and what co-op answers, set `COOP_TRACE=<file>`: every hook call is appended to it as one JSON line. When co-op could not answer a call, `unanswered` says why: outside a git repository, for example, or after `coop stop`.

## Benchmark

`bench/` holds a small React and TypeScript app and three pairs of feature requests that collide on purpose:

- **`toolbar`**: both features rework the same component.
- **`field-rename`**: one renames fields that the other's new code reads.
- **`module-split`**: one moves and deletes files that the other edits.

Six more tasks are there for other sizes and languages: one pair each on a Go program, a Python service and a larger TypeScript repository, and three for five people at once.

Each request goes to a headless Claude Code session in its own clone, at the same time, with and without co-op. Then the branches are merged, built and tested. [bench/README.md](../bench/README.md) has the method, [the results so far](../bench/README.md#results-so-far) and every report.

## Layout

```
plugin/              the Claude Code plugin: hooks, the `coop` CLI, a skill, the bundled runtime (dist/)
.cursor-plugin/      what makes a clone of this repository a Cursor plugin
.antigravity-plugin/ what makes it an Antigravity plugin, with hooks.json
plugin/opencode.js   what makes it an OpenCode plugin (named in package.json)
plugin/amp.js        what makes it an Amp plugin (named in index.js)
plugin/cline.js      what makes it a Cline plugin (named in package.json)
plugin/hook.js       what those three share: the way to the hook program
plugin/hooks/kiro.json  the hooks file for Kiro's CLI
packages/protocol/   wire types shared by server and daemon
packages/daemon/     hook handlers, per-checkout daemon, CLI, the live view
packages/graph/      the code graph: tree-sitter extraction, edges, lookups
packages/server/     relay: WebSocket + SQLite, its commands and its service
deploy/              the relay in a container, behind Caddy
scripts/             build, a demo in one terminal, a two-clone playground for live sessions, and how CI splits the tests
test/                unit and end-to-end tests
bench/               the benchmark: app, tasks, runner, results
docs/                this guide, the project's page, and the images of the README
```

`npm test` builds everything and runs the suite. `plugin/dist/` is committed on purpose: Claude Code installs a plugin by copying its folder, with no build step. It holds two bundles, the small one that runs at every tool call and the parser (with its WebAssembly grammars, packed to about 0.6 MB, each loaded only in a repository that has the language) that only the background daemon loads, plus the page of the live view and `LICENSES.txt`, the licences of what is in the folder (`coop-server.cjs` has its own at its top).

## License

MIT
