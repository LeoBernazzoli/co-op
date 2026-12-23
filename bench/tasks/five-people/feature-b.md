Add a member statement: everything a member has borrowed, and what they owe.

At the desk we keep being asked "what do I still have, and do I owe you anything?", and today the answer takes three commands and a calculator.

What I want:

- A new report, `toolshed/reports/statement.py`, with a `statement(storage, member_id, today)` function. It lists the member's open loans, the one due first at the top, each with the item's name, the day it was taken, the day it is due, how many days are left (negative when it is late) and the late fee so far; then the returned ones, the latest return at the top, each with the item's name, the day it was taken, the day it came back, how many days late it was and its fee.
- The statement also carries the totals: how many loans are open, how many of them are late, and the sum of all the fees, open and returned.
- An unknown member is the usual "no member with id" error. A member with no loans gets an empty statement, not an error.
- On the command line, `toolshed statement <member>` prints the member's name, one line per loan, and a last line with the totals; amounts are printed like everywhere else. When there are no loans it says "No loans".
- In the API, `GET /members/<id>/statement` returns the same as JSON: `member`, `open`, `returned` and `totals`, with ISO dates and fees in cents.
- The fees come from the existing rules in `toolshed/rules/`, never from a second calculation.
- Add tests for the report, the command and the endpoint, and keep the existing tests passing.

Do not add dependencies. `python3 -m compileall -qf .` and `python3 -m unittest` must both pass when you are done. Leave the changes uncommitted: I will review the diff and commit it myself.
