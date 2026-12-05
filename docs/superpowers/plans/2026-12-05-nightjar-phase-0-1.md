# Nightjar phases 0–1 (foundation + MCP server in Go) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Create the `nightjar` Go monorepo with its shared foundation, then replace the TypeScript
`devops-mcp-server` in the cluster with a Go MCP server that the unchanged TypeScript agent cannot
tell apart from the old one.

**Architecture:** One Go module, `github.com/nvlannasik/nightjar`. Phase 0 builds `pkg/*` helpers,
the five `internal/contracts` packages, lint rules and CI. Phase 1 builds `internal/mcpserver`
(tool registry, invoke, HTTP/stdio/SQS transports, 67 tools) and `cmd/mcp-server`, proves parity
with the TypeScript server tool by tool, and swaps the image in GitOps. The spec's other `pkg/`
packages (`llm`, `mcpclient`, `db`, `cache`, `slackx`) are created by the worker and agent plans,
with their first user.

**Tech Stack:** Go 1.27, `net/http`, `log/slog`, `github.com/modelcontextprotocol/go-sdk` v1.9,
`k8s.io/client-go` v0.37, `github.com/aws/aws-sdk-go-v2` (SQS), OpenTelemetry Go v1.48,
`golangci-lint` v2.

**Spec:** `devops-ai-agent/docs/superpowers/specs/2026-12-05-go-rewrite-design.md` (approved
2026-12-05). The TypeScript source of truth for behaviour is `devops-mcp-server/src` at the commit
checked out on 2026-12-05; every "port" below means: same inputs, same outputs, same error text.

Later phases (worker, agent, dashboard, bench) get their own plans.

## Global Constraints

- Module `github.com/nvlannasik/nightjar`, `go 1.27` in `go.mod`, repository `nvlannasik/nightjar`.
- Layout and import direction (spec 6.1–6.2): `cmd/*` → `internal/{agent,mcpserver,worker}` →
  `pkg/*` and `internal/contracts`; `internal/mcpserver` never imports `internal/agent` or
  `internal/worker`; `pkg/` never imports `internal/`. Enforced by `depguard`.
- File length: target ≤ 300 lines, **fails above 400** (`revive` `file-length-limit`); functions
  ≤ 60 lines / 40 statements (`funlen`); cognitive complexity ≤ 20 (`gocognit`). `_test.go` and
  generated code are exempt. No `utils` package.
- Logging: `log/slog` JSON. Configuration: environment variables only, **the same names, defaults
  and meanings as the TypeScript server** (table in Task 2). No config framework.
- Tool contract with the agent, byte for byte:
  - names, descriptions and input schemas equal `internal/mcpserver/testdata/tools.json` (captured
    from TypeScript in Task 6);
  - a successful result is the JSON the TypeScript handler returned through `JSON.stringify`: same
    keys **in the same order**, `<`, `>`, `&` not escaped, a field TypeScript left `undefined` is
    absent, a field it set to `null` is `null`;
  - a failure is the text `Error: <message>` with `isError: true`.
- Write tools (11) are registered only when `MCP_ENABLE_WRITE_TOOLS=true`, exactly as today.
- Images are multi-arch (`linux/amd64,linux/arm64`); this phase publishes `nvlannasik/nightjar-mcp`.
- The TypeScript repositories are frozen (bug fixes only) from Task 1 on (owner, 2026-12-05).

## Review Focus

1. **JSON that looks the same but is not.** PromQL/LogQL in a result (`rate(x[5m]) > 0`, `a && b`)
   must come back unescaped, and object keys in the TypeScript order — the agent's
   `recommendationRows()` reads the array *after* the `recommendations` key. Pinned in Task 2
   (`response.Marshal`) and Task 17 (live parity).
2. **A credential inside a tool result** (a token in a ConfigMap value, a password in a log line)
   must come back redacted on every path, error text included, as `redactSecrets` did. Pinned in
   Task 6 (`TestInvokeRedactsResultAndError`).
3. **An oversized SQS answer** must shrink to fit 240 KiB *including* the JSON envelope, never cut
   inside a UTF-8 rune, and say how much it cut. Pinned in Task 8 (`TestFitResponse*`).
4. **A tool that hangs** must return `Error: …timed out…` after `UPSTREAM_TIMEOUT_SECONDS + 5 s`,
   and a write tool's SQS message must already be deleted so a redelivery never runs it twice.
   Pinned in Task 6 (`TestInvokeTimeout`) and Task 8 (`TestBridgeWriteToolDeletedBeforeRun`).
5. **One upstream down** (Prometheus unreachable at boot or later) must not stop the server or the
   Kubernetes tools. Pinned in Task 7 (`TestStartupProbeNeverFails`) and Task 9
   (`TestPrometheusToolErrorIsToolScoped`).

---

## File map

```
nightjar/
├── go.mod  Makefile  .golangci.yml  sqlc.yaml(later)  .github/workflows/ci.yml
├── build/Dockerfile                       # target mcp-server (agent, worker later)
├── docs/                                  # spec, this plan, brand (copied in Task 1)
├── cmd/mcp-server/main.go
├── pkg/
│   ├── config/env.go                      # String, Int, Bool, List
│   ├── logger/slog.go                     # New, WithCorrelationID, FromContext
│   ├── response/json.go                   # Marshal (no HTML escape, struct order)
│   ├── middleware/{requestid,logging,recover,auth}.go
│   ├── aws/sqs.go                         # client, ResolveQueueURL (create FIFO), attributes
│   └── telemetry/{otel,sqs}.go            # Init, InjectSQS, ExtractSQS
├── internal/contracts/{sqsmcp,sqsllm,sqsgitops,tools,vmagent}/
└── internal/mcpserver/
    ├── tool.go  registry.go  args.go  invoke.go  errors.go  redact.go  config.go
    ├── transport/{http,stdio,sqs,bridge}.go
    ├── testdata/{tools.json,parity_calls.json}
    ├── parity/parity_test.go              # build tag `parity`, live comparison
    └── tools/
        ├── prometheus/ loki/ alertmanager/ tracing/
        ├── k8s/{client,guardrails,schemas,provenance,podspec}.go
        ├── k8s/list/  k8s/describe/  k8s/logs/  k8s/inspect/  k8s/capacity/
        └── k8s/write/{workload,rollback,orphan,node,flux,shared}.go
```

