import "dotenv/config";

const env = process.env.NODE_ENV || "dev";

export const DASHBOARD_PORT_DEFAULT = 3001;

// `parseInt(x ?? "3001")` guards only the UNSET case: an empty string, a typo, or an
// out-of-range number all survive it, and http.Server.listen() then throws
// ERR_SOCKET_BAD_PORT synchronously — which used to take the whole pod down over a
// statistics page. Everything else in this file may fail loud at boot; the dashboard
// specifically may not (design §8), so a bad value falls back and says so.
export function dashboardPort(raw: string | undefined): number {
  if (raw === undefined) return DASHBOARD_PORT_DEFAULT;
  const n = Number(raw.trim());
  if (Number.isInteger(n) && n >= 1 && n <= 65535) return n;
  console.warn(
    `[config] DASHBOARD_PORT="${raw}" is not a port number (1-65535) — ` +
    `falling back to ${DASHBOARD_PORT_DEFAULT}`
  );
  return DASHBOARD_PORT_DEFAULT;
}

/**
 * MCP_SQS_CLUSTERS="lab2=devops-mcp-lab2-request.fifo,prd=devops-mcp-prd-request.fifo" — the
 * clusters reached through an SQS bridge (multi-cluster part 1). Unset = none = today's agent.
 * Malformed fails boot: a cluster silently missing from the registry is a cluster whose alerts
 * would be investigated against the wrong one later.
 */
export function parseSqsClusters(raw: string | undefined): Array<{ name: string; requestQueueName: string }> {
  const out: Array<{ name: string; requestQueueName: string }> = [];
  for (const part of (raw ?? "").split(",").map((s) => s.trim()).filter(Boolean)) {
    const eq = part.indexOf("=");
    if (eq <= 0) throw new Error(`MCP_SQS_CLUSTERS entry "${part}" is not name=queue`);
    const name = part.slice(0, eq).trim();
    const requestQueueName = part.slice(eq + 1).trim();
    if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) throw new Error(`MCP_SQS_CLUSTERS: bad cluster name "${name}" (lowercase letters, digits, -)`);
    if (!requestQueueName.endsWith(".fifo")) throw new Error(`MCP_SQS_CLUSTERS: queue for "${name}" must be a .fifo queue`);
    if (out.some((c) => c.name === name)) throw new Error(`MCP_SQS_CLUSTERS: duplicate cluster "${name}"`);
    out.push({ name, requestQueueName });
  }
  return out;
}

/**
 * MCP_HTTP_CLUSTERS="stg=http://10.10.10.105:30300/mcp" — clusters whose MCP server the agent can
 * reach over the network (a LAN, VPC peering), called over HTTP with the same MCP_AUTH_TOKEN as the
 * local one. No SQS bridge and no AWS identity on that cluster. Malformed fails boot, as above.
 */
export function parseHttpClusters(raw: string | undefined): Array<{ name: string; url: string }> {
  const out: Array<{ name: string; url: string }> = [];
  for (const part of (raw ?? "").split(",").map((s) => s.trim()).filter(Boolean)) {
    const eq = part.indexOf("=");
    if (eq <= 0) throw new Error(`MCP_HTTP_CLUSTERS entry "${part}" is not name=url`);
    const name = part.slice(0, eq).trim();
    const url = part.slice(eq + 1).trim();
    if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) throw new Error(`MCP_HTTP_CLUSTERS: bad cluster name "${name}" (lowercase letters, digits, -)`);
    if (!/^https?:\/\/[^\s/]+/.test(url)) throw new Error(`MCP_HTTP_CLUSTERS: the URL for "${name}" must be http:// or https://`);
    if (out.some((c) => c.name === name)) throw new Error(`MCP_HTTP_CLUSTERS: duplicate cluster "${name}"`);
    out.push({ name, url });
  }
  return out;
}

/**
 * VM_AGENT_TOKENS="vm-web-01=<token>,vm-db-01=<token>" — one bearer token per VM agent (spec
 * 2026-11-04 Part B). The name a token maps to IS that caller's identity. Unset = no VM routes and
 * no VM actions. Malformed fails boot, like the cluster lists above.
 */
