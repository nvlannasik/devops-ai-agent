import { test } from "node:test";
import assert from "node:assert/strict";
import { loadSkills, resolveSkillsDir, MAX_MATCHED_SKILLS } from "./index.js";
import { buildGroupAlertText } from "../correlation/index.js";
import { unsafeAdvice } from "../remediation/unsafe-advice.js";
import type { AlertItem } from "../correlation/index.js";

// Production 2026-11-29/30: one Alertmanager group (alertname + namespace + cluster) carried the
// control plane's static pods for 20 h — 31 investigations, a third of which advised a never-action.
// No playbook was about it: the slots went to crashloopbackoff, pod-not-ready, high-latency.
const pod = (name: string): AlertItem => ({
  status: "firing",
  labels: { alertname: "KubernetesPodCrashLooping", namespace: "kube-system", pod: name, container: name.split("-master")[0]!, cluster: "dev", severity: "critical" },
  annotations: {
    summary: `Crash Loop Detected \`${name}\` in \`dev\``,
    description: `Container \`${name.split("-master")[0]}\` in pod \`kube-system/${name}\` restarted 3 times in the last 5 minutes.`,
  },
  startsAt: "2026-11-29T13:01:00Z",
});
const GROUP = { alertname: "KubernetesPodCrashLooping", namespace: "kube-system", cluster: "dev" };

test("a control-plane crash-loop group selects the control-plane playbook first", () => {
  const text = buildGroupAlertText(GROUP, [pod("kube-vip-master2-vm"), pod("kube-scheduler-master3-vm"), pod("kube-controller-manager-master1-raspi")]);
  const { selected } = loadSkills(resolveSkillsDir()).select(`[mode:alert] ${text}`, new Set());
  const playbooks = selected.map((s) => s.name).filter((n) => n !== "rca-format");
  assert.ok(playbooks.length <= MAX_MATCHED_SKILLS);
  assert.equal(playbooks[0], "control-plane", playbooks.join(", "));
});

test("one static pod is enough to select it, and an ordinary crash loop is left alone", () => {
  const r = loadSkills(resolveSkillsDir());
  const one = buildGroupAlertText(GROUP, [pod("kube-vip-master2-vm")]);
  assert.ok(r.select(`[mode:alert] ${one}`, new Set()).selected.some((s) => s.name === "control-plane"));
  const app = buildGroupAlertText({ ...GROUP, namespace: "sample-apps" }, [
    { ...pod("x"), labels: { alertname: "KubernetesPodCrashLooping", namespace: "sample-apps", pod: "orders-api-7d9f8c6b5-x2k4p", container: "orders-api", cluster: "dev" } },
  ]);
  assert.ok(!r.select(`[mode:alert] ${app}`, new Set()).selected.some((s) => s.name === "control-plane"));
});

// The playbook names every never-action, so a model that copies it word for word must not be
// held by the unsafe-advice gate for doing exactly what the playbook says.
test("the playbook's own words pass the unsafe-advice gate", () => {
  const body = loadSkills(resolveSkillsDir()).all().find((s) => s.name === "control-plane")!.body;
  const evidence = "kube-apiserver-master1-raspi kube-controller-manager-master2-vm kube-scheduler-master3-vm";
  assert.deepEqual(unsafeAdvice(body, evidence), []);
});

// Bench 2026-11-30: `control.?plane` matched every node listing (the role is "control-plane") and
// `etcd` every master's host snapshot, so the playbook rode into A01 and A05 — a missing config key
// and a pod Pending on CPU — from tool evidence. A static pod's NAME is evidence of this failure only
// next to the words that say it is failing.
test("tool evidence selects it only when a control-plane component is failing, not when one is listed", () => {
  const r = loadSkills(resolveSkillsDir());
  const picks = (text: string) => r.select(text, new Set()).selected.some((s) => s.name === "control-plane");
  const nodes = JSON.stringify([
    { name: "master1-raspi", status: "True", roles: ["control-plane"], taints: ["node-role.kubernetes.io/control-plane:NoSchedule"] },
    { name: "worker1-raspi", status: "True", roles: [] },
  ]);
  const pods = JSON.stringify({ pods: [
    { name: "kube-scheduler-master3-vm", namespace: "kube-system", status: "Running", ready: true, restarts: 424 },
    { name: "kube-vip-master2-vm", namespace: "kube-system", status: "Running", ready: true, restarts: 466 },
  ] });
  const snapshot = JSON.stringify({ processes: [{ name: "etcd", where: "etcd.service", rss: "212Mi" }], services: [{ unit: "etcd.service", memory: "230Mi" }] });
  assert.equal(picks(nodes), false, "a node listing");
  assert.equal(picks(pods), false, "a kube-system pod listing with restart counts");
  assert.equal(picks(snapshot), false, "a master's host snapshot");
  assert.ok(picks("Warning BackOff: Back-off restarting failed container kube-scheduler in pod kube-scheduler-master3-vm_kube-system"));
  assert.ok(picks('{"name":"kube-vip-master2-vm","status":"CrashLoopBackOff","ready":false}'));
  assert.ok(picks("E1130 04:12:07 leaderelection.go:430] error retrieving resource lock: context deadline exceeded\nleaderelection lost"));
});
