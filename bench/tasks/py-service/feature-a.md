Charge late fees by the kind of tool, and give the loan's dates clear names.

A power tool that comes back late costs us more than a hammer, and the board has approved new fees. While we are in there, `taken`, `due` and `returned` keep confusing people: two of them read like yes-or-no flags.

What I want:

- In `Loan`, rename `taken` to `lent_on`, `due` to `due_on` and `returned` to `returned_on`. Do not keep the old names as aliases: the whole code base uses the new ones, the SQLite columns included. We have no database in production yet, so there is nothing to migrate.
- The late fee depends on the item's category: 20 cents a day for hand tools, 60 for power tools, 35 for garden tools. The first day late is free, for every category: one day late costs nothing, two days late cost one day's fee. The ceiling stays 1500 cents.
- `late_fee` therefore takes the item too: `late_fee(loan, item, today)`. `days_late` still counts every day past the due date, the free one included.
- Everything that shows or adds up fees follows: returning an item, the overdue report, and the check on how much a member owes before borrowing, which has to know the item of each past loan.
- What the outside sees keeps its names: the JSON of the API still says `taken`, `due` and `returned`, and the command line prints the same lines as today, apart from the amounts.
- Update the tests to the new names and amounts, add tests for the fee of each category and for the free day, and keep them all passing.

Do not add dependencies. `python3 -m compileall -qf .` and `python3 -m unittest` must both pass when you are done. Leave the changes uncommitted: I will review the diff and commit it myself.
