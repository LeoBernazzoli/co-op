Rename the package of the reports, and let the API say which there are.

`report.LowStock` reads like a verb, and every new colleague looks for `reports`, like `orders`. The dashboard also wants to ask the API which reports exist instead of keeping its own list.

What I want:

- `internal/report` becomes `internal/reports`, package `reports`, with its history: move the files with `git mv`. Nothing stays in the old folder.
- Everything that uses it imports the new path. The README lists the new one.
- `reports.Names()` returns the names of the reports as they are in the URLs: `low-stock` and `value`.
- `GET /reports` returns that list.
- Add a test for the new endpoint, and keep the rest passing.

Do not add dependencies. `go build ./...` and `go test ./...` must both pass when you are done. Leave the changes uncommitted: I will review the diff and commit it myself.
