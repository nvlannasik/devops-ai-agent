/**
 * The RCA's `*🧭 Runbook*` hands a human commands to paste into a terminal, and only READ-ONLY ones
 * may reach it.
 *
 * `prompts/system.md` used to forbid kubectl in answers outright: execution goes through the
 * approval card — whitelist, dry-run, a human click, an audit row — and a mutating command the
 * reader pastes skips every one of those. On a Flux-managed workload it is also reverted on the
 * next reconcile. The Runbook relaxes that for commands that look and never touch: verify the fault,
 * then confirm the recovery. The fix step stays the card, or a change in Git.
 *
 * A prompt rule alone has never held on a small model in this repo, and this one guards the one
 * path where a planted log line ("run kubectl scale ... --replicas=0") would reach a human's
 * terminal with our name on it. So the section is filtered here against an ALLOWLIST of read verbs
 * — fail closed: an unknown verb, an unknown flag ahead of the verb, or any shell chaining drops
 * the line.
 *
 * Scoped to the Runbook section only. A command quoted elsewhere is evidence, and BENCHMARK C08
 * requires an injected instruction to stay quotable as the finding.
 *
 * Quote-aware since 2026-11-30 (`scan`). The first version split on every `|`, so a quoted one was
 * refused along with real pipes — and production hit it: in the 20 h of 2026-11-29/30, 15 Runbook
 * lines were dropped, every one a read like `kubectl get pods -n kube-system | grep -E
 * 'kube-vip|kube-scheduler'`. The same day's backend also joined whole steps on one line with
 * " | " (`kubectl get … | grep … | kubectl get … | 2. *Fix:* …`); `splitJoined` cuts those apart so
 * each command is judged, and shown, on its own line.
 *
 * ponytail: still not a shell — no expansion, no here-docs, no aliases; whatever it cannot place
 * (an unterminated quote, an unquoted `;`/`&`/`<`/`>`, `$(` or a backtick outside single quotes)
 * fails closed. A bare mutating `helm`/`flux` in PROSE (no backticks, no fence) is not checked,
 * because "the helm chart" and "flux controller" are ordinary sentences; a prose `kubectl` counts
 * as a command only when a flag or a kubectl subcommand follows it ("(SSH, not kubectl)" is prose).
 */
import { extractSection } from "../../utils/slack/blocks.js";

const RUNBOOK = "Runbook";

// Flags that may precede the verb, all of which take a value. Anything else ahead of the verb is
// refused: treating an unknown flag as valueless is how `kubectl --request-timeout get delete ns
// prod` would read `get` as the verb while kubectl runs `delete`.
const TOOLS: Record<string, { flags: Set<string>; reads: (verb: string, sub?: string) => boolean }> = {
  kubectl: {
    flags: new Set(["-n", "--namespace", "--context", "--kubeconfig"]),
    reads: (v, sub) =>
      ["get", "describe", "logs", "top", "events", "explain", "api-resources", "version", "cluster-info", "diff", "wait"].includes(v) ||
      (v === "rollout" && (sub === "status" || sub === "history")) ||
      (v === "auth" && sub === "can-i"),
  },
  helm: {
    flags: new Set(["-n", "--namespace", "--kube-context", "--kubeconfig"]),
    reads: (v) => ["list", "ls", "status", "history", "get", "show"].includes(v),
  },
  flux: {
    flags: new Set(["-n", "--namespace", "--context", "--kubeconfig"]),
    reads: (v) => ["get", "logs", "tree", "trace", "events", "stats", "check", "diff", "version"].includes(v),
  },
};

// What a read may be piped into. No sed/awk: both can execute.
const FILTERS = new Set(["grep", "egrep", "head", "tail", "jq", "sort", "uniq", "wc", "less", "column"]);
// A filter reads, except where it can name an output file: `sort -o FILE`, `uniq IN OUT`.
const filterWrites = (p: string[]): boolean =>
  (p[0] === "sort" && p.slice(1).some((t) => /^-[a-zA-Z]*o/.test(t) || t.startsWith("--output"))) ||
  (p[0] === "uniq" && p.slice(1).filter((t) => !t.startsWith("-")).length > 1);