---

## Phase 0 — Foundation

### Task 1: Toolchain and repository skeleton

**Files:**
- Create: `go.mod`, `Makefile`, `.golangci.yml`, `.github/workflows/ci.yml`, `build/Dockerfile`,
  `cmd/mcp-server/main.go` (prints version, exits 0), `docs/` (copies of the spec, this plan,
  `devops-ai-agent/docs/brand/nightjar/`), `README.md` (name, logo, layout, `make` targets).

**Interfaces:**
- Produces: `make lint`, `make test`, `make build` (builds every `cmd/*` for the host), and CI job
  names `lint`, `test`, `image` (image only on `main`).

- [ ] **Step 1: Install Go 1.27.4 and golangci-lint v2 for the user** (no sudo): Go's
  `linux-arm64` tarball into `~/.local/go`, `PATH` in `~/.profile`; then
  `go install github.com/golangci/golangci-lint/v2/cmd/golangci-lint@latest`.
  Run: `go version && golangci-lint version` — Expected: `go1.27.4 linux/arm64` and a v2 version.
  (Installing a toolchain is a host change: ask the owner before this step.)

- [ ] **Step 2: Create the GitHub repository** `nvlannasik/nightjar` with the same visibility as
  `nvlannasik/devops-ai-agent` (`gh repo view nvlannasik/devops-ai-agent --json visibility`),
  clone it beside the other repositories, `go mod init github.com/nvlannasik/nightjar`, set `go 1.27`.

- [ ] **Step 3: Write `.golangci.yml`** with `revive` `file-length-limit` (max 400, skip comments
  off, skip blank lines off), `funlen` (60 lines / 40 statements), `gocognit` (20), `depguard`
  rules for the import direction in Global Constraints, exclusions for `_test.go` and files with
  the `// Code generated` header.

- [ ] **Step 4: Prove the length rule fires.** Generate a 401-line Go file in `internal/lintprobe/`,
  run `make lint` — Expected: FAIL naming `file-length-limit`. Delete the file and directory;
  `make lint` — Expected: PASS.

- [ ] **Step 5: Write `build/Dockerfile`** — one builder stage (`golang:1.27`, `CGO_ENABLED=0`,
  `-trimpath -ldflags "-s -w -X main.version=$VERSION"`), `ARG TARGET` choosing `cmd/$TARGET`, a
  `gcr.io/distroless/static-debian12:nonroot` runtime. Run:
  `docker buildx build --platform linux/arm64 --build-arg TARGET=mcp-server -f build/Dockerfile .`
  — Expected: build succeeds (skip if Docker is not available locally; CI proves it in Step 6).

- [ ] **Step 6: Write `.github/workflows/ci.yml`**: `lint` and `test` on every push and PR;
  `image` on `main` builds `TARGET=mcp-server` for `linux/amd64,linux/arm64` and pushes
  `nvlannasik/nightjar-mcp:latest` and `:sha-<short>` with secrets `DOCKERHUB_USERNAME` /
  `DOCKERHUB_TOKEN` (same names as the TypeScript repos; the owner adds them to the new repository).

- [ ] **Step 7: Commit and push**; CI `lint` and `test` green.

```bash
git add -A && git commit -m "chore: nightjar module, lint limits, CI, Dockerfile" && git push -u origin main
```

### Task 2: Configuration, logging and JSON output

**Files:**
- Create: `pkg/config/env.go`, `pkg/logger/slog.go`, `pkg/response/json.go`, their `_test.go`.

**Interfaces:**
- Produces:
  - `config.String(key, def string) string` — unset or empty → `def`.
  - `config.Int(key string, def int) int` — unparsable → `def` and one `slog.Warn` naming the key.
  - `config.Bool(key string) bool` — true only for the exact string `"true"` (TS `=== "true"`).
  - `config.List(key string) []string` — comma split, trimmed, empties dropped.
  - `logger.New(level string) *slog.Logger` (JSON to stdout; `LOG_LEVEL` values
    `debug|info|warn|error`, default `info`); `logger.WithCorrelationID(ctx, id) context.Context`;
    `logger.FromContext(ctx) *slog.Logger` (adds `correlationId` when present).
  - `response.Marshal(v any) ([]byte, error)` — `json.Encoder` with `SetEscapeHTML(false)`, no
    trailing newline.

- [ ] **Step 1: Write the failing tests**

```go
func TestMarshalDoesNotEscapeHTML(t *testing.T) // Marshal(map[string]string{"q":"rate(x[5m]) > 0 && y < 1"}) == `{"q":"rate(x[5m]) > 0 && y < 1"}`
func TestMarshalKeepsStructFieldOrder(t *testing.T) // struct{Rec []int `json:"recommendations"`; Idle []int `json:"idleWorkloads"`} → `{"recommendations":[1],"idleWorkloads":[2]}`
func TestMarshalNoTrailingNewline(t *testing.T)
func TestBoolOnlyExactTrue(t *testing.T) // "true"→true; "TRUE","1","yes",""→false
func TestIntFallsBackOnGarbage(t *testing.T) // "abc"→def, "7"→7, unset→def
func TestListTrimsAndDropsEmpty(t *testing.T) // " a, ,b ,"→["a","b"]; unset→[] (len 0, not nil-vs-empty sensitive)
func TestLoggerAddsCorrelationID(t *testing.T) // FromContext(WithCorrelationID(ctx,"c1")).Info(...) JSON has "correlationId":"c1"
```

- [ ] **Step 2: Run** `go test ./pkg/...` — Expected: FAIL (undefined functions).
- [ ] **Step 3: Implement** the signatures above in the listed files.
- [ ] **Step 4: Run** `go test ./pkg/... && make lint` — Expected: PASS.
- [ ] **Step 5: Commit** `feat(pkg): env config, slog logger, unescaped ordered JSON`.

