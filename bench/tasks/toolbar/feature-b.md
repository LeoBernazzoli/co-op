Add search and filters to the document list.

What I want:

- A search box in the toolbar of the Documents page that filters the list by title as you type: case-insensitive, matching anywhere in the title. When it is not empty it shows a button that clears it.
- A **Filters** button next to the search box. It opens a dropdown with one checkbox per document type (Note, Spreadsheet, Presentation, PDF) and a "Starred only" checkbox, plus a "Clear filters" action. The button shows how many filters are active, for example "Filters (2)". The dropdown closes on Escape and on a click outside it, and it has to work from the keyboard: the button exposes `aria-haspopup` and `aria-expanded`.
- The toolbar is getting crowded, so regroup its layout into three groups: title and count on the left; search and filters in the middle, with the search box taking the free space; sorting and "New document" on the right. Below 720px wide the groups wrap onto separate rows.
- The count in the toolbar reflects what is shown: "3 of 10 documents" while a search or a filter is active, "10 documents" otherwise.
- When nothing matches, show an empty state that says so and offers a "Clear search and filters" button, instead of the "No documents yet" one.
- On the Settings page, in the "Document list" section, add a "Remember search and filters" checkbox. When it is on, the last search text and filters are restored on the next visit; when it is off they reset on reload. It is saved together with the other settings.
- Keep the look consistent with the rest of the app: use the existing design tokens and put the styles where the other component styles live.
- Add unit tests for the filtering logic and for the toolbar behaviour, and keep the existing tests passing.

Do not add dependencies. `npm run build` and `npm test` must both pass when you are done. Leave the changes uncommitted: I will review the diff and commit it myself.
