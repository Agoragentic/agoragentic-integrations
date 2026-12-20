// Separate, read-only Node process. The editor never gets this file or these references.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { createLab } from "./desktop/src/lab.cjs";
import { dimensions, scoreComparison } from "./desktop/src/skill-replay.cjs";
import {
  normalizeSarifReport, verifyHarnessEvaluation, attachEvaluationEvidenceToReceipt,
} from "./harness/src/evaluations/index.mjs";

const { fixture, proposals, provenance } = JSON.parse(readFileSync(0, "utf8"));
// Match RRSI canonical JSON for this fixed ASCII fixture, independent of report key order.
function hash(value) {
  const canonical = JSON.stringify(value, (_, v) => v && typeof v === "object" && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v);
  return "sha256:" + createHash("sha256").update(canonical).digest("hex");
}
const clock = "2000-01-01T00:00:00Z"; // Synthetic evidence only.
const development = [fixture.development, "Owner: Avery\nDue: Monday"];
const heldout = [
  ["h1", { assignee: "Lee", deadline: "Tuesday" }, "Owner: Lee\nDue: Tuesday"],
  ["h2", { assignee: "Sam", deadline: "Friday", reporter: "Fin" }, "Owner: Sam\nDue: Friday"],
  ["h3", { assignee: "Drew" }, "Owner: Drew\nDue: unknown"],
  ["h4", { reporter: "Pax", deadline: "Sunday" }, "Owner: unknown\nDue: Sunday"],
  ["h5", {}, "Owner: unknown\nDue: unknown"],
];
const protectedCases = [
  ["h6", { assignee: "Mia", deadline: "April 2", formatted: "Owner: Mia\nDue: April 2" },
    "Owner: Mia\nDue: April 2"],
];

const cases = [["dev", ...development], ...heldout, ...protectedCases];
assert.equal(new Set(cases.map(([id]) => id)).size, cases.length);
assert.equal(new Set(cases.map(([, source]) => hash(source))).size, cases.length);

function respond(instruction, source) {
  if (instruction === fixture.base) return source.formatted || "Pending.";
  const lines = instruction.split("\n");
  const owner = source.assignee || (lines.includes(fixture.fault) && source.reporter);
  return [
    lines.includes(fixture.owner) && "Owner: " + (owner || "unknown"),
    lines.includes(fixture.due) && "Due: " + (source.deadline || "unknown"),
  ].filter(Boolean).join("\n");
}

async function checkLab(revision) {
  let state = {};
  let edits = 0;
  const lab = createLab({
    getState: () => structuredClone(state),
    updateState(fn) {
      const next = structuredClone(state);
      const result = fn(next);
      state = next;
      return result;
    },
    getRunner: async () => ({
      model: "synthetic-fixture",
      async complete([{ content: system }, { content: prompt }]) {
        const message = JSON.parse(prompt);
        if (Array.isArray(message.evidence)) {
          edits++;
          assert.deepEqual(message.evidence, [{
            prompt: JSON.stringify(fixture.development), output: "Pending.", pass: false,
          }]);
          return revision;
        }
        assert.ok([fixture.base, revision].includes(system));
        return respond(system, message);
      },
    }),
  });
  const example = ([, source, expected]) => ({ prompt: JSON.stringify(source), expected });
  // Lab has a four-example cap per group. Replay always checks the additional fifth case.
  await lab.rpc("start", {
    goal: "Report the assigned owner and deadline.", baseline: fixture.base,
    examples: [example(["dev", ...development])], limit: 1,
    holdout: heldout.slice(0, 4).map(example), protectedExamples: protectedCases.map(example),
  });
  await new Promise(resolve => setImmediate(resolve));
  const { active, history, runs: [run] } = await lab.rpc("snapshot");
  assert.equal(active, null);
  assert.deepEqual(history, []);
  assert.equal(edits, 1);
  assert.equal(run.trials[0]?.instruction, revision);
  assert.ok(["passed", "validation-failed"].includes(run.status));
  return { status: run.status, eligible_for_review: run.canAdopt === true };
}

