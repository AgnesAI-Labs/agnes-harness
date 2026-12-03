#!/usr/bin/env python3
"""A tiny to-do list kept in a JSON file (todo.json, or the path in $TODO_FILE)."""
import argparse
import json
import os
import sys


def todo_path():
    return os.environ.get("TODO_FILE", "todo.json")


def load():
    path = todo_path()
    if not os.path.exists(path):
        return []
    with open(path) as f:
        return json.load(f)


def save(items):
    with open(todo_path(), "w") as f:
        json.dump(items, f, indent=2)
        f.write("\n")


def cmd_add(args):
    items = load()
    next_id = max((item["id"] for item in items), default=0) + 1
    items.append({"id": next_id, "text": args.text, "done": False})
    save(items)
    print(f"added {next_id}")


def cmd_list(args):
    for item in load():
        mark = "x" if item["done"] else " "
        print(f"{item['id']}. [{mark}] {item['text']}")


def cmd_done(args):
    items = load()
    for item in items:
        if item["id"] == args.id:
            item["done"] = True
            save(items)
            print(f"done {args.id}")
            return 0
    print(f"no item {args.id}", file=sys.stderr)
    return 1


def main(argv=None):
    parser = argparse.ArgumentParser(prog="todo")
    sub = parser.add_subparsers(dest="command", required=True)
    add = sub.add_parser("add", help="add an item")
    add.add_argument("text")
    add.set_defaults(func=cmd_add)
    show = sub.add_parser("list", help="show all items")
    show.set_defaults(func=cmd_list)
    done = sub.add_parser("done", help="mark an item done")
    done.add_argument("id", type=int)
    done.set_defaults(func=cmd_done)
    args = parser.parse_args(argv)
    return args.func(args) or 0


if __name__ == "__main__":
    sys.exit(main())
