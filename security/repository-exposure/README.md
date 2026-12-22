# Repository exposure checks

Checks source changes and Git history for credentials, private wallet material and public wallet addresses. It uses the official Gitleaks CLI plus local Python rules. GitHub configuration auditing is a separate, read-only local command with the owner's existing GitHub CLI access.

## PR and push checks

Use the composite action at a reviewed, immutable commit of this repository. Check out the target repository with `fetch-depth: 0` and `persist-credentials: false`; give the job only `contents: read`. Pass the event's full base and head SHAs to the action.

- New high-risk credential candidates fail the check, including secrets added then deleted within the change range.
- New or changed EVM, checksum-valid Bitcoin and contextual Solana address candidates need review. Public addresses are not secrets. Existing unchanged addresses do not create new failures.
- The action inspects Git objects and never runs project code, package scripts, hooks or repository-supplied scanner rules. It needs no repository secrets or paid scanner service.
- Gitleaks, its archive and binary hashes, trusted rules, and the action commit are pinned. Bootstrap downloads only the official pinned tool. Windows x64 and Linux x64 are supported.
- Reports contain locations, rules, severity, commit IDs and SHA-256 fingerprints. Matched values and whole source lines are excluded. Raw scanner reports are parsed in memory and never uploaded or saved.
- Missing history, scanner failures and unsupported changed-file coverage fail closed. Binary files, external submodules, symlinks, Git LFS objects and oversized text need separate review; this checker is not proof that every possible encoding or secret has been found.

An intentional address or test fixture can be approved in `.agoragentic/exposure-allowlist.json` with exact `repo`, `path`, `rule`, `fingerprint` and a nonempty `reason`. Only entries already present in the base revision apply. A PR cannot approve its own newly introduced value. Do not blanket-allow a directory or all test fixtures.

### Portable npm archives in change checks

For a base-to-head check, the action reads changed `.tgz` blobs directly from Git. It checks the base, head and intermediate versions, including packages added and then removed. It scans each member name and UTF-8 body with both the existing custom rules and pinned Gitleaks. No package code runs and no archive path is written to disk. Regular Git history scanning and base-only review dispositions still apply.

Coverage is deliberately narrow. The reader accepts a single gzip stream with npm's fixed portable header, ordinary ustar files under `package/`, fixed metadata, zero padding and two end blocks. It rejects other layouts, duplicate or conflicting names, non-regular entries, nested archives, binary or LFS content, malformed records and trailing data. Limits are 8 MiB compressed and expanded per archive, 128 members per version, 16 distinct path/blob pairs per change and 32 MiB of member content in total. Any incomplete scan fails the job. Full-repository audits without a base revision keep the original binary-file policy.

Reports count distinct archive versions, members and content bytes. Findings use a virtual archive path and the SHA-256 of the member name to avoid printing sensitive member names. Only new findings relative to the same base member are introduced. Unsupported files elsewhere still make the check incomplete.

## Local audit on D:

From this directory, with Python 3.10+, Git and authenticated `gh` installed:

```powershell
python audit_repositories.py --output D:/Agoragentic/security/audits/current --prepare-only
python scan_mirrors.py --output D:/Agoragentic/security/audits/current
python github_configuration.py --output D:/Agoragentic/security/audits/current/github-configuration.json
```

The acquisition command inventories Agoragentic and the authenticated owner's `rhein1` repositories, including archived projects and upstream forks. It stores inert full mirrors and records each fetched HEAD/ref set. Mirrors are reused only after origin verification. `scan_mirrors.py` scans secrets across all fetched Git refs and runs custom wallet/configuration rules on the default-branch HEAD. Fork findings may belong to upstream history; findings are candidates to review, not claims of usable credentials.

The GitHub command checks environment protections and branch restrictions, Actions permissions, secret-scanning availability, encrypted-secret metadata, and plaintext repository/environment/organization variables. Encrypted secret values cannot be read back. Variable values are inspected in memory and excluded from persisted output. HTTP 403/404, missing values and detector failures remain unknown. GitHub configuration reads require appropriate existing account permissions; the PR action intentionally does not receive those privileges.

No credentials are validated against providers, revoked or rotated. No wallet balance or transaction is requested. No paid feature, push protection, environment policy or branch rule is activated automatically. Keep audit reports private and review confirmed exposures before remediation.

## Validation

```text
python -m unittest discover -s tests -v
python -m unittest test_github_configuration -v
```

The tests use constructed, nonfunctional credentials and local Git fixtures. They cover deleted-secret detection, repository suppression bypasses, output redaction, cache tampering, missing Git history, address changes, and the base-only allowlist boundary. A critical mutation that reads the PR's allowlist instead of the base's is demonstrated to bypass the guard and is rejected by the normal fixture assertion.
