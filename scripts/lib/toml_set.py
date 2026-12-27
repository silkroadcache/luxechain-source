"""Sets one key inside a [section] of a TOML file ("" = top level). Fails if the key is missing,
so a typo or a changed upstream template is caught instead of silently ignored.
Usage: python3 toml_set.py FILE SECTION KEY VALUE   (VALUE is raw TOML, e.g. '"text"' or 10)"""
import re
import sys

path, section, key, value = sys.argv[1:5]
lines = open(path).read().split("\n")
cur, done = "", False
for i, line in enumerate(lines):
    m = re.match(r"^\[([^\]]+)\]\s*$", line)
    if m:
        cur = m.group(1)
        continue
    if cur == section and re.match(rf"^{re.escape(key)}\s*=", line):
        lines[i] = f"{key} = {value}"
        done = True
        break
if not done:
    sys.exit(f"{key} not found in [{section}] of {path}")
open(path, "w").write("\n".join(lines))
