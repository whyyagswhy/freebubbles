# Contributing to freebubbles

<img align="right" width="72" src="docs/assets/icon.webp" alt="Winged paper chat bubble">

You do not need an Apple account or a Mac. If a step confused you or your agent, open an issue that names the step, what you expected and what happened.

Follow the [code of conduct](CODE_OF_CONDUCT.md). [Report security problems privately](SECURITY.md).

## Two rules

- **No private data.** Never commit Apple credentials, codes, hardware identifiers, phone numbers, messages, contacts, tokens or session files. Use invented data in tests, screenshots and logs. Check the whole diff before you push.
- **Apple sign-in belongs to the maintainer.** Ask before you change enrollment code. Do not sign in or send a real message to test a change.

## Run it

You need Node.js 24.13 or newer and Python 3, on Linux or macOS.

```sh
git clone https://github.com/whyyagswhy/freebubbles.git
cd freebubbles
npm ci --ignore-scripts --no-audit --no-fund
```

For a first contribution, pick one problem and reproduce it with invented data.
For example, run this focused fake-engine test:

```sh
node --test --test-name-pattern='named single-peer group stays separate from an existing direct chat' test/engine.test.js
```

It should report one passing test. The test uses a temporary home and does not
require Apple sign-in or Mac pairing. After your change, run the relevant focused
test again. Run `npm test` for the full suite or `bin/freebubbles demo` to explore
invented messages.

## Find the code

| Area | File |
| --- | --- |
| Commands and help | [src/cli.js](src/cli.js) |
| Operations shared by the CLI and MCP | [src/tools.js](src/tools.js), [src/provider.js](src/provider.js) |
| Store, search and imports | [src/data.js](src/data.js), [src/history.js](src/history.js) |
| Remote server and access | [src/server.js](src/server.js), [src/oauth.js](src/oauth.js), [src/grants.js](src/grants.js), [src/remote.js](src/remote.js) |
| Service and updates | [src/maintenance.js](src/maintenance.js), [install.sh](install.sh) |
| Messaging engine | [src/engine.js](src/engine.js), [engine/](engine/) |
| Checks with invented data | [scripts/eval-tools.mjs](scripts/eval-tools.mjs) for agent tool use, [scripts/bench-store.mjs](scripts/bench-store.mjs) for store speed |
| Docs | [README.md](README.md), [llms.txt](llms.txt), [skills/freebubbles/SKILL.md](skills/freebubbles/SKILL.md), [docs/](docs/) |

Tests use a temporary home and a fake engine. See `isolate` and `liveFixture` in [test/support.js](test/support.js), and [test/fake-engine.mjs](test/fake-engine.mjs).

## Change it

- Write the test for the result a user sees first. Include one input that must be refused.
- Add an operation once in [src/tools.js](src/tools.js). The CLI and MCP both read it.
- Validate input at the boundary. An error has a stable code and says what to do next. It never repeats private input.
- No MCP tool may approve a send or change the send access. No remote MCP tool may open a local path the caller names. The local `send_message` and `save_attachment` take paths and check them first.
- An engine event needs a frame in [engine/Daemon.kt](engine/Daemon.kt), a schema in [src/data.js](src/data.js), a handler in [src/provider.js](src/provider.js) and a replay test. Acknowledge the event only after the store commits.
- Update the docs in the same pull request. Keep them short.

Match the code around you: ES modules, two spaces, single quotes, no trailing semicolons.

## Open a pull request

Keep each pull request to one problem. Use a short subject such as `fix(cli): reject an empty query`. Describe what you expected, what happened, and what your change does. Share the focused test command and its result, or other sanitized proof using invented data. [CI](.github/workflows/ci.yml) runs the tests on Linux and macOS and rebuilds the engine adapter byte for byte. To repeat that build, see [PUBLISHING.md](PUBLISHING.md#check-the-release).
