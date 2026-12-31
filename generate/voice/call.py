"""Two GPT-Live sessions talk to each other on one tau2 retail task.

uv run --project tau2-bench python generate/voice/call.py --task 5 --out DIR
The agent uses a Terra backend with tau2's tools. The customer is GPT-Live with
the task script, with or without its own backend (--customer-backend).
No tau2 file is edited.
"""

import argparse
import asyncio
import base64
import json
import re
import time
import uuid
import wave
from datetime import datetime
from pathlib import Path

import numpy as np

from tau2.agent.discrete_time_audio_native_agent import build_audio_native_system_prompt
from tau2.data_model.live_config import DEFAULT_LIVE_FRONTEND_PROMPT_TEMPLATE, LiveConfig
from tau2.data_model.message import AssistantMessage, ToolCall, UserMessage
from tau2.data_model.semantic_communication import CommunicateScoring
from tau2.data_model.simulation import SimulationRun, TerminationReason
from tau2.evaluator.evaluator import EvaluationType, evaluate_simulation
from tau2.runner.build import build_environment
from tau2.runner.helpers import get_tasks
from tau2.voice.audio_native.openai.live_provider import OpenAILiveProvider

RATE = 24000
BACKEND = "gpt-6.1-terra"

PATIENCE = (
    " Be patient. The caller sometimes pauses to think. Wait quietly and never "
    "prompt them or repeat yourself unless they have been silent for fifteen "
    "seconds. When the call connects, greet the caller briefly and ask how you "
    "can help. Keep the same English accent and speaking style from your first word to your last."
)

CALLER = """You are a CUSTOMER on a phone call with a store's support agent. You are not an assistant. Never offer help, never act as the agent.

Your situation and script:
{scenario}
{persona}

How to talk:
- Sound like a real person on the phone: short, casual sentences, some hesitation, natural reactions.
- Wait for the agent to greet you, then say why you are calling.
- Give details only when asked. Spell or repeat them if the agent gets them wrong.
- Follow the script exactly, including every change of mind, and only at the moment the script describes. "If asked for confirmation" means each time the agent asks you to confirm.
- Stay quiet while the agent is talking or looking things up. Do not fill silences.
- Say names the way a person would: "Jane Doe", never "jane underscore doe". Give a username only if the agent asks for a username or user ID.
- You know your own name. When you spell it, spell it letter for letter exactly as your script writes it.
- Only say what a customer would say. Never announce what you or the agent are about to do, check, or add up. Never say "let me" add, total or calculate anything; ask the agent for totals.
- Never invent facts that are not in your script. If you only have a username like jane_doe_1234, your name is Jane Doe.
- When your goal is done, thank the agent and end with the word "goodbye". Say "goodbye" only at the very end.
- Never delegate. Answer yourself."""


class Agent(OpenAILiveProvider):
    def _build_session(self, system_prompt, tools):
        session = super()._build_session(system_prompt, tools)
        session["delegation"]["responses"]["service_tier"] = "priority"
        return session


class Caller(OpenAILiveProvider):
    with_backend = False

    def _build_session(self, system_prompt, tools):
        session = {
            "model": self.model,
            "instructions": system_prompt,
            "audio": {"output": {"voice": self.config.voice}},
        }
        if self.with_backend:
            session["instructions"] = system_prompt.replace(
                "- Never delegate. Answer yourself.",
                "- Before each reply, delegate to decide what to say next, then say it naturally.",
            )
            session["delegation"] = {
                "type": "responses",
                "responses": {
                    "model": BACKEND,
                    "instructions": "You decide the next thing this customer says. Return only that line.\n" + system_prompt,
                    "reasoning": {"effort": "low"},
                    "service_tier": "priority",
                },
            }
        return session


