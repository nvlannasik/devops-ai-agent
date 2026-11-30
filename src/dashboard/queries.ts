import type { Pool } from "pg";
import { createPool } from "../db/pool.js";
import { config } from "../config/index.js";
import logger, { errDetail } from "../utils/logger/index.js";
import { DEFAULT_RANGE, PAGE_SIZE, type Filters, type Range } from "./filters.js";
import type { ChangeTimeline } from "../agent/changes/index.js";
import { TOP_LEVEL } from "../agent/incidents/index.js";

export interface IncidentRow {
  id: number; created_at: Date; resolved_at: Date | null;
  alertname: string; namespace: string | null;
  severity: string | null; confidence: string | null; root_cause: string | null;
  /** Multi-cluster: the incident's cluster, NULL rows read as the local one. Absent single-cluster. */
  cluster?: string | null;
}
// --- harness trace (agent_events, migrations/011) ---
export interface GateStat { name: string; outcome: string; d7: number; d30: number }
/** One backend's chat() wall time over 7 days, router failover included. Milliseconds. */
export interface LlmLatency { backend: string; calls: number; p50: number; p95: number }
export interface PersonActivity { user: string; approved: number; rejected: number; lastApproval: Date | null }
export interface HarnessView { runs7: number; runs30: number; stats: GateStat[]; llm?: LlmLatency[] }
export interface GateEvent { threadTs: string; outcome: string; detail: string; createdAt: Date; incidentId: number | null }
export interface GateDrill { daily: { day: string; n: number }[]; events: GateEvent[] }
export interface TimelineEvent {
  id: number;
  threadTs: string;
  kind: string;
  name: string | null;
  outcome: string | null;
  detail: string | null;
  /** Tool result length in chars; null for an error or a non-tool event. */
  size: number | null;
  /** First 200 chars of a tool result — never the whole thing, which can be 512K. */
  head: string | null;
  /** How long the llm/tool call took; null for other events and for llm rows recorded before it was. */
  ms?: number | null;
  createdAt: Date;
}

export interface IncidentDetail extends IncidentRow {
  rca: string; channel: string | null; thread_ts: string | null;
  /** The change timeline collected before the investigation (agent/changes, migrations/012). */
  changes?: ChangeTimeline | null;
  /** Set when this row is a child, merged into another incident's thread (agent/correlation,
   *  migrations/013). Null/absent for a top-level incident. See TOP_LEVEL in agent/incidents. */
  parent_id?: number | null;
}

/**
 * The latest postmortem draft for one incident (migrations/015, spec
 * 2026-10-14-postmortem-draft-design §5). The dashboard reads Postgres directly for this —
 * deliberately NOT a reuse of `agent/postmortem/store.ts`'s `PostmortemStore`, which belongs to
 * the agent's write-side (Slack) flow and would pull that module's dependencies into the
 * dashboard for a plain SELECT.
 */
export interface PostmortemRow {
  id: number;
  createdAt: Date;
  requestedBy: string | null;
  backend: string | null;
  markdown: string;
}

/** One row of /postmortems: an incident's newest draft, without its body, and how many it has. */
export interface PostmortemListRow {
  incidentId: number;
  alertname: string;
  namespace: string | null;
  severity: string | null;
  createdAt: Date;
  requestedBy: string | null;
  backend: string | null;
  revisions: number;
}

/**
 * A related alert group that correlate() filed as a CHILD of this incident — same Slack thread,
 * `rca` starting "Merged into…" (agent/correlation). `subjects` is the service-level identity it
 * was matched on, the same field `distinctSubjects()` fills on the parent.
 */
export interface ChildIncident {
  id: number;
  alertname: string;
  subjects: string[];
  created_at: Date;
  resolved_at: Date | null;
}
// `status` and `verdict` are two different facts and the page must never merge them.
//
//   status  — what the MCP call returned. "succeeded" means the API did not error.
//   verdict — what the CLUSTER did about it, read back minutes later by the durable
//             post-remediation check (agent/remediation/verify.ts, migrations/006).
//
// A restart that returns 200 and changes nothing is `status: succeeded, verdict: unchanged`,
// and before this the dashboard only ever showed the first half of that sentence.
//
// verdict is NULL while the check is still pending or running — genuinely "not known yet",
// which is distinct from `inconclusive` ("we looked and the evidence says nothing either
// way"). An abandoned check is written as inconclusive by finish(), so a NULL here always
// means the answer is still coming.
export interface RemediationRow {
  action: string; params: Record<string, unknown>; status: string;
  approved_by: string | null; result: string | null;
  created_at: Date; executed_at: Date | null;
  verdict: string | null;
  /** The evidence the verdict was read from — alert state and pod readiness, as a sentence. */
  verdict_detail: string | null;
  /** pending | running | done | abandoned, or NULL when no check was ever scheduled. */
  check_status: string | null;
  checked_at: Date | null;
  /** When an unfinished check is next due, so a pending row can say when to look again. */
  due_at: Date | null;
}
export interface FeedbackRow {
  slack_user: string | null; confirmed_root_cause: string | null;
  action_taken: string | null; outcome: string | null; created_at: Date;
}
// llm_usage holds one row per chat() call, not per incident (see migrations/004) — which is
// what makes "what does each backend cost us" answerable at all under the router. The totals
// are a separate query rather than a sum of `byBackend`: that list is capped, so adding it up
// would quietly under-report the moment a 21st backend/model pair appears.
export interface TokenLine {
  backend: string; model: string; calls: number;
  input: number; output: number; cacheRead: number; cacheCreation: number;
}
export interface Tokens {
  calls: number;
  input: number; output: number; cacheRead: number; cacheCreation: number;
  byBackend: TokenLine[];
}
// `total` is what the pager numbers itself from, and it is BOUNDED (see COUNT_CAP): past the
// cap it stops counting and `capped` says so, which the page renders as "5,000+". An exact
// count over a filtered table is a full scan on the same event loop that handles alerts, and
// nobody clicks to page 400 — the ceiling buys a flat cost and gives up a number no one reads.
// --- Memory (/memory, 2026-10-20): the agent's long-term memory, keyed the way recall() keys it ---

/** One (alertname, namespace) the agent can recall — the unit `IncidentMemory.recall()` reads by. */
export interface MemoryKeyRow {
  alertname: string;
  namespace: string | null;
  rcas: number;
  learned: number;
  remediations: number;
  recovered: number;
  worse: number;
  lastSeen: string;
}
export interface MemoryKeyPage { rows: MemoryKeyRow[]; hasMore: boolean; total: number }
export interface MemoryKeyDetail {
  learned: Array<{ incidentId: number; slackUser: string | null; confirmedRootCause: string | null; actionTaken: string | null; outcome: string | null; createdAt: string }>;
  rcas: Array<{ incidentId: number; createdAt: string; severity: string | null; confidence: string | null; rootCause: string | null }>;
  remediations: Array<{ incidentId: number; summary: string; status: string; verdict: string | null; createdAt: string }>;
}

