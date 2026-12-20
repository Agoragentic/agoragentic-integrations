"""One development-only Harness² round. Invoked inside preview's fresh scratch root."""
import json
import sys
from pathlib import Path


def deny_external(event, args):
    if event.startswith(("socket.", "subprocess.", "os.exec", "os.spawn", "os.system",
                         "os.startfile", "os.posix_spawn", "os.fork", "ctypes.dlopen")):
        raise PermissionError("external_effect_disabled")


def propose(root, cfg, negative):
    from harness2.core import recursion, tree
    from harness2.core.proposer import Reply
    from harness2.core.spec import BenchPrompts, BenchSpec, ChannelSpec, RunView

    # Use the prompt dialect only. The executor packages are absent.
    path = "systemprompt.md"
    base = cfg["base"]
    additions = {"inv1": cfg["owner"], "dom1": cfg["due"]}
    dev = cfg["development"]
    final = "\n".join([base, *additions.values()] + ([cfg["fault"]] if negative else []))
    permitted = {base, final, *(base + "\n" + rule for rule in additions.values())}
    channel = ChannelSpec("opencode", "fixture/scripted")

    class Surface:
        name = "opencode"

        def surface(self):
            return tree.SurfaceSpec(
                name=self.name, always_on=(path,), always_on_max=1200,
                always_on_cap_reason="local fixture", skill_dir="skills",
                skill_name_rule="disabled", trigger_hint="", autotrigger_file=path,
                trigger_line="", subagent_requires_mode=False, plugin_dir=None,
                hooks_file=None, reject_empty_always_on=True,
            )

    class Fixture:
        substrate = Surface()
        spec = BenchSpec(name="handoff", runs_root=root, install_mode="workspace_config",
                         prompts=BenchPrompts(work="Prepare a handoff with owner and deadline."),
                         channels={"selector": channel, "proposer": channel})

        def task_prompt(self, task_id):
            return "Give the assigned owner and deadline from " + json.dumps(dev)

        def validate_tree(self, files):
            if set(files) != {path} or files[path] not in permitted:
                raise ValueError("outside_prompt_allowlist")

        def execute(self, task_id, harness_dir, run_id, **kwargs):
            files = tree.read_tree(self.substrate.surface(), harness_dir)
            self.validate_tree(files)
            lines = files[path].splitlines()
            fields = []
            if cfg["owner"] in lines:
                fields.append("Owner: " + dev["assignee"])
            if cfg["due"] in lines:
                fields.append("Due: " + dev["deadline"])
            dest = root / "runs" / run_id
            dest.mkdir(parents=True)
            (dest / "answer.txt").write_text("\n".join(fields) or "Pending.", encoding="utf-8")
            return dest

        def delivered(self, run_dir):
            return (run_dir / "answer.txt").is_file()

        def deliverable_text(self, run_dir):
            return (run_dir / "answer.txt").read_text(encoding="utf-8")

        def trajectory(self, run_dir, **kwargs):
            return self.deliverable_text(run_dir)

        def deliverable_files(self, run_dir):
            return {"answer.txt": self.deliverable_text(run_dir)}

    class Editor:
        spec = channel

        def call(self, mission, context_dir, label, **kwargs):
            context = Path(context_dir)
            stage, attempt = label.split(".")
            if attempt != "a1" or stage not in ("inv1", "dom1", "agg1"):
                raise ValueError("extra_session")
            lines = [base]
            if stage == "agg1":
                # Compose only fragments supported by the two actual probe outputs.
                for probe, prefix in (("inv1", "Owner: "), ("dom1", "Due: ")):
                    pool = context / "pool" / probe
                    if prefix not in (pool / "rollout.md").read_text(encoding="utf-8"):
                        raise ValueError("missing_probe")
                    lines.append((pool / "harness" / path).read_text(encoding="utf-8").splitlines()[-1])
                if negative:
                    lines.append(cfg["fault"])
            else:
                lines.append(additions[stage])
            workspace = context / "harness"
            (workspace / path).write_text("\n".join(lines), encoding="utf-8")
            return Reply(label=label, text="<notes>Fixture edit</notes>", ok=True,
                         attempts=1, workspace=workspace)

    adapter = Fixture()
    initial = {path: base}
    start = tree.write_tree(adapter.substrate.surface(), initial, root / "initial", stubs=False)
    before = adapter.execute("development", start, "base")
    result = recursion.run_parallel(
        "development", 1, [RunView("base", "base", before, True, adapter.delivered(before))],
        adapter=adapter, prop=Editor(), work_dir=root, run_id_of=str, base_tree=initial,
    )
    if (not result.ok or result.fell_back or result.finals != ["agg1"]
            or any(s.kept_base or s.cached for s in result.stages)
            or not all(r.ok and r.delivered for r in result.rollouts.values())):
        raise ValueError("incomplete_round")
    candidate = result.trees["agg1"]
    adapter.validate_tree(candidate)
    return {"instruction": candidate[path], "ledger": result.ledger.to_dict(),
            "development_output": adapter.deliverable_text(result.rollouts["agg1"].run_dir)}


if __name__ == "__main__":
    sys.addaudithook(deny_external)
    sys.path.append(str(Path.cwd()))
    config = json.load(sys.stdin)
    print(json.dumps({arm: propose(Path(arm), config, arm == "control")
                      for arm in ("proposal", "control")}))
