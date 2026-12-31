"""Build the Hugging Face dataset in build/. Needs ffmpeg.

uv run --with numpy python generate/publish.py CALLS_DIR TEXT_DIR
CALLS_DIR holds run_batch.py's task folders. TEXT_DIR holds tau2's retail.json and airline.json.
Stops if the result holds a key, an account ID, a path from this machine or a real email.
"""

import json
import re
import shutil
import subprocess
import sys
import wave
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
BUILD = ROOT / "build"
TRACKS = (("caller", "Microphone", "Customer"), ("agent", "GPT-Live", "Agent"))  # left, right
# Transcript text arrives this many seconds before its audio. Used when no speech start is found.
TYPICAL_DELAY = {"caller": 0.75, "agent": 0.30}
# Account details, encrypted reasoning, and random padding.
DROP = {"user", "safety_identifier", "prompt_cache_key", "metadata", "encrypted_content", "obfuscation"}
FORBIDDEN = {
    "key": r"\bsk-[\w-]{16,}|\bAIza[\w-]{20,}|\bhf_\w{20,}|\bek_\w{16,}|\bBearer [\w.-]{16,}",
    "account ID": r"\b(?:user|org)-[A-Za-z0-9]{20,}|\bproj_[A-Za-z0-9]{16,}",
    "local path": r"/Users/|/home/\w",
    "email": r"[\w.+-]+@(?!example\.com\b)[\w-]+(?:\.[\w-]+)*\.[A-Za-z]{2,}",
    "encrypted reasoning": r"encrypted_content",
}


def clean(value):
    if isinstance(value, dict):
        return {k: clean(v) for k, v in value.items() if k not in DROP}
    return [clean(v) for v in value] if isinstance(value, list) else value


def write_rows(path: Path, rows: list[dict]) -> None:
    path.write_text("".join(json.dumps(r, ensure_ascii=False) + "\n" for r in rows))


def read_log(path: Path, start: float) -> list[tuple[float, str, dict]]:
    """(seconds into the call, direction, event) for each row."""
    rows = map(json.loads, path.open())
    return [(r["timestamp"] - start, r["direction"], r["event"]) for r in rows if r.get("event")]


def speech_starts(samples: np.ndarray, rate: int) -> np.ndarray:
    """Seconds where a speaker starts after at least 0.3 s of silence."""
    hop = rate // 50
    n = len(samples) // hop
    loud = np.sqrt((samples[: n * hop].reshape(n, hop).astype(float) ** 2).mean(1)) > 150
    return np.array([i / 50 for i in np.flatnonzero(loud) if not loud[max(0, i - 15):i].any()])


def spoken_turns(log: list, side: str, starts: np.ndarray) -> list[tuple[float, float, str]]:
    """(start, end, text) of each turn, on the clock of the recording."""
    turns: list[dict] = []
    for t, direction, e in log:
        if direction != "received" or e.get("type") != "session.output_transcript.delta":
            continue
        if not turns or t - turns[-1]["last"] > 1.5:
            turns.append({"first": t, "text": ""})
        turns[-1].update(last=t, text=turns[-1]["text"] + e["delta"], length=(e["end_ms"] - e["start_ms"]) / 1000)
    out = []
    for turn in turns:
        near = starts[(starts > turn["first"] - 0.2) & (starts < turn["first"] + 2)]
        delay = near[0] - turn["first"] if len(near) else TYPICAL_DELAY[side]
        out.append((turn["first"] + delay, turn["last"] + delay + turn["length"], turn["text"].strip()))
    return out


def audit(folder: Path) -> dict | None:
    """What the LLM auditor said, if audit.sh ran."""
    if not (folder / "judge.json").exists():
        return None
    read = lambda name: (folder / name).read_text() if (folder / name).exists() else ""
    judge = json.loads(re.search(r"\{.*\}", read("judge.json"), re.S).group(0))
    score = re.search(r"(\d+)\s*/\s*10", read("agy.md"))
    accent = re.findall(r"CONSISTENT|MINOR DRIFT|CHANGES", read("accent.md"))
    return {
        "customer_problems": judge["customer_problems"], "agent_errors": judge["agent_errors"],
        "realism_of_10": int(score.group(1)) if score else None, "agent_accent": accent[-1].lower() if accent else None,
    }