export interface IncidentPage {
  rows: IncidentRow[];
  hasMore: boolean;
  total: number;
  capped: boolean;
}
// What the same four figures looked like over the PREVIOUS window of equal length. This is the
// only reason the page can print a delta at all — a KPI without one says "17 open" and leaves
// the reader to remember what it said yesterday. Nothing else on the page needs the past, so
// the previous window is four numbers rather than a second Overview.
//
// mttrMs is null, not 0, when nothing resolved in the window: zero minutes to resolve is a
// claim, and "nothing resolved yet" is the truth. A delta against a null previous is omitted
// rather than rendered as a full-height improvement.
export interface Previous {
  totalIncidents: number;
  openIncidents: number;
  mttrMs: number | null;
  feedbackTotal: number;
}
export interface Overview {
  // The window every figure below is measured over, echoed back so the page can mark which
  // step of the range control is current without re-parsing the URL.
  range: Range;
  weekly: { label: string; value: number }[];
  // What one point of `weekly` covers — "per hour" or "per day". The series bucket follows the
  // range, so the chart's caption cannot be a constant.
  seriesUnit: string;
  recurring: { alertname: string; namespace: string | null; n: number; last_seen: Date }[];
  totalIncidents: number; resolvedIncidents: number;
  // Mean time to resolve, over the incidents in this window that HAVE resolved. Null when none
  // have — see Previous above.
  mttrMs: number | null;
  // The window's incidents by severity, for the donut. Ordered by count so the largest arc is
  // drawn first and the legend reads in the same order as the ring.
  severity: { severity: string; n: number }[];
  remediationSucceeded: number; remediationFailed: number;
  // What the post-remediation checks concluded, over the same window. Keyed by verdict —
  // recovered | unchanged | worse | inconclusive — and counting only checks that REACHED one;
  // a pending check is not a zero, it is an answer that has not arrived.
  verdicts: Record<string, number>;
  /** How many checks in the window are still waiting for their verdict. */
  verdictsPending: number;
  feedback: Record<string, number>;
  tokens: Tokens;
  prev: Previous;
}

const CACHE_TTL_MS = 60_000;
// How far the row count will walk before it gives up and reports "this many or more".
export const COUNT_CAP = 5000;
// The ceiling on the rail badge's count. Smaller than COUNT_CAP because it bounds a different
// thing: not "how many rows match a filter" but "how many are open at once", and four digits
// in a nav badge is a number nobody reads as a number.
export const NAV_COUNT_CAP = 999;

// One predicate, two queries. The page and its count MUST filter identically — a drifted
// copy shows a page of rows under a total that does not include them — so there is one copy
// and both interpolate it. It is a module constant with no input in it; $1..$7 are bound.
//
// $7 is the only one that leaves the incidents table. A verdict belongs to a remediation's
// CHECK, two joins away, so it is an EXISTS rather than a join on the outer query — an
// incident with three remediations must appear once, and joining would return it three times
// and break both the page and the count in the same stroke.
const INCIDENT_WHERE = `WHERE ($1::timestamptz IS NULL OR created_at >= $1)
            AND ($2::timestamptz IS NULL OR created_at <  $2)
            AND ($3::text IS NULL OR alertname = $3)
            AND ($4::text IS NULL OR namespace = $4)
            AND ($5::text IS NULL OR severity  = $5)
            AND ($6::boolean IS NULL OR (resolved_at IS NOT NULL) = $6)
            AND ($7::text IS NULL OR EXISTS (
                  SELECT 1
                    FROM remediations r
                    JOIN remediation_checks rc ON rc.remediation_id = r.id
                   WHERE r.incident_id = incidents.id AND rc.verdict = $7))
            AND ($8::text IS NULL OR COALESCE(cluster, $9::text) = $8::text)`;

// The window is now chosen per request (see parseRange in filters.ts), which is exactly the
// day the comment that used to stand here was written for: every one of these values is
// passed as a BOUND parameter, never interpolated into the SQL text.
//
// That includes `bucket` and `labelFormat`, which look like they would have to be spliced in
// and do not: date_trunc(text, timestamptz) and to_char(timestamptz, text) both take their
// field and their format as ordinary text arguments, so `date_trunc($2, created_at)` is legal
// and the whole statement stays a constant string. Two layers hold here rather than one — the
// parseRange allowlist means the key can only be one of three literals, and the binding means
// it would still not be executable if it were not.
interface RangeSpec {
  interval: string;
  bucket: string;
  labelFormat: string;
  /** What one point of the series covers, for the chart caption. */
  unit: string;
}
const RANGES: Record<Range, RangeSpec> = {
  // An hour is the smallest bucket that still groups anything: at a minute the series is 1440
  // points of mostly zero, which is a texture rather than a shape.
  "24h": { interval: "24 hours", bucket: "hour", labelFormat: "HH24:00", unit: "per hour" },
  "7d": { interval: "7 days", bucket: "day", labelFormat: "MM-DD", unit: "per day" },
  // Daily over a month, not weekly. Weekly was what the series used when the window was fixed
  // at 30 days, and four and a bit bars is a bar chart pretending to be a trend; thirty points
  // have a shape, and the axis already thins its own labels (see chart.ts).
  "30d": { interval: "30 days", bucket: "day", labelFormat: "MM-DD", unit: "per day" },
};
// How many buckets the series may return. One per hour over 24h, one per day over 30d — the
// cap is the larger of the two plus room for a partial bucket at each end.
const SERIES_LIMIT = 32;

// The cache stores one shared object and hands it to every caller. Freezing it (rather
// than e.g. structuredClone-ing on every read) means a consumer that mutates in place —
// sorts an array, annotates a field — gets a loud TypeError instead of silently
// corrupting what every other viewer sees for up to 60s. No per-request copy cost.
//
// Recurses into children before freezing the parent, with no cycle guard — assumes the
// object graph is acyclic. True for Overview today (plain data: arrays of records with
// no self-references); would recurse forever on a cyclic graph, so don't reuse this on
// a shape that isn't a tree.
function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    for (const key of Object.getOwnPropertyNames(value)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
    Object.freeze(value);
  }
  return value;
}

// pg returns BIGINT as a string, because a bigint can exceed what a JS number holds exactly.
// Token counts cannot — a year of this agent's traffic is nine digits, and Number.MAX_SAFE_INTEGER
// is sixteen — so the conversion is safe here and nowhere near safe in general. NaN and null
// both land on 0 rather than propagating into a rendered "NaN".
const num = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

