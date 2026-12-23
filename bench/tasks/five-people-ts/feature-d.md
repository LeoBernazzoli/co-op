List the orders nobody has paid.

The shop floor wants to see, first thing in the morning, which orders are waiting for money and for how long.

What I want:

- `openOrders(orders, today)` in `packages/reports`: the orders that are placed and not paid, the oldest first, with their id, their customer, the days since they were placed and the total. Put what counts the days between two dates in the kernel, with the other date functions.
- `openLine(row)` prints one of them as a line for the terminal, in red when it is more than 30 days old. Use `picocolors` for the color: add it with `npm install picocolors`.
- `GET /reports/open` returns the list.
- Add tests for the list, the line and the endpoint.

Do not add dependencies other than that extra. `npm run build` and `npm test` must both pass when you are done. Leave the changes uncommitted: I will review the diff and commit it myself.
