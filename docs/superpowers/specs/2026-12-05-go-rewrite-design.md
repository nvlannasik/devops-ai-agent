# Nightjar: Go rewrite of the DevOps AI stack — design

Date: 2026-12-05. Status: draft for the owner's approval.

## 1. Intent

Rewrite the three backend services of the DevOps AI stack — released under the product name
**Nightjar** (chosen 2026-12-05; brand in `docs/brand/nightjar/`) — — `devops-ai-agent`, `devops-mcp-server`
and `devops-ai-agent-worker` (llm-worker) — from TypeScript/Node to Go, in one Go monorepo, and move
the agent's built-in dashboard into its own React repository that talks to the agent only through a
typed JSON API.

The owner's reasons, in their words: tidier code, maintainability, a standard current tech stack, and
code performance. Day to day, the current code is hard to work in for three reasons the owner
confirmed:

1. **Finding code is slow.** Several files run to 800–1,100 lines (`remediation/remediator.ts` 1,104,
   `dashboard/queries.ts` 1,081, `agent/index.ts` 967, `app/alerts.ts` 863), and a third of the agent
   (13.7k of 38k lines) is a dashboard whose HTML and CSS live in TypeScript strings beside the
   agent's logic.
2. **Changes break things elsewhere.** The services agree on message and response shapes only in
   prose (the workspace `CLAUDE.md` "Cross-repo contracts"): renaming `noLogLines`, rewording the
   `k8s_find_by_name` hint, or changing an SQS field compiles on both sides and fails silently.
3. **Data types are unclear.** `strict` TypeScript is on and explicit `any` is rare (25), but 143
   `Record<string, unknown>` carry MCP tool results and other JSON with no declared shape.

The single most important property of the result: **a file can be read in one sitting.** The owner
does not mind many folders; they mind long files.

## 2. Goals, non-goals, anti-goals

**Goals**
- Go implementations of the agent, the MCP server and the llm-worker that replace the TypeScript
  services, behaviour-for-behaviour, including every guard that exists today.
- One Go module in one repository; every cross-service message shape declared once, as Go types, so
  a change on one side fails the build of the other.
- Files ≤ 300 lines as the norm and ≤ 400 enforced; functions ≤ 60 lines; both checked in CI.
- A separate dashboard repository (Vite + React + TypeScript) reaching the agent only through an
  OpenAPI-described API, with its TypeScript types generated from that spec.
- The API designed so the dashboard can later write (CRUD), not only read.
- Agent answer quality at least equal to the TypeScript agent, measured by the existing bench once
  every service is migrated (section 10).

**Non-goals**
- New product features during the rewrite. The CRUD dashboard features the owner plans come after
  the rewrite; this project only makes the API ready for them.
- Rewriting `devops-vm-agent` (Python, on the hosts), `devops-sample-apps`, the umbrella Helm chart's
  structure, or the GitOps repository's layout. They change only where an image name or a value must.
- Faster investigations. Measured on 2026-12-05 (one investigation of a Grafana crash-loop): 6.7 min
  end to end over 5 rounds, of which LLM responses took 15 s – 2 min each, MCP tools 0.5–0.9 s (in
  parallel) and the agent's own code about 1 s per round. More than 97 % of an investigation is
  waiting for the model; Go does not change that. "Code performance" here means lower memory and CPU
  per service and no event-loop stalls, not shorter investigations.
- Large memory savings. Measured the same day: agent 94 Mi, mcp-server 94 Mi, CPU 17–27 m. Go should
  bring each to roughly 30–40 Mi; the cluster's real memory pressure is master1 (k3s server, 74 %)
  and the monitoring/Longhorn stack, which this project does not touch.

**Anti-goals** (would make it a failure even if it runs)
- A port that keeps the current structure: 1,000-line Go files, a `utils` dumping ground, or one
  `service` package holding thirty unrelated files.
- Lower RCA quality than the TypeScript agent: a guard dropped or weakened in translation, so the
  model's fabrications, echoed JSON or empty-log blind spots reach Slack again.
- A contract that is still only prose: a message shape, tool response field or hint sentence that
  two binaries must agree on but no compiler or test checks.
- `map[string]any` replacing `Record<string, unknown>` one for one. Tool results get structs.

## 3. Constraints

- **Hardware.** k3s on three Raspberry Pis (master1 1.8 GB, worker1 4 GB, worker2 8 GB), arm64, plus
  amd64 in the past; images stay multi-arch (`linux/amd64,linux/arm64`, as CI builds them today).
