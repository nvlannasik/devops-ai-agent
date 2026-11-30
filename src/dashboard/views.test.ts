import { test } from "node:test";
import type { BenchRun } from "./bench.js";
import { readdir, readFile } from "node:fs/promises";
import assert from "node:assert/strict";
import { detailPage, listPage, loginPage, overviewPage, errorPage, layout, pageWindow, postmortemPage, postmortemsPage, promptPage, REFRESH_SECONDS, topologyPage, contextPage, skillPage, benchPage } from "./views.js";
import { PAGE_SIZE, parseFilters } from "./filters.js";
import { matchRoute } from "./server.js";
import { STYLES } from "./styles.js";
import { statList } from "./parts.js";
import type { ChildIncident, IncidentDetail, IncidentPage, IncidentRow, Overview, RemediationRow, Tokens } from "./queries.js";
import type { Topology } from "./topology.js";
import { buildGraph } from "./topology-graph.js";
import type { ContextView } from "./context.js";

// The shape queries.list() hands the page. The defaults are the ordinary case — one short
// page, counted exactly — so a test that is not about pagination does not have to state a
// total it does not care about.
const page = (rows: IncidentRow[], over: Partial<IncidentPage> = {}): IncidentPage => ({
  rows, hasMore: false, total: rows.length, capped: false, ...over,
});

// Stands in for the per-response value server.ts mints. Fixed here so a test can assert the
// nonce reached the markup; the real one is 16 random bytes and never repeats.
const NONCE = "test-nonce";
// The built client bundle, as the server would have loaded it. Hashed names on purpose: the
// hash is what lets the asset be cached forever, and a test that used bare names would not
// notice if the hashing were dropped. `null` is exercised separately — it is the state a
// dev server or a broken build is in, and the page has to render in it.
const ASSETS = {
  js: { path: "/assets/topology.abc12345.js", body: "//js", type: "text/javascript; charset=utf-8" },
  css: { path: "/assets/topology.def67890.css", body: "/*css*/", type: "text/css; charset=utf-8" },
  byPath: new Map<string, { path: string; body: string; type: string }>(),
};

const row: IncidentRow = {
  id: 1, created_at: new Date("2026-07-28T23:48:00Z"), resolved_at: null,
  alertname: "KubernetesContainerOomKiller", namespace: "metallb-system",
  severity: "warning", confidence: "high", root_cause: "container hit its memory limit",
};
const emptyOverview: Overview = {
  range: "30d", seriesUnit: "per day",
  weekly: [], recurring: [], totalIncidents: 0, resolvedIncidents: 0,
  mttrMs: null, severity: [],
  remediationSucceeded: 0, remediationFailed: 0, verdicts: {}, verdictsPending: 0, feedback: {},
  tokens: { calls: 0, input: 0, output: 0, cacheRead: 0, cacheCreation: 0, byBackend: [] },
  prev: { totalIncidents: 0, openIncidents: 0, mttrMs: null, feedbackTotal: 0 },
};