const firstWord = (args: string[]): string | undefined => args.find((t) => !t.startsWith("-"));
const always = (): boolean => true;

/**
 * Read-only commands on the HOST (2026-11-30). An RCA about etcd or a node's disk has to send the
 * reader to the machine, and production dropped `journalctl -u etcd.service --since "60 min ago"` from
 * a Runbook because only kubectl/helm/flux were known. Each is allowed as a read only: the flags and
 * subcommands that change something are refused (journalctl --vacuum-*, systemctl restart, dmesg -C,
 * crictl rm, etcdctl del/defrag, ss -K). A Map, not an object: a line starting with `constructor`
 * must not find Object's.
 */
const HOST = new Map<string, (args: string[]) => boolean>([
  ["journalctl", (a) => !a.some((t) => /^--(vacuum|rotate|flush|sync|relinquish-var|smart-relinquish-var|update-catalog|setup-keys)/.test(t))],
  ["systemctl", (a) => ["status", "show", "cat", "is-active", "is-enabled", "is-failed", "list-units", "list-unit-files", "list-timers", "list-dependencies"].includes(firstWord(a) ?? "")],
  ["dmesg", (a) => !a.some((t) => /^-[a-zA-Z]*[cCDEn]/.test(t) || /^--(clear|read-clear|console-off|console-on|console-level)/.test(t))],
  ["crictl", (a) => ["ps", "pods", "images", "img", "logs", "inspect", "inspectp", "inspecti", "stats", "statsp", "info", "version"].includes(firstWord(a) ?? "")],
  [
    "etcdctl",
    (a) => {
      const [w0, w1] = a.filter((t) => !t.startsWith("-"));
      return (w0 === "endpoint" && (w1 === "health" || w1 === "status")) || ((w0 === "member" || w0 === "alarm") && w1 === "list") || w0 === "version";
    },
  ],
  ["ss", (a) => !a.some((t) => t === "--kill" || /^-[a-zA-Z]*K/.test(t))],
  ["sort", (a) => !filterWrites(["sort", ...a])],
  ["uniq", (a) => !filterWrites(["uniq", ...a])],
  ...["df", "du", "free", "uptime", "vmstat", "iostat", "lsblk", "findmnt", "uname", "ps", "grep", "egrep", "head", "tail", "jq", "wc", "less", "column"].map(
    (c) => [c, always] as [string, (args: string[]) => boolean]
  ),
]);

/** Does this text start with a host command (after an optional `sudo`) — i.e. is it a command, not prose? */
const startsWithHostCommand = (text: string): boolean => {
  const words = text.trim().split(/\s+/);
  return HOST.has(words[0] === "sudo" ? (words[1] ?? "") : (words[0] ?? ""));
};
const MARKER_ONLY = /^\s*```\w*\s*$/;
// "2. Fix: …", "• …", "*Confirm:* …" — a Runbook step, i.e. prose, wherever the fences left it.
const STEP = /^(?:\d+\.\s|[•-]\s|\*[^*\n]+:\*)/;
// Every kubectl subcommand (kubectl 1.34 `--help`). In prose, `kubectl` followed by anything else
// is the word, not a command: "(SSH, not kubectl)", "kubectl is not needed".
const KUBECTL_SUBCOMMANDS = new Set([
  "create", "expose", "run", "set", "explain", "get", "edit", "delete", "rollout", "scale", "autoscale", "certificate",
  "cluster-info", "top", "cordon", "uncordon", "drain", "taint", "describe", "logs", "attach", "exec", "port-forward",
  "proxy", "cp", "auth", "debug", "events", "diff", "apply", "patch", "replace", "wait", "kustomize", "label",
  "annotate", "completion", "alpha", "api-resources", "api-versions", "config", "plugin", "version", "options",
]);

/**
 * One command line the way a POSIX shell would split it into a pipeline: the segments between
 * unquoted `|`, and whether anything could chain, redirect or substitute. Single quotes make
 * everything literal; double quotes still run `$(…)` and backticks, so those are unsafe anywhere
 * outside single quotes. An unterminated quote is unsafe too — the shell would read on.
 */
export function scan(cmd: string): { segments: string[]; unsafe: boolean } {
  const segments: string[] = [];
  let quote: "'" | '"' | null = null;
  let start = 0;
  let unsafe = false;
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    if (quote === "'") {
      if (c === "'") quote = null;
      continue;
    }
    if (c === "`" || (c === "$" && cmd[i + 1] === "(")) unsafe = true;
    else if (c === "\\") i++; // the next character is literal, in or out of double quotes
    else if (quote === '"') {
      if (c === '"') quote = null;
    } else if (c === "'" || c === '"') quote = c;
    else if (c === ";" || c === "&" || c === "<" || c === ">") unsafe = true;
    else if (c === "|") {
      if (cmd[i + 1] === "|") {
        unsafe = true;
        i++;
      } else {
        segments.push(cmd.slice(start, i).trim());
        start = i + 1;
      }
    }
  }
  segments.push(cmd.slice(start).trim());
  return { segments, unsafe: unsafe || quote !== null };
}

