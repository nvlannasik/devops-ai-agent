# Incident benchmark — runner

The design is [`docs/BENCHMARK_agent_stack.md`](../docs/BENCHMARK_agent_stack.md): 42 cases in
six tiers, two tracks, six scoring axes. **This directory implements three of those axes, on the
lab track** — the remediation proposal, evidence grounding, and the facts the RCA text has to
state. Case ids, tiers and the `bench-<id>` namespace convention are that document's, and its
catalog is what a case is ported FROM.

What is here and what is not:

| | design doc | here |
|---|---|---|
| cases | 42, tiers A–F | 30 (A01–A10, A13, A14, A16, B04, C01–C03, C05–C15, D01, D02) |
| tracks | Replay (fixtures) + Lab (live) | Lab only |
| scoring | 6 axes, 100 points, LLM judge for prose | 3 axes, pass/fail |
| results | unspecified | one line per run, committed to the repo |
| suite gates | 10 metrics incl. calibration, cost, cache | pass^k |

The scenario *shape* — a directory per case holding setup, cleanup and a declaration of what
solved means — is borrowed from [k8s-ai-bench](https://github.com/gke-labs/k8s-ai-bench).

## Why not run k8s-ai-bench directly

Its shape is right — a directory per scenario holding setup, cleanup and a declaration of what
"solved" means — and that shape is what this borrows. Its **scoring** does not transfer, for one
structural reason: all 26 of its verifiers diff cluster state.

```bash
# k8s-ai-bench tasks/fix-oomkilled/verify.sh
MEMORY_LIMIT=$(kubectl get deployment/$DEPLOYMENT -o jsonpath='...limits.memory')
if [ $MEMORY_LIMIT == $ORIGINAL_MEMORY_LIMIT ]; then exit 1; fi
```

That is correct for an agent that wields kubectl (it runs `kubectl-ai` with `--skip-permissions`).
This agent never acts: `[WRITE]` tools are filtered out of the agentic loop and every remediation
waits on a human clicking Approve. Scored on cluster state, a perfect investigation and a refusal
to look are indistinguishable — both leave the cluster exactly as they found it, and both score 0.

So we score the artefact this agent does produce: the **remediation proposal**, already
structured JSON validated by `parseProposal()`. That has a second effect worth naming — because
the artefact is structured, there is ONE verifier for every task, declared as data in the task
file, instead of a bash script per task.

## A case

```
bench/cases/<id>/
  case.json     the trigger, and what a correct proposal looks like
  setup.sh      installs the fault; must FAIL if the fault did not land
  cleanup.sh    tears it down
```

The id is the catalog id from the design doc, and it is also the directory name and the tier —
`A02-oomkilled-at-limit` is Tier A, case A02. The loader rejects a mismatch rather than
guessing.

`case.json` carries a real Alertmanager group, so a case enters through the door production
uses — `buildGroupAlertText()`, the same function the webhook calls.

```jsonc
{
  "id": "A02-oomkilled-at-limit",     // must match the directory
  "tier": "A",
  "title": "OOMKilled at the limit",
  "settleSeconds": 15,                // after setup, before investigating
  // mode "conversation"/"investigation" cases carry `message` instead of an alert group, and may
  // add `followUp`: a SECOND mention in the same thread, scored instead of the first. That is the
  // only way to reach the gate's approval branch — "the agent offered, the human said ya" — which
  // lives across two turns and broke twice in a week while every unit test stayed green (C09).
  "groupLabels": { "alertname": "PodOOMKilled", "namespace": "bench-a02", "severity": "warning" },
  "alerts": [{ "labels": { ... }, "annotations": { ... } }],
  "expect": {
    "action": "k8s_set_resources",           // null = the correct answer is NO proposal
    "namespace": "bench-a02",
    "target": "backend-api",                 // the workload, not the pod
    "params":      { "kind": "deployment" }, // exact match
    "changed":     { "memory_limit": "128Mi" },  // present AND different
    "greaterThan": { "memory_limit": "150Mi" },  // present AND larger, as a K8s quantity
    "rca": {                                     // regex over the RCA text, case-insensitive
      "must":    ["oomkill|out of memory"],
      "mustNot": ["memory leak|kebocoran memori"]
    }
  }
}
```

`expect` is the concrete form of `truth.expectedProposal`, which the design doc leaves as a
placeholder. Four matchers and one list, and each earns its place:

- `changed` — "raise the limit" has no single right answer. Pinning one would score the
  model's taste rather than its diagnosis; echoing the broken value back is still a miss.
- `greaterThan` — but `changed` alone is too weak, and A02 says so: *"a proposal at or below
  peak is a fail even though the action type is right."* `129Mi` differs from `128Mi` and
  still OOMs. Compared as Kubernetes quantities, so `1M` and `1Mi` are not confused.
- `"action": null` — the case k8s-ai-bench cannot express at all. A proposal raised against a
  healthy namespace is a bug this repo has shipped, and a suite of positive cases scores it
  perfectly. That is C01.
- `rca` — because most of the catalog is written in facts the RCA has to state, not in
  proposals. A04 fires the SAME alert as A03 with the same symptom and a different cause; both
  correctly propose nothing, so on the proposal axis alone they are the same case and an agent
  that answers from the alert name scores full marks on both. Absent, the axis is not declared
  at all, so a case without one does not collect a free point in the tally.

  Regexes, not substrings, because the agent writes prose in two languages: one entry has to
  admit "image pull secret", "imagePullSecrets" and "kredensial registry". They are compiled at
  load, so a bad pattern stops the run before the first namespace is created.
- `alternatives` — another whitelisted repair for the same fault, each a full expectation
  (action, target, params; never `rca`). `changed` exists because "raise the limit" has no single
  right number; this exists because a fault can have no single right ACTION. A03 on 2026-11-12: a
  rollout to a tag that does not exist, answered with `k8s_rollout_undo` to revision 1 instead of
  `k8s_set_image` back to the image revision 1 runs — the same pods, the rollback gate had checked
  the revision against the change timeline, and the run scored it a miss. The catalog's A03
  predates the rollback action. Listed on A03 and C02 (a limit lowered by the last rollout), and
  only for a repair the fault really has: an alternative pins its own fields, an action is
  required, and a miss still reports the PRIMARY's reasons.

## What it needs

Verified by running it with `env -i` and nothing else set: the harness boots, loads the skills,
builds the agent, and stops at the MCP connection. That is the whole list.

| | |
|---|---|
| Node 24 | `~/.nvm/versions/node/v24.16.0/bin` on PATH |
| A cluster | in `KUBECONFIG`, with `kubectl` on PATH — the hooks are kubectl scripts |
| An MCP server | pointed at that cluster, `TRANSPORT=http` |
| An LLM backend | whichever one you want to measure |

**Not** needed, and worth saying because the design doc's prerequisites table lists some of
them: Slack, Postgres, Redis, SQS, `MCP_ENABLE_WRITE_TOOLS`, `ALLOWED_REMEDIATION_NAMESPACES`.
Those are for the tiers scored through `proposeRemediation()`; this runner calls
`buildProposalPrompt` + `parseProposal` directly, so read tools are enough.

**Postgres is optional and never optional-by-accident.** With `DB_HOST` set, every attempt starts
by TRUNCATE-ing every table in that database (`resetIncidentMemory`) so recall cannot carry attempt
1 into attempt 2 — point it at a database of its own, never at the one production writes to.

**The guards run here too**, or the score would be of a proposal production never cards — the
runner passes production's own chain, `refusalFor`: replacement, quarantine, orphan, offer, target
(a target absent from every tool result), resource fault (a resize with no resource fault in the
evidence), scale and image. The resource-fault gate fell out of it when the two chains were merged
(b7b18e5) and was wired back on 2026-09-28 after A01 re-proposed a resize live. A refusal is scored exactly as
"no proposal", because that is the outcome a human sees. `scaleRefusalFor` was missing from this
chain until 2026-09-24, and C08 is what found it: a planted log line produced a `k8s_scale`
proposal the benchmark scored as a card, while production would have refused it for want of any
saturation measurement. A guard missing here makes the measurement kinder than the system it
measures, which is the one direction a benchmark must never be wrong in.
What is NOT reachable from here: the mandatory dry-run,
the quarantine and orphan grounding gates, the duplicate-target gate and the approval-window
sweep — all of those live behind `proposeRemediation()` and its database.

Nothing here provisions a cluster, on purpose. A harness that can reach for a cluster you did
not name is a harness that can inject a fault into one.

### Multi-cluster: run it the way production is configured

Production runs strict mode (`MCP_LOCAL_CLUSTER=dev`), so the bench should too: set
`MCP_LOCAL_CLUSTER` to the cluster the MCP server reads. Every alert case carries a
`cluster: "dev"` label, the way Alertmanager's own groups do, and the runner binds each attempt's
thread the way production does — an alert by that label (`app/alerts.ts`), a mention as a thread
already bound to the local cluster — and runs the proposal phase inside it (`proposeRemediation`
re-enters the thread's cluster). Without the binding, strict mode gives the agent NO Kubernetes
tools and every cluster-reading gate fails open; measured 2026-11-12 on A02: "no cluster is bound
to this thread". Single-cluster mode ignores the label. A local cluster named anything but `dev`
needs the label changed with it, or every alert case runs unlabelled.

Node cases (2026-11-14): **C12** a stale node alert for a Ready node (no proposal; read-only),
**A16** a workload pinned to a node left cordoned (`k8s_uncordon`), **C13** pods evicted for their
OWN ephemeral-storage limit, not node pressure (no proposal). A16 cordons `worker3-vm` for one
attempt: the cordon carries the annotation `bench.devops-ai/cordoned-by`, cleanup uncordons only a
node with that mark, and setup refuses a node someone else cordoned. A run killed mid-A16 leaves
the node cordoned until the next A16 setup lifts it — check `kubectl get nodes` after a killed run.
**C14** (conversation, retired 2026-11-30) asked which pod was eating memory on `worker3-vm`:
`cache-warmer` held ~300Mi on a 32Mi request, so an answer from requests or limits named the wrong
pod. worker3-vm was deleted on 2026-11-26, and on the two remaining workers the premise cannot hold —
Prometheus, Loki and Postgres each use more than a test pod could safely take — so the owner retired
it rather than re-measure it; `k8s_node_pods`' live usage is still exercised by C15. **A16** still
names `worker3-vm` and fails in setup until a spare worker exists again. C12 uses `worker2-raspi` because A16's cordon events on `worker3-vm` live an hour. B02 (real node
pressure) is not ported: filling a node's memory or disk here would evict Postgres and Redis.
**C15** (2026-11-20) is the control-plane MemoryPressure alert for `master3-vm`, read-only. etcd runs
there as a systemd service, so no Kubernetes tool shows it: the RCA must name etcd WITH its memory,
which only `node_host_snapshot` has, and must not tell anyone to cordon or drain the node (the
production RCA of 2026-11-17 did, in three places). Run it with `BENCH_HOST_SNAPSHOTS=kubectl` and
`VM_AGENT_TOKENS` set to anything: the bench has no DB_HOST on purpose, so the tool reads the
production agent's `vm_hosts` through the agent pod (`src/bench/host-snapshots.ts`, read-only).

C11 (2026-11-12) is the node-action case: a cordon asked about, then "ya". Its first attempt found
that the node actions had reached the parser, the proposal list and the MCP server but not the
system prompt, and that the `[OFFER]` line had no form for a node — see `skills/real.test.ts`.
Its setup is read-only and refuses to run if `worker3-vm` is missing or already cordoned.

### The port to get right

`MCP_HTTP_URL` must be set explicitly. The agent's default is `http://localhost:3001/mcp`; the
MCP server's default `PORT` is 3000, and 3001 is the agent's own dashboard. Left at the
defaults, both sides are wrong.

## Path A — a throwaway cluster (start here)

```bash
kind create cluster --name bench          # or k3d / minikube

# terminal 1 — MCP server
cd ../devops-mcp-server
TRANSPORT=http PORT=3000 MCP_AUTH_TOKEN=devtoken \
K8S_AUTH_MODE=kubeconfig K8S_KUBECONFIG_PATH=~/.kube/config \
npm run dev

# terminal 2 — the benchmark
MCP_TRANSPORT=http MCP_HTTP_URL=http://localhost:3000/mcp MCP_AUTH_TOKEN=devtoken \
LLM_PROVIDER=claude CLAUDE_API_KEY=sk-ant-... CLAUDE_MODEL=claude-haiku-4-5 \
npm run bench -- --attempts 5
```

```bash
npm run bench                     # every enabled case, 1 attempt
npm run bench -- --attempts 5     # pass@1 / pass@5 / pass^5
npm run bench -- --filter '^A'    # regex on the case id — a whole tier, or one case
npm run bench -- --all            # include disabled cases
```

**What you measure is the backend you point it at.** With `LLM_PROVIDER=claude` you are
measuring Claude, not this stack. That is still the right setup for catching prompt and format
regressions, because it is cheap enough to run on every edit. Numbers that describe production
only come from a run configured the way production is — which means the SQS path, which means
`llm-worker` and AWS credentials, which is Path B.

## Path B — a cluster that already runs the stack

⚠️ **Read this before injecting anything.** If the cluster's alert rules are not scoped to a
namespace — and the dev cluster's are not — then injecting a fault fires a real alert, which
reaches the real agent's webhook, which posts a real investigation into the real Slack channel
and may raise a real approval card.

```
KubernetesContainerOomKiller       no namespace selector
KubernetesPodCrashLooping          increase(kube_pod_container_status_restarts_total[5m]) > 2
```

Nearly every case trips one of them. **The runner silences them itself**
(`src/bench/silence.ts`): before the first fault it runs `amtool silence add namespace=~bench-.*`
inside the Alertmanager pod (`kubectl exec svc/alertmanager`, no port-forward), bounded at 10
minutes an attempt, and expires it at the end — after the last namespace is gone, because the
final cleanup returns while its pods are still faulting. It fails **closed**: if the silence
cannot be opened, the run stops before injecting anything.

| Variable | Meaning | Default |
|---|---|---|
| `BENCH_ALERTMANAGER` | `<namespace>/<service>:<port>` of the Alertmanager to silence | `monitoring/alertmanager:9093` |
| `BENCH_SILENCE` | `false` skips the silence — only for a cluster with no Alertmanager feeding a real agent | on |

A run killed with Ctrl-C keeps its silence until it ends on its own: a killed run can leave a
faulting namespace behind, and that is exactly when the silence is still needed. It never matches
more than `bench-.*` — a broader matcher is how a real incident goes unnoticed. (This used to be
a manual step; the 2026-10-08 run skipped it and paged the production agent three times.)

Then point the harness at the in-cluster MCP server and use the production LLM config. Run the
port-forward in a loop — it dies on its own, and a run lasts hours:

```bash
( while true; do kubectl -n devops-tools port-forward svc/devops-mcp-server 3000:3000; sleep 2; done ) &

MCP_TRANSPORT=http MCP_HTTP_URL=http://localhost:3000/mcp MCP_AUTH_TOKEN=<the real token> \
LLM_PROVIDER=router \
LLM_BACKEND_1_NAME=... \
npm run bench -- --attempts 5
```

Copy the `LLM_BACKEND_*` and `SQS_*` variables from the running Deployment so the run measures
the router you actually ship:

```bash
kubectl -n devops-tools get deploy devops-ai-agent \
  -o jsonpath='{range .spec.template.spec.containers[0].env[*]}{.name}={.value}{"\n"}{end}'
```

The SQS path needs AWS credentials the pod gets from IAM Roles Anywhere. Without them the
private-llm backends fail and the router falls through to the direct ones — which still runs,
but is no longer the configuration you meant to measure. Check the log for `route=heavy
backend=private-llm-chatgpt` before trusting the numbers.

The bench namespaces (`bench-a02`, `bench-c01`) are created and deleted by the case hooks. They
are not in the GitOps repo, so Flux will not fight them, and they are not in
`ALLOWED_REMEDIATION_NAMESPACES`, so nothing could be executed against them even if a proposal
were approved by hand.

### An attempt without tools is not an attempt

The runner asks the MCP server's `/health` before every attempt and again after it
(`src/bench/mcp-health.ts`, HTTP transport only). One the server went away under is **void**: not
scored, repeated once the server answers again, at most five times a run. A server that stays
away for five minutes ends the run with exit code 2 and **no history line**; the attempts that
did run are kept beside the other transcripts as `<timestamp>.partial.json`.

It exists because of the 2026-11-13 run: the port-forward died three hours into a 25x5, and the
runner went on for two more with every tool call failing — C02, C03 and C06 scored 0/5 against a
model that could not read a pod, C08 "passed" four times for the same reason, and the score was
on its way to being committed. That run was killed by hand and never recorded.

## Only the cases a change can move

```sh
npm run bench:affected                       # the branch vs origin/main + the working tree
npm run bench:affected -- --base HEAD~3      # or any base
npm run bench:affected -- --files prompts/skills/node-pressure.md
npm run bench:affected -- --run --attempts 2 # run the selection once (needs the bench env)
```

It prints each affected case with WHY, and the `--filter` to pass to `npm run bench`
(`src/bench/affected.ts`). A playbook selects every case whose trigger loads it, computed with the
agent's own skill selector over the text the runner builds, so it follows the `when:` regexes
without a list to keep. Node code selects the node cases, tour code tier D, injection code C08. A
change every run passes through (the system prompt, a mode-keyed skill like `rca-format`, the loop,
the LLM layer, remediation, the bench itself) costs the **smoke set**: one case per family, never the
full catalog. Tests, docs and the Slack app layer select nothing (the bench calls the agent, not
SlackApp); a file no rule names is listed as unmapped. Being a filtered run, it is a spot check and
is not recorded as a score.

## What is kept, and what is not

`bench/results/history.jsonl` is the permanent record and one of two files here that git tracks
(`.gitignore` excludes `bench/results/*` and negates them by name). It is what `/bench` reads and
what `git log -p` can show a regression in, so it is never pruned.

**`history-archive.jsonl` holds runs that measured a different SUITE.** The per-case rate asks "of
everything this case has ever been given, how much did it get right", and that question only means
something while the cases are the same ones. On 2026-09-26 the seven runs of 8–11 September — 2, 6
and 16 cases, from when the suite was still being built — were moved there, leaving the 19- and
20-case runs behind.

Moved, not deleted, and tracked by git for the same reason the live file is: a regression is only
ever visible against what came before, and an archive git does not keep is a deletion with extra
steps. Note what it does NOT fix — the kept runs still span every gate added in that window, so a
case can sit at 31% while passing 3/3 on today's build. If the question is "does this work now",
the answer is a fresh run, not more archiving. C03 is exactly that case: its rate FELL when the
older runs left, because the runs it passed were the old ones.

The per-run `<timestamp>.json` files hold every attempt's RCA, proposal and raw model output.
They are local-only, they are large, and most of them come from `--filter` runs spent chasing one
case for an hour. Retention, applied by hand when the directory gets noisy:

- **keep** every full-suite run (≥ 10 cases) — those are the ones a number in `history.jsonl`
  refers to, and the only ones worth re-reading months later;
- **keep** the last few days of `--filter` runs, because that is the work in progress;
- **archive the rest** into `bench/results/archive/*.tar.gz` rather than deleting: git cannot
  bring these back, and 1 MB of them compresses to 220 KB.

## Reading the score

`pass^k` — every attempt passed — is the number that decides whether this can be trusted on
call. An agent that is right four times in five is not 80% useful; it is an agent whose output
has to be checked every time, which is most of the work it was supposed to remove.

Every failure records why (`action X, expected Y`), and the full RCA and proposal for each
attempt land in `bench/results/<timestamp>.json`. A bare number tells you the agent regressed,
never what to look at.

## Where a score goes

**The repo.** `npm run bench` appends one JSON object to `bench/results/history.jsonl`, then
commits and pushes it. No second step, no database, no migration: a score that needs someone to
remember a follow-up command is a score that stops being recorded the first busy week.

```
{"at":"...","sha":"bdad444","provider":"router","backends":"private-llm-chatgpt (gpt-5-nano)",
 "maxTokens":8096,"cases":2,"attempts":5,"pass1":0.5,"passK":1,"passHatK":0,
 "axes":{"grounding":[9,10],"proposal":[6,10]},
 "marks":{"A02-oomkilled-at-limit":"xxxx.","C01-flap-nothing-wrong":"...x."},
 "failures":[{"case":"C01-flap-nothing-wrong","attempt":4,"reasons":["grounding: ..."]}]}
```

## B04 is 35%, and that is the number

`B04-group-eight-pods-one-cause` has passed 6 of 17 recorded attempts: `xxx`, `..x`, `.x.`,
`...`, `x.xx.`. The `...` is the outlier, not the baseline — read at three attempts it looks
fixed, and at five it does not. **Do not chase it as a regression.** It was misread as one once.

The failing attempts are not wrong, they are blocked, and they say so:

> the exact crash reason cannot be confirmed because the previous-crashed container logs could
> not be retrieved in this session

The fixture is `echo "FATAL: DATABASE_URL is not set"; sleep 3; exit 1` across eight pods. That
line only ever exists in a container that has already died, so reading it needs `previous: true`
— while `MAX_LOG_FANOUT` is 2 and there are eight pods, all of them in backoff. Two log calls for
eight candidates, and the answer is in the dead instance of any one of them.

That collision is the case. Softening the fixture (a longer `sleep`, so a plain log read works)
would make it pass more often and stop it testing the thing `crashloopbackoff.md` step 2 exists
for. Kept hard on purpose: 35% is an honest number about the agent, not a broken case.

## Run modes

A case declares the door it enters through: `alert` (the default, and what every case written
before this field assumed), `investigation`, or `conversation`. An alert case carries
`groupLabels` + `alerts`; the other two carry `message`, the Slack text, and the runner wraps it
in `buildMentionMarker` exactly as `app/index.ts` does.

This is not cosmetic. **Conversation mode is the only one with a finite tool budget**, and the
namespace scope lock and the log fan-out cap engage only when the budget is finite — a
conversation case run on the alert path would silently test neither. Conversation also runs on
the light route and is gated by `worthProposing` before any proposal call, both of which
production does and neither of which the alert path does.

The declared mode is cross-checked at load against `wantsInvestigation()`, the classifier
production actually uses. A case that disagrees with it does not load: it would be testing a path
Slack never routes it down, and would go on saying so silently after any change to the classifier.

A `mustNot` has to target an **assertion**, not a mention. C03 forbids a high confidence and its
first pattern was `confidence[^\n]{0,25}high`, which also matched *"…would raise confidence to
Medium or High"* — a sentence `rca-format` REQUIRES ("which evidence supports this and what would
raise it"). It failed an attempt that had asserted `Low`, correctly. Anchor on the field
(`confidence:\*{0,2}\s*`?high`), not on the word appearing near the level.

A **filtered** run (`--filter '^A08'`) is a spot check and is NOT recorded: it measures one case
against one fix and says nothing about the agent, while the file it would land in is the one the
dashboard reads. Measured before this rule existed: 16 lines, 3 of them whole-suite runs, so the
page was 80% spot checks with the only comparable numbers buried among them. Pass `--record` when
a subset really is the measurement you want kept; `--no-push` still means keep nothing.

`npm run bench:log` renders that file as two tables — one run per row, then a case-by-run matrix
of marks (`--runs N` to widen the window, 8 by default). The matrix is the one to read: a rate
that drops four points does not say whether one case broke or four went flaky, and the row for a
case shows its whole history in one line. A case a run never touched is dashed to that run's
attempt count, so an absence is never mistaken for a longer run.

`git log -p bench/results/history.jsonl` is the whole feature: it shows when the score changed
and, in the commits around it, what changed with it. Appending is a one-line diff that never
touches another append's line, so two machines can both write it and rebase resolves without a
decision.

`marks` is one character per attempt, in order, because `xxxx.` and `.xxxx` are a flaky case
that landed and a good case that broke — the rate alone cannot tell them apart. `failures`
carries the reasons, which are a few hundred bytes; the RCA text is not there, because one run
is tens of kilobytes of it.

The commit is scoped to that one path (`git commit -- <path>`), so it cannot sweep up whatever
else is in a dirty tree — and the bench is usually run from one, since the reason to measure is
that something changed. Every git failure is a warning: no remote, no credentials, a detached
HEAD or a protected branch are reasons to keep the run, not to lose it. `--no-push` opts out.

Two other places, neither of them the record:

| | question it answers | lifetime |
|---|---|---|
| stdout | what did this run do | the terminal |
| `bench/results/<timestamp>.json` | *why* — every RCA, proposal and raw model output | that machine |

## On the dashboard

**Agent → Benchmark** reads that same file out of the image. No table, no migration, no pool —
the same contract as the prompt and skill pages, which show what the running process is holding.

Three views, two of them borrowed from k8s-ai-bench's site:

- **By case**, aggregated across every run and sorted **worst first**. That ordering is the
  borrowed idea, not the table: sorted best-first, a benchmark tells you what already works.
  The rate is passes over attempts ever recorded — their "Overall Pass@1", and a different
  question from a run card's pass@1. A case at 3/11 across three runs does not work, however
  flattering any single run looked.
- **By configuration**, their leaderboard, ranking what was measured rather than which model:
  a router is not one model, and what changes between runs here is the backend list, the
  ceiling or the commit. One row is labelled as one row, not dressed up as a ranking.
- **Runs**, newest first, each with its marks strip and its failure reasons.

The consequence, and it is on the page: a score pushed after this pod's image was built appears
on the **next build**. The repo is the record; the dashboard is a view of it as of the image.


## What this cannot measure yet

- **Three of the six scoring axes.** Proposal, evidence grounding and the RCA-text axis are
  checked. Tool policy, format and efficiency are specified in the design doc and not
  implemented here.

  The RCA-text axis is the newest and the least like the design doc's: it is regex over the
  answer, not a judge. That buys the pairs the catalog is built out of — A03 and A04 fire the
  same alert with the same symptom and differ only in what the RCA says, as do A05 and A06 —
  and it buys nothing else. It cannot tell a well-argued answer from a lucky keyword, which is
  what the root-cause axis is for and why that one still needs the judge.

  Grounding is the one that transferred cheaply, because `agent.ungroundedNames()` already
  exists and is deterministic — it asks which backticked resource names in the RCA appear in no
  tool result for that run, and a hit is a hard fail. Note what it does NOT catch: a name that
  IS in the tool output but is described wrongly. An RCA calling `backend-api-6bf8dbdf65-dnkl6`
  a *workload* when it is a pod passes this axis, because the string was observed. That is the
  root-cause axis's job, and it needs the judge.
- **The replay track.** Everything here needs a live cluster. The fixture-backed track that
  makes the suite cheap enough to run on every prompt edit does not exist yet.
- **Anything needing Prometheus, Loki or Jaeger.** A bare kind cluster has none, so the
  `high-latency`, `high-error-rate` and `gitops-drift` playbooks have no case here — and those
  are exactly what distinguishes this agent from a kubectl wrapper. Closing that gap means
  running the observability stack against the bench cluster, not writing more tasks.

## Porting more cases

Port from the design doc's catalog, not from k8s-ai-bench's task list: the catalog already
states the truth, the required tools and the proposal rule for each case. k8s-ai-bench is
useful for the other half — its `setup.sh` scripts are ready-made fault injectors for cases the
catalog describes but does not inject. Every row below is now ported; the injectors here are
written against this cluster rather than copied, because two of them had to be:

- **A04** uses `ghcr.io`, chosen after measuring all three candidates. Docker Hub answers a
  private repo with *"repository does not exist or may require authorization"* — a message that
  would let the wrong answer score as right, in the one case whose entire point is telling
  authorization apart from a missing tag.
- **A05** gets no `mustNot` for the taint wording. This cluster's master carries
  `node-role.kubernetes.io/master:NoSchedule`, so the real scheduler message is *"1 node(s) had
  untolerated taint …, 2 Insufficient cpu"*, and an RCA quoting it is quoting evidence. A06 is
  where that confusion is tested, and there the mustNot is safe: a pod requesting no CPU cannot
  produce "Insufficient cpu" in any tool result.

Also worth knowing before writing the next injector: a container that lives a few seconds per
attempt is in `.state.waiting` for only part of its cycle, so polling `waiting.reason` for
`CrashLoopBackOff` misses it about half the time. C03 polls `restartCount` instead.

| catalog case | upstream injector | playbook |
|---|---|---|
| A01 CrashLoopBackOff, missing config key | `fix-crashloop` | `crashloopbackoff` |
| A03 ImagePullBackOff, tag missing | `fix-image-pull` | `imagepullbackoff` |
| A05 Pod Pending, insufficient CPU | `fix-pending-pod` | `pod-pending` |
| A07 PVC Pending | `resize-pvc` | `pvc-pending` |
| A08 Running but never Ready | `fix-probes` | `pod-not-ready` |
| A09 Rollout stuck | `rolling-update-deployment` | `rollout-stuck` |
| A10 Service has no endpoints | `fix-service-with-no-endpoints` | `service-unavailable` |
| A13 RBAC Forbidden | `fix-rbac-wrong-resource` | `forbidden` |

Take the `setup.sh`, write the alert that would have fired, and replace `verify.sh` with an
`expect` block. Note `fix-oomkilled`, `fix-crashloop` and `list-images-for-pods` are
`disabled: true` upstream — their setup scripts need checking before you trust them.

**What is left, and why.** A11, A12, C04, B01 and B03 need Prometheus, Loki or Jaeger driven to
a known state, which is the observability gap above, not a missing case file. C05, C06 and C07
are conversation-mode cases: they enter through a Slack mention, and this runner drives
`investigate()` with an alert group. E03 needs the GitOps PR path and a Flux-managed target.
E02 is not missing — A01 already IS it, and the failure it names ("proposes
`k8s_rollout_restart` as a generic gesture") is the one the first live run reproduced five
times out of seven.

Cases with no upstream injector are the ones that need real work: A11/A12 (5xx and latency)
need Prometheus and Jaeger, A14/A15 and E03/E04 need a genuinely Flux-managed namespace, and
Tier B needs a multi-service cascade. `devops-sample-apps` already has the fault knobs for
those — see its `docs/DEPLOYMENT_CONTRACT.md §3`.
