"""Replay a bounded synthetic comparison. No model, active guidance or owner inbox."""
import argparse
import json
import os
import shutil
import subprocess
import sys
from hashlib import sha256
from pathlib import Path
from tempfile import TemporaryDirectory
from zipfile import ZipFile

HERE = Path(__file__).resolve().parent
RRSI = HERE.parent / "rrsi"
sys.path.insert(0, str(RRSI))
from domain.contract import digest, fields, require
from domain.host import BudgetStore

ARMS = ("proposal", "control")
LOCK = json.loads((HERE / "upstream.lock.json").read_text(encoding="utf-8"))
DEV = json.loads((HERE / "development.json").read_text(encoding="utf-8"))
MAX_SOURCE = 150_000


def text_bytes(source):
    return source.read_bytes().replace(b"\r\n", b"\n")


def stage(archive, desktop, editor, grader):
    # Never extract arbitrary archive members or import from the supplied checkout.
    desktop_sources = {}
    with ZipFile(archive) as bundle:
        for project, pins in LOCK.items():
            for rel, checksum in pins["sha256"].items():
                if project == "desktop":
                    source = desktop / rel
                    require(source.is_file() and source.stat().st_size <= MAX_SOURCE, "desktop_source")
                    data = text_bytes(source)
                else:
                    key = "Agoragentic-Harness2-Pilot/vendor/" + project + "/" + rel
                    matches = [item for item in bundle.infolist() if item.filename == key]
                    require(len(matches) == 1 and matches[0].file_size <= MAX_SOURCE, "archive_entry")
                    data = bundle.read(matches[0])
                require(sha256(data).hexdigest() == checksum, "source_digest_mismatch")
                dest = (editor if project == "google" else grader / project) / rel
                dest.parent.mkdir(parents=True, exist_ok=True)
                dest.write_bytes(data)
                if project == "desktop":
                    desktop_sources[rel] = sha256(dest.read_bytes()).hexdigest()
    require(desktop_sources == LOCK["desktop"]["sha256"], "staged_source_mismatch")
    (editor / "propose.py").write_bytes(text_bytes(HERE / "propose.py"))
    return digest(desktop_sources)


def child(command, folder, payload):
    env = {key: str(folder) for key in ("HOME", "USERPROFILE", "TEMP", "TMP", "TMPDIR")}
    if os.name == "nt":
        env["SystemRoot"] = os.environ["SystemRoot"]
    result = subprocess.run(command, cwd=folder, env=env, input=json.dumps(payload).encode(),
                            stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=90)
    require(result.returncode == 0, "child_failed_" + folder.name)
    require(len(result.stdout) <= 256_000, "oversized_response")
    return json.loads(result.stdout)


def freeze(packet):
    fields(packet, "proposal control")
    for arm in ARMS:
        item = packet[arm]
        fields(item, "instruction ledger development_output")
        parts = [DEV["base"], DEV["owner"], DEV["due"]]
        if arm == "control":
            parts.append(DEV["fault"])
        require(item["instruction"] == "\n".join(parts), "unexpected_instruction")
        expected = "Owner: {assignee}\nDue: {deadline}".format(**DEV["development"])
        require(item["development_output"] == expected, "development_failed")
        expected_ledger = {
            "task_id": "development", "mode": "agg", "k": 1,
            "R": 4, "expected_R": 4, "P": 3, "expected_P": 3, "session_attempts": 3,
            "usd": 0.0, "rollout_usd": 0.0, "session_usd": 0.0,
            "rollouts": ["base", "inv1", "dom1", "agg1"], "sessions": ["inv1", "dom1", "agg1"],
        }
        require(digest(item["ledger"]) == digest(expected_ledger), "unexpected_ledger")
    return digest(packet)