export function parseVmTokens(raw: string | undefined): Map<string, string> {
  const out = new Map<string, string>();
  for (const part of (raw ?? "").split(",").map((s) => s.trim()).filter(Boolean)) {
    const eq = part.indexOf("=");
    if (eq <= 0 || eq === part.length - 1) throw new Error(`VM_AGENT_TOKENS entry "${part.slice(0, eq > 0 ? eq : part.length)}=…" is not name=token`);
    const name = part.slice(0, eq).trim();
    if (!/^[a-z0-9][a-z0-9.-]*$/.test(name)) throw new Error(`VM_AGENT_TOKENS: bad VM name "${name}" (lowercase letters, digits, . and -)`);
    if (out.has(name)) throw new Error(`VM_AGENT_TOKENS: duplicate VM "${name}"`);
    out.set(name, part.slice(eq + 1).trim());
  }
  return out;
}

/** A positive integer setting, or `dflt` when unset. Anything else fails boot. */
export function positiveInt(raw: string | undefined, dflt: number, name: string): number {
  const v = (raw ?? "").trim();
  if (!v) return dflt;
  const n = Number(v);
  if (!Number.isSafeInteger(n) || n < 1) throw new Error(`${name} "${v}" is not a positive integer`);
  return n;
}

/** A non-negative integer setting (0 turns its feature off), or `dflt` when unset. */
export function nonNegativeInt(raw: string | undefined, dflt: number, name: string): number {
  const v = (raw ?? "").trim();
  if (!v) return dflt;
  const n = Number(v);
  if (!Number.isSafeInteger(n) || n < 0) throw new Error(`${name} "${v}" is not a non-negative integer`);
  return n;
}

/** DIGEST_TIME as HH:MM (24 h), default 08:00. Malformed fails boot, like the cluster lists. */
export function digestTime(raw: string | undefined): string {
  const v = (raw ?? "").trim() || "08:00";
  const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(v);
  if (!m) throw new Error(`DIGEST_TIME "${v}" is not HH:MM (24 h)`);
  return `${m[1]!.padStart(2, "0")}:${m[2]}`;
}

/** DIGEST_TIMEZONE as an IANA zone the runtime knows, default UTC. Unknown fails boot. */
export function digestTimeZone(raw: string | undefined): string {
  const v = (raw ?? "").trim() || "UTC";
  try {
    new Intl.DateTimeFormat("en", { timeZone: v });
  } catch {
    throw new Error(`DIGEST_TIMEZONE "${v}" is not a time zone (an IANA name, e.g. Asia/Jakarta)`);
  }
  return v;
}

