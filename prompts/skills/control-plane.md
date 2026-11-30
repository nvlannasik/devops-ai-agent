---
name: control-plane
description: Control-plane components restarting together — they lost leader election because etcd writes are slow; the pods are the symptom
when: (?:crash ?loop|restarting|back-?off)[^\n]{0,80}\bkube-(?:apiserver|controller-manager|scheduler|vip)-|\bkube-(?:apiserver|controller-manager|scheduler|vip)-[^\n]{0,80}\b(?:restarted|crash ?loop|back-?off)|leader ?election lost|leaderelection lost|failed to renew lease|plndr-cp-lock|etcdserver: request timed out
---

`kube-controller-manager-*`, `kube-scheduler-*` and `kube-vip-*` restarting on more than one master
is ONE incident with ONE cause, not one per pod. They are static pods, and their containers exit on
purpose when they cannot renew their leader lease in time. Find out why the renewal was late before
anything else.

1. The exit reason, from ONE restarted component: `k8s_get_pod_logs` with `previous: true`
   (namespace `kube-system`). Quote the line: `leaderelection lost`, `failed to renew lease`,
   `context deadline exceeded`, `etcdserver: request timed out`. A renewal that times out against
   the API server on its own node (127.0.0.1 or the node's IP) means the API server could not WRITE
   in time — and every API server write is an etcd write.
2. Restarts per component and master, one query for all of them, never one call per pod:
   ```
   sum by (pod) (increase(kube_pod_container_status_restarts_total{namespace="kube-system", pod=~"kube-(apiserver|controller-manager|scheduler|vip)-.*"}[6h]))
   ```
   Every component restarting on every master points at what they share: etcd and the disks it
   writes to. A component only loses a lease it HOLDS, so the restarts land on whichever master
   holds the leases at the time (`control_plane_balance` names the holders) — the master with the
   most restarts is often NOT the slow one.
3. Each master's disk, because etcd syncs every write to it. Seconds per write:
   ```
   (max by (instance, device) (rate(node_disk_write_time_seconds_total{device=~"sd[a-z]|vd[a-z]|nvme[0-9]n[0-9]|mmcblk[0-9]"}[10m]) / clamp_min(rate(node_disk_writes_completed_total{device=~"sd[a-z]|vd[a-z]|nvme[0-9]n[0-9]|mmcblk[0-9]"}[10m]), 0.001))) * on (instance) group_left (nodename) node_uname_info
   ```
   and the share of time spent waiting on IO:
   ```
   rate(node_pressure_io_waiting_seconds_total[10m]) * on (instance) group_left (nodename) node_uname_info
   ```
   etcd wants each sync under 10 ms. A master above that, or several times slower than its peers
   (an SD card, `mmcblk*`, beside disk-backed VMs), slows every commit the whole cluster makes. Name
   the master, its device and both numbers next to the peers' numbers.
4. etcd on the slow master: `node_journal` with `unit: etcd.service` and `minutes: 60`, and quote
   `slow fdatasync`, `apply request took too long`, `leader changed` or `failed to send out
   heartbeat on time`. Then `node_host_snapshot` for that node: `etcd.service` memory, the host's
   `available` memory and swap — a host that swaps makes a slow disk slower. If the journal read
   is refused or times out, say the etcd log was not read; never guess what it says.

*Recommended Actions* — the lasting fix is on the machine, done by a person, never through the
cluster:
- put the slow member's etcd data directory on faster storage (an SSD instead of the SD card), or
  replace that member with one on a faster machine (Kubespray's etcd member replacement);
- give that host memory headroom so it never swaps;
- as a mitigation only: longer leader-election timings for kube-controller-manager and
  kube-scheduler (`--leader-elect-lease-duration`, `--leader-elect-renew-deadline`) and for kube-vip
  (`vip_leaseduration`, `vip_renewdeadline`), set in the Kubespray inventory and rolled out by its
  playbook. They make a lost lease rarer; they do not make the disk faster, so say that too.
- *Runbook*: the PromQL above, `kubectl get pods -n kube-system -o wide`, `kubectl get leases -n kube-system`.

Never part of the fix, whatever the evidence says — write the reason when you mention one:
- do not restart etcd: a member restart risks quorum and fixes no disk;
- do not delete a static control-plane pod: the kubelet recreates it at once, with the API down meanwhile;
- do not move or reschedule control-plane pods: the kubelet's manifests bind them to their node;
- do not change their requests or limits: a limit makes the API server or etcd the OOM victim;
- do not cordon or drain a master: it frees nothing and the agent refuses it.

The alert group lists several pods: investigate the shared cause once, not each pod. Do not end on
"monitor the situation" — name the slow member and the number that makes it slow, or say plainly
which of steps 3–4 could not be read.
