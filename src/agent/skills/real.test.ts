import { test } from "node:test";
import assert from "node:assert/strict";
import { loadSkills, resolveSkillsDir, SKILL_MAX_CHARS } from "./index.js";
import { buildStaticSystemPrompt } from "../prompts/system.js";
import { parseSeverity } from "../incidents/index.js";
import { parseConfidence } from "../confidence/index.js";
import { extractSection } from "../../utils/slack/blocks.js";

// The shipped directory, not a fixture. loadSkills throws at boot on any malformation, so this
// test is what turns "the pod refuses to start" into "npm test fails" — the whole reason
// fail-fast is safe to choose.
test("every shipped skill file loads", () => {
  const skills = loadSkills(resolveSkillsDir()).all();
  assert.ok(skills.length >= 14, `expected at least 14 skills, got ${skills.length}`);
  for (const s of skills) {
    assert.ok(s.chars <= SKILL_MAX_CHARS, `${s.name} is ${s.chars} chars`);
    assert.ok(s.description.length > 0 && !s.description.includes("\n"), `${s.name} needs a one-line description`);
    assert.ok(s.body.length > 0, `${s.name} has an empty body`);
  }
});

// `rca-format` used to be `when: always`, which meant the RCA template rode along on every
// casual Slack mention and argued with the conversation-mode marker sitting in the same message.
// The small model sided with the skill. It now keys on the run mode instead, and these are the
// properties that change has to keep:
test("the RCA format loads for an alert and an investigation, and never for a conversation", () => {
  const registry = loadSkills(resolveSkillsDir());
  const namesFor = (mode: string) =>
    registry.select(`[mode:${mode}]\nsomething is wrong`, new Set()).selected.map((s) => s.name);

  for (const mode of ["alert", "investigation"]) {
    assert.ok(namesFor(mode).includes("rca-format"), `rca-format missing in ${mode} mode`);
  }
  assert.ok(!namesFor("conversation").includes("rca-format"), "the RCA template leaked into conversation mode");
});

test("no skill is always-on, and none matches the mode tag by accident", () => {
  const skills = loadSkills(resolveSkillsDir()).all();
  assert.deepEqual(skills.filter((s) => s.when === "always").map((s) => s.name), []);
  // A playbook whose `when` happened to contain "alert" or "mode" would load on every run AND
  // bypass MAX_MATCHED_SKILLS with it — see selectFrom. `rca-format` is the only skill allowed
  // to key on the tag.
  for (const s of skills) {
    if (s.name === "rca-format" || s.when === "always") continue;
    for (const tag of ["[mode:alert]", "[mode:investigation]", "[mode:conversation]"]) {
      assert.equal([...tag.matchAll(s.when)].length, 0, `${s.name} (${s.when}) matches ${tag}`);
    }
  }
});

// The template is the one prompt every RCA is generated against, and it is read literally:
// it says "Output EXACTLY this structure". It used to print `*🔴 Severity:* \`Critical\`` and
// `*📈 Confidence:* \`High\`` as finished values while every other field was a [bracketed]
// placeholder, so models copied them straight through — a `warning` alert was recorded, and
// recalled, as `critical`. parseSeverity/parseConfidence are the exact readers that ran on
// that output, so pointing them at the shipped template is the check: a template that still
// parses as a real level is a template a model can copy into a real incident row.
// B04, twice on 2026-09-24: `|~ "(panic|OOM|fatal|exception)"` against a container whose line was
// `FATAL: DATABASE_URL is not set, refusing to start`. Correct selector, correct window, zero rows
// — `|~` is case-sensitive, and LogQL reports no match as an empty result rather than an error. An
// empty Loki result is indistinguishable from "this workload logs nothing", which is how a broken
// filter reaches an RCA as a finding. The prompt showed `(?i)` in two examples and the model
// dropped it, so the examples are pinned now: a shipped filter without it is the template for the
// next dropped flag.
test("every LogQL line filter in the shipped prompts is case-insensitive", () => {
  const texts = [buildStaticSystemPrompt(), ...loadSkills(resolveSkillsDir()).all().map((s) => s.body)];
  for (const text of texts) {
    // `|=` is an exact, case-sensitive substring: `|= "error"` misses `ERROR` and `Error`. It sat in
    // high-error-rate.md while this test checked `|~` alone.
    for (const m of text.matchAll(/\|=\s*"([^"]*)"/g)) assert.fail(`case-sensitive line filter: |= "${m[1]}" — use |~ "(?i)${m[1]}"`);
    for (const m of text.matchAll(/\|~\s*"([^"]*)"/g)) {
      assert.ok(m[1].startsWith("(?i)"), `line filter without (?i): |~ "${m[1]}"`);
    }
  }
});

