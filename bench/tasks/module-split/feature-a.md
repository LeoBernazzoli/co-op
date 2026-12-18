Restructure the document list code, without changing what the user sees.

The Documents page grew by accretion, and the next features will land there. Before they do, I want its code split along clear lines.

What I want:

- Move the documents' state and actions out of `DocumentsPage` into a `useDocuments` hook in `src/hooks/useDocuments.ts`, built on a reducer: a pure `documentsReducer` in `src/lib/documentsReducer.ts`, with one action per change (create, toggle star, delete, change the sort order). `DocumentsPage` only lays out the toolbar and the list.
- Move `createDocument`, `toggleStar`, `removeDocument` and `nextUntitledTitle` from `src/lib/documents.ts` into the reducer's module, and delete `src/lib/documents.ts`.
- Give the list components a folder of their own, `src/components/document-list/`: `DocumentList.tsx` (the table and its header), `DocumentRow.tsx`, and the row's star button and its actions cell as components of their own (`StarCell.tsx`, `RowActions.tsx`), with an `index.ts` that exports `DocumentList`. Delete the old files: nothing imports from the old paths.
- Markup, class names, styles and behaviour stay exactly as they are. The existing tests keep passing, moved next to the code they cover. Add unit tests for the reducer and for the hook.

Do not add dependencies. `npm run build` and `npm test` must both pass when you are done. Leave the changes uncommitted: I will review the diff and commit it myself.