export interface ReplayCandidate {
  incidentId: number;
  threadTs: string;
  alertname: string;
  namespace: string | null;
  createdAt: string;
  confirmed: boolean;
  rejected: boolean;
  notFixed: boolean;
  gates: string[];
}

export class DashboardQueries {
  private readonly pool: Pool | null;
  // Keyed by range, because the three ranges are three different answers and a single slot
  // would have each one evicting the others every time somebody moved the control. Three
  // entries, bounded by the Range union itself — nothing a URL can say adds a fourth.
  private cache = new Map<Range, { at: number; value: Overview }>();
  private navCache: { at: number; value: number } | null = null;

  // A pool of its own, max 3. Sharing the agent's pool means a slow dashboard query can
  // starve storeIncident of connections — the investigation finishes and the result is
  // silently lost. This bounds the worst case to "the dashboard is slow".
  //
  // pool?: Pool | null is deliberate, not sloppy: undefined means "build the real pool
  // from config", explicit null means "no database configured", and an object means
  // "use this one" — that three-way split is what lets tests inject a stub without
  // touching config.
  constructor(pool?: Pool | null) {
    if (pool !== undefined) {
      this.pool = pool;
    } else if (config.incidents.enabled) {
      // 5s slot wait: with max 3 and no auth in front, a burst otherwise queues waiters
      // with no timer at all, holding HTTP requests open indefinitely
      //
      // statement_timeout is enforced by Postgres, so a runaway query dies at the server
      // rather than occupying the event loop that also handles alerts. It is set in the
      // connection's startup packet (see createPool) rather than by a `SET` from a 'connect'
      // listener — that listener cannot be awaited, so the first query on each new connection
      // used to start before the SET landed, both raising pg's "client is already executing a
      // query" deprecation and leaving that first query unbounded.
      this.pool = createPool(3, 5000, 3000);
      this.pool.on("error", (err: Error) => logger.error(`[dashboard] pool error: ${err.message}`));
    } else {
      this.pool = null;
    }
  }

  get enabled(): boolean {
    return this.pool !== null;
  }

