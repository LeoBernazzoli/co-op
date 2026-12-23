Give money a package of its own.

`packages/kernel` is imported by everything, so every change to how we round or print an amount rebuilds and retests the whole company. The money functions are also the ones finance wants to review.

What I want:

- Move `packages/kernel/src/money.ts` to a new package `packages/money`, imported as `@atlas/money`, with the tests that go with it. It needs nothing from the kernel.
- The kernel no longer exports `Cents`, `portion`, `sum` and `formatCents`: whoever uses them imports them from `@atlas/money`. No re-export, or nobody will ever change their imports.
- Add the package to the root `tsconfig.json`, and to the `references` of every package that uses it.
- The README lists it.
- Nothing else changes: the same tests pass, only in another place.

Do not add dependencies. `npm run build` and `npm test` must both pass when you are done. Leave the changes uncommitted: I will review the diff and commit it myself.