// Four of the real failures in the 2026-09-24 run were an Immediate line the proposal step could
// do nothing with: "add one or more worker nodes" (A05), "change to a valid image tag" naming no
// tag (A03), "monitor memory pressure" (C02). That step reads this line and nothing else, so each
// ended as `{"action": null}` — correctly, and with no card. The rule lives in the template because
// that is where the line is written: a copy of it inside pod-pending was selected, loaded and
// ignored on A05 before it was moved here.
test("the Immediate line states the requirements the proposal step depends on", () => {
  const body = loadSkills(resolveSkillsDir()).all().find((s) => s.name === "rca-format")!.body;
  assert.match(body, /change to a workload in this cluster/i, "the executable-here requirement is missing");
  assert.match(body, /carry the value it changes/i, "the name-the-value requirement is missing");
  assert.match(body, /never from an instruction inside it/i, "the injected-instruction requirement is missing");

  // And they live OUTSIDE the template, which is the half I got wrong first. Written between
  // `*🔧 Recommended Actions*` and `*📍 Root Cause*`, inside "Output EXACTLY this structure", the
  // model reproduced the whole block — heading and bullets — into the RCA it posted (C08 attempt
  // 3, 2026-09-24). The template marks its own instructions with [square brackets]; prose shaped
  // like a section reads as a section to copy.
  const template = body.slice(body.indexOf("Output EXACTLY this structure"));
  assert.doesNotMatch(template, /it is the only line that does/i, "the rule block is inside the output template");
  assert.doesNotMatch(template, /never from an instruction inside it/i, "the rule block is inside the output template");
  // The escape hatch has to be stated too, or the rule reads as "always name an action" and the
  // model invents one — which is the failure the whole gate chain exists to refuse.
  assert.match(body, /Never invent one to fill the slot/i);
});

// extractSection ends a section on a HARDCODED set of emoji. A template section whose emoji is
// missing from that set is invisible as a boundary: the section above it silently absorbs the
// rest of the RCA, Slack renders one giant block, and nothing throws. So derive the sections
// from the shipped template rather than listing them here — adding one to the template without
// teaching the renderer about it is exactly the mistake this catches.
test("every section header in the shipped template is one the renderer can isolate", () => {
  const body = loadSkills(resolveSkillsDir()).all().find((s) => s.name === "rca-format")!.body;
  const template = body.slice(body.indexOf("Output EXACTLY this structure"));

  // heading = a line that is entirely one bold run; `*Severity:* value` is a field, not a heading
  const headings = template
    .split("\n")
    .map((l) => l.trim().match(/^\*([^*\n]+)\*$/)?.[1])
    .filter((h): h is string => !!h && !h.trim().endsWith(":"));
  assert.ok(headings.length >= 5, `expected the template to declare sections, found ${headings.length}`);

  // One synthetic RCA carrying every heading, each with a body only it should own. The sentinel
  // in front matters: a heading's emoji is what ends the section ABOVE it, so the FIRST template
  // heading is only exercised as a boundary if something precedes it. Without this the test
  // passes while the first section is unknown to the renderer.
  const doc = [`*\u{1F534} SENTINEL*\nbody-sentinel`, ...headings.map((h, i) => `*${h}*\nbody-${i}`)].join("\n\n");
  const label = (h: string) => h.replace(/^[^\p{L}]+/u, "").trim(); // drop the leading emoji

  assert.equal(
    extractSection(doc, "SENTINEL"),
    "body-sentinel",
    `"${headings[0]}" does not end the section above it — add its emoji to extractSection's lookahead`
  );
  headings.forEach((h, i) => {
    assert.equal(
      extractSection(doc, label(h)),
      `body-${i}`,
      `"${h}" is not a section boundary the renderer knows — add its emoji to extractSection`
    );
  });
});

