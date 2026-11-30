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
