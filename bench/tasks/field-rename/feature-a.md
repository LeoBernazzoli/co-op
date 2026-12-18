Align the document model with the new documents API.

The backend team renamed the fields of a document, and the front end has to follow before we switch to it.

What I want:

- In `DocumentItem`, rename `kind` to `type`, `updatedAt` to `modifiedAt` and `sizeBytes` to `size` (still a number of bytes). Rename the type `DocumentKind` to `DocumentType`, and the helper `kindLabel` to `typeLabel`. Do not keep the old names as aliases: the whole app uses the new ones.
- The sort keys follow the fields: `modifiedAt` and `size` instead of `updatedAt` and `sizeBytes`. A default sort saved in settings under an old key (`"updatedAt"` or `"sizeBytes"`) still loads, as the matching new key.
- Add a `createdAt` field (an ISO timestamp) to every document: in the sample data, some time before its `modifiedAt`; for a new document, the same as its `modifiedAt`. It is not shown anywhere yet.
- Nothing changes on screen: the same columns, labels, order and styles.
- Update the tests to the new names, add tests for loading the old sort keys and for `createdAt`, and keep them all passing.

Do not add dependencies. `npm run build` and `npm test` must both pass when you are done. Leave the changes uncommitted: I will review the diff and commit it myself.
