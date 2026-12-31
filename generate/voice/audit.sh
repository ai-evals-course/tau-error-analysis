#!/bin/zsh -i
# generate/voice/audit.sh CALL_FOLDER, after audit_prep.py. Three checks at once: naturalness (agy.md), agent accent (accent.md), script (judge.json).
H=${0:A:h}
cd "$1" || exit 1
ACCENT="Listen to agent.mp3 in this folder. It is one speaker's side of a phone call, with silences. Use only what you hear; do not write or run code. Does the speaker's English accent stay the same all the way through? Reply with: the accent or accents you hear, each change with its mm:ss timestamp, and a last line that is exactly CONSISTENT, MINOR DRIFT, or CHANGES. Under 120 words."
mkdir -p listen listen-agent listen-text
ffmpeg -y -loglevel error -i call.wav -ac 1 -b:a 64k listen/call.mp3
ffmpeg -y -loglevel error -i call.wav -af "pan=mono|c0=c1" -b:a 64k listen-agent/agent.mp3
ask() { (cd $1 && for i in 1 2; do agy --sandbox --model gemini-4-neon-high -p "$2" > $3 2> $3.err; [[ -s $3 ]] && break; done) }
ask listen "$(cat $H/audit_prompt.txt)" ../agy.md &
ask listen-agent "$ACCENT" ../accent.md &
ask listen-text "$(cat judge_prompt.txt)" ../judge.json &
wait