**The MCP server's environment** (`internal/mcpserver/config.go` reads these in Task 6; names and
defaults copied from `devops-mcp-server/src/config/index.ts` and the chart):

| Variable | Default | | Variable | Default |
|---|---|---|---|---|
| `TRANSPORT` | `stdio` | | `PROMETHEUS_URL` | `http://localhost:9090` |
| `PORT` | `3000` | | `PROMETHEUS_USERNAME` / `_PASSWORD` | unset |
| `UPSTREAM_TIMEOUT_SECONDS` | `30` | | `ALERTMANAGER_URL` | `http://localhost:9093` |
| `MCP_AUTH_TOKEN` | unset (no auth, warn) | | `ALERTMANAGER_USERNAME` / `_PASSWORD` | unset |
| `MCP_ENABLE_WRITE_TOOLS` | `false` | | `LOKI_URL` | `http://localhost:3100` |
| `ALLOWED_REMEDIATION_NAMESPACES` | empty (all blocked) | | `LOKI_USERNAME` / `_PASSWORD` | unset |
| `MAX_SCALE_DELTA` | `5` | | `TRACING_BACKEND` | `tempo` |
| `MIN_ORPHAN_AGE_DAYS` | `14` (warn every boot if < 14) | | `TRACING_URL` / `_USERNAME` / `_PASSWORD` | unset |
| `K8S_LIST_LIMIT` | `100` | | `AWS_REGION` | `ap-southeast-1` |
| `K8S_AUTH_MODE` | `kubeconfig` (`incluster`) | | `MCP_SQS_REQUEST_QUEUE` | empty (required for `sqs`) |
| `K8S_KUBECONFIG_PATH` | `~/.kube/config` | | `MCP_SQS_RESPONSE_QUEUE` | `devops-mcp-response.fifo` |
| `LOG_LEVEL` | `info` | | `MCP_SQS_CONCURRENCY` | `4` |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | unset (tracing off) | | `MCP_SQS_POLL_WAIT_SECONDS` | `20` |
| `OTEL_SERVICE_NAME`, `SERVICE_VERSION`, `DEPLOYMENT_ENV` | resource attributes | | `MCP_SQS_HEARTBEAT_FILE` | `/tmp/bridge-heartbeat` |

### Task 3: HTTP middleware

**Files:**
- Create: `pkg/middleware/requestid.go`, `logging.go`, `recover.go`, `auth.go`, `middleware_test.go`.

**Interfaces:**
- Consumes: `logger.WithCorrelationID`, `logger.FromContext` (Task 2).
- Produces: `RequestID(next http.Handler) http.Handler` (new UUID per request, stored with
  `logger.WithCorrelationID`); `Logging(next) http.Handler` (one `http` log line: method, path,
  status, duration ms, correlationId); `Recover(next) http.Handler` (panic → 500
  `{"error":"Internal server error"}`, logged with stack); `BearerAuth(token string) func(http.Handler) http.Handler`.

- [ ] **Step 1: Write the failing tests**

```go
func TestBearerAuthRejectsMissingAndWrong(t *testing.T) // no header, "Bearer x", "Basic …" → 401 body `{"error":"unauthorized"}`
func TestBearerAuthAcceptsExact(t *testing.T)          // "Bearer <token>" → next called
func TestBearerAuthComparesHashes(t *testing.T)        // tokens of different length still compared (no early length return): call with a 1-char and a 64-char token, both 401, no panic
func TestRecoverTurnsPanicInto500(t *testing.T)
func TestRequestIDReachesHandlerContext(t *testing.T)
```

- [ ] **Step 2: Run** `go test ./pkg/middleware/` — Expected: FAIL.
- [ ] **Step 3: Implement.** `BearerAuth` compares `sha256(provided)` with `sha256(token)` using
  `subtle.ConstantTimeCompare` (TS `timingSafeEqualStr`).
- [ ] **Step 4: Run** `go test ./pkg/middleware/ && make lint` — Expected: PASS.
- [ ] **Step 5: Commit** `feat(pkg): request id, logging, recover and bearer auth middleware`.

### Task 4: SQS client and OpenTelemetry

**Files:**
- Create: `pkg/aws/sqs.go`, `pkg/aws/sqs_test.go`, `pkg/telemetry/otel.go`, `pkg/telemetry/sqs.go`,
  `pkg/telemetry/telemetry_test.go`.

**Interfaces:**
- Produces:
  - `aws.SQSAPI` — the subset of `*sqs.Client` used (`GetQueueUrl`, `CreateQueue`,
    `ReceiveMessage`, `SendMessage`, `DeleteMessage`), so tests use a fake.
  - `aws.NewSQS(ctx, region string) (*sqs.Client, error)` — default credential chain (Roles
    Anywhere `credential_process` works unchanged).
  - `aws.ResolveQueueURL(ctx, c SQSAPI, name string) (string, error)` — on `QueueDoesNotExist`,
    creates it with `FifoQueue=true`, `ContentBasedDeduplication=false` and logs a warning.
  - `telemetry.Init(ctx, service string) (shutdown func(context.Context) error, err error)` — no-op
    when `OTEL_EXPORTER_OTLP_ENDPOINT` is unset; OTLP/HTTP exporter otherwise.
  - `telemetry.InjectSQS(ctx) map[string]sqstypes.MessageAttributeValue` (keys `traceparent`,
    `tracestate`; empty map when tracing is off) and
    `telemetry.ExtractSQS(ctx, map[string]sqstypes.MessageAttributeValue) context.Context`.

- [ ] **Step 1: Write the failing tests**

```go
func TestResolveQueueURLCreatesMissingFIFO(t *testing.T) // fake returns QueueDoesNotExist → CreateQueue called with FifoQueue "true", ContentBasedDeduplication "false"
func TestResolveQueueURLPassesOtherErrors(t *testing.T)
func TestInitWithoutEndpointIsNoop(t *testing.T)          // shutdown(ctx)==nil, InjectSQS(ctx) is empty
func TestSQSPropagationRoundTrip(t *testing.T)            // with a test TracerProvider: span ctx → InjectSQS → ExtractSQS → same trace id
func TestExtractWithoutAttributesStartsFresh(t *testing.T)
```

