# RC.2 Mac host operator slice · pre-implementation SPEC

Source: master 535e64b, #300 5de9f32, #301 0be6ec4; conflict-free local integration dd3a819.
Use #37 and ADR-011/H1–H8; do not treat this slice as opening a store.

* Make #280's existing AppKit control usable as a Finder application next to its source kit, without repeatedly opening a terminal or recompiling. Do not replace Admin/POS or auto-install anything. Preserve the existing trial entry.
* Add read-only local Docker diagnostics distinguishing unavailable CLI, unsuitable socket, unreachable local engine, and insufficient/missing Compose. The graphical result uses only predetermined status codes, not command output or paths. Never start Docker, contact a network endpoint, change login items or touch a store. A successful environment check is not service readiness.
* For an existing installation, verify its private witness before reporting any service state. Distinguish stopped, starting, unhealthy, running without a health probe, and healthy. Verify stop targets using the same witness and exact immutable IDs used for resume; use reverse service order. Do not run a broad Compose stop on an unknown installation.
* Reuse the existing cold-install/resume location/identity gates. No automatic update, in-place restore, or unrestricted startup. These require approved paired backup/originals, outstanding-command and revocation preservation, and independent recovery evidence, and remain unqualified.
* Acceptance: synthetic tests for version/socket/identity refusal, deduced vs observed health, no writes during diagnostics, stopped/mismatched identity, safe targeted stop, no raw output. Build the unchanged AppKit application family on Apple Silicon, invoke its packaged diagnostic entry without foreground control, exercise the actual local environment. Run package hash/contents and review before delivery. Record missing Compose, hardware, LAN trust and user/device gates as NOT_RUN.
