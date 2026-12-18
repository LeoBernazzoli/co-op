Let people rename and duplicate documents from the list.

What I want:

- Each row gets a **Rename** action next to "Delete". It turns the title into a text field with the current title selected. Enter, or leaving the field, saves; Escape cancels. The title is trimmed, and an empty one is not saved: the old title stays. Saving a new title sets "Last updated" to now.
- Each row also gets a **Duplicate** action. It adds a copy right after the original in the list, titled "<title> (copy)", then "<title> (copy 2)" and so on, never the same as an existing title. The copy has the original's type and size, the current display name as owner, is not starred, and was last updated now.
- The actions are buttons labelled for screen readers like "Delete" is: "Rename <title>" and "Duplicate <title>".
- The new logic goes with the other document helpers in `src/lib/documents.ts`, as pure functions with unit tests. The current time is passed in, so that tests do not depend on the clock.
- Add tests for renaming and duplicating from the list, and keep the existing tests passing.
- Keep the look consistent with the rest of the app: use the existing design tokens and put the styles where the other component styles live.

Do not add dependencies. `npm run build` and `npm test` must both pass when you are done. Leave the changes uncommitted: I will review the diff and commit it myself.