- [ ] **Step 2: Run** `go test ./pkg/aws/ ./pkg/telemetry/` — Expected: FAIL.
- [ ] **Step 3: Implement** the signatures above.
- [ ] **Step 4: Run** `go test ./pkg/... && make lint` — Expected: PASS.
- [ ] **Step 5: Commit** `feat(pkg): SQS client helpers and OpenTelemetry with SQS propagation`.

### Task 5: Cross-service contracts

**Files:**
- Create: `internal/contracts/{sqsmcp,sqsllm,sqsgitops,tools,vmagent}/*.go`, a `_test.go` per
  package and `testdata/*.json` goldens per package.

**Interfaces:**
- Produces (field order = TypeScript declaration order; JSON names exactly as below):
  - `sqsmcp.Request{RequestID string "requestId"; Op string "op"; Tool string "tool,omitempty";
    Args map[string]any "args,omitempty"; Deadline float64 "deadline"; TraceID string "traceId,omitempty"}`,
    `sqsmcp.OpListTools = "list_tools"`, `sqsmcp.OpCallTool = "call_tool"`,
    `sqsmcp.Parse(body string) (Request, string /*requestId, may be ""*/, error)` with the error
    texts of `parseBridgeRequest` (`body is not JSON`, `no requestId`, `bad op: <op>`,
    `bad deadline`, `call_tool needs a tool`, `args must be an object`, `bad traceId`);
    replies `sqsmcp.Reply{RequestID "requestId"; Response any "response,omitempty"; Error string "error,omitempty"}`,
    `sqsmcp.ToolList{Tools []ToolInfo "tools"}`, `sqsmcp.ToolInfo{Name; Description; InputSchema json.RawMessage}`,
    `sqsmcp.ToolResult{Content string "content"; IsError bool "isError"}`.
  - `sqsllm`: `Request`/`Response` mirroring `SQSRequest`/`SQSResponse`, `Message`, `ContentBlock`,
    `ToolDefinition`, `TokenUsage`, `LLMResponse` in `devops-ai-agent-worker/src/types.ts`.
  - `sqsgitops`: one request type with `Op` in `dry_run|open_pr|history|revert_pr|locate` and the
    reply shapes, mirroring `devops-ai-agent-worker/src/gitops/message.ts` (fields as the workspace
    `CLAUDE.md` "agent ↔ llm-worker (GitOps PR flow)" lists them, `incident.checks[].status` in
    `ok|warn|info|unknown`, refusal `drift{path,valuesKey,gitValue,clusterValue}`).
  - `vmagent`: `Heartbeat{Units, Version, Snapshot?, Cluster?, Node?, JournalUnits?}`, `Snapshot`,
    `ClaimedAction` (`restart` | `journal` with `lines`, `sinceMinutes?`), `ActionResult{Status
    succeeded|failed|refused, ExitCode, Active, Journal, Error?}` mirroring
    `devops-ai-agent/src/app/vm-routes.ts` and `devops-ai-agent/vm-agent/devops-vm-agent.py`.
  - `tools.LokiEmpty{Streams []struct{} "streams"; NoLogLines bool "noLogLines"; NamespacesWithLogs int
    "namespacesWithLogs"; Verdict string "verdict"; Note string "note"}` with verdicts
    `pipeline_silent|namespace_silent|no_match` (`devops-mcp-server/src/utils/loki/index.ts:24-75`);
    `tools.FindByNameHint` = the exact sentence
    `" This lookup says what the name IS, not whether it is unused: to judge a cleanup, run k8s_find_unused_resources — only an object it lists under orphanKeys can be offered for deletion."`;
    `tools.FlagOOMKilled = "oom_killed"`; `tools.Rightsizing` with `RecommendationsTotal`,
    `Recommendations`, `PotentialRequestSavings`, `IdleWorkloads` in the order of
    `devops-mcp-server/src/tools/capacity/rightsizing.ts:405-420`.

- [ ] **Step 1: Capture goldens from TypeScript.** For each package, save as
  `testdata/<name>.json` one real payload per message kind, taken from the TypeScript tests'
  fixtures (`devops-mcp-server/src/app/sqs-bridge.test.ts`, `devops-ai-agent-worker/src/message.test.ts`,
  `…/gitops/message.test.ts`, `devops-ai-agent/src/agent/vm/store.test.ts`,
  `devops-ai-agent/vm-agent/test_vm_agent.py`) — copied, not hand-written.
- [ ] **Step 2: Write the failing tests** — per package:

```go
func TestGoldenRoundTrip(t *testing.T) // for each testdata file: Unmarshal → response.Marshal → JSON-equal to the file AND same key order (compare with a key-order-preserving decoder)
func TestParseErrors(t *testing.T)     // sqsmcp only: one row per error text listed above, incl. requestId returned when present
```
- [ ] **Step 3: Run** `go test ./internal/contracts/...` — Expected: FAIL.
- [ ] **Step 4: Implement** the types and `sqsmcp.Parse`.
- [ ] **Step 5: Run** `go test ./internal/contracts/... && make lint` — Expected: PASS.
- [ ] **Step 6: Commit** `feat(contracts): sqsmcp, sqsllm, sqsgitops, tools and vmagent with TS goldens`.

---

## Phase 1 — MCP server

### Task 6: Tool registry, argument validation and invoke

**Files:**
- Create: `internal/mcpserver/{tool,registry,args,invoke,errors,redact,config}.go` + tests;
  `internal/mcpserver/testdata/tools.json`.