test("layout emits a complete document that links its one same-origin stylesheet", () => {
  const html = layout("Test", "<p>hi</p>");
  assert.match(html, /^<!doctype html>/i);
  // The sheet is a content-hashed asset now (stylesheet.ts), not ~160 KB inlined into every page.
  assert.equal([...html.matchAll(/<link rel="stylesheet" href="\/assets\/app\.[0-9a-f]{8}\.css">/g)].length, 1);
  assert.equal([...html.matchAll(/<link rel="stylesheet"/g)].length, 1, "and it is the only one");
  assert.doesNotMatch(html, /<style[\s>]/, "nothing is inlined any more");
  // no CDN: every asset is this origin's own, or the page breaks under default-src 'none'
  assert.doesNotMatch(html, /<script src=|<link[^>]+href="http/);
});

// The whole point of phase 1 is that a fresh deployment is the normal first experience.
test("every page renders on empty data without throwing", () => {
  assert.doesNotThrow(() => overviewPage(emptyOverview, []));
  assert.doesNotThrow(() => listPage(page([]), parseFilters(new URLSearchParams(""))));
  assert.match(listPage(page([]), parseFilters(new URLSearchParams(""))), /no incidents/i);
});

// THE security test at the render layer. rca is LLM output.
test("detailPage escapes the RCA instead of emitting it as markup", () => {
  const incident: IncidentDetail = {
    ...row, rca: `<img src=x onerror="alert(1)">`, channel: "C1", thread_ts: "1785282508.001",
  };
  const html = detailPage({ incident, remediations: [], feedback: [] });
  assert.doesNotMatch(html, /<img src=x/);
  assert.match(html, /&lt;img src=x/);
});

test("detailPage escapes the alert labels too", () => {
  const incident: IncidentDetail = {
    ...row, alertname: `<b>X</b>`, rca: "fine", channel: null, thread_ts: null,
  };
  assert.doesNotMatch(detailPage({ incident, remediations: [], feedback: [] }), /<b>X<\/b>/);
});

// The dashboard complements Slack rather than replacing it; the link is the join.
test("detailPage links back to the Slack thread when it knows one", () => {
  const incident: IncidentDetail = { ...row, rca: "x", channel: "C123", thread_ts: "1785282508.001" };
  assert.match(
    detailPage({ incident, remediations: [], feedback: [] }),
    /slack\.com\/app_redirect\?channel=C123&amp;message_ts=1785282508\.001/
  );
});

test("detailPage omits the Slack link when the incident has no thread", () => {
  const incident: IncidentDetail = { ...row, rca: "x", channel: null, thread_ts: null };
  assert.doesNotMatch(detailPage({ incident, remediations: [], feedback: [] }), /app_redirect/);
});

// URL-construction defect, not attribute breakout: esc() alone HTML-escapes the whole
// URL string but never URL-encodes the components, so a raw "&" or "#" from Slack
// survives into the href, the browser un-escapes "&amp;" back to "&" at click time, and
// the value grows a second live query parameter (or a fragment) that "wins" over ours.
test("detailPage URL-encodes channel/thread_ts so an embedded & cannot inject a second query parameter", () => {
  const incident: IncidentDetail = {
    ...row, rca: "x", channel: "C123", thread_ts: "1785282508.001&channel=EVILCHAN",
  };
  const html = detailPage({ incident, remediations: [], feedback: [] });
  assert.doesNotMatch(html, /channel=EVILCHAN/);
  assert.match(html, /message_ts=1785282508\.001%26channel%3DEVILCHAN/);
});

test("detailPage URL-encodes channel/thread_ts so an embedded # cannot inject a fragment", () => {
  const incident: IncidentDetail = {
    ...row, rca: "x", channel: "C123", thread_ts: "1785282508.001#evil",
  };
  const html = detailPage({ incident, remediations: [], feedback: [] });
  assert.doesNotMatch(html, /message_ts=1785282508\.001#evil/);
  assert.match(html, /message_ts=1785282508\.001%23evil/);
});

// Cross-alert correlation (Task 4): a parent's "Related alerts" section — the dashboard's view
// of the children correlate() files under the same thread (agent/correlation).
test("detailPage renders Related alerts with a link and the escaped alertname when there are children", () => {
  const incident: IncidentDetail = { ...row, rca: "x", channel: null, thread_ts: null };
  const html = detailPage({
    incident,
    remediations: [],
    feedback: [],
    children: [
      {
        id: 9,
        alertname: "SampleAppHighErrorRate",
        subjects: ["checkout-gateway"],
        created_at: new Date("2026-10-13T10:05:00Z"),
        resolved_at: null,
      } satisfies ChildIncident,
    ],
  });
  assert.match(html, /Related alerts/);
  assert.match(html, /href="\/incidents\/9"/);
  // breakable() inserts <wbr> at CamelCase humps (same as the incident list's own alertname
  // links), so the assertion tolerates it rather than asserting the literal unbroken string.
  assert.match(html, /Sample(<wbr>)?App(<wbr>)?High(<wbr>)?Error(<wbr>)?Rate/);
});

test("detailPage escapes a child's alertname in Related alerts", () => {
  const incident: IncidentDetail = { ...row, rca: "x", channel: null, thread_ts: null };
  const html = detailPage({
    incident,
    remediations: [],
    feedback: [],
    children: [
      { id: 9, alertname: "<b>X</b>", subjects: [], created_at: new Date("2026-10-13T10:05:00Z"), resolved_at: null },
    ],
  });
  assert.doesNotMatch(html, /<b>X<\/b>/);
  assert.match(html, /&lt;b&gt;X&lt;\/b&gt;/);
});

test("detailPage renders no Related alerts section when there are no children", () => {
  const incident: IncidentDetail = { ...row, rca: "x", channel: null, thread_ts: null };
  assert.doesNotMatch(detailPage({ incident, remediations: [], feedback: [] }), /Related alerts/);
  assert.doesNotMatch(detailPage({ incident, remediations: [], feedback: [], children: [] }), /Related alerts/);
});

test("detailPage renders Merged into #N for a child incident, linking to the parent", () => {
  const incident: IncidentDetail = {
    ...row, rca: "Merged into the incident in this thread (checkout-gateway).",
    channel: null, thread_ts: null, parent_id: 5,
  };
  const html = detailPage({ incident, remediations: [], feedback: [] });
  assert.match(html, /Merged into #5/);
  assert.match(html, /href="\/incidents\/5"/);
});

test("detailPage omits the Merged into line for a top-level incident", () => {
  const incident: IncidentDetail = { ...row, rca: "x", channel: null, thread_ts: null, parent_id: null };
  assert.doesNotMatch(detailPage({ incident, remediations: [], feedback: [] }), /Merged into/);
});

// Postmortem draft (migrations/015, spec 2026-10-14-postmortem-draft-design §5). The dashboard
// never writes one — `hasPostmortem` is the only thing this page knows, read by queries.ts
// directly, never through agent/postmortem/store.ts's PostmortemStore.
test("detailPage shows a Postmortem draft link only when one exists", () => {
  const incident: IncidentDetail = { ...row, rca: "x", channel: null, thread_ts: null };
  const withDraft = detailPage({ incident, remediations: [], feedback: [], hasPostmortem: true });
  assert.match(withDraft, /Postmortem draft/);
  assert.match(withDraft, /href="\/incidents\/1\/postmortem"/);

  const without = detailPage({ incident, remediations: [], feedback: [] });
  assert.doesNotMatch(without, /Postmortem draft/);
  const explicitFalse = detailPage({ incident, remediations: [], feedback: [], hasPostmortem: false });
  assert.doesNotMatch(explicitFalse, /Postmortem draft/);
});

test("listPage keeps the active filters in the form and in the pager link", () => {
  const f = parseFilters(new URLSearchParams("alertname=KubePodCrashLooping&page=2"));
  const html = listPage(page([row], { hasMore: true, total: 140 }), f);
  assert.match(html, /value="KubePodCrashLooping"/);
  assert.match(html, /page=3/);
});

test("listPage's severity select marks \"any\" selected when no severity filter is set", () => {
  const f = parseFilters(new URLSearchParams(""));
  const html = listPage(page([]), f);
  const severityBlock = html.match(/<select name="severity">([\s\S]*?)<\/select>/);
  assert.ok(severityBlock, "severity select should be present");
  assert.match(severityBlock![1], /<option value="" selected>any<\/option>/);
});

test("errorPage states the problem without leaking a stack trace", () => {
  const html = errorPage("Database unavailable", "connection refused");
  assert.match(html, /Database unavailable/);
  assert.match(html, /connection refused/);
});

// The four interpolation sites that had no test. Each of these was mutation-checked: remove
// the esc() it guards and this test goes red. Without them, escaping was pinned only on
// detailPage's rca/alertname — while incidentTable, which renders on BOTH / and /incidents
// and carries root_cause (LLM output, named as such by the spec), was unguarded.
const HOSTILE = `<img src=x onerror="alert(1)">`;

test("incidentTable escapes alertname and root_cause on the list page", () => {
  const nasty: IncidentRow = { ...row, alertname: HOSTILE, root_cause: HOSTILE };
  const html = listPage(page([nasty]), parseFilters(new URLSearchParams("")));
  assert.doesNotMatch(html, /<img src=x/);
  assert.match(html, /&lt;img src=x/);
});

test("incidentTable escapes on the overview page too, not just the list", () => {
  const nasty: IncidentRow = { ...row, alertname: HOSTILE, root_cause: HOSTILE };
  const html = overviewPage(emptyOverview, [nasty]);
  assert.doesNotMatch(html, /<img src=x/);
  assert.match(html, /&lt;img src=x/);
});

test("the severity pill escapes its label", () => {
  const nasty: IncidentRow = { ...row, severity: HOSTILE };
  const html = listPage(page([nasty]), parseFilters(new URLSearchParams("")));
  assert.doesNotMatch(html, /<img src=x/);
});

test("the remediation status pill and its params JSON are escaped", () => {
  const incident: IncidentDetail = { ...row, rca: "fine", channel: null, thread_ts: null };
  const html = detailPage({
    incident,
    remediations: [
      {
        action: "k8s_set_image",
        params: { workload: HOSTILE },
        status: HOSTILE,
        approved_by: null,
        result: null,
        created_at: new Date("2026-07-28T23:48:00Z"),
        executed_at: null,
      },
    ],
    feedback: [],
  });
  assert.doesNotMatch(html, /<img src=x/);
  assert.match(html, /&lt;img src=x/);
});

// node-postgres returns BIGSERIAL as a string, so IncidentRow.id being typed `number` is not
// a runtime guarantee — the same reasoning that made esc(p.value) a finding in svg.ts.
test("the incident link escapes its id rather than trusting the number type", () => {
  const nasty = { ...row, id: `1"><script>alert(1)</script>` as unknown as number };
  const html = listPage(page([nasty]), parseFilters(new URLSearchParams("")));
  assert.doesNotMatch(html, /<script>alert\(1\)<\/script>/);
});

// topologyPage's own review found nodeRows() and backendRows() had no escaping coverage —
// the secret-leak test in topology.test.ts proves sentinels don't leak, but its sentinels
// are plain SENTINEL-* strings with no HTML-breaking characters, so it says nothing about
// escaping. label/detail/meta and name/kind/model/route/endpoint carry
// LLM_BACKEND_<N>_NAME/_MODEL, the Slack channel id, hostnames and queue names onto an
// unauthenticated page — exactly as untrusted as everything else HOSTILE already covers.
// Putting HOSTILE in every field of one row means removing esc() from ANY one of them
// leaves it raw in the output and fails doesNotMatch, regardless of which field it was —
// each was independently mutation-checked (see task-2-report.md's "Fix section").
const baseTopology: Topology = {
  inbound: [], outbound: [], provider: "router", backends: [], capabilities: [], registryError: null,
};

test("nodeRows escapes label, detail, and meta on the topology page", () => {
  const t: Topology = {
    ...baseTopology,
    inbound: [{ label: HOSTILE, detail: HOSTILE, meta: HOSTILE, configured: true }],
  };
  const html = topologyPage(t, NONCE, ASSETS);
  assert.doesNotMatch(html, /<img src=x/);
  assert.match(html, /&lt;img src=x/);
});

test("nodeRows escapes the non-router activeClient row too", () => {
  const t: Topology = {
    ...baseTopology,
    provider: "claude",
    activeClient: { label: HOSTILE, detail: HOSTILE, meta: HOSTILE, configured: true },
  };
  const html = topologyPage(t, NONCE, ASSETS);
  assert.doesNotMatch(html, /<img src=x/);
  assert.match(html, /&lt;img src=x/);
});

// A fully-wired agent: every group the diagram can link into is populated, so a link that
// points at nothing has somewhere to be missing from.
const wiredTopology: Topology = {
  ...baseTopology,
  inbound: [{ label: "Slack", detail: "channel C1", meta: "bot token set", configured: true }],
  outbound: [
    { label: "Postgres", detail: "pg:5432/db", meta: "ssl disable", configured: true },
    { id: "llm-worker", label: "llm-worker (SQS)", detail: "req -> res", meta: "region x", configured: true },
    { id: "devops-mcp-server", label: "devops-mcp-server", detail: "stdio", meta: "stdio", configured: true },
  ],
  backends: [
    { name: "direct1", kind: "claude", model: "m", endpoint: "https://x", route: "heavy", viaWorker: false },
    { name: "worker1", kind: "private-llm", model: "m", endpoint: "sqs", route: "light", viaWorker: true },
  ],
  capabilities: [
    { name: "k8s", tools: [
      { name: "k8s_list_pods", write: false },
      { name: "k8s_restart_deployment", write: true },
    ] },
    { name: "loki", tools: [{ name: "loki_query", write: false }] },
  ],
};

// The contract between the map and the rows it links to. The map is built in the browser now,
// so this half of it is what the SERVER still owns: buildGraph() mints a node id per array
// position through rowId(), views.ts stamps the same value on the <tr>, and the two would drift
// into links that silently go nowhere with nothing else on the page breaking.
//
// Asserted by running the real graph builder over the same topology the page was rendered from
// — not by re-deriving the ids here, which would only prove rowId() is deterministic.
test("every link the map will draw lands on a row that exists on the page", () => {
  const html = topologyPage(wiredTopology, NONCE, ASSETS);
  // any element: since 2026-11-19 the targets are the list's cards and tool families, not <tr>s.
  const targets = new Set([...html.matchAll(/<[a-z0-9]+[^>]* id="([\w-]+)"/g)].map((m) => m[1]));
  const hrefs = buildGraph(wiredTopology)
    .nodes.map((n) => n.data.href)
    .filter((h): h is string => !!h)
    .map((h) => h.slice(1));

  assert.ok(hrefs.length >= 8, "each card in the map should link to its row");
  for (const h of hrefs) assert.ok(targets.has(h), `#${h} is linked but nothing on the page carries that id`);
  // and the numbering is per group, not per rendered cluster
  assert.ok(targets.has("backend-1"), "the second backend should keep its own row id");
  assert.ok(targets.has("cap-1"), "the second tool family should keep its own row id");
});

// The count answers "how much can this agent see"; the names answer "what, exactly". Both are on
// the page — the family tiles carry the counts, each family's card the names, and the write tools
// sit apart in their own box so the ones that can change the cluster cannot be missed.
test("each family lists its own tools, and sets apart the ones that can change the cluster", () => {
  const html = topologyPage(wiredTopology, NONCE, ASSETS);
  // a family is a <dialog> the tile and the map open — the map's #cap-<i> is its id
  assert.match(html, /<dialog class="topo-dialog" id="cap-0" aria-labelledby="cap-0-title"><div class="topo-split">/);
  assert.match(html, /<h2 id="cap-0-title"><code translate="no">k8s<\/code><\/h2>/);
  assert.match(html, />k8s_list_pods</);
  assert.match(html, />loki_query</);
  // the write tool has a group (and a tab) of its own, and its card is marked
  assert.match(html, /<button type="button" role="tab" class="topo-split-tab is-write"[^>]*><span>Can change the cluster<\/span>/);
  assert.match(html, /<li class="topo-tool-card is-write"[^>]*><div><code translate="no">k8s_restart_deployment<\/code>/);
  assert.match(html, /<li class="topo-tool-card"[^>]*><div><code translate="no">k8s_list_pods<\/code>/);
  // the tile: counts both halves, a real link to ?family= and the dialog it opens
  assert.match(html, /<a class="topo-tile has-write" href="\/topology\?family=k8s#tools" data-dialog="cap-0" aria-haspopup="dialog"><code translate="no">k8s<\/code><strong>2<\/strong><span>1 read · 1 write<\/span>/);
  // the close button is the dialog's own form, so the browser closes it without our script
  assert.match(html, /<form method="dialog"><button class="topo-dialog-close" aria-label="Close the k8s tools">/);
});

// Four tables used to sit here, each tuned for a narrow screen. The list is cards and chips now:
// they wrap instead of scrolling, so there is no table to take a narrow layout at all.
test("the list under the map is cards, not tables", () => {
  const html = topologyPage(wiredTopology, NONCE, ASSETS);
  const list = html.slice(html.indexOf('<div class="topo-list">'));
  assert.ok(list.length > 100, "the list renders");
  assert.doesNotMatch(list, /<table/);
  assert.match(list, /<article class="card topo-dep" id="in-0">/);
  assert.match(list, /<li id="backend-1"><strong>worker1<\/strong>/);
});

// The map is script-only since the React Flow rewrite, which makes what happens WITHOUT the
// script a decision rather than a leftover. The frame ships a sentence, the client clears it on
// a successful parse, and the four tables — which carry every fact the map draws — are
// untouched. A frame that shipped empty would look like a broken page instead of a page that
// needs JavaScript.
test("the map says it needs JavaScript, and the rest of the page does not", () => {
  const html = topologyPage(wiredTopology, NONCE, ASSETS);
  // Inline handlers and javascript: URLs stay forbidden even though a script is allowed:
  // a nonce covers the tags it is on and nothing else, so either would be dead markup that
  // only looks like it works.
  assert.doesNotMatch(html, /onclick=|javascript:/i);
  assert.match(html, /<div id="topo-root" data-fallback>/);
  assert.match(html, /needs JavaScript/);
  // the list under the map needs no script at all: links, cards and a GET form.
  assert.match(html, /<div class="topo-list">/);
  assert.match(html, /<form class="topo-search" method="get" action="\/topology"/);
});

// A dev server never bundles (npm run dev is tsx against the source), so this is a state the
// page has to render — and it must not be a blank frame nobody can diagnose from the page.
test("with no bundle built, the map is a note and the tables are untouched", () => {
  const html = topologyPage(wiredTopology, NONCE, null);
  assert.doesNotMatch(html, /<script/, "nothing to load, so nothing is asked for");
  assert.doesNotMatch(html, /<link rel="stylesheet" href="[^"]*topology/, "and no map stylesheet either");
  assert.match(html, /not built/);
  // the record is unaffected — this is the whole reason the map may degrade to a sentence
  assert.match(html, / id="backend-1"/);
  assert.match(html, />k8s_list_pods</);
});

// Two <script> tags now, and the exactness the nonce demands is unchanged: EVERY one of them
// carries the value the response's own header named. A tag the header does not cover is a tag
// the browser refuses, which on this page is an interactive map that silently is not one.
test("every script on the topology page carries the response's nonce", () => {
  const html = topologyPage(wiredTopology, NONCE, ASSETS);
  const scripts = [...html.matchAll(/<script\b[^>]*>/g)].map((m) => m[0]);
  assert.equal(scripts.length, 2, "the data block and the bundle, and nothing else");
  for (const tag of scripts) assert.match(tag, new RegExp(`nonce="${NONCE}"`), tag);

  // The data block is INERT: application/json is never executed, so the topology — which
  // carries operator-supplied strings — cannot become script however it is escaped.
  assert.match(html, /<script type="application\/json" id="topo-data" nonce="[^"]+">/);
  // The bundle is the only thing fetched, and it is the hashed path the server minted.
  assert.match(html, /<script src="\/assets\/topology\.abc12345\.js" nonce="[^"]+" defer><\/script>/);
  // both sit after the mount they operate on
  assert.ok(html.indexOf("<script") > html.indexOf(`id="topo-root"`), "the scripts follow their markup");
});

// The one place operator-supplied text crosses into a <script> element. It is inert by type,
// but a raw </script> inside any string would still close the element early and drop the rest
// of the topology into the document AS MARKUP.
test("the data block escapes its way out of a script-closing string", () => {
  const nasty: Topology = {
    ...wiredTopology,
    inbound: [{ label: `</script><img src=x onerror=alert(1)>`, detail: "d", meta: "m", configured: true }],
  };
  const html = topologyPage(nasty, NONCE, ASSETS);
  assert.doesNotMatch(html, /<\/script><img/, "the element must not be closed by its own payload");
  // `onerror=` is deliberately NOT what is asserted: the tables below render the same label,
  // escaped, so the string is legitimately present as text. What must never appear is the tag.
  assert.doesNotMatch(html, /<img/, "the payload must not reach the document as markup");
  assert.match(html, /&lt;img/, "...but it should still be READABLE as the text it is");

  // ...and what is left is still JSON, parsed the way the client parses it.
  const block = /<script type="application\/json" id="topo-data"[^>]*>([\s\S]*?)<\/script>/.exec(html);
  assert.ok(block, "the data block should render");
  const parsed = JSON.parse(block![1]!) as Topology;
  assert.equal(parsed.inbound[0]!.label, nasty.inbound[0]!.label, "escaping is reversible, not lossy");
});

// The zoom toolbar is React Flow's <Controls> and is mounted by the client, so the server must
// ship NO controls of its own. It used to render a hidden one for the script to reveal; leaving
// that behind would be three buttons that never gain a listener.
test("the server ships no map controls of its own", () => {
  const html = topologyPage(wiredTopology, NONCE, ASSETS);
  assert.doesNotMatch(html, /data-zoom=/, "the old toolbar is gone, not merely hidden");
  assert.doesNotMatch(html, /name="topo-zoom"/, "and so is the radio scale control");
  // The frame is a mount point and NOTHING else. The legend moved into the bundle with the
  // card styling (client/legend.tsx) — it has to call the same cardClass() the cards do, or its
  // swatches become a hand-copied set of Tailwind strings, which is the drift the swatch rule
  // exists to prevent. Anything the server rendered inside the mount, React discards.
  assert.match(html, /<div class="card flush topo-frame">/);
  assert.doesNotMatch(html, /topo-legend|topo-swatch/, "the key is the client's now");
});

// The rest of the dashboard gets no script-src at all (see csp() in server.ts). A script that
// leaked into layout() would be inert there — and a silent, permanent bug on every page.
test("no page but topology carries a script", () => {
  assert.doesNotMatch(layout("Test", "<p>hi</p>"), /<script/);
  assert.doesNotMatch(overviewPage(emptyOverview, [row]), /<script/);
  assert.doesNotMatch(listPage(page([row]), parseFilters(new URLSearchParams(""))), /<script/);
  assert.doesNotMatch(loginPage(), /<script/);
  assert.doesNotMatch(errorPage("Nope", "no"), /<script/);
});

// ---------- sign-in ----------

test("the sign-in page asks for one thing and offers no way around it", () => {
  const html = loginPage();
  assert.match(html, /<form method="post" action="\/login"/);
  assert.match(html, /<input id="password" name="password" type="password"/);
  assert.match(html, /autocomplete="current-password"/);
  assert.match(html, /<label for="password">/, "the field is labelled, not placeholder-only");
  // Nothing to navigate to and no session to end: the nav and the Sign out button would
  // both be controls that cannot do anything from here. Matched as markup — the prose of
  // the inline stylesheet mentions both by name.
  assert.doesNotMatch(html, /<nav\b|<form class="signout"/);
  assert.doesNotMatch(html, /<script|onclick=|javascript:/i);
});

test("a sign-in error names the next move and not which half was wrong", () => {
  const html = loginPage({ error: "That password is not right. Check it and try again." });
  assert.match(html, /<p class="formerror" role="alert">/, "a screen reader must be told, not just shown");
  assert.match(html, /That password is not right/);
});

test("the page carries `next` forward, escaped, and drops a useless one", () => {
  const html = loginPage({ next: `/incidents?q=a"b` });
  assert.match(html, /<input type="hidden" name="next" value="\/incidents\?q=a&quot;b">/);
  // "/" is where an empty next lands anyway — a hidden field saying so is markup that
  // exists to restate the default.
  assert.doesNotMatch(loginPage({ next: "/" }), /name="next"/);
  assert.doesNotMatch(loginPage(), /name="next"/);
});

test("signed-in pages offer a way out, and the footer no longer claims there is no lock", () => {
  const html = layout("Test", "<p>hi</p>");
  assert.match(html, /<form class="signout" method="post" action="\/logout">/);
  // GET would let any page anywhere sign an operator out by linking an image at it.
  assert.doesNotMatch(html, /<a[^>]+href="\/logout"/);
  assert.doesNotMatch(html, /No authentication/i);
  assert.match(html, /This session ends after \d+ hours/);
});

// ---------- overview: figures, cost, and the analysis ----------

const tokens: Tokens = {
  calls: 412,
  input: 1_204_889, output: 88_310, cacheRead: 950_004, cacheCreation: 12_003,
  byBackend: [
    { backend: "private-llm", model: "qwen3-32b", calls: 380, input: 1_100_000, output: 80_000, cacheRead: 0, cacheCreation: 0 },
    { backend: "claude", model: "claude-opus-5", calls: 32, input: 104_889, output: 8_310, cacheRead: 950_004, cacheCreation: 12_003 },
  ],
};

// Where a section heading starts. These assertions are about the ORDER of the sections, so
// they must not also pin the heading's internal markup — a glyph moving in or out of the
// caption is not a change to the page's sequence, and matching on `<h2>Token usage</h2>` made
// every one of them fail for that reason.
const sectionAt = (html: string, title: string): number => {
  const at = html.indexOf(`${title}</span></h2>`);
  assert.notEqual(at, -1, `no section heading named ${title}`);
  return at;
};

// The state panel is the first thing on the page and the hero follows it: the question that can
// be urgent ("how many are still open") is answered in the first line, not under a chart. The
// assertion is positional because "present somewhere" is exactly what it was before the move.
test("the state panel opens the page, above the chart card", () => {
  const html = overviewPage(emptyOverview, []);
  const panel = html.indexOf(`<dl class="stats">`);
  const chart = html.indexOf(`class="card chart-card"`);
  assert.ok(panel !== -1 && chart !== -1);
  assert.ok(panel < chart, "the figures come first");
  const head = html.indexOf(`<header class="page-head">`);
  assert.ok(head !== -1 && head < panel, "and the page's title row labels them");
  // The chart card holds the count and its series and nothing else. While the figures shared
  // its frame they read as a caption to the chart.
  const cardHtml = html.slice(chart, html.indexOf("</section>", chart));
  assert.match(cardHtml, /class="chart-head"[\s\S]*class="chart"/, "the count sits above the chart");
  assert.doesNotMatch(cardHtml, /<dl class="stats">/, "the figures do not");
});

// Four figures, one shelf, four columns — the grid is a fixed 4 → 2 → 1 ladder, so a fifth
// figure would wrap alone onto a second row and read as a category of its own.
//
// The sub-line rule is the other half of the same layout contract: a stat's value is anchored to
// the FLOOR of its tile, which is what keeps a row of figures on one line when the captions wrap
// differently — but it anchors the sub-line with it, so a shelf that gives three figures a
// sub-line and the fourth none puts that fourth value a line above its neighbours.
// Matches the variants too (`stats facts`): a variant changes how a stacked tile lays out, not
// what a shelf is allowed to hold.
// The opening tag is KEPT in each slice: the variant is on the class, and a caller has to be
// able to tell a four-wide shelf from the two-wide `pair` that lives inside a panel.
const shelvesOf = (html: string): string[] =>
  [...html.matchAll(/<dl class="stats[^"]*">[\s\S]*?<\/dl>/g)].map((m) => m[0]);

test("every stat shelf holds four figures, and a shelf's sub-lines are all or none", () => {
  const pages = [
    overviewPage({ ...emptyOverview, tokens }, []),
    detailPage({ incident: { ...row, rca: null, channel: null, thread_ts: null }, remediations: [], feedback: [] }),
  ];
  const shelves = pages.flatMap(shelvesOf);
  assert.equal(
    shelves.length, 3,
    "the state panel, the outcomes pair, the incident fact bar"
  );
  for (const shelf of shelves) {
    const stats = shelf.split(`<div class="stat"`).slice(1);
    // Four, or the two-wide `pair` variant that lives inside a panel. Never three and never
    // five: the ladder only ever halves, so anything else orphans a tile on a row of its own.
    const pair = shelf.startsWith(`<dl class="stats pair">`);
    assert.equal(stats.length, pair ? 2 : 4, shelf.slice(0, 40));
    const withSub = stats.filter((s) => s.includes("<span>")).length;
    assert.ok(
      withSub === 0 || withSub === stats.length,
      `shelf mixes ${withSub} sub-lines into ${stats.length} figures`
    );
  }
});

// Open incidents are the one figure on the page that can be bad news, and the only one that
// carries a tone. A tone on every tile is a tone on none.
test("open incidents wear the severity spine, and only while any are open", () => {
  // Scoped to the shelf, so nothing else on the page that carries a tone is counted.
  const shelf = (html: string): string =>
    html.slice(html.indexOf(`<dl class="stats">`), html.indexOf("</dl>"));

  const busy = shelf(overviewPage({ ...emptyOverview, totalIncidents: 10, resolvedIncidents: 7 }, []));
  assert.match(busy, /<div class="stat" data-tone="critical" data-linked data-lead><dt>[\s\S]*?>Open<\/span>[\s\S]*?<dd>3/);
  assert.equal(busy.match(/data-tone=/g)?.length, 1, "nothing else on the shelf is toned");

  const quiet = shelf(overviewPage({ ...emptyOverview, totalIncidents: 10, resolvedIncidents: 10 }, []));
  assert.match(quiet, /<div class="stat" data-linked data-lead><dt>[\s\S]*?>Open<\/span>[\s\S]*?<dd>0/, "no tone when nothing is open");
  assert.doesNotMatch(quiet, /data-tone=/);
});

// The filled tile is the page's one loud surface, so there is one — on the overview's Open
// count, which is the figure an on-call reader came for. Two filled tiles are two headlines.
test("exactly one tile leads, and it is the open count", () => {
  for (const view of [
    { ...emptyOverview, totalIncidents: 10, resolvedIncidents: 7 },
    { ...emptyOverview, totalIncidents: 10, resolvedIncidents: 10 },
  ]) {
    const html = overviewPage(view, []);
    const body = html.slice(html.indexOf("</head>"));
    assert.equal(body.match(/ data-lead/g)?.length, 1);
    assert.match(body, /<div class="stat"[^>]* data-lead><dt>[\s\S]*?>Open<\/span>/);
  }
  // statList() emits it only when asked: a shelf that names no lead has none.
  assert.doesNotMatch(statList([{ label: "A", value: "1" }, { label: "B", value: "2", href: "/x", hrefLabel: "x" }]), /data-lead/);
  assert.match(statList([{ label: "A", value: "1", lead: true }]), /<div class="stat" data-lead>/);
});

test("the page reads state → volume → three panels → the tables", () => {
  const html = overviewPage({ ...emptyOverview, tokens }, [row]);
  const at = (needle: string): number => {
    const i = html.indexOf(needle);
    assert.ok(i !== -1, `missing ${needle}`);
    return i;
  };
  const order = [
    at(`<dl class="stats">`),
    at(`class="card chart-card"`),
    at(`<div class="panels">`),
    at(`<h2 class="card-title">Outcomes</h2>`),
    at(`<h2 class="card-title">Token usage</h2>`),
    at(`<h2 class="card-title">Most recurring</h2>`),
    at(`<h2 class="card-title">Recent incidents</h2>`),
    at(`<h2 class="card-title">Token usage by backend</h2>`),
  ];
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
  // three panels, never two or four: the grid places them by position (two stacked, one beside)
  const trio = html.slice(at(`<div class="panels">`), at(`<h2 class="card-title">Recent incidents</h2>`));
  assert.equal([...trio.matchAll(/<section class="card">/g)].length, 3);
});

test("token usage totals the window and breaks it down by backend AND model", () => {
  const html = overviewPage({ ...emptyOverview, tokens }, []);
  // The headline is abbreviated to fit a third of a row; the exact figure and the call count
  // are the line under it, so nothing is rounded away.
  assert.match(
    html,
    /<p class="figure"><b>1\.29M<\/b><span>1,293,199 tokens over 412 calls<\/span><\/p>/,
    "input + output, abbreviated over the exact count and the calls"
  );
  assert.match(html, /950k cache reads · 12\.0k written|950k cache reads · 12k written/);
  // input against output as one bar, each share also written out
  assert.match(html, /<span class="share-name">Input<\/span><span class="share-n">[^<]+ · \d+%<\/span>/);
  assert.match(html, /<span class="share-name">Output<\/span><span class="share-n">[^<]+ · \d+%<\/span>/);
  // the model is what the router question is actually about — a heavy backend answering
  // what a light one could have is only visible if the model is on the row
  assert.match(html, /qwen3-32b/);
  assert.match(html, /claude-opus-5/);
  assert.equal(
    [...html.matchAll(/data-label="Backend">(?:private-llm|claude)<\/td>/g)].length,
    2
  );
});

// With no calls there is nothing to break down: the panel says so and the table is not drawn.
test("a window with no LLM calls has an empty token panel and no backend table", () => {
  const html = overviewPage(emptyOverview, []);
  assert.match(html, /No LLM calls recorded in this window\./);
  assert.doesNotMatch(html, /Token usage by backend/);
});

// The recurring panel is rows, not a table: name linking into the filtered list, where and
// when under it, the count at the end.
test("most recurring is a ranked list whose names lead to the incidents behind them", () => {
  const html = overviewPage(
    { ...emptyOverview, recurring: [{ alertname: "Kube&Crash", namespace: "prod", n: 23, last_seen: new Date("2026-07-28T21:30:00Z") }] },
    []
  );
  assert.match(html, /<ol class="rank"><li><div><a href="\/incidents\?alertname=Kube%26Crash">/);
  assert.match(html, /<span class="rank-n">×23<span class="sr-only"> times<\/span><\/span>/);
  assert.match(overviewPage(emptyOverview, []), /Nothing has recurred\./);
});

// A fresh deployment has an empty llm_usage table, and a zero-row table with five headers
// reads as a broken query rather than a quiet system.
test("token usage names the absence instead of rendering an empty table", () => {
  const html = overviewPage(emptyOverview, []);
  assert.match(html, /No LLM calls recorded in this window/);
  assert.doesNotMatch(html, /Backend<\/th>/);
});

// backend and model come from LLM_BACKEND_<N>_* env vars — the same trust level as every
// other operator-supplied string on the topology page.
test("the token table escapes the backend and model names", () => {
  const html = overviewPage(
    {
      ...emptyOverview,
      tokens: {
        ...tokens,
        byBackend: [{ backend: HOSTILE, model: HOSTILE, calls: 1, input: 1, output: 1, cacheRead: 0, cacheCreation: 0 }],
      },
    },
    []
  );
  assert.doesNotMatch(html, /<img src=x/);
  assert.match(html, /&lt;img src=x/);
});

// The join between detailPage and rca.ts. rca.test.ts pins the parser; this pins that the
// page actually routes the RCA through it rather than printing the mrkdwn it was given.
test("detailPage renders the RCA as sections, not as a wall of asterisks", () => {
  const rca = [
    "*🔴 Severity:* `Critical`",
    "",
    "*📍 Root Cause*",
    "The memory limit sits below the working set.",
    "",
    "*📊 Evidence*",
    "• Restarted 14 times, reason OOMKilled — _k8s_list_pods_ `prod/api-gateway`",
    "",
    "*🔧 Recommended Actions*",
    "1. *Immediate:* raise the limit to 512Mi",
  ].join("\n");
  const html = detailPage({ incident: { ...row, rca, channel: null, thread_ts: null }, remediations: [], feedback: [] });
  assert.match(html, /<h3 class="rca-head">Root Cause<\/h3>/);
  assert.match(html, /<th role="columnheader">Finding<\/th><th role="columnheader">Source<\/th>/);
  assert.match(html, /<th role="columnheader">Horizon<\/th><th role="columnheader">Action<\/th>/);
  assert.match(html, /<dt>Severity<\/dt>/);
  // and the source markers are gone from the visible text, not merely re-printed
  assert.doesNotMatch(html, /\*📍 Root Cause\*/);
});

// The stacked layout captions each cell from its own data-label, so the caption and the column
// header are two copies of one string in two places. Nothing else notices when they drift: the
// page keeps rendering, the desktop header stays right, and the phone quietly labels Result
// with "Approved by". Every stacked cell must carry a label, and every label must be a header.
test("a stacked table's captions are its headers", () => {
  const html = detailPage({
    incident: { ...row, rca: null, channel: null, thread_ts: null },
    remediations: [{
      id: 1, action: "k8s_scale", params: { replicas: 3 }, status: "succeeded",
      approved_by: "U1", result: "applied", executed_at: new Date("2026-07-28T23:50:00Z"),
    } as RemediationRow],
    feedback: [{
      slack_user: "anna", confirmed_root_cause: "limit too low", action_taken: "raised it",
      outcome: "resolved", created_at: new Date("2026-07-28T23:55:00Z"),
    } as FeedbackRow],
  });

  // Both variants, because the invariant is the same one: a caption comes from the cell's own
  // data-label, so the only thing that can make it wrong is naming a column the table lacks.
  for (const t of html.matchAll(/<table role="table" data-stack(?: data-pairs)?>([\s\S]*?)<\/table>/g)) {
    const heads = [...t[1].matchAll(/<th role="columnheader">([^<]*)<\/th>/g)].map((m) => m[1]);
    const labels = [...t[1].matchAll(/<td role="cell"[^>]*data-label="([^"]*)"/g)].map((m) => m[1]);
    assert.ok(heads.length > 0, "a stacked table with no headers has nothing to caption from");
    assert.equal(labels.length % heads.length, 0, "a row is missing a captioned cell");
    for (const l of labels) assert.ok(heads.includes(l), `caption ${l} names no column of this table`);
  }
  // both tables opted in — a five-column record is the case this exists for
  assert.equal([...html.matchAll(/<table role="table" data-stack>/g)].length, 2);
});

// `pairs` is the stack with the caption moved beside the value, so it must carry BOTH attributes:
// the stylesheet's stack block does the work and the pairs block only overrides two declarations.
// Emitting `data-pairs` alone would silently leave a table that never stacks at all.
test("a table of short values is a stack with its captions beside them", () => {
  const html = overviewPage(
    {
      ...emptyOverview,
      tokens,
      recurring: [
        { alertname: "KubePodCrashLooping", namespace: "prod", n: 23, last_seen: new Date("2026-07-28T21:30:00Z") },
      ],
    },
    []
  );
  const pairs = [...html.matchAll(/<table role="table" data-stack data-pairs>([\s\S]*?)<\/table>/g)];
  assert.equal(pairs.length, 1, "token usage by backend");
  assert.doesNotMatch(html, /<table role="table" data-pairs/, "pairs without stack never stacks");

  // Same caption/header rule as the plain stack — the two tables differ in where the caption
  // sits, never in where it comes from.
  for (const t of pairs) {
    const heads = [...t[1].matchAll(/<th role="columnheader">([^<]*)<\/th>/g)].map((m) => m[1]);
    const labels = [...t[1].matchAll(/<td role="cell"[^>]*data-label="([^"]*)"/g)].map((m) => m[1]);
    assert.equal(labels.length % heads.length, 0, "a row is missing a captioned cell");
    for (const l of labels) assert.ok(heads.includes(l), `caption ${l} names no column of this table`);
  }
  // The alert name is the longest string on the page and takes the same wrap points the
  // incident list gives it, inside the anchor that leads to the list filtered to it.
  assert.match(html, /<ol class="rank"><li><div><a href="[^"]*">Kube<wbr>Pod<wbr>Crash<wbr>Looping</);
});

// Severity and Confidence arrive as sections; rendered as sections they spend a heading and a
// full-width panel each on one word. rca.ts promotes the one-line ones onto the field strip,
// and the stylesheet only styles a strip — so if the promotion stops happening the page still
// renders, just three screens tall on a phone. Pinned from the page, not the parser, because
// this is the join the reader sees.
test("a one-line verdict is a field, an argued one keeps its section", () => {
  const terse = detailPage({
    incident: { ...row, rca: "*Root Cause*\nThe limit is too low.\n\n*Severity*\ncritical\n\n*Confidence*\nhigh — the exit code agrees.", channel: null, thread_ts: null },
    remediations: [], feedback: [],
  });
  assert.match(terse, /class="rca-fields verdicts"/);
  assert.match(terse, /<dt>Severity<\/dt><dd>critical<\/dd>/);
  assert.doesNotMatch(terse, /<h3 class="rca-head">Severity<\/h3>/);

  const argued = detailPage({
    incident: { ...row, rca: "*Root Cause*\nThe limit is too low.\n\n*Severity*\ncritical\n\n*Confidence*\n• the exit code says OOMKilled\n• the memory series agrees", channel: null, thread_ts: null },
    remediations: [], feedback: [],
  });
  assert.match(argued, /<h3 class="rca-head">Confidence<\/h3>/, "two bullets are an argument, and an argument keeps its panel");
});

test("an incident with no RCA says so rather than rendering an empty analysis", () => {
  const html = detailPage({
    incident: { ...row, rca: "   ", channel: null, thread_ts: null },
    remediations: [], feedback: [],
  });
  assert.match(html, /No analysis recorded/);
});

test("backendRows escapes name, kind, model, route, and endpoint", () => {
  const t: Topology = {
    ...baseTopology,
    backends: [
      {
        name: HOSTILE, kind: HOSTILE as unknown as Topology["backends"][number]["kind"],
        model: HOSTILE, endpoint: HOSTILE,
        route: HOSTILE as unknown as Topology["backends"][number]["route"],
        viaWorker: false,
      },
    ],
  };
  const html = topologyPage(t, NONCE, ASSETS);
  assert.doesNotMatch(html, /<img src=x/);
  assert.match(html, /&lt;img src=x/);
});

// ---------- the rail ----------

// The stylesheet is inlined into every page and names every class the markup does, so a
// The head carries the title, the metas and the stylesheet link, none of which is the page.
// Everything below asserts against the BODY. (When the sheet was inlined this split on
// </style>, because a doesNotMatch against the whole document was always satisfied by the CSS.)
const bodyOf = (html: string): string => html.split("</head>")[1] ?? "";


test("the rail carries every destination as an icon beside a text label", () => {
  const html = layout("Test", "<p>hi</p>");
  assert.match(html, /<header class="rail">/);
  assert.match(html, /<nav aria-label="Primary">/);
  for (const [href, label] of [["/", "Overview"], ["/incidents", "Incidents"], ["/topology", "Topology"], ["/context", "Context"]]) {
    assert.match(html, new RegExp(`<a href="${href.replace("/", "\\/")}"[^>]*><svg class="ico"[\\s\\S]*?<span class="lbl">${label}<\\/span>`));
  }
});

// The rail goes icon-only below 30rem by CLIPPING .lbl, not by removing it. That only stays
// accessible while the text is in the markup and the glyph beside it is decorative — an icon
// that announced itself would give the link two names, one of them a drawing.
test("every icon is decorative and every label stays in the markup", () => {
  const html = layout("Test", "<p>hi</p>");
  const icons = [...html.matchAll(/<svg class="ico"[^>]*>/g)];
  assert.equal(
    icons.length, 17,
    "the drawer's two states, the brand mark twice (top bar and rail) and thirteen destinations"
  );
  for (const [tag] of icons) {
    assert.match(tag, /aria-hidden="true"/);
    assert.match(tag, /focusable="false"/, "IE-era focusability still ships in some engines");
  }
  assert.equal([...html.matchAll(/<span class="lbl">/g)].length, 14);
});

// ---------- section glyphs ----------

// Every page's headings, so a glyph added to one page and forgotten on another fails here.
const everyPage = (): [string, string][] => [
  ["overview", overviewPage({ ...emptyOverview, tokens }, [row])],
  ["detail", detailPage({ incident: { ...row, rca: "x", channel: "C1", thread_ts: "1.0" }, remediations: [], feedback: [] })],
  ["topology", topologyPage(baseTopology, NONCE, ASSETS)],
  ["context", contextPage(CTX)],
  ["skill", skillPage(CTX.skills[1]!)],
];

// h2's own gap is the distance out to the hairline. Reusing it between a glyph and the word
// the glyph labels put 16px there and the two stopped reading as one thing — so the pair is
// wrapped in .sec and it is the wrapper, not the icon, that h2 spaces. A heading that puts
// the icon back as a direct child of h2 renders with that gap and passes every other test.
test("every section heading pairs its glyph with its label inside one flex item", () => {
  for (const [page, html] of everyPage()) {
    const headings = [...html.matchAll(/<h2>[\s\S]*?<\/h2>/g)].map(([h]) => h);
    // The overview's panels name themselves inside the card instead (cardHead).
    assert.ok(headings.length > 0 || html.includes(`<h2 class="card-title">`), `${page} has no section headings`);
    for (const h of headings) {
      assert.match(h, /^<h2><span class="sec"><svg class="ico"[\s\S]*?<\/svg>[^<]+<\/span>/, `${page}: ${h}`);
    }
  }
});

// Same contract as the rail's icons, enforced across every glyph the dashboard now draws:
// decorative, and no colour of its own. Both matter for a different reason — an icon that
// announced itself would give a heading two names, and a hard-coded fill would spend colour
// on decoration when colour is reserved here for severity, focus, and where you are.
test("every glyph on every page is decorative and inherits its colour", () => {
  for (const [page, html] of everyPage()) {
    const icons = [...html.matchAll(/<svg class="ico"[^>]*>/g)].map(([t]) => t);
    assert.ok(icons.length > 4, `${page} draws only the rail's icons`);
    for (const tag of icons) {
      assert.match(tag, /aria-hidden="true"/, `${page}: ${tag}`);
      assert.match(tag, /focusable="false"/, `${page}: ${tag}`);
      assert.match(tag, /stroke="currentColor"/, `${page}: ${tag}`);
      assert.doesNotMatch(tag, /fill="(?!none)/, `${page}: a glyph must not carry its own colour`);
    }
  }
});

// A stat is a label, a figure and a sub-line. The label opens the <dt> as escaped text; the glyph
// chip that used to sit before it went in the unslop pass of 2026-12-01.
test("a stat opens with its label as text, and no glyph", () => {
  const html = overviewPage({ ...emptyOverview, tokens }, []);
  assert.match(html, /<dt><span class="lbl">Mean time to resolve<\/span>/);
  assert.doesNotMatch(html, /<dt><span class="kpi-icon"/);
});

test("the rail marks where you are, and marks it once", () => {
  const html = layout("Incidents", "<p>hi</p>", { current: "/incidents" });
  assert.match(html, /<a href="\/incidents" aria-current="page">/);
  // matched on the link AND the value: the theme links carry aria-current="true", as .seg does
  assert.equal([...html.matchAll(/<a href="[^"]*" aria-current="page">/g)].length, 1);
  // "/" is the default argument, so a page that forgets to name itself must not light up
  // the Overview link — the reader would be told they are somewhere they are not.
  assert.doesNotMatch(layout("Test", "<p>hi</p>"), /<a href="[^"]*" aria-current="page"/);
});

// The grid is `--rail-w 1fr`; with no rail rendered the first column would still be reserved,
// opening the page 13.5rem short of the left edge. body.bare is what collapses it.
test("a bare page renders no rail and says so on the body", () => {
  const html = loginPage();
  assert.match(html, /<body class="bare">/);
  assert.doesNotMatch(html, /<header class="rail">/);
  assert.match(layout("Test", "<p>hi</p>"), /<body>/, "a signed-in page is not bare");
});

test("the skip link stays first in the document, ahead of the rail", () => {
  const html = layout("Test", "<p>hi</p>");
  assert.ok(html.indexOf(`<a class="skip"`) < html.indexOf(`<header class="rail">`));
});

// The rail put main inside a flex column, and a flex item with an auto cross-axis margin does
// not stretch — it takes fit-content, floored at min-content. On a phone that is the width of
// the widest table, so main grew past the viewport and the whole page scrolled sideways while
// .table-wrap scrolled nothing. min-width alone does not fix it; the definite width does.
test("main and the footer are pinned to the pane rather than to their content", () => {
  for (const sel of ["main", "footer.bottom"]) {
    const rule = STYLES.match(new RegExp(`^${sel} \\{([^}]*)\\}`, "m"));
    assert.ok(rule, `no ${sel} rule to check`);
    assert.match(rule[1], /width: 100%/, `${sel} would take its fit-content width`);
    assert.match(rule[1], /min-width: 0/, `${sel} would be floored at its min-content width`);
  }
});

// The incident page used to buy a 58rem reading column with `.pane:has(.prose)`. It applied to
// the PAGE, so above ~1180px the fact strip and both record tables froze at that width too and
// the page stopped answering the screen — measured 928px of main at both 1440 and 1920. A
// measure that stops the figures growing to shorten the sentences is charged to the wrong block.
// If a line-length ceiling comes back it belongs on the text, inside .doc.
test("no page-wide measure is charged for the RCA's line length", () => {
  // The RULE, not the name: a comment may still mention where the measure used to live.
  assert.doesNotMatch(
    STYLES,
    /^\.pane:has\(\.prose\)/m,
    "the page is capped for the sake of its prose again"
  );
  const incident: IncidentDetail = {
    ...row, rca: "the container hit its limit", channel: "C1", thread_ts: "1785282508.001",
  };
  assert.match(
    detailPage({ incident, remediations: [], feedback: [] }),
    /class="prose/,
    "the RCA still marks its prose — a later text-level measure has this to hang on"
  );
});

// Below 46rem the stylesheet lays each incident row out as a card, and it does that by placing
// cells BY NAME. Three couplings have to hold together or the layout silently comes apart: every
// cell the rules place must exist, the rules must be scoped to this table (the remediation and
// feedback tables have different columns), and the table has to carry explicit roles — changing
// a <tr>'s display is what costs a table its semantics, and the roles are what survive it.
test("the incident table can become cards: named cells, scoped rules, roles intact", () => {
  const html = listPage(page([row]), parseFilters(new URLSearchParams("")));

  for (const cell of ["when", "primary", "ns", "sev", "state"]) {
    assert.match(html, new RegExp(`class="${cell}[ "]`), `no .${cell} cell for the card layout to place`);
    assert.match(
      STYLES,
      new RegExp(`table\\[data-cards\\] td\\.${cell}`),
      `.${cell} is rendered but the card layout never places it`
    );
  }
  assert.match(html, /<table role="table" data-cards>/, "only this table opts into the card layout");
  // Roles at every level or none: a role="table" whose rows have lost theirs is worse than
  // leaving the semantics to the display, because it claims a structure that is not there.
  for (const r of [/<thead role="rowgroup">/, /<tbody role="rowgroup">/, /<tr role="row"/, /<td role="cell"/, /<th role="columnheader">/]) {
    assert.match(html, r, `the role chain is broken at ${r}`);
  }
  // and the tables that did NOT ask for it keep the plain markup
  const detail = detailPage({
    incident: { ...row, rca: null, channel: null, thread_ts: null },
    remediations: [{
      id: 1, action: "k8s_scale", params: {}, status: "succeeded",
      approved_by: "U1", result: "applied", executed_at: new Date("2026-07-28T23:50:00Z"),
    } as RemediationRow],
    feedback: [],
  });
  assert.doesNotMatch(detail, /<table role="table" data-cards>[\s\S]*k8s_scale/, "remediation is not a card table");
});

// The width at which a table stops being a table is a number in a container query, and the
// only thing that can check it is arithmetic against the other number like it. Both blocks
// answer the same question — five columns no longer fit — so they answer it at the same width,
// and the pair is asserted rather than the value: 46rem is measured from the labels and cells
// these tables actually hold, and re-measuring it should move both or neither. It was 40rem on
// the record tables, and the 6rem between them was a band where .table-wrap did the one thing
// these blocks exist to prevent: scrolled Executed and When out of sight.
const queryAbove = (marker: string): number => {
  const at = STYLES.indexOf(marker);
  assert.ok(at > 0, `${marker} is not in the stylesheet — the layout it belongs to is gone`);
  const q = [...STYLES.slice(0, at).matchAll(/@container page \(max-width: ([\d.]+)rem\)/g)].pop();
  assert.ok(q, `${marker} is not inside a container query any more`);
  return Number(q[1]);
};

test("a record table stops being a table at the same width the incident list does", () => {
  assert.equal(queryAbove("table[data-stack] tbody td::before"), queryAbove("table[data-cards] thead"));
});

// What sets a record table's floor is its HEADER row, not its values: five nowrap captions in
// tracked-out uppercase ("Confirmed root cause" is twenty characters) demand more width than
// the sentences underneath them do, and the wrapper answers with a sideways scroll. A scan
// list keeps nowrap — there the captions are one line the eye runs along.
test("only a record table lets its headers wrap", () => {
  assert.match(STYLES, /table\[data-stack\] th \{[^}]*white-space: normal/);
  const base = STYLES.match(/^th \{([^}]*)\}/m);
  assert.ok(base, "no base th rule to check");
  assert.match(base[1], /white-space: nowrap/, "a list's headers still hold their line");
});

// Flex shrinks every item by its share, and the nav is the one item that cannot absorb a cut:
// its links are nowrap, so narrowing them only spills them past the right edge and takes the
// document sideways with them. Between 481 and 555px that was the whole cause of a horizontal
// scrollbar on every page of the dashboard. The brand is what gives way — it is the only item
// in the bar built to be cut, and it already carries the ellipsis to show it.
// The brand moved out of the rail and into the top bar, where it is the item built to be cut:
// it has the ellipsis, so it is what absorbs a squeeze rather than the controls beside it.
test("the brand is what gives way, wherever it sits", () => {
  const brand = STYLES.match(/^\.brand \{([^}]*)\}/m);
  assert.ok(brand, "no .brand rule to check");
  assert.match(brand[1], /min-width: 0/);
  // The ellipsis is on the NAME, not on the lock-up. .brand is a flex container, and
  // text-overflow acts on a block's own inline content: declared on the container it did
  // nothing, and at 390px the name was cut mid-letter ("devops-ai-age") with no mark saying so.
  assert.doesNotMatch(brand[1], /text-overflow/, "an ellipsis on a flex container is a no-op");
  const name = STYLES.match(/^\.brand > span:last-child \{([^}]*)\}/m);
  assert.ok(name, "no rule for the brand's name to check");
  assert.match(name[1], /min-width: 0/);
  assert.match(name[1], /overflow: hidden/);
  assert.match(name[1], /text-overflow: ellipsis/);
  // Its glyph tile must not shrink with it: a squeezed 4px tile is a rendering fault, not a mark.
  assert.match(STYLES, /\.brand-mark \{[^}]*flex: 0 0 auto/);
  // And when the rail lies down across the top, sign-out holds its size for the same reason.
  assert.match(STYLES, /form\.signout \{[^}]*flex: 0 0 auto/);
  // The page's own controls wrap under the title rather than running into the gutter.
  assert.match(STYLES, /\.page-tools \{[^}]*flex-wrap: wrap[^}]*max-width: 100%/);
});

// One brand, two homes, never both at once: the rail's copy above 60rem, the top bar's below.
test("the top bar exists only where the rail is not a column", () => {
  assert.match(STYLES, /^\.topbar \{[^}]*display: none/m);
  assert.match(STYLES, /@media \(max-width: 60rem\) \{\n  \.topbar \{ display: flex; \}\n  \.rail \.brand \{ display: none; \}\n\}/);
  const html = bodyOf(layout("Test", "<p>hi</p>"));
  assert.equal([...html.matchAll(/<a class="brand" href="\/">/g)].length, 2);
  assert.match(html, /<header class="rail"><a class="brand"/, "the rail opens with the brand");
});

test("a CamelCase alert name offers its humps as break points, and stays escaped", () => {
  const html = listPage(
    page([{ ...row, alertname: "PersistentVolumeFillingUp" }]),
    parseFilters(new URLSearchParams(""))
  );
  assert.match(html, /Persistent<wbr>Volume<wbr>Filling<wbr>Up/);

  // The <wbr> pass runs on already-escaped text, so it must not be a way back in.
  const hostile = listPage(
    page([{ ...row, alertname: `<img src=x onerror="alert(1)">Ab` }]),
    parseFilters(new URLSearchParams(""))
  );
  assert.doesNotMatch(hostile, /<img src=x/);
  assert.match(hostile, /&lt;img src=x/);
  // and an entity is never split down the middle
  assert.doesNotMatch(listPage(page([{ ...row, alertname: "a&B" }]), parseFilters(new URLSearchParams(""))), /&<wbr>|&amp<wbr>/);
});

// The title now takes the same <wbr>s the list does, which REVERSES what this test used to
// assert. The old reasoning was that "a heading peppered with break opportunities reads as
// one" — and that is true of a soft hyphen, which renders a visible hyphen at the break. A
// <wbr> renders nothing: where the line fits it is invisible, and where the line must break
// the browser takes the offered hump instead of inventing a split mid-word. At 390px the
// heading read "KubernetesContainerOo / mKiller" while the same string in the table below
// broke at the hump — one name, two rules, one page.
//
// overflow-wrap: anywhere stays, and stays load-bearing: it is what lowers the heading's
// min-content width, so a name with no humps at all still cannot widen the document.
test("the incident title breaks at the humps, like the list does", () => {
  const h1 = STYLES.match(/^h1 \{([^}]*)\}/m);
  assert.ok(h1, "no h1 rule to check");
  assert.match(h1[1], /overflow-wrap: anywhere/, "the floor under a name with no humps");
  const html = detailPage(
    { incident: { ...row, rca: null, channel: null, thread_ts: null }, remediations: [], feedback: [] }
  );
  assert.match(html, /<h1>Kubernetes<wbr>Container<wbr>Oom<wbr>Killer<\/h1>/);
  // <title> is an attribute-like text node with no markup in it — a <wbr> there would print
  // literally in the browser tab.
  assert.match(html, /<title>KubernetesContainerOomKiller — DevOps AI Agent<\/title>/);
});

// The <wbr> pass runs on already-escaped text everywhere it is used, and the heading is no
// exception — the same guarantee the list carries.
test("the title's break points cannot be a way back in", () => {
  const html = detailPage(
    { incident: { ...row, alertname: `<img src=x>A`, rca: null, channel: null, thread_ts: null }, remediations: [], feedback: [] }
  );
  assert.doesNotMatch(html, /<img src=x/);
  assert.match(html, /&lt;img src=x&gt;/);
});

// What a model puts in an evidence cell is a metric selector, an image digest or a pod name:
// one token of sixty to ninety characters with nothing in it a line is allowed to break at.
// A td's overflow is visible, so the excess was not clipped — it printed straight across the
// Source column, on top of the tool name that backs the claim. The stacked step had this
// declaration all along; the tabular one is where the ink escaped. Scoped to .rca on purpose:
// the list breaks its alert names at CamelCase humps, and a hump is a better break than
// wherever the line happened to run out.
// It has to be "anywhere" and not "break-word": both break the token, but only "anywhere"
// lowers the cell's min-content claim, and an auto-layout table hands out width in proportion
// to what its columns claim — with break-word the Evidence table measured 300px past its own
// frame at 1024. The floor below is what that costs: Recommended Actions puts one word in the
// leading column, and a column claiming one character wide printed "Immediate" as "Immedia/te".
test("a metric selector breaks inside its evidence cell instead of over the next column", () => {
  const rule = STYLES.match(/^\.rca td \{([^}]*)\}/m);
  assert.ok(rule, "no .rca td rule to check");
  assert.match(rule[1], /overflow-wrap: anywhere/);
  assert.match(
    STYLES,
    /\.rca td\.primary \{[^}]*min-width: 12ch/,
    "nothing stops the label column collapsing under a word it cannot fit"
  );
  assert.doesNotMatch(
    STYLES,
    /^td \{[^}]*overflow-wrap/m,
    "every table on the dashboard now breaks mid-word, including the one with <wbr>s in it"
  );
});