  async overview(range: Range = DEFAULT_RANGE): Promise<Overview> {
    const spec = RANGES[range] ?? RANGES[DEFAULT_RANGE];
    const hit = this.cache.get(range);
    if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.value;
    const empty: Overview = {
      range, seriesUnit: spec.unit,
      weekly: [], recurring: [], totalIncidents: 0, resolvedIncidents: 0,
      mttrMs: null, severity: [],
      remediationSucceeded: 0, remediationFailed: 0, verdicts: {}, verdictsPending: 0, feedback: {},
      tokens: { calls: 0, input: 0, output: 0, cacheRead: 0, cacheCreation: 0, byBackend: [] },
      prev: { totalIncidents: 0, openIncidents: 0, mttrMs: null, feedbackTotal: 0 },
    };
    if (!this.pool) return empty;

    const W = spec.interval;
    const [weekly, recurring, totals, prev, severity, remediation, feedback, checks, tokens, tokenLines] =
      await Promise.all([
      this.pool.query(
        // The bucket and its label are bound, not spliced — date_trunc and to_char both take
        // text arguments, so the statement stays a constant. ORDER BY the truncated timestamp
        // rather than the formatted label: "HH24:00" sorts 00:00 before 23:00, which would put
        // midnight at the left edge of a window that started at noon.
        //
        // Every bucket in the window, not only the ones something fired in: grouping the incidents
        // alone skipped empty days, so the axis ran 09-04 → 09-07 → 09-09 as if adjacent and the
        // line drew a slope across three quiet days (2026-09-28). generate_series supplies the
        // buckets; the LEFT JOIN counts zero where nothing matched.
        `SELECT to_char(b.bucket, $3) AS label,
                b.bucket,
                count(i.id)::int AS n
           FROM generate_series(date_trunc($2, now() - $1::interval), date_trunc($2, now()),
                                ('1 ' || $2)::interval) AS b(bucket)
           LEFT JOIN incidents i
             ON date_trunc($2, i.created_at) = b.bucket AND i.created_at >= now() - $1::interval
          GROUP BY 1, 2 ORDER BY 2 LIMIT ${SERIES_LIMIT}`,
        [W, spec.bucket, spec.labelFormat]
      ),
      this.pool.query(
        `SELECT alertname, namespace, count(*)::int AS n, max(created_at) AS last_seen
           FROM incidents WHERE created_at >= now() - $1::interval
          GROUP BY alertname, namespace ORDER BY n DESC, last_seen DESC LIMIT 10`,
        [W]
      ),
      this.pool.query(
        // no GROUP BY — this aggregate is always exactly one row. The LIMIT is
        // redundant here but present anyway: a rule you have to re-derive at each
        // call site is a rule that erodes; one you can grep for does not.
        // The mean is over the incidents that HAVE resolved, which is what makes it a time to
        // resolve rather than a time-so-far. avg() over an empty set is NULL, and that NULL is
        // carried all the way to the page rather than coalesced to 0: "nothing resolved in this
        // window" and "resolved instantly" are opposite readings of the same tile.
        // epoch is seconds; the page works in ms like every other duration in this codebase.
        `SELECT count(*)::int AS total,
                count(resolved_at)::int AS resolved,
                extract(epoch FROM avg(resolved_at - created_at)) * 1000 AS mttr_ms
           FROM incidents WHERE created_at >= now() - $1::interval
          LIMIT 1`,
        [W]
      ),
      this.pool.query(
        // The window immediately before this one, of equal length — what every delta on the
        // page is measured against. Half-open on purpose: `>= 2W ago AND < 1W ago` shares no
        // row with the current window, so an incident is counted in exactly one of them.
        `SELECT count(*)::int AS total,
                count(*) FILTER (WHERE resolved_at IS NULL)::int AS open,
                extract(epoch FROM avg(resolved_at - created_at)) * 1000 AS mttr_ms,
                (SELECT count(*)::int FROM incident_feedback
                  WHERE created_at >= now() - ($1::interval * 2)
                    AND created_at <  now() - $1::interval) AS feedback_total
           FROM incidents
          WHERE created_at >= now() - ($1::interval * 2)
            AND created_at <  now() - $1::interval
          LIMIT 1`,
        [W]
      ),
      this.pool.query(
        // `severity` is unconstrained TEXT out of an Alertmanager label, so the same 20-row cap
        // the other grouped queries carry applies: nothing in the schema bounds how many
        // distinct values a misconfigured alert rule can produce.
        `SELECT coalesce(severity, 'unknown') AS severity, count(*)::int AS n
           FROM incidents WHERE created_at >= now() - $1::interval
          GROUP BY 1 ORDER BY n DESC
          LIMIT 20`,
        [W]
      ),
      this.pool.query(
        // `status` is plain TEXT with no CHECK constraint, so nothing in the schema
        // bounds how many distinct values GROUP BY can return. 20 is far above any
        // realistic status vocabulary (succeeded/failed/pending/...) but still caps
        // the worst case of a runaway/garbage value column.
        `SELECT status, count(*)::int AS n FROM remediations
          WHERE created_at >= now() - $1::interval GROUP BY status
          LIMIT 20`,
        [W]
      ),
      this.pool.query(
        // same reasoning as remediations.status: `outcome` is unconstrained TEXT.
        `SELECT coalesce(outcome, 'unknown') AS outcome, count(*)::int AS n
           FROM incident_feedback WHERE created_at >= now() - $1::interval GROUP BY 1
          LIMIT 20`,
        [W]
      ),
      this.pool.query(
        // What the checks concluded. Grouped on the verdict itself, with NULL kept as its own
        // bucket rather than coalesced into a value: a check still waiting is not a verdict of
        // any kind, and folding it into "inconclusive" would report an answer that was never
        // given. The window is the CHECK's own created_at — a check belongs to the window its
        // remediation ran in, which is what makes the figure comparable to the counts beside it.
        // 20 caps a column nothing in the schema bounds, like every other grouped query here.
        `SELECT verdict, count(*)::int AS n
           FROM remediation_checks WHERE created_at >= now() - $1::interval
          GROUP BY 1
          LIMIT 20`,
        [W]
      ),
      this.pool.query(
        // one row, same as the incident totals above — and the same redundant LIMIT, for
        // the same reason. sum() over INTEGER widens to BIGINT, which pg hands back as a
        // string; num() below is what turns it into a number rather than "12"+"7"="127".
        `SELECT count(*)::int AS calls,
                coalesce(sum(input_tokens), 0)::bigint          AS input,
                coalesce(sum(output_tokens), 0)::bigint         AS output,
                coalesce(sum(cache_read_tokens), 0)::bigint     AS cache_read,
                coalesce(sum(cache_creation_tokens), 0)::bigint AS cache_creation
           FROM llm_usage WHERE created_at >= now() - $1::interval
          LIMIT 1`,
        [W]
      ),
      this.pool.query(
        // backend AND model: one backend can be re-pointed at a new model mid-window, and
        // collapsing that hides exactly the change someone reading this page is looking for.
        // Both are nullable TEXT, so both are coalesced — a NULL group would render as a
        // blank row that looks like a bug. 20 caps a column nothing in the schema bounds.
        `SELECT coalesce(backend, 'unknown') AS backend,
                coalesce(model, 'unknown')   AS model,
                count(*)::int AS calls,
                coalesce(sum(input_tokens), 0)::bigint          AS input,
                coalesce(sum(output_tokens), 0)::bigint         AS output,
                coalesce(sum(cache_read_tokens), 0)::bigint     AS cache_read,
                coalesce(sum(cache_creation_tokens), 0)::bigint AS cache_creation
           FROM llm_usage WHERE created_at >= now() - $1::interval
          GROUP BY 1, 2
          ORDER BY sum(input_tokens) + sum(output_tokens) DESC
          LIMIT 20`,
        [W]
      ),
    ]);

    const byStatus = Object.fromEntries(remediation.rows.map((r: any) => [r.status, r.n]));
    const t = tokens.rows[0];
    const p0 = prev.rows[0];
    // NULL and "no rows at all" are the same reading here — nothing resolved — and both have to
    // survive as null rather than becoming 0. num() would flatten them, so avg() gets its own
    // conversion: a value only when Postgres actually returned a finite one.
    const ms = (v: unknown): number | null => {
      if (v === null || v === undefined) return null;
      const n = Number(v);
      return Number.isFinite(n) ? n : null;
    };
    const value: Overview = {
      range, seriesUnit: spec.unit,
      weekly: weekly.rows.map((r: any) => ({ label: r.label, value: r.n })),
      recurring: recurring.rows,
      totalIncidents: totals.rows[0]?.total ?? 0,
      resolvedIncidents: totals.rows[0]?.resolved ?? 0,
      mttrMs: ms(totals.rows[0]?.mttr_ms),
      severity: severity.rows.map((r: any) => ({ severity: r.severity, n: r.n })),
      remediationSucceeded: byStatus.succeeded ?? 0,
      remediationFailed: byStatus.failed ?? 0,
      // NULL is the pending bucket and is counted separately, never as a verdict.
      verdicts: Object.fromEntries(
        checks.rows.filter((r: any) => r.verdict !== null).map((r: any) => [r.verdict, r.n])
      ),
      verdictsPending: checks.rows.find((r: any) => r.verdict === null)?.n ?? 0,
      feedback: Object.fromEntries(feedback.rows.map((r: any) => [r.outcome, r.n])),
      tokens: {
        calls: t?.calls ?? 0,
        input: num(t?.input), output: num(t?.output),
        cacheRead: num(t?.cache_read), cacheCreation: num(t?.cache_creation),
        byBackend: tokenLines.rows.map((r: any) => ({
          backend: r.backend, model: r.model, calls: r.calls,
          input: num(r.input), output: num(r.output),
          cacheRead: num(r.cache_read), cacheCreation: num(r.cache_creation),
        })),
      },
      prev: {
        totalIncidents: p0?.total ?? 0,
        openIncidents: p0?.open ?? 0,
        mttrMs: ms(p0?.mttr_ms),
        feedbackTotal: p0?.feedback_total ?? 0,
      },
    };
    const frozen = deepFreeze(value);
    this.cache.set(range, { at: Date.now(), value: frozen });
    return frozen;
  }

  // How many incidents are firing RIGHT NOW, for the rail's badge. Deliberately not the
  // overview's "Open" figure: that one is bounded by the selected range, and a badge that
  // shrank when someone switched the range to 24h would be reporting the control rather than
  // the cluster. This is every unresolved incident, whenever it fired.
  //
  // Bounded like the list's count, and for the same reason — an exact count over a growing
  // table is a scan on the pool that also serves alerts. NAV_COUNT_CAP is far above any
  // plausible number of simultaneously-open incidents; past it the badge says "999+", which is
  // true, and a reader with a thousand open incidents does not need the exact digit.
  //
  // Its own cache slot, because it is asked for on EVERY page render rather than only on the
  // overview, and it is not part of the Overview shape.
  async openIncidents(): Promise<number> {
    if (!this.pool) return 0;
    const hit = this.navCache;
    if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.value;
    const { rows } = await this.pool.query(
      `SELECT count(*)::int AS n
         FROM (SELECT 1 FROM incidents WHERE resolved_at IS NULL LIMIT ${NAV_COUNT_CAP + 1}) t`
    );
    const value = rows[0]?.n ?? 0;
    this.navCache = { at: Date.now(), value };
    return value;
  }

