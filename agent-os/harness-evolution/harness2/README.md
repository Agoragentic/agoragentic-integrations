# Offline Harness² comparison

Run one bounded Propose–Probe–Compose round on a synthetic handoff and compare it with a deliberate error. This source-only experiment sits beside the [RRSI preparation code](../rrsi/README.md). It has no model, account, wallet, live host, installation or promotion step.

## Run locally

Use Python 3.10 or later and Node.js 24 or later with the permission model. No package install is needed. Supply the offline pilot ZIP and a Desktop source directory containing the reviewed P0/P1 evaluator. The exact input files are listed in [upstream.lock.json](upstream.lock.json). Desktop 0.19.32 without the P0/P1 patch lacks the required factual checks. The loader accepts CRLF or LF in Desktop source. The report identifies the six staged Desktop files by digest. Its reference tree is the P0/P1 patch tree, separate from the original base commit. The loader checks every staged upstream source before execution and ignores the ZIP's scripts, recorded results, Desktop snapshot and executor packages.

From this directory, set `$pilot` and `$desk` to the two paths in PowerShell. Choose a new output path in a scratch directory. Keep the report local.

```powershell
$report = Join-Path $env:TEMP 'harness2-report.json'
python -I -B -S preview.py --pilot $pilot --desktop $desk --output $report
python -I -B -S preview.py --pilot $pilot --desktop $desk --verify $report
python -I -B -S test_offline.py --pilot $pilot --desktop $desk
```

Verification reruns the complete comparison and checks the saved bytes. A matching hash demonstrates reproducibility with this code and these fixtures. It cannot authenticate the host. The command refuses existing output files. A zero exit code requires both the positive and negative controls to work.

## What runs

1. The Python parent stages the pinned source subset in fresh temporary directories. It uses the existing RRSI validation helpers and process-local budget store with zero model tokens and zero spend. RRSI targets a different repository. Its live host remains disabled and this report cannot be submitted as an RRSI request.
2. A separate interpreter uses Google's [parallel recursion engine](https://github.com/google-research/harness2/blob/6868817518876de8fd170c6a8354daca273b6191/harness2/core/recursion.py). Each arm runs the baseline, probes two prompt fragments and composes one revision from their observed results. Only the fixture's single instruction file may change. The faulty control also assigns the reporter when ownership is missing. The prompt dialect is OpenCode. Neither OpenCode nor Codex is started. Calling the engine directly avoids the outer scheduler's Unix file lock and single-final selector.
3. Both revisions must complete one round with four task executions and three editing sessions each. The parent checks the instructions, outputs and ledger, freezes both revisions and then stages the separate Node grader. The editor receives development data only.
4. The grader uses the repaired Desktop Lab in memory. It checks four held-out requests and one protected request. Desktop replay scores all five held-out requests plus the protected one, including a separate empty-input case. The comparison alternates execution order against the original instruction and an unchanged retry. A missing fact, failed Lab or replay decision, protected regression or failure to beat either control prevents review.
5. Harness Core attaches a SARIF evaluation to each synthetic no-spend receipt. The report binds the baseline, revision, fixture model, cases, evaluator, observations and source identities. The history proposal contains supporting and contradictory case IDs and a rollback reference. It expires with the replay. The program never writes to Memory or an owner inbox and cannot apply guidance.

## Reading the report

| Arm | Correct cases | Replay score | Result |
| --- | --- | --- | --- |
| Original and unchanged retry | 1 of 6 | 16.67 for the original | Control |
| Owner and deadline proposal | 6 of 6 | 100 | Owner review |
| Reporter fallback | 5 of 6 | 96.05 | Blocked on h4 |

The two proposed instructions give the same development answer. On h4 the reporter is known but nobody was assigned. Treating the reporter as owner fails the critical-fact check. A review result does not signify an approval. No automatic action follows.

These inputs and the scripted response model are public to the fixture. They test integration mechanics only. Bytes in the source lock must be reviewed before any change. The process restrictions, fresh directories and controlled inputs do not constitute an OS sandbox for arbitrary code. Do not use private traces or real credentials. A future live comparison needs a qualified host, fresh unseen cases, a separately approved budget, matched inference costs and measured model outcomes.
