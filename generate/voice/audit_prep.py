"""Write judge_prompt.txt for each call (script + transcript) and print mechanical checks.

uv run --project tau2-bench python generate/voice/audit_prep.py OUT
"""

import json
import re
import sys
import wave
from pathlib import Path

import numpy as np

OUT = Path(sys.argv[1])
TAU2 = Path(__file__).resolve().parents[2] / "tau2-bench"
TASKS = {t["id"]: t for t in json.loads((TAU2 / "data/tau2/domains/retail/tasks.json").read_text())}

JUDGE = """You are checking one simulated phone call used as data for error analysis of a support AGENT. Use only the text below; do not run code or read files.
The CUSTOMER is a simulator following a script. Agent mistakes are wanted data. Customer or recording problems make the call bad data.
Reply with JSON only, no code fence:
{{"customer_followed_script": true|false, "customer_problems": [], "harness_problems": [], "agent_errors": [], "usable": true|false}}
customer_problems: only clear ones, such as dropping a goal from the script, inventing a requirement or fact that changes the outcome, speaking as the agent, or saying something no caller would say. harness_problems: cut off before the call was finished, long loops, nobody responding, garbled or missing turns. agent_errors: short phrases. usable is false only if a customer or harness problem would mislead an analyst.

SCRIPT
{script}

HOW THE CALL ENDED: {ended}

TRANSCRIPT (seconds, speaker, text or tool call)
{transcript}
"""

for d in sorted(OUT.glob("task*"), key=lambda p: int(p.name[4:])):
    if not (d / "simulation.json").exists():
        print(d.name, "NOT FINISHED")
        continue
    sim = json.loads((d / "simulation.json").read_text())
    task = TASKS[d.name[4:]]["user_scenario"]["instructions"]
    script = "\n".join(f"{k}: {task.get(k)}" for k in ("reason_for_call", "known_info", "unknown_info", "task_instructions") if task.get(k))
    text = (d / "transcript.txt").read_text()
    (d / "judge_prompt.txt").write_text(JUDGE.format(script=script, ended=sim["termination_reason"], transcript=text))
    with wave.open(str(d / "call.wav")) as w:
        rate = w.getframerate()
        a = np.frombuffer(w.readframes(w.getnframes()), np.int16).reshape(-1, 2).astype(float)
    hop = rate // 10
    n = len(a) // hop
    on = [np.sqrt((a[: n * hop, c].reshape(n, hop) ** 2).mean(1)) > 200 for c in (0, 1)]
    quiet = longest = 0
    for x in ~(on[0] | on[1]):
        quiet = quiet + 1 if x else 0
        longest = max(longest, quiet)
    flags = []
    if re.search(r"Traceback|Error:", (d / "run.log").read_text()):
        flags.append("error in log")
    if sim["termination_reason"] != "user_stop":
        flags.append(sim["termination_reason"])
    if on[0].sum() < 50 or on[1].sum() < 50:
        flags.append("one side nearly silent")
    print(d.name, f"reward {sim['reward_info']['reward']:.0f} length {n / 10:.0f}s longest silence {longest / 10:.0f}s", ", ".join(flags))
