# tau error analysis

Dataset and UI for practicing error analysis on an AI customer service agent.

The conversations come from [tau2-bench](https://github.com/sierra-research/tau2-bench).

## Set up

1. Install [Node.js](https://nodejs.org/) 22.6 or later and [uv](https://docs.astral.sh/uv/getting-started/installation/).
2. Clone this repo and save your OpenAI API key in `.local/.env.local`.

   ```bash
   git clone https://github.com/ai-evals-course/tau-error-analysis && cd tau-error-analysis
   mkdir -p .local && echo 'OPENAI_API_KEY=your_key' > .local/.env.local
   ```

3. Run `npm run analysis` and open http://localhost:3210 in your browser.

An API key is only needed for the AI features and live calls in the playground.

After you write a note, the Suggest notes button looks for the same problems in conversations you haven't marked Reviewed. You can edit the prompts for this in settings.

## Tips

- Press `[` or `]` to move between conversations.
- Highlight text in a chat before writing a note to attach it as a quote.
- Adding a note marks the conversation Reviewed. To finish without a note, click **Pass** or press `P` to move on. Use **Reopen** to review it again.

## Aside: Interactive voice agent

Run `npm run playground` to talk to a live voice agent and replay the recording. This can be useful for understanding how voice agents with GPT-Live work.

## Good to know

- Your notes and recordings stay in `.local/` alongside your API key (gitignored).
- An AI decided which customers were frustrated, so it can be wrong.
- The data comes from tau2-bench. I've recorded which trajectories failed the benchmark grader in instructor notes in the UI, but it's not relevant here (the benchmark itself has noisy grades).

To see how we made the data or to generate more traces, read [generate/README.md](generate/README.md). The benchmark tasks and prompts come from tau2-bench under the MIT license in `LICENSE-tau2-bench`.
