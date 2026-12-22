"""The command line used at the desk."""

import argparse
import sys
from collections.abc import Sequence
from datetime import date
from typing import TextIO
from wsgiref.simple_server import make_server

from toolshed.errors import ToolshedError
from toolshed.http import create_app
from toolshed.money import format_cents
from toolshed.reports.overdue import overdue
from toolshed.reports.usage import usage
from toolshed.seed import seed
from toolshed.services import CatalogService, LoanService, MemberService
from toolshed.storage import SqliteStorage, Storage


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="toolshed", description="The back office of a tool-lending library.")
    parser.add_argument("--db", default="toolshed.db", help="SQLite file (default: toolshed.db)")
    parser.add_argument("--today", type=date.fromisoformat, default=None, help="pretend that today is YYYY-MM-DD")
    commands = parser.add_subparsers(dest="command", required=True)

    commands.add_parser("seed", help="add sample records")

    items = commands.add_parser("items", help="list the catalogue")
    items.add_argument("text", nargs="?", default="")
    items.add_argument("--available", action="store_true")

    join = commands.add_parser("join", help="add a member")
    join.add_argument("name")
    join.add_argument("--level", default="basic")

    lend = commands.add_parser("lend", help="lend an item to a member")
    lend.add_argument("item")
    lend.add_argument("member")

    give_back = commands.add_parser("return", help="take an item back")
    give_back.add_argument("loan")

    renew = commands.add_parser("renew", help="extend a loan")
    renew.add_argument("loan")

    commands.add_parser("overdue", help="list the loans past their due date")
    commands.add_parser("usage", help="list how much each item is used")

    serve = commands.add_parser("serve", help="run the JSON API")
    serve.add_argument("--port", type=int, default=8000)
    return parser


def run(args: argparse.Namespace, storage: Storage, out: TextIO) -> None:
    today = args.today or date.today()
    if args.command == "seed":
        seed(storage, today)
    elif args.command == "items":
        catalog = CatalogService(storage)
        for item in catalog.search(args.text, available_only=args.available):
            print(f"{item.id}  {item.name}  [{item.category}]", file=out)
    elif args.command == "join":
        member = MemberService(storage).join(args.name, args.level)
        print(f"{member.id}  {member.name}", file=out)
    elif args.command == "lend":
        loan = LoanService(storage).lend(args.item, args.member, today)
        print(f"{loan.id}  due {loan.due}", file=out)
    elif args.command == "return":
        loan, fee = LoanService(storage).give_back(args.loan, today)
        print(f"{loan.id}  returned {loan.returned}, fee {format_cents(fee)}", file=out)
    elif args.command == "renew":
        loan = LoanService(storage).renew(args.loan, today)
        print(f"{loan.id}  due {loan.due}", file=out)
    elif args.command == "overdue":
        for late in overdue(storage, today):
            print(f"{late.loan_id}  {late.member}  {late.item}  due {late.due}, {late.days} days late, {format_cents(late.fee)}", file=out)
    elif args.command == "usage":
        for row in usage(storage, today):
            print(f"{row.item}  {row.loans} loans, {row.days_out} days out", file=out)
    elif args.command == "serve":
        make_server("127.0.0.1", args.port, create_app(storage)).serve_forever()


def main(argv: Sequence[str] | None = None, out: TextIO = sys.stdout) -> int:
    args = build_parser().parse_args(argv)
    storage = SqliteStorage(args.db)
    try:
        run(args, storage, out)
    except ToolshedError as error:
        print(f"error: {error}", file=sys.stderr)
        return 1
    finally:
        storage.close()
    return 0