def check_results(results, proposals, provenance):
    """Cross-check the synthetic controls, receipt and frozen evidence before export."""
    fields(results, "proposal control")
    for arm in ARMS:
        row = results[arm]
        evidence, receipt = row["evidence"], row["receipt"]
        history = row["history_proposal"]
        require(all(row[key] is False for key in ("applied", "auto_apply_allowed"))
                and history["memory_written"] is False and history["reuse_allowed"] is False,
                "authority_changed")
        require(all(evidence[k] == v for k, v in provenance.items())
                and evidence["baseline_digest"] == digest(DEV["base"])
                and evidence["candidate_digest"] == digest(proposals[arm]["instruction"])
                and evidence["ledger"] == proposals[arm]["ledger"], "binding_mismatch")
        require(digest(evidence) == receipt["evidence"]["experiment_digest"] == history["evidence_digest"],
                "evidence_mismatch")
        good = arm == "proposal"
        require(row["outcome"] == ("owner_review" if good else "blocked")
                and row["failed_cases"] == ([] if good else ["h4"])
                and evidence["lab"]["eligible_for_review"] is good
                and evidence["replay_accepted"] is good and evidence["factual_gate"] is good
                and receipt["evaluation_summary"]["result"] == ("review" if good else "fail")
                and receipt["status"] == ("recorded" if good else "blocked"), "unexpected_decision")


def experiment(archive, desktop):
    node = shutil.which("node")
    require(node is not None, "node_required")
    with TemporaryDirectory(prefix="h2-") as tmp:
        editor, grader = Path(tmp) / "edit", Path(tmp) / "grade"
        desktop_digest = stage(archive, desktop, editor, grader)
        budget = BudgetStore(max_cost=0, max_tokens=0)
        scope = digest({"sources": LOCK, "fixture": DEV})
        budget.reserve("offline", scope, 0, 0)
        proposals = child([sys.executable, "-I", "-B", "-S", "-X", "utf8", "propose.py"], editor, DEV)
        frozen = freeze(proposals)
        # The final cases are loaded only after both proposals are frozen and the editor exits.
        evaluator = text_bytes(HERE / "evaluate.mjs")
        (grader / "evaluate.mjs").write_bytes(evaluator)
        provenance = {
            "sources_digest": digest(LOCK), "experiment_digest": frozen,
            "editor_digest": "sha256:" + sha256((editor / "propose.py").read_bytes()).hexdigest(),
            "evaluator_digest": digest({"grader": sha256(evaluator).hexdigest(), "desktop": LOCK["desktop"]}),
            "desktop_sources_digest": desktop_digest, "desktop_reference_tree": LOCK["desktop"]["tree"],
            "controller_digest": digest([sha256(text_bytes(path)).hexdigest() for path in (
                HERE / "preview.py", RRSI / "domain/contract.py", RRSI / "domain/host.py")]),
            "google_revision": LOCK["google"]["revision"],
            "core_revision": LOCK["harness"]["revision"],
        }
        results = child([node, "--permission", "--allow-fs-read=" + str(grader), "evaluate.mjs"],
                        grader, {"fixture": DEV, "proposals": proposals, "provenance": provenance})
        check_results(results, proposals, provenance)
        budget.settle("offline", 0, 0)
        snapshot = budget.snapshot()
        require(snapshot["spent"] == snapshot["reserved"] == (0, 0) and not snapshot["unknown"],
                "unsettled_fixture")
    return {
        "schema": "agoragentic.harness2.offline.v1", "evidence_class": "synthetic_fixture",
        "provenance": provenance, "results": results,
        "budget": {"cost_microusd": snapshot["spent"][0], "policy_tokens": snapshot["spent"][1],
                   "provider_calls": 0, "rollouts": 8, "editor_sessions": 6},
        "host_qualified": False, "authority_granted": False, "promotion_allowed": False,
        "memory_written": False, "active_guidance_changed": False,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pilot", type=Path, required=True)
    parser.add_argument("--desktop", type=Path, required=True)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--output", type=Path)
    mode.add_argument("--verify", type=Path)
    args = parser.parse_args()
    if args.output and args.output.exists():
        parser.error("output already exists")
    report = experiment(args.pilot, args.desktop)
    data = (json.dumps(report, indent=2, sort_keys=True, allow_nan=False) + "\n").encode()
    if args.verify:
        require(args.verify.stat().st_size == len(data) and args.verify.read_bytes() == data,
                "replay_does_not_match")
    else:
        with args.output.open("xb") as stream:
            stream.write(data)
    print(json.dumps({key: report["results"][key]["outcome"] for key in ARMS} |
                     {"sha256": sha256(data).hexdigest(), "reproduced": bool(args.verify)}))


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        from domain.contract import ContractError
        sys.exit("Offline fixture stopped. " + (str(exc) if isinstance(exc, ContractError) else type(exc).__name__))
