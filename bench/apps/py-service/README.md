# Toolshed

The back office of a tool-lending library: a catalogue of tools, the members who borrow them, loans with due dates and late fees. A command line for the desk, and a small JSON API.

Python 3.12, standard library only.

```bash
python3 -m compileall -qf .     # check that everything compiles
python3 -m unittest             # run the tests
python3 -m toolshed --db shed.db seed
python3 -m toolshed --db shed.db overdue
python3 -m toolshed --db shed.db serve --port 8000
```

## Layout

```
toolshed/
  models/      Item, Member, Loan: plain dataclasses
  rules/       pure functions: loan periods, who may borrow, late fees
  storage/     the Storage interface, in memory and in SQLite
  services/    use cases: catalogue, members, loans
  reports/     read-only views over the storage
  http/        the JSON API, a WSGI application
  cli.py       the command line
tests/         one module per module above
```

Money is an integer number of cents. Dates are `datetime.date`; the rules and the services never read the clock, they are given `today`.
