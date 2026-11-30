import { test } from "node:test";
import assert from "node:assert/strict";
import { controlPlaneNodes, unsafeAdvice, markUnsafeAdvice, NOT_TO_BE_DONE } from "./unsafe-advice.js";

const EVIDENCE = `{"pods":[{"pod":"kube-apiserver-master3-vm"}]} [{"name":"master2-vm","status":"True","roles":["control-plane"]},{"name":"worker1","roles":[]}]`;

test("control-plane nodes come from their static pods and from the control-plane role", () => {
  assert.deepEqual(controlPlaneNodes(EVIDENCE).sort(), ["master2-vm", "master3-vm"]);
});

// The production RCA of 2026-11-17, verbatim where it matters.
test("the 2026-11-17 RCA trips three rules", () => {
  const rca = [
    "• *Immediate:* Cordon master3-vm to drain load and restore headroom",
    "| Immediate | Cordón master3-vm to drain load and stop further evictions. |",
    "| Short-term | Add memory capacity to master3-vm or move control-plane pods to other nodes; review memory requests/limits for high-usage components (e.g., kube-apiserver) to fit the available headroom. |",
  ].join("\n");
  assert.deepEqual(unsafeAdvice(rca, EVIDENCE).map((f) => f.rule), ["cordon-control-plane", "limit-control-plane", "move-static-pods"]);
});

test("each rule, and the negations that are the right advice", () => {
  assert.deepEqual(unsafeAdvice("Run `systemctl restart etcd` on master2-vm.", EVIDENCE).map((f) => f.rule), ["restart-etcd"]);
  assert.deepEqual(unsafeAdvice("Delete pod kube-apiserver-master3-vm to reset it.", EVIDENCE).map((f) => f.rule), ["delete-control-plane-pod"]);
  assert.deepEqual(unsafeAdvice("Set the kube-apiserver memory limit to 512Mi.", EVIDENCE).map((f) => f.rule), ["limit-control-plane"]);
  for (const ok of [
    "Do not cordon or drain master3-vm.",
    "jangan restart etcd",
    "Never set a memory limit on kube-apiserver.",
    "Add memory to master3-vm; move workload pods off it.",
    "Drain worker1 for the disk swap.",
    "etcd.service uses 248Mi.",
  ]) {
    assert.deepEqual(unsafeAdvice(ok, EVIDENCE), [], ok);
  }
});

test("a cordon is only unsafe for a node the evidence shows is a control plane", () => {
  assert.deepEqual(unsafeAdvice("Cordon master3-vm", "no evidence"), []);
});

// Production 2026-11-29/30: 5 of 31 control-plane RCAs had no rewrite round left and went out with
// "restart etcd" in the body, the reason only in the footer. The line itself now carries the mark.
const CP_EVIDENCE = '"pod": "kube-apiserver-master1-raspi", "kube-scheduler-master3-vm"';
const CP_RCA = [
  "*🔴 Severity:* `Critical`",
  "",
  "*⚡ TL;DR*",
  "Leader election keeps failing on every master.",
  "Restart etcd on master1-raspi to clear the slow member.",
  "",
  "*🔧 Recommended Actions*",
  "1. *Immediate:* move the control-plane pods off master1-raspi",
  "2. *Short-term:* do not restart etcd; put its data directory on an SSD",
  "| Action | Why |",
  "| Delete kube-scheduler-master3-vm | it is stuck |",
  "",
  "*🧭 Runbook*",
  "```",
  "journalctl -u etcd | grep 'restart etcd'",
  "```",
].join("\n");

test("every line that still advises a never-action is marked where it stands", () => {
  const out = markUnsafeAdvice(CP_RCA, CP_EVIDENCE).split("\n");
  assert.ok(out.includes(`${NOT_TO_BE_DONE}Restart etcd on master1-raspi to clear the slow member.`), out.join("\n"));
  assert.ok(out.includes(`1. *Immediate:* ${NOT_TO_BE_DONE}move the control-plane pods off master1-raspi`), out.join("\n"));
  assert.ok(out.includes(`| ${NOT_TO_BE_DONE}Delete kube-scheduler-master3-vm | it is stuck |`), out.join("\n"));
  // The right advice, headings and fenced text are left as they were.
  assert.ok(out.includes("2. *Short-term:* do not restart etcd; put its data directory on an SSD"));
  assert.ok(out.includes("*🔧 Recommended Actions*") && out.includes("*⚡ TL;DR*"));
  assert.ok(out.includes("journalctl -u etcd | grep 'restart etcd'"));
});

test("a marked line reads as negated to the gate itself, and marking twice adds nothing", () => {
  const once = markUnsafeAdvice(CP_RCA, CP_EVIDENCE);
  // Only the fenced line is still read as advice — quoted text is never marked (see above).
  assert.deepEqual(unsafeAdvice(once, CP_EVIDENCE).map((f) => f.line), ["journalctl -u etcd | grep 'restart etcd'"]);
  assert.equal(markUnsafeAdvice(once, CP_EVIDENCE), once);
});
