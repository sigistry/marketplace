"""Screen one bounded UTF-8 sample on stdin without printing its contents."""

import json
from pathlib import Path
import sys

# Isolated Python (-I) omits the script directory from module lookup.
sys.path.insert(0, str(Path(__file__).resolve().parent))
from structural_filter import StructuralFilter


def main() -> int:
    detector = StructuralFilter()
    limit = detector.max_input_length
    try:
        raw = sys.stdin.buffer.read(4 * limit + 1)
        if len(raw) > 4 * limit:
            raise ValueError
        text = raw.decode("utf-8")
        if not text.strip() or len(text) > limit:
            raise ValueError
    except (OSError, ValueError):
        print(json.dumps({"status": "unchecked", "max_characters": limit}))
        return 2

    result = detector.check(text)
    print(json.dumps({
        "status": "review" if result.blocked else "no_match",
        "method": "structural",
        "reasons": result.reasons,
    }))
    return 0


if __name__ == "__main__":
    sys.exit(main())