- **Environment.** Development cluster: downtime is acceptable and the TypeScript repositories are
  frozen (bug fixes only) for the duration (owner, 2026-12-05). No side-by-side running is required.
- **Contracts that stay byte-compatible**, because something outside this project depends on them:
  - The SQS LLM request/response (`{requestId, messages, tools, systemPrompt, traceId?}` →
    `{requestId, response | error}`, `traceparent`/`tracestate` message attributes): the external
    private-LLM worker ("agus") consumes the request queue from outside the cluster.
  - The vm-agent HTTP API (`/vm/heartbeat`, `/vm/actions/claim`, `/vm/actions/<id>/result`, Bearer
    tokens, versions 3–5 of the snapshot): the Python agent on every node calls it.
  - The Alertmanager webhook body and its bearer token; Slack's events and interactivity payloads.
  - The Postgres schema: the Go agent runs the existing `migrations/001…027` unchanged, so a database
    written by either implementation is readable by the other.
  - Every configuration variable name the umbrella chart and GitOps set today (`LLM_BACKEND_N_*`,
    `MCP_*`, `SQS_*`, `SLACK_*`, `DB_*`, `REDIS_*`, `VM_AGENT_TOKENS`, …) keeps its name and meaning,
    so the chart only swaps images.
- **Contracts that stay identical inside the monorepo**, listed in the workspace `CLAUDE.md` and now
  owned by `internal/contracts`: MCP tool names, arguments and response shapes; Loki's
  `{streams: [], noLogLines: true, verdict, note}`; `k8s_recommend_resources`'s `oom_killed` flag and
  `recommended.memoryLimit`; the exact `k8s_find_by_name` hint sentence the agent's injection filter
  exempts; the GitOps SQS ops (`dry_run`, `open_pr`, `history`, `revert_pr`, `locate`, the
  `incident.checks` block, `drift`); the MCP-over-SQS bridge (`list_tools`/`call_tool`, `deadline`,
  delete-before-run for write tools); the `cluster` label written into every PromQL/LogQL selector.
- **Identity.** AWS access stays IAM Roles Anywhere: the certificate in Secret `workload-tls`
  (CN `my-workload`, issued by `workload-ca-issuer`) through `aws_signing_helper` as a
  `credential_process`. No static keys.

## 4. Approaches considered

**Whole migration**
| | Trade-off | |
|---|---|---|
| A. Rewrite all three services in Go | Most uniform result; largest effort; needs a freeze | **chosen by the owner** |
| B. Go incrementally, mcp-server first, decide on the agent later | Lowest risk, learns Go on the small service first | not chosen |
| C. Stay in TypeScript, restructure | Fastest relief for the three complaints; not the stack the owner wants | not chosen |

The owner chose A. The order of work inside A (section 9) still starts with the mcp-server, which keeps
B's main benefit.

**Dashboard shape**
| | Trade-off | |
|---|---|---|
| 1. Node service reading Postgres itself | SQL moves over nearly as is; the schema becomes a contract between two languages, and every CRUD rule is written twice | not chosen |
| 2. React SPA, all data through the Go agent's API | One owner of the data and its rules; the agent grows an API | **chosen** (the owner's planned CRUD makes this decisive) |

**Backend repositories**
| | Trade-off | |
|---|---|---|
| Monorepo, one Go module | A contract change breaks the other side's build at once | **chosen by the owner** |
| Three repos + a published contracts module | Harder boundaries; each contract change is a release and three bumps | not chosen |

**Package layout**
| | Trade-off | |
|---|---|---|
| By domain, with handler/service/repository inside a domain | One folder per feature; compiler-enforced boundaries; non-CRUD code (the LLM loop, guards) gets its own packages | **chosen** |
| By layer at the top (`internal/handler`, `internal/service`, …) | Most familiar from tutorials; one feature spread over 4–5 folders, ~30 unrelated files in `service/` | not chosen |

Note: the "standard Go project layout" (`golang-standards/project-layout`) is a community repository
and says itself that it is not an official standard. The official guidance
(go.dev/doc/modules/layout) asks only for `cmd/` per binary and `internal/` for private code; this
design follows it and adds `pkg/` for shared helpers, as the owner expects.

## 5. Decisions

**Made by the owner**
- All three backend services in Go; dashboard stays Node + React, in its own repository.
- The dashboard will become a CRUD application later.
- One Go monorepo.
- TypeScript repositories frozen; downtime acceptable.
- Layout by domain; short files matter more than folder count.
- The bench runs once, after every service is migrated — not as a gate on each phase.
- The dashboard is published through the Ingress, and signs people in with Nightjar's own
  user/member login, a later feature with its own design (section 8).

