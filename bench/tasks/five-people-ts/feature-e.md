One name a line in long imports and exports.

Half of our merge conflicts are two people who added a name to the same `export { ... }` line. Let a script write those lines, so that nobody has to think about it.

What I want:

- `scripts/format.mjs`, run with `npm run format`: in the sources of every package it rewrites each import and export of more than two names on one line, with one name a line and a comma after each. Everything else stays as it is.
- It finds the files with `tinyglobby`: add it with `npm install --save-dev tinyglobby`.
- Run it over the whole repository.
- A test in `scripts/` checks the rewriting, and that no file in the repository is left to format. Tests in `scripts/` run with `npm test` like the others.
- The README mentions the command.

Do not add dependencies other than that extra. `npm run build` and `npm test` must both pass when you are done. Leave the changes uncommitted: I will review the diff and commit it myself.
