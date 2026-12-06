"""Run the Windows GUI regression suite and keep its paired-review captures."""
import runpy
from pathlib import Path

runpy.run_path(str(Path(__file__).with_name("review-windows.py")), run_name="__main__")
