# Enterprise Admin｜PharmaSaaS

單店藥局營運系統的程式工作區，包含管理後台、門市 POS、API 與共用型別。

**Mac mini 合成試用請從 [原生主機操作手冊](scripts/recovery/NATIVE-HOST.md) 開始。**

僅開發者需要 [Compose 開發範例](../../README.md#dev-compose)。指令的工作目錄為本目錄 `systems/enterprise-admin`；後端使用獨立 npm，前端與共用型別使用 pnpm workspace。

目前仍在開發與驗收階段，尚未完成實店端到端驗收；歷史階段完成不等於目前需求全部完成。

- [已可用功能與限制](../../README.md)：主線功能、測試層與待完成整合
- [CONTEXT.md](CONTEXT.md)：模組位置與資料責任
- [ROADMAP.md](ROADMAP.md)：工程進度與歷史證據
- [單店整備 #37](https://github.com/skydreamer0/startup/issues/37)：完整交付與驗收門檻
- [測試策略](infrastructure/standards/test_pyramid.md) · [Production Runbook](infrastructure/standards/production_runbook.md)
