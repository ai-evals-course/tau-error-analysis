# Make the data

These scripts made the conversations.

You need [uv](https://docs.astral.sh/uv/), zsh, ffmpeg, and OpenAI and Gemini keys. Run everything from the root of the repo.

```bash
git clone https://github.com/sierra-research/tau2-bench
git -C tau2-bench checkout 9daa383b5fe51615248e320759c86a9e100ba5fa
uv sync --project tau2-bench
export OPENAI_API_KEY=... GEMINI_API_KEY=...
```

## Text

The agent is GPT-6.2 Sol with high reasoning, and the customer is Gemini 4 Neon with low reasoning.

```bash
# saved to tau2-bench/data/simulations/retail.json and airline.json
./generate/text/run.sh retail retail
./generate/text/run.sh airline airline --task-ids 0 2 3 6 7 11 12 13 15 16 19 20 22 24 26 27 30 32 33 36 40 42 43 44 46
```

Generating the retail data costs about $50. To reduce costs, run it without OpenAI's ultrafast tier by putting `TIER=default` before the command.

Our prompt changes live in `generate/text/` (`runner.py` removes tau2's `Always make sure you generate valid JSON only.` line, and `*_customer_prompt.md` replace tau2's customer persona).

## Voice

Two GPT-Live 1.2 sessions talk to each other. The agent uses a `gpt-6.1-terra` backend to call the retail tools.

```bash
uv run --project tau2-bench python generate/voice/run_batch.py my-calls all
```

Run it again to resume; it skips finished calls.

Optional AI audit (requires Antigravity's `agy` command):

```bash
uv run --project tau2-bench python generate/voice/audit_prep.py my-calls
for call in my-calls/task*; do ./generate/voice/audit.sh $call; done
```

## Build the dataset

`publish.py` writes the Hugging Face dataset to `build/`. The second folder holds tau2's `retail.json` and `airline.json`.

```bash
uv run --with numpy --no-project python generate/publish.py my-calls tau2-bench/data/simulations
```

It strips account details and encrypted reasoning, and stops if a final scan finds an API key, an OpenAI account ID, a local path, or a real email address.

To read the result in the app before you upload it, run `DATASET_DIR=build npm start`. After you upload it, set `revision` in `app/shared/dataset.mjs` to the ID of the new commit on Hugging Face.

To refresh the tool-card summaries in `app/shared/tool-summaries.json`, run `node generate/summarize_tools.mjs --kind text` and `node generate/summarize_tools.mjs --kind voice`.

To redo the labels behind the "Customer frustrated" filter in `app/shared/frustration.json`, run `node generate/detect_frustration.mjs`. It makes one call per conversation and saves the customer's words that show it.

## Run the test suite

```bash
npm test
# browser checks need agent-browser
node app/analysis/ui-check.mjs
node app/playground/ui-check.mjs
```

Pass `--case "text"` to run one browser check, or pass a folder name to save screenshots. The sample speech in `app/test/` comes from [Whisper's tests](https://github.com/openai/whisper/blob/main/tests/jfk.flac).
