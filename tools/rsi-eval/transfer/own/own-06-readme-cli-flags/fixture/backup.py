#!/usr/bin/env python3
"""Copy a directory into a dated backup folder and prune old backups."""
import argparse
import datetime
import fnmatch
import os
import shutil
import sys
import tarfile


def build_parser():
    parser = argparse.ArgumentParser(prog="backup.py", description=__doc__)
    parser.add_argument("--source", required=True, metavar="DIR", help="directory to back up")
    parser.add_argument("--dest", default="backups", metavar="DIR", help="where backups are written")
    parser.add_argument("--keep", type=int, default=7, metavar="N", help="how many backups to keep")
    parser.add_argument(
        "--exclude",
        action="append",
        default=[],
        metavar="PATTERN",
        help="glob of files to skip; can be given several times",
    )
    parser.add_argument("--compress", choices=["gzip", "none"], default="gzip", help="archive compression")
    parser.add_argument("--dry-run", action="store_true", help="print what would be done, change nothing")
    parser.add_argument("--quiet", action="store_true", help="only print errors")
    return parser


def wanted(name, patterns):
    return not any(fnmatch.fnmatch(name, pattern) for pattern in patterns)


def main(argv=None):
    args = build_parser().parse_args(argv)
    stamp = datetime.datetime.now().strftime("%Y%m%d-%H%M%S")
    suffix = ".tar.gz" if args.compress == "gzip" else ".tar"
    target = os.path.join(args.dest, f"{os.path.basename(os.path.abspath(args.source))}-{stamp}{suffix}")
    if args.dry_run:
        print(f"would write {target}")
        return 0
    os.makedirs(args.dest, exist_ok=True)
    mode = "w:gz" if args.compress == "gzip" else "w"
    with tarfile.open(target, mode) as tar:
        for root, _dirs, files in os.walk(args.source):
            for name in files:
                if wanted(name, args.exclude):
                    tar.add(os.path.join(root, name))
    backups = sorted(f for f in os.listdir(args.dest) if f.endswith(suffix))
    for old in backups[: max(0, len(backups) - args.keep)]:
        os.remove(os.path.join(args.dest, old))
    if not args.quiet:
        print(f"wrote {target}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
