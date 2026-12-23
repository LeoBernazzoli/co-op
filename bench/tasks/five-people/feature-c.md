Split the command line into a package, and make `toolshed` a command one can install.

`toolshed/cli.py` holds the parser, what every command does and the start of the program in one file, and every new command makes it longer.

What I want:

- `toolshed/cli.py` becomes a package, `toolshed/cli/`: `parser.py` with `build_parser`, `commands.py` with `run` and whatever the commands need to print their results, and `__init__.py` with `main`. Delete `toolshed/cli.py`.
- Nothing changes for whoever uses it: `from toolshed.cli import main` and `python3 -m toolshed` work as before, with the same commands, options, output and exit codes.
- A `pyproject.toml` at the top of the repository, for setuptools: the name `toolshed`, version 0.1.0, Python 3.12 or newer, and a `toolshed` command that starts `toolshed.cli:main`, so that `pip install .` gives people the command. Do not install anything now.
- Update the layout in the README.
- Add tests in `tests/test_command.py`: every command of today is still there, the parser can be used on its own, and the command that `pyproject.toml` names exists. Keep the existing tests passing.

Do not add dependencies. `python3 -m compileall -qf .` and `python3 -m unittest` must both pass when you are done. Leave the changes uncommitted: I will review the diff and commit it myself.
