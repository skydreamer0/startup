# RC.1 platform and device research / NOT_RUN register

Research checked 2026-12-08; these are vendor capabilities, not acceptance of
this build. Subject: launcher change based on `b517d43`; all checks below are
NOT_RUN unless a separate exact-build receipt says otherwise. Use synthetic data.

| Area | Evidence and remaining acceptance |
| --- | --- |
| macOS install | [Docker Desktop for Mac](https://docs.docker.com/desktop/setup/install/mac-install/) lists supported OS versions and at least 4 GB RAM. This is Docker's minimum, not a measured pharmacy requirement. NOT_RUN: clean Mac, Intel/Apple silicon, GUI bootstrap, power restart, permissions and restore. |
| Windows | [Docker Desktop for Windows](https://docs.docker.com/desktop/setup/install/windows-install/) describes supported editions, virtualization and WSL 2. The RC wrapper requires a canonical local Unix socket and POSIX ownership/permissions; Windows-native installation is **not supported by this kit**. A separate Windows graphical chooser only opens fixed loopback URLs for an already provisioned service; it does not verify that service. NOT_RUN: Windows, WSL socket security, and clean install. Do not substitute a TCP socket or claim WSL support without review. |
| Upgrade and rollback | Preserve old build, image identities, keys, witness and backups; use the held restore procedure in [recovery runbook](README.md), not a normal start or volume replacement. NOT_RUN: in-place update, migration compatibility, restore promotion, rollback, both OS platforms, and recovery from an interrupted install. |
| Scanners | [Zebra DS4678 interface guide](https://docs.zebra.com/us/en/scanners/general/ds4-series/ds4678-prg/ds4678-prg/c-ds4678-getting-started/r-ds4678-interfaces.html) describes USB HID keyboard and wedge modes for that model. NOT_RUN: actual model, keyboard layout, prefixes/suffixes, leading zeroes, speed, focus, duplicate scans and explicit package resolution. |
| Printers | [Apple AirPrint](https://support.apple.com/en-in/102895) describes discovery and printing for compatible devices on the same Wi-Fi. This does not establish receipt dimensions, drawer behavior, or label support. Local BLE labels use the separate [Windows print agent](../../local-print-agent/README.md). NOT_RUN: receipt/label model, alignment, reconnect, offline queue and print accuracy. |
| Touch / iPad | The kit binds to loopback on the installation machine, so a separate iPad cannot reach it; no LAN exposure is authorized by this kit. NOT_RUN: physical touch targets, keyboard, rotation, browser recovery and accessibility. |
| Offline / low-spec | Initial source/image builds require Internet. [MDN offline guide](https://developer.mozilla.org/en-US/docs/Web/Progressive_web_apps/Guides/Offline_and_background_operation) describes service workers as an offline mechanism, not proof this application supports it. NOT_RUN: network-loss checkout, reconnect/recovery, offline assets, resource pressure and measured startup/latency on representative hardware. Do not perform offline sales. |

A passing static or synthetic check cannot replace physical-device, financial,
backup/restore, security or store acceptance. Record exact archive digest, OS,
hardware, test cases, results and cleanup when these checks are performed.
