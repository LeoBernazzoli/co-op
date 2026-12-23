Print the value of the stock and the orders at the command line.

Both exist in the API only, and the accountant has no browser at the till.

What I want:

- The stock value report also says how much of it is promised to orders: `ReservedCents`, `reservedCents` in the API.
- The command `value` prints it: `66 units, 464.40, of which 12.60 reserved`.
- The command `orders` prints every order, the oldest first, with its customer, total and status: `O0002 Tomas Lind 12.60 open`.
- Amounts are printed by one small function, also where an order is placed: today the format is written out there.
- Update the tests whose values change, and add one for the two commands.

Do not add dependencies. `go build ./...` and `go test ./...` must both pass when you are done. Leave the changes uncommitted: I will review the diff and commit it myself.
