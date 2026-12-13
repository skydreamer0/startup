# RC.2 native Mac host scope (supersedes the earlier Docker-primary decision)
Baseline #303 2cd3cf9, parent #300/#301. Mac mini hosts Node/PostgreSQL natively;
browser Admin/POS and original/manual Vision review remain unchanged. Compose is a
preserved fallback with historical evidence, not a dependency or qualifier for native release.

A owns AppKit + host coordinator and frozen source-package layout; B owns independent
isolated PostgreSQL/browser/HTTPS checks. Package existing Node22 backend, built web apps
and a local pinned PG15 toolchain; no Terminal in normal operator use, global daemons,
LAN binds, unsafe direct restore or signing bypass. Validate host state ownership, single
generation, private Unix PG socket, restricted runtime role, same-origin loopback browser,
durable stop, restart against same data, and refuse wrong versions before operations.
Optional login auto-resume requires explicit opt-in; a login LaunchAgent is not unattended boot.
Update/restore require a versioned staged candidate, immutable paired database+original backups,
original IDs, revocations and Recovery Hold; when unverified, refuse rather than claim activation.
Deliver source, runnable Mac host kit, same-SHA positive+negative evidence and separate H1–H8
results. Do not modify formal data, networking, login items or original RC.1.
