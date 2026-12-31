"""Run tau2 with our prompt changes. No tau2 file is edited."""
import sys
from pathlib import Path
from string import Template

import tau2.agent.llm_agent as agent
import tau2.user.guidelines as guidelines
from tau2.cli import main

# Both domains: this line makes GPT-6.2 Sol wrap replies as {"message": ...}.
JSON_LINE = " Always make sure you generate valid JSON only."
assert JSON_LINE in agent.AGENT_INSTRUCTION
agent.AGENT_INSTRUCTION = agent.AGENT_INSTRUCTION.replace(JSON_LINE, "")

domain = sys.argv[sys.argv.index("--domain") + 1]
prompt = Path(__file__).with_name(f"{domain}_customer_prompt.md").read_text()
guidelines._TEXT_PLAIN = Template(prompt)

if __name__ == "__main__":
    main()