**Made in this design** (the owner may overturn any)
- Product name **Nightjar** (owner, 2026-12-05). Repositories `nightjar` (Go, module
  `github.com/nvlannasik/nightjar`) and `nightjar-dashboard` (React); images
  `nvlannasik/nightjar-agent`, `nvlannasik/nightjar-mcp`, `nvlannasik/nightjar-worker`,
  `nvlannasik/nightjar-dashboard`; the Slack app is named Nightjar with the brand's app icon.
  GitOps changes each component's image repository once, at its cutover.
- The stack in section 7; standard library first (`net/http`, `log/slog`, `testing`), configuration
  from environment variables without a framework.
- Until the user/member login exists, no Ingress is created for the dashboard or the API: both are
  reached by port-forward, as the dashboard is today, so an API that can write is never public without
  a login in front of it.

## 6. Architecture

```
            Alertmanager ──webhook──▶ ┌──────────────────────┐ ◀── Slack (socket mode)
   vm-agent (Python) ──/vm/*────────▶ │      cmd/agent       │ ──▶ Postgres (CNPG), Valkey
   dashboard (React) ──/api/*───────▶ │                      │ ──▶ LLM backends (direct / via SQS)
                                      └──────────┬───────────┘
                                   MCP (HTTP, or SQS bridge per cluster)
                                      ┌──────────▼───────────┐
                                      │    cmd/mcp-server    │ ──▶ Kubernetes, Prometheus, Loki,
                                      └──────────────────────┘     Alertmanager, Jaeger, Flux
           SQS (llm, gitops)          ┌──────────────────────┐
   agent ◀──────────────────────────▶ │      cmd/worker      │ ──▶ private LLM, GitHub Enterprise
                                      └──────────────────────┘
```

Three binaries from one module, three images, deployed separately by the umbrella chart exactly as
today. `cmd/bench` is a fourth binary for the bench and replay tools; it is not deployed.

### 6.1 Repository layout (`nightjar`)

```
nightjar/
├── cmd/{agent,mcp-server,worker,bench}/main.go   # wiring only: config → dependencies → run
├── api/openapi.yaml                              # dashboard API contract
├── internal/
│   ├── contracts/                                # shapes that cross a process boundary
│   │   ├── sqsllm/  sqsgitops/  sqsmcp/  tools/  vmagent/
│   ├── agent/
│   │   ├── alerts/        # webhook intake, dedup, flap, recurrence, resolved, queue
│   │   ├── slack/         # bot, mention, command, thread, threadlock, allowlist
│   │   ├── investigation/ # loop/, subagent/, prompts/, skills/, context/, progress/
│   │   ├── guards/        # one file per guard (fabrication, grounding, injection, template_echo,
│   │   │                  #   scope, kind_gate, log_gap, no_evidence, confidence, rca_completeness, intent)
│   │   ├── remediation/   # handler, service, proposal, approval, executor, noop/oom/scale guards, repository, model
│   │   ├── gitops/        # client, preflight, locate, drift
│   │   ├── incidents/     # handler, service, reconcile, repository, model
│   │   ├── correlation/  postmortem/  feedback/  digest/  onboarding/  usage/  runbook/
│   │   └── vm/            # /vm/* handlers, heartbeat, actions, hostwatch, snapshot, history, repository
│   ├── mcpserver/
│   │   ├── server.go  registry.go  auth.go
│   │   ├── transport/     # http, sqs
│   │   └── tools/
│   │       ├── k8s/{list,describe,logs,inspect,capacity,write}/
│   │       └── prometheus/  loki/  alertmanager/  tracing/  flux/
│   └── worker/
│       ├── consumer.go  router.go
│       ├── llm/           # private-LLM bridge: anthropic, openai formats
│       └── gitops/        # GitHub Enterprise ops: dryrun, openpr, history, revert, locate
├── pkg/                   # shared helpers, no business rules
│   ├── config/ logger/ middleware/ response/
│   ├── llm/               # clients + router + message conversion (ONE copy; today it is in two repos)
│   ├── mcpclient/ db/ cache/ aws/ slackx/ telemetry/
├── migrations/            # 001…027 from devops-ai-agent, unchanged
├── queries/               # sqlc input
├── bench/cases/           # moved from devops-ai-agent/bench/cases
├── build/Dockerfile       # targets: agent | mcp-server | worker
├── .golangci.yml  sqlc.yaml  oapi-codegen.yaml  Makefile  go.mod
```

### 6.2 Rules the layout depends on