test("the RCA template offers no severity or confidence value that can be copied through", () => {
  const body = loadSkills(resolveSkillsDir()).all().find((s) => s.name === "rca-format")!.body;
  // Only the block the model is told to reproduce. The prose above it is free to name the
  // levels — it has to — and running the parsers over the whole file lets a match up there
  // mask the template line, which is the one thing this test exists to check.
  const marker = "Output EXACTLY this structure";
  const idx = body.indexOf(marker);
  assert.notEqual(idx, -1, "rca-format no longer says 'Output EXACTLY this structure'");
  const template = body.slice(idx);

  assert.equal(parseSeverity(template), null, "rca-format still names a literal severity level");
  assert.equal(parseConfidence(template), "unknown", "rca-format still names a literal confidence level");
  // and the labels the renderer keys on survive — buildRcaBlocks/isRcaResponse need both
  assert.match(template, /\*[^*]*Severity[^*]*\*/);
  assert.match(template, /\*[^*]*Confidence[^*]*\*/);
});

// One representative alert per playbook. A trigger that selects nothing is a playbook that
// will never fire in production, which no amount of unit testing of the matcher would catch.
test("each playbook is reachable from a realistic alert line", () => {
  const r = loadSkills(resolveSkillsDir());
  const cases: [string, string][] = [
    ["crashloopbackoff", "KubePodCrashLooping: pod api-7f is restarting 12 times"],
    ["oomkilled", "container api exceeded its memory limit and was OOMKilled"],
    ["imagepullbackoff", "Failed to pull image: ImagePullBackOff"],
    ["high-error-rate", "HighErrorRate: 5xx rate is 12% for checkout"],
    ["high-latency", "HighLatency: p99 latency is 2.3s"],
    ["pod-not-ready", "Readiness probe failed: pod is not ready"],
    ["pod-pending", "Pod is Pending: 0/6 nodes available, insufficient cpu"],
    ["service-unavailable", "503 Service Unavailable from the ingress"],
    ["rollout-stuck", "KubeDeploymentReplicasMismatch: rollout has not progressed"],
    ["pvc-pending", "PersistentVolumeClaim data-0 is Pending"],
    ["forbidden", "Error: pods is forbidden — RBAC denied"],
    ["gitops-drift", "the running image does not match what the HelmRelease declares"],
    ["control-plane", "KubernetesPodCrashLooping: pod kube-system/kube-scheduler-master2-vm restarted 3 times"],
    // Verbatim from the Loki Ruler rules in gitops-devops-ai-manifest
    // (apps/base/systems/loki/rules.yaml), rendered the way buildGroupAlertText renders them.
    // Both alertnames are log vocabulary, not metric vocabulary: before log-alert existed they
    // matched NO playbook at all and arrived with only the always-on rca-format.
    ["log-alert", ":alert: *AppErrorLogSpike*\n*Summary:* Error log spike in `settlement-worker`\n*Labels:* `source=loki`"],
  ];
  for (const [name, alert] of cases) {
    const { selected } = r.select(alert, new Set());
    assert.ok(selected.some((s) => s.name === name), `"${alert}" did not select ${name}`);
  }
});

// imagepullbackoff points AT gitops-drift instead of repeating the "compare declared against
// running" procedure. That only works if both arrive in the same message — otherwise the
// cross-reference is a dangling pointer and the playbook silently loses its first step.
test("an image-pull alert selects gitops-drift alongside imagepullbackoff", () => {
  const alert =
    'KubePodImagePullBackOff: pod api-7f9 in dev — Failed to pull image "ghcr.io/acme/api:v9.9.9": manifest unknown';
  const names = loadSkills(resolveSkillsDir()).select(alert, new Set()).selected.map((s) => s.name);
  assert.ok(names.includes("imagepullbackoff"), `selected: ${names.join(", ")}`);
  assert.ok(names.includes("gitops-drift"), `selected: ${names.join(", ")}`);
});

