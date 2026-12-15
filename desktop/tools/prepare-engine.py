"""Use GOATeX's actual display-list engine in an already configured TL 2026 build."""
from pathlib import Path
import argparse
import shutil

p = argparse.ArgumentParser()
p.add_argument("goatex", type=Path, help="checkout with engine/c and build/gtxdl.c")
p.add_argument("web2c", type=Path, help="TeX Live build/texk/web2c")
p.add_argument("--pdf", action="store_true", help="build the normal PDF-output engine")
a = p.parse_args()
src = a.goatex / "engine/c"
out = a.web2c
for name in ("pdftexini.c", "pdftexcoerce.h", "pdftexd.h", "gtxsrcpos.h"):
    shutil.copyfile(src / name, out / name)

if a.pdf:
    for name in ("pdftex0.c", "pdftex-pool.c"):
        shutil.copyfile(src / name, out / name)
    raise SystemExit(0)

# Exactly the same character-node propagation and display-only shipout as the Web build.
code = (src / "pdftex0.c").read_text()
# On Windows the preview engine can also stay resident, with checkpoints (desktop-resident.h;
# link it with RESIDENT_WRAPS below). GTX_PARA: the edited paragraph's lines as soon as TeX broke
# them (desktop-para.h).
(out / "pdftex0.c").write_text("#define GTX_SERVE 1\n#define GTX_DISCARD_PDF 1\n#define GTX_PARA 1\n"
                               "#ifdef _WIN32\n#define GTX_RESIDENT 1\n#endif\n" + code)
# Compile the original display-list writer with the same build flags as pdftex.
# The path separator change preserves font/encoding filenames containing spaces.
dl = (a.goatex / "build/gtxdl.c").read_text()
dl = dl.replace('mkdir(dldir, 0755);', '#ifdef _WIN32\n    _mkdir(dldir);\n#else\n    mkdir(dldir, 0755);\n#endif')
dl = dl.replace('F %d %d %s %s %s %s %d %d', r'F %d %d %s %s\t%s\t%s\t%d %d')
dl = dl.replace('O_WRONLY | O_CREAT | O_TRUNC', 'O_WRONLY | O_CREAT | O_TRUNC | O_BINARY')
# (desktop-para.h defines the paragraph hook, in this translation unit: PE weak symbols would not
# resolve to it)
dl = dl.replace('void gtx_par_hook(void) __attribute__((weak));', 'void gtx_par_hook(void);')
dl = dl.replace('static int on =', '#ifndef O_BINARY\n#define O_BINARY 0\n#endif\nstatic int on =')
# Build in its own translation-unit context, ahead of the generated string pool.
pool = (src / "pdftex-pool.c").read_text().replace('#include "pdftexd.h"', "")
(out / "pdftex-pool.c").write_text(dl + '\n#include "desktop-map.h"\n#include "desktop-para.h"\n' + pool)
shutil.copyfile(Path(__file__).with_name("desktop-map.h"), out / "desktop-map.h")
shutil.copyfile(Path(__file__).with_name("desktop-resident.h"), out / "desktop-resident.h")
shutil.copyfile(Path(__file__).with_name("desktop-para.h"), out / "desktop-para.h")
