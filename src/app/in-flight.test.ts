import { test } from "node:test";
import { InFlightRegistry, ResumeQueue } from "../agent/inflight/index.js";
import { fakeRedis } from "../agent/inflight/fake-redis.test.js";
import assert from "node:assert/strict";
import { InFlightWork, SlackApp } from "./index.js";

// Live, 2026-09-29 07:00:44: a rollout sent SIGTERM while "unused resources for mongodb" was
// running; the process closed MCP and exited, and the user heard nothing until they typed "try
// again" 13 minutes later. Shutdown now waits for tracked work, and reports what never finished.

const never = () => new Promise<void>(() => {});
const after = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

test("nothing in flight drains at once", async () => {
  const w = new InFlightWork<string>();
  const t0 = Date.now();
  assert.deepEqual(await w.drain(5_000), []);
  assert.ok(Date.now() - t0 < 100);
});

test("work that finishes inside the budget is not reported; work still running is", async () => {
  const w = new InFlightWork<string>();
  void w.track("fast", after(10));
  void w.track("stuck", never());
  assert.deepEqual(await w.drain(80), ["stuck"]);
});

test("a turn that failed is finished, not in flight", async () => {
  const w = new InFlightWork<string>();
  w.track("failed", Promise.reject(new Error("boom"))).catch(() => {});
  assert.deepEqual(await w.drain(50), []);
});

test("drain returns as soon as everything settles, not at the end of the budget", async () => {
  const w = new InFlightWork<string>();
  void w.track("a", after(20));
  void w.track("b", after(30));
  const t0 = Date.now();
  assert.deepEqual(await w.drain(5_000), []);
  assert.ok(Date.now() - t0 < 1_000, `waited ${Date.now() - t0}ms`);
});

test("track hands the caller its own promise back", async () => {
  const w = new InFlightWork<string>();
  assert.equal(await w.track("x", Promise.resolve(42)), 42);
});

// The half that talks to Slack, driven through the prototype with a stub client — the class
// itself connects to Slack in its constructor.
const drainWith = async (track: (w: InFlightWork<any>) => void, redis: ReturnType<typeof fakeRedis> | null = null) => {
  const posted: Array<{ channel: string; thread_ts: string; text: string }> = [];
  const inFlight = new InFlightWork<any>();
  track(inFlight);
  const self = {
    inFlight,
    unstored: new Map([["222.2", { key: "k" }]]),
    inflight: new InFlightRegistry(() => redis),
    resume: new ResumeQueue(() => redis),
    app: { client: { chat: { postMessage: async (m: any) => void posted.push(m) } } },
  };
  await (SlackApp.prototype as any).drain.call(self, 50);
  // Not enumerable, so `deepEqual(posted, [])` still compares only what was posted.
  return Object.defineProperty(posted, "self", { value: self, enumerable: false }) as typeof posted & { self: typeof self };
};

test("every thread left waiting is told, once, in words that fit what it was waiting for", async () => {
  const posted = await drainWith((w) => {
    void w.track({ channel: "C1", threadTs: "111.1", kind: "mention" }, never());
    void w.track({ channel: "C1", threadTs: "111.1", kind: "mention" }, never()); // queued behind it
    void w.track({ channel: "C1", threadTs: "222.2", kind: "alert" }, never());
  });
  assert.equal(posted.length, 2, "one notice per thread");
  assert.match(posted.find((m) => m.thread_ts === "111.1")!.text, /Mention me again/);
  assert.match(posted.find((m) => m.thread_ts === "222.2")!.text, /no RCA was posted/);
});

test("a shutdown with everything finished posts nothing", async () => {
  assert.deepEqual(await drainWith((w) => void w.track({ channel: "C1", threadTs: "1.1", kind: "alert" }, after(5))), []);
});

// 2026-11-30: an alert cut by the shutdown is kept for the next pod, and its in-flight entry goes
// with the old pod — left to its TTL, a re-fire would join a thread nobody answers.
const JOB = {
  channel: "C1", threadTs: "222.2", issueText: "alert text", labels: { alertname: "A", namespace: "ns" }, delegation: "",
  alertSeverity: "critical", changeScope: { alertAt: "2026-11-30T02:50:00.000Z", subjects: [], serviceSubjects: [] },
  running: { key: "k" }, cutAt: 0,
};

test("an alert cut by the shutdown is kept for the next pod, and the thread is told it will be picked up", async () => {
  const redis = fakeRedis();
  await new InFlightRegistry(() => redis).publish("222.2", { key: "k" });
  const posted = await drainWith((w) => void w.track({ channel: "C1", threadTs: "222.2", kind: "alert", resume: JOB }, never()), redis);
  assert.equal(posted.length, 1);
  assert.match(posted[0]!.text, /pick it up again in this thread/);
  const [kept] = await new ResumeQueue(() => redis).claim();
  assert.equal(kept?.threadTs, "222.2");
  assert.ok(kept!.cutAt > 0, "stamped when it was cut");
  assert.deepEqual(await new InFlightRegistry(() => redis).remote(), new Map(), "its in-flight entry is gone");
  assert.equal(posted.self.unstored.has("222.2"), false);
});

test("without Redis nothing is kept, and the thread gets the mention-me notice", async () => {
  const posted = await drainWith((w) => void w.track({ channel: "C1", threadTs: "222.2", kind: "alert", resume: JOB }, never()));
  assert.match(posted[0]!.text, /Mention me in this thread to investigate it again/);
});
