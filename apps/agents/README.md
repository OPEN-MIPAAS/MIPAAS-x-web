# MIPAAS agents

Two Python services:

| Service        | Start (port)                                   | Does                                                                                     |
| -------------- | ---------------------------------------------- | ---------------------------------------------------------------------------------------- |
| agents service | `python server.py` from `apps/agents` (8100, `AGENTS_PORT`) | runs the registered agents: care agents (`CareAgents/`), the X-ray report (`XAI/`), voice (`VoiceAgent/`), upload checks (`UploadAgent/`) |
| chat service   | `.venv-mcp/Scripts/python apps/agents/chat_server.py` from the repository root (8200, `CHAT_PORT`) | the patient portal's chat assistant; reaches the agents through the MCP server's agents toolset (`apps/mcp`) |

The server decides who may run which agent and sends only minimised input; the agents compute with rules,
let a language model reword only when the patient consented, and check that wording before it is shown.
What each agent does and how to add one: [docs/ai/agents.md](../../docs/ai/agents.md).

## Run

```bash
cd apps/agents
pip install --extra-index-url https://download.pytorch.org/whl/cpu -r requirements.txt
cp .env.example .env                                     # provider keys, AGENTS_SERVICE_KEY
python server.py

# chat service, in its own environment (from the repository root; it also needs Node.js and npm install)
python -m venv .venv-mcp
.venv-mcp/Scripts/python -m pip install -r apps/agents/requirements-mcp.txt
.venv-mcp/Scripts/python apps/agents/chat_server.py
```

## Test

```bash
cd apps/agents && pytest -q tests          # tests that need missing packages or model weights are skipped
python evals/run_live.py --repeat 3        # real-model checks: needs a provider key and costs tokens
```

The service accepts calls only with `X-Agents-Key: AGENTS_SERVICE_KEY` (without the variable, only from
this machine). `XAI/ensemble.py` must stay byte-identical to the model service's
`apps/inference/mipaas_inference/cxr_ensemble.py`.
