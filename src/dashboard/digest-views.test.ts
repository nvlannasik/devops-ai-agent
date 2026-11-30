import { test } from "node:test";
import assert from "node:assert/strict";
import { digestHtml, digestsPage, parseDigest } from "./digest-views.js";
import { matchRoute } from "./server.js";

const TEXT = [
  "*🩺 Daily health — 2026-11-24*",
  "2 of 6 hosts need a look · nothing firing",
  "",
  "*🖥️ Hosts* _(lowest available in 24 h)_",
  "• ⚠️ `worker1-raspi` — low 2033Mi of 3784Mi · disk 81%, full in ~13.1 d",
  "    ↳ root disk full in ~13.1 days at -209Mi/day",
  "• `master2-vm` — low 516Mi, last heard <!date^1795223038^{date_short_pretty} {time}|2026-11-20 21:29 UTC>",
  "<script>alert(1)</script>",
].join("\n");

test("parseDigest: the title line goes, the summary is kept apart, a whole-bold line is a section heading with its note", () => {
  const d = parseDigest(TEXT);
  assert.equal(d.title, "🩺 Daily health — 2026-11-24");
  assert.equal(d.summary, "2 of 6 hosts need a look · nothing firing");
  assert.doesNotMatch(d.body, /Daily health/, "the card names the day; the title line is not repeated");
  assert.match(d.body, /<section class="digest-sec"><h3 class="digest-head"><span>🖥️ Hosts<\/span> <span class="digest-note">lowest available in 24 h<\/span><\/h3>/);
});

test("parseDigest: a bullet is a row, a ⚠️ row takes the warning tone, a ↳ line hangs under its row, date tokens read as their fallback", () => {
  const { body } = parseDigest(TEXT);
  assert.match(
    body,
    /<li data-tone="warning"><p class="digest-line">⚠️ <code translate="no">worker1-raspi<\/code> — low 2033Mi of 3784Mi <span class="digest-sep">·<\/span> disk 81%, full in ~13\.1 d<\/p><p class="digest-sub">↳ root disk full in ~13\.1 days at -209Mi\/day<\/p><\/li>/
  );
  assert.match(body, /<li><p class="digest-line"><code translate="no">master2-vm<\/code> — low 516Mi, last heard 2026-11-20 21:29 UTC<\/p><\/li>/);
});

test("parseDigest: everything is escaped before any markup is made", () => {
  const { body } = parseDigest(TEXT);
  assert.doesNotMatch(body, /<script>/);
  assert.match(body, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
});

test("digestHtml keeps the summary first, then the sections", () => {
  assert.match(digestHtml(TEXT), /^<p class="digest-gist">2 of 6 hosts need a look <span class="digest-sep">·<\/span> nothing firing<\/p><section/);
});

test("digestsPage: one card per day, newest first and open; the head names the day and carries the verdict", () => {
  const page = digestsPage([{ day: "2026-11-24", text: TEXT }, { day: "2026-11-23", text: "*x*" }]);
  assert.ok(page.indexOf('id="digest-2026-11-24"') < page.indexOf('id="digest-2026-11-23"'));
  assert.match(page, /<details class="card flush digest-day" id="digest-2026-11-24" open>/);
  assert.match(page, /<details class="card flush digest-day" id="digest-2026-11-23">/, "older days fold");
  assert.match(page, /<summary><h2 class="card-title"><time datetime="2026-11-24">Tue 24 Nov 2026<\/time><\/h2><span class="digest-gist">2 of 6 hosts need a look/);
  assert.match(page, /<h1>Daily digests<\/h1>/);
  assert.match(page, /2 days ·/);
  assert.match(page, /aria-current="page"[^>]*>[\s\S]*?Daily digests|href="\/digests"[^>]*aria-current="page"/);
  assert.match(digestsPage([]), /No digest yet\./);
  assert.deepEqual(matchRoute("/digests"), { kind: "digests" });
});