- **Import direction:** `cmd/*` → `internal/{agent,mcpserver,worker}` → `pkg/*` and
  `internal/contracts`. `internal/agent` never imports `internal/mcpserver` or `internal/worker`, and
  the reverse; `pkg/` never imports `internal/`. Checked by `depguard` in CI.
- **A domain owns its data.** Anything that changes incidents — an investigation, reconcile,
  postmortem, or a dashboard edit — goes through `incidents.Service`. Repositories are not called
  across domains.
- **CRUD domains** use `handler.go` / `service.go` / `repository.go` / `model.go` inside their folder.
  Non-CRUD domains (the loop, guards) have no artificial layers.
- **One responsibility per file**: one guard, one group of tools, one operation. When a domain
  outgrows ~8 files it gets sub-folders, as `investigation/` and `mcpserver/tools/k8s/` do.
- **No `utils` package.** A helper lives in the package that uses it, or in `pkg/` when two binaries
  need it.

### 6.3 Size limits (CI-enforced, `.golangci.yml`)

| Rule | Limit | Linter |
|---|---|---|
| File length | target ≤ 300 lines; fails above 400 | `revive` `file-length-limit` |
| Function length | ≤ 60 lines / 40 statements | `funlen` |
| Cognitive complexity | ≤ 20 | `gocognit` |
| Exempt | `_test.go`; generated code (`sqlc`, `oapi-codegen`) | |

## 7. Technology

| Concern | Choice |
|---|---|
| Language | Go, latest stable at the start; one `go.mod` |
| HTTP | `net/http` (method + path routing) |
| Logging | `log/slog` (JSON) |
| Config | environment variables, same names as today, parsed in `pkg/config` |
| Slack | `github.com/slack-go/slack` (socket mode, as today) |
| LLM | `anthropic-sdk-go`, `openai-go`; the SQS path for `private-llm` backends |
| MCP | `github.com/modelcontextprotocol/go-sdk` (server and client) |
| Kubernetes | `k8s.io/client-go` |
| Prometheus / Loki / Jaeger / Alertmanager | `prometheus/client_golang/api` + plain HTTP clients with typed responses |
| Postgres | `jackc/pgx/v5` + `sqlc` for typed queries; existing SQL migrations, applied at start |
| Cache | `valkey-io/valkey-go` |
| AWS | `aws-sdk-go-v2` (SQS); credentials from `aws_signing_helper` (Roles Anywhere) |
| GitHub (worker) | `google/go-github` |
| Tracing | OpenTelemetry Go SDK, W3C propagation on HTTP and SQS attributes |
| Dashboard API | OpenAPI 3.1 spec-first: `oapi-codegen` (Go server interface), `openapi-typescript` (dashboard) |
| Tests | `testing` + table tests; `testcontainers-go` only where a real Postgres is needed |
| Lint | `golangci-lint` with the rules in 6.3 and `depguard` |

## 8. Dashboard (`nightjar-dashboard`)

- Vite + React + TypeScript. Node builds it; the image serves the static bundle.
- Pages at least those of today (`docs/DASHBOARD.md`): overview, incidents (list, detail,
  postmortem), postmortems, topology, cluster map, memory (alerts, threads), people, harness, bench,
  context, prompt.
- `src/api/` is generated from `nightjar`'s `api/openapi.yaml` at a pinned release tag
  (`scripts/gen-api.sh`); hand edits there are not allowed. A spec change shows every page it breaks
  at compile time.
- The agent serves `/api/*` on its existing dashboard port. Published, the Ingress routes `/` to the
  dashboard and `/api/` to the agent.
- **Sign-in is Nightjar's own user/member login** (owner, 2026-12-05), designed separately and built
  after this rewrite: accounts owned by a `users` domain in the agent (Postgres), hashed passwords,
  sessions, and roles that decide who may write. This design only leaves the seam: every `/api/*`
  route passes one auth middleware from the first commit, and every write records an acting user.
  The Ingress is created in the same release as the login, never before (section 5).
- Writes (CRUD) are out of scope now; the API is shaped for them: resources with stable IDs, `PATCH`
  with validation in the owning domain's service.

## 9. Order of work and cutover

Each phase ends with its service replacing the TypeScript one in the cluster (image swap in GitOps).
The TypeScript repositories stay frozen until phase 4 completes, then are archived.

