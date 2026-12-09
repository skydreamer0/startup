# RC.1 platform and device research / NOT_RUN register

歷史設備研究以下保留；尚未執行的項目不是產品能力。Mac mini 為主機，Windows/Mac/iPad 為瀏覽器終端。正式路線的下一輪驗收依 [主機與終端矩陣](../../infrastructure/standards/production_runbook.md#mac-mini-rc2-gates)；Windows 主機試驗暫停，不解除 Windows 瀏覽器與選用週邊的驗收要求。

Research checked 2026-12-08; these are vendor capabilities, not acceptance of
this build. Subject: launcher change based on `b517d43`; all checks below are
NOT_RUN unless a separate exact-build receipt says otherwise. Use synthetic data.

| Area | Evidence and remaining acceptance |
| --- | --- |
| macOS install | [Docker Desktop for Mac](https://docs.docker.com/desktop/setup/install/mac-install/) lists supported OS versions and at least 4 GB RAM. This is Docker's minimum, not a measured pharmacy requirement. Observed on Apple silicon Darwin 25: the native AppKit launcher renders, including account and supervisor forms with secure password fields. The older system Python/Tk 8.5 interface rendered blank. NOT_RUN: live Compose GUI bootstrap, Intel Mac, account submission against a database, power restart, permissions and restore. |
| Windows | The [Windows WSL2 installation guide](WINDOWS-WSL-TRIAL.md) describes the WinForms front end for the existing Linux installer. Hosted Windows native transport tests exercise WinForms, argv and UTF-8 stdin with a synthetic child. NOT_RUN: Windows 11 clean install with a real WSL2 distribution and Docker Unix socket, localhost forwarding, restart and device acceptance. |
| Upgrade and rollback | Preserve old build, image identities, keys, witness and backups; use the held restore procedure in [recovery runbook](README.md), not a normal start or volume replacement. NOT_RUN: in-place update, migration compatibility, restore promotion, rollback, both OS platforms, and recovery from an interrupted install. |
| Scanners | [Zebra DS4678 interface guide](https://docs.zebra.com/us/en/scanners/general/ds4-series/ds4678-prg/ds4678-prg/c-ds4678-getting-started/r-ds4678-interfaces.html) describes USB HID keyboard and wedge modes for that model. NOT_RUN: actual model, keyboard layout, prefixes/suffixes, leading zeroes, speed, focus, duplicate scans and explicit package resolution. |
| Printers | [Apple AirPrint](https://support.apple.com/en-in/102895) describes discovery and printing for compatible devices on the same Wi-Fi. This does not establish receipt dimensions, drawer behavior, or label support. Local BLE labels use the separate [Windows print agent](../../local-print-agent/README.md). NOT_RUN: receipt/label model, alignment, reconnect, offline queue and print accuracy. |
| Touch / iPad | The kit binds to loopback on the installation machine, so a separate iPad cannot reach it; no LAN exposure is authorized by this kit. NOT_RUN: physical touch targets, keyboard, rotation, browser recovery and accessibility. |
| Offline / low-spec | Initial source/image builds require Internet. [MDN offline guide](https://developer.mozilla.org/en-US/docs/Web/Progressive_web_apps/Guides/Offline_and_background_operation) describes service workers as an offline mechanism, not proof this application supports it. NOT_RUN: network-loss checkout, reconnect/recovery, offline assets, resource pressure and measured startup/latency on representative hardware. Do not perform offline sales. |

A passing static or synthetic check cannot replace physical-device, financial,
backup/restore, security or store acceptance. Record exact archive digest, OS,
hardware, test cases, results and cleanup when these checks are performed.

## Windows WSL2 acceptance

The source launcher keeps code and private keys on the selected Linux
distribution's ext4 filesystem. The WSL2/Docker integration still requires a
clean Windows machine and the exact reviewed archive to verify Linux
permissions, Docker bind mounts, the installation witness, startup and real
localhost forwarding. See the [Windows WSL2 installation guide](WINDOWS-WSL-TRIAL.md).
