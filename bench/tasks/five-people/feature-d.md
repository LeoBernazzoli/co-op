Keep a note of the state a tool came back in.

When a drill comes back without its charger we write it on a sticky note, and the sticky note gets lost. The person at the desk should be able to write it down with the return.

What I want:

- A `Loan` has a `note`, a text that is empty unless something was written down. Both storages keep it; in SQLite it is a column of `loans`. We have no database in production yet, so there is nothing to migrate.
- `LoanService.give_back` takes an optional `note` and saves it with the loan.
- On the command line, `toolshed return <loan> --note "no charger"`. What it prints stays as it is.
- In the API, `POST /loans/<id>/return` accepts an optional body `{"note": "no charger"}`, and every loan in the JSON has its `note`, empty when there is none.
- Add tests in `tests/test_notes.py` for the service, both storages, the command and the endpoint, and keep the existing tests passing.

Do not add dependencies. `python3 -m compileall -qf .` and `python3 -m unittest` must both pass when you are done. Leave the changes uncommitted: I will review the diff and commit it myself.