| Phase | Delivers | Done when |
|---|---|---|
| 0. Foundation | monorepo, `pkg/*`, `internal/contracts` (all five), CI (lint, test, multi-arch build), Dockerfile targets | CI green; contract types reviewed against the TS sources |
| 1. mcp-server | every tool (67 today: 56 read, 11 write), HTTP + SQS transports, auth, write-tool gate | the TS agent works unchanged against the Go mcp-server; contract tests for the Loki empty answer, OOM recommendation and find-by-name hint pass |
| 2. worker | LLM bridge (both API formats), GitOps ops against GitHub Enterprise | SQS round trips with the TS agent; GitOps ops pass their tests (GitOps stays disabled in the cluster) |
| 3. agent | everything in `internal/agent`, the API in `api/openapi.yaml`, bench and replay | every replay case passes; Slack, Alertmanager, vm-agent and digest work in the cluster |
| 4. dashboard | `nightjar-dashboard`, umbrella chart component (no Ingress yet) | every page of today renders from the API over port-forward |
| 5. bench | the full bench on the Go stack | compared with the last TypeScript results in `bench/results/history.jsonl` (section 10) |

Phases 3 and 4 may overlap once the API spec is stable.

## 10. Quality gates

- **Tests port as behaviour.** Each of the agent's 194 test files is rewritten as Go table tests
  for the same cases, not translated line by line. A guard without its tests is not done.
- **Contract tests** in `internal/contracts`: a golden JSON per message/response shape, taken from
  the TypeScript implementation before the freeze; both sides must round-trip it.
- **Bench, once everything is migrated** (owner, 2026-12-05). No new TypeScript baseline is run;
  the reference is the TypeScript agent's last recorded results in `bench/results/history.jsonl`.
  The Go stack runs the full bench once after phase 4. A case that passed before and fails now gets
  a fix or a written reason. Backends may differ from the recorded run's; the comparison names them.
  During phases 1–4 the replay cases (offline, no LLM cost) are the behaviour check.
- **Resource report** at each cutover: memory and CPU per service from metrics-server, before and
  after. Informative, not a gate.

## 11. Deployment

- `build/Dockerfile` builds each binary for `linux/amd64` and `linux/arm64` on a distroless static
  base; the agent's image also carries `aws_signing_helper`.
- The umbrella chart (`devops-ai-helm-charts`) keeps its values and `_validate.tpl`; each component's image
  repository moves to its `nightjar-*` name at its cutover (section 5), and tags change per phase. The dashboard becomes a fourth component with its own Deployment and Service.
- GitOps (`gitops-devops-ai-manifest`) bumps chart and image versions per phase, as today.

## 11a. Carried over as-is, and what is not preserved

**Moves into `nightjar` unchanged** (content, not code to translate):
- `prompts/system.md` and `prompts/skills/*.md` — shipped as files in the image and read at start,
  as today (editable by replacing the file, not by rebuilding). The skill frontmatter format, the
  8000-char cap and every test that loads the shipped directory come with them.
- `migrations/001…027` (next file stays `028_*.sql`), `bench/cases/`, `replay/cases/`.
- `vm-agent/` (the Python host agent that lives inside `devops-ai-agent` today) moves to
  `nightjar/vm-agent/` untouched; `homelab-k8s` pins its commit from the new repository.
- `MEMORY_BANK.md`, `docs/`, and the per-repo `CLAUDE.md` "Gotchas": they record why each guard,
  gate and contract exists. Every gotcha is either kept as behaviour (with its test) or dropped with a
  written reason in the new repo's `MEMORY_BANK.md` — never lost silently.

**Not preserved across the cutover** (development cluster; owner accepts downtime):
- Valkey contents (conversation windows, thread skills, in-flight and resume entries, thread
  locks). Key names may stay the same, but a thread mid-conversation at cutover starts fresh.
- The current dashboard's shared-password login (`DASHBOARD_PASSWORD`): replaced by the user/member
  login when it ships; until then the new dashboard, like today's, is reached by port-forward.

## 12. Risks

| Risk | Mitigation |
|---|---|
| A guard's behaviour is lost in translation | behaviour tests per guard; replay cases per phase; the bench after migration |
| A silent contract changes | `internal/contracts` + golden tests; external contracts (vm-agent, LLM SQS) tested against captured payloads |
| MCP Go SDK gaps vs the TS SDK | phase 1 proves it first, on the smallest service |
| The rewrite stalls half done | phases each end with a working cluster; TS stays runnable until phase 4 |
| master1 instability during heavy rollouts | one service per cutover; no parallel installs |

## 13. Left to the implementer

- Exact package boundaries below the domain level, within the rules of 6.2 and 6.3.
- Names of API resources and endpoints in `api/openapi.yaml`, following today's dashboard pages.
- How golden contract payloads are captured from the TypeScript services.
- Choice of test helpers, mocks or fakes per package.
