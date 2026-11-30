import { test } from "node:test";
import assert from "node:assert/strict";
import { AlertFlow, incidentKey } from "./alerts.js";
import { InFlightRegistry, ResumeQueue, type ResumeJob } from "../agent/inflight/index.js";
import { fakeRedis } from "../agent/inflight/fake-redis.test.js";

// Production 2026-11-29/30: the control plane's static pods were ONE Alertmanager group
// (KubernetesPodCrashLooping, kube-system, dev). It resolved and fired again faster than an
// investigation took, and 18 of 33 investigations started while one for the same group was still
// running — continueOpen and reopenFlap read stored incidents, and the running one was not stored.

const LABELS = { alertname: "KubernetesPodCrashLooping", namespace: "kube-system", cluster: "dev" };
const viaAlerts = (fake: object) => Object.assign(Object.create(AlertFlow.prototype), fake, { host: fake });
const firing = (...pods: string[]) => pods.map((pod) => ({ status: "firing", labels: { ...LABELS, pod }, annotations: {} }));
const amWith = (...active: Array<Record<string, string>>) =>
  JSON.stringify({ groups: active.map((labels) => ({ groupLabels: { alertname: labels.alertname }, alerts: [{ name: labels.alertname, status: "active", labels }] })) });

const harness = (redis: ReturnType<typeof fakeRedis> | null = null) => {
  const posted: any[] = [];
  const self: any = {
    unstored: new Map<string, any>(),
    inflight: new InFlightRegistry(() => redis),
    resume: new ResumeQueue(() => redis),
    dedup: { cleared: [] as unknown[], clear: async (l: unknown) => void self.dedup.cleared.push(l) },
    stopping: false,
    agent: { am: amWith(), clusterTool: async (_c: unknown, name: string) => (name === "alertmanager_get_alerts" ? self.agent.am : "") },
    app: { client: { chat: { postMessage: async (m: any) => void posted.push(m) } } },
  };
  return { self, posted, flow: viaAlerts(self) as AlertFlow };
};

test("a re-fire while the group's investigation runs joins that thread, and a held resolve no longer applies", async () => {
  const h = harness();
  h.self.unstored.set("111.1", { key: incidentKey(LABELS), channel: "C1", resolved: [{ endsAt: "x" }] });
  assert.equal(await h.flow.joinRunning(LABELS, firing("kube-vip-master2-vm", "kube-scheduler-master3-vm") as never, LABELS.alertname), true);
  assert.equal(h.posted.length, 1);
  assert.equal(h.posted[0].thread_ts, "111.1");
  assert.match(h.posted[0].text, /Fired again while this investigation is still running\* — KubernetesPodCrashLooping — firing now: `kube-vip-master2-vm`, `kube-scheduler-master3-vm`/);
  assert.match(h.posted[0].text, /no longer applies/);
  assert.equal(h.self.unstored.get("111.1").resolved, undefined, "the incident must not close on store");
});

test("a running investigation on another replica is joined through Redis", async () => {
  const redis = fakeRedis();
  await new InFlightRegistry(() => redis).publish("222.2", { key: incidentKey(LABELS), channel: "C9" });
  const h = harness(redis);
  assert.equal(await h.flow.joinRunning(LABELS, firing("kube-vip-master1-raspi") as never, LABELS.alertname), true);
  assert.deepEqual([h.posted[0].channel, h.posted[0].thread_ts], ["C9", "222.2"]);
});

test("nothing running for this group — or only another cluster's — takes the normal path", async () => {
  const h = harness();
  assert.equal(await h.flow.joinRunning(LABELS, firing("x") as never, LABELS.alertname), false);
  h.self.unstored.set("333.3", { key: incidentKey({ ...LABELS, cluster: "stg" }), channel: "C1" });
  assert.equal(await h.flow.joinRunning(LABELS, firing("x") as never, LABELS.alertname), false);
  assert.equal(h.posted.length, 0);
});

