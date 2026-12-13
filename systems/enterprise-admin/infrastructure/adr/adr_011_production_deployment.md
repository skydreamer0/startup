# ADR-011: Mac mini central host and browser-based pharmacy deployment

原生發行包與門市資料目錄須分離。更新及回退只切換已固定程式身分，冷備份另留，不自動覆寫帳務或撤銷紀錄。[操作與限制](../../scripts/recovery/NATIVE-HOST.md)。

**Status: Accepted architecture target; not permission to deploy.** This extends
the original Compose topology. For deployment decisions it takes precedence
over historical Windows-host studies, development examples and UI prototypes.
[Release gates and evidence](../standards/production_runbook.md#mac-mini-rc2-gates)
track what has actually been verified; do not infer it from this decision.

## Decision and ownership · RC.2 corrected primary path

One Apple Silicon Mac mini runs the existing Node API, Admin and POS web assets with a native, private
PostgreSQL cluster and receipt-original store. Ordinary staff use browsers; no new desktop POS or
separate client ledger. Closing the control window does not stop the host. Apple Vision remains
host-native, proposal only, with original image, explicit review and separate Save/post boundaries.

```text
Windows / Mac / iPad browsers  →  approved single HTTPS origin (future store LAN)
Mac mini · Finder control → native supervisor → loopback Node API + Admin and POS
                                               → PostgreSQL private Unix socket, original evidence
Optional per-user login agent → same supervisor / manual stop intention
Compose → maintained alternate topology only
```

Operator lifecycle is never inferred from a diagram. A user login agent does not run before login.
Any source switch is independently hash-verified, cold, reversible and restricted to identical
database/policy code. A restored copy stays held until the separate recovery and owner gates.
The original Compose/nginx deployment and its frozen receipts remain useful fallback evidence;
they are **not** required to install, qualify or operate the native Mac host. No native code may use the
old fixture's delete-on-stop policy for persistent data.

## Configuration boundaries

- **Development.** [Base Compose](../../docker-compose.yml) exposes development
  ports and contains sample secrets. It is not a store deployment recipe; do
  not promote the development configuration, data or seed accounts.
- **Retained isolated Compose path.** The [guarded install path](../../scripts/recovery/LOCAL-RC.md)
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

**Bounded native trial entry (not store authorization).** An opt-in, expiring TLS listener may share the original native HTTP application and authenticated roles while the independent loopback HTTP listener stays unchanged. The TLS stream terminates at that application: rate limiting and login/logout audit use its actual socket peer, not an external forwarded header. Only explicitly listed, on-link IPv4 clients, an exact Host/origin and an operator-supplied valid certificate are supported. The RC host manager exposes GUI on/off and active-URL copy; client trust, hardware UI and business readback still require separate evidence. See the [operator steps](../../scripts/recovery/NATIVE-HOST.md#私有-https-合成試用與本機模式分開).