  /** `local`: MCP_LOCAL_CLUSTER, what a NULL cluster reads as (agent/cluster). */
  async list(f: Filters, local: string | null = null): Promise<IncidentPage> {
    if (!this.pool) return { rows: [], hasMore: false, total: 0, capped: false };
    // over-fetch by one: tells us whether a next page exists without trusting the count below
    const limit = PAGE_SIZE + 1;
    const offset = (f.page - 1) * PAGE_SIZE;
    // $8/$9 = the cluster filter and the local cluster a NULL row reads as (multi-cluster, agent/cluster):
    // inside the shared predicate, so the page and its count still filter on the same text.
    const args = [f.from, f.to, f.alertname, f.namespace, f.severity, f.resolved, f.verdict, f.cluster, local];
    // The rows query goes first and stays first: three tests read calls[0] for the filter
    // parameters, the LIMIT and the OFFSET.
    const [page, count] = await Promise.all([
      this.pool.query(
        `SELECT id, created_at, resolved_at, alertname, namespace, severity, confidence, root_cause,
                COALESCE(cluster, $9::text) AS cluster
           FROM incidents
          ${INCIDENT_WHERE}
          ORDER BY created_at DESC
          LIMIT $10 OFFSET $11`,
        [...args, limit, offset]
      ),
      this.pool.query(
        `SELECT count(*)::int AS n FROM (SELECT 1 FROM incidents ${INCIDENT_WHERE} LIMIT $10) c`,
        [...args, COUNT_CAP]
      ),
    ]);
    const hasMore = page.rows.length > PAGE_SIZE;
    const rows = hasMore ? page.rows.slice(0, PAGE_SIZE) : page.rows;
    // Never below what the caller is holding. The two queries are concurrent and share no
    // snapshot, so an insert landing between them can return a count smaller than the page
    // it is about to be printed under — "Showing 51–100 of 84" is a number the reader cannot
    // unsee. The floor costs nothing and makes the summary self-consistent by construction.
    const total = Math.max(num(count.rows[0]?.n), offset + rows.length);
    return { rows, hasMore, total, capped: total >= COUNT_CAP };
  }

  async detail(id: number) {
    if (!this.pool) return null;
    const { rows } = await this.pool.query(
      // filtered on the primary key, so this is already at most one row — the LIMIT
      // is redundant but present for the same reason as the totals query above.
      `SELECT id, created_at, resolved_at, alertname, namespace, severity, confidence,
              root_cause, rca, channel, thread_ts, changes, parent_id, cluster
         FROM incidents WHERE id = $1
        LIMIT 1`,
      [id]
    );
    if (rows.length === 0) return null;
    const [remediations, feedback, timeline, usage, children, postmortemExists, otel] = await Promise.all([
      this.pool.query(
        // LEFT JOIN, not an inner one: a remediation that was proposed and never approved has
        // no check, and a remediation approved seconds ago has one that has not run. Both must
        // still appear in this table — the row is the action, the check is an annotation on it.
        // One check per remediation is guaranteed by the unique index in migrations/006, so
        // this cannot fan the row set out.
        `SELECT r.action, r.params, r.status, r.approved_by, r.result, r.created_at, r.executed_at,
                c.verdict, c.detail AS verdict_detail, c.status AS check_status,
                c.checked_at, c.due_at
           FROM remediations r
           LEFT JOIN remediation_checks c ON c.remediation_id = r.id
          WHERE r.incident_id = $1 ORDER BY r.created_at LIMIT 50`,
        [id]
      ),
      this.pool.query(
        `SELECT slack_user, confirmed_root_cause, action_taken, outcome, created_at
           FROM incident_feedback WHERE incident_id = $1 ORDER BY created_at LIMIT 50`,
        [id]
      ),
      // What the harness did on this incident's thread (agent/trace). Empty for incidents older
      // than the recorder and for threads past trace retention.
      rows[0].thread_ts ? this.timeline(String(rows[0].thread_ts)) : Promise.resolve([] as TimelineEvent[]),
      // What this investigation cost, per backend. By incident id OR thread: the calls before the
      // incident row existed (the RCA is written with it) carry only the thread.
      this.pool.query(
        `SELECT coalesce(backend, 'unknown') AS backend, coalesce(model, 'unknown') AS model,
                count(*)::int AS calls,
                coalesce(sum(input_tokens), 0)::bigint          AS input,
                coalesce(sum(output_tokens), 0)::bigint         AS output,
                coalesce(sum(cache_read_tokens), 0)::bigint     AS cache_read,
                coalesce(sum(cache_creation_tokens), 0)::bigint AS cache_creation
           FROM llm_usage WHERE incident_id = $1 OR thread_ts = $2
          GROUP BY 1, 2 ORDER BY 1 LIMIT 20`,
        [id, rows[0].thread_ts ?? null]
      ),
      // Related alerts correlate() filed as children of THIS row (agent/correlation). Never the
      // other direction — a child's own detail page does not list its siblings.
      this.children(id),
      // Existence only — detailPage's "Postmortem draft →" link needs a boolean, never the
      // markdown body, so this is a plain existence probe rather than postmortem()'s SELECT.
      this.pool.query(`SELECT 1 FROM postmortems WHERE incident_id = $1 LIMIT 1`, [id]),
      // The investigation's OpenTelemetry trace, for the "Open in Jaeger" action: the newest
      // top-level run on this thread that carried one (a delegate's run shares its parent's trace).
      rows[0].thread_ts
        ? this.pool.query(
            `SELECT payload->>'otelTraceId' AS otel_trace_id FROM agent_events
              WHERE thread_ts = $1 AND kind = 'start' AND thread_ts NOT LIKE '%/sub-%'
                AND payload->>'otelTraceId' IS NOT NULL
              ORDER BY created_at DESC LIMIT 1`,
            [String(rows[0].thread_ts)]
          )
        : Promise.resolve({ rows: [] as Array<{ otel_trace_id: string }> }),
    ]);
    return {
      incident: rows[0] as IncidentDetail,
      remediations: remediations.rows as RemediationRow[],
      feedback: feedback.rows as FeedbackRow[],
      timeline,
      usage: usage.rows.map((r: any): TokenLine => ({
        backend: String(r.backend), model: String(r.model), calls: num(r.calls),
        input: num(r.input), output: num(r.output), cacheRead: num(r.cache_read), cacheCreation: num(r.cache_creation),
      })),
      children,
      hasPostmortem: postmortemExists.rows.length > 0,
      otelTraceId: (otel.rows[0]?.otel_trace_id as string | undefined) ?? null,
    };
  }