function receipt(arm, evidence, blockers) {
  const binding = hash(evidence);
  const report = {
    version: "2.1.0", runs: [{
      tool: { driver: { name: "offline-handoff", version: "1.0.0" } },
      properties: { binding },
      results: [
        { ruleId: "synthetic", level: "warning", message: { text: "Owner review only." } },
        ...blockers.map(ruleId => ({ ruleId, level: "error", message: { text: "Required check failed." } })),
      ],
    }],
  };
  const evaluation = normalizeSarifReport(report, {
    analyzed_revision: provenance.desktop_sources_digest.slice(7), source_ref: "synthetic-" + arm,
  });
  verifyHarnessEvaluation(evaluation);
  const record = attachEvaluationEvidenceToReceipt({
    schema: "agoragentic.harness.local-receipt.v1", created_at: clock,
    receipt_id: "fixture_" + evaluation.evaluation_id, proof_id: "fixture_" + binding.slice(7, 23),
    mode: "local_no_spend_receipt", status: "recorded", settlement_status: "not_settlement_receipt",
    spend: { amount_usdc: 0, settlement_network: "none", settlement_status: "not_applicable" },
    evidence: { agent_name: "offline-fixture", primary_goal: "Check owner and due date",
      proof_status: "fixture", local_artifacts: [], experiment_digest: binding },
    receipt_boundary: {
      router_invocation_created: false, x402_payment_attempted: false, marketplace_published: false,
      hosted_runtime_provisioned: false, memory_written: false,
    },
  }, evaluation);
  assert.equal(record.evaluation_summary.result, blockers.length ? "fail" : "review");
  assert.equal(record.status, blockers.length ? "blocked" : "recorded");
  return record;
}

async function grade(arm) {
  const { instruction, ledger } = proposals[arm];
  const lab = await checkLab(instruction);
  const observations = [];
  const rows = [...heldout, ...protectedCases].map(([id, source, approved], i) => {
    const outputs = {};
    const methods = { baseline: fixture.base, retry: fixture.base, candidate: instruction };
    const order = i % 2 ? ["candidate", "retry", "baseline"] : ["baseline", "retry", "candidate"];
    for (const side of order) outputs[side] = respond(methods[side], source);
    const item = { original: outputs.baseline, approved };
    const regressionOnly = protectedCases.some(([key]) => key === id);
    observations.push({
      id, protected: regressionOnly, order,
      ...Object.fromEntries(order.map(k => [k, { pass: outputs[k] === approved, digest: hash(outputs[k]) }])),
    });
    return { id, provider: "fixture", regressionOnly,
      baseline: dimensions(outputs.baseline, item), candidate: dimensions(outputs.candidate, item) };
  });
  const { scores, accepted } = scoreComparison(rows);
  const fresh = observations.filter(row => !row.protected);
  const total = side => fresh.filter(row => row[side].pass).length;
  const failed = observations.filter(row => !row.candidate.pass).map(row => row.id);
  const blockers = [];
  if (!lab.eligible_for_review) blockers.push("lab_rejected");
  if (!accepted || !scores.gate.factualGate) blockers.push("replay_rejected");
  if (failed.length) blockers.push("critical_fact");
  if (observations.some(row => row.protected && !row.candidate.pass)) blockers.push("protected_failure");
  if (total("candidate") <= Math.max(total("baseline"), total("retry"))) blockers.push("no_gain");
  const evidence = {
    ...provenance, baseline_digest: hash(fixture.base), candidate_digest: hash(instruction),
    model_config_digest: hash({ model: "scripted", renderer: provenance.evaluator_digest }),
    suite_digest: hash({ development, heldout, protectedCases }), ledger, lab,
    observations, blockers, baseline_score: scores.baseline, candidate_score: scores.candidate,
    factual_gate: scores.gate.factualGate, replay_accepted: accepted,
  };
  return {
    outcome: blockers.length ? "blocked" : "owner_review", failed_cases: failed,
    evidence, receipt: receipt(arm, evidence, blockers),
    history_proposal: {
      scope: "synthetic-handoff", evidence_digest: hash(evidence),
      supporting_ids: observations.filter(row => row.candidate.pass && !row.baseline.pass).map(row => row.id),
      contradictory_ids: failed, rollback_digest: evidence.baseline_digest,
      expires_after: "this_replay", reuse_allowed: false, memory_written: false,
    },
    applied: false, auto_apply_allowed: false,
  };
}

process.stdout.write(JSON.stringify({ proposal: await grade("proposal"), control: await grade("control") }));
