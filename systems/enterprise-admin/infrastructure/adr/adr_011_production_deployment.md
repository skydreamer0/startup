# ADR-011: Mac mini central host and browser-based pharmacy deployment

**Status: Accepted architecture target; not permission to deploy.** This extends
the original Compose topology. For deployment decisions it takes precedence
over historical Windows-host studies, development examples and UI prototypes.
[Release gates and evidence](../standards/production_runbook.md#mac-mini-rc2-gates)
track what has actually been verified; do not infer it from this decision.

## Decision and ownership

One Apple Silicon Mac mini per installation hosts the store system. Staff use
the existing Admin and POS web apps from supported Windows or Mac browsers and
iPad Safari. They do not install a desktop pharmacy client, run Docker, or keep
a separate ledger. Central ownership prevents per-counter databases, divergent
versions and independent backup/restore. The trade-off is that loss of the host
or LAN can interrupt **all** counters. A disconnected terminal is not an
authorized offline register: preserve pending checkout identity and query the
original result on recovery, not a new sale.

```text
Windows / Mac browser / iPad Safari         [store endpoints]
       │ store LAN, trusted HTTPS origin   [target; not offered by the current kit]
       ▼
Mac mini · one operator-managed installation
  Docker Compose
    nginx (single browser entry)
      ├─ /       → admin-ui (static assets)
      ├─ /pos/   → pos-ui   (static assets)
      └─ /api/   → backend  → PostgreSQL (internal) + private receipt originals
  macOS native (outside Linux containers)
    graphical host control; Apple Vision rev 3 helper (manual proposal exchange)
```

| Boundary | Responsibility and exclusion |
| --- | --- |
| Browser terminal | Run the SPA, authenticate as the operator and use the authorized API. No direct database, original-file mount or admin/installer credentials. The optional [workstation label bridge](adr_023_local_ble_medicine_label_bridge.md) is device-specific, not a required client or central server; POS receipt printing is separate. |
| Central Compose stack | The [proxy](../../nginx/nginx.conf) serves one origin: Admin at `/`, POS built with `VITE_BASE=/pos/`, and `/api/*` forwarded to the internal backend. The API enforces tenant/store/role checks; it owns writes, database access and original-image access. PostgreSQL and private storage must not be published to terminals. |
| Host operator | Own installation, service start/stop and health, updates, encrypted backups, held restoration and rollback for the whole installation. Store configuration, keys and the independent installation/restore evidence are part of this responsibility. Closing a terminal is not a host lifecycle action. Do not infer reboot recovery, unattended startup or an automated updater from a launcher or Compose restart policy. |
| Host-native OCR | Prefer the existing [macOS Vision revision 3 pilot](../../../../scripts/ocr-evaluation/vision/README.md). The operator uses a READY original and matching binding; the browser checks the returned proposal, and a human reviews it before explicit transfer to an unsaved draft. Save and authorized receipt posting remain separate. This is not automatic server-to-Vision dispatch, a durable worker, or an OCR requirement on Windows/iPad. Failure leaves the manual receiving path available. |

## Configuration boundaries

- **Development.** [Base Compose](../../docker-compose.yml) exposes development
  ports and contains sample secrets. It is not a store deployment recipe; do
  not promote the development configuration, data or seed accounts.
- **Isolated RC today.** The [guarded install path](../../scripts/recovery/LOCAL-RC.md)
  validates the merged base + [RC override](../../compose.rc1.yaml); nginx is
  bound to `127.0.0.1:18770` and there is no published PostgreSQL port. This
  address belongs to the installation host. On an iPad, localhost means the
  iPad, not the Mac mini. Do not change bindings, CORS, origins, TLS, grants
  or firewall rules to make the existing trial reachable.
- **Target store LAN.** An approved HTTPS entry on the store network, trusted
  by the intended terminals, is a separate implementation and release gate.
  Passing a localhost test does not establish that trust, device compatibility
  or readiness for store data. No public internet entry, tunnel, or separate
  terminal database is part of this decision.
- **Retained alternatives.** Keep [Windows WSL2/WinForms host trials](../../scripts/recovery/WINDOWS-WSL-TRIAL.md), any MSI
  packaging research, Windows local OCR research and their historical evidence.
  They are paused as **host/release** work, not required for the Mac mini
  release. Windows **browser** compatibility remains required.

## Evidence and consequences

Use the [Mac mini release matrix](../standards/production_runbook.md#mac-mini-rc2-gates)
and [Roadmap](../../ROADMAP.md#current-status) for the exact source, archive,
host and terminal test evidence. Record implemented mechanisms, synthetic tests,
physical host/device results, and approved store operation separately. This ADR
changes no configuration, permissions, runtime code, release artifacts or data.