// A log line is 200 characters and at 390px the excerpt box is 35 of them: six screens of
// sideways swiping to read one line, with no way to see its start and its end at once. So at
// the same width a table stops being a table, the excerpt stops being one line — and each line
// keeps a block of its own with a hanging indent, which is the only thing left saying where
// one entry ends and the next begins. Above that width the line still wins.
test("a log excerpt wraps where a table stops being a table, and keeps its line boundaries", () => {
  const base = STYLES.match(/^\.rca-code \{([^}]*)\}/m);
  assert.ok(base, "no .rca-code rule to check");
  assert.match(base[1], /overflow-x: auto/, "a log line no longer holds its shape on a desktop");
  assert.equal(
    queryAbove(".rca-code { white-space: pre-wrap"),
    queryAbove("table[data-stack] tbody td::before")
  );
  assert.match(
    STYLES,
    /\.rca-code span \{[^}]*text-indent: -2ch/,
    "a wrapped log line has nothing marking where the next one starts"
  );
});

// The one thing a heading has to do is outrank what it heads, and for five sections in a
// single card it is the only thing separating them. These were set at --fs-base over prose at
// --fs-md — 15px over 17px, a heading SMALLER than its own paragraph — and no amount of space
// above them fixed that: Root Cause, Evidence, Ruled Out and the rest read as one run. Asserted
// as arithmetic against the prose size rather than as a token name, because renaming the step
// is fine and inverting the pair is the bug.
const rem = (token: string): number => {
  const m = STYLES.match(new RegExp(`--${token}: ([\\d.]+)rem`));
  assert.ok(m, `--${token} is gone from the scale`);
  return Number(m[1]);
};

test("an RCA section heading is set larger than the prose underneath it", () => {
  const head = STYLES.match(/^\.rca-head \{([^}]*)\}/m);
  const prose = STYLES.match(/^\.prose-text \{([^}]*)\}/m);
  assert.ok(head && prose, "no .rca-head / .prose-text rules to check");
  const size = (rule: string) => {
    const m = rule.match(/font-size: var\(--(fs-[\w-]+)\)/);
    assert.ok(m, `no font-size in ${rule}`);
    return rem(m[1]);
  };
  assert.ok(size(head[1]) > size(prose[1]), "a section heading is no bigger than its own paragraph");
  // and it is the only thing at that size on the page — an h1 it can be mistaken for is worse
  // than no rank at all.
  assert.doesNotMatch(STYLES, /^h1 \{[^}]*font-size: var\(--fs-lg\)/m);
});

// renderBody emits a lead paragraph and then a table for the same section, and the two arrive
// as two framed blocks with no margin of their own — the panel's bottom edge met the table's
// top edge and the pair read as one box drawn twice. Every other adjacency in the card has a
// heading between it.
test("a section's lead paragraph is not flush against its own table", () => {
  assert.match(STYLES, /\.rca-sec > \.prose \+ \.table-wrap \{[^}]*margin-top/);
});

// The page has ONE width, and it is --maxw. Everything in the RCA — paragraph, list, table,
// divider — ends on the same right edge as the fact strip above it, which is what makes the
// two read as one column instead of a panel with a ragged margin beside it. Any max-width
// declared inside the RCA breaks that: the capped block stops short while its uncapped
// neighbours run on, and the 240px strip down the right comes straight back.
// Re-confirmed by measurement after the page measure was removed: a 68ch cap on .prose-text
// holds the line at 728px, but the section rule above it belongs to the document and keeps the
// column — 632px of hairline over nothing at 1920, 448px at 1440. A wider column makes the cap
// worse, not better, so this rule outlives the layout it was written against.
test("nothing inside the RCA sets a width of its own", () => {
  for (const sel of [".rca", ".prose", ".prose-text", ".rca-list", ".rca-head"]) {
    const rule = STYLES.match(new RegExp(`^\\${sel} \\{([^}]*)\\}`, "m"));
    if (!rule) continue;
    assert.doesNotMatch(
      rule[1],
      /max-width/,
      `${sel} caps itself — the page's --maxw is the only measure the RCA may have`
    );
  }
});

