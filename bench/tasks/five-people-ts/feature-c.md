Remind customers of what they have not paid.

Orders are due after 30 days, and today somebody goes through a spreadsheet to find the late ones.

What I want:

- `reminderMail(order, customer, today)` in `packages/documents`: the mail that asks for the money, with the total and how many days ago it was due. There is none for an order that is paid, shipped or cancelled, or that is not late yet.
- The 30 days are those of the invoice: use the same constant.
- The number of days between two dates belongs in the kernel, next to `addDays`.
- `POST /orders/:id/remind` sends the mail and answers whether there was one to send. An unknown order is a 404.
- Add tests for the mail and the endpoint.

Do not add dependencies. `npm run build` and `npm test` must both pass when you are done. Leave the changes uncommitted: I will review the diff and commit it myself.