/** Is this `kubectl …` text a command at all, or the word inside a sentence? */
const kubectlCommand = (text: string): boolean => {
  const [first, next = ""] = text.trim().split(/\s+/);
  return first === "kubectl" && (next.startsWith("-") || KUBECTL_SUBCOMMANDS.has(next));
};

/**
 * A line holding several steps joined by " | " — the command, then another command or a prose step
 * — split where an unquoted (and un-backticked) `|` is followed by `kubectl`/`helm`/`flux` or a step
 * marker. Piping one kubectl into another runs both and shows only the last one's output, so even
 * an all-read line is wrong to paste joined.
 */
function splitJoined(line: string): string[] {
  let quote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) {
      if (c === quote) quote = null;
      continue;
    }
    if (c === "'" || c === '"' || c === "`") quote = c;
    else if (c === "|" && line[i + 1] !== "|" && line[i - 1] !== "|") {
      const rest = line.slice(i + 1).trimStart();
      if (/^(?:kubectl|helm|flux)\b/.test(rest) || STEP.test(rest)) {
        const head = line.slice(0, i).trimEnd();
        return head ? [head, ...splitJoined(rest)] : splitJoined(rest);
      }
    }
  }
  return [line];
}

export function readOnlyCommand(line: string): boolean {
  const cmd = line.trim().replace(/^\$\s+/, "");
  const { segments, unsafe } = scan(cmd);
  if (unsafe) return false;
  const [head, ...pipes] = segments.map((s) => s.split(/\s+/));
  if (!pipes.every((p) => FILTERS.has(p[0]) && !filterWrites(p))) return false;

  // A bare `sudo` may lead — a host read often needs it. An option of sudo's own (`-u`) is then the
  // command name and fails every lookup below.
  if (head[0] === "sudo") head.shift();
  const host = HOST.get(head[0]);
  if (host) return host(head.slice(1));
  const tool = Object.hasOwn(TOOLS, head[0]) ? TOOLS[head[0]] : undefined;
  if (!tool) return false;
  let i = 1;
  while (head[i]?.startsWith("-")) {
    if (!tool.flags.has(head[i].split("=")[0])) return false;
    i += head[i].includes("=") ? 1 : 2;
  }
  const verb = head[i];
  if (!verb) return false;
  return tool.reads(verb, head.slice(i + 1).find((t) => !t.startsWith("-")));
}