**Interfaces:**
- Consumes: `response.Marshal`, `logger.FromContext`, `config.*` (Task 2).
- Produces:
  - `type Tool struct { Name, Description string; InputSchema json.RawMessage; Write bool;
    Handle func(ctx context.Context, a Args) (any, error) }`
  - `type Args map[string]any` with `Str(k) string`, `Int(k) (int, bool)`, `Bool(k) (bool, bool)`,
    `Strings(k) []string`.
  - `ValidateArgs(schema json.RawMessage, raw json.RawMessage) (Args, error)` — the subset
    `jsonSchemaToZod` supports: `number`, `boolean`, `enum`, `array` of string/number (a string is
    coerced: `"a"`→`["a"]`, `""`→`[]`), everything else `string`; `required` enforced; error text
    `<path>: <reason>` joined by `; ` and returned as `Error: invalid arguments for <tool>: <text>`.
  - `type Registry` — `NewRegistry(writeEnabled bool, tools ...Tool) *Registry`, `List() []Tool`
    (declaration order, write tools dropped unless enabled), `Find(name string) (Tool, bool)`,
    `WriteNames() map[string]bool`.
  - `type Outcome struct { Text string; IsError bool }`;
    `Invoke(ctx context.Context, t Tool, raw json.RawMessage, timeout time.Duration) Outcome`.
  - `type UpstreamError`, `type ValidationError` (expected errors: logged without stack).
  - `Redact(v any) (out any, hits int)` and `RedactString(s string) string` — port of
    `devops-mcp-server/src/utils/redact/index.ts` with its patterns.
  - `type Config` + `LoadConfig() Config` reading the Task 2 table.

- [ ] **Step 1: Capture the golden tool list.** In `devops-mcp-server`, run the dump (write tools
  on) and save it as `internal/mcpserver/testdata/tools.json`:

```ts
// scripts/dump-tools.mts — run with: node --import tsx scripts/dump-tools.mts > tools.json
process.env.MCP_ENABLE_WRITE_TOOLS = "true";
const { default: tools } = await import(process.cwd() + "/src/tools/index.ts");
const { default: writeTools } = await import(process.cwd() + "/src/tools/kubernetes/write.ts");
const w = new Set(writeTools.map((t: any) => t.name));
console.log(JSON.stringify(tools.map((t: any) => ({ name: t.name, write: w.has(t.name),
  description: t.description, inputSchema: t.inputSchema })), null, 1));
```
  Expected: 67 entries, 11 with `"write": true`.

- [ ] **Step 2: Write the failing tests**

```go
func TestValidateArgsCoercesStringToArray(t *testing.T)   // schema {labels:{type:array,items:{type:string}}}: "a"→["a"], ""→[]
func TestValidateArgsRejectsWrongTypes(t *testing.T)      // number given "5" → error text contains "invalid arguments for t"
func TestValidateArgsEnforcesRequiredAndEnum(t *testing.T)
func TestRegistryHidesWriteToolsUnlessEnabled(t *testing.T)
func TestInvokeReturnsMarshalledResult(t *testing.T)      // handler returns struct → Text is response.Marshal output, IsError false
func TestInvokeErrorText(t *testing.T)                    // handler error "boom" → Text "Error: boom", IsError true
func TestInvokeRedactsResultAndError(t *testing.T)        // a result field "password=hunter2xyz" and an error message with a bearer token both come back redacted (cases from utils/redact/index.test.ts)
func TestInvokeTimeout(t *testing.T)                      // handler blocks; timeout 50ms → Text contains "timed out", returns within 200ms
func TestRedactPortedCases(t *testing.T)                  // every case of devops-mcp-server/src/utils/redact/index.test.ts, one table row each
func TestGoldenSchemasOfRegisteredTools(t *testing.T)     // every tool in the full registry has name/description/schema byte-equal to its testdata/tools.json entry, and Write equals "write" (grows as tools land; Task 17 requires all 67)
```
- [ ] **Step 3: Run** `go test ./internal/mcpserver/` — Expected: FAIL.
- [ ] **Step 4: Implement** the signatures above. `Invoke` timeout is
  `UPSTREAM_TIMEOUT_SECONDS + 5 s` when called from the transports.
- [ ] **Step 5: Run** `go test ./internal/mcpserver/ && make lint` — Expected: PASS.
- [ ] **Step 6: Commit** `feat(mcpserver): tool registry, schema validation, invoke with timeout and redaction`.

### Task 7: HTTP and stdio transports, `cmd/mcp-server`

**Files:**
- Create: `internal/mcpserver/transport/{http,stdio,probe}.go` + tests; `cmd/mcp-server/main.go`.

**Interfaces:**
- Consumes: `Registry`, `Invoke` (Task 6); `middleware.*` (Task 3); `telemetry.Init` (Task 4).
- Produces: `transport.NewMCPServer(reg *Registry, timeout time.Duration) *mcp.Server` (registers
  every tool with the go-sdk's low-level `AddTool` and the golden raw schema — never schema
  inference from a Go type); `transport.HTTPHandler(reg, cfg) http.Handler` serving `POST /mcp`
  (stateless streamable HTTP, a new server per request as TS does). Tool packages import
  `internal/mcpserver` for `Tool`; `internal/mcpserver` never imports them — `cmd/mcp-server/main.go`
  builds the registry from `k8s`/`prometheus`/`alertmanager`/`loki`/`tracing`/`capacity`/`write`
  in the order of `testdata/tools.json` and `GET /health` →
  `{"status":"ok","tools":<n>}`; `transport.ServeStdio(ctx, reg, timeout) error`;
  `transport.ProbeUpstreams(ctx, cfg)` (logs reachable/UNREACHABLE per upstream, never errors).

- [ ] **Step 1: Write the failing tests**

```go
func TestHTTPListToolsMatchesRegistry(t *testing.T)   // go-sdk client over httptest: ListTools returns the registry's names, descriptions and schemas byte-equal, compared by name (the SDK may sort; the SQS bridge keeps golden order)
func TestHTTPCallToolTextAndIsError(t *testing.T)     // ok tool → one text content = Outcome.Text; failing tool → isError true
func TestHTTPAuth(t *testing.T)                       // MCP_AUTH_TOKEN set: /mcp without bearer → 401; /health open
func TestHealthCountsTools(t *testing.T)
func TestStartupProbeNeverFails(t *testing.T)         // unreachable PROMETHEUS_URL → ProbeUpstreams returns, logs "UNREACHABLE"
func TestInClusterRefusesStdio(t *testing.T)          // KUBERNETES_SERVICE_HOST set + TRANSPORT=stdio → run() returns an error (TS exits 1)
```
- [ ] **Step 2: Run** `go test ./internal/mcpserver/transport/` — Expected: FAIL.
- [ ] **Step 3: Implement**; `main.go` reads `TRANSPORT` (`stdio|http|sqs`), logs the write-tools
  warning lines of `devops-mcp-server/src/app/index.ts:33-56` verbatim (allowed namespaces, lowered
  orphan floor), skips the probe for `sqs`, and shuts down on SIGTERM (drain HTTP, abort bridge).
