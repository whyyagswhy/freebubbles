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
engine/Daemon.kt engine/History.kt engine/Keychain.kt engine/build.sh engine/daemon.jar engine/Intake.kt
scripts/package.py skills/freebubbles/SKILL.md
src/attachments.js src/engine.js src/access.js src/help.js src/mcp.js src/people.js src/send.js src/view.js src/cli.js src/data.js src/grants.js src/history.js src/mac-hardware.mjs src/maintenance.js src/oauth.js src/on-message.js src/output.js src/provider.js src/review.mjs src/server.js src/tools.js src/tunnel.js
test/mcp.test.js test/people.test.js test/HistoryTest.kt test/history.test.js test/archive.test.js test/first-run.test.js test/issuer.js test/engine.test.js test/fake-engine.mjs test/local.test.js test/mac-hardware.test.js test/oauth.test.js test/remote.test.js test/IntakeTest.kt
test/installer.test.js test/maintenance.test.js test/review-terminal.py test/review.test.js test/service.test.js test/setup.test.js test/snapshot.test.js test/support.js test/terminal.py
test/cli-regression.test.js test/imsg-regression.test.js test/receiver.test.js test/request-status.test.js test/store.test.js test/update-regression.test.js test/intake.test.js test/interactions.test.js test/attachments.test.js test/sms-groups.test.js test/search.test.js test/wait.test.js
""".split()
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
