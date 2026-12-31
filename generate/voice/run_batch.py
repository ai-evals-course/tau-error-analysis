"""Run speech-to-speech calls, 8 at a time. Customer voice and persona rotate within the caller's gender.

uv run --project tau2-bench python generate/voice/run_batch.py OUT [all | TASK ...]
Finished tasks are skipped, so run it again to resume.
"""

import json
import random
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from tau2.runner.helpers import get_tasks

HERE = Path(__file__).resolve().parent
TAU2 = HERE.parents[1] / "tau2-bench"
AGENT_VOICE = "marin"
# Gender is inferred from the first name; the tasks do not state it. Chen and Lei
# are used for either, so each such account gets one picked at random.
FEMALE = {"Amelia", "Ava", "Emma", "Fatima", "Isabella", "Mei", "Mia", "Olivia", "Sofia", "Sophia", "Yara"}
MALE = {"Aarav", "Daiki", "Ethan", "Ivan", "James", "Liam", "Lucas", "Noah", "Raj", "Yusuf"}
# GPT-Live's English voices. marin is the agent and is not among them.
VOICES = {"f": ["gleam", "delta", "halo", "pearl", "quartz", "aabha", "willow"],
          "m": ["meridian", "cinder", "vesper", "stone", "ripple", "beacon"]}
# Temperament from tau2's personas. Accent is left to the voice.
PERSONAS = {
    "f": {"Lisa": "You are in your late 40s. You are tense and impatient, and you want this done quickly.",
          "Mildred": "You are in your early 80s. You need help with technology, speak slowly, and sometimes ask what something means.",
          "Wei": "You are in your late 20s. You are upbeat and matter-of-fact.",
          "Priya": "You are in your early 30s. You are hurried and focused, and you speak in short direct sentences."},
    "m": {"Matt": "You are middle-aged. You are calm and respectful.",
          "Arjun": "You are in your mid-30s. You are calm and direct.",
          "Mamadou": "You are in your mid-30s. You are a bit hurried, plain-spoken and cooperative."},
}


def account(task) -> tuple[str, str]:
    """(first name, gender) of the account the caller claims to be."""
    users = json.loads((TAU2 / "data/tau2/domains/retail/db.json").read_text())["users"]
    i = task.user_scenario.instructions
    text = " ".join(filter(None, [i.known_info, i.reason_for_call, i.unknown_info]))
    uid, user = next((k, u) for k, u in users.items()
                     if k in text or u["email"] in text or f"{u['name']['first_name']} {u['name']['last_name']}" in text)
    first = user["name"]["first_name"]
    gender = "f" if first in FEMALE else "m" if first in MALE else random.Random(uid).choice("fm")
    return f"{first} {user['name']['last_name']}", gender


def rotation(options: list[str], rng: random.Random):
    """Endless draw that uses every option once before repeating any."""
    while True:
        yield from rng.sample(options, len(options))


def cast_all() -> dict[str, dict]:
    """The casting for every retail task. The same every time it is run."""
    rng = random.Random(2026)
    voices = {g: rotation(v, rng) for g, v in VOICES.items()}
    personas = {g: rotation(list(p), rng) for g, p in PERSONAS.items()}
    casts = {}
    for task in sorted(get_tasks("retail"), key=lambda t: int(t.id)):
        name, g = account(task)
        cast = {"task": task.id, "name": name, "gender": g, "agent_voice": AGENT_VOICE,
                "customer_voice": next(voices[g])}
        note = task.user_scenario.instructions.task_instructions
        # A manner line in the script replaces the random persona. Typing habits mean nothing on a call.
        if note and note.strip(". ") and "typos" not in note:
            cast.update(persona="Script", persona_text=note.strip())
        else:
            cast["persona"] = next(personas[g])
            cast["persona_text"] = PERSONAS[g][cast["persona"]]
        casts[task.id] = cast
    return casts


def run(out: Path, cast: dict) -> str:
    d = out / f"task{cast['task']}"
    d.mkdir(parents=True, exist_ok=True)
    if not (d / "simulation.json").exists():
        (d / ".claim").unlink(missing_ok=True)  # left by a run that died
        (d / "cast.json").write_text(json.dumps(cast, indent=1))
        persona = "" if cast["persona"] == "Script" else cast["persona_text"]  # the script already carries its own
        cmd = [sys.executable, str(HERE / "call.py"), "--task", cast["task"], "--out", str(d),
               "--agent-voice", AGENT_VOICE, "--customer-voice", cast["customer_voice"], "--persona", persona,
               "--max-seconds", "900"]
        with (d / "run.log").open("w") as log:
            subprocess.run(cmd, stdout=log, stderr=subprocess.STDOUT)
    lines = (d / "run.log").read_text().splitlines()
    result = [x for x in lines if x.startswith("reward")] or lines[-3:]
    return f"{cast['task']} {cast['customer_voice']} {cast['persona']} {result}"


def main() -> None:
    out = Path(sys.argv[1])
    casts = cast_all()
    ids = list(casts) if sys.argv[2:] == ["all"] else sys.argv[2:]
    out.mkdir(parents=True, exist_ok=True)
    (out / "casting.json").write_text(json.dumps([casts[i] for i in ids], indent=1))
    with ThreadPoolExecutor(8) as pool:
        for line in pool.map(lambda i: run(out, casts[i]), ids):
            print(line, flush=True)


if __name__ == "__main__":
    main()
