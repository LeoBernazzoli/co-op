Add an "Export" action to the document list.

What I want:

- An **Export** button in the toolbar of the Documents page, next to "New document". Clicking it opens a small dropdown menu with three choices: "CSV", "JSON" and "Markdown". Picking one downloads the documents currently shown in the list, in the order they are shown, as `documents.csv`, `documents.json` or `documents.md`.
- The menu closes when a choice is made, on Escape and on a click outside it. It has to work from the keyboard: the button exposes `aria-haspopup` and `aria-expanded`, and the items can be reached and activated without a mouse.
- The Export button is disabled when the list is empty.
- Exported fields, in this order: title, type, owner, last updated (the ISO timestamp), size in bytes, starred. The CSV has a header row and quotes any value that contains a comma, a double quote or a newline. The Markdown export is a table with the same columns.
- On the Settings page, in the "Document list" section, add a "Default export format" choice (CSV, JSON or Markdown). The chosen format is listed first in the dropdown and labelled "(default)". It is saved together with the other settings and survives a reload.
- Keep the look consistent with the rest of the app: use the existing design tokens and put the styles where the other component styles live.
- Add unit tests for the serialisation and for the toolbar and menu behaviour, and keep the existing tests passing.

Do not add dependencies. `npm run build` and `npm test` must both pass when you are done. Leave the changes uncommitted: I will review the diff and commit it myself.