async def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--task", default="5")
    ap.add_argument("--out", type=Path, required=True)
    ap.add_argument("--customer-voice", default="willow")
    ap.add_argument("--agent-voice", default="marin")
    ap.add_argument("--persona", default="", help="manner of the caller; never changes the script")
    ap.add_argument("--customer-backend", action="store_true")
    ap.add_argument("--max-seconds", type=int, default=480)
    args = ap.parse_args()
    args.out.mkdir(parents=True, exist_ok=True)
    try:  # one run per output folder
        (args.out / ".claim").open("x").close()
    except FileExistsError:
        print("already claimed:", args.out)
        return
    for old in args.out.glob("*.jsonl"):
        old.unlink()

    task = get_tasks("retail", task_ids=[args.task])[0]
    env = build_environment("retail")
    prompt = build_audio_native_system_prompt(env.get_policy(), provider="openai_live")

    agent = Agent(
        model="gpt-live-1.2",
        reasoning_effort="high",
        trace_path=args.out / "agent.jsonl",
        config=LiveConfig(
            backend_model=BACKEND,
            voice=args.agent_voice,
            frontend_prompt=DEFAULT_LIVE_FRONTEND_PROMPT_TEMPLATE.format(system_prompt=prompt) + PATIENCE,
        ),
    )
    caller = Caller(
        model="gpt-live-1.2",
        trace_path=args.out / "caller.jsonl",
        config=LiveConfig(backend_model=BACKEND, voice=args.customer_voice),
    )
    caller.with_backend = args.customer_backend

    await caller.connect()
    await caller.configure_session(CALLER.format(
        scenario=str(task.user_scenario),
        persona=f"\nWho you are as a person (this shapes your manner and wording, never what you want):\n{args.persona}\n" if args.persona else "",
    ), [], None)
    await agent.connect()
    await agent.configure_session(prompt, env.get_tools(), None)

    start = time.time()
    audio = {"agent": bytearray(), "caller": bytearray()}
    said = []  # (seconds, speaker, delta)
    tools = []  # (seconds, AssistantMessage, ToolMessage)
    state = {"bye_at": None, "last_voice": time.time()}
    done = asyncio.Event()
    saved = {n: (args.out / f"{n}.pcm").open("wb", buffering=0) for n in audio}

    async def pump(name, src, dst):
        async for ev in src.receive_events():
            now = time.time() - start
            if ev.type == "response.output_audio.delta":
                pcm = base64.b64decode(ev.delta)
                buf = audio[name]
                lag = int(now * RATE) * 2 - len(pcm) - len(buf)
                if lag > RATE:  # keep both channels on one clock
                    buf.extend(bytes(lag - lag % 2))
                buf.extend(pcm)
                # Save as it arrives so a crash keeps the audio (raw 24 kHz mono PCM16).
                saved[name].write(bytes(buf[saved[name].tell():]))
                if np.abs(np.frombuffer(pcm, np.int16)).mean() > 150:
                    state["last_voice"] = time.time()
                await dst.send_audio(pcm)
            elif ev.type == "response.output_audio_transcript.delta":
                said.append((now, name, ev.delta))
                if name == "caller" and re.search(r"\b(good ?)?bye\b", "".join(d for t, n, d in said[-12:] if n == "caller").lower()):
                    state["bye_at"] = state["bye_at"] or time.time()
            elif ev.type == "response.function_call_arguments.done" and name == "agent":
                call = ToolCall(id=ev.call_id, name=ev.name, arguments=json.loads(ev.arguments), requestor="assistant")
                result = env.get_response(call)
                tools.append((now, AssistantMessage(role="assistant", tool_calls=[call]), result))
                await agent.send_tool_result(ev.call_id, result.content or "")
                if ev.name == "transfer_to_human_agents" and not result.error:
                    state["bye_at"] = state["bye_at"] or time.time()  # a transfer ends the call
            if done.is_set():
                return

    async def watch():
        while not done.is_set():
            await asyncio.sleep(0.5)
            quiet = time.time() - state["last_voice"]
            if state["bye_at"] and time.time() - state["bye_at"] > 3 and quiet > 4:
                done.set()
            if quiet > 45 or time.time() - start > args.max_seconds:
                done.set()

    try:
        await asyncio.gather(pump("agent", agent, caller), pump("caller", caller, agent), watch())
    finally:
        done.set()
        duration = time.time() - start
        await agent.disconnect()
        await caller.disconnect()

    # Two-channel recording: customer left, agent right.
    n = max(len(b) for b in audio.values()) // 2
    stereo = np.zeros((n, 2), np.int16)
    for i, name in enumerate(("caller", "agent")):
        a = np.frombuffer(bytes(audio[name]), np.int16)
        stereo[: len(a), i] = a
    with wave.open(str(args.out / "call.wav"), "wb") as w:
        w.setnchannels(2)
        w.setsampwidth(2)
        w.setframerate(RATE)
        w.writeframes(stereo.tobytes())
    for name, f in saved.items():
        f.close()
        (args.out / f"{name}.pcm").unlink()

    turns = []
    for name in ("agent", "caller"):
        last = None
        for t, who, delta in said:
            if who != name:
                continue
            if last is None or t - last[2] > 1.5:
                last = [t, name, t, delta]
                turns.append(last)
            else:
                last[2], last[3] = t, last[3] + delta
    events = [(t, [AssistantMessage(role="assistant", content=text.strip()) if who == "agent"
                   else UserMessage(role="user", content=text.strip())]) for t, who, _, text in turns]
    events += [(t, [call, result]) for t, call, result in tools]
    messages = [m for _, ms in sorted(events, key=lambda e: e[0]) for m in ms]
    for i, m in enumerate(messages):
        m.turn_idx = i

    sim = SimulationRun(
        id=str(uuid.uuid4()), task_id=task.id, duration=duration,
        start_time=datetime.fromtimestamp(start).isoformat(), end_time=datetime.now().isoformat(),
        termination_reason=TerminationReason.USER_STOP if state["bye_at"] else TerminationReason.MAX_STEPS,
        messages=messages,
    )
    sim.reward_info = evaluate_simulation(sim, task, EvaluationType.ALL, False, "retail",
                                          communicate_scoring=CommunicateScoring())
    (args.out / "simulation.json").write_text(sim.model_dump_json(indent=2))
    with (args.out / "transcript.txt").open("w") as f:
        for t, ms in sorted(events, key=lambda e: e[0]):
            m = ms[0]
            body = m.content or " ; ".join(f"TOOL {c.name} {json.dumps(c.arguments)}" for c in m.tool_calls or [])
            f.write(f"{t:6.1f} {'CUSTOMER' if m.role == 'user' else 'AGENT   '} {body}\n")
    print(f"reward {sim.reward_info.reward} ended {sim.termination_reason.value} seconds {duration:.0f}")


if __name__ == "__main__":
    asyncio.run(main())