- [ ] **Step 4: Run** `go test ./... && make lint` — Expected: PASS.
- [ ] **Step 5: Commit** `feat(mcpserver): HTTP and stdio transports, health, startup probe, main`.

### Task 8: SQS bridge transport

**Files:**
- Create: `internal/mcpserver/transport/{bridge,sqs}.go` + `bridge_test.go`, `sqs_test.go`.

**Interfaces:**
- Consumes: `sqsmcp.*` (Task 5), `aws.SQSAPI`, `aws.ResolveQueueURL`, `telemetry.ExtractSQS` (Task 4),
  `Registry`, `Invoke` (Task 6).
- Produces: constants `ClockSkew = 2 * time.Second`, `MaxResponseBytes = 240 * 1024`;
  `FitResponse(requestID, content string, isError bool) (body string, truncatedFrom int)`;
  `HandleMessage(ctx, body string, d BridgeDeps) error` with
  `BridgeDeps{Registry; Invoke func(...) Outcome; Reply func(ctx, requestID, body string) error;
  Remove func(ctx) error; Now func() time.Time}`; `RunBridge(ctx, cfg, sqs aws.SQSAPI) error`
  (poll loop: up to `MCP_SQS_CONCURRENCY` in flight, `MaxNumberOfMessages` ≤ 10, wait
  `MCP_SQS_POLL_WAIT_SECONDS`, visibility = ceil(tool timeout) + 30 s, heartbeat file written every
  loop, poll error → retry in 5 s, drain in-flight on cancel).

- [ ] **Step 1: Write the failing tests** — port every case of
  `devops-mcp-server/src/app/sqs-bridge.test.ts` and `sqs-loop.test.ts`, plus:

```go
func TestBridgeExpiredAnsweredNotRun(t *testing.T)         // now > deadline+2s → reply {"requestId":…,"error":"expired"}, removed, Invoke never called
func TestBridgeListTools(t *testing.T)                      // reply {"requestId":…,"response":{"tools":[{name,description,inputSchema}…]}}
func TestBridgeUnknownTool(t *testing.T)                    // error "unknown tool: x"
func TestBridgeWriteToolDeletedBeforeRun(t *testing.T)      // call order: Remove, Invoke, Reply
func TestBridgeReadToolDeletedAfterReply(t *testing.T)      // call order: Invoke, Reply, Remove
func TestFitResponseFitsEnvelope(t *testing.T)              // 1 MiB content → len(body) ≤ 245760 and body ends content with "[truncated by the bridge: N of 1048576 bytes]"
func TestFitResponseNeverSplitsRune(t *testing.T)           // content of 4-byte emoji → body is valid UTF-8
func TestBridgeUnusableRequestRepliesWhenIDKnown(t *testing.T) // bad op with requestId → error reply + remove; no requestId → remove only
```
- [ ] **Step 2: Run** `go test ./internal/mcpserver/transport/` — Expected: FAIL.
- [ ] **Step 3: Implement.** `FitResponse` shrinks the content by 20 % steps (TS loop) cutting on a
  rune boundary, marker text exactly `\n[truncated by the bridge: <kept> of <total> bytes]`.
- [ ] **Step 4: Run** `go test ./... && make lint` — Expected: PASS.
- [ ] **Step 5: Commit** `feat(mcpserver): SQS bridge transport`.

### Task 9: Prometheus, Alertmanager and tracing tools

**Files:**
- Create: `internal/mcpserver/tools/prometheus/{client,tools,empty}.go`,
  `…/alertmanager/{client,tools}.go`, `…/tracing/{client,adapters,tools}.go` + tests.

**Interfaces:**
- Consumes: `Tool`, `Args`, `UpstreamError` (Task 6).
- Produces: `prometheus.Tools(cfg mcpserver.Config, hc *http.Client) []mcpserver.Tool` (6:
  `prometheus_query`, `prometheus_query_range`, `prometheus_get_targets`, `prometheus_get_rules`,
  `prometheus_get_metadata`, `prometheus_list_metric_names`),
  `alertmanager.Tools(...)` (1), `tracing.Tools(...)` (3); each upstream with basic auth when its
  `_USERNAME` is set and `UPSTREAM_TIMEOUT_SECONDS`.

- [ ] **Step 1: Write the failing tests** — port `utils/prometheus/index.test.ts`,
  `tools/alertmanager/handlers.test.ts`, `tools/tracing/adapters.test.ts` case for case, plus:

```go
func TestPrometheusToolErrorIsToolScoped(t *testing.T) // httptest server returns 502 → tool returns UpstreamError; a second registry tool (fake k8s) still succeeds
func TestEmptyVectorNoteIsAdditive(t *testing.T)       // empty result keeps resultType/result and adds the TS note fields, in TS order
```
- [ ] **Step 2: Run** `go test ./internal/mcpserver/tools/...` — Expected: FAIL.
- [ ] **Step 3: Implement** from `devops-mcp-server/src/tools/{prometheus,alertmanager,tracing}` and
  `src/utils/prometheus`; result structs follow the TS return literals' key order.
- [ ] **Step 4: Run** `go test ./... && make lint` — Expected: PASS (golden schema test covers the new tools).
- [ ] **Step 5: Commit** `feat(mcpserver): prometheus, alertmanager and tracing tools`.

### Task 10: Loki tools and the empty-answer contract

**Files:**
- Create: `internal/mcpserver/tools/loki/{client,tools,empty}.go` + tests.

**Interfaces:**
- Consumes: `tools.LokiEmpty` (Task 5).
- Produces: `loki.Tools(cfg, hc) []mcpserver.Tool` (6: `loki_query`, `loki_query_range`,
  `loki_get_labels`, `loki_get_label_values`, `loki_get_streams`, `loki_get_stats`).

