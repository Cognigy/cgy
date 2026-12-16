# Acme Support: a sample project for cgy

An AI Agent for a small home-and-kitchen shop, as files: what `cgy pull`
writes and `cgy apply` deploys. Use it to try cgy, or as the start of your own
repository.

| Folder | What is in it |
| ------ | ------------- |
| `agents/acme-shop-support/` | The agent: `agent.yaml`, and its description and instructions as Markdown |
| `personas/acme/` | The brand persona the agent uses |
| `skills/refunds/` | A skill: the steps for a refund |
| `tools/` | Two tools, `lookup_order` and `request_refund`, each running a Flow |
| `flows/` | The tools' Flows (Code nodes as `.ts` files) and a pre-turn Flow that adds shop context |
| `llms/`, `connections/` | The chat and embedding models, and the OpenAI connection (its key is `${env:CGY_CONNECTION_OPENAI_APIKEY}`) |
| `knowledge-stores/acme-faq/` | A knowledge store in git: shipping and returns as a CTXT file |
| `endpoints/` | The REST endpoint customers use, and a test endpoint for the final check before a release |
| `project/` | Project settings: which model each AI use case uses |
| `tests/scenarios/` | Simulator scenarios `cgy test` runs |

## Try it

You need a Cognigy installation with AI Agents, three empty projects (or one,
for a first look) and an OpenAI API key.

```bash
cp -r examples/acme-support ~/acme-support && cd ~/acme-support
git init && git add . && git commit -m "Acme sample"

export CGY_BASE_URL=https://api-trial.cognigy.ai   # your installation's API
export CGY_DEV_API_KEY=...                         # Cognigy: My Profile → API Keys
export CGY_CONNECTION_OPENAI_APIKEY=sk-...

# cognigy.yaml names the projects "Acme Support (dev)", "(staging)" and "(prod)";
# create them in Cognigy, or change projectRef to your project's ID.
cgy validate --env dev
cgy plan --env dev
cgy apply --env dev --yes
cgy test --env dev
```

Then follow the [getting started guide](../../docs/guide/getting-started.md)
to set up the pipeline for staging and prod.
