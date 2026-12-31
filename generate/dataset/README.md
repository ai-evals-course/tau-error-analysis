---
pretty_name: tau error analysis
language: en
tags:
- agents
- evals
- tau-bench
- synthetic
---

# tau error analysis

This dataset holds conversations between an AI customer and an AI customer service agent for practicing error analysis. The tasks come from [tau2-bench](https://github.com/sierra-research/tau2-bench) at commit `9daa383b`. The [tau-error-analysis app](https://github.com/ai-evals-course/tau-error-analysis) downloads and reads this dataset.

The voices are AI-generated. The customers and their orders are made up.

- `voice/` has 114 retail phone calls.
- `text/retail.json` has 114 retail chats, and `text/airline.json` has 25 airline chats. These are tau2's own result files.

## How we made it

For voice, GPT-Live 1.2 plays both sides. The agent uses a `gpt-6.1-terra` backend to call the retail tools, and the customer follows the tau2 script with a voice matched to the gender of the account name.

For text, the agent is GPT-6.2 Sol with high reasoning, and the customer is Gemini 4 Neon with low reasoning.

We changed tau2's prompts, so don't compare the grades to its leaderboard. The app's repo lists the changes and has the scripts.

## Voice files

Each call has a folder named after its ID.

- `call.m4a` is the recording, with the customer on the left channel and the agent on the right.
- `<id>.jsonl` has the agent's setup and each spoken turn, with times in milliseconds.
- `<id>-events.jsonl` has the events of the agent's session, including its tool calls and their results.

`voice/metadata.jsonl` has one row per call.

- `script` is what the customer was told, and `persona` is its temperament. The agent never sees either one.
- `transcript` has the turns and tool calls as plain text.
- `grade` is tau2's result. 71 of 114 calls passed.
- `audit` is what an AI said after it listened to the call and read the transcript. Nobody checked it.
- `store_bug` marks calls that hit the bug below.

## Known issues

- tau2's store [mixes up items](https://github.com/sierra-research/tau2-bench/pull/862) when one tool call changes several. In text, this affects retail tasks 20, 21, 36, 37, and 100. In voice, it affects 20, 21, and 100.
- Some customers drop a goal or add a condition. `customer_problems` in `audit` lists the cases the AI noticed.
- The customer's voice prompt changed slightly after the first 24 calls to make customers spell their names as written.
- The calls sound cleaner than real phone calls.