  /** The latest postmortem draft for one incident, or null if none was ever stored. */
  async postmortem(incidentId: number): Promise<PostmortemRow | null> {
    if (!this.pool) return null;
    const { rows } = await this.pool.query(
      `SELECT id, created_at, requested_by, backend, markdown FROM postmortems
        WHERE incident_id = $1 ORDER BY created_at DESC LIMIT 1`,
      [incidentId]
    );
    if (rows.length === 0) return null;
    const r = rows[0];
    return {
      id: num(r.id),
      createdAt: r.created_at,
      requestedBy: r.requested_by ?? null,
      backend: r.backend ?? null,
      markdown: r.markdown,
    };
  }

  /** The daily digests that were posted, newest first (agent/digest, migrations/026): the /digests archive. */
  async digests(): Promise<Array<{ day: string; text: string; postedAt: Date }>> {
    if (!this.pool) return [];
    const { rows } = await this.pool.query(
      `SELECT day::text AS day, text, claimed_at FROM daily_digests WHERE text IS NOT NULL ORDER BY day DESC LIMIT 30`
    );
    return rows.map((r) => ({ day: String(r.day), text: String(r.text), postedAt: r.claimed_at }));
  }

  /** Every incident with a draft, newest draft first: the /postmortems list. Never the markdown. */
  async postmortems(): Promise<PostmortemListRow[]> {
    if (!this.pool) return [];
    const { rows } = await this.pool.query(
      `SELECT * FROM (
         SELECT p.incident_id, i.alertname, i.namespace, i.severity, p.created_at, p.requested_by, p.backend,
                count(*) OVER (PARTITION BY p.incident_id) AS revisions,
                row_number() OVER (PARTITION BY p.incident_id ORDER BY p.created_at DESC) AS rn
           FROM postmortems p JOIN incidents i ON i.id = p.incident_id
       ) d WHERE rn = 1
       ORDER BY created_at DESC
       LIMIT 100`
    );
    return rows.map((r) => ({
      incidentId: num(r.incident_id),
      alertname: r.alertname,
      namespace: r.namespace ?? null,
      severity: r.severity ?? null,
      createdAt: r.created_at,
      requestedBy: r.requested_by ?? null,
      backend: r.backend ?? null,
      revisions: num(r.revisions),
    }));
  }

  /** Children of incident `parentId` — related alerts correlate() merged into its thread. */
  async children(parentId: number): Promise<ChildIncident[]> {
    if (!this.pool) return [];
    // LIMIT 50, same cap as the remediations/feedback lists beside it on this page — every
    // query this module emits carries one (queries.test.ts enforces it mechanically).
    const { rows } = await this.pool.query(
      `SELECT id, alertname, subjects, created_at, resolved_at FROM incidents
        WHERE parent_id = $1 ORDER BY created_at LIMIT 50`,
      [parentId]
    );
    return rows.map((r) => ({
      id: num(r.id),
      alertname: String(r.alertname),
      subjects: r.subjects ?? [],
      created_at: r.created_at,
      resolved_at: r.resolved_at ?? null,
    }));
  }

  /**
   * Approve/reject clicks per Slack user, last 30 days. `approved_by` holds the decider for BOTH
   * (reject() writes it too); an expired card has none and is not counted. Only an approval has a
   * decision time (`executed_at`) — a rejection keeps only the card's own `created_at`.
   */
  async people(): Promise<PersonActivity[]> {
    if (!this.pool) return [];
    const { rows } = await this.pool.query(
      `SELECT approved_by AS user,
              count(*) FILTER (WHERE status <> 'rejected') AS approved,
              count(*) FILTER (WHERE status = 'rejected') AS rejected,
              max(executed_at) AS last_approval
         FROM remediations
        WHERE approved_by IS NOT NULL AND created_at > now() - interval '30 days'
        GROUP BY approved_by`
    );
    return rows.map((r) => ({
      user: String(r.user),
      approved: num(r.approved),
      rejected: num(r.rejected),
      lastApproval: r.last_approval ?? null,
    }));
  }

  async harness(): Promise<HarnessView> {
    if (!this.pool) return { runs7: 0, runs30: 0, stats: [], llm: [] };
    const [runs, stats, llm] = await Promise.all([
      // Investigations only: a delegate's run and the proposal run belong to one the parent counted.
      this.pool.query(
        `SELECT count(*) FILTER (WHERE created_at > now() - interval '7 days') AS d7, count(*) AS d30
           FROM agent_events
          WHERE kind = 'start' AND created_at > now() - interval '30 days'
            AND source = 'prod' AND phase = 'investigate'
            AND thread_ts NOT LIKE '%/sub-%'`
      ),
      this.pool.query(
        `SELECT name, outcome,
                count(*) FILTER (WHERE created_at > now() - interval '7 days') AS d7, count(*) AS d30
           FROM agent_events
          WHERE kind = 'gate' AND created_at > now() - interval '30 days' AND source = 'prod'
          GROUP BY name, outcome ORDER BY count(*) DESC LIMIT 500`
      ),
      // An llm row has no source of its own — the run's start row says prod or bench. NOT a
      // self-join: on 2026-10-08 that timed out on a 1 204-row table, because comparing
      // payload->>'run' pair by pair de-TOASTs every llm payload (it holds the message content)
      // once per PAIR. Each side is extracted once, MATERIALIZED, and the join runs on two small
      // text columns (measured 592 ms where the join had not finished in 20 s). Since migrations/027
      // `run`, `source` and `ms` are stored columns, so neither side opens a payload at all: reading
      // them out of a start payload (~20 KB, the whole first message) cost 1.4 s on 2026-11-30.
      this.pool.query(
        `WITH runs AS MATERIALIZED (
           SELECT run FROM agent_events
            WHERE kind = 'start' AND source = 'prod' AND created_at > now() - interval '8 days'
         ), llm AS MATERIALIZED (
           SELECT name, run, ms FROM agent_events
            WHERE kind = 'llm' AND created_at > now() - interval '7 days' AND ms IS NOT NULL
         )
         SELECT coalesce(l.name, '(unknown)') AS backend, count(*) AS n,
                percentile_cont(0.5) WITHIN GROUP (ORDER BY l.ms) AS p50,
                percentile_cont(0.95) WITHIN GROUP (ORDER BY l.ms) AS p95
           FROM llm l JOIN runs r ON r.run = l.run
          GROUP BY 1 ORDER BY p95 DESC LIMIT 50`
      ),
    ]);
    return {
      runs7: num(runs.rows[0]?.d7),
      runs30: num(runs.rows[0]?.d30),
      stats: stats.rows.map((r) => ({ name: String(r.name), outcome: String(r.outcome), d7: num(r.d7), d30: num(r.d30) })),
      llm: llm.rows.map((r) => ({ backend: String(r.backend), calls: num(r.n), p50: Math.round(Number(r.p50)), p95: Math.round(Number(r.p95)) })),
    };
  }

