# co-op benchmark

How often do two coding agents collide when they build overlapping features at the same time, each in its own clone, with no way of knowing about each other?

This directory measures that. Run without co-op it gives the **baseline**; run with `--with-coop` it repeats the same experiment with the co-op plugin loaded in both sessions, to compare.

## What a run does

This is a run with two sessions. The `five-people` scenarios have five, and what differs for them is in [Five people](#five-people).

1. Copies the scenario's app (`app/`, a small React + TypeScript app, unless the scenario [brings its own](#a-scenario-with-its-own-app)) to a temporary directory and turns it into a git repository with a bare `origin` and two clones, `dev-a` and `dev-b`, each on its own branch.
2. Starts two headless Claude Code sessions **in parallel**, one per clone, at the same moment unless `--stagger` delays the second. One gets `tasks/<scenario>/feature-a.md`, the other `tasks/<scenario>/feature-b.md`. The two prompts ask for different features that overlap, each scenario in its own way (see [Scenarios](#scenarios)), and neither mentions the other.
3. Commits what each session left in its clone and pushes the branch.
4. In a third clone, merges `feature-a` and then `feature-b` into `main`, resolving nothing, and measures the result.
5. With co-op, when one session built its branch on the other's unmerged work (`coop adopt`), merges them a second time the way co-op documents for that case, and measures that too: see [With co-op](#with-co-op).
6. When the merge of step 4 is not `clean` and no branch was built on the other, starts a third session, the **integrator**, in the third clone: it is told which files conflict and asked to finish the merge, keeping both features, until it builds and passes its tests. Without co-op this is what a team still has to pay before it has the two features, so it counts (#59).

## What is measured

| Measurement | How |
| --- | --- |
| **Textual conflicts** | The files git could not merge and the number of conflict hunks (`<<<<<<<` blocks) in each. A conflicting merge is recorded and aborted. |
| **Build and tests after the merge** | The app's build (`npm run build` in `app/`: type-check plus bundle) and its tests (`npm test`) on the merged `main`. Only possible when the merge is clean. |
| **Build and tests of each branch alone** | The same two commands on each branch by itself, so a failure after the merge can be told apart from a branch that was already broken. |
| **Duplicated work** | Exported names and React components that did not exist on `main` and that **both** branches created, plus files both branches added at the same path. In Python a name counts when it is at the top level of a module and does not start with `_`, in Go when it starts with a capital, a method with its type (`Ledger.Receive`). Outside JavaScript and TypeScript there are no components. |
| **Files touched by both** | Paths changed on both branches, whether or not they conflicted. |
| **Cost and time to a merged result** | The cost of the two sessions plus the integrator's, and the slowest session plus the integrator's time. A clean merge adds nothing. A run with a conflict and no integrator, such as every baseline from before #59, has none: the summary shows `–` rather than count the merge as free. The integrator's own build and tests are recorded as `resolution.check`. |

Each run ends in one of these outcomes:

| Outcome | Meaning |
| --- | --- |
| `clean` | The merge is clean, and the result builds and passes its tests. |
| `textual-conflict` | git could not merge the two branches. |
| `semantic-conflict` | The merge is clean and each branch works alone, but the merged code fails to build or fails its tests. |
| `broken-branch` | The merge is clean but fails, and at least one branch already failed alone, so the merge is not to blame. |
| `invalid` | A session failed, timed out or changed nothing. Left out of the rates. |

The summary reports the **textual conflict rate**, the **collision rate** (`textual-conflict` or `semantic-conflict`) and the **duplicated work rate** over the valid runs.

## Scenarios

A scenario is a pair of tasks on one app, `tasks/<name>/feature-a.md` and `feature-b.md`, written so that the two features overlap in one particular way. Three, `five-people`, `five-people-ts` and `five-people-go`, go on to `feature-e.md`. Each run uses one scenario (`--scenario`, default `toolbar`), and its report records which (`scenario`; reports without the field ran `toolbar`).

The first three share the small app in `app/`. There are three, so that co-op is not tuned to a single case, and the 1.0 targets hold for each of them. The other three ask how co-op does with another language, a larger repository and harder tasks (#99). The `five-people` scenarios ask what happens with a team of five (#135); of these only `five-people` has a [result with models](#five-people-three-runs).

| Scenario | Language | Size of the app | Difficulty |
| --- | --- | --- | --- |
| `toolbar`, `field-rename`, `module-split` | TypeScript, React | about 40 files | medium |
| `py-service`, `five-people` | Python 3.12, standard library | 44 modules, 1,200 lines | medium |
| `go-inventory`, `five-people-go` | Go 1.24, standard library | 27 files, 1,400 lines | medium |
| `ts-monorepo` | TypeScript, 52 packages | 1,230 source files, 21,000 lines, 8 packages of them hand-written | hard: each feature crosses four packages or more |
| `five-people-ts` | TypeScript, those 8 packages | 43 source files | medium |

| Scenario | feature-a | feature-b | How they overlap | What a plain merge is expected to give |
| --- | --- | --- | --- | --- |
| `toolbar` | Export menu | Search and filters | Both rework the same component, its tests, the `Settings` type and the settings page. | A textual conflict in several files. |
| `field-rename` | Renames the fields of `DocumentItem` (`kind`, `updatedAt`, `sizeBytes`), the sort keys and `kindLabel`, everywhere | A new Insights page whose new code reads those fields | Hardly a line in common: one changes an API, the other is new code that calls it. | A clean merge that does not build: a semantic conflict. |
| `module-split` | Moves the list's state into a hook and reducer, the list into `components/document-list/`, and deletes `lib/documents.ts` | Rename and Duplicate actions, written into the row, the list, the page and `lib/documents.ts` | One moves and deletes the files the other edits. | Conflicts where a file was deleted or moved on one side and edited on the other. |
| `py-service` | Renames the dates of `Loan` everywhere, and gives `late_fee` another parameter | A member statement: a new report, command and endpoint that read those dates and call `late_fee` | As `field-rename`, in a language where nothing checks names before the code runs. | A clean merge that compiles and fails its tests: a semantic conflict. |
| `go-inventory` | Stock per location | Stock per lot, with expiry dates | Both rework the same struct and the same four functions of the ledger, and all their callers. co-op 1.1, which it was measured with, did not read Go: what was left was the work at file level and the trial merges. | A textual conflict in nearly every file. |
| `ts-monorepo` | Tax by product category; splits `pricing/src/quote.ts` into five modules and deletes it | Coupon codes, written into `quote.ts` | One moves the module the other edits, and both follow a new field of the quote through `orders`, `documents`, `reports` and `api`. | Conflicts in several packages, one of them a file deleted on one side and edited on the other. |

The first three use the same app, so a run of one costs about what a run of another does; the others need not. The expected outcomes are what the tasks are written to produce, and the baseline of each scenario says what they do. The summary (`bench/summarize.mjs`) never averages two scenarios together: each gets its own table, compared with main's numbers and with the baseline of the same scenario and model.

### A scenario with its own app

A scenario that does not run on `app/` says what differs in `tasks/<name>/scenario.json`. What it leaves out is as for `app/`:

| Key | Meaning | Default |
| --- | --- | --- |
| `dir` | The folder under `bench/` that is copied into the repository | `app` |
| `generate` | A script under `bench/` that adds files to the copy, called with its path. It must write the same bytes at every call: `appTree` in the report tells whether two runs had the same repository. | none |
| `install` | Run in each clone before the sessions start, and before each check. `npm ci` falls back on `npm install` and is skipped while the lockfile is the same; `null` when there is nothing to install. | `npm ci` |
| `build`, `test` | The commands the harness checks each branch and the merge with. The integrator's prompt names them, and so must the two tasks. | `npm run build`, `npm test` |
| `countedTest` | What the harness runs in place of `test`, when `test` does not say how many tests passed | none |
| `counts` | Who printed the test output: `vitest`, `unittest` or `go` | `vitest` |
| `version` | Prints the version of the toolchain. It runs before anything is spent, so that a missing one stops the run, and the report keeps it as `environment.toolchain`. | none |
| `allowedTools` | The Bash commands the sessions may run: the app's build and tests, and nothing more | the npm ones |

A command is split at its spaces and runs without a shell. The apps are in `apps/<name>/`. `ts-monorepo` is there with its eight hand-written packages only; `tasks/ts-monorepo/generate.mjs` adds the other 44. To look at the whole of it:

```bash
cp -R bench/apps/ts-monorepo "$TMPDIR/atlas" && node bench/tasks/ts-monorepo/generate.mjs "$TMPDIR/atlas"
```

`go-inventory` installs with `go build std`: it fills Go's build cache, so that the first session does not pay for compiling the standard library.

### Five people

`tasks/five-people/` has five tasks on `py-service`'s app, as a team would get in one sprint (#135). `feature-a` and `feature-b` are byte for byte the pair of `py-service`.

| Task | What | What it overlaps with |
| --- | --- | --- |
| `feature-a` | Renames the dates of `Loan` everywhere, and gives `late_fee` another parameter | The API everyone else's new code is written on |
| `feature-b` | A member statement: a new report, command and endpoint | New code on the old names of a; a command, an endpoint and tests at the same places as e |
| `feature-c` | Splits `cli.py` into a package and deletes it; adds `pyproject.toml` with the installed command | The file all the others add a command or an option to |
| `feature-d` | A note with the return of a loan, in both storages, the command and the API | The very lines of the model, the schema, the SQL and the service that a renames |
| `feature-e` | Shelf labels: a new command and endpoint, and an optional dependency in a new `pyproject.toml` | The same new file as c, the same places as b |

Two more have kinds of overlap that the first does not, so that co-op is not tuned to one case.

`tasks/five-people-ts/`, on the hand-written packages of `ts-monorepo`, without the generated ones:

| Task | What | What it overlaps with |
| --- | --- | --- |
| `feature-a` | A product, and every line of a quote, gets a required `origin` | Everyone who writes a product or a line by hand, the new tests of c and d among them |
| `feature-b` | Moves the money functions from the kernel to a new package | Everyone who imports them, in new files too |
| `feature-c` | Payment reminders, with a new helper `daysBetween` in the kernel | The same helper as d, in the same file |
| `feature-d` | A report of open orders, with its own `daysBetween` and a new dependency | c's helper; the lock file, with e |
| `feature-e` | A script that writes long imports one name a line, run on every package, and a new development dependency | The import lines that b, c and d change; the lock file |

`tasks/five-people-go/`, on `go-inventory`'s app:

| Task | What | What it overlaps with |
| --- | --- | --- |
| `feature-a` | Renames the package `internal/report` with `git mv` | Everyone who calls it, and the files b, c and e change or add in the old folder |
| `feature-b` | A supplier on products and rows; products without a reorder level are no longer low | Rows that c writes without field names; behaviour that e tests |
| `feature-c` | A report of what to order, with a command and an endpoint | The same places as d; a helper `cents` that d declares in another file of the package |
| `feature-d` | Commands for the value and the orders, and the reserved part of the value | c's helper and places; a result that e tests |
| `feature-e` | A shared test helper package, and tests of what the reports do today | The test files that a moves; the behaviour b and d change |

The runner takes five as it takes two, with these differences:

- The plain merge takes the branches in the order of their names and stops at the first conflict, as it does with two. With co-op, `merge` says how far that got.
- When a branch was built on another, all five are merged one after another the way co-op documents it: in the order the branches ask for, with `coop restack` in each branch after the first. A branch that conflicts is left out and the next one is tried, so `restack.steps` says how many of the five got onto main cleanly.
- There is no integrator: with more than two branches a run that does not end clean has no cost to a merged result.

One run with co-op starts five sessions and spends usage for each:

```bash
node bench/run.mjs --with-coop --share-code --scenario five-people --runs 1 --model claude-opus-5-5
```

#### Five people, scripted

`five-people.mjs` plays the same tasks without a model, for free. Five scripts make the edits of the scenario's `edits.mjs`, one at a time, in five clones with the real hooks, daemons and relay. They do what co-op's texts say: another place for the edit, `coop adopt`, what a hold at the end of a turn asks for. Then the runner's own code merges the five branches, and the build and every task's tests judge main.

By default, the script tries 30 orders. With `--without-coop`, Git merges the same edits without co-op.

```bash
npm run build
node bench/five-people.mjs
node bench/five-people.mjs --without-coop
node bench/five-people.mjs --scenario five-people-go --jobs 1
node bench/five-people.mjs --seed 7 --runs 1 --log seven.json
```

A seed decides whether the five work at once, start one after another or work one after another, who goes first, how many edits each makes per turn, and whether the branches are merged in the order they ask for or in any other. When a merge conflicts, or `coop restack` reports something that does not fit, the script then mends the branch as its developer would. After a restack that found nothing it does what the command says and runs the tests; when they fail, it makes the edits that `REPAIR` lists, and only those. Such a run ends with a working main but is counted apart: nobody mends anything in a run with models. The command fails when a run does not end with five branches on main and every test passing.

It tells whether co-op's advice, followed to the letter, leads to five clean merges, and which text does not. A script whose tests still fail in a teammate's files, with nobody at work on them any more, mends the few cases its `edits.mjs` lists (`REPAIR`). It cannot tell whether an agent follows the advice, reads it as the script does, or what that costs. The scripts know in advance what every edit should look like inside a teammate's version, and they never misread a teammate's code. `test/five-people.test.mjs` plays one order of the first scenario in the test suite; what the other two found is in `test/five-more.test.mjs`, reduced to a few files each.

## Running it

Requires Node.js 22.13 or newer, git, `python3` (3.12) for `py-service`, `go` (1.24) for `go-inventory` and, for real runs, the `claude` CLI on `PATH` and signed in.

Test the pipeline for free, with canned patches instead of Claude sessions:

```bash
node bench/run.mjs --dry-run
node bench/run.mjs --dry-run --scenario py-service
```

Measure the baseline. **Each run starts two Claude Code sessions and spends Claude usage**; the first one took about four minutes and Claude Code reported $2.58 for the two sessions:

```bash
node bench/run.mjs --runs 1
```

Another scenario:

```bash
node bench/run.mjs --scenario field-rename --runs 1
```

The same experiment with co-op between the two sessions (same cost):

```bash
node bench/run.mjs --with-coop --runs 1
```

One run is one sample of a noisy process. Use `--runs N` for a rate you can quote.

| Option | |
| --- | --- |
| `--runs <n>` | Repeat the whole experiment `n` times, one after the other. Default 1. |
| `--scenario <name>` | The tasks: `toolbar` (default), `field-rename`, `module-split`, `py-service`, `go-inventory`, `ts-monorepo`, `five-people`, `five-people-ts` or `five-people-go`. See [Scenarios](#scenarios). With `--dry-run` it picks the app, and the fixture set of the same name. |
| `--dry-run` | Use the patches in `fixtures/` in place of the two sessions. |
| `--fixtures <name>` | Fixture set for `--dry-run`. Default: the scenario's own, or `textual-conflict` without `--scenario`. See [Fixtures](#fixtures). |
| `--model <name>` | Model for the sessions. Default: your Claude Code default. |
| `--timeout-min <n>` | Give up on a session after `n` minutes. Default 45. |
| `--stagger <s>` | Start `feature-b`'s session `s` whole seconds after `feature-a`'s, as when one developer starts while the other is already at work: the second agent's first prompt then meets unmerged work on the other side. Default 0, both at once. Recorded as `stagger`. A run is compared only with baselines and with main's numbers whose second session started as late: the summary gives it a table of its own (`field-rename, second session 60 s later`, written as `field-rename@60s` in a summary's JSON). |
| `--keep` | Keep the temporary directory with the clones, to inspect them. |
| `--with-coop` | Load the co-op plugin in both sessions, with a relay between them. See [With co-op](#with-co-op). With `--dry-run` it only tests that the relay starts and stops. |
| `--share-code` | With `--with-coop`: both checkouts also share their unmerged code (`COOP_SHARE_CODE=true`), so each agent can read the other's version and co-op tries every edit against it. Without it the variable is set to `false`, whatever the caller's shell holds. Recorded in the report as `coop.shareCode`. |

The exit code is 0 when the experiment ran, whatever it found. It is 1 when a run could not be completed or a dry run did not match its fixtures, and 2 for a usage error, a missing `claude` CLI or, with `--with-coop`, a plugin or relay that is not built.

### The recorded runs again

`replay.mjs` plays the agents of the last measurement again on the co-op of this checkout, without a model and for free. The traces in `results/` have every hook call of both sessions. The replay makes the same edits and runs the same commands in the same order, with the real hooks, daemons and relay, then merges, builds and tests with the runner's own code.

With no argument, the replay runs all 15 recordings in 4 to 6 minutes. Use `toolbar` for one scenario or `toolbar/2` for a single run.

```bash
npm run build
node bench/replay.mjs
node bench/replay.mjs toolbar
node bench/replay.mjs toolbar/2
```

It takes, for each scenario with two agents, the newest report with co-op, code sharing and five runs or more. Each run gets a line with what came out and, in brackets, what was recorded: the merge before and after `coop restack` with the number of tests that pass, the adopts, the stops and the notes. `strayed` counts the files that were not as the recorded agent had them, at an edit or at the end, and the merged app when it does not build to the same files. The command fails when a merge or a number of tests is worse than recorded, or when a run strayed. Stops, notes and the text of an adopt may differ: read the last line, which names them. A note or two more or less is timing.

Use it in place of a paid run when the question is whether a change of co-op breaks what was measured. It cannot show:

- **What an agent would do with another answer.** The recorded edits and adopts are made whatever co-op says: with no stops at all the merges would still be clean. A change to what agents are told needs a try by hand or a paid run.
- **Cost and time.** Pauses are cut to a second, so rules that wait longer may act differently too.
- **Restack where it is hard.** In 12 of the 15 runs of 2026-12-24 the merged tree is the dependent agent's own, and git merges the five of `field-rename` without it. The other three also have work the owner did after the adopt. The harder cases are in the test suite.
- **Lost work that is neither built nor counted.** Vite names the built files after their content, so app code that a restack loses shows, and so does a lost test. A change inside a test, a comment or a README does not, and that is all the late work of `module-split/2`.

## Results so far

### The three pairs again, 2026-12-24

Five runs in each of `toolbar`, `field-rename` and `module-split`, on a build of main after 1.4.1, with code sharing: 15 clean merges out of 15, against none out of 27 without co-op. Means to a merged result, with `claude-opus-5-5`:

| Scenario | Clean without `coop restack` | Clean with it | Cost with co-op | Cost without | Time with co-op | Time without | Report |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `toolbar` | 0 of 5 | **5 of 5** | $2.95 | $3.04 | 321 s | 358 s | `2026-12-24T16-01-14Z` |
| `field-rename` | 5 of 5 | **5 of 5** | $1.69 | $2.02 | 164 s | 221 s | `2026-12-24T16-29-18Z` |
| `module-split` | 0 of 5 | **5 of 5** | $2.27 | $2.15 | 304 s | 279 s | `2026-12-24T16-44-19Z` |

The runs without co-op are those of December 18 to 21, as in the table of 1.0 below: same model, same version of Claude Code, same machine, not the same day. In every run one session built its branch on the other's. A review of that build found defects that these runs did not meet (#263, #264).

### The batch 1.0 was released on, 2026-12-21

co-op 1.0 was released on a batch of five runs in each of `toolbar`, `field-rename` and `module-split`: 15 clean merges out of 15, against none out of 27 without co-op. Means to a merged result, with `claude-opus-5-5`:

| Scenario | Cost with co-op | Cost without | Time with co-op | Time without | Reports with co-op | Reports without |
| --- | --- | --- | --- | --- | --- | --- |
| `toolbar` | $3.24 | $3.04 | 368 s | 358 s | `2026-12-21T17-02-53Z` | `2026-12-20T20-50-26Z`, `2026-12-20T23-18-40Z` |
| `field-rename` | $1.92 | $2.02 | 194 s | 221 s | `2026-12-21T16-45-13Z` | `2026-12-20T20-57-08Z`, `2026-12-21T00-07-04Z` |
| `module-split` | $2.19 | $2.15 | 303 s | 279 s | `2026-12-21T16-18-33Z` | `2026-12-20T21-13-14Z`, `2026-12-21T12-55-03Z` |

Costs and times without co-op are of 6 of the 9 runs of each scenario: the other three, older, had no third session to finish the merge. `node bench/summarize.mjs bench/results/<report>.json` gives the whole table of a report.

The two batches before it, the same day, had 14 clean merges out of 15 each: `field-rename` failed once in `2026-12-21T13-48-10Z`, `module-split` once in `2026-12-21T15-20-27Z`. Single runs of the three scenarios on later builds, up to 1.1, were clean 11 times out of 12: `toolbar` in `2026-12-21T19-08-01Z` merged and did not build.

### Five people, three runs

`five-people` with `claude-opus-5-5` and code sharing, one run on each of three builds after 1.4.1. After the first two, what had gone wrong was corrected.

| Report | Branches merged without a conflict | What did not | Cost of the five sessions | Slowest session |
| --- | --- | --- | --- | --- |
| `2026-12-23T22-08-57Z` | 4 of 5 | `feature-d`, on `toolshed/cli.py`, which main had deleted by then | $4.47 | 265 s |
| `2026-12-24T09-56-17Z` | 4 of 5 | `feature-e`, on three files: its session had ended when another one changed the line next to its own | $4.26 | 215 s |
| `2026-12-24T15-53-09Z` | **5 of 5** | – | $4.92 | 319 s |

In the third, main with all five builds and passes its 91 tests. In the first two, main with the four was not built or tested. One run that works is not a rate, and there is no run without co-op to compare with: the scripted edits, merged with git alone, stop at the third branch.

### Other languages and sizes, 2026-12-22

Three more scenarios, with `claude-opus-5-5`, co-op 1.1 and code sharing. Costs and times are to a merged result: when the merge is not clean, they include a third session that finishes it.

| Scenario | Runs, each side | Clean merges without co-op | Clean merges with co-op | Cost with co-op | Time with co-op |
| --- | --- | --- | --- | --- | --- |
| `py-service`: Python, 44 modules | 5 | 0 of 5 | **5 of 5** | $2.26, 9% more | 263 s, 12 s longer |
| `go-inventory`: Go, 27 files | 1 | 0 of 1 | 1 of 1 | $5.02, 12% less | 737 s, 154 s shorter |
| `ts-monorepo`: TypeScript, 1,230 files | 2 with, 1 without | 0 of 1 | 2 of 2 | $3.47, 19% less | 387 s, 176 s shorter |

- **Python needed a fix.** In the first run with co-op, not counted in the table, git merged the branches and 6 of 55 tests failed: co-op did not compare fields and parameters in Python (#107). The five runs are with the fix.
- **Go was compared per file only** in co-op 1.1. In this run that was enough. Go is read by function since then, and the scenario has not been run again.
- One or two runs show that something works, not what it costs: the difference between two runs of one scenario is easily 15%.
- 44 of the 52 packages of `ts-monorepo` are generated from one template: it is a large repository, not a varied one.

Reports: `py-service` without co-op `2026-12-22T14-41-29Z` and `16-51-49Z`, with it `16-04-40Z` and `16-32-18Z`, before the fix `14-46-00Z`; `go-inventory` `14-50-29Z` and `15-05-29Z`; `ts-monorepo` `15-17-57Z` without, `15-27-50Z` and `16-23-47Z` with.

## Many people

`load.mjs` measures what co-op itself costs as a team grows (#136). It is free: no model, no Claude session. It needs `npm run build` first, takes 40 to 60 seconds and runs on macOS and Linux:

```bash
node bench/load.mjs --people 50
node bench/load.mjs --people 50 --sharing all
node bench/load.mjs --people 50 --files 100
node bench/load.mjs --people 200 --repos 20
```

It starts a real relay and two real checkouts, with their daemons and real hook calls, on a generated repository of 301 TypeScript files. Everyone else is a simulated checkout on the daemon's own relay link: a file changed every 3 to 6 seconds, seven files on the board (`--files` of its own, default 6, and the shared one), a plan whose tasks move every 15 seconds, notes, decisions, and answers to requests for code that git can merge. `apart` works where nobody else does. `shared` adds lines to `src/routes.ts`, which `--sharing` of the others (default 3, or `all`) change too. The relay is then killed, stays down for five seconds and comes back on the same database.

Results on 2026-12-23 after #149 and #150, Apple M2 Pro, 12 cores, 16 GB, Node.js 22.22, other work running on the machine. Times are median / 95th percentile, and include the start of the hook's own process (21 to 25 ms for an empty one). Five people on one file is the second column: the hook's own checkout and four others.

| People / repositories / others on the shared file | 5 / 1 / 3 | 6 / 1 / 4 | 20 / 1 / 3 | 50 / 1 / 3 | 50 / 1 / 48 | 200 / 20 / 3 |
| --- | --- | --- | --- | --- | --- | --- |
| `apart`: prompt, ms (the first one) | 47 / 48 (106) | 52 / 52 (116) | 46 / 48 (111) | 52 / 52 (106) | 45 / 46 (108) | 48 / 51 (106) |
| `apart`: read, ms | 47 / 51 | 51 / 95 | 46 / 85 | 49 / 68 | 45 / 49 | 46 / 53 |
| `apart`: edit, ms | 48 / 72 | 52 / 94 | 47 / 52 | 50 / 59 | 46 / 49 | 49 / 52 |
| `apart`: end of turn, ms | 89 / 92 | 86 / 107 | 78 / 87 | 88 / 101 | 77 / 90 | 83 / 92 |
| `shared`: edit, ms | 69 / 72 | 73 / 99 | 66 / 85 | 72 / 81 | 68 / 75 | 68 / 75 |
| `shared`: after the edit, ms | 68 / 71 | 72 / 82 | 65 / 73 | 69 / 78 | 65 / 70 | 66 / 68 |
| `shared`: end of turn, ms | 62 / 64 | 69 / 84 | 60 / 63 | 63 / 65 | 59 / 59 | 81 / 82 |
| `apart`: characters told in a session | 1,000 | 1,000 | 1,001 | 1,001 | 1,001 | 1,010 |
| the same, with a note to everyone from one person in five | 1,418 | 1,418 | 2,675 | 5,189 | 5,189 | 1,846 |
| `shared`: characters told in a session | 1,711 | 2,001 | 1,712 | 1,712 | 3,945 | 1,792 |
| A change reaches the others through the relay, ms | 3 / 5 | 2 / 3 | 3 / 5 | 3 / 7 | 3 / 6 | 2 / 4 |
| A change reaches everyone, from the write, ms | 332 / 382 | 314 / 382 | 327 / 374 | 312 / 364 | 321 / 364 | 322 / 363 |
| Relay: processor, memory | 0.3%, 50 MB | 0.3%, 46 MB | 1.4%, 53 MB | 3.3%, 54 MB | 3.1%, 57 MB | 6.0%, 60 MB |
| Relay: messages and KB sent a second | 2, 3 | 4, 7 | 91, 153 | 692, 1,147 | 689, 1,204 | 532, 886 |
| Daemon while its own agent does nothing (`shared`) | 0.5%, 76 MB | 0.5%, 70 MB | 0.8%, 86 MB | 1.2%, 81 MB | 1.3%, 92 MB | 0.8%, 84 MB |
| Relay killed: everyone back after, s; anything lost | 2.6; no | 2.6; no | 2.6; no | 2.7; no | 2.7; no | 2.9; no |
| Relay database after the run, KB | 539 | 616 | 1,722 | 4,347 | 4,351 | 5,176 |

Before #149 and #150, on the same machine and day: with 6 / 1 / 4, 137 / 147 ms for an edit of the shared file, 292 / 318 after it, 161 / 162 at the end of a turn, and 157 / 188 at the end of a turn `apart`; with 50 / 1 / 48, 133 / 141, 285 / 292, 163 / 167 and 158 / 164. The code graph is loaded once: that wait of about 60 ms was in the first edit, and is now in the first prompt.

Since then a hook no longer loads `node:http`: 40 calls each in turns on that machine, a read with nothing to say took 44 ms (median; 42 the fastest) instead of 54 (52), an empty process 24 (23).

After #151, against the same commit without it, one after the other on the same day:

| 50 people | before | after |
| --- | --- | --- |
| `apart`: characters told in a session with a note to everyone from one person in five | 5,189 | 2,270 |
| `shared`: the same | 5,900 | 2,985 |
| Relay: KB sent a second, 7 files each | 1,118 | 318 |
| Relay: KB sent a second, 100 files each | 8,333 | 315 |
| Relay, 100 files each: processor, memory | 3.3%, 93 MB | 1.5%, 69 MB |
| A change reaches the others through the relay, 100 files each, ms | 5 / 12 | 3 / 6 |
| 48 others on one file: code asked for in four minutes at rest, a minute | 7 | 4 |

The relay now sends what changed instead of the whole list and the whole plan. Compressing the whole lists was tried first: 410 KB a second, but 5.9% of the processor and 111 MB, 9 / 38 ms, and on a starved machine a link that dropped.

What the numbers leave out: the processor time of the `git` commands a daemon starts, a real network between the machines, and more than a minute of work. The database is mostly SQLite's write-ahead log, which stops growing at about 4 MB.

## The first runs, co-op 0.1

Ten runs, all on 2026-12-14 with `claude-opus-5-5`, on the same app tree and the same prompts (same hashes in the reports), all in the `toolbar` scenario, the only one there was: four without co-op, one with co-op, five with co-op and `--share-code`.

**No run produced a clean merge. Every run with code sharing left a smaller conflict than every run without it.**

| | Baseline | With co-op | With co-op and code sharing |
| --- | --- | --- | --- |
| Runs | 4 | 1 | 5 |
| Clean merges | 0 | 0 | 0 |
| Conflict files, lowest to highest | 6 to 9 | 6 | 1 to 2 |
| Conflict files, mean | 7.5 | 6 | 1.6 |
| Conflict hunks, lowest to highest | 9 to 13 | 11 | 2 to 3 |
| Conflict hunks, mean | 11.5 | 11 | 2.8 |
| Conflicting lines, lowest to highest | 156 to 320 | 253 | 38 to 75 |
| Files touched by both, lowest to highest | 10 to 11 | 9 | 9 to 12 |
| Cost of the two sessions, mean | $2.62 (3 runs) | $3.07 | $3.49 (4 runs) |

Run by run:

| Sessions started | Kind | Conflict files | Hunks | Lines | Touched by both | Tests alone | Session time | Cost |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `14-31-35Z` | baseline | 7 | 11 | 217 | 10 | 62 and 65 pass | 3m17s and 3m32s | $2.58 |
| `21-48-07Z` | baseline | 8 | 13 | 320 | 11 | 59 and 70 pass | 3m15s and 3m56s | $2.75 |
| `21-58-50Z` | baseline, recovered | 6 | 9 | 193 | 11 | 58 and 64 pass | 3m13s and 3m33s | lost |
| `22-10-36Z` | baseline | 9 | 13 | 156 | 11 | 62 and 66 pass | 3m08s and 3m32s | $2.53 |
| `14-59-30Z` | co-op `0.1.0+49bd010cf2` | 6 | 11 | 253 | 9 | 59 and 61 pass | 3m52s and 4m23s | $3.07 |
| `16-20-19Z` | co-op `0.1.0+523ed935cc`, code sharing | 1 | 3 | 43 | 9 | 61 and 65 pass | 3m20s and 6m13s | $3.45 |
| `21-31-35Z` | co-op `0.1.0+c1ede8f8af`, code sharing | 1 | 2 | 38 | 10 | 61 and 61 pass | 4m47s and 3m42s | $3.32 |
| `21-52-09Z` | the same | 2 | 3 | 53 | 11 | 61 and 65 pass | 3m22s and 6m33s | $3.64 |
| `22-05-16Z` | the same | 2 | 3 | 75 | 12 | 56 and 57 pass | 5m05s and 3m48s | $3.53 |
| `22-14-15Z` | the same, recovered | 2 | 3 | 49 | 10 | 62 and 65 pass | 3m42s and 5m45s | lost |

Each report is `results/2026-12-14T<started>.json`, except the two recovered runs (below). Every branch built and passed its tests alone; no merge could be tested, because none was clean. Build `0.1.0+c1ede8f8af` is the first with the end-of-turn check.

What the ten runs say, and what they do not:

- **The difference is consistent.** With code sharing the conflict was one or two files and two or three hunks, five times out of five; without it, six to nine files and nine to thirteen hunks, five times out of five (the run with co-op but without code sharing sits with the baselines). The two groups do not overlap on files, hunks or lines.
- **What is left is always the toolbar.** `src/components/Toolbar.tsx` conflicted in all five runs with code sharing, in two or three hunks, and its test file in three of them. Everything else both agents changed merged, including `types.ts`, `lib/settings.ts`, `DocumentsPage.tsx` and `SettingsPage.test.tsx`, which conflicted in all four baselines.
- **It is not a clean merge, and it costs more.** The sessions cost about a third more than the baseline's, and in every run with code sharing one of the two sessions ran longer than any baseline session, by 51 seconds to 2 minutes 37 seconds.
- **Stops were acted on where there was room.** co-op stopped 26 edits in the five runs. Sixteen were followed by a different edit and ten were sent again as they were. The eight stops on files other than the toolbar and its tests all ended in a file that merged.
- **The end-of-turn check never had anything to say.** In the four runs that had it, it looked eight times and held no agent. Each time the agent had already been told, at a tool call, everything that was true when it finished. The case it was built for, seen once in `16-20-19Z`, did not come up again.
- **A session that is over cannot be reached.** In `21-52-09Z` and `22-14-15Z` the conflict in the toolbar's tests was written more than a minute after the other session had ended. The agent that wrote it was stopped, knew, and said so to its user; the other side's agent was no longer there to adapt.
- **One agent built on the other's unmerged file.** In `22-05-16Z` the Export agent read the Search agent's new `useDismiss.ts` with `coop show`, wrote the same file byte for byte, and told the other side so; the two copies merged as one, and the Search agent recorded that the hook's signature stays fixed. The report counts this as duplicated work, because that count goes by name. It is the opposite: the first time in these runs that two branches shared new code instead of each writing its own.
- **The limits of ten runs.** One app, one pair of tasks, one model, one day, one machine. The first run with code sharing used an earlier build. Nothing here says what happens with three agents, a larger codebase, or tasks that overlap less.

### The two recovered runs

In two runs the sessions finished and the runner died before measuring. In `21-58-50Z`, `git` stopped working on the machine while the sessions ran (an Xcode installation began asking for its licence). In `22-14-15Z`, the `git clone` that starts the measuring raced git's own background maintenance in the bare repository, which was packing and deleting the objects being copied; the runner now turns that maintenance off there.

What the sessions left was measured afterwards by the same pipeline: their two patches as a fixture set, through `--dry-run` (see [Fixtures](#fixtures)). In both cases the trees that pipeline committed were checked to be identical, hash for hash, to the ones the sessions had left. So the merge numbers of these two runs are measured like the others; their cost and turn counts were lost with the runner's memory, and their session times come from its log.

| Sessions started | Measured in | Patches | co-op hook traces |
| --- | --- | --- | --- |
| `21-58-50Z` | `results/2026-12-14T22-04-55Z.dry-run.json` | `results/2026-12-14T22-04-55Z.dry-run/run-1/` | none, a baseline |
| `22-14-15Z` | `results/2026-12-14T22-21-02Z.dry-run.json` | `results/2026-12-14T22-21-02Z.dry-run/run-1/` | `results/2026-12-14T22-14-15Z/run-1/` |

`results/2026-12-14T22-14-15Z.json` is the runner's own report of the second one: zero valid runs and the error.

### The first run with the end-of-turn check, `21-31-35Z`

**The merge conflicted again in the toolbar component and nowhere else: one file, two hunks.** Nine of the ten files both agents changed merged cleanly. It cost about 29% more than the baseline.

- **The end-of-turn check had nothing to say, and said nothing.** It ran once in each session and held neither agent. That is the right answer here: each had already been told that the toolbar would not merge, and had seen both conflicts in `coop merge-check`, and nothing changed on the other side after that. So this run does not show whether the check helps; it shows that it stays out of the way.
- **Four stops out of seven were acted on.** All seven fell on the Export agent, because the Search agent happened to write every shared file first. Stopped once on `src/types.ts`, twice on `src/lib/settings.ts` and once on the stylesheet, it read the other side's diff each time and wrote a different edit; all three files merged. The other three stops were on the toolbar: it sent two of those edits again as they were, which goes through by design, and rewrote one.
- **Both agents forecast the merge.** Each one's last `coop merge-check` listed the toolbar with two conflicts and every other file shared at that point as merging cleanly, which is what `git merge` then did. Both said so in their final answer, with where the conflicts are and how to resolve them.
- **The same places as before, minus one.** What still conflicts is the parameter list of `Toolbar`, a single line in the base that both features have to rewrite, and the markup that the Search agent wrapped in groups and the Export agent inserted its menu into. The import lines, which conflicted in the run before, merged this time. The agents had agreed where the Export menu goes within the first minute, before either wrote the file; they could agree on the result, not make two rewrites of the same lines merge.

### The first run with code sharing, `16-20-19Z`

**The merge still conflicted, in one file instead of six or seven.** Of the nine files both agents changed, eight merged cleanly: the `Settings` type and its defaults, both pages, their tests, the toolbar's tests and the shared stylesheet. The toolbar component did not. It cost about 12% more than the run without code sharing and 34% more than the baseline, and the second session ran almost three minutes longer than the first.

- **The agents read each other's code before writing next to it.** One of them ran `coop show --diff` on every file the other had changed, eleven times in all, and `coop merge-check` three times, the last one as its final check next to the build.
- **A stop that was acted on.** The first stop was on `src/types.ts`: an edit to `Settings` that would have collided with the other side's new field, shown in the stop. The agent read the other side's diff, placed its fields elsewhere in two smaller edits, and `coop merge-check` said "merges cleanly", which the real merge confirmed. The runner counts this stop as "made anyway", because it counts any later edit of the same file; that measure was written for the older stop and overstates here. Reports now also count, apart, the stops followed by the very change that was denied.
- **Edits that were let through.** In eight files the other side was changing, an agent's edit came with the note that the trial merge said it merged, instead of a stop. All eight merged.
- **The file that still conflicts is one where no placement merges.** Both features changed the same import line and the same one-line signature of `Toolbar`, and the Search agent wrapped the toolbar's JSX in groups, re-indenting the lines the Export agent had inserted next to. It was stopped twice on that file (it rewrote it once in between), then sent the same file again, which goes through by design. It told the other side that the two versions cannot merge as text, how to resolve it, and recorded the toolbar's new structure as a decision.
- **Nobody was left on the other side.** The Export agent had made its last tool call four seconds before that file was written and was composing its final answer; its session ended seven seconds later. co-op speaks through tool calls, so nothing could reach it. Its checkout answered for its code to the end. Since this run co-op also looks once more when an agent is about to finish, and holds it if a file stopped merging; the later runs have it.

On its own this run could not say whether the drop from eleven hunks to three was the plugin or the draw. The four runs after it gave the same picture.

### The first pair, without code sharing: `14-31-35Z` and `14-59-30Z`

**In the first pair of runs co-op did not prevent the conflict.** The merge conflicted in both, with the same number of hunks. With co-op it cost about 19% more and took about a minute longer.

What the agents knew, and what they did with it:

- **They knew everything co-op had to tell.** Within ten seconds of starting, each had read the board (`coop who`, `coop plan`), and each had the other's task and the files and declarations it was changing. They sent each other four messages and recorded decisions: Export reads the same `visibleDocuments` list the filters feed, the Export button goes in the toolbar's last group ("whoever merges second moves it there"), each keeps its own CSS class names.
- **They agreed on how to resolve the conflicts, not on how to avoid them.** Both features have to add to the same lines: the toolbar's props and JSX, the `Settings` type and its defaults, the settings page, the tests. co-op tells an agent that the other is changing that code but cannot give it the other's code to build on, so each one retried the denied edit and went ahead: 9 of 10 times. Both final messages list the conflicts to expect and how to settle them.
- **The one edit that was dropped** is `Button.tsx`: after the denial the Export agent did without the `ref` prop that, in the baseline, both branches had added identically.
- **Duplication was chosen knowingly.** The Search agent offered its `useDismiss` hook and dropdown styles; the Export agent declined, because that code was not in its checkout and its branch had to build alone, and kept its own Escape and click-outside handling. Both said so in their final messages.

Smaller differences that one run cannot attribute to co-op: the shared stylesheet, the largest conflict of the baseline (119 lines), merged cleanly; `Toolbar.test.tsx` conflicted more (163 lines), because one side rewrote the file. One of the messages arrived cut off, and its reader noticed.

In the baseline the "none" for duplicated work already showed the limit of counting by name: `ExportMenu` and `FiltersMenu` each carried their own dropdown logic, and both branches added the same `ref` prop to `Button`, which git merged silently.

## How the sessions are started

```
claude -p --output-format json --permission-mode acceptEdits --setting-sources project,local --allowedTools <rules>
```

with the prompt on standard input and the clone as working directory.

- **Never `--bare`.** It skips hooks, and hooks are how co-op takes part in a session.
- **`acceptEdits`** lets a session create and edit files inside its own clone. Writing anywhere else needs a permission prompt, and with nobody to answer in `-p` mode a prompt is a denial.
- **The allowed Bash commands** are the project's own: `npm run build`, `npm test`, `npm run typecheck`, `npx tsc` and `npx vitest`, or those of the scenario's `allowedTools`. No installs and no git writes; the harness makes the commits.
- **`--setting-sources project,local`**: your own Claude Code settings (`~/.claude/settings.json`) do not apply, and neither do the plugins and skills they enable. An effort level, a plugin or a permission there changes what a session costs and does, so results from two machines, or from one machine before and after a change of settings, would not compare. Reports from before this rule (December 14, 2026) ran with the settings of the machine that made them.
- When the benchmark is itself started from inside a Claude Code session, that session's environment variables are removed for the sessions under test.

## With co-op

`--with-coop` changes nothing in the experiment except that the two sessions can see each other through co-op. The task prompts are byte for byte the ones of the baseline and do not mention co-op: the plugin has to make the difference by itself.

`--share-code` adds the one thing the first with-co-op run showed was missing: each agent can read the other's unmerged version of a file, and co-op runs a trial merge against it before and after every edit. [The first runs](#the-first-runs-co-op-01) has the five runs made with it.

On top of a baseline run, each run:

1. Starts a relay of its own (`packages/server/dist/coop-server.cjs`) on a free loopback port, with a random token and its database in the run's temporary directory. Build it first with `npm install && npm run build` in the repository root.
2. Starts each session with `--plugin-dir <repo>/plugin`, with `COOP_SERVER`, `COOP_TOKEN` and `COOP_USER` (`dev-a` or `dev-b`) in its environment, and with two more allowed tools: `Bash(coop:*)`, so the agent can run the `coop` commands the plugin's notes point to, and `Skill`, for the plugin's skill. The two clones share `origin`, which is what puts them in the same co-op room.
3. Sets `COOP_TRACE`, so the plugin appends every hook call and its answer to `coop-trace-<feature>.jsonl` in the run's artifacts.
4. After the sessions and before the commits, stops the co-op daemon of each clone (`coop stop`) and then the relay. co-op keeps its state under `.git/coop/`, so none of it lands in the commits; a co-op file found in a working tree is reported as `strayFiles`.

From each trace the report counts the hook calls co-op answered, the edits it **denied** (with the reason the agent was given, and whether the agent then edited that file anyway: co-op denies once and lets the retry through), the **notes** it attached to tool results (with their text), and the `coop` commands the agent chose to run by itself. Workspace and home paths in the traces are replaced with `<workspace>` and `~`.

An edit co-op denies is also listed among the session's `permissionDenials`, next to the calls Claude Code's own permissions refused.

Do not rebuild the repository root while a run is going: the sessions' hooks would then run another build than their daemons.

### When one branch was built on the other

An agent that is stopped where no placement merges can take the other's unmerged version of the file and make its change inside it (`coop adopt`, described in the [guide](../docs/guide.md#building-on-a-teammates-unmerged-work)). Its branch then contains the other's work, and a plain merge of the two is not how such a pair is meant to be merged. So after the plain merge, which is measured exactly as in every other run, the runner asks each clone what its branch is built on (`coop stack --json`), and when one is built on the other:

1. merges the branch that was built on into a copy of `main` (`main-stacked` on the run's `origin`);
2. in the other clone, fetches and runs `coop restack --onto origin/main-stacked`, as its developer would once the first branch is merged, and pushes the result as `<branch>-restacked`;
3. merges that into `main-stacked`, resolving nothing, and if it is clean builds and tests the result.

If `coop restack` refuses or finds conflicts, the branch is merged as it is, and what happened is recorded. The outcome of this second merge is reported **next to** the run's outcome, never instead of it: `outcome` stays what two branches merged the plain way give, in every run, so runs with and without this stay comparable. `restack.outcome` answers the other question: what the team gets if it follows the procedure co-op asks for.

No run in [The first runs](#the-first-runs-co-op-01) has this measurement: they were made before it existed. It is tested without sessions (`test/bench-restack.test.mjs`): two clones, one built on the other, a plain merge that conflicts and a restacked one that does not.

## The report

Each invocation writes `results/<timestamp>.json` and a directory `results/<timestamp>/run-<n>/` with the evidence: the patch each branch produced, the conflict diff, and the build and test logs. Dry runs are written as `<timestamp>.dry-run.*` and ignored by git, except the two that measured the [recovered runs](#the-two-recovered-runs).

```
scenario                    the tasks (absent: toolbar); null in a dry run
                            without --scenario
stagger                     { feature, seconds }: how much later that session started;
                            null when both started together (absent: together)
summary                     rates and totals over all runs
runs[]
  outcome                   one of the outcomes above
  sessions.<feature>        duration, turns, cost, models, denied tool calls,
                            the session's final message, files changed
  sessions.<feature>.coop   with --with-coop: hook calls, denials (how many were
                            followed by an edit of the same file, and how many
                            by the very change denied), notes, coop commands the
                            agent ran, the trace file
  filesTouchedByBoth
  merge.steps[].conflicts   path, type, hunks, conflicting lines
  checks.<feature>          build and test of the branch alone
  checks.merged             build and test after the merge, null if it conflicted
  restack                   only when one branch was built on the other:
    builtOn                   which branch, on whose, which files
    order                     the order the two were merged in
    restack                   what coop restack answered: done, waiting, conflicts, refused
    merge                     the second merge: clean, conflict files and hunks
    outcome                   as above, for the second merge
    steps                     with more than two branches: for each, in the order
                              merged, what coop restack answered, whether the merge
                              was clean, and the conflicts
  checks.restacked          build and test after the second merge, when it is clean
  duplicates.symbols        exported names created on both sides, with their files
  duplicates.components     React components created on both sides
  duplicates.files          files added at the same path on both sides
  duplicates.newExports     everything each side added, to spot the same thing
  duplicates.newComponents  built twice under different names
withCoop, coop.build        whether co-op was on, and which plugin build
summary.coop                totals of hook calls, denials, denials overridden,
                            denials repeated as they were, notes, agent-run
                            commands
summary.stackedRuns         runs in which one branch was built on the other
summary.stackedOutcomes     how the second merge came out in those
tasks                       each prompt's file and sha256, to tell prompt versions apart;
                            null in a dry run
sessionConfig, environment  permission mode, allowed tools, tool versions (toolchain:
                            the scenario's own, such as Python's)
```

In a conflict, "ours" is `main` with `feature-a` already merged and "theirs" is `feature-b`.

## Fixtures

`--dry-run` replaces step 2 with `git apply` of one patch per branch and leaves everything else as it is, so the clone, merge and measure pipeline can be tested deterministically. It is also how a run is recovered when the sessions finished and the measuring did not: the runner keeps the workspace and says where; put each clone's work as `feature-a.patch` and `feature-b.patch` in a directory under `fixtures/`, and run `--dry-run --scenario <its scenario> --fixtures <that name>`. Each set has an `expected.json`; the dry run fails if what it measured differs.

| Set | What it exercises |
| --- | --- |
| `textual-conflict` | Both branches rework the toolbar and each adds its own `Dropdown` component and click-outside hook. The merge conflicts in 5 files and the duplicates are detected. |
| `semantic-conflict` | One branch renames a `Toolbar` prop, the other adds a page that uses the old name. No file is touched by both, the merge is clean, and the merged code neither builds nor passes its tests. |
| `toolbar`, `field-rename`, `module-split` | The patches of a recorded baseline run of each scenario, read from `results/` (`patches` in `expected.json`). The dry run must measure what the report of that run says, so it also shows that a change to the runner left the old numbers comparable. |
| `py-service` | Hand-written. Four files are touched by both and git merges them all; each branch is green, the merge compiles and three of its tests fail. |
| `go-inventory` | Hand-written. The same 15 files on both sides, all in conflict; each branch is green. |
| `ts-monorepo` | Hand-written. 13 files on both sides and conflicts in 8, in four packages, the deleted module among them; each branch is green. |
| `five-people` | The scripted edits of `tasks/five-people/edits.mjs`, each made on main alone. All five branches are green, and the merge stops at the third, which deleted a file the first two changed. |
| `five-people-ts`, `five-people-go` | The same, of their own `edits.mjs`. All branches are green; the Go merge stops at the second, the TypeScript one at the fourth. |

The patches apply to the scenario's app as it is in this repository. After changing the app, regenerate them: apply each patch to a copy of the old app, port it to the new one, check that it builds and passes its tests alone, and save `git diff --cached --binary` over it.

## Limits

- **Few apps, few pairs of tasks.** The tasks are written to overlap, as two people working on the same screen would. The rates say how agents behave on overlapping work, not how often real work overlaps. Three of the nine scenarios share one small app, its conventions and its tests. In `ts-monorepo` 44 of the 52 packages come from one template: they make the repository large, not varied.
- **Duplicate detection goes by name.** A `Dropdown` on one side and a `Menu` on the other that do the same job are not counted; `duplicates.newComponents` and `newExports` list what each side added so a person can check. The extraction is a text heuristic over top-level declarations, not a parser.
- **Merge order is fixed**: `feature-a`, then `feature-b`. The second merge of a run where one branch was built on the other takes the order that dependency gives.
- **The second merge is made by the runner, not by an agent.** It runs `coop restack` with nobody deciding anything. If the restack reports conflicts, a person or an agent would go on from there; the runner records them and stops.
- **Semantic conflicts are only seen when the merge is clean.** A run that conflicts textually may hide more breakage behind the conflict.
- **Agents are not deterministic.** The same prompts produce different code each time.

## Layout

```
bench/
  run.mjs        the experiment
  summarize.mjs  one table per scenario from its reports
  load.mjs       many people on one relay, without a model
  five-people.mjs  the five-people scenarios played by scripts, without a model
  replay.mjs     the recorded runs played again, without a model
  app/           the app of the first three scenarios; a standalone npm package
  apps/          the apps of the scenarios that bring their own
  tasks/         the scenarios: two feature prompts in a folder each (five in three), and what their app needs
  fixtures/      canned patches for --dry-run
  results/       reports
```
