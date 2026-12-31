#!/bin/zsh
# ./generate/text/run.sh retail|airline RUN_NAME [tau2 flags], e.g. --task-ids 5 9
# EFFORT and TIER change the agent's reasoning effort and service tier.
set -e
here=${0:A:h}
root=${here:h:h}
(( $# >= 2 )) || { echo "usage: ./generate/text/run.sh retail|airline RUN_NAME [tau2 flags]" >&2; exit 1; }
domain=$1; name=$2; shift 2
# Run inside tau2-bench so the results record its commit.
cd "$root/tau2-bench"
# Effort goes in extra_body: as reasoning_effort it is silently dropped.
# openai/responses/ is required: without it, tools + reasoning fails on this model.
uv run python "$here/runner.py" run --domain "$domain" \
  --agent-llm openai/responses/gpt-6.2-sol \
  --agent-llm-args "{\"extra_body\":{\"reasoning\":{\"effort\":\"${EFFORT:-high}\"}},\"service_tier\":\"${TIER:-ultrafast}\"}" \
  --user-llm gemini/gemini-4-neon --user-llm-args '{"reasoning_effort":"low"}' \
  --num-trials 1 --max-concurrency 20 --save-to "$name" "$@"
