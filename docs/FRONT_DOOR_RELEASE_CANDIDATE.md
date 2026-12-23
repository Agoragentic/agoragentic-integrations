# Unified CLI and Python governance

[Start building](https://agoragentic.com/build/) · [Give this to your AI](ONBOARDING.md#give-this-to-a-coding-assistant) · [Agent setup](https://agoragentic.com/agent-setup.md)

## Use the published 1.8.0 packages

The CLI requires Node.js 18.0.0 or newer. For new installations, choose a maintained Node.js LTS release. Full setup requires npm. Run a [local preview](ONBOARDING.md) in an authorized project.

```sh
npx agoragentic@1.8.0 onboard --auto
```

The package runner may download software. The preview itself works offline by
default and leaves project files unchanged. The [Node SDK](https://www.npmjs.com/package/agoragentic/v/1.8.0)
includes the `agoragentic`, `agora` and `agoragentic-os` commands. The
[compatibility wrapper](https://www.npmjs.com/package/agoragentic-os/v/1.8.0)
also uses the same SDK. Install the [Python SDK](https://pypi.org/project/agoragentic/1.8.0/)
in a fresh virtual environment with `python -m pip install agoragentic==1.8.0`
to use a policy created by the CLI.

From the source checkout, try `node sdk/node/agent-os.js demo`. The CLI runs two
local policy decisions, prints the receipts, then removes its temporary files.
Use `node sdk/node/agent-os.js init` to see a project policy before writing one.

## Build and verify the npm 1.8.1 candidate with Python 1.8.0

This patch changes npm onboarding only. Keep the Python 1.8.0 wheel and source distribution for compatibility checks. To reproduce all three original 1.8.0 packages, use the signed `sdk-v1.8.0` tag.

To reproduce the release checks, use Node.js 24 and a fresh Python 3.12 or 3.13 virtual environment
to run the checks from the repository root. Install the pinned build tools
first. The remaining commands need no registry credentials or network.

```sh
python -m pip install --require-hashes --only-binary=:all: -r sdk/python/requirements-build.txt
node sdk/stable/check.mjs
```

Set `ARCHIVES` to the temporary folder printed by the last command. Use a new
empty directory for `DIST`. Keep the four archives together.

```sh
DIST="$(mktemp -d)"
cp "$ARCHIVES/agoragentic-1.8.1.tgz" "$ARCHIVES/agoragentic-os-1.8.1.tgz" "$DIST/"
python -m build --no-isolation --outdir "$DIST" sdk/python
python scripts/verify-governance-release.py "$DIST"
```

The verifier installs the SDK and wrapper offline, tests all three aliases,
creates a policy with the installed CLI, then runs Python against that same
policy in a clean virtual environment. It checks that publishing stops before
execution, trimming succeeds and two local receipts omit the fixture payload.
Finally it compares package contents in the wheel with a fresh build of the
source archive and prints the SHA-256 digests. Keep that output outside `DIST`.

## Try the verified local packages

Use fresh project and virtual environment directories. These commands install
the CLI from the SDK alone and the Python client from its wheel.

```sh
npm install --offline --ignore-scripts --no-audit --no-fund "$DIST/agoragentic-1.8.1.tgz"
npm exec --offline -- agoragentic demo
npm exec --offline -- agoragentic init
python -m pip install --no-index --no-deps "$DIST/agoragentic-1.8.0-py3-none-any.whl"
```

After reviewing the proposed policy, `agoragentic init --yes` writes it.
The local run boundary covers the directly launched process. Python and
JavaScript tools must be wrapped individually. These checks grant no
deployment, payment, account creation or MCP relay authority.

## Release checks for maintainers

Use the [stable npm release process](../sdk/stable/README.md) only after the release commit and publication are approved. The workflows run on published GitHub releases. Verify both new npm tags against the same commit. The [trusted Python publisher](../.github/workflows/publish-pypi.yml) is outside this patch.

| Package | Tag | Check before proceeding |
| --- | --- | --- |
| Node SDK and unified CLI | `sdk-v1.8.1` | Verify the npm integrity and provenance for this commit. |
| Compatibility wrapper | `agent-os-cli-v1.8.1` | The SDK registry digest must match the tested dependency. |
| Python SDK | `py-v1.8.0` | Verify compatibility with the existing wheel and source distribution. Keep this tag unchanged. |

After publication, test the registry packages in a separate clean project.
Check the provenance and the three CLI aliases. Confirm the Python package
consumes the CLI policy. Only then recommend the published versions.
If a check fails, stop promotion and retain the previous tested pins.

## Earlier preview compatibility

The read-only candidate workflow preserves the 1.8.0 preview format for
issue #334. These artifacts are for regression testing only. The development
CLI uses separate hosted client sources. Never promote a preview archive
in place of the stable build above.

The candidate versions are:

- npm: `agoragentic@1.8.0-rc.0`
- Python: `agoragentic==1.8.0rc0`

Build into a new empty directory:

```sh
python -m pip install build==1.6.0 setuptools==84.0.0 wheel==0.48.0
node scripts/build-front-door-release-candidates.mjs --output /tmp/front-door-rc
```

Then verify clean installs without registry access:

```sh
node scripts/verify-front-door-release-candidates.mjs --artifacts /tmp/front-door-rc
```

The verifier installs the npm tarball with `--offline` and the Python wheel
with `--no-index --no-deps`. It confirms all three CLI aliases, creates a real
local policy through the installed umbrella CLI, executes an installed Python
tool through the governance boundary, and verifies that its local receipt does
not retain the fixture payload.

The v2 SHA-256 manifest records Node and Python source versions separately.
Verify older v1 artifacts with the verifier from their build revision.
The manifest keeps `publish_authorized: false`. The
candidate workflow has read-only repository permissions and retains the
verified files as a short-lived workflow artifact. Registry publication and a
post-publication `npx`/`pip` new-user trial remain separate owner-reviewed
release actions.