// The same floor, now stated against the only measure left. main's content box sits ~3rem inside
// --maxw, and the stat strip breaks its four tiles into two rows once its container drops under
// 54rem — so any page measure below that step silently rearranges the header above the RCA. This
// was the rule that made 58rem a floor rather than a taste; it outlives the rule it was written
// for, because a narrower --maxw would break the strip on every page, not just this one.
test("the page measure stays wide enough to keep the stat strip in one row", () => {
  const maxw = STYLES.match(/^:root \{[\s\S]*?--maxw: ([\d.]+)rem/m);
  assert.ok(maxw, "the page's column is gone");
  const step = STYLES.match(/@container page \(max-width: ([\d.]+)rem\) \{ \.stats \{/);
  assert.ok(step, "the stat strip's 4->2 step is gone");
  assert.ok(
    Number(maxw[1]) >= Number(step[1]) + 3,
    `--maxw ${maxw[1]}rem leaves the container at or under the ${step[1]}rem step — the fact strip will wrap to two rows`
  );
});

// Sections are separated by a rule rather than by a frame around each one. Slack separates them
// with a blank line; a page cannot, because a blank line here is one leading of a paragraph and
// reads as a paragraph break. What must not come back is the panel: a box has to be as wide as
// its widest neighbour while the text in it stops at the measure, and the difference was 188px
// of empty card beside every paragraph.
test("an RCA section is separated by a rule, not framed as a card", () => {
  assert.match(STYLES, /\.rca-sec \+ \.rca-sec \{[^}]*border-top: 1px solid/);
  const prose = STYLES.match(/^\.prose \{([^}]*)\}/m);
  assert.ok(prose, "no .prose rule to check");
  assert.doesNotMatch(prose[1], /background|border|padding/, "the RCA sections are framed again");
});

// The template writes a tool name as _italic_ because Slack mrkdwn has nothing else to mark one
// with. On a page with a second face, italic sans beside a mono argument in the same cell reads
// as two kinds of thing when it is one. Table cells only: an underscored word in a paragraph is
// a model emphasising a word, and that keeps its italic.
test("a tool name in a table cell is set in the data face, not italicised", () => {
  const rule = STYLES.match(/^\.rca td em \{([^}]*)\}/m);
  assert.ok(rule, "no .rca td em rule to check");
  assert.match(rule[1], /font-family: var\(--font-data\)/);
  assert.match(rule[1], /font-style: normal/);
  assert.doesNotMatch(STYLES, /^\.prose-text em \{/m, "prose emphasis has been made into data too");
});

// STYLES is one template literal, which is why this can only be caught here: a stray */ inside
// it fails no build and throws no error — the CSS parser takes everything up to the next { as a
// selector and silently drops the rule that followed. That is exactly how .rca td.primary went
// missing for a while, and the only reason it was noticed is that a column was measured.
test("the stylesheet's comments and blocks close where they open", () => {
  const bare = STYLES.replace(/\/\*[\s\S]*?\*\//g, "");
  assert.doesNotMatch(bare, /\*\//, "a */ outside a comment: everything up to the next { is now a selector");
  assert.doesNotMatch(bare, /\/\*/, "an unterminated comment swallows the rest of the sheet");
  let depth = 0;
  for (const ch of bare) {
    if (ch === "{") depth++;
    else if (ch === "}") depth--;
    assert.ok(depth >= 0, "a } with no { — the rules after it are outside the block they belong to");
  }
  assert.equal(depth, 0, "an unclosed rule block");
});

// ---------- pagination ----------

const filters = (q: string) => parseFilters(new URLSearchParams(q));

test("pageWindow keeps both ends and the neighbours of where you are", () => {
  assert.deepEqual(pageWindow(6, 26), [1, null, 4, 5, 6, 7, 8, null, 26]);
  // nothing to elide: the whole range fits
  assert.deepEqual(pageWindow(3, 5), [1, 2, 3, 4, 5]);
  assert.deepEqual(pageWindow(1, 1), [1]);
});

// An ellipsis standing in for exactly one page costs the same width as the page and hides a
// destination for nothing.
test("pageWindow prints a lone hidden page instead of eliding it", () => {
  // 7 is the only page between the window and the end: printed, not replaced by an ellipsis
  assert.deepEqual(pageWindow(4, 8), [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.deepEqual(pageWindow(1, 5), [1, 2, 3, 4, 5]);
  // two hidden pages is where eliding starts to pay for itself
  assert.deepEqual(pageWindow(4, 9), [1, 2, 3, 4, 5, 6, null, 9]);
});

test("the pager numbers the pages and marks the current one as a non-link", () => {
  const html = listPage(page([row], { hasMore: true, total: 140 }), filters("page=2"));
  assert.match(html, /<nav class="pager" aria-label="Pagination">/);
  assert.match(html, /<span class="cur" aria-current="page">2<\/span>/);
  assert.match(html, /<a href="\/incidents" aria-label="Page 1">1<\/a>/);
  assert.match(html, /aria-label="Page 3"/);
});

test("the pager says where in the range you are", () => {
  const rows = Array.from({ length: PAGE_SIZE }, () => row);
  const html = listPage(page(rows, { hasMore: true, total: 140 }), filters("page=2"));
  assert.match(html, /Showing <b>11–20<\/b> of <b>140<\/b> incidents/);
});

// COUNT_CAP stops the count walking the table; past it the number is a floor, and a hard
// "5,000" under a table that keeps producing next pages is a lie the reader cannot check.
test("a capped count renders as a floor, not as an exact total", () => {
  const html = listPage(page([row], { hasMore: true, total: 5000, capped: true }), filters(""));
  assert.match(html, /of <b>5,000\+<\/b> incidents/);
});

test("the arrows carry rel and a name, and a dead one stops being a control", () => {
  const first = listPage(page([row], { hasMore: true, total: 140 }), filters(""));
  assert.match(first, /<span class="step off" aria-hidden="true">←<\/span>/, "no previous page from page 1");
  assert.match(first, /<a class="step" href="[^"]+" rel="next" aria-label="Next page">→<\/a>/);

  const end = listPage(page([row], { hasMore: false, total: 140 }), filters("page=3"));
  assert.match(end, /rel="prev" aria-label="Previous page"/);
  assert.match(end, /<span class="step off" aria-hidden="true">→<\/span>/, "hasMore, not the count, ends the run");
});

// hasMore comes from the over-fetch; the count can be at its ceiling and still not know how
// many pages there are. The arrow has to follow the over-fetch or it goes dark too early.
test("Next stays live past the count's ceiling", () => {
  const html = listPage(page([row], { hasMore: true, total: 5000, capped: true }), filters("page=100"));
  assert.match(html, /rel="next"/);
});

test("one page of rows gets the count and no controls", () => {
  const html = listPage(page([row], { total: 1 }), filters(""));
  assert.match(html, /of <b>1<\/b> incident</, "singular, and no controls to go with it");
  assert.doesNotMatch(html, /<ul class="pages">/);
});

test("no rows means no pager at all", () => {
  assert.doesNotMatch(listPage(page([]), filters("")), /class="pager"/);
});

// Every page link is the current query with one parameter changed. A pager that dropped the
// filters would silently widen the search on the second click.
test("page links carry the filters forward", () => {
  const f = filters("namespace=prod&severity=critical&resolved=false&page=2");
  const html = listPage(page([row], { hasMore: true, total: 400 }), f);
  const next = html.match(/href="([^"]+)" rel="next"/);
  assert.ok(next, "a next link should be present");
  // the href is HTML-escaped in the markup — & is &amp; there, and only there
  const q = new URLSearchParams(next[1].replace(/&amp;/g, "&").split("?")[1]);
  assert.equal(q.get("namespace"), "prod");
  assert.equal(q.get("severity"), "critical");
  assert.equal(q.get("resolved"), "false");
  assert.equal(q.get("page"), "3");
});

// A default restated in a URL is noise the reader has to look past to see which filters are on.
test("page 1 is left out of the link", () => {
  const html = listPage(page([row], { hasMore: true, total: 140 }), filters("page=2"));
  assert.match(html, /<a href="\/incidents" aria-label="Page 1">/);
});

// Paging is not filtering. A per-page control inside the filter form needed Apply to take
// effect and sat nowhere near the pager it governed — that is the shape being ruled out here,
// along with any URL that could widen the LIMIT.
test("nothing about paging lives in the filter form", () => {
  const html = listPage(page([row], { hasMore: true, total: 140 }), filters(""));
  const form = html.match(/<form class="filters"[\s\S]*?<\/form>/)![0];
  assert.doesNotMatch(form, /pageSize|Per page|class="pager"/);
  assert.doesNotMatch(html, /pageSize/, "the size is a constant, not a parameter");
  // and the pager sits under the table, not above it
  assert.ok(html.indexOf(`<table`) < html.indexOf(`<nav class="pager"`));
  assert.ok(html.indexOf(`</form>`) < html.indexOf(`<nav class="pager"`));
});

// The size is what makes the pager visible at all: a 50-row page turns the common case into
// one long scroll with a summary line at the bottom and no controls anywhere.
test("a page holds ten rows", () => {
  assert.equal(PAGE_SIZE, 10);
  const html = listPage(page(Array.from({ length: PAGE_SIZE }, () => row), { hasMore: true, total: 25 }), filters(""));
  assert.equal([...html.matchAll(/class="primary"><a href="\/incidents\//g)].length, PAGE_SIZE);
  assert.match(html, /aria-label="Page 3"/, "25 incidents at ten a page is three pages");
});

// Two different absences: page 1 matched nothing, page 7 outlived the rows it pointed at.
// The way out of the second is a link, not a suggestion to widen the filter.
test("an out-of-range page offers the way back instead of blaming the filters", () => {
  const html = listPage(page([], { total: 12 }), filters("namespace=prod&page=7"));
  assert.match(html, /<strong>Nothing on page 7\.<\/strong>/);
  assert.match(html, /matches 12 incidents/);
  assert.match(html, /<a href="\/incidents\?namespace=prod">Go to the first page<\/a>/);
  assert.doesNotMatch(html, /Widen the date range/);
});

// ---------- /context ----------

const CTX: ContextView = {
  core: { lines: 267, chars: 24_100, tokens: 8_034, body: "You are an expert DevOps AI Agent.\n\n## Scope of Work\nThis connected infrastructure only." },
  skills: [
    { name: "rca-format", description: "The exact Slack mrkdwn shape every RCA must take", when: "always", chars: 1_820, body: "*📍 Root Cause*\none paragraph" },
    { name: "oomkilled", description: "First tool calls for a container killed at its memory limit", when: "oomkill|exit code 137", chars: 940, body: "1. k8s_describe_pod" },
  ],
  backends: [
    { name: "heavy", model: "claude-opus-5", window: 200_000, reserve: 9_120, core: 8_034, tools: 4_100, available: 178_746 },
    { name: "light", model: "qwen2.5-32b-instruct", window: 32_000, reserve: 9_120, core: 8_034, tools: 4_100, available: 10_746 },
  ],
  effective: { backend: "light", available: 10_746 },
};

// The skills table holds sentences; the budget table holds seven short numbers. Which narrow
// layout each takes is decided by what the cells hold, and it only shows at 390px.
test("each context table takes the narrow layout its own cells call for", () => {
  const html = contextPage(CTX);
  // the skills are cards now (a grid of equal cards, not a table); the budget stays a pairs table
  assert.equal([...html.matchAll(/<table role="table" data-stack>/g)].length, 0, "no skills table");
  assert.equal([...html.matchAll(/<article class="card skill-card">/g)].length, CTX.skills.length, "one card per skill");
  assert.equal([...html.matchAll(/<table role="table" data-stack data-pairs>/g)].length, 1, "the budget table");

  for (const t of html.matchAll(/<table role="table" data-stack(?: data-pairs)?>([\s\S]*?)<\/table>/g)) {
    const heads = [...t[1].matchAll(/<th role="columnheader">([^<]*)<\/th>/g)].map((m) => m[1]);
    const labels = [...t[1].matchAll(/<td role="cell"[^>]*data-label="([^"]*)"/g)].map((m) => m[1]);
    assert.equal(labels.length % heads.length, 0, "a row is missing a captioned cell");
    for (const l of labels) assert.ok(heads.includes(l), `caption ${l} names no column of this table`);
  }
});

test("the page runs no JavaScript — the claim its CSP makes", () => {
  assert.doesNotMatch(contextPage(CTX), /<script/i);
});

// The body used to hang off the description in a <details> inside the row. It is up to 8000
// chars, so opening one pushed every skill below it off the screen and wrapped the text in one
// column's width. The list is now a list: description in the row, body on its own page.
test("the list names each skill and links it to its own page, and holds no body", () => {
  const html = contextPage(CTX);
  assert.match(html, /<a href="\/context\/oomkilled"><code translate="no">oomkilled<\/code><\/a>/);
  assert.match(html, /First tool calls for a container killed at its memory limit/);
  // Against the BODY: the stylesheet is inlined into every page, and the comment explaining
  // why the MCP table is laid out fixed names the element this asserts the absence of.
  assert.doesNotMatch(bodyOf(html), /<details/, "a body inside a row is what this page moved away from");
  assert.doesNotMatch(html, /k8s_describe_pod/, "the body belongs to the skill page, not the list");
});

// Laid straight into <main>, each block is its own full-width band sized only by its content —
// the eyebrow measured 880x11 — and the column stopped growing at 58rem, so past ~1180px the
// page ignored the screen entirely. One wrapper that takes its width from the column is what
// makes it a document: measured 1360 / 1176 / 760 / 468 at 1920 / 1440 / 1024 / 390.
test("a document page is one block that takes the column's width, capped by nothing of its own", () => {
  const rule = STYLES.match(/^\.doc \{([^}]*)\}/m);
  assert.ok(rule, ".doc has no rule — the wrapper is markup with no layout behind it");
  assert.match(rule[1], /width: 100%/, "an auto-width block shrinks to its content, not the column");
  assert.doesNotMatch(rule[1], /max-width/, "a measure here would stop the page following the screen");
  assert.doesNotMatch(STYLES, /\.pane:has\(\.skill-body\)/, "a skill body is a playbook, not a reading measure");

  // Both document-shaped pages, both wrapped: a skill and an RCA are each one thing read top to
  // bottom, and either one laid loose into <main> is a run of bands instead.
  assert.match(skillPage(CTX.skills[1]!), /<div class="doc">/);
  assert.match(
    detailPage({ incident: { ...row, rca: "x", channel: "C1", thread_ts: "1.0" }, remediations: [], feedback: [] }),
    /<div class="doc">/
  );
});

test("a skill page carries the whole body, its trigger, and the way back", () => {
  const html = skillPage(CTX.skills[1]!);
  assert.match(html, /<h1 translate="no">oomkilled<\/h1>/);
  // Rendered, not shown as source: the body is a markdown file and a reader should see what
  // the asterisks and backticks MEAN. "1. …" is an ordered item now.
  assert.match(html, /<section class="card md">/, "the body keeps the panel the pre block gave it");
  assert.match(html, /<ol><li>k8s_describe_pod<\/li>/);
  // The trigger is NOT markdown — it is a regex an operator reads character by character, and
  // formatting it would be a lie. It stays verbatim in a pre block.
  assert.match(html, /<pre class="skill-body" translate="no">oomkill\|exit code 137<\/pre>/);
  assert.match(html, /<a class="standalone" href="\/context">/);
  // The rail still marks Context: a skill page is a page of that section, not a fifth destination.
  assert.match(html, /<a href="\/context" aria-current="page">/);
});

// "always" is not a regex and has no pattern to show — printing the word in a code block would
// present a literal as if it were the thing being matched.
test("an always-on skill states that instead of showing a pattern", () => {
  const html = skillPage(CTX.skills[0]!);
  assert.match(html, /Carried<\/span><\/dt><dd>Always<span>every investigation/);
  assert.match(html, /whatever the alert says/);
  assert.doesNotMatch(html, /<pre class="skill-body" translate="no">/);
});

// Both "light" and "10,746" also appear in the budget table's own row for that backend, so
// matching them anywhere on the page passes with the statement deleted — which is the whole
// behaviour under test. Pin the sentence, on whitespace-flattened HTML so the template literal's
// indentation cannot break the match.
test("the effective budget is stated, not left to be inferred from the table", () => {
  const flat = contextPage(CTX).replace(/\s+/g, " ");
  assert.match(
    flat,
    /built to fit <code translate="no">light<\/code>, the smallest window — about 10,746 tokens/
  );
});

// Assert the escaped form is PRESENT — asserting the raw form is absent passes on a blank page.
// A skill is a file on disk that an operator wrote; the `when` regex is full of the characters
// markup is made of. The check follows the body to the page that now renders it — moving a
// value to a new template is exactly when an esc() gets dropped.
const HOSTILE_SKILL = {
  name: "x", description: 'a "quoted" one', when: '5xx|<b>|"q"', chars: 10, body: "<script>alert(1)</script>",
} as const;

test("a skill regex is escaped, not rendered, in the list", () => {
  const html = contextPage({ ...CTX, skills: [{ ...HOSTILE_SKILL }] });
  assert.match(html, /5xx\|&lt;b&gt;\|&quot;q&quot;/);
  // scoped to the skills: the page's own figure markup uses <b> for the window's count
  assert.doesNotMatch(html.slice(html.indexOf(`class="skill-grid"`)), /<b>/);
});

test("a skill body and a regex are escaped, not rendered, on the skill page", () => {
  const html = skillPage({ ...HOSTILE_SKILL });
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, /5xx\|&lt;b&gt;\|&quot;q&quot;/);
  assert.doesNotMatch(html, /<script>alert/);
});

// ---------- Postmortem draft (migrations/015, spec 2026-10-14-postmortem-draft-design §5) ----------
// The dashboard stays read-only: this page only ever renders a draft that already exists.
// 404 ("ask `@agent postmortem`") is the server route's job (errorPage), not this function's —
// postmortemPage always takes a real draft row.

test("postmortemPage renders the stored markdown through renderMarkdown, escaped, and says who/what generated it", () => {
  const html = postmortemPage(7, {
    id: 3,
    createdAt: new Date("2026-10-14T10:20:00Z"),
    requestedBy: "U1",
    backend: "claude",
    markdown: "# Postmortem draft — X (incident #7)\n\n<script>alert(1)</script>\n\n## Summary\nAll good.",
  });
  assert.doesNotMatch(html, /<script>alert/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, /Generated.*by <code translate="no">U1<\/code> · backend claude/s);
  assert.match(html, /<div class="card md">/);
  // Both the download and the way back to the incident itself.
  assert.match(html, /href="\/incidents\/7\/postmortem\.md"/);
  assert.match(html, /href="\/incidents\/7"/);
});

// facts.ts's `## Timeline` is a pipe table — the one reason markdown.ts needed table support at
// all. If this rendered as a raw-pipe paragraph instead, the Timeline would be unreadable.
test("postmortemPage renders a facts.ts-shaped Timeline table as a real <table>, not a pipe paragraph", () => {
  const html = postmortemPage(7, {
    id: 1,
    createdAt: new Date("2026-10-14T10:20:00Z"),
    requestedBy: "U1",
    backend: "claude",
    markdown: ["## Timeline", "", "| Time (UTC) | Event |", "|---|---|", "| 2026-10-14 10:00 | alert fired |"].join("\n"),
  });
  assert.match(html, /<table>/);
  assert.match(html, /<td>alert fired<\/td>/);
  assert.doesNotMatch(html, /\| 2026-10-14 10:00 \| alert fired \|/);
});

// The draft's prose runs the full width of its card, like /prompt and /skill: a 68ch cap was
// tried and taken back out after the user saw the paragraphs stop short of the card's edge.
test("postmortemPage prose is not capped narrower than its card", () => {
  const html = postmortemPage(7, {
    id: 1, createdAt: new Date("2026-10-14T10:20:00Z"), requestedBy: "U1", backend: "claude", markdown: "x",
  });
  assert.match(html, /<div class="doc pm-doc">/);
  assert.doesNotMatch(STYLES, /\.pm-doc[^{]*\{[^}]*max-width/);
  // the Timeline's time column shrinks to its timestamp instead of taking half the table
  assert.match(STYLES, /\.pm-doc \.md \.table-wrap td:first-child[^{]*\{[^}]*white-space: nowrap[^}]*width: 1%/);
});

test("postmortemPage says 'unknown' rather than nothing when requestedBy/backend were never recorded", () => {
  const html = postmortemPage(7, {
    id: 1, createdAt: new Date("2026-10-14T10:20:00Z"), requestedBy: null, backend: null, markdown: "x",
  });
  assert.match(html, /by unknown/);
  assert.match(html, /backend unknown/);
});

test("the nav offers Context and marks it current on its own page", () => {
  assert.match(contextPage(CTX), /<a href="\/context" aria-current="page">/);
});

// ---------- self-refresh ----------

// The overview is the page left open on a second monitor. A <meta> refresh rather than a
// script: this route sends no script-src at all, and a full re-request is also what re-runs
// the queries behind it.
test("the overview re-requests itself, and says so", () => {
  const html = overviewPage({ ...emptyOverview, tokens }, []);
  assert.match(html, new RegExp(`<meta http-equiv="refresh" content="${REFRESH_SECONDS}">`));
  assert.match(html, /<div class="page-tools"><span class="page-note live">updates every \d+s<\/span><nav class="seg"/);
});

// A reader who has typed a filter is WORKING. Reloading the page under them mid-way through
// row seven is worse than leaving it stale, so the watch view is unfiltered page 1 and
// nothing else.
test("the incident list refreshes only while it is a watch view", () => {
  const watching = listPage(page([row]), parseFilters(new URLSearchParams("")));
  assert.match(watching, /<meta http-equiv="refresh"/);

  for (const qs of ["severity=critical", "namespace=prod", "page=2", "resolved=false"]) {
    assert.doesNotMatch(
      listPage(page([row]), parseFilters(new URLSearchParams(qs))),
      /<meta http-equiv="refresh"/,
      `?${qs} is a query someone typed, not a view left open`
    );
  }
});

// Every other page is read once and navigated away from — and the sign-in page reloading
// itself would discard a half-typed password.
test("no other page refreshes itself", () => {
  const others = [
    detailPage({ incident: { ...row, rca: "x", channel: null, thread_ts: null }, remediations: [], feedback: [] }),
    topologyPage(baseTopology, NONCE, ASSETS),
    contextPage(CTX),
    loginPage(),
    errorPage("Not found", "No incident with id 9."),
  ];
  for (const html of others) assert.doesNotMatch(html, /http-equiv="refresh"/);
});

// ---------- the time range ----------

test("the range control is three links, with the current one marked and the default bare", () => {
  const html = overviewPage({ ...emptyOverview, range: "7d", seriesUnit: "per day" }, []);
  const seg = html.slice(html.indexOf(`<nav class="seg"`), html.indexOf("</nav>", html.indexOf(`<nav class="seg"`)));
  assert.match(seg, /<a href="\/\?range=24h">24h<\/a>/);
  assert.match(seg, /<a href="\/\?range=7d" aria-current="true">7d<\/a>/);
  // the default range is the bare path: a URL that restates the default is noise in the bar
  assert.match(seg, /<a href="\/">30d<\/a>/);
  assert.equal([...seg.matchAll(/aria-current/g)].length, 1, "exactly one range is current");
});

// The window is in the heading and in the recurring table's empty state, and both read it off
// the same value the queries were run with — a heading that says "30 days" over figures
// measured across 24 hours is the failure this guards.
test("the page names the window it was actually measured over", () => {
  assert.match(overviewPage({ ...emptyOverview, range: "24h" }, []), /last 24 hours/);
  assert.match(overviewPage({ ...emptyOverview, range: "7d" }, []), /last 7 days/);
  assert.match(overviewPage({ ...emptyOverview, range: "30d" }, []), /last 30 days/);
});

// ---------- deltas ----------

test("a delta reports the direction it moved and whether that is good news", () => {
  const worse = overviewPage(
    { ...emptyOverview, totalIncidents: 20, resolvedIncidents: 5,
      prev: { totalIncidents: 20, openIncidents: 10, mttrMs: null, feedbackTotal: 0 } },
    []
  );
  // 15 open against 10: up by 5, and up is bad news for open incidents
  assert.match(worse, /<span class="delta" data-dir="up" data-tone="critical">5<span class="vs">vs prev 30d<\/span><\/span>/);

  const better = overviewPage(
    { ...emptyOverview, totalIncidents: 20, resolvedIncidents: 18,
      prev: { totalIncidents: 20, openIncidents: 10, mttrMs: null, feedbackTotal: 0 } },
    []
  );
  assert.match(better, /<span class="delta" data-dir="down" data-tone="ok">8<span class="vs">vs prev 30d<\/span><\/span>/);
});

// Down is GOOD for a time to resolve and BAD for a resolution rate, so direction and judgement
// are two separate inputs. A component that inferred one from the other is wrong on half the
// shelf — which is the whole reason delta() takes `better`.
test("a shorter time to resolve is good news even though the arrow points down", () => {
  const html = overviewPage(
    { ...emptyOverview, mttrMs: 10 * 60_000, resolvedIncidents: 3, totalIncidents: 3,
      prev: { totalIncidents: 3, openIncidents: 0, mttrMs: 30 * 60_000, feedbackTotal: 0 } },
    []
  );
  assert.match(html, /<span class="delta" data-dir="down" data-tone="ok">20m<span class="vs">vs prev 30d<\/span><\/span>/);
});

// Every figure is up by infinity against a window that held nothing. That is a rendering
// artefact, not a finding.
test("no delta is drawn against an empty previous window", () => {
  const html = overviewPage({ ...emptyOverview, totalIncidents: 9, resolvedIncidents: 2 }, []);
  assert.doesNotMatch(html, /class="delta"/);
});

// An unchanged figure is neither good news nor bad, and colouring it either way is a claim
// the number does not make.
test("an unchanged figure gets an arrow and no tone", () => {
  const html = overviewPage(
    { ...emptyOverview, totalIncidents: 10, resolvedIncidents: 6,
      prev: { totalIncidents: 10, openIncidents: 4, mttrMs: null, feedbackTotal: 0 } },
    []
  );
  assert.match(html, /<span class="delta" data-dir="flat">0<span class="vs">vs prev 30d<\/span><\/span>/);
});

// ---------- duration ----------

// Both timestamps were already on this shelf; the interval between them — the only number that
// says how bad the incident WAS — had to be worked out by subtracting one tile from another.
test("the incident page states how long it took, or how long it has been open", () => {
  const fired = new Date("2026-08-24T02:00:00Z");
  const now = new Date("2026-08-24T05:30:00Z");

  const open = detailPage(
    { incident: { ...row, created_at: fired, resolved_at: null, rca: "x", channel: null, thread_ts: null }, remediations: [], feedback: [] },
    now
  );
  assert.match(open, /Open for<\/span>[\s\S]*?<dd>3h 30m<span>still firing/);
  // still firing is a state, not a zero duration — the tile says so with the warning tone
  assert.match(open, /<div class="stat" data-tone="warning">[\s\S]*?Open for/);

  const done = detailPage(
    { incident: { ...row, created_at: fired, resolved_at: new Date("2026-08-24T02:45:00Z"), rca: "x", channel: null, thread_ts: null }, remediations: [], feedback: [] },
    now
  );
  assert.match(done, /Time to resolve<\/span>[\s\S]*?<dd>45m<span>fired to resolved/);
  // Scoped to the shelf: this incident's SEVERITY is "warning", and the page says so on the
  // badge beside the title. What must not be toned is the duration tile.
  const shelf = done.slice(done.indexOf(`<dl class="stats facts">`), done.indexOf("</dl>"));
  assert.doesNotMatch(shelf, /data-tone=/, "a resolved duration is not a warning");
});

// ---------- relative time ----------

// The absolute instant never leaves the page — it moves into datetime= and title=, which is
// what keeps it machine-readable and one hover from an on-call who needs to paste it.
test("timestamps read as relative and keep the exact instant in the element", () => {
  const now = new Date("2026-07-29T00:00:00Z");
  const html = listPage(page([row]), parseFilters(new URLSearchParams("")), now);
  assert.match(html, /<time datetime="2026-07-28T23:48:00\.000Z" title="2026-07-28 23:48Z">12m ago<\/time>/);
});

// One instant per response, threaded from the caller. Computed per row instead, a list
// rendered across a minute boundary says "1h ago" and "59m ago" about two incidents a second
// apart — the kind of inconsistency nobody reports and everybody notices.
test("every row on a page is dated against the same instant", () => {
  const now = new Date("2026-07-29T00:00:00Z");
  const rows = [
    { ...row, id: 1, created_at: new Date("2026-07-28T23:00:00Z") },
    { ...row, id: 2, created_at: new Date("2026-07-28T22:59:59Z") },
  ];
  const html = listPage(page(rows), parseFilters(new URLSearchParams("")), now);
  assert.match(html, />1h ago</);
  assert.doesNotMatch(html, />59m ago</, "the second row was dated against a later clock");
});

// `grid-row: 2` on .pane put the sign-in card at the bottom of the viewport: body.bare has one
// row, so naming the second one created an implicit row above it. Auto-placement is correct in
// all three layouts — beside the rail, under it, and alone on a bare page — so the pane names
// no row at all, and this is what keeps it that way.
test("the pane places itself, so a chrome-less page starts at the top", () => {
  const pane = STYLES.match(/^\.pane \{([^}]*)\}/m);
  assert.ok(pane, "no .pane rule to check");
  assert.doesNotMatch(pane[1], /grid-row/, "a named row breaks the bare layout");
  assert.doesNotMatch(STYLES, /\.pane \{[^}]*grid-row/);
});

// The top bar is stuck at 0 and the rail is stuck under it. CSS cannot read a sibling's
// height, so the two agree through a token — and a literal in either place is a rail that
// slides under the bar the next time the bar's contents change.
test("the rail is the full height of the window, and hangs under the bar only when there is one", () => {
  assert.match(STYLES, /\.topbar \{[^}]*height: var\(--topbar-h\)/);
  // As a column there is no bar above it: stuck at the top, the whole viewport tall.
  const rail = /^\.rail \{([^}]*)\}/m.exec(STYLES)?.[1] ?? "";
  assert.match(rail, /top: 0/);
  assert.match(rail, /height: 100vh/);
  // Lying down and as a drawer it sits under the bar, by the bar's own token.
  assert.equal([...STYLES.matchAll(/\.rail \{[^}]*top: var\(--topbar-h\)/g)].length, 2);
});

// ---------- affordance ----------

// The restyle gave every stat card a shadow and a hover lift, which is a page telling a reader
// "this can be clicked". Two of them now can. The rest must not make the promise: the lift is
// scoped to [data-linked], and only a tile with a real destination carries it.
test("only a stat with somewhere to go is marked as going anywhere", () => {
  const html = overviewPage({ ...emptyOverview, tokens, totalIncidents: 10, resolvedIncidents: 7 }, []);
  const linked = [...html.matchAll(/<div class="stat"[^>]*data-linked[^>]*>/g)];
  assert.equal(linked.length, 2, "Open and Resolved lead to the filtered list; nothing else does");
  assert.match(html, /<a class="stat-link" href="\/incidents\?resolved=false"/);
  assert.match(html, /<a class="stat-link" href="\/incidents\?resolved=true"/);

  // The incident page's fact shelf is identity, not a way in — no link, so no promise.
  // Scoped to the shelf: the stylesheet is inlined into every page and names the selector too.
  const detail = detailPage({ incident: { ...row, rca: "x", channel: null, thread_ts: null }, remediations: [], feedback: [] });
  const facts = detail.slice(detail.indexOf(`<dl class="stats facts">`), detail.indexOf("</dl>"));
  assert.ok(facts, "no fact shelf to check");
  assert.doesNotMatch(facts, /data-linked/);
  assert.doesNotMatch(facts, /stat-link/);
});

// The visible label is one word and the destination is a filtered list, so the anchor has to
// say more than the tile shows or a screen reader hears four links called "Open", "Resolved"…
test("a linked stat names its destination for a reader who cannot see the tile", () => {
  const html = overviewPage({ ...emptyOverview, totalIncidents: 10, resolvedIncidents: 7 }, []);
  assert.match(html, /aria-label="Open — see the 3 incidents still firing"/);
  assert.match(html, /aria-label="Resolved — see the 7 incidents that closed"/);
});

// The lift is a promise; the CSS is where it is kept or broken.
test("the hover lift is scoped to linked tiles in the stylesheet too", () => {
  assert.match(STYLES, /\.stat\[data-linked\]:hover \{[^}]*transform: translateY/);
  assert.doesNotMatch(STYLES, /^\s*\.stat:hover/m, "an unscoped lift promises what inert tiles cannot keep");
});

// ---------- state emphasis ----------

// The column exists to say which incidents are still live. Firing wore the neutral badge and
// resolved wore a green pill, so the live rows were the quietest thing in it. Now both are a dot
// and a word, and only weight and contrast tell them apart (unslop pass 2026-12-01).
test("the state column emphasises firing, not resolved", () => {
  const html = listPage(page([{ ...row, resolved_at: null }]), parseFilters(new URLSearchParams("")));
  assert.match(html, /<span class="badge" data-live>firing<\/span>/);
  // and it spends weight rather than colour — severity is one cell to the left already
  assert.match(STYLES, /\.badge\[data-live\] \{[^}]*color: var\(--text\)/);
  assert.doesNotMatch(STYLES, /\.badge\[data-live\] \{[^}]*var\(--critical\)/);

  const resolved = listPage(page([{ ...row, resolved_at: new Date() }]), parseFilters(new URLSearchParams("")));
  assert.match(resolved, /<span class="badge" data-done>resolved<\/span>/);
  assert.match(STYLES, /\.badge\[data-done\] \{[^}]*color: var\(--text-dim\)/, "resolved steps back");
  assert.doesNotMatch(resolved, /data-tone="ok">resolved/, "and is no longer a green pill");
});

// ---------- tone vocabulary ----------

// A mark (a spine, a dot, an arc, a swatch) is a graphic and needs 3:1; type in a tone needs
// 4.5:1 on its own tint. One ramp cannot be both, and the one that could be read as 11px type
// on white is the one that turned amber into brown.
test("marks and type draw from different ramps", () => {
  for (const t of ["critical", "warning", "info", "ok"]) {
    assert.match(
      STYLES,
      new RegExp(`\\[data-tone="${t}"\\]\\s*\\{[^}]*--spine: var\\(--mark-${t}\\)`),
      `${t}'s mark is not drawn from the graphic ramp`
    );
    assert.match(
      STYLES,
      new RegExp(`\\[data-tone="${t}"\\]\\s*\\{[^}]*--ink: var\\(--${t}\\)`),
      `${t}'s type is not drawn from the readable ramp`
    );
  }
  // and a badge's label is type, while its dot is a mark
  assert.match(STYLES, /\.badge\[data-tone\] \{[^}]*color: var\(--ink\)/);
  assert.match(STYLES, /\.badge::before \{[^}]*background: var\(--spine/);
});

// ---------- one segmented control ----------

// This component used to exist to prove a point: the topology page's scale control and the
// overview's time range were the same thing doing the same job, so the markup could differ
// (radios cannot be links) while the look did not. React Flow took the scale control, and the
// time range is what is left.
test("the segmented control is links only, now that the scale control is gone", () => {
  // .seg used to be one look over three mechanisms — the time range's links, the topology
  // scale control's radio labels, the live toolbar's buttons. React Flow replaced the last two,
  // so the rule dropped the selectors that matched nothing. This asserts the cleanup rather
  // than the old breadth: dead CSS naming an abandoned construction invites it back.
  // Anchored to the SELECTOR form — followed by a comma or a brace — because the rule's own
  // comment names both of them while explaining why they went.
  assert.doesNotMatch(STYLES, /\.seg (label|button)\s*[,{]/);
  assert.match(STYLES, /\.seg a \{/);
  assert.doesNotMatch(topologyPage(baseTopology, NONCE, ASSETS), /class="seg"/);
  // The overview still uses it, which is what keeps the component alive at all.
  assert.match(overviewPage(emptyOverview, [row]), /<nav class="seg" aria-label="Time range">/);
});

// ---------- empty states ----------

// A window with no incidents is the good outcome, and a fresh deployment is the ordinary first
// hour. A dashed outline says "this failed to load"; a real surface says "this is the answer".
test("an empty state is a panel, and wears the glyph of the section it stands in", () => {
  const html = detailPage({ incident: { ...row, rca: "", channel: null, thread_ts: null }, remediations: [], feedback: [] });
  assert.match(html, /<div class="empty"><span class="kpi-icon" aria-hidden="true"><svg class="ico"/);
  assert.doesNotMatch(STYLES, /\.empty \{[^}]*border: 1px dashed/);
  // the wrench stands in for Remediation, the speech bubble for on-call — the same glyphs
  // those sections carry when they do have rows
  assert.equal([...html.matchAll(/<div class="empty">/g)].length, 3, "RCA, remediation, feedback");
});

// ---------- post-remediation verdicts ----------

// A remediation row, with the check that annotates it. Defaults describe the ordinary case —
// an approved action whose check has not run yet — so a test states only what it is about.
const remRow = (over: Partial<RemediationRow> = {}): RemediationRow => ({
  action: "restart_deployment",
  params: { name: "speaker" },
  status: "succeeded",
  approved_by: "U123",
  result: "rollout complete",
  created_at: new Date("2026-08-24T02:20:00Z"),
  executed_at: new Date("2026-08-24T02:21:00Z"),
  verdict: null,
  verdict_detail: null,
  check_status: "pending",
  checked_at: null,
  due_at: new Date("2026-08-24T02:26:00Z"),
  ...over,
});
const withRem = (r: RemediationRow, now = new Date("2026-08-24T02:22:00Z")): string =>
  detailPage(
    { incident: { ...row, rca: "x", channel: null, thread_ts: null }, remediations: [r], feedback: [] },
    now
  );

// THE test for this feature. The two facts disagree exactly where it matters: the call
// returned 200 and the alert kept firing. Before this the page showed only the first half.
test("status and verdict are both rendered, and are allowed to disagree", () => {
  const html = withRem(remRow({
    status: "succeeded",
    verdict: "unchanged",
    verdict_detail: "`KubeOom` is still firing; 2/3 pods ready, 4 restart(s)",
    check_status: "done",
  }));
  assert.match(html, /data-label="Status"><span class="badge" data-tone="ok">succeeded<\/span>/);
  assert.match(html, /data-label="Verdict"><span class="badge" data-tone="warning">unchanged<\/span>/);
  // and the evidence the verdict was read from travels with it
  assert.match(html, /2\/3 pods ready, 4 restart\(s\)/);
});

// The spine is the row's one-glance reading, so it has to carry the fact that describes the
// cluster rather than the one that describes the API.
test("the row's tone follows the verdict, and falls back to the status only without one", () => {
  const disagreeing = withRem(remRow({ status: "succeeded", verdict: "worse", check_status: "done" }));
  const rows = disagreeing.match(/<tr role="row" data-tone="(\w+)">/g) ?? [];
  assert.ok(rows.some((r) => r.includes('data-tone="critical"')), "a worse verdict must tone the row");

  // no check at all — an unapproved proposal — falls back to what the call said
  const noCheck = withRem(remRow({ status: "failed", verdict: null, check_status: null, due_at: null }));
  assert.match(noCheck, /<tr role="row" data-tone="critical">/);
});

// "pending" with no horizon is indistinguishable from a poller that has stopped.
test("a check that has not run says when it will, forwards", () => {
  const html = withRem(remRow({ due_at: new Date("2026-08-24T02:26:00Z") }), new Date("2026-08-24T02:22:00Z"));
  assert.match(html, /<span class="badge">checking<\/span>/);
  assert.match(html, /next check in 4m/);
  // fmtAgo clamps a future instant to "just now" — using it here would report a check that
  // is four minutes away as one that already ran.
  assert.doesNotMatch(html, /next check just now/);
});

// 2026-10-23: a GitOps PR's check waits for the merge — "checking" would claim a verification that
// has not started, and an expired one was never verified at all.
test("a GitOps check still waiting for its PR says so, and an expired one says it never landed", () => {
  const waiting = withRem(remRow({ check_status: "awaiting", due_at: new Date("2026-08-24T02:23:00Z") }), new Date("2026-08-24T02:22:00Z"));
  assert.match(waiting, /<span class="badge">waiting for the PR<\/span>/);
  assert.doesNotMatch(waiting, />checking</);
  const expired = withRem(remRow({ check_status: "expired", verdict: null, verdict_detail: "the PR's change was never running" }));
  assert.match(expired, /<span class="badge">not applied<\/span>/);
  assert.match(expired, /was never running/);
});

test("a check whose time has passed says so rather than counting backwards", () => {
  const html = withRem(remRow({ due_at: new Date("2026-08-24T02:00:00Z") }), new Date("2026-08-24T02:22:00Z"));
  assert.match(html, /check overdue/);
});

// A remediation that was proposed and never approved was never going to be verified. A
// "pending" it will never leave is worse than saying nothing.
test("a remediation with no check shows a dash, not a pending state", () => {
  const html = withRem(remRow({ status: "proposed", verdict: null, check_status: null, due_at: null }));
  const cell = html.match(/data-label="Verdict">([\s\S]*?)<\/td>/)?.[1];
  assert.ok(cell, "no verdict cell");
  assert.doesNotMatch(cell, /checking/);
  assert.match(cell, /—/);
});

// "we looked and the evidence says nothing either way" is not a finding, and a colour would
// make it one.
test("inconclusive carries no tone", () => {
  const html = withRem(remRow({ verdict: "inconclusive", check_status: "done" }));
  assert.match(html, /data-label="Verdict"><span class="badge">inconclusive<\/span>/);
});

// ---------- the overview figure that was measuring the wrong thing ----------

// It reported `status = succeeded` over all remediations — how many API calls did not error.
// The tile now reports verdicts, and the call counts drop to the sub-line where they belong.
test("the remediation tile reports what the cluster did, not what the API returned", () => {
  const html = overviewPage(
    { ...emptyOverview,
      remediationSucceeded: 9, remediationFailed: 1,
      verdicts: { recovered: 3, unchanged: 5, inconclusive: 2 } },
    []
  );
  // 3 recovered of 10 that reached a verdict — not 9 of 10 calls that returned 200
  assert.match(html, />Remediation verified<\/span>[\s\S]*?<dd>30%/);
  assert.match(html, /9 of 10 calls succeeded/);
  // The sub-line has to name the percentage's own denominator first. With only the call count
  // under it, 89% sat above "14 of 14 calls succeeded" and read as a sum that did not add up.
  assert.match(html, /3 of 10 recovered · 9 of 10 calls succeeded/);
  assert.doesNotMatch(html, /Remediation applied/, "the old label described the wrong measurement");
});

// A check still waiting is not a failure and not a success; counting it either way moves the
// percentage for a reason nobody did.
test("a pending check is left out of the denominator", () => {
  const html = overviewPage(
    { ...emptyOverview, verdicts: { recovered: 1, unchanged: 1 }, verdictsPending: 8 },
    []
  );
  assert.match(html, />Remediation verified<\/span>[\s\S]*?<dd>50%/);
});

// The single most consequential thing this system can do, and it had no representation on the
// page at all.
test("a remediation that made things worse is impossible to skim past", () => {
  const html = overviewPage(
    { ...emptyOverview, verdicts: { recovered: 4, worse: 1 }, verdictsPending: 2 },
    []
  );
  // its own figure, in the outcomes panel
  assert.match(html, />Made it worse<\/span>[\s\S]*?<dd>1</);
  // and the tile above it wears the tone, so the top of the page carries it too
  assert.match(html, /<div class="stat" data-tone="critical">[\s\S]*?Remediation verified/);
});

// At zero it keeps its place: a reader has to see that the answer is none rather than infer
// it from a tile that is not there.
test("the worse figure is shown at zero, untoned", () => {
  const html = overviewPage({ ...emptyOverview, verdicts: { recovered: 4 } }, []);
  assert.match(html, />Made it worse<\/span>[\s\S]*?<dd>0</);
  assert.doesNotMatch(html, /<div class="stat" data-tone="critical">[\s\S]*?Made it worse/);
});

// Found by looking at the render: falling back to the status while a check was still pending
// put a green spine on a row whose outcome nobody had measured yet — `succeeded` reading as
// "it worked", which is the exact masquerade this feature exists to stop.
test("a row whose check has not concluded carries no tone at all", () => {
  const html = withRem(remRow({ status: "succeeded", verdict: null, check_status: "pending" }));
  const tr = html.match(/<tr role="row"[^>]*>/g)?.find((t) => !t.includes("data-tone")) ?? "";
  assert.equal(tr, `<tr role="row">`, "a pending verdict must not borrow the call's green");
  // and the cell still says a check is coming, so the absence of a tone is not an absence of
  // information
  assert.match(html, /checking/);
});

// ---------- vertical rhythm ----------

// The page had none: spacing came from the headings' own margins, so any two blocks a heading
// separated were spaced and any two it did not were touching. The KPI shelf sat edge to edge
// with the hero, and the token shelf with the backend table — both are one section holding two
// blocks, which is the case nothing covered.
test("stacked blocks are spaced by the page, not by whichever of them owns a margin", () => {
  assert.match(STYLES, /main > \* \+ \* \{ margin-top: var\(--stack\); \}/);
  // and the components it covers must not have opted themselves out with a margin of their own
  assert.match(STYLES, /\.stats \{[^}]*margin: 0/, ".stats declaring its own margin would fight the rule");
});

// Three levels, each clearly larger than the one nested inside it. When the block step and the
// section step were both --sp-6 a section boundary said nothing the heading had not already
// said, and at the grid step the hero read as a fifth KPI card.
test("the grid, block and section steps are three distinct sizes", () => {
  assert.match(STYLES, /--stack: var\(--sp-6\);/);
  assert.match(STYLES, /\.stats \{[^}]*gap: var\(--sp-4\)/, "peer cards sit on the smallest step");
  // the section step's FLOOR has to clear --stack, or the two collapse into one reading
  const h2 = STYLES.match(/^h2, \.eyebrow \{[\s\S]*?\}/m)?.[0] ?? "";
  assert.match(h2, /margin: clamp\(var\(--sp-8\)/, "the section step must start above --stack");
});

// A document page's body is a single .doc, so main's rule never reaches inside it — which is
// what keeps an eyebrow tight against the title it labels.
test("the rhythm does not loosen the lockups inside a document page", () => {
  const html = detailPage({ incident: { ...row, rca: "x", channel: null, thread_ts: null }, remediations: [], feedback: [] });
  const body = bodyOf(html);
  const main = body.slice(body.indexOf(`<main id="main">`), body.indexOf("</main>"));
  const children = [...main.matchAll(/<(div|section|h1|h2|p|table|figure)\b/g)];
  assert.ok(children.length > 0);
  assert.match(main, /<main id="main"><div class="doc">/, "the doc wrapper is what shields the lockups");
});

// The whole stylesheet is one template literal, so a backtick in a CSS comment ends it and the
// file stops compiling. That has happened three times while writing these comments — always
// from quoting a CSS keyword the way prose quotes code. This is the cheap guard: the source
// must contain exactly one backtick after the opening one, and it must be the closing one.
test("no comment in the stylesheet contains a backtick", async () => {
  // The sheet is one template literal per file in ./styles/ since the 2026-10-21 split.
  const dir = new URL("./styles/", import.meta.url);
  for (const f of await readdir(dir)) {
    const src = await readFile(new URL(f, dir), "utf8");
    const body = src.slice(src.indexOf("_CSS = `") + "_CSS = `".length);
    assert.equal(
      (body.match(/`/g) ?? []).length,
      1,
      `${f}: a backtick inside the CSS ends the template literal — quote CSS keywords with ' instead`
    );
  }
});

// Two cards side by side are one row and must end on the same line. `align-items: start` made
// each take its own content height, so above 58rem the ring stood about 90px taller than the
// two-tile shelf beside it and the row read as ragged. Only visible at wide widths — below
// 58rem there is one column and nothing to align.
test("the two short panels stack beside the recurring list, which never sets the row's height", () => {
  // Abreast, a row was as tall as the recurring list and Outcomes / Token usage stood mostly empty
  // (2026-11-11). The short two stack in column 1; the list spans both rows of column 2.
  assert.match(STYLES, /^\.panels \{[^}]*grid-template-columns: repeat\(2, minmax\(0, 1fr\)\)/m);
  assert.match(STYLES, /\.panels > :nth-child\(1\) \{ grid-column: 1; grid-row: 1; \}/);
  assert.match(STYLES, /\.panels > :nth-child\(2\) \{ grid-column: 1; grid-row: 2; \}/);
  assert.match(STYLES, /\.panels > :nth-child\(3\) \{ grid-column: 2; grid-row: 1 \/ span 2; \}/);
  // the list contributes no height of its own and fills what the left column gives it
  assert.match(STYLES, /\.panels > :nth-child\(3\) \.rank \{ flex: 1 1 0; height: 0;/);
  const one = STYLES.match(/@container page \(max-width: 38rem\) \{\n  \.panels[\s\S]*?\n\}/)?.[0] ?? "";
  assert.match(one, /\.panels \{ grid-template-columns: minmax\(0, 1fr\); \}/);
  assert.match(one, /\.panels > :nth-child\(3\) \.rank \{ flex: none; height: auto;/, "no scroller inside a phone page");
});

// A table inside a card gives up its own frame, or the card is a border drawn twice.
test("a card that holds a table draws one frame, not two", () => {
  assert.match(STYLES, /\.card\.flush > \.table-wrap \{[^}]*border: 0;[^}]*box-shadow: none/);
  const html = overviewPage(emptyOverview, [row]);
  assert.match(html, /<section class="card flush">\s*<header class="card-head"><h2 class="card-title">Recent incidents<\/h2><a class="standalone" href="\/incidents">/);
});

// ---------- the rail ----------

// Four destinations were one flat list, and they are two different kinds of thing: what the
// cluster did, and what this process is. The caption is associated with its own list rather
// than floating above it, so the grouping exists for a screen reader too.
test("the rail groups its destinations, and each caption labels its own list", () => {
  const html = layout("Test", "<p>hi</p>", { current: "/" });
  assert.match(html, /<p class="rail-group" id="rail-g0">Monitor<\/p><ul aria-labelledby="rail-g0">/);
  assert.match(html, /<p class="rail-group" id="rail-g1">Agent<\/p><ul aria-labelledby="rail-g1">/);
  // thirteen destinations (Cluster, Nodes, the two memory pages and People joined Agent, Postmortems and Daily digests joined Monitor), and still exactly one marked
  assert.equal([...html.matchAll(/<li><a href="/g)].length, 13);
  assert.equal([...html.matchAll(/<a href="[^"]*" aria-current="page">/g)].length, 1);
});

// The number a reader wants is now visible from every page, not only from the overview.
test("the rail carries the open count on the destination that lists them", () => {
  const html = layout("Test", "<p>hi</p>", { current: "/", openIncidents: 17 });
  assert.match(html, /<a href="\/incidents">[\s\S]*?<span class="rail-count">17<span class="sr-only"> open<\/span><\/span>/);
  // and only there — a count beside Topology would be counting nothing it lists
  assert.equal([...html.matchAll(/class="rail-count"/g)].length, 1);
});

// "Nothing is on fire" is what an absent badge already says. A rail that always carries a
// number trains the eye to stop reading it.
test("no badge at zero", () => {
  assert.doesNotMatch(bodyOf(layout("Test", "<p>hi</p>", { openIncidents: 0 })), /rail-count/);
});

// undefined is not zero. A page that could not read the count must not assert that nothing is
// firing — that is exactly the wrong thing to say when the reason is that the database is down.
test("no badge when the count is unknown", () => {
  assert.doesNotMatch(bodyOf(layout("Test", "<p>hi</p>", {})), /rail-count/);
  assert.doesNotMatch(bodyOf(layout("Test", "<p>hi</p>", { openIncidents: undefined })), /rail-count/);
});

// Four digits in a nav badge is not a number anyone reads.
test("the badge is bounded", () => {
  assert.match(layout("Test", "<p>hi</p>", { openIncidents: 4000 }), />999\+<span class="sr-only">/);
  assert.match(layout("Test", "<p>hi</p>", { openIncidents: 999 }), />999<span class="sr-only">/);
});

// The session note moved out of the top bar, where it was also the first thing dropped when the
// bar ran out of room — a poor place for the only statement that this dashboard is read-only.
test("the session note sits at the foot of the rail, on one line with sign out", () => {
  const html = layout("Test", "<p>hi</p>", { current: "/" });
  // The theme control is the foot's first child; the note and sign out share the line under it.
  assert.match(
    html,
    /<div class="rail-foot"><div class="theme" role="group" aria-label="Colour theme">(?:<a href="\/theme\/(?:auto|light|dark)"[^>]*>[A-Za-z]+<\/a>){3}<\/div><div class="rail-session"><p class="rail-note">Read-only · session \d+h<\/p><form class="signout" method="post" action="\/logout">/
  );
  const bar = bodyOf(html).slice(
    bodyOf(html).indexOf(`<header class="topbar">`),
    bodyOf(html).indexOf(`<header class="rail">`)
  );
  assert.doesNotMatch(bar, /session/, "the note is the rail's now");
});

// Only the live indicator describes THIS page, which is what the bar is for.
test("the top bar holds the burger and the brand, and nothing about the page", () => {
  const html = bodyOf(layout("Test", "<p>hi</p>", { refresh: true }));
  const bar = html.slice(html.indexOf(`<header class="topbar">`), html.indexOf(`<header class="rail">`));
  assert.match(bar, /class="nav-toggle"/);
  assert.match(bar, /<a class="brand" href="\/">/);
  assert.doesNotMatch(bar, /page-note|class="seg"|updates every/, "a page's controls live in its own title row");
});

// A bare page has no rail at all, so it has no badge and no note to render.
test("a bare page renders neither the badge nor the note", () => {
  const html = bodyOf(layout("Sign in", "<p>hi</p>", { chrome: "bare", openIncidents: 9 }));
  assert.doesNotMatch(html, /rail-count|rail-note|rail-group/);
});

// The count is chrome, so every page carries it — including the two with no database of their
// own. A page that forgot to thread it through would silently lose the badge on that route.
test("every page renders the badge, not just the ones with a database", () => {
  const pages: [string, string][] = [
    ["overview", overviewPage({ ...emptyOverview, tokens }, [], new Date(), 17)],
    ["list", listPage(page([row]), parseFilters(new URLSearchParams("")), new Date(), 17)],
    ["detail", detailPage({ incident: { ...row, rca: "x", channel: null, thread_ts: null }, remediations: [], feedback: [] }, new Date(), 17)],
    ["topology", topologyPage(baseTopology, NONCE, ASSETS, 17)],
    ["context", contextPage(CTX, 17)],
    ["skill", skillPage(CTX.skills[0], 17)],
  ];
  for (const [name, html] of pages) {
    assert.match(html, /<span class="rail-count">17/, `${name} drops the badge`);
  }
});

// Measured, not eyeballed: --text-dim at .75 alpha over the light surface renders #828a93,
// which is 3.50:1 — under the 4.5:1 this 11px text needs. What makes a rail caption read as a
// caption is its size, tracking and case, none of which cost contrast.
test("nothing in the rail dims itself with opacity", () => {
  for (const sel of ["\\.rail-group", "\\.rail-note"]) {
    const rule = STYLES.match(new RegExp(`^${sel} \\{[^}]*\\}`, "m"))?.[0] ?? "";
    assert.ok(rule, `no ${sel} rule`);
    assert.doesNotMatch(rule, /opacity/, `${sel} buys its hierarchy with contrast it cannot spare`);
  }
});

// The separation is a hairline plus a weight step — not colour, which belongs to severity.
test("sign out is not shaped like a fifth destination", () => {
  assert.match(STYLES, /form\.signout button \{[^}]*font-weight: 500/);
  assert.match(STYLES, /\.rail-foot \{[^}]*border-top: 1px solid var\(--border\)/);
});

// Below 60rem the rail lies down, and the structure that made sense down a column has to be
// unmade: a caption belongs above the items it labels, and inline between them it reads as a
// sixth and seventh destination. This is a viewport media query, so it cannot be rendered in
// the preview harness — the guard is that the block still resets each thing it has to.
test("the horizontal bar unmakes the column's structure", () => {
  const bar = STYLES.match(/@media \(max-width: 60rem\)[^{]*\{[\s\S]*?\n\}/)?.[0] ?? "";
  assert.ok(bar, "no bar block");
  assert.match(bar, /\.rail-group \{ display: none/, "captions would read as extra destinations");
  assert.match(bar, /\.rail nav ul \{[^}]*flex-direction: row/);
  assert.match(bar, /\.rail-foot \{[^}]*border-top: 0/, "a rule above a foot that is no longer a foot");
  assert.match(bar, /\.rail-note \{ display: none/, "the page footer carries it in full anyway");
  // the grouping survives for a screen reader — the lists stay lists
  assert.doesNotMatch(bar, /\.rail nav ul \{[^}]*display: contents/);
  // Nine destinations (2026-10-20, the two memory pages) do not fit one row at 900px: measured
  // 329px past the bar and 180px of page scroll. The lists wrap instead — labels stay whole.
  assert.match(bar, /\.rail nav \{[^}]*flex-wrap: wrap/);
  assert.match(bar, /\.rail nav ul \{[^}]*flex-wrap: wrap/);
});

// ---------- the mobile drawer ----------

// A checkbox, because a page with no script policy has no other way to hold a toggle. The
// objection that ruled out a COLLAPSE toggle does not apply: that one is a preference and would
// have to survive navigation, which a server-rendered page cannot do. A drawer is transient,
// and closing when you pick a destination is what it should do.
test("the drawer is a checkbox the label toggles, and ships no script", () => {
  const html = layout("Test", "<p>hi</p>", { current: "/" });
  const body = bodyOf(html);
  assert.match(body, /<input type="checkbox" id="nav-open" class="nav-state" aria-label="Navigation menu">/);
  assert.match(body, /<label class="nav-toggle" for="nav-open" aria-hidden="true">/);
  assert.doesNotMatch(body, /<script/, "the whole point of the checkbox is that there is none");
});

// The combinator only reaches forward, so the input has to precede everything it styles.
test("the checkbox precedes the scrim and the rail it opens", () => {
  const body = bodyOf(layout("Test", "<p>hi</p>", { current: "/" }));
  const input = body.indexOf(`id="nav-open"`);
  assert.ok(input >= 0);
  assert.ok(input < body.indexOf(`class="nav-scrim"`), "the scrim is out of the combinator's reach");
  assert.ok(input < body.indexOf(`<header class="rail">`), "the rail is out of the combinator's reach");
});

// The label carries no accessible name: the checkbox has it, and naming both announces the
// control twice.
test("the drawer control is named once", () => {
  const body = bodyOf(layout("Test", "<p>hi</p>", { current: "/" }));
  assert.equal([...body.matchAll(/aria-label="Navigation menu"/g)].length, 1);
  assert.match(body, /<label class="nav-toggle"[^>]*aria-hidden="true"/);
  // the scrim duplicates a control that is already in the tab order, so it is hidden too
  assert.match(body, /<label class="nav-scrim" for="nav-open" aria-hidden="true">/);
});

// A drawer that is only translated out of sight is still in the tab order: a keyboard user
// lands in a menu they cannot see. visibility is what takes it out.
test("the closed drawer is out of the tab order, not merely off-screen", () => {
  // Matched on the rules themselves, not on the block. There are two @media blocks at 46rem —
  // the typographic one and the drawer — and a regex anchored to the breakpoint picks whichever
  // comes first in the file.
  assert.match(STYLES, /\.rail \{[^}]*transform: translateX\(-100%\)[^}]*visibility: hidden/);
  assert.match(STYLES, /#nav-open:checked ~ \.rail \{[^}]*transform: none; visibility: visible/);
});

// The input is a 1px box in the corner, so its own ring would be invisible — it has to be
// painted on the label a pointer actually sees.
test("the drawer control shows a focus ring", () => {
  assert.match(STYLES, /\.nav-state:focus-visible ~ \.topbar \.nav-toggle \{[^}]*outline: 2px solid var\(--accent\)/);
});

// A bare page has no rail, so it has nothing to open.
test("a bare page ships no drawer machinery", () => {
  const body = bodyOf(layout("Sign in", "<p>hi</p>", { chrome: "bare" }));
  assert.doesNotMatch(body, /nav-open|nav-toggle|nav-scrim/);
});

// The bar and the drawer are different answers at different widths and must not both apply:
// the bar block now stops where the drawer starts.
test("the bar and the drawer do not overlap", () => {
  assert.match(STYLES, /@media \(max-width: 60rem\) and \(min-width: 46\.0625rem\)/);
  assert.match(STYLES, /@media \(max-width: 46rem\) \{/);
});

// It replaced an icons-only bar that clipped every label. A drawer keeps them, so the clip is
// gone — and it has to be, because the rail now also carries group captions and a badge.
test("nothing clips the rail's labels any more", () => {
  assert.doesNotMatch(STYLES, /\.rail \.lbl \{/);
});

// The drawer is the one place motion carries meaning — it comes from the edge it lives on,
// which says it was always there rather than that it appeared. Guarded like every other
// transition in this sheet, and the visibility delay is what lets the slide be seen at all.
test("the drawer slides, behind the reduced-motion guard", () => {
  assert.match(STYLES, /\.rail \{ transition: transform \.22s ease, visibility 0s linear \.22s; \}/);
  assert.match(STYLES, /#nav-open:checked ~ \.rail \{ transition: transform \.22s ease, visibility 0s; \}/);
  const guard = STYLES.slice(0, STYLES.indexOf(".rail { transition: transform"));
  assert.match(guard.slice(-260), /@media \(prefers-reduced-motion: no-preference\)/);
});

// ---------- the dependency map ----------

// An arrow is nothing but its stroke, and in the light scheme a card is nothing but its
// outline (--surface and --surface-raised are the same white, so the card has no fill contrast
// at all). Both were once drawn in --border-strong — a BORDER token — at 1.65:1, against the
// 3:1 a load-bearing graphic needs.
//
// The CARDS moved to Tailwind, so their half of this now lives in client/card-variants.test.ts.
// What is left here is the library's own furniture, which stays plain CSS, plus the ALIAS that
// carries the decision across: `border-border` must point at --mark-line and not at --border,
// or every card silently drops onto a hairline token.
test("the map's structural strokes come off the mark ramp, not a border token", async () => {
  for (const sel of ["\\.react-flow__edge-path", "\\.react-flow__arrowhead \\*"]) {
    const rule = STYLES.match(new RegExp(`^${sel} \\{[^}]*\\}`, "m"))?.[0] ?? "";
    assert.ok(rule, `no ${sel} rule`);
    assert.match(rule, /var\(--mark-line\)/, `${sel} still draws in a border token`);
    assert.doesNotMatch(rule, /var\(--border-strong\)/);
  }
  assert.match(STYLES, /--mark-line: #7d8797/);

  const tw = await readFile(new URL("./client/tailwind.css", import.meta.url), "utf8");
  assert.match(tw, /--color-border: var\(--mark-line\)/, "the alias is the decision, not a mapping");
  assert.doesNotMatch(tw, /--color-border: var\(--border\)/);
});

// The dot grid stays where it is, and that is a decision rather than an oversight: it is a
// texture, it carries nothing, and so it has no contrast bar to clear. React Flow draws it as
// <circle> inside a <pattern>, which is why the selector changed and the reasoning did not.
test("the map's decorative lines are left alone", () => {
  assert.match(STYLES, /\.react-flow__background pattern circle \{ fill: var\(--border\); \}/);
});

// The cards are Tailwind now, so styles.ts must not still be styling them: its sheet is linked
// LAST in the head, after the map's own, so a leftover rule would beat every shadcn variant and
// the two systems would fight on a page nobody would think to check.
test("styles.ts no longer styles the map's cards", () => {
  assert.doesNotMatch(STYLES, /^\.topo-node|^\.topo-self|^\.topo-legend|^\.topo-swatch/m);
  // What it keeps is the frame and the library's furniture.
  assert.match(STYLES, /^\.topo-view \{/m);
  assert.match(STYLES, /^\.react-flow__controls \{/m);
});

test("the map's frame states a height", () => {
  assert.match(STYLES, /\.topo-view \{ height: clamp\([^)]*\); width: 100%; \}/);
});

// The vocabulary was never stated: an amber dashed card means "not configured" and an accented
// one means "over SQS via llm-worker" — the one fact this map exists to make obvious — and a
// reader had to already know.
//
// The key is rendered by the client now, so what the server can be held to is that it does NOT
// render one. The rule the key exists for — same element, same classes as the drawing — is
// asserted where it now lives: legend.tsx calls the same cardClass() the cards do, and
// card-variants.test.ts pins that a caller's size override merges instead of stacking.
test("the key is built from the same composition as the cards, not a copy of it", async () => {
  const legend = await readFile(new URL("./client/legend.tsx", import.meta.url), "utf8");
  assert.match(legend, /cardClass\(/, "the swatch must be a real card");
  assert.doesNotMatch(legend, /border-warning|border-primary|bg-card/,
    "a hand-copied class here is exactly the drift the swatch rule exists to stop");
  // Conditional on what was drawn: a key explaining a mark that is not on screen is a key that
  // has to be read past.
  assert.match(legend, /viaWorker \?/);
  assert.match(legend, /unconfigured \?/);
});

// The affordance note names three gestures, none of them discoverable from React Flow's own
// controls. It lives in the component now; on a phone the row wraps and it stops being pushed
// to the far end, which is a Tailwind variant on the element rather than a rewrite in CSS.
test("the legend states the affordances the controls do not", async () => {
  const legend = await readFile(new URL("./client/legend.tsx", import.meta.url), "utf8");
  assert.match(legend, /opens a card/);
  assert.match(legend, /jumps to its row below/);
  assert.match(legend, /max-\[46rem\]:ml-0/, "nothing to push it to once the row wraps");
});

// A marquee is exactly what a reader who asked for less motion asked to be rid of. The edge
// keeps its accent stroke, so the fact it carries survives without the movement carrying it.
test("the animated edge stops for reduced motion but keeps its colour", () => {
  assert.match(
    STYLES,
    /@media \(prefers-reduced-motion: reduce\) \{\s*\.react-flow__edge\.animated \.react-flow__edge-path \{ animation: none; \}/
  );
  assert.match(STYLES, /\.topo-edge-sqs \.react-flow__edge-path \{ stroke: var\(--accent\)/);
});

// The disclosure fills its card, and that is a size variant on the shared Button now rather
// than a CSS rule that once got left scoped to .topo-capability while the component around it
// was generalised — which put Postgres, Redis and both SQS cards on a browser button's default
// padding, 7px out of line with everything else, invisible to every test.
test("the disclosure fills its card, for every card that has one", async () => {
  const button = await readFile(new URL("./client/ui/button.tsx", import.meta.url), "utf8");
  assert.match(button, /fill:\s*"w-full h-full p-0/, "it must take the whole card surface");
  const nodes = await readFile(new URL("./client/nodes.tsx", import.meta.url), "utf8");
  // Keyed on having children, not on being a tool family. That generalisation is the bug's
  // other half and the reason the CSS scoping mattered.
  assert.match(nodes, /d\.expanded !== undefined/);
  assert.match(nodes, /size="fill"/);
});

// Icons come from lucide-react — the set shadcn/ui itself uses. shadcn ships no icons of its
// own, so taking lucide alone gets the drawing without bringing Tailwind alongside a stylesheet
// that has its contrast ratios computed and written down.
test("icons are lucide, imported by name so esbuild can drop the rest", async () => {
  const src = await readFile(new URL("./client/icons.tsx", import.meta.url), "utf8");
  assert.match(src, /from "lucide-react"/, "imported from the package root");
  // Anchored to an import STATEMENT, not any occurrence: the comment above the imports
  // explains why a deep path is wrong, and so contains the string it forbids.
  assert.doesNotMatch(src, /from "lucide-react\/dist/, "a deep import would pin an internal path");
  // Every IconName must map to a component, or a card renders nothing where its glyph goes.
  // The Record type enforces it at compile time; this is the guard for the union growing.
  const types = await readFile(new URL("./topology-types.ts", import.meta.url), "utf8");
  const union = /export type IconName =\s*([^;]+);/.exec(types)?.[1] ?? "";
  for (const name of union.match(/"([a-z]+)"/g) ?? []) {
    assert.match(src, new RegExp(`\\b${name.replace(/"/g, "")}:`), `${name} has no glyph`);
  }
});

// @xyflow/react is MIT and free, and its authors ask that the attribution stay unless you hold
// a Pro licence. It stays — dimmed to the weight of a caption, not removed with proOptions.
test("React Flow keeps its attribution", async () => {
  const src = await readFile(new URL("./client/topology.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(src, /hideAttribution/);
  assert.match(STYLES, /\.react-flow__attribution \{/);
});

// Expanding a family used to move the count column sideways under the reader's pointer, on the
// very click that was supposed to reveal something. Auto layout sizes columns from content, so
// inserting a list of tool names re-divided the whole table.
// Every table wants the auto algorithm: it divides the frame in proportion to what each column
// could use, which is what balances the RCA's Evidence table at roughly 65/35 without a number
// being written down anywhere. The one fixed table (the MCP tools table) left with /topology's
// 2026-11-19 list.
test("no table is laid out fixed", () => {
  assert.equal([...STYLES.matchAll(/table-layout: fixed/g)].length, 0);
  assert.doesNotMatch(STYLES, /^table \{[^}]*table-layout/m, "a blanket rule would flatten Evidence");
});

// A <details> in a table row expands that row and pushes everything below it off the screen —
// why skillPage exists, and why /topology's tool list moved to cards. Neither page has one now.
test("no page puts a disclosure in a table", () => {
  assert.doesNotMatch(bodyOf(contextPage(CTX)), /<details/);
  const t: Topology = { ...baseTopology, capabilities: [{ name: "loki", tools: [{ name: "loki_query", write: false }] }] };
  assert.doesNotMatch(bodyOf(topologyPage(t, NONCE, ASSETS)), /<details/);
});

// ---------- the core prompt ----------

// The page showed the core prompt's SIZE while showing every skill's text in full — the
// conditional half rendered, the unconditional and larger half hidden.
test("the context page leads to the prompt instead of only measuring it", () => {
  const html = contextPage(CTX);
  assert.match(html, /<a class="standalone" href="\/prompt">Read the prompt →<\/a>/);
  // the numbers stay: the link is a way in, not a replacement for the summary
  assert.match(html, /267 lines/);
});

// On its own page for the reason skillPage exists: 24,000 characters inline would bury the
// budget table under four screens of prompt.
test("the prompt page renders the text the process is holding", () => {
  const html = promptPage(CTX);
  assert.match(html, /<section class="card md"><p>You are an expert DevOps AI Agent\./);
  assert.match(html, /<h1 translate="no">prompts\/system\.md<\/h1>/);
  assert.match(html, /Lines<\/span><\/dt><dd>267<span>24,100 chars/);
  assert.match(html, /Tokens<\/span><\/dt><dd>~8,034<span>/);
  // the rail keeps Context lit, the way a skill page does
  assert.match(html, /<a href="\/context" aria-current="page">/);
});

// The distinction the page exists for. buildStaticSystemPrompt reads the file once and caches
// it, and the file is editable without a rebuild — so git, the pod's disk and this string can
// all disagree, and only this one decides what the agent says.
test("the prompt page says the text is the running copy, not the file", () => {
  const html = promptPage(CTX);
  assert.match(html, /this process is holding/);
  assert.match(html, /read once at boot and cached/);
});

// It is file content rather than LLM output, which is a weaker threat — and it goes through
// esc() anyway, because the rule in this file has no exceptions.
test("the prompt body is escaped", () => {
  const hostile: ContextView = { ...CTX, core: { ...CTX.core, body: `<img src=x onerror="alert(1)">` } };
  const html = promptPage(hostile);
  assert.doesNotMatch(html, /<img src=x/);
  assert.match(html, /&lt;img src=x/);
});

// A skill's name is a filename and the skill route matches one segment under /context, so a
// reserved word there could one day be shadowed by a file someone adds to prompts/skills. A
// route that cannot collide beats a guard that has to remember to.
test("a skill called 'prompt' cannot shadow the prompt page", () => {
  assert.deepEqual(matchRoute("/prompt"), { kind: "prompt" });
  assert.deepEqual(matchRoute("/context/prompt"), { kind: "skill", name: "prompt" });
});

// ---------- the last dead ends ----------

// A severity IS a filter the list already has a field for, so following one lands on a page
// that explains itself: the Severity select comes up set to the value that was clicked.
test("the severity legend rows lead to the incidents behind them", () => {
  const html = overviewPage(
    { ...emptyOverview, severity: [{ severity: "critical", n: 27 }, { severity: "warning", n: 44 }] },
    []
  );
  assert.match(html, /<a href="\/incidents\?severity=critical" aria-label="critical: 27 incidents">/);
  assert.match(html, /<a href="\/incidents\?severity=warning"/);
  // the whole row is the target, not just the name
  assert.match(html, /<a href="\/incidents\?severity=critical"[^>]*><span class="donut-swatch"/);
});

// The most consequential figure on the page, and until now it went nowhere.
test("the worse figure leads to the incidents behind it, and only when there are any", () => {
  const some = overviewPage({ ...emptyOverview, verdicts: { recovered: 4, worse: 2 } }, []);
  assert.match(some, /href="\/incidents\?verdict=worse"/);
  assert.match(some, /aria-label="Made it worse — see the 2 incidents a remediation left worse"/);

  // a tile reading zero has nothing to show, and a link to an empty list is the dead end this
  // was supposed to stop being
  const none = overviewPage({ ...emptyOverview, verdicts: { recovered: 4 } }, []);
  assert.doesNotMatch(none, /verdict=worse/);
});

// ---------- the verdict filter ----------

// URL-only: the form's six controls are a fixed 6 -> 3 -> 2 ladder and six is what divides
// evenly at every step. A seventh control would re-cut every row of it.
test("a verdict filter is parsed, and only from the four a checker can write", () => {
  assert.equal(parseFilters(new URLSearchParams("verdict=worse")).verdict, "worse");
  assert.equal(parseFilters(new URLSearchParams("verdict=recovered")).verdict, "recovered");
  // anything else is ignored rather than returning an empty page for a filter that cannot be true
  assert.equal(parseFilters(new URLSearchParams("verdict=exploded")).verdict, null);
  assert.equal(parseFilters(new URLSearchParams("")).verdict, null);
});

// A filter nobody can see is a filter nobody can clear.
test("the verdict filter shows as a chip that removes only itself", () => {
  const f = parseFilters(new URLSearchParams("verdict=worse&severity=critical&page=3"));
  const html = listPage(page([row]), f);
  assert.match(html, /<ul class="chips">/);
  assert.match(html, /<span class="chip-key">Verdict<\/span>worse/);
  // the × drops the verdict and keeps the rest — and returns to page 1, because page 3 of the
  // old result set is not a place in the larger new one
  const remove = html.match(/aria-label="Remove the worse verdict filter"/) ? html : "";
  assert.ok(remove, "no remove control");
  assert.match(html, /href="\/incidents\?severity=critical"[^>]*aria-label="Remove/);
});

test("no chip row when nothing needs one", () => {
  assert.doesNotMatch(bodyOf(listPage(page([row]), parseFilters(new URLSearchParams("severity=critical")))), /class="chips"/);
});

// Paging has to carry it or the second page silently drops the filter.
test("the verdict survives paging", () => {
  const f = parseFilters(new URLSearchParams("verdict=worse"));
  const html = listPage(page([row], { hasMore: true, total: 40 }), f);
  assert.match(html, /href="\/incidents\?verdict=worse&amp;page=2"/);
});

// ---------- the narrow-width fixes ----------

// justify-content has to be reset with the axis: `center` centres the pair vertically on the
// column and horizontally the moment the direction flips.
test("the chart's count is a caption above it, on one baseline", () => {
  assert.match(STYLES, /\.chart-head \.figure \{[^}]*flex-direction: row[^}]*align-items: baseline/);
  assert.match(STYLES, /\.chart-card \{[^}]*flex-direction: column/);
});

// Laying the caption and the value on one line exists to buy height back; giving every tile a
// border, a shadow and a 16px gap handed it straight back — 315px against ~190px at 390px.
test("the fact shelf drops the card treatment at the width it was built for", () => {
  const q = STYLES.match(/@container page \(max-width: 26rem\) \{[\s\S]*?\n\}/)?.[0] ?? "";
  assert.ok(q, "no 26rem block");
  assert.match(q, /\.stats\.facts \{[^}]*gap: 0/);
  assert.match(q, /\.stats\.facts \.stat \{[^}]*box-shadow: none/);
  assert.match(q, /\.stats\.facts \.stat \+ \.stat \{ border-top/);
  // the spine is the row's severity, not the card's, and survives the loss of the card
  assert.match(q, /\.stats\.facts \.stat\[data-tone\] \{ box-shadow: inset var\(--spine-w\)/);
});

// Two findings from the UI audit, both invisible to every other test and to reading the source.
test("the disclosure leaves room for the controls stacked on top of it", async () => {
  const button = await readFile(new URL("./client/ui/button.tsx", import.meta.url), "utf8");
  // The + sits at right-centre and the ↓ at bottom-right, both ON TOP of the fill button. The
  // caption truncated underneath them until the button reserved the lane.
  assert.match(button, /fill: "[^"]*\bpr-6\b/);
  // 16x16 measured, beside a target ten times its area. 44 is the touch figure and does not fit
  // a 56px card; 24 is what it can spare. The ceiling is named in the source.
  assert.match(button, /icon: "size-6\b/);
});

// The map was the only place in the product rendering 10px text, while the tables it links to
// are 11px. A map whose captions are smaller than the rows below reads as a different product.
test("the map uses the product's own smallest size, not one below it", async () => {
  const tw = await readFile(new URL("./client/tailwind.css", import.meta.url), "utf8");
  assert.match(tw, /--text-2xs: var\(--fs-2xs\)/);
  assert.doesNotMatch(tw, /--text-2xs: var\(--fs-3xs/);
});

// The seam was losing EVERY contest and it took an underlined card caption to notice. An
// unlayered declaration beats any layered one whatever the specificity, so with utilities in
// `@layer utilities`, `a { text-decoration: underline }` in styles.ts (0,0,1) beat
// `.no-underline` (0,1,0) — and so did every other plain rule in that file, on every card.
// Not a source-order problem; no specificity fixes it. The theme stays layered because it is
// only variable declarations and SHOULD lose to anything the page states itself.
test("Tailwind's utilities are unlayered, or styles.ts wins every contest on the map", async () => {
  const tw = await readFile(new URL("./client/tailwind.css", import.meta.url), "utf8");
  assert.match(tw, /@import "tailwindcss\/utilities\.css";/, "utilities must not be in a layer");
  assert.doesNotMatch(tw, /utilities\.css" layer\(/);
  assert.match(tw, /@import "tailwindcss\/theme\.css" layer\(theme\)/, "the theme still is");
});

// The RCA page learned this the hard way and the markdown block repeated it: --fs-base is
// SMALLER than the --fs-md body, so every ## in a prompt rendered as a heading a reader had to
// be told was one. A heading may match its body's size and rank by weight and space; it may
// never be smaller than the text it introduces.
test("a rendered heading is never smaller than its own paragraph", () => {
  // The block declares NO size — it inherits the page's --fs-base body, so it cannot drift
  // into being a different typographic system inside the same card again.
  const decl = /^\.md \{[^}]*\}/m.exec(STYLES)?.[0] ?? "";
  assert.ok(decl, "no .md rule");
  assert.doesNotMatch(decl, /font-size/, "the block must inherit the page's body size");
  for (const h of ["h3", "h4"]) {
    const size = new RegExp(`\\.md ${h} \\{[^}]*font-size: var\\(--([\\w-]+)\\)`).exec(STYLES)?.[1];
    assert.ok(size, `no .md ${h} size`);
    assert.notEqual(size, "fs-base", `${h} is smaller than the body it introduces`);
  }
});

// Three of the four assessed severities were missing from TONE, so every incident the agent did
// not call Critical rendered a GREY badge, a grey row spine and a grey donut slice — on a
// dashboard whose premise is that severity carries colour. The set is imported from the module
// that WRITES it (parseSeverity's own allowlist) rather than transcribed, so a fifth level added
// there fails here instead of shipping colourless.
test("every severity the agent can assess carries a tone", async () => {
  const { ASSESSED_SEVERITIES } = await import("../agent/incidents/index.js");
  for (const sev of ASSESSED_SEVERITIES) {
    const html = detailPage({
      incident: { ...row, severity: sev, rca: "plain", channel: null, thread_ts: null },
      remediations: [], feedback: [],
    });
    const badge = new RegExp(`<span class="badge"([^>]*)>${sev}</span>`).exec(html);
    assert.ok(badge, `${sev} should render a badge`);
    assert.match(badge![1]!, /data-tone="(critical|warning|info)"/, `${sev} renders untoned`);
  }
  // Nothing maps to `ok`: green would assert a low-severity incident is good news, and this map
  // is deliberately silent rather than wrong (the same reason `inconclusive` is absent).
  for (const sev of ASSESSED_SEVERITIES) {
    const html = detailPage({
      incident: { ...row, severity: sev, rca: "plain", channel: null, thread_ts: null },
      remediations: [], feedback: [],
    });
    assert.doesNotMatch(html, new RegExp(`<span class="badge" data-tone="ok">${sev}</span>`));
  }
});

// The two fields are a field LIST, not two chips. As flex peers they sized from their own
// content — Severity is one word (94px measured), Confidence is a word plus the sentence that
// explains it (647px) — so they sat side by side at wildly different widths with the labels
// landing nowhere near each other. A grid gives the labels one column and the values another.
test("the RCA's field strip is a grid, so its labels line up", () => {
  assert.match(STYLES, /\.rca-fields \{[^}]*display: grid/);
  assert.match(STYLES, /\.rca-fields \{[^}]*grid-template-columns: max-content minmax\(0, 1fr\)/);
  // The <div> only groups the pair for the <dl>; its box has to disappear or every pair is one
  // cell and the columns never align.
  assert.match(STYLES, /\.rca-fields > div \{ display: contents; \}/);
});

// ---- Benchmark page -------------------------------------------------------------------------

const benchRun = (over: Partial<BenchRun> = {}): BenchRun => ({
  at: "2026-09-08T05:28:45.000Z", sha: "4f1a94c8e2b1",
  provider: "router", backends: "private-llm-chatgpt (gpt-5-nano)", maxTokens: 8096,
  cases: 1, attempts: 5, pass1: 0, passK: 1, passHatK: 0,
  axes: { proposal: [1, 5], grounding: [5, 5] },
  marks: { "A02-oomkilled-at-limit": "xxxx." },
  failures: [1, 2, 3, 4].map((n) => ({
    case: "A02-oomkilled-at-limit", attempt: n,
    reasons: ["no proposal; expected k8s_set_resources"],
  })),
  ...over,
});

test("a suite run older than two weeks is flagged stale; a fresh one is not", () => {
  const stale = benchPage([benchRun({ at: new Date(Date.now() - 15 * 86_400_000).toISOString() })]);
  assert.match(stale, /<div class="stat" data-tone="warning">[\s\S]*?Suite runs[\s\S]*?stale, re-run it/);
  const fresh = benchPage([benchRun({ at: new Date(Date.now() - 2 * 86_400_000).toISOString() })]);
  assert.doesNotMatch(fresh, /stale, re-run it/);
});

test("a run reads as a shape: one mark per attempt, in order", () => {
  const html = benchPage([benchRun()]);
  const marks = /<span class="marks" role="img"[^>]*>((?:<span class="mk-[^"]*"[^>]*>[^<]*<\/span>)*)/.exec(html);
  assert.ok(marks, "the marks strip is missing");
  // xxxx. — four failures then a pass. A single percentage cannot tell that from .xxxx
  assert.equal([...marks[1]!.matchAll(/class="mk-(pass|fail)"/g)].map((m) => m[1]).join(","),
    "fail,fail,fail,fail,pass");
});

test("pass^k leads, and a one-attempt run does not print its rate twice", () => {
  const five = benchPage([benchRun()]);
  assert.match(five, /class="bench-rate"[^>]*>0%<\/span>\s*<span class="meta">pass\^5/);
  assert.match(five, /pass@1 0% · pass@5 100%/);

  // With k=1 all three rates are the same number; "pass@1 100% · pass@1 100%" reads as a bug.
  const one = benchPage([benchRun({ attempts: 1, pass1: 1, passK: 1, passHatK: 1, marks: { "A02-oomkilled-at-limit": "." }, failures: [] })]);
  assert.doesNotMatch(one, /pass@1 [^·]*· pass@1/);
  assert.match(one, /not a measure of consistency/);
});

test("every failed attempt states its reason, under the case it belongs to", () => {
  const html = benchPage([benchRun()]);
  // Four attempts, one identical reason, so the reason is stated ONCE and carries the four
  // attempt numbers. It used to be printed four times at the foot of the card.
  assert.match(html, /<span class="att">#1 #2 #3 #4<\/span> no proposal; expected k8s_set_resources/);
  assert.equal([...html.matchAll(/no proposal; expected k8s_set_resources/g)].length, 1);
  // Inside the case list, not after it: the reasons are the row's third cell.
  assert.match(html, /<ul class="bench-cases"[\s\S]*<details class="case-why">[\s\S]*<\/ul>/);

  const clean = benchPage([benchRun({ passHatK: 1, marks: { "A02-oomkilled-at-limit": "." }, failures: [] })]);
  // The ELEMENT, not the class name: STYLES is inlined into every page, so `.case-why` as a
  // CSS selector is present whether or not any case failed.
  assert.doesNotMatch(clean, /<details class="case-why"/);
});

// The page is reachable without a database — that is the state someone lands in before their
// first run, and an error page would not tell them what to do about it.
test("no runs explains why there are none instead of showing an empty card", () => {
  const html = benchPage([]);
  assert.match(html, /No benchmark runs stored yet/);
  assert.match(html, /history\.jsonl/);
});

test("run metadata is escaped, not interpolated raw", () => {
  const html = benchPage([benchRun({ backends: '<img src=x onerror=alert(1)>', sha: "a&b" })]);
  assert.doesNotMatch(html, /<img src=x/);
  assert.match(html, /&lt;img src=x/);
  assert.match(html, /a&amp;b/);
});

test("the by-case table ranks worst first, and the runs list newest first", () => {
  const html = benchPage([
    benchRun({ at: "2026-09-01T00:00:00.000Z", passHatK: 1, marks: { easy: ".....", hard: "xxxxx" }, failures: [] }),
    benchRun({ at: "2026-09-08T00:00:00.000Z", passHatK: 0, marks: { easy: ".....", hard: "x...x" }, failures: [] }),
  ]);
  const cases = [...html.matchAll(/data-label="Case"><code translate="no">(easy|hard)<\/code>/g)].map((m) => m[1]);
  assert.deepEqual(cases, ["hard", "easy"], "sorted best-first, a benchmark says what already works");

  // The heading claims an order; the page must not depend on the caller for it.
  const rates = [...html.matchAll(/class="bench-rate"[^>]*>(\d+)%/g)].map((m) => m[1]);
  assert.deepEqual(rates, ["0", "100"], "the newer run has to come first however the caller sorted");
});

test("one configuration is labelled as one, not presented as a ranking", () => {
  const html = benchPage([benchRun()]);
  assert.match(html, /only one measured so far/);
  assert.doesNotMatch(html, /By configuration[\s\S]{0,200}best first/);
});


// Priority 1 in the UI/UX guidance, and the first version of this page had no answer for it:
// the marks strip is the reason the page exists and it is exactly what a screen reader cannot
// see. Glyph-by-glyph it reads "black circle black circle multiplication x".
test("the marks strip names itself, and its glyphs stay out of the way", () => {
  const html = benchPage([benchRun({ marks: { "A02-oomkilled-at-limit": "xxxx." } })]);
  assert.match(html, /class="marks" role="img" aria-label="4 of 5 attempts failed, in order: fail, fail, fail, fail, pass"/);
  assert.equal([...html.matchAll(/class="mk-(pass|fail)" aria-hidden="true"/g)].length, 5);
  // Exactly one per case, and never nested: an outer unlabelled wrapper is the element a
  // screen reader reaches first, and it says nothing.
  assert.equal([...html.matchAll(/class="marks"/g)].length, 1);
  assert.doesNotMatch(html, /class="marks"[^>]*>\s*<span class="marks"/);

  const clean = benchPage([benchRun({ marks: { a: "..." }, failures: [] })]);
  assert.match(clean, /aria-label="all 3 attempts passed"/);
});

// The helpers carry the roles and the per-cell data-label that turn a table into captioned
// cards below 40rem. Hand-rolled markup opted these two tables out of it silently.
test("both aggregate tables are built with the shared table helpers", () => {
  const html = benchPage([benchRun()]);
  assert.equal([...html.matchAll(/<table role="table" data-stack data-pairs class="bench-table">/g)].length, 2);
  assert.match(html, /<th role="columnheader">Pass rate<\/th>/);
  assert.match(html, /<td role="cell" class="num" data-label="Attempts">/);
});

// The Benchmark page shipped written against ANOTHER design system's token names: --muted used
// five times and --line three, neither defined anywhere. A colour that resolves to nothing
// falls back to inherited (so dimmed text was not dim) and a border that resolves to nothing is
// an invalid declaration (so the table had no row separators at all). Both measured in the
// browser before the fix; neither is visible from reading the CSS, because a var() typo looks
// exactly like a var() that works.
//
// Whole-stylesheet, not bench-specific: this is a class of bug, and the next page written from
// a different set of habits would reintroduce it somewhere else.
test("every custom property the stylesheet reads is one it also defines", () => {
  // NOT anchored to the line start: the token block declares several per line
  // (--sp-1: .25rem; --sp-2: .5rem; …) and an anchored pattern sees only the first of each,
  // which reports 200 false positives and hides the real ones.
  const defined = new Set([...STYLES.matchAll(/(--[\w-]+)\s*:/g)].map((m) => m[1]!));
  assert.ok(defined.size > 40, `expected the token block, found ${defined.size}`);

  const missing = new Map<string, number>();
  // Bare var(--x) only. var(--x, fallback) is a deliberate choice — the fallback IS the value
  // when the token is absent — so it is not a typo and not counted.
  for (const m of STYLES.matchAll(/var\((--[\w-]+)\s*\)/g)) {
    const name = m[1]!;
    if (!defined.has(name)) missing.set(name, (missing.get(name) ?? 0) + 1);
  }
  assert.deepEqual(
    [...missing],
    [],
    `these resolve to nothing: a colour falls back to inherited, a border becomes invalid`
  );
});

// headers() emitted a plain <th> and only cell() carried a class, so th.num matched nothing and
// the nowrap written for the numeric columns never reached the header row. "Clean runs" wrapped
// at 73px and took all four headers to two lines with it (46px against the sibling table's 26).
// headers() carries a class now, and the rule has to out-specify table[data-stack] th — which is
// (0,1,2) BECAUSE the element selectors count. .bench-table th.num is (0,2,1) and wins on the
// class count; a bare .bench-table th is (0,1,1) and loses however late it is written.
test("the benchmark header row out-specifies the stacked-table rule it overrides", () => {
  assert.match(STYLES, /\.bench-table th\.num[^{]*\{[^}]*white-space: nowrap/);
  assert.doesNotMatch(STYLES, /^\.bench-table th \{/m, "a bare .bench-table th cannot win");
  // The class has to actually arrive, or the selector above is decoration again.
  assert.match(benchPage([benchRun()]), /<th role="columnheader" class="num">/);
});

// The real data has four attempts failing for one identical reason (A02 #1-#4). Listed per
// attempt that is four copies of one line; the grouping is what makes the reasons legible
// enough to sit in the list at all rather than behind a disclosure.
test("attempts that failed for the same reason are one line, not four", () => {
  const html = benchPage([benchRun({
    marks: { "A02-oomkilled-at-limit": "xxxx." },
    failures: [1, 2, 3, 4].map((n) => ({ case: "A02-oomkilled-at-limit", attempt: n, reasons: ["no proposal"] })),
  })]);
  assert.match(html, /<span class="att">#1 #2 #3 #4<\/span> no proposal/);
  assert.equal([...html.matchAll(/<\/span> no proposal<\/li>/g)].length, 1, "the reason is stated once");
});

// Closed by default and labelled with the count: the marks strip already shows THAT attempts
// failed, so a bare triangle would make a reader open every row to learn how many. And the
// summary is a pointer target — at --fs-sm its box is 20px, under WCAG 2.2 SC 2.5.8's floor of
// 24, so the padding is a requirement rather than spacing.
test("the reasons are a closed disclosure with a counted label", () => {
  const html = benchPage([benchRun()]);
  assert.match(html, /<details class="case-why"><summary>4 failed attempts — why<\/summary>/);
  assert.doesNotMatch(html, /<details class="case-why" open/);
  const one = benchPage([benchRun({
    marks: { "A02-oomkilled-at-limit": "x" },
    failures: [{ case: "A02-oomkilled-at-limit", attempt: 1, reasons: ["nope"] }],
  })]);
  assert.match(one, /<summary>1 failed attempt — why<\/summary>/, "singular");
  assert.match(STYLES, /\.case-why > summary \{[^}]*padding-block/);
});

// A failure whose case is missing from marks used to be reported by the disclosure at the
// bottom. That is gone, so this list is the only place it can appear — dropping it would lose
// data silently.
test("a failure with no marks row is still reported", () => {
  const html = benchPage([benchRun({
    marks: { "A02-oomkilled-at-limit": "x" },
    failures: [{ case: "Z99-orphan", attempt: 1, reasons: ["vanished"] }],
  })]);
  assert.match(html, /Z99-orphan/);
  assert.match(html, /vanished/);
});

// display: contents has to reach the case rows ONLY. As a descendant selector it also caught
// the reason list nested inside them, which took each reason out of its own box and ran
// "...no proposal#3 proposed..." together as one line.
test("display: contents does not leak into the nested reason list", () => {
  assert.match(STYLES, /\.bench-cases > li \{ display: contents/);
  assert.doesNotMatch(STYLES, /\.bench-cases li \{ display: contents/);
});

// The reasons run the full width of the card by decision, so there is no max-width to hold —
// but removing it exposed a grid rule that is invisible in the stylesheet: an item SPANNING
// intrinsic tracks contributes its own max-content to sizing them, so the longest reason
// dragged the case-name track from 221px to 684 and pushed every marks strip into the middle
// of the card. width: 0 contributes nothing; min-width: 100% lays it back out across the span.
test("the reasons fill the card without sizing the case-name column", () => {
  assert.doesNotMatch(STYLES, /\.case-why ul \{[^}]*max-width/);
  assert.match(STYLES, /\.case-why \{[^}]*width: 0; min-width: 100%/);
});

// Nothing spaced the run cards: main > * + * reaches .doc, not what is inside it, so two
// consecutive cards met at a gap of exactly 0 and their borders read as one line through a
// single box. Silent and total — the page looked deliberate, just wrong.
test("consecutive run cards are separated", () => {
  assert.match(STYLES, /\.bench-run \+ \.bench-run \{[^}]*margin-top: var\(--stack\)/);
});

// An axis at 1/5 wore the same neutral chip as one that had not been measured — colour was
// spent only on the perfect case, so the worst number on the card was also its quietest. The
// tone comes off the SAME threshold the rate bars use, which is the part worth pinning: two
// copies of "what counts as bad" is how a card and a table come to disagree.
test("a failing axis is toned, not neutral, and shares the bar's threshold", () => {
  const html = benchPage([benchRun({ axes: { proposal: [1, 5], grounding: [5, 5] } })]);
  assert.match(html, /badge" data-tone="critical">proposal 1\/5/);
  assert.match(html, /badge" data-tone="ok">grounding 5\/5/);
  // 50% is the bar's warn/bad boundary; an axis has to land on the same side of it.
  const half = benchPage([benchRun({ axes: { proposal: [3, 5] } })]);
  assert.match(half, /badge" data-tone="warning">proposal 3\/5/);
});

// display: contents on a list item drops it from the accessibility tree unless the roles are
// declared — the same trap the tables carry and the reason table() emits a full role chain.
test("the case list keeps its roles through display: contents", () => {
  assert.match(STYLES, /\.bench-cases > li \{ display: contents/);
  const html = benchPage([benchRun()]);
  assert.match(html, /<ul class="bench-cases" role="list">/);
  assert.match(html, /<li role="listitem">/);
});

// A bare max-content track cannot shrink: at 390px one long case id pushed the card 48px past
// the viewport and put the whole page into a sideways scroll.
test("the case-name column can shrink below its longest name", () => {
  assert.match(STYLES, /\.bench-cases \{[^}]*grid-template-columns: minmax\(0, max-content\)/);
});

// table() already emits .table-wrap — surface, border, radius, shadow — so a .card around it was
// a second identical box drawn 1px outside the first. These were the only two tables on the
// dashboard wrapped that way, and the cells' zero left padding existed solely to sit inside it.
test("the benchmark tables are not double-boxed", () => {
  assert.doesNotMatch(benchPage([benchRun()]), /<div class="card">\s*<div class="table-wrap">/);
});

// --- Harness page (agent/trace) ---
test("the harness page lists gates with outcomes and the nudge resolution split", async () => {
  const { harnessPage } = await import("./views.js");
  const html = harnessPage({
    runs7: 4,
    runs30: 9,
    stats: [
      { name: "log-gap", outcome: "nudge", d7: 2, d30: 5 },
      { name: "log-gap", outcome: "accepted", d7: 1, d30: 3 },
      { name: "log-gap", outcome: "kept-earlier", d7: 1, d30: 2 },
      { name: "placeholder", outcome: "refused", d7: 3, d30: 3 },
    ],
  });
  assert.match(html, /href="\/harness\/log-gap"/);
  assert.match(html, /kept-earlier/);
  assert.match(html, /<h1>Harness<\/h1>/);
  // A ratio, never a percent over 100: a gate can fire several times in one investigation.
  assert.match(html, /0\.6×/);
  assert.doesNotMatch(html.slice(html.indexOf("<body")), /\d{3,}%/);
  // The body only: the inline stylesheet's own comments use the word "undefined".
  assert.doesNotMatch(html.slice(html.indexOf("<body")), /undefined|NaN/);
});

test("the harness shelf: fires per run, ceiling hits, and the nudge split as a bar with its words", async () => {
  const { harnessPage } = await import("./views.js");
  const html = harnessPage({
    runs7: 4,
    runs30: 10,
    stats: [
      { name: "log-gap", outcome: "nudge", d7: 2, d30: 4 },
      { name: "log-gap", outcome: "accepted", d7: 1, d30: 3 },
      { name: "log-gap", outcome: "kept-earlier", d7: 1, d30: 1 },
      { name: "repeat-call", outcome: "dropped", d7: 3, d30: 8 },
      { name: "iteration-ceiling", outcome: "forced", d7: 1, d30: 2 },
      { name: "deadline", outcome: "forced", d7: 0, d30: 1 },
      { name: "tool-budget", outcome: "forced", d7: 5, d30: 9 },
    ],
    llm: [{ backend: "slow-one", calls: 2, p50: 1000, p95: 4000 }],
  });
  // fires exclude the fates: nudge 4 + dropped 8 + forced 2 + 1 + 9 = 24 over 10 runs
  assert.match(html, /<dd>24<span>2\.4× per investigation/);
  assert.match(html, /incl\. Slack mentions/);
  // ceilings are iteration + deadline only — a conversation's tool budget is the design
  assert.match(html, /<div class="stat" data-tone="warning" data-linked>[\s\S]*?Hit a ceiling[\s\S]*?<dd>3<span>out of iterations or time · 10 runs/);
  // a failure outcome carries a tone; a refusal or a drop does not
  assert.match(html, /<span class="badge" data-tone="warning"[^>]*>[\s\S]*?forced 2/);
  assert.doesNotMatch(html, /data-tone="warning"[^>]*>[^<]*dropped/);
  assert.match(html, /<dd>4\.0s<span>slow-one/);
  // the split is never colour alone: every segment has a legend entry naming it and its count
  assert.match(html, /data-k="accepted" style="--w:75"/);
  assert.match(html, /<i data-k="kept-earlier"><\/i>kept-earlier <span class="num">1<\/span> · 25%/);
});

test("the harness page shows LLM latency per backend, slowest first, sub-second calls in ms", async () => {
  const { harnessPage } = await import("./views.js");
  const html = harnessPage({
    runs7: 1,
    runs30: 1,
    stats: [{ name: "placeholder", outcome: "refused", d7: 1, d30: 1 }],
    llm: [
      { backend: "private-llm-agus", calls: 12, p50: 4100, p95: 61000 },
      { backend: "haiku", calls: 3, p50: 420, p95: 900 },
    ],
  });
  assert.match(html, /LLM latency/);
  assert.match(html, /private-llm-agus/);
  assert.match(html, /4\.1s/);
  assert.match(html, /1m 1s/);
  assert.match(html, /420ms/);
  assert.doesNotMatch(html.slice(html.indexOf("<body")), /undefined|NaN/);
  // no llm rows (before this field was recorded) means no table, not an empty one
  assert.doesNotMatch(harnessPage({ runs7: 1, runs30: 1, stats: [{ name: "placeholder", outcome: "refused", d7: 1, d30: 1 }] }), /LLM latency/);
});

test("an empty harness page says why it is empty", async () => {
  const { harnessPage } = await import("./views.js");
  assert.match(harnessPage({ runs7: 0, runs30: 0, stats: [] }), /No gate events recorded yet/);
});

test("a gate detail from the database is escaped on the drill-down", async () => {
  const { harnessGatePage } = await import("./views.js");
  const html = harnessGatePage(
    "log-gap",
    { daily: [], events: [{ threadTs: "1.1", outcome: "nudge", detail: "<script>x</script>", createdAt: new Date(), incidentId: 7 }] },
    new Date()
  );
  assert.doesNotMatch(html, /<script>x/);
  assert.match(html, /&lt;script&gt;/);
  assert.match(html, /href="\/incidents\/7"/);
});

test("the incident page shows the trace timeline when there is one", () => {
  const incident = { id: 1, created_at: new Date(), resolved_at: null, alertname: "A", namespace: "n", severity: "critical", confidence: "High", root_cause: "r", rca: "x", channel: "C", thread_ts: "1.1" } as unknown as IncidentDetail;
  const timeline = [
    { id: 1, threadTs: "1.1", kind: "tool", name: "k8s_list_pods", outcome: null, detail: null, size: 809, head: '[{"name":"web-1"}]', ms: 340, createdAt: new Date() },
    { id: 3, threadTs: "1.1", kind: "llm", name: "private-llm-agus", outcome: null, detail: null, size: null, head: null, ms: 12500, createdAt: new Date() },
    { id: 2, threadTs: "1.1/sub-1", kind: "gate", name: "log-gap", outcome: "nudge", detail: "after 1 tool round(s)", size: null, head: null, createdAt: new Date() },
  ];
  const html = detailPage({ incident, remediations: [], feedback: [], timeline });
  assert.match(html, /What the harness did/);
  assert.match(html, /log-gap/);
  assert.match(html, /809 chars/);
  assert.match(html, /340ms/);
  assert.match(html, /private-llm-agus[\s\S]*12\.5s/);
  assert.doesNotMatch(detailPage({ incident, remediations: [], feedback: [] }), /What the harness did/);
});

test("the cluster page lists every namespace as a link and shows one namespace's workloads with owner", async () => {
  const { clusterPage } = await import("./views.js");
  const inv = {
    scanned: { namespaces: 3, complete: true },
    namespaces: [
      { name: "sample-apps", system: false, services: [{ name: "storefront", type: "ClusterIP", ports: ["80/TCP→3000"] }], ingresses: [{ name: "storefront", hosts: ["shop.example.com"] }],
        workloads: [{ kind: "Deployment", name: "storefront", ready: 1, desired: 2, images: ["ghcr.io/x/storefront:1.4.2"], managedBy: { type: "helmrelease", name: "storefront", namespace: "flux-app", chart: "storefront-0.3.1" } }] },
      { name: "empty", system: false, workloads: [], services: [], ingresses: [] },
      { name: "kube-system", system: true, workloads: [{ kind: "Deployment", name: "coredns", ready: 1, desired: 1, images: ["coredns:1.11"], managedBy: { type: "unmanaged" } }], services: [], ingresses: [] },
    ],
  } as never;
  const html = clusterPage(inv, null);
  assert.match(html, /<h1>Cluster<\/h1>/);
  assert.match(html, /storefront/);
  assert.match(html, /1\/2/);
  assert.match(html, /HelmRelease <code[^>]*>flux-app\/storefront<\/code>/);
  assert.match(html, /shop\.example\.com/);
  // every namespace is a destination in the list, application and system apart; one is current
  assert.match(html, /<nav class="card ns-list" aria-label="Namespaces"><p class="ns-group">Application<\/p>/);
  assert.match(html, /<a href="\/cluster\?ns=sample-apps" aria-current="true">/);
  assert.match(html, /<a href="\/cluster\?ns=empty">/);
  assert.match(html, /<p class="ns-group">System<\/p><ul><li><a href="\/cluster\?ns=kube-system">/);
  // the namespace the URL names is the one shown — and an unknown name falls back, never a 500
  const empty = clusterPage(inv, null, undefined, "", null, null, undefined, "empty");
  assert.match(empty, /<a href="\/cluster\?ns=empty" aria-current="true">/);
  assert.match(empty, /Nothing deployed here/);
  assert.doesNotMatch(empty.slice(empty.indexOf("<main")), /HelmRelease/);
  assert.match(clusterPage(inv, null, undefined, "", null, null, undefined, "nope"), /<a href="\/cluster\?ns=sample-apps" aria-current="true">/);
  assert.doesNotMatch(html.slice(html.indexOf("<body")), /undefined|NaN/);
});

test("the cluster page opens on a broken namespace before one merely outside GitOps, and the Not ready tile leads there", async () => {
  const { clusterPage } = await import("./views.js");
  const w = (name: string, ready: number, managedBy: object) => ({ kind: "Deployment", name, ready, desired: 1, images: ["x:1"], managedBy });
  const inv = {
    scanned: { namespaces: 2, complete: true },
    namespaces: [
      { name: "cloudflared", system: false, services: [], ingresses: [], workloads: [w("cloudflared", 1, { type: "unmanaged" })] },
      { name: "monitoring", system: false, services: [], ingresses: [], workloads: [w("node-exporter", 0, { type: "helmrelease", name: "m", namespace: "flux-app" })] },
    ],
  } as never;
  const html = clusterPage(inv, null);
  assert.match(html, /<a href="\/cluster\?ns=monitoring" aria-current="true">/);
  assert.match(html, /<a class="stat-link" href="\/cluster\?ns=monitoring" aria-label="Not ready: open namespace monitoring"/);
});

test("a partial scan says so, and an unreachable tool is a note, not a crash", async () => {
  const { clusterPage } = await import("./views.js");
  assert.match(clusterPage({ scanned: { namespaces: 1, complete: false }, namespaces: [] }, null), /partial/i);
  assert.match(clusterPage(null, "MCP server not connected"), /MCP server not connected/);
});

test("the cluster page mounts the map above the tables, with the inventory as an escaped JSON block", async () => {
  const { clusterPage } = await import("./views.js");
  const inv = { scanned: { namespaces: 1, complete: true }, namespaces: [{ name: "x</script><b>", system: false, workloads: [{ kind: "Deployment", name: "web", ready: 1, desired: 1, images: ["web:1"], managedBy: { type: "unmanaged" } }], services: [], ingresses: [] }] };
  const assets = { js: { path: "/assets/topology.a.js" }, css: { path: "/assets/topology.b.css" }, clusterJs: { path: "/assets/cluster.c.js" } } as any;
  const html = clusterPage(inv as any, null, 0, "n0nce", assets);
  // scoped to the namespace on show (escaped), and sized by its row count
  assert.match(html, /<div id="cluster-root" data-fallback data-ns="x&lt;\/script&gt;&lt;b&gt;" style="--rows:1">/);
  assert.match(html, /<script type="application\/json" id="cluster-data" nonce="n0nce">/);
  assert.doesNotMatch(html, /x<\/script><b>/, "the data block cannot be closed from inside");
  assert.match(html, /<script src="\/assets\/cluster\.c\.js" nonce="n0nce" defer><\/script>/);
  assert.match(html, /<link rel="stylesheet" href="\/assets\/topology\.b\.css">/);
  assert.ok(html.indexOf("cluster-root") < html.indexOf(`<h2 class="card-title">Workloads</h2>`), "map above the table");
});

test("no bundle or no inventory: tables or note, never a broken map frame", async () => {
  const { clusterPage } = await import("./views.js");
  const inv = { scanned: { namespaces: 1, complete: true }, namespaces: [{ name: "a", system: false, workloads: [{ kind: "Deployment", name: "web", ready: 1, desired: 1, images: ["web:1"], managedBy: { type: "unmanaged" } }], services: [], ingresses: [] }] };
  assert.match(clusterPage(inv as any, null, 0, "n", null), /The cluster map is not built/);
  assert.doesNotMatch(clusterPage(null, "MCP server not connected", 0, "n", null), /cluster-root/);
});

// Cost per investigation (2026-10-08): from the operator's prices per backend, never a built-in
// table; a backend without a price shows its tokens and no cost, never "$0.00".
test("the overview prices each backend it has a price for, and totals the window", () => {
  const prices = new Map([["claude", { input: 5, output: 25, cacheRead: 0.5 }]]);
  const html = overviewPage({ ...emptyOverview, tokens }, [], new Date(), undefined, prices);
  const body = html.slice(html.indexOf("<body"));
  // claude: 104 889 × 5 + 8 310 × 25 + 950 004 × 0.5 per million = 0.524 + 0.208 + 0.475
  assert.match(body, /\$1\.21/);
  assert.match(body, /Cost/);
  assert.match(body, /not priced/, "private-llm has no price: said, not $0");
  assert.doesNotMatch(body, /\$0\.00/);
});

test("the incident page shows what its investigation cost, per backend", () => {
  const incident = { id: 1, created_at: new Date(), resolved_at: null, alertname: "A", namespace: "n", severity: "high", confidence: "High", root_cause: "r", rca: "x", channel: "C", thread_ts: "1.1" } as unknown as IncidentDetail;
  const usage = [
    { backend: "chatgpt", model: "gpt-5-nano", calls: 4, input: 200_000, output: 10_000, cacheRead: 0, cacheCreation: 0 },
    { backend: "private-llm-agus", model: "agus", calls: 6, input: 0, output: 0, cacheRead: 0, cacheCreation: 0 },
  ];
  const html = detailPage({ incident, remediations: [], feedback: [], usage }, new Date(), undefined, new Map([["chatgpt", { input: 0.05, output: 0.4 }]]));
  const body = html.slice(html.indexOf("<body"));
  assert.match(body, /LLM usage/);
  assert.match(body, /chatgpt[\s\S]*\$0\.01/); // 200k × 0.05 + 10k × 0.4 per million = 0.014
  assert.match(body, /private-llm-agus[\s\S]*not reported/, "a backend that reports no tokens says so");
  assert.doesNotMatch(detailPage({ incident, remediations: [], feedback: [] }), /LLM usage/);
});

// The change timeline (agent/changes, migrations/012): what changed in the alert's namespace
// before it fired, stored on the incident and shown beside Remediation/Feedback. A source that
// could not be read is named, never silently dropped — the same "unknown ≠ none" rule the
// timeline module itself states.
test("the incident page shows the stored change timeline, escaped, and says what was not read", () => {
  const incident = { id: 1, created_at: new Date(), resolved_at: null, alertname: "A", namespace: "n", severity: "high", confidence: "High", root_cause: "r", rca: "x", channel: "C", thread_ts: "1.1" } as unknown as IncidentDetail;
  const changes = {
    namespace: "apps", window: { from: "2026-10-07T12:00:00.000Z", to: "2026-10-09T00:00:00.000Z" }, subjects: [],
    changes: [{ at: "2026-10-08T11:00:00Z", source: "rollout", kind: "spec-change", workload: "Deployment/orders-api", revision: "5", diff: [{ field: "api.env.T", from: "<a>", to: "50" }] }],
    commits: [], unread: ["git history x: timeout"],
  };
  const body = detailPage({ incident: { ...incident, changes }, remediations: [], feedback: [] });
  assert.match(body, /Recent changes/);
  assert.match(body, /Deployment\/orders-api/);
  assert.match(body, /&lt;a&gt;/);
  assert.match(body, /Not read: git history x: timeout/);
  assert.doesNotMatch(detailPage({ incident: { ...incident, changes: null }, remediations: [], feedback: [] }), /Recent changes/);
});

// "A glyph repeats only where the meaning does (wrench = remediation ...)" — src/dashboard/CLAUDE.md.
// Recent changes is not remediation, so it must not borrow the wrench's path data.
test("the change timeline section has its own icon, not the remediation wrench", () => {
  const incident = { id: 1, created_at: new Date(), resolved_at: null, alertname: "A", namespace: "n", severity: "high", confidence: "High", root_cause: "r", rca: "x", channel: "C", thread_ts: "1.1" } as unknown as IncidentDetail;
  const changes = {
    namespace: "apps", window: { from: "2026-10-07T12:00:00.000Z", to: "2026-10-09T00:00:00.000Z" }, subjects: [],
    changes: [{ at: "2026-10-08T11:00:00Z", source: "rollout", kind: "spec-change", workload: "Deployment/orders-api", revision: "5", diff: [] }],
    commits: [], unread: [],
  };
  const body = detailPage({ incident: { ...incident, changes }, remediations: [], feedback: [] });
  const recentIdx = body.indexOf("Recent changes");
  assert.ok(recentIdx > -1);
  const recentHeading = body.slice(Math.max(0, recentIdx - 500), recentIdx);
  assert.doesNotMatch(
    recentHeading,
    /M14\.6 6\.4a1 1 0 0 0 0 1\.4l1\.6 1\.6/,
    "Recent changes must not reuse the wrench icon's path data"
  );
  // Remediation, right below it, keeps the wrench — only the new section's glyph should change.
  assert.match(body.slice(recentIdx), /M14\.6 6\.4a1 1 0 0 0 0 1\.4l1\.6 1\.6/);
});

// Commit URLs come from the GitOps worker's `history` op — never verified as http(s) before this.
// esc() stops markup injection but not a javascript: scheme, so the scheme itself must be checked.
test("a commit link renders only for http(s) URLs; any other scheme is plain text", () => {
  const incident = { id: 1, created_at: new Date(), resolved_at: null, alertname: "A", namespace: "n", severity: "high", confidence: "High", root_cause: "r", rca: "x", channel: "C", thread_ts: "1.1" } as unknown as IncidentDetail;
  const changes = {
    namespace: "apps", window: { from: "2026-10-07T12:00:00.000Z", to: "2026-10-09T00:00:00.000Z" }, subjects: [],
    changes: [],
    commits: [
      { sha: "abc1234567", at: "2026-10-08T10:00:00Z", author: "a", message: "ok commit", url: "https://gh/c/abc", helmRelease: "hr" },
      { sha: "def7654321", at: "2026-10-08T10:05:00Z", author: "b", message: "bad commit", url: "javascript:alert(1)", helmRelease: "hr" },
    ],
    unread: [],
  };
  const body = detailPage({ incident: { ...incident, changes }, remediations: [], feedback: [] });
  assert.match(body, /<a href="https:\/\/gh\/c\/abc"/);
  assert.doesNotMatch(body, /href="javascript:/);
  assert.match(body, /abc1234/);
  assert.match(body, /def7654/);
});

test("clusterPage embeds the cluster model and its unknowns, or says the flow is still being computed", async () => {
  const { clusterPage } = await import("./views.js");
  const inv = { scanned: { namespaces: 1, complete: true }, namespaces: [{ name: "shop", system: false, workloads: [{ kind: "Deployment", name: "web", ready: 1, desired: 1, images: ["web:1"], managedBy: { type: "helm" } }], services: [], ingresses: [] }] } as never;
  const assets = { js: { path: "/assets/topology.a.js" }, css: { path: "/assets/topology.b.css" }, clusterJs: { path: "/assets/cluster.c.js" } } as any;
  const model: any = { snapshot: { at: "t", appliedRevision: null, repoRevision: null }, nodes: [], edges: [], external: [], changeAt: {}, unknowns: ["call graph unavailable (Prometheus) <b>x</b>"] };
  const withModel = clusterPage(inv, null, undefined, "n", assets, model);
  assert.match(withModel, /id="cluster-model"/);
  assert.match(withModel, /call graph unavailable \(Prometheus\) &lt;b&gt;x&lt;\/b&gt;/);
  const without = clusterPage(inv, null, undefined, "n", assets, null);
  assert.match(without, /Request flow is being computed — reload in a few seconds/);
  assert.doesNotMatch(without, /id="cluster-model"/);
});

// Multi-cluster part 3 (spec 2026-11-03-multi-cluster-part3-and-2c §5): a cluster switch and the
// cluster in the title, copied from the incident list's <nav class="seg"> — and only with a view.
test("clusterPage names the cluster and links the others", async () => {
  const { clusterPage } = await import("./views.js");
  const inv = { scanned: { namespaces: 1, complete: true }, namespaces: [] };
  const html = clusterPage(inv as any, null, undefined, "n", null, null, { current: "stg", names: ["dev", "stg"] });
  assert.match(html, /<title>Cluster · stg — DevOps AI Agent<\/title>/);
  assert.match(html, /<nav class="seg" aria-label="Cluster">/);
  assert.match(html, /<a href="\/cluster\?cluster=dev">dev<\/a>/);
  assert.match(html, /<a href="\/cluster\?cluster=stg" aria-current="true">stg<\/a>/);
  // .page-actions only right-aligns as a flex item — the switch has to share .page-head with
  // the <h1>, the same wrapper the incident list uses for its title + state/cluster switch,
  // or it renders full-width and left-aligned under the heading.
  assert.match(html, /<header class="page-head"><div class="page-title">[\s\S]*?<h1>Cluster<\/h1>[\s\S]*?<\/div><div class="page-tools"><nav class="seg"/);
});

test("clusterPage without a view is unchanged", async () => {
  const { clusterPage } = await import("./views.js");
  const inv = { scanned: { namespaces: 1, complete: true }, namespaces: [] };
  const before = clusterPage(inv as any, null, undefined, "n", null, null);
  const after = clusterPage(inv as any, null, undefined, "n", null, null, undefined);
  assert.equal(before, after);
  assert.doesNotMatch(before.slice(before.indexOf("<body")), /aria-label="Cluster"|<div class="page-tools">/);
});

// ---------- incidents: names, readable params, links, the state switch ----------
test("a result's http(s) URL becomes a link and nothing else does", async () => {
  const { linkify } = await import("./incident-views.js");
  assert.equal(
    linkify("GitOps PR opened: https://github.com/x/y/pull/42"),
    'GitOps PR opened: <a href="https://github.com/x/y/pull/42" rel="noreferrer noopener" target="_blank">https://github.com/x/y/pull/42</a>'
  );
  assert.doesNotMatch(linkify("javascript:alert(1) <b>x</b>"), /<a |<b>/);
  assert.doesNotMatch(linkify('https://x.io/"onmouseover="a'), /href="[^"]*"onmouseover/);
});

test("the incident page names people and lists params as key = value", () => {
  const html = detailPage(
    {
      incident: { ...row, rca: "x", channel: null, thread_ts: null },
      remediations: [{
        action: "k8s_scale", params: { namespace: "prod", replicas: 3 }, status: "succeeded", approved_by: "U1", result: null,
        created_at: new Date(), executed_at: null, verdict: null, verdict_detail: null, check_status: null, checked_at: null, due_at: null,
      }],
      feedback: [{ slack_user: "U2", confirmed_root_cause: "c", action_taken: "a", outcome: null, created_at: new Date() }],
      names: new Map([["U1", "Dina <x>"]]),
    },
    new Date()
  );
  assert.match(html, /Dina &lt;x&gt; <span class="meta" translate="no">U1<\/span>/);
  assert.match(html, /<code translate="no">U2<\/code>/, "no name: the id itself");
  assert.match(html, /<dt>replicas<\/dt><dd>3<\/dd>/);
  assert.doesNotMatch(html, /\{"namespace"/);
});

test("the state switch keeps the other filters and drops the page", () => {
  const html = listPage(page([row]), parseFilters(new URLSearchParams("namespace=prod&page=3&resolved=true")), new Date(), 2);
  assert.match(html, /<a href="\/incidents\?namespace=prod&amp;resolved=false">Firing <span class="seg-count">2<\/span><\/a>/);
  assert.match(html, /<a href="\/incidents\?namespace=prod&amp;resolved=true" aria-current="true">Resolved<\/a>/);
  assert.match(html, /<a href="\/incidents\?namespace=prod">All<\/a>/);
});

test("postmortems name the requester, and the draft page's actions are buttons", () => {
  const names = new Map([["U1", "Dina"]]);
  const list = postmortemsPage(
    [{ incidentId: 7, alertname: "A", namespace: null, severity: null, createdAt: new Date(), requestedBy: "U1", backend: null, revisions: 1 }],
    new Date(), undefined, names
  );
  assert.match(list, /Dina <span class="meta" translate="no">U1<\/span>/);
  const pm = postmortemPage(7, { id: 1, createdAt: new Date(), requestedBy: "U9", backend: "b", markdown: "# x" }, undefined, names);
  assert.match(pm, /by <code translate="no">U9<\/code>/, "no name: the id");
  assert.match(pm, /<span class="page-actions">[\s\S]*class="standalone primary" href="\/incidents\/7\/postmortem\.md"/);
});

test("the context shelf warns only when the smallest window is nearly full, and the budget bar splits the window", () => {
  const roomy = contextPage(CTX);
  assert.match(roomy, /<dd>~10,746<span>tokens on light, the smallest window/);
  assert.doesNotMatch(roomy, /<div class="stat" data-tone="warning">/);
  const tight = contextPage({ ...CTX, effective: { backend: "light", available: 3_000 } });
  assert.match(tight, /<div class="stat" data-tone="warning">/);
  // the light backend's 32k window, split: 9,120 reserve → 28 (9120/32000*100 is 28.4999… in floats)
  assert.match(roomy, /<span data-k="reserve" style="--w:28"><\/span><span data-k="core" style="--w:25"><\/span>/);
});

test("the topology shelf counts what is not wired and which tools can write", () => {
  const html = topologyPage({
    ...baseTopology,
    inbound: [{ label: "Slack", detail: "", meta: "", configured: false }],
    outbound: [{ label: "Redis", detail: "", meta: "", configured: true }],
    capabilities: [{ name: "k8s", tools: [{ name: "k8s_list_pods", write: false }, { name: "k8s_rollout_restart", write: true }] }],
    backends: [{ name: "a", kind: "claude", model: "m", endpoint: "e", route: "heavy", viaWorker: false }],
  } as never, NONCE, ASSETS, 1);
  assert.match(html, /<div class="stat" data-tone="warning">[\s\S]*?Not configured[\s\S]*?<dd>1<span>Slack/);
  assert.match(html, /<dd>2<span>1 families · 1 can write/);
  assert.match(html, /<dd>1<span>routed light → heavy/);
});

test("the cluster shelf names what is short of desired and what was applied by hand", async () => {
  const { clusterPage } = await import("./views.js");
  const html = clusterPage({ scanned: { namespaces: 2, complete: true }, namespaces: [
    { name: "shop", system: false, services: [], ingresses: [], workloads: [
      { kind: "Deployment", name: "api", ready: 1, desired: 2, images: [], managedBy: { type: "helmrelease", name: "a", namespace: "f" } },
      { kind: "Deployment", name: "web", ready: 1, desired: 1, images: [], managedBy: { type: "unmanaged" } }] },
    { name: "kube-system", system: true, services: [], ingresses: [], workloads: [] },
  ] }, null);
  assert.match(html, /<dd>1<span>\+1 system</);
  assert.match(html, /<div class="stat" data-tone="warning" data-linked>[\s\S]*?Not ready[\s\S]*?<dd>1<span>api/);
  assert.match(html, /Outside GitOps[\s\S]*?<dd>1<span>web/);
  // the short workload's ready count is toned in its row too
  assert.match(html, /<span class="badge" data-tone="warning">1\/2<\/span>/);
});

test("the incident page links its trace to Jaeger only when both the id and the UI URL exist", () => {
  const base = { incident: { ...row, rca: "x", channel: null, thread_ts: null }, remediations: [], feedback: [] };
  const id = "4bf92f3577b34da6a3ce929d0e0e4736";
  const html = detailPage({ ...base, otelTraceId: id }, new Date(), undefined, new Map(), "https://jaeger.annasik.cloud");
  assert.match(html, new RegExp(`<span class="page-actions">[\\s\\S]*<a class="standalone" href="https://jaeger.annasik.cloud/trace/${id}"[^>]*>Open in Jaeger</a>`));
  assert.doesNotMatch(detailPage({ ...base, otelTraceId: id }, new Date(), undefined, new Map(), null), /Open in Jaeger/);
  assert.doesNotMatch(detailPage({ ...base, otelTraceId: null }, new Date(), undefined, new Map(), "https://j"), /Open in Jaeger/);
  // An id that is not a trace id never reaches an href.
  assert.doesNotMatch(detailPage({ ...base, otelTraceId: '"><b>x' }, new Date(), undefined, new Map(), "https://j"), /Open in Jaeger|<b>x/);
});

// A drawer that stops short of the screen: .rail is align-self: start in the column layout
// (a sticky column is as tall as its content says), and on a position: fixed box that same
// value makes height: auto shrink to content instead of filling top to bottom — the drawer
// ended 72px above the bottom of an 844px phone, with the page showing under it.
test("the drawer fills the screen under the bar", () => {
  // There are two blocks at 46rem; the drawer is the one that fixes the rail.
  const drawer = [...STYLES.matchAll(/@media \(max-width: 46rem\) \{[\s\S]*?\n\}/g)]
    .map((m) => m[0]).find((b) => /\.rail \{[^}]*position: fixed/.test(b)) ?? "";
  const rail = drawer.match(/\.rail \{([^}]*position: fixed[^}]*)\}/);
  assert.ok(rail, "no fixed drawer rule to check");
  // The declarations, not the comment beside them (which names the value that was wrong).
  const declared = rail[1].replace(/\/\*[\s\S]*?\*\//g, "");
  assert.match(declared, /align-self: stretch/);
  assert.doesNotMatch(declared, /align-self: start/);
});

// Between 46 and 60rem the rail lies down, and the theme control must not take width from the
// nav: flowed beside sign out it cost the Agent list a third row (four rows of sticky bar,
// 189px at 880px). It is placed in the first row's spare room instead.
test("the lying bar places the theme control instead of flowing it", () => {
  const bar = STYLES.match(/@media \(max-width: 60rem\)[^{]*\{[\s\S]*?\n\}/)?.[0] ?? "";
  const theme = bar.match(/\.theme \{([^}]*)\}/);
  assert.ok(theme, "no .theme rule in the lying-bar block");
  assert.match(theme[1], /position: absolute/);
  assert.match(theme[1], /right: var\(--gutter\)/);
  // The rail has to be the containing block, or the control is placed against the viewport.
  assert.match(bar, /\.rail \{[^}]*position: sticky/);
});

// React Flow paints its own canvas: white in its light mode, a neutral #141414 in its dark one,
// which read as a grey hole in an indigo-black page. --xy-background-color is the library's own
// hook and outranks both defaults.
test("the map canvas takes the card's ground in both schemes", () => {
  assert.match(STYLES, /^\.react-flow \{ --xy-background-color: var\(--surface\); \}/m);
});

// ---------- layout pass 2: the incident list and the incident page ----------

// The filters are the table's toolbar and the pager its foot: one card, in that order.
test("the incident list is one card: filters, rows, pager", () => {
  const html = listPage(page([row]), parseFilters(new URLSearchParams("")));
  const card = html.slice(html.indexOf(`<section class="card flush">`), html.indexOf("</section>"));
  const at = [card.indexOf(`<form class="filters"`), card.indexOf(`<table role="table"`), card.indexOf(`<nav class="pager"`)];
  assert.ok(at.every((i) => i !== -1), "the form, the table and the pager are all inside the card");
  assert.deepEqual(at, [...at].sort((a, b) => a - b));
  assert.match(html, /<header class="page-head">\s*<div class="page-title">\s*<p class="eyebrow">Monitor<\/p>\s*<h1>Incidents<\/h1>/);
  assert.match(html, /<div class="page-tools"><nav class="seg" aria-label="Incident state">/);
});

// The facts come first in the document and sit beside the analysis only where there is room,
// so in one column the page reads in the order it always did.
test("the incident page sets the facts beside the analysis, facts first in the markup", () => {
  const html = detailPage({ incident: { ...row, rca: null, channel: null, thread_ts: null }, remediations: [], feedback: [] });
  const side = html.indexOf(`<aside class="detail-side"`);
  const main = html.indexOf(`<div class="detail-main">`);
  assert.ok(side !== -1 && main !== -1 && side < main);
  assert.ok(html.indexOf(`<dl class="stats facts">`) > side && html.indexOf(`<dl class="stats facts">`) < main);
  assert.match(html, /<section class="card rca-card" id="rca">\s*<header class="card-head"><h2 class="card-title">Root cause analysis<\/h2>/);
  const wide = STYLES.match(/@container page \(min-width: 58rem\) \{\n  \.detail \{[\s\S]*?\n\}/)?.[0] ?? "";
  assert.match(wide, /\.detail-side \{[^}]*grid-column: 2[^}]*position: sticky/);
  // the record tables keep the full width: they are panels after the grid, not inside it
  const grid = html.slice(html.indexOf(`<div class="detail">`), html.indexOf(`<h2 class="card-title">Remediation</h2>`));
  assert.doesNotMatch(grid, /<h2 class="card-title">On-call feedback/);
  assert.match(html, /<section class="card flush" id="remediation"><header class="card-head"><h2 class="card-title">Remediation<\/h2><\/header>/);
});

// Pass 3: every page's tables sit in titled panels. The mono section caption survives only
// where what follows is not a table — a fold, a transcript, the recall text.
test("a page's tables are titled panels, on every converted page", async () => {
  const { harnessPage, clusterPage } = await import("./views.js");
  const harness = harnessPage({ runs7: 1, runs30: 1, stats: [{ name: "placeholder", outcome: "refused", d7: 1, d30: 1 }] });
  assert.match(harness, /<section class="card flush"><header class="card-head"><h2 class="card-title">Gates<\/h2><span class="meta">[^<]+<\/span><\/header><div class="table-wrap"/);
  const cluster = clusterPage({ scanned: { namespaces: 1, complete: true }, namespaces: [{ name: "empty", system: false, workloads: [], services: [], ingresses: [] }] } as never, null);
  assert.match(cluster, /<h2 class="card-title">Workloads<\/h2><\/header><div class="empty">/);
  // a note under a panel's table brings its own padding: the flush card has none
  assert.match(STYLES, /\.card\.flush > p \{[^}]*padding: 0 var\(--sp-5\) var\(--sp-4\)/);
});

// The path a workload is declared at rides under its owner, and only where there is one to show.
test("where to change a workload is a line under its owner, from the cluster model", async () => {
  const { clusterPage } = await import("./views.js");
  const inv = { scanned: { namespaces: 1, complete: true }, namespaces: [{ name: "shop", system: false, services: [], ingresses: [], workloads: [
    { kind: "Deployment", name: "web", ready: 2, desired: 2, images: [], managedBy: { type: "unmanaged" } },
    { kind: "Deployment", name: "api", ready: 1, desired: 2, images: [], managedBy: { type: "helmrelease", name: "api", namespace: "f" } },
    { kind: "Deployment", name: "job", ready: 1, desired: 1, images: [], managedBy: { type: "helmrelease", name: "job", namespace: "f" } }] }] } as never;
  const model: any = { snapshot: { at: "t", appliedRevision: "main@1", repoRevision: null }, nodes: [], edges: [], external: [], unknowns: [],
    changeAt: { "wl/shop/api": { image: { path: "apps/<x>/release.yaml", line: 24, key: "image.tag", gitValue: "1", drift: true } } } };
  const html = clusterPage(inv, null, undefined, "n", null, model);
  assert.match(html, /<div class="sub"><code translate="no">apps\/&lt;x&gt;\/release\.yaml:24<\/code> <span class="badge" data-tone="warning">drift<\/span><\/div>/);
  assert.equal([...html.matchAll(/not located in Git/g)].length, 1, "job only: web is outside GitOps, so there is nothing to locate");
  // short of desired first, then outside GitOps, then the rest
  const order = ["api", "web", "job"].map((n) => html.indexOf(`<code translate="no">${n}</code>`));
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
  // a cold cache prints no location at all, rather than "not located" for something nobody looked for
  assert.doesNotMatch(clusterPage(inv, null, undefined, "n", null, null), /not located in Git|class="sub"/);
});

// The lifecycle reads five steps off what was recorded, each stated in words; the side column's
// "On this page" links only to panels the incident actually has.
test("the incident page opens with its lifecycle and links only the panels it has", () => {
  const fired = new Date("2026-08-24T02:00:00Z");
  const now = new Date("2026-08-24T05:30:00Z");
  const bare = detailPage({ incident: { ...row, created_at: fired, resolved_at: null, rca: "x", channel: null, thread_ts: null }, remediations: [], feedback: [] }, now);
  const steps = [...bare.matchAll(/<li data-state="(\w+)"><span class="lc-label">([^<]+)<\/span><span class="lc-value"[^>]*>([^<]+)</g)].map((m) => [m[2], m[1], m[3]]);
  assert.deepEqual(steps, [
    ["Fired", "done", "3h ago"],
    ["Remediation", "none", "None proposed"],
    ["Verified", "none", "Nothing to verify"],
    ["On-call", "none", "No reply yet"],
    ["Resolved", "warn", "Still firing"],
  ]);
  assert.match(bare, /<nav class="card toc" aria-label="On this page">/);
  assert.match(bare, /<a href="#remediation">Remediation<\/a>/);
  assert.doesNotMatch(bare, /href="#usage"|href="#harness"|href="#changes"/, "no link to a panel the page does not have");
  assert.match(bare, /<section class="card flush" id="remediation">/);

  const rem = { action: "k8s_rollout_restart", params: {}, status: "succeeded", approved_by: "U1", result: null, created_at: fired,
    executed_at: new Date("2026-08-24T02:30:00Z"), verdict: "worse", verdict_detail: null, check_status: "done", checked_at: new Date("2026-08-24T02:40:00Z"), due_at: null };
  const worse = detailPage({ incident: { ...row, created_at: fired, resolved_at: null, rca: "x", channel: null, thread_ts: null }, remediations: [rem], feedback: [] }, now);
  assert.match(worse, /<li data-state="warn"><span class="lc-label">Verified<\/span><span class="lc-value"[^>]*>worse</, "a bad verdict is never shown as done");
  assert.match(worse, /<li data-state="done"><span class="lc-label">Remediation<\/span><span class="lc-value" translate="no">k8s_<wbr>rollout_<wbr>restart</);
});

// ---------- /topology's list (2026-11-19) ----------

test("topology list: k8s tools grouped by question, an unknown one in Other, writes in their own group", () => {
  const t: Topology = {
    ...baseTopology,
    capabilities: [{ name: "k8s", tools: [
      { name: "k8s_get_pod_logs", write: false, summary: "Get logs." },
      { name: "k8s_brand_new", write: false },
      { name: "k8s_scale", write: true },
      { name: "k8s_drain", write: true },
    ] }],
  };
  const html = topologyPage(t, NONCE, ASSETS);
  const tabs = [...html.matchAll(/role="tab"[^>]*><span>([^<]+)<\/span><span class="topo-split-count">(\d+)/g)].map((m) => `${m[1]} ${m[2]}`);
  assert.deepEqual(tabs, ["Pods &amp; logs 1", "Other 1", "Can change the cluster 2"]);
  // the first group is shown, the rest hidden until their tab is chosen
  assert.match(html, /id="cap-0-panel-0" role="tabpanel" aria-labelledby="cap-0-tab-0" data-panel>/);
  assert.match(html, /id="cap-0-panel-1" role="tabpanel" aria-labelledby="cap-0-tab-1" hidden data-panel>/);
  assert.match(html, /data-search="k8s_get_pod_logs get logs\."><div><code translate="no">k8s_get_pod_logs<\/code><p>Get logs\.<\/p>/);
  assert.match(html, /k8s_scale<\/code><p class="topo-guard">zero only as a quarantine<\/p>/);
  assert.match(html, /A control-plane node is never cordoned or drained/);
});


test("topology list: ?tool= narrows the families, says when nothing matches, and escapes the query", () => {
  const t: Topology = {
    ...baseTopology,
    capabilities: [
      { name: "k8s", tools: [{ name: "k8s_get_pod_logs", write: false }, { name: "k8s_list_nodes", write: false }] },
      { name: "loki", tools: [{ name: "loki_query", write: false, summary: "Execute an instant LogQL query" }] },
    ],
  };
  const logs = topologyPage(t, NONCE, ASSETS, undefined, "logql");
  assert.match(logs, />loki_query</);
  assert.doesNotMatch(logs, />k8s_list_nodes</);
  assert.match(logs, /<a class="topo-tile is-empty" href="#cap-0"><code translate="no">k8s<\/code><strong>0<\/strong><span>of 2 match/);
  const none = topologyPage(t, NONCE, ASSETS, undefined, `<b>x`);
  assert.match(none, /No tool matches “&lt;b&gt;x”/);
  assert.match(none, /value="&lt;b&gt;x"/);
});

test("topology list: a backend with an unexpected route still renders, under Unrouted", () => {
  const t: Topology = { ...baseTopology, backends: [{ name: "odd", kind: "claude", model: "m", endpoint: "e", route: "sideways" as never, viaWorker: false }] };
  const html = topologyPage(t, NONCE, ASSETS);
  assert.match(html, /Unrouted<\/p><ul class="topo-backends"><li id="backend-0"><strong>odd<\/strong>/);
  assert.match(html, /route sideways/);
});

test("topology list: stores show what they hold; the agent's own tile looks like the rest and says where it is from", () => {
  const t: Topology = {
    ...baseTopology,
    outbound: [{ label: "Postgres", detail: "pg:5432", meta: "ssl disable", configured: true, icon: "db", children: [{ label: "incidents", detail: "the incident log" }] }],
    capabilities: [{ name: "agent", tools: [{ name: "node_host_snapshot", write: false }, { name: "vm_restart_service", write: true }] }],
  };
  const html = topologyPage(t, NONCE, ASSETS);
  assert.match(html, /What it remembers[\s\S]*?<article class="card topo-dep" id="out-0">/);
  assert.match(html, /<li title="the incident log"><code translate="no">incidents<\/code><\/li>/);
  assert.match(html, /<a class="topo-tile has-write" href="\/topology\?family=agent#tools" data-dialog="cap-0" aria-haspopup="dialog"><code translate="no">agent&#39;s own<\/code><em class="topo-tile-origin">Agent<\/em><strong>2<\/strong><span>1 read · 1 write/);
  assert.doesNotMatch(html, /is-agent/, "no separate look for it any more");
  const allWrite = topologyPage({ ...baseTopology, capabilities: [{ name: "flux", tools: [{ name: "flux_reconcile", write: true }] }] }, NONCE, ASSETS);
  assert.match(allWrite, /<code translate="no">flux<\/code><strong>1<\/strong><span>1 write<\/span>/, "no \"0 read\"");
  assert.match(html, /vm_restart_service<\/code><p class="topo-guard">a unit in the host&#39;s own allowlist<\/p><\/div><span class="badge" data-tone="warning">write<\/span>/);
  assert.match(html, /the agent&#39;s own — the host agents/);
});

test("topology list: a search and ?family= show tools in place; otherwise each family is a closed dialog", () => {
  const t: Topology = { ...baseTopology, capabilities: [{ name: "loki", tools: [{ name: "loki_query", write: false }] }] };
  const hit = topologyPage(t, NONCE, ASSETS, undefined, "query");
  assert.match(hit, /<div class="topo-result" id="cap-0"><section class="card topo-family topo-family-small">/);
  assert.doesNotMatch(hit, /<dialog/);
  assert.doesNotMatch(hit, /aria-haspopup/);
  const plain = topologyPage(t, NONCE, ASSETS);
  assert.match(plain, /<dialog class="topo-dialog" id="cap-0"/);
  assert.doesNotMatch(plain, /<dialog[^>]* open/, "closed until the script opens it");
  assert.match(plain, /Open a family for its tools\./);
  // no script: the tile is a link, and the page renders that family's tools
  const fam = topologyPage(t, NONCE, ASSETS, undefined, "", "loki");
  assert.match(fam, /<a class="topo-tile" href="\/topology\?family=loki#tools" data-dialog="cap-0" aria-haspopup="dialog" aria-current="true">/);
  assert.match(fam, /<div class="topo-result topo-family-open"><section class="card topo-family topo-family-small">[\s\S]*?>loki_query</);
  assert.match(fam, /<a href="\/topology#tools">Close the loki tools<\/a>/);
});


test("the tool tiles share the row's width instead of leaving empty tracks", () => {
  assert.match(STYLES, /\.topo-tiles \{ display: grid; grid-template-columns: repeat\(auto-fit,/);
  assert.match(STYLES, /\.topo-groups \{ display: grid; grid-template-columns: repeat\(auto-fit,/);
});