// The investigating replica closes a mid-run resolve on store — unless the group fires again.
test("a resolve held mid-investigation closes on store only if Alertmanager agrees the group is quiet", async () => {
  const h = harness();
  h.self.unstored.set("111.1", { key: incidentKey(LABELS), resolved: [{ labels: LABELS, endsAt: "2026-11-30T03:00:00Z" }] });
  h.self.agent.resolveIncident = async () => ({ channel: "C1", threadTs: "111.1" });
  h.self.postResolved = (AlertFlow.prototype as any).postResolved;
  h.self.agent.am = amWith(LABELS);
  await h.flow.closeIfResolvedEarly("111.1", LABELS);
  assert.equal(h.posted.length, 0, "firing again: left open");
  h.self.agent.am = amWith({ ...LABELS, cluster: "stg" });
  await h.flow.closeIfResolvedEarly("111.1", LABELS);
  assert.equal(h.posted.length, 1, "only another cluster's alert is active: closed");
  assert.match(h.posted[0].text, /Alert resolved/);
});

test("Alertmanager unreadable: the held resolve is the last word, as before", async () => {
  const h = harness();
  h.self.unstored.set("111.1", { key: incidentKey(LABELS), resolved: [{ labels: LABELS }] });
  h.self.agent.resolveIncident = async () => ({ channel: "C1", threadTs: "111.1" });
  h.self.agent.clusterTool = async () => { throw new Error("mcp down"); };
  h.self.postResolved = (AlertFlow.prototype as any).postResolved;
  await h.flow.closeIfResolvedEarly("111.1", LABELS);
  assert.equal(h.posted.length, 1);
});

// A shutdown's cut investigations, picked up by the next pod.
const JOB: ResumeJob = {
  channel: "C1", threadTs: "444.4", issueText: "alert text", labels: LABELS, delegation: "", alertSeverity: "critical",
  changeScope: { alertAt: "2026-11-30T02:50:00.000Z", subjects: [], serviceSubjects: [] }, noticeTs: "444.5",
  running: { key: incidentKey(LABELS), channel: "C1" }, cutAt: Date.now() - 120_000,
};

test("a cut investigation whose alert still fires runs again in its own thread", async () => {
  const redis = fakeRedis();
  await new ResumeQueue(() => redis).save(JOB);
  const h = harness(redis);
  const launched: ResumeJob[] = [];
  (h.flow as any).launch = async (j: ResumeJob) => void launched.push(j);
  h.self.agent.am = amWith(LABELS);
  await h.flow.resumeInterrupted();
  assert.deepEqual(launched.map((j) => j.threadTs), ["444.4"]);
  assert.equal(h.posted.length, 1);
  assert.equal(h.posted[0].thread_ts, "444.4");
  assert.match(h.posted[0].text, /Picking this investigation up again/);
  await h.flow.resumeInterrupted();
  assert.equal(launched.length, 1, "claimed once");
});

test("a cut investigation whose alert resolved meanwhile is closed with a line, its claim released", async () => {
  const redis = fakeRedis();
  await new ResumeQueue(() => redis).save(JOB);
  const h = harness(redis);
  const launched: ResumeJob[] = [];
  (h.flow as any).launch = async (j: ResumeJob) => void launched.push(j);
  await h.flow.resumeInterrupted();
  assert.equal(launched.length, 0);
  assert.match(h.posted[0].text, /Resolved while I was restarting/);
  assert.deepEqual(h.self.dedup.cleared, [LABELS]);
});

test("a pod that is itself shutting down picks nothing up", async () => {
  const redis = fakeRedis();
  await new ResumeQueue(() => redis).save(JOB);
  const h = harness(redis);
  h.self.stopping = true;
  (h.flow as any).launch = async () => assert.fail("must not launch");
  await h.flow.resumeInterrupted();
  assert.equal((await new ResumeQueue(() => redis).claim()).length, 1, "left for the next pod");
});