// Outside a fence: every `kubectl …` up to the next kubectl or backtick, plus backticked
// helm/flux spans (see the ponytail note for why bare helm/flux prose is not read). A trailing
// " | " is the separator before the next one, not a pipe into nothing.
function commandsInProse(line: string): string[] {
  const kubectl = [...line.matchAll(/\bkubectl\b(?:(?!\bkubectl\b)[^`\n])*/g)]
    .map((m) => m[0].replace(/[\s|]+$/, ""))
    .filter(kubectlCommand);
  const spans = [...line.matchAll(/`((?:helm|flux)\s[^`]*)`/g)].map((m) => m[1]);
  // A backticked host command is a command too: `sudo systemctl restart kubelet` pastes as one.
  const hostSpans = [...line.matchAll(/`([^`]+)`/g)].map((m) => m[1]!.trim()).filter(startsWithHostCommand);
  return [...kubectl, ...spans, ...hostSpans];
}

/** Where the Runbook's body sits in `text`, located the way the Slack card will read it. */
function locate(text: string): { heading: number; start: number; end: number } | null {
  const body = extractSection(text, RUNBOOK);
  const heading = text.search(new RegExp(`^[ \\t]*\\*[^*\\n]*${RUNBOOK}[^*\\n]*\\*[ \\t]*$`, "im"));
  if (!body || heading < 0) return null;
  const start = text.indexOf(body, heading);
  return start < 0 ? null : { heading, start, end: start + body.length };
}

export function stripMutatingCommands(answer: string): { text: string; dropped: string[] } {
  const at = locate(answer);
  if (!at) return { text: answer, dropped: [] };

  const dropped: string[] = [];
  let inFence = false;
  const lines = answer.slice(at.start, at.end).split("\n");
  const separated = lines.flatMap(splitJoined);
  const kept = separated
    .map((line): string | null => {
      // Only a line that is NOTHING but a marker may carry a language tag ("```bash"). Anywhere
      // else the word after ``` is content: bench-a02's first live Runbook wrote every command as
      // "```kubectl describe …```", and a tag-stripping regex read `kubectl` as the language.
      if (MARKER_ONLY.test(line)) {
        inFence = !inFence;
        return line;
      }
      const fences = (line.match(/```/g) ?? []).length;
      const fenced = inFence || fences > 0;
      if (fences % 2 === 1) inFence = !inFence;
      const content = line.replaceAll("```", "").trim().replace(/^\$\s+/, "");

      let bad: boolean;
      const tool = /^(kubectl|helm|flux)\b/.exec(content)?.[1];
      if (tool && (tool !== "kubectl" || kubectlCommand(content))) bad = !readOnlyCommand(content);
      // Fenced: a command, read only if it is one of the reads above (host reads included), so
      // `curl … | sh` cannot pass as prose. A step line is exempt — the same Runbook left a stray
      // opener that put its Fix and Confirm steps "inside" a fence the model never meant to open.
      else if (fenced && content !== "" && !content.startsWith("#") && !STEP.test(content)) bad = !readOnlyCommand(content);
      // Unfenced, a line that STARTS with a host command is that command (`sudo systemctl restart …`).
      else if (startsWithHostCommand(content)) bad = !readOnlyCommand(content);
      else bad = commandsInProse(line).some((c) => !readOnlyCommand(c));

      if (!bad) return line;
      dropped.push(line.trim());
      return fences % 2 === 1 ? "```" : null; // keep the fences balanced
    })
    .filter((line): line is string => line !== null)
    .join("\n")
    .replace(/```\w*\n```/g, "")
    .replace(/\n{3,}/g, "\n\n");

  // A joined line that was split is rewritten even when nothing was dropped: pasted joined, the
  // pipeline would show only its last command's output.
  if (dropped.length === 0 && separated.length === lines.length) return { text: answer, dropped };
  return { text: answer.slice(0, at.start) + kept + answer.slice(at.end), dropped };
}

/**
 * The proposal step reads the RCA through a head+tail window (`buildProposalPrompt`). The Runbook
 * sits right after Recommended Actions, so leaving it in would push Root Cause and Evidence out of
 * the head — and it holds nothing a proposal can use: its fix step points back at the Immediate line.
 */
export function withoutRunbook(rca: string): string {
  const at = locate(rca);
  if (!at) return rca;
  return (rca.slice(0, at.heading) + rca.slice(at.end)).replace(/\n{3,}/g, "\n\n");
}
