"""Stage the native PDFium library and notices from a matching pypdfium2 wheel."""
import argparse
import json
from pathlib import Path
import zipfile

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("wheel", type=Path)
parser.add_argument("app", type=Path)
args = parser.parse_args()
library = "pdfium.dll" if (args.app / "goatex-engine.exe").exists() else "libpdfium.so"
with zipfile.ZipFile(args.wheel) as wheel:
    version = wheel.read("pypdfium2_raw/version.json")
    if json.loads(version)["flags"]:
        parser.error("Use the standard PDFium build without JavaScript or XFA")
    binary = wheel.read("pypdfium2_raw/" + library)
    notices = args.app / "licenses/pdfium"
    notices.mkdir(parents=True, exist_ok=True)
    (notices / "version.json").write_bytes(version)
    for member in wheel.namelist():
        if ".dist-info/licenses/" not in member or member.endswith("/"):
            continue
        target = notices / member.split(".dist-info/licenses/", 1)[1]
        if not target.resolve().is_relative_to(notices.resolve()):
            parser.error("Invalid license entry in archive")
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(wheel.read(member))
    (args.app / library).write_bytes(binary)
    print(library, len(binary), "bytes")