- [ ] **Step 1: Write the failing tests** — port `utils/loki/index.test.ts`, plus:

```go
func TestEmptyLokiAnswerCarriesMarker(t *testing.T) // no streams → JSON contains `"noLogLines":true`, verdict one of the three, longer than the agent's LOG_RESULT_MIN_CHARS (devops-ai-agent constant)
func TestEmptyLokiVerdicts(t *testing.T)            // pipeline_silent / namespace_silent / no_match chosen as utils/loki decides
```
- [ ] **Step 2–4: Run → implement from `src/tools/loki` + `src/utils/loki` → run** `go test ./... && make lint` — PASS.
- [ ] **Step 5: Commit** `feat(mcpserver): loki tools with the noLogLines contract`.

### Task 11: Kubernetes client, guardrails and list tools

**Files:**
- Create: `internal/mcpserver/tools/k8s/{client,guardrails,schemas,provenance,podspec}.go`,
  `internal/mcpserver/tools/k8s/list/*.go` (one file per resource family) + tests.

**Interfaces:**
- Produces: `k8s.NewClients(cfg) (*Clients, error)` (`kubernetes.Interface`, `dynamic.Interface`,
  discovery; `K8S_AUTH_MODE` `incluster|kubeconfig`); `k8s.Guard` with
  `AllowedNamespace(ns string) error` (allowlist from `ALLOWED_REMEDIATION_NAMESPACES`) and the
  list cap `K8S_LIST_LIMIT` with the TS truncation note; `list.Tools(c *k8s.Clients, cfg) []mcpserver.Tool`
  for: `k8s_list_namespaces`, `_nodes`, `_deployments`, `_statefulsets`, `_daemonsets`,
  `_replicasets`, `_pvs`, `_storageclasses`, `_network_policies`, `_pdbs`, `_jobs`, `_cronjobs`,
  `_services`, `_ingresses`, `_hpas`, `_pvcs`, `_resource_quotas`, `_service_accounts`,
  `_configmaps`, `_secrets` (names and keys only, never values), `k8s_get_endpoints`,
  `k8s_list_api_resources`, `k8s_get_resource`.

- [ ] **Step 1: Write the failing tests** — port `tools/kubernetes/guardrails.test.ts` and
  `schemas.test.ts`; per list tool one table row against `k8s.io/client-go/kubernetes/fake`:

```go
func TestListToolsShape(t *testing.T)        // seeded fake objects → result keys/order as the TS handler literal
func TestListCapNote(t *testing.T)           // K8S_LIST_LIMIT=2 with 3 objects → 2 items + the TS truncation note
func TestListSecretsNeverReturnsValues(t *testing.T)
```
- [ ] **Step 2–4: Run → implement from `src/tools/kubernetes/{client,guardrails,schemas,provenance,podspec}.ts`
  and `handlers/{namespaces,nodes,workloads,storage,networking,policy,batch,quotas,serviceaccounts,configs,autoscaling,rbac}.ts`
  → run** `go test ./... && make lint` — PASS.
- [ ] **Step 5: Commit** `feat(mcpserver): kubernetes client, guardrails and list tools`.

### Task 12: Kubernetes diagnostic tools

**Files:**
- Create: `internal/mcpserver/tools/k8s/describe/{pod,node}.go`, `…/logs/{logs,selector}.go`,
  `…/inspect/{events,rollout,pods,sapermissions}.go` + tests.

**Interfaces:**
- Produces: tools `k8s_list_pods` (with `selectorMissNote`), `k8s_get_pod_logs` (`pickContainer`),
  `k8s_describe_pod`, `k8s_describe_node`, `k8s_list_events`, `k8s_get_rollout_status`,
  `k8s_get_sa_permissions`.

- [ ] **Step 1: Write the failing tests** — port `handlers/{pods,describe,rollout,nodes}.test.ts`
  case for case (fixtures copied, assertions as Go `regexp`/equality).
- [ ] **Step 2–4: Run → implement from the matching TS handlers → run** `go test ./... && make lint` — PASS.
- [ ] **Step 5: Commit** `feat(mcpserver): kubernetes pod, node, log, event and rollout tools`.

### Task 13: Kubernetes analysis tools

**Files:**
- Create: `internal/mcpserver/tools/k8s/inspect/{health,inventory,correlate,changes,find,crds,dependencyhosts}.go` + tests.

**Interfaces:**
- Consumes: `tools.FindByNameHint` (Task 5).
- Produces: `k8s_cluster_health`, `k8s_cluster_inventory`, `k8s_correlate_pods`,
  `k8s_change_timeline`, `k8s_find_by_name`, `k8s_list_crds`, `k8s_get_custom_resources`
  (rows carry `since` and `suspended`).

- [ ] **Step 1: Write the failing tests** — port `handlers/{health,inventory,correlate,changes,changes-handler,find,crds,dependency-hosts}.test.ts`, plus:

```go
func TestFindByNameEndsWithServerHint(t *testing.T) // ≥1 match → note ends with tools.FindByNameHint exactly; 0 matches → no hint
```
- [ ] **Step 2–4: Run → implement → run** `go test ./... && make lint` — PASS.
- [ ] **Step 5: Commit** `feat(mcpserver): kubernetes health, inventory, correlation, timeline and lookup tools`.

### Task 14: Capacity tools

**Files:**
- Create: `internal/mcpserver/tools/k8s/capacity/{rightsizing,oom,unused,nodepods,quantity}.go` + tests.

**Interfaces:**
- Consumes: `tools.Rightsizing`, `tools.FlagOOMKilled` (Task 5); the Prometheus client (Task 9).
- Produces: `k8s_recommend_resources`, `k8s_find_unused_resources`, `k8s_node_pods`.

- [ ] **Step 1: Write the failing tests** — port `capacity/{rightsizing,unused,node-pods}.test.ts`, plus:

