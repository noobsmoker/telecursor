"""Make the repo importable from any working directory (CI and local)."""
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
for p in (ROOT, ROOT / "models" / "stage1_cursor_dynamics", ROOT / "dataset" / "preprocessing"):
    if str(p) not in sys.path:
        sys.path.insert(0, str(p))