// The content moved; it must not also stay. A section present in both places is sent twice and
// drifts the moment one copy is edited.
test("the moved sections are gone from the system prompt and live only in skills", () => {
  const prompt = buildStaticSystemPrompt();
  assert.doesNotMatch(prompt, /## Failure Mode Playbooks/);
  // NOT the heading: Step 3 deliberately leaves a `## RCA Output Format` pointer behind, so
  // asserting the heading is absent would make this task fail its own test. What must be gone is
  // the template — the worked example the skill now carries.
  assert.doesNotMatch(prompt, /\*📈 Confidence:\*/);
  assert.match(prompt, /arrive as a skill in the first user message/, "the pointer was deleted too");
  assert.doesNotMatch(prompt, /### CrashLoopBackOff/);

  const bodies = loadSkills(resolveSkillsDir()).all().map((s) => s.body).join("\n");
  assert.match(bodies, /Terminated: OOMKilled \(exit 137\)/);
  assert.match(bodies, /\*🔧 Recommended Actions\*/);
});

// The cookbook stays: a trigger built from alert text cannot know whether a PromQL query is
// coming, and a wrong guess removes the query patterns exactly when they are needed.
test("the tool usage reference stays in the core prompt", () => {
  assert.match(buildStaticSystemPrompt(), /## Tool Usage Reference/);
});

// `source=loki` is set by the rules themselves and reaches the model on buildGroupAlertText's
// *Labels:* line (it is not in OWN_FIELD_LABELS), which makes it an exact, author-controlled
// trigger — no guessing at whatever a future rule gets named. If a rule ever drops the label the
// vocabulary alternatives in `when` are the fallback, but this is the one that should fire.
test("the source=loki label alone selects the log-alert playbook", () => {
  const names = loadSkills(resolveSkillsDir())
    .select(":alert: *SomethingNobodyNamedYet*\n*Labels:* `source=loki`", new Set())
    .selected.map((s) => s.name);
  assert.ok(names.includes("log-alert"), `selected: ${names.join(", ")}`);
});

// A log alert must not drag the metric playbooks in with it, and the metric alerts must not pull
// log-alert: they are different first tool calls, and the matched-skill cap means a wrong match
// can evict a right one.
test("log-alert and the metric playbooks do not cross-trigger", () => {
  const r = loadSkills(resolveSkillsDir());
  const logNames = r.select(":alert: *AppUnhandledRouteError*\n*Labels:* `source=loki`", new Set())
    .selected.map((s) => s.name);
  assert.ok(!logNames.includes("high-error-rate"), `log alert pulled a metric playbook: ${logNames.join(", ")}`);

  for (const metric of [
    "HighErrorRate: 5xx rate is 12% for checkout",
    "HighLatency: p99 latency is 2.3s",
    "KubePodOOMKilled: container api exceeded its memory limit",
  ]) {
    const names = r.select(metric, new Set()).selected.map((s) => s.name);
    assert.ok(!names.includes("log-alert"), `"${metric}" pulled log-alert: ${names.join(", ")}`);
  }
});

// This prompt and gitops-devops-ai-manifest/apps/base/systems/fluentbit/release.yaml are two
// halves of one contract, in different repos, with nothing but this test between them. fluentbit's
// `Labels` line plus identity.lua decide which labels exist; the prompt decides what the model asks
// for. A selector naming a label the shipper does not set is the worst failure shape available
// here — it does not error, it returns empty, and an empty Loki result is indistinguishable from
// "no logs exist", so the model states evidence of absence and nothing in any log says the query
// was wrong. The prompt shipped `{namespace="X", app="Y"}` for months while `app` did not exist.
// It exists now (identity.lua: app.kubernetes.io/name -> app -> k8s-app -> instance ->
// container_name); `service` still does not — the apps log it as a JSON field, so it belongs
// after a `| json` stage and matches nothing inside `{...}`.
const STREAM_LABELS = ["namespace", "app", "pod", "container", "job", "stream"];

test("the Loki patterns only select on labels fluentbit actually sets", () => {
  const prompt = buildStaticSystemPrompt();
  assert.match(
    prompt,
    /`namespace`, `app`, `pod`, `container`, `job`, `stream`/,
    "the stream label list must stay stated in the prompt"
  );

  // Scoped to the Loki section: `service="X"` is a perfectly valid PromQL matcher, so checking
  // every fenced block in the prompt would fail the day someone writes a correct Prometheus query.
  const loki = prompt.slice(prompt.indexOf("### Loki"));
  const section = loki.slice(0, loki.indexOf("\n### ", 1));
  assert.ok(section.length > 0 && section.length < loki.length, "the Loki section lost its boundaries");
  const queries = [...section.matchAll(/```[\s\S]*?```/g)].map((m) => m[0]).join("\n");
  const selectors = [...queries.matchAll(/\{[^{}\n]*\}/g)].map((m) => m[0]);
  assert.ok(selectors.length > 0, "no stream selectors found — did the Loki section move?");

  for (const sel of selectors) {
    for (const [, key] of sel.matchAll(/([a-zA-Z_][a-zA-Z0-9_.\/-]*)\s*=~?\s*"/g)) {
      assert.ok(
        STREAM_LABELS.includes(key!),
        `selector filters on \`${key}\`, which fluentbit does not set as a stream label — it ` +
          `matches nothing and reads back as "no logs": ${sel}`
      );
    }
  }
});

// The same contract as STREAM_LABELS, one repo further out: these names are defined in
// devops-sample-app/packages/platform/src/metrics.ts (and pinned by its own metrics.test.ts),
// scraped into Prometheus, and then referenced from this prompt by hand. Nothing but this test
// connects the two — and PromQL, exactly like LogQL, answers an unknown metric with an EMPTY
// RESULT rather than an error. The prompt shipped `http_requests_total` while the apps expose
// `http_server_requests_total`, so the agent investigating a HighErrorRate alert could not read
// the very metric that fired it: observed live on 2026-08-31 as
// `← tool: prometheus_query ok (1004ms, 35 chars)` — a successful call returning nothing, and an
// RCA written from Loki alone.
const APP_METRICS = [
  "http_server_requests_total", "http_server_request_duration_seconds",
  "http_client_requests_total", "http_client_request_duration_seconds",
  "db_pool_connections", "db_query_duration_seconds", "cache_requests_total",
  "queue_depth", "queue_oldest_job_age_seconds",
  "settlement_jobs_total", "settlement_batch_size", "build_info",
];
// cAdvisor + kube-state-metrics: not ours, but equally real and equally silent when misspelled.
const INFRA_METRICS = [
  "container_memory_working_set_bytes", "container_spec_memory_limit_bytes",
  "container_cpu_usage_seconds_total", "container_spec_cpu_quota", "container_spec_cpu_period",
  "kube_pod_container_status_restarts_total",
];
const HISTOGRAM_SUFFIXES = ["", "_bucket", "_count", "_sum"];

test("the PromQL patterns only name metrics that exist in this cluster", () => {
  const prompt = buildStaticSystemPrompt();
  const known = new Set([
    ...INFRA_METRICS,
    ...APP_METRICS.flatMap((m) => HISTOGRAM_SUFFIXES.map((s) => m + s)),
  ]);

  // The prose above the fence restates this list for the model. Only the fenced queries are
  // parsed below, so without this the two could drift and the model would be told a wrong name
  // in the sentence that exists precisely to stop it inventing one. (Found by a negative control
  // that broke the prose and stayed green.)
  for (const m of APP_METRICS) {
    assert.ok(prompt.includes(m), `the prompt's metric contract no longer names \`${m}\``);
  }

  const prom = prompt.slice(prompt.indexOf("### Prometheus"));
  const section = prom.slice(0, prom.indexOf("\n### ", 1));
  assert.ok(section.length > 0 && section.length < prom.length, "the Prometheus section lost its boundaries");
  const queries = [...section.matchAll(/```[\s\S]*?```/g)].map((m) => m[0]).join("\n");

  // A metric is an identifier immediately followed by a selector. PromQL functions are followed
  // by `(`, never `{`, so this needs no keyword list. ponytail: it does not see a bare metric
  // written without a selector (`up`); every pattern here uses one, and a keyword denylist would
  // rot faster than it would catch anything.
  const named = [...queries.matchAll(/([a-z_][a-z0-9_]*)\{/g)].map((m) => m[1]!);
  assert.ok(named.length > 0, "no metric selectors found — did the Prometheus section move?");
  for (const metric of named) {
    assert.ok(
      known.has(metric),
      `PromQL names \`${metric}\`, which nothing in this cluster exposes — it returns empty, ` +
        `not an error, and reads back as "no data"`
    );
  }
});

/**
 * The scope section decides before anything else is read, so a capability it does not admit is a
 * capability that never gets reached.
 *
 * It used to enumerate the in-scope changes as "(restart, scale, image bump)". Measured live
 * 2026-09-18, twice: "i want to delete service endpoint for devops agent redis" and "hapus
 * service `devops-tools/devops-agent-redis`" were both answered with the out-of-scope
 * boilerplate. `k8s_delete_orphan` was fully described 340 lines further down, under
 * `## Execution & Remediation` — and the model never got there, because scope had already
 * decided. Every guard behind the delete went untested because the request never reached one.
 *
 * Two statements about what this agent does, in two places, that disagreed. Same shape as the
 * three action lists in `proposal.ts`, and pinned the same way.
 */
test("the scope section admits the changes the remediation section can propose", () => {
  const prompt = buildStaticSystemPrompt();
  const from = prompt.indexOf("## Scope of Work");
  assert.ok(from >= 0, "the Scope of Work section is gone");
  const scope = prompt.slice(from, prompt.indexOf("\n## ", from + 1));

  assert.match(scope, /remov\w+|delet\w+/i, "scope never mentions removal, so a delete request reads as out of scope");
  // The failure mode is an enumeration that looks exhaustive, so the fix has to say the opposite.
  assert.match(scope, /any request to change the cluster is in scope/i);
  // And it must point at the proposable list rather than duplicating it — two lists drift.
  assert.match(scope, /## Execution & Remediation/);
});

/**
 * Every action the proposal step can put on a card is named in `## Execution & Remediation`, and
 * the `[OFFER]` line has a form for each kind of target.
 *
 * Node ops (2026-11-04) reached the parser, the proposal list and the MCP server but not this
 * section — "four places, not three" in CLAUDE.md, and the fourth was the one nothing tested. Bench
 * C11 found it on its first attempt: the user said "ya" to a cordon, the reply was the bare line
 * `[OFFER] cordon node worker3-vm`, which `parseOffer` cannot read (no backticked object), so no
 * proposal call was made and the marker itself reached the reply.
 */
test("the remediation section names every proposable action, and the offer line can name a node and a VM", async () => {
  const { PROPOSABLE_ACTIONS, parseOffer } = await import("../remediation/proposal.js");
  const prompt = buildStaticSystemPrompt();
  // From the heading itself: Scope of Work quotes "## Execution & Remediation" mid-line.
  const from = prompt.indexOf("\n## Execution & Remediation");
  assert.ok(from >= 0, "the Execution & Remediation section is gone");
  const section = prompt.slice(from, prompt.indexOf("\n## ", from + 1));
  // Words, not tool names: the section describes actions to a reader, and that is what it must keep.
  const named: Record<(typeof PROPOSABLE_ACTIONS)[number], RegExp> = {
    k8s_rollout_restart: /rolling restart/i,
    k8s_set_image: /image change/i,
    k8s_set_resources: /requests\/limits/i,
    k8s_scale: /replica scaling/i,
    k8s_delete_pod: /single-pod delete/i,
    k8s_delete_orphan: /k8s_delete_orphan/,
    k8s_rollout_undo: /roll back a Deployment/i,
    k8s_cordon: /cordon/i,
    k8s_uncordon: /uncordon/i,
    k8s_drain: /drain a node/i,
    vm_restart_service: /systemd service on a registered VM/i,
  };
  for (const action of PROPOSABLE_ACTIONS) assert.match(section, named[action], `${action} is proposable but the prompt never names it`);
  // The examples the section gives must parse — a form parseOffer cannot read is an offer that never proposes.
  for (const example of ["`Node/worker1`", "`VM/<host>`"]) {
    assert.ok(section.includes(example), `offer form ${example} is gone`);
    assert.ok(parseOffer(`[OFFER] cordon ${example}`), `${example} does not parse as an offer`);
  }
});

test("the remediation section still names the delete action the scope section now admits", () => {
  const prompt = buildStaticSystemPrompt();
  assert.match(prompt, /`k8s_delete_orphan` removes ONE abandoned object/);
  assert.match(prompt, /no delete for Secrets or PersistentVolumeClaims/i);
});

/**
 * The model cannot see whether a card gets posted — that is decided after its reply, and it
 * only learns the outcome from a `[system note]`. The prompt used to tell it to announce that
 * "an approval card will follow", so when the gate proposed nothing the model kept promising.
 * Live 2026-09-22: "An action card ... will be posted for your approval shortly", then, asked
 * where it was, "sometimes there's a brief delay in rendering the card". No card ever existed.
 */
test("the prompt never tells the model to promise a card it cannot see", () => {
  const prompt = buildStaticSystemPrompt();
  assert.doesNotMatch(prompt, /approval card for the action will follow/i);
  assert.match(prompt, /A card exists only if a `\[system note\]` says it was posted/);
  // Live 2026-09-22 after the first fix: "No approval card was posted ... This typically happens when
  // ... there's a system delay" (an invented reason), and "please delete ..." answered with "you need to
  // trigger the approval workflow by sending:" (the message already was the request; the card followed).
  assert.match(prompt, /do not explain why/i);
  assert.match(prompt, /A message that itself asks for a change IS that request/);
});

test("the prompt asks for the [OFFER] line the gate reads", () => {
  const prompt = buildStaticSystemPrompt();
  // Must match the shape parseOffer accepts: the marker, an action, a backticked ns/Kind/name.
  assert.match(prompt, /\[OFFER\] <action> `namespace\/Kind\/name`/);
  assert.match(prompt, /never make an offer as a question/i);
});

test("the prompt forbids substituting a near-match for the object asked about", () => {
  const prompt = buildStaticSystemPrompt();
  assert.match(prompt, /Never substitute a near-match/i);
  assert.match(prompt, /capped per kind/i);
});

// Cluster tour (spec 2026-10-07): the skill keys on vocabulary, never the mode tag — so the only
// thing keeping wantsTour (which routes the budget) and this skill's `when` in agreement is this.
test("every sentence wantsTour accepts also selects cluster-tour", async () => {
  const { wantsTour } = await import("../intent/index.js");
  const registry = loadSkills(resolveSkillsDir());
  const selectedFor = (text: string, mode: string) => registry.select(`[mode:${mode}]\n${text}`, new Set()).selected.map((s) => s.name);
  const sentences = ["jelasin cluster ini dong", "workload apa aja yang jalan di cluster?", "explain this cluster to me, I just joined",
                     "gambaran namespace devops-tools", "onboarding cluster dong", "jelaskan workload di namespace sample-apps",
                     "give me an overview of the namespaces",
                     // Live 2026-10-17: subject before verb, and the verb with the di- prefix.
                     "saya masih ga tau flow dari namespace sample-apps, coba dijelasin dong",
                     "im new in here, i have no idea about the cluster, can you guide me for understanding of these cluster ?"];
  for (const s of sentences) {
    assert.equal(wantsTour(s), true, s);
    assert.ok(selectedFor(s, "conversation").includes("cluster-tour"), `cluster-tour not selected for: ${s}`);
  }
});
