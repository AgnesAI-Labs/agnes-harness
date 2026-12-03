import os
import tempfile
import unittest

from mytool.cli import count_lines


class CountLinesTest(unittest.TestCase):
    def test_counts_lines_across_files(self):
        with tempfile.TemporaryDirectory() as tmp:
            paths = []
            for name, text in (("a.txt", "1\n2\n"), ("b.txt", "3\n")):
                path = os.path.join(tmp, name)
                with open(path, "w") as f:
                    f.write(text)
                paths.append(path)
            self.assertEqual(count_lines(paths), 3)


if __name__ == "__main__":
    unittest.main()
