import gzip
import hashlib
import io
import json
from pathlib import Path
import tarfile


root = Path(__file__).resolve().parents[1]
files = """
.gitignore LICENSE README.md CONTRIBUTING.md SECURITY.md CODE_OF_CONDUCT.md llms.txt package.json package-lock.json npm-shrinkwrap.json install.sh
bin/freebubbles docs/connect.md docs/demo.svg docs/design.md docs/usage.md docs/live.md
docs/assets/hero.webp docs/assets/icon.webp docs/assets/privacy.webp docs/assets/social.png docs/assets/terminal.webp
engine/Daemon.kt engine/Heic.kt engine/History.kt engine/Keychain.kt engine/build.sh engine/daemon.jar engine/Intake.kt
scripts/package.py skills/freebubbles/SKILL.md
""".split() + [str(path.relative_to(root)) for folder in ("src", "test") for path in (root / folder).iterdir() if path.is_file()]
archive = io.BytesIO()
with gzip.GzipFile(fileobj=archive, mode="wb", mtime=0, compresslevel=9) as gz:
    with tarfile.open(fileobj=gz, mode="w", format=tarfile.USTAR_FORMAT) as tar:
        for name in sorted(files):
            path = root / name
            if path.resolve() != path or not path.is_file():
                raise ValueError(f"Expected a regular source file: {name}")
            data = path.read_bytes()
            entry = tarfile.TarInfo("freebubbles/" + name)
            entry.mode = 0o755 if path.stat().st_mode & 0o111 else 0o644
            entry.size = len(data)
            tar.addfile(entry, io.BytesIO(data))

version = json.loads((root / "package.json").read_bytes())["version"]
output = Path(f"freebubbles-{version}.tar.gz")
with output.open("xb") as out:
    out.write(archive.getvalue())
print(hashlib.sha256(archive.getvalue()).hexdigest(), output.name)
