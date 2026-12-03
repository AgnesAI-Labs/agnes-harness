import sys


def count_lines(paths):
    total = 0
    for path in paths:
        with open(path) as f:
            total += sum(1 for _ in f)
    return total


def main(argv=None):
    argv = sys.argv[1:] if argv is None else argv
    print(count_lines(argv))
    return 0


if __name__ == "__main__":
    sys.exit(main())
