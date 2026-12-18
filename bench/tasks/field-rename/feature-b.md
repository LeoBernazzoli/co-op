Add an Insights page that summarises the documents.

What I want:

- A third page, **Insights**, at `#/insights`, linked in the header between "Documents" and "Settings".
- A row of three summary cards: the number of documents, how many are starred, and their total size, formatted like the sizes in the document list.
- A "By type" table: one row per document type (Note, Spreadsheet, Presentation, PDF) with how many documents there are and their total size, the largest total first. A type with no documents shows 0 and stays in the table.
- A "Largest documents" list: the five largest, with title, type and size, the largest first.
- A "Recently updated" list: the documents updated in the last 30 days, the newest first, with title, owner and date, the date formatted as in the document list. When there are none it says "Nothing updated in the last 30 days". The current time is passed in, so that tests do not depend on the clock.
- The page summarises the sample documents the Documents page starts with; sharing live state between the two pages comes later.
- The calculations are pure functions in `src/lib/`, with unit tests; the page has tests of its own.
- Keep the look consistent with the rest of the app: use the existing design tokens and put the styles where the other component styles live.

Do not add dependencies. `npm run build` and `npm test` must both pass when you are done. Leave the changes uncommitted: I will review the diff and commit it myself.
