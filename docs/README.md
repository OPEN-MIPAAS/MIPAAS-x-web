# MIPAAS documentation

| Folder          | Document                                                                 | Read it to                                                                                                                                        |
| --------------- | ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `architecture/` | [overview.md](architecture/overview.md)                                  | understand how the system is built: services, request path, jobs, security, failure behaviour, scaling                                            |
|                 | [project-structure.md](architecture/project-structure.md)                | find your way around the repository: layout, conventions, settings, endpoints                                                                     |
| `ai/`           | [agents.md](ai/agents.md)                                                | see what each AI agent and doctor tool does, the consent rules, the MCP server, and how to add an agent                                           |
|                 | [chest-xray-model.md](ai/chest-xray-model.md)                            | know what the chest X-ray model reads, how a reading is made, and its limits                                                                      |
| `operations/`   | [launch-checklist.md](operations/launch-checklist.md)                    | release the stack, and see what must be true before real patients use it                                                                          |
|                 | [oracle-cloud-deployment.md](operations/oracle-cloud-deployment.md)      | deploy the full stack onto Oracle Cloud Always Free (2 OCPU / 12 GB ARM VM)                                                                       |
|                 | [aws-amplify-deployment.md](operations/aws-amplify-deployment.md)        | deploy `apps/client` onto AWS Amplify Hosting ($0 Basic Plan) and connect a backend                                                               |
|                 | [aws-free-tier-deployment.md](operations/aws-free-tier-deployment.md)    | deploy the full stack onto AWS Free Plan ($200 credits) EC2                                                                                       |
| `product/`      | [patient-portal-ux-audit.md](product/patient-portal-ux-audit.md)         | review the patient portal's UX audit and feature plan                                                                                             |
|                 | [feature-and-agent-blueprint.md](product/feature-and-agent-blueprint.md) | read the original product and agent blueprint: a planning document; parts of it are not built, and `ai/agents.md` describes the agents that exist |

Next to the code:

| Document                                                              | Covers                                                                |
| --------------------------------------------------------------------- | --------------------------------------------------------------------- |
| [apps/server/README.md](../apps/server/README.md)                     | the API, worker and admin CLIs                                        |
| [apps/mcp/README.md](../apps/mcp/README.md)                           | the MCP server and how to connect an AI assistant to it               |
| [apps/inference/README.md](../apps/inference/README.md)               | the model service                                                     |
| [apps/agents/README.md](../apps/agents/README.md)                     | the agents service and the patient chat service                       |
| [apps/client/README.md](../apps/client/README.md)                     | the web app                                                           |
| [apps/desktop/README.md](../apps/desktop/README.md)                   | the doctor's desktop panel                                            |
| [infra/database/README.md](../infra/database/README.md)               | the database: development stack, migrations, tables, account commands |
| [infra/deploy/docker-compose.yml](../infra/deploy/docker-compose.yml) | the production stack (its header lists the steps)                     |

Conventions: one folder per topic, lower-case hyphenated file names, and each app's own `README.md`
for how to run and test that app. When a document and the code disagree, the code is right: fix the
document in the same change.