  async harnessGate(name: string): Promise<GateDrill> {
    if (!this.pool) return { daily: [], events: [] };
    const [daily, events] = await Promise.all([
      this.pool.query(
        `SELECT to_char(d, 'YYYY-MM-DD') AS day, count(e.id) AS n
           FROM generate_series(date_trunc('day', now()) - interval '29 days', date_trunc('day', now()), interval '1 day') d
           LEFT JOIN agent_events e
             ON e.kind = 'gate' AND e.name = $1 AND e.source = 'prod'
            AND e.created_at >= d AND e.created_at < d + interval '1 day'
          GROUP BY d ORDER BY d`,
        [name]
      ),
      this.pool.query(
        `SELECT e.thread_ts, e.outcome, e.payload->>'detail' AS detail, e.created_at, i.id AS incident_id
           FROM agent_events e
           LEFT JOIN LATERAL (
             -- TOP_LEVEL: a child row shares its parent's thread_ts, so without this a gate
             -- event could map to a merged-in child instead of the investigation it belongs to.
             SELECT id FROM incidents
              WHERE thread_ts = split_part(e.thread_ts, '/', 1) AND ${TOP_LEVEL}
              ORDER BY id DESC LIMIT 1
           ) i ON true
          WHERE e.kind = 'gate' AND e.name = $1 AND e.source = 'prod'
          ORDER BY e.created_at DESC, e.id DESC LIMIT 100`,
        [name]
      ),
    ]);
    return {
      daily: daily.rows.map((r) => ({ day: String(r.day), n: num(r.n) })),
      events: events.rows.map((r) => ({
        threadTs: String(r.thread_ts),
        outcome: String(r.outcome),
        detail: r.detail ?? "",
        createdAt: r.created_at,
        incidentId: r.incident_id === null || r.incident_id === undefined ? null : num(r.incident_id),
      })),
    };
  }

  /** One thread's events, delegates included, in write order. Tool results as size + first 200 chars only. */
  async timeline(threadTs: string): Promise<TimelineEvent[]> {
    if (!this.pool) return [];
    const { rows } = await this.pool.query(
      `SELECT id, thread_ts, kind, name, outcome, payload->>'detail' AS detail,
              length(payload->>'result') AS size, left(payload->>'result', 200) AS head,
              (payload->>'ms')::numeric AS ms, created_at
         FROM agent_events
        WHERE thread_ts = $1 OR thread_ts LIKE $1 || '/sub-%'
        ORDER BY id LIMIT 2000`,
      [threadTs]
    );
    return rows.map((r) => ({
      id: num(r.id),
      threadTs: String(r.thread_ts),
      kind: String(r.kind),
      name: r.name ?? null,
      outcome: r.outcome ?? null,
      detail: r.detail ?? null,
      size: r.size === null || r.size === undefined ? null : num(r.size),
      head: r.head ?? null,
      ms: r.ms === null || r.ms === undefined ? null : num(r.ms),
      createdAt: r.created_at,
    }));
  }

  /**
   * What on-call confirmed about the incident on this thread (the learn feature's confirmed tier,
   * `incident_feedback`) — replay export turns it into the case's answer key. Human tier only:
   * agent verdicts are never written to that table.
   */
  /**
   * Replay candidates (E1, 2026-11-20): recent top-level incidents whose run is worth keeping as a
   * regression case, with the signal that says so. A human answer key first — a confirmed root
   * cause (`learn`, ✅, or the resolve button) is the only thing that grades the RCA rather than
   * snapshotting it — then the outcomes someone had to correct: a rejected card, a fix that left it
   * unchanged or worse, a run that hit a ceiling, declined an alert or advised a never-action.
   * Only threads with a recorded trace: there is nothing to export without one.
   */
  async replayCandidates(days: number): Promise<ReplayCandidate[]> {
    if (!this.pool) return [];
    const { rows } = await this.pool.query(
      `SELECT i.id, i.thread_ts, i.alertname, i.namespace, i.created_at,
              EXISTS (SELECT 1 FROM incident_feedback f WHERE f.incident_id = i.id AND f.confirmed_root_cause IS NOT NULL) AS confirmed,
              EXISTS (SELECT 1 FROM remediations r WHERE r.incident_id = i.id AND r.status = 'rejected') AS rejected,
              EXISTS (SELECT 1 FROM remediations r JOIN remediation_checks c ON c.remediation_id = r.id
                       WHERE r.incident_id = i.id AND c.verdict IN ('unchanged', 'worse')) AS not_fixed,
              ARRAY(SELECT DISTINCT e.name FROM agent_events e
                     WHERE e.thread_ts = i.thread_ts AND e.kind = 'gate'
                       AND e.name IN ('iteration-ceiling', 'deadline', 'scope-decline', 'unsafe-advice')) AS gates
         FROM incidents i
        WHERE i.created_at >= now() - make_interval(days => $1::int)
          AND i.thread_ts IS NOT NULL
          AND i.parent_id IS NULL AND i.rca NOT LIKE 'Merged into%'
          AND EXISTS (SELECT 1 FROM agent_events e WHERE e.thread_ts = i.thread_ts)
        ORDER BY i.created_at DESC
        LIMIT 300`,
      [days]
    );
    return rows.map((r) => ({
      incidentId: Number(r.id),
      threadTs: String(r.thread_ts),
      alertname: String(r.alertname),
      namespace: r.namespace ?? null,
      createdAt: new Date(r.created_at).toISOString(),
      confirmed: r.confirmed === true,
      rejected: r.rejected === true,
      notFixed: r.not_fixed === true,
      gates: Array.isArray(r.gates) ? r.gates.map(String) : [],
    }));
  }

  async feedback(threadTs: string): Promise<Array<{ confirmedRootCause: string | null; actionTaken: string | null; outcome: string | null }>> {
    if (!this.pool) return [];
    const { rows } = await this.pool.query(
      `SELECT f.confirmed_root_cause, f.action_taken, f.outcome
         FROM incident_feedback f
         JOIN incidents i ON i.id = f.incident_id
        WHERE i.thread_ts = $1
          -- TOP_LEVEL (agent/incidents/index.ts): feedback belongs to the investigation, not a
          -- merged-in child row sharing the same thread.
          AND i.parent_id IS NULL AND i.rca NOT LIKE 'Merged into%'
        ORDER BY f.created_at LIMIT 20`,
      [threadTs]
    );
    return rows.map((r) => ({ confirmedRootCause: r.confirmed_root_cause ?? null, actionTaken: r.action_taken ?? null, outcome: r.outcome ?? null }));
  }

  /** Full events of one thread for export (spec §6). Bounded like the timeline. */
  async trace(threadTs: string): Promise<unknown[]> {
    if (!this.pool) return [];
    const { rows } = await this.pool.query(
      `SELECT thread_ts, seq, kind, name, outcome, payload, created_at
         FROM agent_events WHERE thread_ts = $1 OR thread_ts LIKE $1 || '/sub-%'
        ORDER BY id LIMIT 2000`,
      [threadTs]
    );
    return rows;
  }