export const config = {
  env,
  port: parseInt(process.env.PORT ?? "3000"),

  slack: {
    botToken: process.env.SLACK_BOT_TOKEN!,
    signingSecret: process.env.SLACK_SIGNING_SECRET!,
    appToken: process.env.SLACK_APP_TOKEN,
    alertChannel: process.env.SLACK_ALERT_CHANNEL,
    oncallUsers: (process.env.SLACK_ONCALL_USERS ?? "").split(",").map((s) => s.trim()).filter(Boolean),
    // who may approve/reject remediations — falls back to oncallUsers; both empty =
    // any user may decide (warned in logs; still a human gate + server-side guardrails)
    approverUsers: (process.env.SLACK_APPROVER_USERS ?? "").split(",").map((s) => s.trim()).filter(Boolean),
    // who may mention the agent or ✅-learn — plus oncallUsers and approverUsers. Empty =
    // anyone in a channel the bot is in (warned at boot)
    allowedUsers: (process.env.SLACK_ALLOWED_USERS ?? "").split(",").map((s) => s.trim()).filter(Boolean),
    // emoji name that triggers learn-from-thread when reacted inside an investigated
    // thread (needs reactions:read + the reaction_added event subscription)
    learnReaction: process.env.SLACK_LEARN_REACTION ?? "white_check_mark",
  },

  // Shared secret required on POST /alert (Authorization: Bearer <token>). The endpoint
  // triggers investigations AND remediation proposals, so an open port is a real trust
  // boundary. Unset = open + a startup warning (backward-compat, same policy as MCP_AUTH_TOKEN).
  // Configure the sender via Alertmanager `http_config.authorization.credentials`.
  alertWebhook: {
    token: process.env.ALERT_WEBHOOK_TOKEN,
  },

  llm: {
    provider: (process.env.LLM_PROVIDER ?? "claude") as
      "claude" | "openai-compatible" | "private-llm" | "router",
    // Output token ceiling for claude + openai-compatible. SQS path's limit lives in llm-worker.
    maxTokens: parseInt(process.env.MAX_TOKENS ?? "8096"),
    // Router failover memory. A backend that just failed is otherwise retried FIRST on the very
    // next request: a light-chain timeout cost 240s, and then cost it again on the following
    // question because nothing remembered. Threshold 2 so one transient error never benches a
    // good backend; cool-off 120s so a recovered one comes back within a couple of questions.
    // Set the threshold to 0 to disable the memory entirely.
    routerFailureThreshold: parseInt(process.env.LLM_ROUTER_FAILURE_THRESHOLD ?? "2"),
    routerCooloffMs: parseInt(process.env.LLM_ROUTER_COOLOFF_SECONDS ?? "120") * 1000,
    // When every HEAVY backend is out of credit or refuses its key, go on to the light backends
    // (router `descend`, 2026-11-24) — "credit" (default) — or never ("never": the old up-only rule).
    // A heavy answer that is merely bad never descends: that is the failure a weak model hides.
    routerDescend: (process.env.LLM_ROUTER_DESCEND ?? "credit").trim().toLowerCase() === "never" ? ("never" as const) : ("credit" as const),
    claude: {
      apiKey: process.env.ANTHROPIC_API_KEY!,
      model: process.env.CLAUDE_MODEL ?? "claude-opus-5-5",
      // Opus 5.5 thinks on every request and there is no way to turn that off — `effort` is the
      // only control, and MAX_TOKENS is a ceiling on thinking PLUS answer. That is the familiar
      // "reasoning model spends its whole budget thinking and returns nothing" failure (see the
      // stop=max_tokens branch in agent/index.ts), now reachable on the Claude path too. Unset
      // means the model's own default (`medium`); turn it down if 8096 starts coming back empty.
      // LLM_EFFORT, not CLAUDE_EFFORT: the Claude Code harness exports CLAUDE_EFFORT into every
      // shell it opens, so that name makes `npm run dev` inherit the operator's editor setting.
      effort: process.env.LLM_EFFORT as "low" | "medium" | "high" | "xhigh" | "max" | undefined,
    },
    openaiCompatible: {
      baseUrl: process.env.OPENAI_COMPATIBLE_BASE_URL,
      apiKey: process.env.OPENAI_COMPATIBLE_API_KEY ?? "none",
      model: process.env.OPENAI_COMPATIBLE_MODEL ?? "gpt-4",
    },
    sqs: {
      region: process.env.AWS_REGION ?? "ap-southeast-1",
      requestQueueName: process.env.SQS_REQUEST_QUEUE_NAME ?? "llm-request.fifo",
      responseQueueName: process.env.SQS_RESPONSE_QUEUE_NAME ?? "llm-response.fifo",
      // must cover the worker's worst case: a reasoning model burning its token budget
      // (~60-90s) PLUS the worker's one automatic 2x-budget retry — 120s lost the race
      // by 23s in testing (worker delivered a good answer the agent had already abandoned)
      timeoutMs: parseInt(process.env.SQS_LLM_TIMEOUT_SECONDS ?? "240") * 1000,
      pollWaitSeconds: parseInt(process.env.SQS_POLL_WAIT_SECONDS ?? "10"),
    },
  },

  // GitOps PR-flow remediation (DESIGN_gitops_pr_remediation.md). When enabled, a Flux
  // HelmRelease-managed workload's remediation opens a PR via the llm-worker's gitops
  // handler over SQS (request queue below; responses share the LLM response queue, routed
  // by requestId). The agent holds NO GitHub credentials — those live in the worker.
  gitops: {
    enabled: process.env.GITOPS_REMEDIATION_ENABLED === "true",
    requestQueueName: process.env.SQS_GITOPS_REQUEST_QUEUE_NAME ?? "gitops-request.fifo",
    timeoutMs: parseInt(process.env.SQS_GITOPS_TIMEOUT_SECONDS ?? "120") * 1000,
  },

  // Post-remediation verification (migrations/006). The check is scheduled in Postgres and
  // claimed by whichever replica polls next, so it survives the pod that approved the action.
  remediation: {
    // how long to wait before asking "did that fix it". 300s beats the old 90s because 90s
    // answered while the rolling update was still converging — a half-restarted workload
    // reads as "not fixed" no matter what the remediation did.
    verifyDelayMs: parseInt(process.env.REMEDIATION_VERIFY_DELAY_SECONDS ?? "300") * 1000,
    // how often to look for due checks. Cheap (one indexed UPDATE) and only bounds how late
    // a verdict lands, so there's no reason to poll faster.
    verifyPollMs: parseInt(process.env.REMEDIATION_VERIFY_POLL_SECONDS ?? "30") * 1000,
  },

  mcp: {
    transport: (process.env.MCP_TRANSPORT ?? "stdio") as "stdio" | "http",
    stdio: {
      command: process.env.MCP_STDIO_COMMAND ?? "node",
      args: (process.env.MCP_STDIO_ARGS ?? "").split(",").map((s) => s.trim()).filter(Boolean),
    },
    http: {
      url: process.env.MCP_HTTP_URL ?? "http://localhost:3001/mcp",
      // Sent as `Authorization: Bearer <token>` when set — must match the server's MCP_AUTH_TOKEN.
      authToken: process.env.MCP_AUTH_TOKEN,
      // Remote clusters reached over the network (parseHttpClusters); the token above serves them too.
      clusters: parseHttpClusters(process.env.MCP_HTTP_CLUSTERS),
    },
    // per-tool-call timeout (seconds) so a hung MCP server / upstream can't stall an investigation
    toolTimeoutMs: parseInt(process.env.MCP_TOOL_TIMEOUT_SECONDS ?? "45") * 1000,
    // SQS bridges to clusters that accept no inbound traffic (spec 2026-10-15-multi-cluster-sqs-bridge-design).
    // The cluster this agent's own HTTP MCP server reads (multi-cluster 2a). Unset with no bridges =
    // single-cluster mode, exactly as before. Validated in agent/cluster's clusterRegistry().
    localCluster: process.env.MCP_LOCAL_CLUSTER || null,
    sqs: {
      clusters: parseSqsClusters(process.env.MCP_SQS_CLUSTERS),
      // dedicated to MCP — never the LLM response queue (tens of tool calls per investigation
      // would keep the LLM dispatcher releasing messages that aren't its own)
      responseQueueName: process.env.MCP_SQS_RESPONSE_QUEUE ?? "devops-mcp-response.fifo",
    },
  },

  // VM agent (spec 2026-11-04 Part B): per-VM tokens, and the alert label that names a VM.
  vm: {
    tokens: parseVmTokens(process.env.VM_AGENT_TOKENS),
    hostLabel: process.env.VM_HOST_LABEL || "hostname",
  },

  // wall-clock budget (seconds) for a single investigation — bounds how long a semaphore slot is held
  investigationTimeoutMs: parseInt(process.env.INVESTIGATION_TIMEOUT_SECONDS ?? "300") * 1000,

  memory: {
    // MEMORY_BACKEND: "inmemory" (default) | "redis"
    backend: (process.env.MEMORY_BACKEND ?? "inmemory") as "inmemory" | "redis",
    redis: {
      host:     process.env.REDIS_HOST     ?? "localhost",
      port:     parseInt(process.env.REDIS_PORT ?? "6379"),
      db:       parseInt(process.env.REDIS_DB   ?? "0"),
      username: process.env.REDIS_USERNAME,
      password: process.env.REDIS_PASSWORD,
      tls:      process.env.REDIS_TLS === "true",
    },
  },

  // Durable incident memory (Postgres). Disabled unless DB_HOST is set —
  // distinct from conversation memory (Redis cache); this is a long-lived record.
  // Investigation traces (agent/trace, migrations/011). On by default whenever a database is.
  trace: {
    enabled: process.env.TRACE_ENABLED !== "false",
    // Baked in by CI (Dockerfile ARG GIT_SHA); "unknown" in dev and for images built before it.
    sha: process.env.GIT_SHA || "unknown",
  },
  incidents: {
    enabled: !!process.env.DB_HOST,
    // Missed-resolved reconciliation (migrations/007). Alertmanager's resolved webhook fires
    // once and is acked before it is processed, so one failure strands an incident as firing
    // AND holds its dedup claim, suppressing the alert's next real firing. This asks
    // Alertmanager instead of waiting for a POST that is never resent.
    reconcile: {
      enabled: process.env.INCIDENT_RECONCILE_ENABLED !== "false",
      // Alertmanager's view of an alert settles only after resolve_timeout (5m) + the route's
      // group_interval (5m). Before that, absence means "not routed yet", not "recovered".
      minAgeSeconds: parseInt(process.env.INCIDENT_RECONCILE_MIN_AGE_SECONDS ?? "600"),
      // The alert must read as cleared on two passes this far apart before anything closes:
      // a single cleared reading is also what an alert flapping through its `for:` window
      // looks like mid-flap.
      confirmSeconds: parseInt(process.env.INCIDENT_RECONCILE_CONFIRM_SECONDS ?? "120"),
      // Per pass — one indexed SELECT plus at most this many single-row UPDATEs.
      batchLimit: parseInt(process.env.INCIDENT_RECONCILE_BATCH ?? "50"),
    },
    db: {
      host: process.env.DB_HOST,
      port: parseInt(process.env.DB_PORT ?? "5432"),
      user: process.env.DB_USERNAME,
      password: process.env.DB_PASSWORD,
      database: process.env.DB_NAME ?? "devops_agent",
      sslMode: process.env.DB_SSL_MODE ?? "disable", // disable | require | verify-full
    },
  },

  // Read-only incident dashboard on its own port. Off unless asked for — the agent must
  // be unchanged for anyone not using it. Behind a shared-password session (see
  // docs/DESIGN_dashboard_auth.md); with DASHBOARD_PASSWORD unset it serves 503 rather
  // than serving incidents anonymously.
  // Host silence (app/host-watch, 2026-11-24): a host whose devops-vm-agent stopped heartbeating for
  // HOST_SILENT_MINUTES (default 5) is announced in the alert channel, with what etcd's quorum looks
  // like from the hosts' own reports; its return is posted in the same thread. Needs Postgres and
  // VM_AGENT_TOKENS. HOST_WATCH_ENABLED=false = off.
  hostWatch: {
    enabled: process.env.HOST_WATCH_ENABLED !== "false",
    silentMinutes: positiveInt(process.env.HOST_SILENT_MINUTES, 5, "HOST_SILENT_MINUTES"),
  },

  // Recurrences (agent/incidents/repeat.ts, 2026-11-24): the same alert on the same subject resolved
  // within REPEAT_WINDOW_HOURS (24; 0 = off) is investigated from that incident's root cause with
  // REPEAT_MAX_ITERATIONS (3) — about half the tokens went to such repeats. It was 5, half of the
  // usual 10, but a fresh run stops on its own at a median 6 LLM calls: measured 2026-11-29/30, all 13
  // recurrences used all 5 and saved 29 % of the tokens and 5 % of the time. 3 is half of what a fresh
  // run really spends — two rounds of tool calls to check the old cause, then the answer.
  repeat: {
    windowHours: nonNegativeInt(process.env.REPEAT_WINDOW_HOURS, 24, "REPEAT_WINDOW_HOURS"),
    maxIterations: positiveInt(process.env.REPEAT_MAX_ITERATIONS, 3, "REPEAT_MAX_ITERATIONS"),
  },

  // C1: the daily health digest (agent/digest) — host headroom and disk forecast from the host history,
  // the last day's investigations, the noisy alerts of the week, what is firing now. Posted once a day
  // at DIGEST_TIME in DIGEST_TIMEZONE (an IANA name) to DIGEST_CHANNEL (default the alert channel).
  // Needs Postgres (the per-day claim is what keeps several replicas to one post). DIGEST_ENABLED=false = off.
  digest: {
    enabled: process.env.DIGEST_ENABLED !== "false",
    channel: process.env.DIGEST_CHANNEL || process.env.SLACK_ALERT_CHANNEL,
    time: digestTime(process.env.DIGEST_TIME),
    timeZone: digestTimeZone(process.env.DIGEST_TIMEZONE),
  },

  // D2: a resolved incident whose ASSESSED severity is in this list gets a postmortem draft without
  // anyone asking (app/commands.ts autoPostmortem). Empty (`POSTMORTEM_AUTO_SEVERITIES=""`) = off.
  postmortem: {
    autoSeverities: (process.env.POSTMORTEM_AUTO_SEVERITIES ?? "critical").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean),
  },

  dashboard: {
    enabled: process.env.DASHBOARD_ENABLED === "true",
    port: dashboardPort(process.env.DASHBOARD_PORT),
    password: process.env.DASHBOARD_PASSWORD,
    // Opt-out, not opt-in: a Secure cookie is dropped in silence over plain HTTP, and the
    // symptom (a login page that keeps reappearing) points nowhere near the cause. Browsers
    // exempt localhost, so a port-forward needs no change — only a plain-HTTP hostname does.
    cookieSecure: process.env.DASHBOARD_COOKIE_SECURE !== "false",
    // Optional, not secret — used only to build the link `@agent postmortem` posts to Slack
    // (docs/superpowers/specs/2026-10-14-postmortem-draft-design.md §6). Unset posts the bare
    // `/incidents/:id/postmortem` path instead. Trailing slashes stripped so the path never
    // doubles one.
    publicUrl: process.env.DASHBOARD_PUBLIC_URL?.replace(/\/+$/, "") || undefined,
    // The Jaeger UI an incident's "Open in Jaeger" links into (TRACING_UI_URL); unset → no link.
    tracingUiUrl: process.env.TRACING_UI_URL?.replace(/\/+$/, "") || null,
  },

  maxConcurrentInvestigations: parseInt(process.env.MAX_CONCURRENT_INVESTIGATIONS ?? "5"),

  // tool-call rounds allowed for plain (non-investigation) mentions before the agent
  // must answer with what it has — the deterministic scope guard for conversation mode.
  // 2 covers the common flows exactly (discover → fetch); a 3rd round only ever fed wandering
  mentionToolRounds: parseInt(process.env.MENTION_TOOL_ROUNDS ?? "2"),
  // tool rounds for a cluster-tour mention (agent/intent wantsTour) — one inventory call covers the
  // overview; the rest are for a drill-down or a Flux CR the model wants to read
  tourToolRounds: parseInt(process.env.TOUR_TOOL_ROUNDS ?? "4"),
  // Mask IPs, emails, AWS ARNs/account ids and hostnames before ANY backend sees a request, and
  // restore them in the response (agent/llm/mask.ts). On unless explicitly "false".
  maskIdentifiers: process.env.LLM_MASK_IDENTIFIERS !== "false",

  // Sub-agent delegation (src/agent/subagent/). Opt-in, and OFF is meant to be today's
  // behaviour byte for byte — the tool is not registered at all, so neither the tools cache
  // block nor the context budget moves. That is what makes ON/OFF a comparison rather than a
  // preference. Depth is fixed at 1: a delegate never gets the tool.
  subagents: {
    enabled: process.env.SUBAGENT_ENABLED === "true",
    // Hypotheses delegated per turn. They run in parallel, so this is also the peak number of
    // concurrent investigations one incident can add — the app's semaphore bounds entry points,
    // not children.
    maxFanout: parseInt(process.env.SUBAGENT_MAX_FANOUT ?? "3"),
    // Finite on purpose: a delegate with a tool budget gets the conversation-mode guards
    // (namespace scope lock, log fan-out) that an alert investigation's Infinity switches off.
    toolRounds: parseInt(process.env.SUBAGENT_TOOL_ROUNDS ?? "3"),
    maxIterations: parseInt(process.env.SUBAGENT_MAX_ITERATIONS ?? "5"),
  },
} as const;
