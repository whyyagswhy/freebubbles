# Publish freebubbles

Get the owner's approval before changing visibility, pushing a tag, creating a tap, or publishing a release or package. CI only tests builds.

## Check the release

1. Merge approved changes into `main`. Confirm that CI passed on the release commit. Review Git history, release files, and third-party redistribution rights. The repository ships no Mac binaries. The Mac step uses our own reader in `src/mac-hardware.mjs`. Remove private-only instructions from the public docs.
2. Check the npm name and version with `npm view freebubbles versions`. A 404 does not reserve the name. Keep `package.json` and `package-lock.json` in sync with `npm version --no-git-tag-version VERSION` when you bump the version.
3. In a clean checkout, run the following commands. Inspect both archives. Check the CLI, engine JAR, Mac reader, docs artwork, and community guides. Do not ship local state or credentials.

```sh
npm ci --ignore-scripts
npm test
npm pack --dry-run
npm pack
python3 scripts/package.py
```

To reproduce the committed JAR on Linux with JDK 21, use the same time zone as CI. Kotlin uses the start of 1980 UTC for ZIP entries. In Toronto that instant falls in 1979, so Java adds a timestamp field that a UTC build omits.

```sh
build=$(mktemp -d)
TZ=America/Toronto engine/build.sh --compile "$build"
cmp engine/daemon.jar "$build/daemon.jar"
```

## Publish the approved commit

1. Make the repository public. Confirm that `curl -fsSL https://raw.githubusercontent.com/whyyagswhy/freebubbles/main/install.sh -o install.sh` works without GitHub credentials in a temporary directory. Inspect the script before running `bash install.sh`.
2. Tag the tested commit `vVERSION`. Create a GitHub release for that tag and attach the exact `freebubbles-VERSION.tar.gz` from `scripts/package.py`. Record its SHA-256. Do not substitute GitHub's automatic source archive.
3. Confirm `npm whoami` and the target registry. Publish the inspected npm archive with `npm publish ./freebubbles-VERSION.tgz --access public`. Verify a fresh `npm install -g --ignore-scripts freebubbles@VERSION` and `freebubbles --help`.
4. Create the `whyyagswhy/homebrew-tap` repository once. Copy `Formula/freebubbles.rb` there. Set the URL and SHA-256 to the **uploaded** release archive, even if the version did not change during testing. Test `brew install --formula whyyagswhy/tap/freebubbles` and `brew test whyyagswhy/tap/freebubbles` before announcing the tap.

## Choose the update channel

The shell installer tracks `main` by commit, not the last tag. Every merge can reach Linux users who enabled `freebubbles update --auto`. For private previews, see [the authenticated installer](docs/live.md#shell-installer). Use `npm install -g freebubbles@latest` or `brew upgrade freebubbles` for package installs. Run `freebubbles update` on Linux to refresh the engine.