  /**
   * The keys the agent remembers by, one row each. Top-level incidents only (TOP_LEVEL): a child
   * of a correlated incident is not memory of its own. A remediation counts as memory only once it
   * ran (`succeeded`/`failed`) — the rows `recallForAlert()` reads.
   */
  async memoryKeys(f: { page: number; alertname: string | null; namespace: string | null }): Promise<MemoryKeyPage> {
    if (!this.pool) return { rows: [], hasMore: false, total: 0 };
    const offset = (f.page - 1) * PAGE_SIZE;
    const keys = `SELECT alertname, namespace, count(*)::int AS rcas, max(created_at) AS last_seen
                    FROM incidents
                   WHERE alertname IS NOT NULL AND ${TOP_LEVEL}
                     AND ($1::text IS NULL OR alertname = $1)
                     AND ($2::text IS NULL OR namespace = $2)
                   GROUP BY alertname, namespace`;
    const sameKey = `i.alertname = k.alertname AND i.namespace IS NOT DISTINCT FROM k.namespace`;
    const ran = `FROM remediations r JOIN incidents i ON i.id = r.incident_id`;
    const [page, count] = await Promise.all([
      this.pool.query(
        `WITH keys AS (${keys})
         SELECT k.alertname, k.namespace, k.rcas, k.last_seen,
                (SELECT count(*)::int FROM incident_feedback f JOIN incidents i ON i.id = f.incident_id
                  WHERE ${sameKey}) AS learned,
                (SELECT count(*)::int ${ran} WHERE ${sameKey} AND r.status IN ('succeeded', 'failed')) AS remediations,
                (SELECT count(*)::int ${ran} JOIN remediation_checks c ON c.remediation_id = r.id
                  WHERE ${sameKey} AND c.verdict = 'recovered') AS recovered,
                (SELECT count(*)::int ${ran} JOIN remediation_checks c ON c.remediation_id = r.id
                  WHERE ${sameKey} AND c.verdict = 'worse') AS worse
           FROM keys k
          ORDER BY learned DESC, k.last_seen DESC
          LIMIT $3 OFFSET $4`,
        [f.alertname, f.namespace, PAGE_SIZE + 1, offset]
      ),
      this.pool.query(`SELECT count(*)::int AS n FROM (${keys}) k`, [f.alertname, f.namespace]),
    ]);
    const hasMore = page.rows.length > PAGE_SIZE;
    const rows = (hasMore ? page.rows.slice(0, PAGE_SIZE) : page.rows).map((r: Record<string, unknown>) => ({
      alertname: String(r.alertname),
      namespace: (r.namespace as string | null) ?? null,
      rcas: num(r.rcas),
      learned: num(r.learned),
      remediations: num(r.remediations),
      recovered: num(r.recovered),
      worse: num(r.worse),
      lastSeen: String(r.last_seen),
    }));
    return { rows, hasMore, total: Math.max(num(count.rows[0]?.n), offset + rows.length) };
  }

  /** One key's sources, tier by tier — the rows behind what recall() prints for it. */
  async memoryKey(alertname: string, namespace: string | null): Promise<MemoryKeyDetail> {
    if (!this.pool) return { learned: [], rcas: [], remediations: [] };
    const key = `i.alertname = $1 AND i.namespace IS NOT DISTINCT FROM $2`;
    const [learned, rcas, rems] = await Promise.all([
      this.pool.query(
        `SELECT f.incident_id, f.slack_user, f.confirmed_root_cause, f.action_taken, f.outcome, f.created_at
           FROM incident_feedback f JOIN incidents i ON i.id = f.incident_id
          WHERE ${key} ORDER BY f.created_at DESC LIMIT 20`,
        [alertname, namespace]
      ),
      this.pool.query(
        `SELECT i.id, i.created_at, i.severity, i.confidence, i.root_cause
           FROM incidents i
          WHERE ${key} AND i.parent_id IS NULL AND i.rca NOT LIKE 'Merged into%'
          ORDER BY i.created_at DESC LIMIT 20`,
        [alertname, namespace]
      ),
      this.pool.query(
        `SELECT r.incident_id, r.params->>'summary' AS summary, r.status, c.verdict, r.created_at
           FROM remediations r JOIN incidents i ON i.id = r.incident_id
           LEFT JOIN remediation_checks c ON c.remediation_id = r.id
          WHERE ${key} AND r.status IN ('succeeded', 'failed')
          ORDER BY r.created_at DESC LIMIT 20`,
        [alertname, namespace]
      ),
    ]);
    return {
      learned: learned.rows.map((r: Record<string, unknown>) => ({
        incidentId: num(r.incident_id), slackUser: (r.slack_user as string | null) ?? null,
        confirmedRootCause: (r.confirmed_root_cause as string | null) ?? null, actionTaken: (r.action_taken as string | null) ?? null,
        outcome: (r.outcome as string | null) ?? null, createdAt: String(r.created_at),
      })),
      rcas: rcas.rows.map((r: Record<string, unknown>) => ({
        incidentId: num(r.id), createdAt: String(r.created_at), severity: (r.severity as string | null) ?? null,
        confidence: (r.confidence as string | null) ?? null, rootCause: (r.root_cause as string | null) ?? null,
      })),
      remediations: rems.rows.map((r: Record<string, unknown>) => ({
        incidentId: num(r.incident_id), summary: (r.summary as string | null) ?? "(remediation)", status: String(r.status),
        verdict: (r.verdict as string | null) ?? null, createdAt: String(r.created_at),
      })),
    };
  }

  /** thread ts → the top-level incident opened in it: its id to link to, and its alertname,
   *  which is what names the thread for a reader (a Slack timestamp names nothing). */
  async threadIncidents(threadTs: string[]): Promise<Map<string, { id: number; alertname: string; severity: string | null; resolved: boolean }>> {
    if (!this.pool || threadTs.length === 0) return new Map();
    const { rows } = await this.pool.query(
      `SELECT DISTINCT ON (thread_ts) thread_ts, id, alertname, severity, resolved_at IS NOT NULL AS resolved FROM incidents
        WHERE thread_ts = ANY($1) AND ${TOP_LEVEL} ORDER BY thread_ts, created_at`,
      [threadTs]
    );
    return new Map(
      rows.map((r: Record<string, unknown>) => [
        String(r.thread_ts),
        { id: num(r.id), alertname: String(r.alertname ?? ""), severity: r.severity == null ? null : String(r.severity), resolved: r.resolved === true },
      ])
    );
  }

  async close(): Promise<void> {
    try {
      await this.pool?.end();
    } catch (err) {
      logger.warn(`[dashboard] pool close failed: ${errDetail(err)}`);
    }
  }
}
