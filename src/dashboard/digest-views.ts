// --- /digests: the daily health digests that were posted (agent/digest, migrations/026) ---
// Slack is not an archive: the digest is a message in a busy channel, gone from view in a day. This
// renders what was posted, newest first, from the text the agent stored with the claim.
//
// Typography pass, 2026-11-30. The first version poured the mrkdwn into a flush card as bare <p> and
// <ul>: no inset (a flush card has none — it is made for tables), the browser's own margins, section
// titles the size of their bullets, and a first line repeating the date the card already showed. The
// text is still the posted text; what changed is the structure it is read into: the title line goes
// (the card names the day), the summary line moves into the card's head where a folded day still
// shows it, a whole-bold line is a section heading, a bullet is a row, a ↳ line hangs under its row,
// and a ⚠️ row wears the warning spine the tables use.

import { esc, fmtInt } from "./html.js";
import { ICON, empty } from "./parts.js";
import { layout } from "./layout.js";

/**
 * One line of the digest's Slack mrkdwn as inline HTML — `*bold*`, `_italic_`, `` `code` `` and the
 * ` · ` separators. Escaped FIRST, so nothing in the text can become markup the patterns did not make.
 */
function inline(s: string): string {
  return esc(s)
    .replace(/`([^`]+)`/g, '<code translate="no">$1</code>')
    .replace(/(^|[\s(])\*([^*\n]+)\*(?=$|[\s).,:;])/g, "$1<strong>$2</strong>")
    .replace(/(^|[\s(])_([^_\n]+)_(?=$|[\s).,:;])/g, "$1<em>$2</em>")
    .replace(/ · /g, ' <span class="digest-sep">·</span> ');
}

// `*🖥️ Hosts* _(lowest available in 24 h · …)_` — a section heading and its note.
const SECTION = /^\*([^*\n]+)\*(?:\s+_\((.+)\)_)?$/;
const WARN = /^⚠️\s*/;

/** The digest split the way it reads: its title line, its one-line summary, then sections. */
export function parseDigest(text: string): { title: string | null; summary: string | null; body: string } {
  // `<!date^<epoch>^<format>|<fallback>>` → its fallback, before escaping eats the angle brackets.
  const lines = text.replace(/<!date\^\d+\^[^|>]*\|([^>]*)>/g, "$1").split("\n");
  let i = 0;
  const skipBlank = () => {
    while (i < lines.length && !lines[i]!.trim()) i++;
  };
  skipBlank();
  // The first whole-bold line is the digest's title ("🩺 Daily health — <day>") when a plain line
  // follows it; that plain line is the summary.
  let title: string | null = null;
  let summary: string | null = null;
  const first = lines[i]?.trim() ?? "";
  const titleMatch = SECTION.exec(first);
  if (titleMatch && !titleMatch[2]) {
    const next = lines[i + 1]?.trim() ?? "";
    if (next && !SECTION.test(next) && !next.startsWith("• ") && !next.startsWith("↳ ")) {
      title = titleMatch[1]!;
      summary = next;
      i += 2;
    }
  }

  const out: string[] = [];
  let section: string[] | null = null;
  let items: string[] = [];
  const flushItems = () => {
    if (items.length && section) section.push(`<ul class="digest-list">${items.join("")}</ul>`);
    else if (items.length) out.push(`<ul class="digest-list">${items.join("")}</ul>`);
    items = [];
  };
  const closeSection = () => {
    flushItems();
    if (section) out.push(`<section class="digest-sec">${section.join("")}</section>`);
    section = null;
  };
  for (; i < lines.length; i++) {
    const t = lines[i]!.trim();
    if (!t) continue;
    const head = SECTION.exec(t);
    if (head) {
      closeSection();
      const note = head[2] ? ` <span class="digest-note">${inline(head[2])}</span>` : "";
      section = [`<h3 class="digest-head"><span>${inline(head[1]!)}</span>${note}</h3>`];
    } else if (t.startsWith("• ")) {
      const line = t.slice(2);
      const tone = WARN.test(line) ? ' data-tone="warning"' : "";
      items.push(`<li${tone}><p class="digest-line">${inline(line)}</p></li>`);
    } else if (t.startsWith("↳ ")) {
      const sub = `<p class="digest-sub">↳ ${inline(t.slice(2))}</p>`;
      const last = items.pop() ?? "<li></li>";
      items.push(last.replace(/<\/li>$/, `${sub}</li>`));
    } else {
      flushItems();
      (section ?? out).push(`<p class="digest-text">${inline(t)}</p>`);
    }
  }
  closeSection();
  return { title, summary, body: out.join("") };
}

/** Kept for the callers that want the whole text as one block (the summary first). */
export function digestHtml(text: string): string {
  const d = parseDigest(text);
  return `${d.summary ? `<p class="digest-gist">${inline(d.summary)}</p>` : ""}${d.body}`;
}

// "2026-11-30" → "Mon 30 Nov 2026". The day is a calendar date, so it is read in UTC: in the
// reader's zone the previous evening would be a different day.
const DAY = new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
const dayTitle = (day: string): string => {
  const t = Date.parse(`${day}T00:00:00Z`);
  return Number.isFinite(t) ? DAY.format(t).replace(",", "") : day;
};

/** One posted day: a card whose head carries the date and the summary, so a folded day still says
 *  how it went. Only the newest is open — the page is an archive, read newest first. */
function digestCard(row: { day: string; text: string }, open: boolean): string {
  const d = parseDigest(row.text);
  // A <summary> holds phrasing and heading content only, so the title and the summary line are its
  // direct children (laid out by a grid), never wrapped in a block.
  const gist = d.summary ? `<span class="digest-gist">${inline(d.summary)}</span>` : "";
  return `<details class="card flush digest-day" id="digest-${esc(row.day)}"${open ? " open" : ""}>
    <summary><h2 class="card-title"><time datetime="${esc(row.day)}">${esc(dayTitle(row.day))}</time></h2>${gist}</summary>
    <div class="digest">${d.body}</div>
  </details>`;
}

export function digestsPage(rows: Array<{ day: string; text: string }>, openIncidents?: number): string {
  const list = rows.length
    ? rows.map((r, i) => digestCard(r, i === 0)).join("")
    : empty("No digest yet.", "The first one is posted to the alert channel at DIGEST_TIME (08:00 Asia/Jakarta on dev); @agent digest shows today's in Slack.", ICON.repeat);
  return layout(
    "Daily digests",
    `<div class="doc">
       <p class="eyebrow">Monitor</p>
       <h1>Daily digests</h1>
       <p class="meta">${rows.length ? `${esc(fmtInt(rows.length))} day${rows.length === 1 ? "" : "s"} · ` : ""}what the agent posted each morning, newest
         first: hosts, control plane, what was firing, GitOps, the last day's investigations and the noisy alerts. Built from data, no model.</p>
     </div>
     ${list}`,
    { current: "/digests", openIncidents }
  );
}
