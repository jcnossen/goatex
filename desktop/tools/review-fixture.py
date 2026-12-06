"""Create a disposable multi-commit project for web/native comparisons."""
from pathlib import Path
import subprocess
import sys

dest = Path(sys.argv[1])
dest.mkdir(parents=True, exist_ok=True)
if any(dest.iterdir()):
    raise SystemExit("Choose an empty fixture directory.")
def git(*args):
    subprocess.run(["git","-C",str(dest),*args],check=True,capture_output=True)
def put(name,content):
    (dest/name).write_bytes(content.encode("utf-8"))
git("init","-b","main")
git("config","user.name","GOATeX Demo")
git("config","user.email","demo@example.invalid")
git("config","core.autocrlf","false")
put("main.tex",r"""\documentclass{article}

\title{Field notes}
\author{The observatory}
\date{}

\begin{document}
\maketitle

\section{First light}
We watched the sky from the west terrace.
\input{notes}

\newpage
\section{The second night}
A clear horizon made the comparison easier.
\end{document}
""")
put("notes.tex","The quick brown fox visits the observatory.\n")
git("add","."); git("commit","-m","Start the observing log")
put("references.bib","@book{atlas,\n  title = {A Field Atlas},\n  year = {2024}\n}\n")
git("add","."); git("commit","-m","Add the field atlas reference")
put("notes.tex","The quick brown fox visits the observatory.\nWe record each observation before sunrise.\n")
git("add","."); git("commit","-m","Record the dawn observation")
put("notes.tex","The quick brown fox visits the observatory.\nWe record each observation before sunrise on the terrace.\n")