def publish_call(folder: Path, scripts: dict) -> dict:
    sim = json.loads((folder / "simulation.json").read_text())
    cast = json.loads((folder / "cast.json").read_text())
    call_id, start = sim["id"], datetime.fromisoformat(sim["start_time"]).timestamp()
    out = BUILD / "voice" / call_id
    out.mkdir(parents=True)
    subprocess.run(["ffmpeg", "-loglevel", "error", "-i", folder / "call.wav", "-map_metadata", "-1", "-c:a", "aac",
                    "-b:a", "96k", "-movflags", "+faststart", out / "call.m4a"], check=True)
    with wave.open(str(folder / "call.wav")) as w:
        rate = w.getframerate()
        audio = np.frombuffer(w.readframes(w.getnframes()), np.int16).reshape(-1, 2)

    logs = {side: read_log(folder / f"{side}.jsonl", start) for side, *_ in TRACKS}
    segments = []
    for channel, (side, track, _) in enumerate(TRACKS):
        for begin, end, text in spoken_turns(logs[side], side, speech_starts(audio[:, channel], rate)):
            segments.append({"event": "transcript.segment", "traceId": call_id, "track": track,
                             "startMs": round(begin * 1000), "endMs": round(end * 1000), "text": text})
    segments.sort(key=lambda s: s["startMs"])

    session = next(e for _, direction, e in logs["agent"] if direction == "configuration")
    write_rows(out / f"{call_id}.jsonl", [
        {"event": "session.setup", "traceId": call_id, "session": clean(session)},
        *({"event": "audio.track", "traceId": call_id, "track": track, "speaker": speaker,
           "filename": "call.m4a", "channel": channel, "startMs": 0} for channel, (_, track, speaker) in enumerate(TRACKS)),
        *segments,
    ])

    # The agent's session as the playground records one. Word-by-word backend text repeats the finished text, so skip it.
    events, tools = [], []
    for t, direction, e in logs["agent"]:
        inner = e.get("event", {}).get("type", "")
        if direction not in ("received", "sent") or (inner.startswith("response.") and inner.endswith(".delta")):
            continue
        events.append({"event": f"data_channel.{direction}", "traceId": call_id, "elapsedMs": max(0, round(t * 1000)), "payload": clean(e)})
        if inner == "response.output_item.done" and e["event"]["item"]["type"] == "function_call":
            item = e["event"]["item"]
            tools.append((t, item["name"], item["arguments"]))
    write_rows(out / f"{call_id}-events.jsonl", events)

    lines = [(s["startMs"] / 1000, "CUSTOMER" if s["track"] == "Microphone" else "AGENT", s["text"]) for s in segments]
    lines += [(t, "TOOL", f"{name} {arguments}") for t, name, arguments in tools]
    return {
        "file_name": f"{call_id}/call.m4a", "id": call_id, "task": int(sim["task_id"]),
        "seconds": round(sim["duration"]), "turns": len(segments),
        "opening": next((s["text"] for s in segments if s["track"] == "Microphone"), ""),
        "customer_voice": cast["customer_voice"], "agent_voice": cast["agent_voice"], "persona": cast["persona_text"],
        "script": scripts[sim["task_id"]],
        "transcript": "\n".join(f"{t:6.1f} {who:8} {text}" for t, who, text in sorted(lines)),
        # tau2's store mixes up items when one call changes several (tau2-bench PR 862).
        "store_bug": any(name == "modify_pending_order_items" and len(json.loads(a)["item_ids"]) > 1 for _, name, a in tools),
        "grade": sim["reward_info"], "audit": audit(folder),
    }


def main() -> None:
    calls, text = map(Path, sys.argv[1:3])
    shutil.rmtree(BUILD, ignore_errors=True)
    shutil.copytree(ROOT / "generate/dataset", BUILD)
    shutil.copy(ROOT / "LICENSE-tau2-bench", BUILD)
    (BUILD / "text").mkdir()
    for name in ("retail.json", "airline.json"):
        shutil.copy(text / name, BUILD / "text")
    tasks = json.loads((text / "retail.json").read_text())["tasks"]
    scripts = {t["id"]: t["user_scenario"]["instructions"] for t in tasks}

    folders = sorted((p.parent for p in calls.glob("task*/simulation.json")), key=lambda d: int(d.name[4:]))
    with ThreadPoolExecutor(8) as pool:
        rows = list(pool.map(lambda d: publish_call(d, scripts), folders))
    write_rows(BUILD / "voice/metadata.jsonl", rows)

    found = [f"{path.relative_to(BUILD)}: {name}" for path in sorted(BUILD.rglob("*"))
             if path.is_file() and path.suffix != ".m4a" for name, pattern in FORBIDDEN.items() if re.search(pattern, path.read_text())]
    if found:
        sys.exit("Do not upload build/. It holds private details:\n" + "\n".join(found))
    size = sum(p.stat().st_size for p in BUILD.rglob("*") if p.is_file()) / 1e6
    print(f"{len(rows)} calls, {sum(r['grade']['reward'] == 1 for r in rows)} passed, {size:.0f} MB in build/. Nothing private found.")


if __name__ == "__main__":
    main()
