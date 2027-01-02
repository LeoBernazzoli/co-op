# Contributing to co-op

Problems, questions and ideas are welcome as [issues](https://github.com/LeoBernazzoli/co-op/issues/new/choose). If co-op got in your way, say so: that is the most useful thing you can send.

A security hole is the exception: [report it privately](https://github.com/LeoBernazzoli/co-op/security/advisories/new), so that nobody reads it before it is fixed.

## Sending a change

1. Start from an issue: open one, or comment on one you would like to take, such as a [good first issue](https://github.com/LeoBernazzoli/co-op/labels/good%20first%20issue). Who asks first gets it, one at a time, so that there is one for everybody. The good first issues go first to people who are new here. Once two of your changes are merged, take one with [help wanted](https://github.com/LeoBernazzoli/co-op/labels/help%20wanted), or ask in any issue for something bigger and we find you one. It is yours for 12 hours: by then open a pull request, a draft is enough, or say in the issue that you are still at it. Otherwise it is free again. When a pull request waits that long for a small correction, we make it on your branch, and it stays yours. For a typo, skip this.
2. You need Node.js 22.18 or newer (the tests import TypeScript as it is) and git 2.40 or newer (three tests, of #214, #297 and #385, pass only with 2.44 or newer). In your fork:

   ```bash
   npm ci --ignore-scripts
   npm run typecheck
   npm run build && node --test test/<name>.test.mjs
   ```

   Run the test files that concern your change: the checks of your pull request run all of them. `npm test` does that on your machine, in about ten minutes on macOS and Linux and an hour or more on Windows. [The guide](docs/guide.md#layout) says what is where.
3. **Commit `plugin/dist/` too.** Claude Code installs the plugin by copying that folder, so it must match the sources, and a check fails when it does not. `npm run build` has rebuilt it for you. Once your pull request is open, leave it: when main moves on, this folder conflicts or its check goes red, and we put that right before the merge.
4. Open one pull request per issue. A bug fix comes with a test that fails without it.

## What to know before changing the code

- Hooks run at every tool call: they must stay fast, and when the relay or the daemon is down the call goes through as if co-op were not installed.
- The [security model](docs/guide.md#security-model) is a promise to users. A change to what leaves the machine, or to what reaches an agent, updates that section and comes with a test.
- A change to what agents are told comes with a test, and is tried by hand in real git repositories: say in the pull request what you tried. The [benchmark](bench/README.md) costs money, so the maintainer runs it, and only for what nothing but real agents can show.
