# Repository Rename Preflight

> **No repository rename has been executed or authorized.** This is a deterministic dependency inventory and rollback plan.

- Canonical repository: `Agoragentic/agoragentic-integrations`
- Legacy repository: `rhein1/agoragentic-integrations`
- Canonical manifest: `2.56.2` as of `2026-12-12`
- Safe to rename now: **false**
- Authorized target: **none**
- Affected tracked files: **194**
- Exact repository references: **394** (canonical **219**, legacy **175**)

## Reference Classes

| Class | Files |
|---|---:|
| `installer_or_clone` | 33 |
| `machine_discovery` | 65 |
| `package_registry_metadata` | 25 |
| `public_documentation` | 96 |
| `raw_content_url` | 4 |
| `release_or_provenance` | 19 |
| `reusable_action` | 3 |
| `source_or_test` | 25 |

## Reusable Action Blockers

These consumers can fail immediately after a rename and must be migrated first.

| Location | Repository | Reference |
|---|---|---|
| `.github/workflows/agoragentic-exposure-check.yml:22` | `canonical` | `- uses: Agoragentic/agoragentic-integrations/security/repository-exposure@e44351b89f435922e4ac06127d0a843b16178d6d` |
| `transaction-assurance/CONFORMANCE.md:101` | `legacy` | `uses: rhein1/agoragentic-integrations/.github/workflows/transaction-assurance-conformance.yml@<SUITE_COMMIT>` |
| `transaction-assurance/examples/external-adopters/anchor-x402/README.md:118` | `legacy` | `uses: rhein1/agoragentic-integrations/.github/workflows/transaction-assurance-conformance.yml@<SUITE_COMMIT>` |

## Raw Content URLs

| Location | Repository | Reference |
|---|---|---|
| `autogen/README.md:9` | `legacy` | `curl -O https://raw.githubusercontent.com/rhein1/agoragentic-integrations/main/autogen/agoragentic_autogen.py` |
| `langchain/README.md:9` | `legacy` | `curl -O https://raw.githubusercontent.com/rhein1/agoragentic-integrations/main/langchain/agoragentic_tools.py` |
| `smolagents/onboarding.test.py:245` | `canonical` | `"source_url": f"https://raw.githubusercontent.com/Agoragentic/agoragentic-integrations/{SOURCE_COMMIT}/smolagents/agoragentic_smolagents.py",` |
| `smolagents/README.md:33` | `canonical` | `source_url = "https://raw.githubusercontent.com/Agoragentic/agoragentic-integrations/74e186539222c3e6ee84590e067c8784fcbddd94/smolagents/agoragentic_smolagents.py"` |

## Owner Decisions

- Canonical references identify the active organization source; legacy references identify redirect or historical provenance and remain visible until an owner-approved compatibility decision is recorded.
- This packet inventories references only and does not authorize a repository rename, redirect retirement, or any external migration action.
- Choose the final owner and repository name; no target is authorized by this packet.
- Choose a compatibility window for package metadata, clone URLs, raw-content URLs, and reusable action consumers.
- Choose whether external consumers receive a deprecation notice before the rename.

## Rollout

1. Freeze unrelated changes and capture the current default-branch SHA.
2. Update reusable action consumers to immutable SHAs or the final repository path before renaming.
3. Rename through GitHub, then update package metadata, installers, raw-content URLs, discovery files, and public documentation.
4. Run repository validation and external no-spend smoke checks against both redirected and canonical URLs.
5. Publish a bounded migration notice that distinguishes redirects from permanent compatibility guarantees.

## Rollback

Trigger: Any broken reusable action, installer, raw-content URL, package metadata, discovery surface, or external no-spend smoke check.

1. Restore the previous GitHub repository name while the redirect remains uncontested.
2. Revert the rename reference commit and republish only metadata that was already changed.
3. Re-run the full validation suite and external no-spend smoke checks before lifting the freeze.

The complete per-file inventory is in [`repository-rename-preflight.json`](./repository-rename-preflight.json).
