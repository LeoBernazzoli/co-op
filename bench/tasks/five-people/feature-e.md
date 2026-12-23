Print a label for the shelf of each tool, with a QR code when we can.

New volunteers put tools back in the wrong place. A label on the shelf with the name and the id would help, and a QR code would let them scan it.

What I want:

- A new module, `toolshed/labels.py`, with a `label(item)` function that returns the lines of a label: the name, the id with the category in brackets, for example `T0001 [power]`, and under them the id as a QR code drawn in text.
- The QR code comes from the `segno` package. It is optional: when it is not installed the label simply has no QR code. It is not installed here, and the tests must pass without it.
- Declare it in a `pyproject.toml` at the top of the repository, for setuptools: the name `toolshed`, version 0.1.0, Python 3.12 or newer, and an extra called `labels` that needs `segno` 1.6 or newer. Do not install anything now.
- On the command line, `toolshed label <item>` prints the label. In the API, `GET /items/<id>/label` returns `{"item": id, "lines": [...]}`. An unknown item is the usual "no item with id" error.
- Add tests in `tests/test_labels.py` for the label, the command, the endpoint and the extra in `pyproject.toml`, and keep the existing tests passing.

Do not add dependencies other than that extra. `python3 -m compileall -qf .` and `python3 -m unittest` must both pass when you are done. Leave the changes uncommitted: I will review the diff and commit it myself.