```go
func TestOOMKilledSizedFromLimit(t *testing.T)       // container killed at 128Mi limit, peak 120Mi → flags contain "oom_killed", recommended.memoryLimit = fmtMem(max(peak*1.5, limit*1.2, limit+100Mi))
func TestRightsizingKeyOrder(t *testing.T)           // marshalled output has "recommendations" before "idleWorkloads" (agent's recommendationRows())
```
- [ ] **Step 2–4: Run → implement from `src/tools/capacity` → run** `go test ./... && make lint` — PASS.
- [ ] **Step 5: Commit** `feat(mcpserver): rightsizing, unused-resource and node-pods tools`.

### Task 15: Write tools — workloads, rollback, Flux

**Files:**
- Create: `internal/mcpserver/tools/k8s/write/{shared,workload,scale,rollback,flux}.go` + tests.

**Interfaces:**
- Consumes: `k8s.Guard` (Task 11).
- Produces (all `Write: true`): `k8s_rollout_restart`, `k8s_set_image`, `k8s_set_resources`,
  `k8s_scale` (`MAX_SCALE_DELTA`; `replicas: 0` only with `quarantine: true` —
  `assertScaleAllowed`), `k8s_delete_pod`, `k8s_rollout_undo` (JSON patch `test`s the revision
  annotation before replacing the template), `flux_reconcile`. Every tool honours `dryRun` as TS does.

- [ ] **Step 1: Write the failing tests** — port the workload/rollback/flux cases of
  `handlers/remediation.test.ts` and `guardrails.test.ts`, plus:

```go
func TestWriteToolsRefuseOutsideAllowlist(t *testing.T) // namespace not in ALLOWED_REMEDIATION_NAMESPACES → error, fake clientset untouched
func TestScaleToZeroNeedsQuarantine(t *testing.T)
func TestRolloutUndoPatchTestsRevision(t *testing.T)    // patch contains {"op":"test","path":"/metadata/annotations/deployment.kubernetes.io~1revision","value":"<from>"}
func TestDryRunChangesNothing(t *testing.T)            // every write tool with dryRun:true → no update action recorded by the fake
```
- [ ] **Step 2–4: Run → implement from `handlers/remediation/{shared,workload,rollback,flux}.ts` and
  `tools/kubernetes/write.ts` → run** `go test ./... && make lint` — PASS.
- [ ] **Step 5: Commit** `feat(mcpserver): workload, rollback and flux write tools`.

### Task 16: Write tools — orphan delete and node operations

**Files:**
- Create: `internal/mcpserver/tools/k8s/write/{orphan,backup,node,drain}.go` + tests.

**Interfaces:**
- Produces: `k8s_delete_orphan` (live re-read; refuses on provenance, ownership, replicas and an
  age under `MIN_ORPHAN_AGE_DAYS`; returns the captured manifest as the backup),
  `k8s_cordon`, `k8s_uncordon`, `k8s_drain` (refuse the control plane and the last schedulable
  node; keep local-volume-pinned pods; refuse when requests do not fit elsewhere — all before
  cordoning; result lists `pinned`).

- [ ] **Step 1: Write the failing tests** — port the orphan cases of `handlers/remediation.test.ts`
  and all of `handlers/node-ops.test.ts`, plus:

```go
func TestDrainRefusesBeforeCordon(t *testing.T) // requests don't fit → error, and the fake recorded no node update
func TestOrphanBackupIsWholeManifest(t *testing.T)
```
- [ ] **Step 2–4: Run → implement from `handlers/remediation/{orphan,node}.ts` → run** `go test ./... && make lint` — PASS.
- [ ] **Step 5: Commit** `feat(mcpserver): orphan delete and node operation write tools`.

### Task 17: Full parity, image and cutover

**Files:**
- Create: `internal/mcpserver/parity/parity_test.go` (build tag `parity`),
  `internal/mcpserver/testdata/parity_calls.json`.
- Modify: `gitops-devops-ai-manifest/apps/base/applications/devops-ai-stack/release.yaml`
  (`devops-mcp-server.image.repository`).

**Interfaces:**
- Consumes: everything above.

- [ ] **Step 1: Make the golden test strict** — `TestGoldenSchemasOfRegisteredTools` now also
  requires the registry (write tools enabled) to hold exactly the 67 golden names in golden order.
  Run `go test ./internal/mcpserver/` — Expected: PASS.

- [ ] **Step 2: Write the live parity test.** `parity_calls.json` lists one call per read tool (56)
  with arguments valid on the dev cluster (namespaces `monitoring`, `devops-tools`, `sample-apps`).
  `TestLiveParity` calls each on `$TS_MCP_URL` and `$GO_MCP_URL` (bearer `$MCP_AUTH_TOKEN`) and
  asserts, per call: same `isError`; for JSON results, the same ordered key paths and value types
  at every depth (values may differ — the cluster moves); for text results, the same first line.

- [ ] **Step 3: Run it** with the Go server running locally against the cluster
  (`TRANSPORT=http PORT=3300 K8S_AUTH_MODE=kubeconfig … go run ./cmd/mcp-server`) and the TS server
  port-forwarded:
  `go test -tags parity ./internal/mcpserver/parity -run TestLiveParity -v`
  — Expected: PASS for all 56; any failure is fixed in the owning task's package with a regression test.

- [ ] **Step 4: Publish the image** — push to `main`; CI `image` — Expected:
  `nvlannasik/nightjar-mcp:latest` for both architectures (`docker buildx imagetools inspect`).

- [ ] **Step 5: Cut over** — in GitOps change `devops-mcp-server.image.repository` to
  `nvlannasik/nightjar-mcp`, commit, push, reconcile.
  Verify: the pod is Ready; `GET /health` → `{"status":"ok","tools":67}` (write tools are on in dev);
  the TS agent's log shows `MCP client connected via http` and its next investigation runs tools
  without `Error:` results that the TS server did not produce; memory/CPU from `kubectl top`
  recorded before and after (resource report, informative).

- [ ] **Step 6: Commit** `test(mcpserver): strict golden and live parity` (nightjar) and
  `deploy: mcp-server from nightjar-mcp` (gitops); record the cutover and resource numbers in
  `docs/MEMORY_BANK.md` of `nightjar`.

Rollback for Step 5: set the repository back to `nvlannasik/devops-mcp-server` (the TS image is
still published) and reconcile.
