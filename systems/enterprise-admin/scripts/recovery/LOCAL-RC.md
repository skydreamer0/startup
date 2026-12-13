# Single-store RC installation (local operator, no deployment approval implied)

**本頁 Compose 為保留的備用路徑。RC.2 正式方向與預設 Finder 界面請見 [Mac 原生主機](NATIVE-HOST.md)。**


This is a **source-deployment kit**, not a prebuilt offline image or a complete
approved pharmacy release. The browser endpoint on the installation machine is
**http://127.0.0.1:18770** (Admin) and **http://127.0.0.1:18770/pos/** (POS).
Never publish the DB, bind to a LAN address, expose patient data, run the demo
seed, enable TEST_ONLY policies, or use just the development docker-compose.yml.

**部署範圍：** 本頁是 Mac mini 中央主機在核准隔離環境的**同機試用**說明，不是可交付門市 LAN 的安裝手冊。Windows、Mac、iPad 的一般操作終端只用瀏覽器；終端的 localhost 並不是主機。主機、更新、還原及 LAN 放行責任見 [ADR-011](../../infrastructure/adr/adr_011_production_deployment.md) 與 [主機實機驗收表](../../infrastructure/standards/production_runbook.md#mac-mini-rc2-gates)。

### Graphical launcher (macOS candidate)

After verifying and extracting the exact source archive, install Node 22.12+,
Apple Command Line Tools (including Swift), and start Docker Desktop. Keep the
private key file and installation witness with an independent encrypted backup.
Double-click `scripts/recovery/Launch-Pharmacy.command` from
`systems/enterprise-admin`. It compiles a temporary native AppKit application
and removes it when closed. macOS may require the
normal security approval for an unnotarized local script. Use “建立私密資料夾” to choose a parent outside the extracted tree; the
launcher creates a new owner-only subfolder and refuses an existing name. Use
“建立金鑰” once. On later runs select the existing keys file with “選擇”.
Choose the canonical Docker Unix socket, then use
Check, First install, and Create read-only account in order. The window displays
the tenant and admin IDs for private recording. Password is sent on stdin, not
in command arguments or logs. Subsequent operation uses Resume, Status, Stop,
Admin and POS buttons; closing the window does not stop the stack.

If first-account setup is interrupted or its outcome is uncertain, reopen the
form and enter the same recorded UUIDs and identical fields, including the
original password; do not generate a new identity. The supervisor and cashier
forms likewise require the same recorded IDs, reason, profile and original
credentials for a safe retry. First-account creation runs with the stack active. After it succeeds, stop the
installation and use the first-location
button to enter the tenant UUID, a new location UUID, code and name. It verifies
the installation witness, starts only the stopped PostgreSQL container, runs
the existing owner-only location SQL, and stops PostgreSQL again. Save the
exact inputs for replay, then resume the installation before enrolling operators.
Operator enrollment does not appoint a policy officer or approve store policy;
those remain separate owner policy gates before operating acceptance. The owner command was exercised in the extracted-kit Linux Compose [smoke](https://github.com/skydreamer0/startup/actions/runs/48089922424); that is not an end-to-end interaction with the Mac GUI on the target Mac mini.
The enrollment forms call the existing guarded owner operation and do not
create policy approvals. These new forms are not yet tested against a live kit. Do not use an existing
installation as a first-install target. The GUI does not install Docker, Node,
or Python, automatically update, restore, or approve use. macOS execution is
not yet tested against a live Compose stack; Windows native installation is unsupported by the POSIX wrapper.

### RC.2：Mac 主機管理（限本機，不等於門市發布）

已準備好的來源套件可直接在 Finder 開啟同目錄的 **PharmacyHost.app**；
請整個套件一起保存，不要單獨搬移 App。這是主機管理入口，不是另一套桌面收銀。
在只有原始碼的目錄，工程人員可使用 `Launch-Pharmacy.command --prepare-finder-app`
建立同目錄的 App（不取代已存在的 App）；原有的暫時啟動器仍可用。
由 Finder 開啟後，日常檢查、啟動及停止不需執行 Terminal 指令。

1. **檢查 Docker 環境**不讀金鑰，不啟動任何服務。它分別指出 CLI、所選
   Unix socket、本機 Engine、Compose 穩定版本的問題；請選擇 socket 本體（常見於
   `~/.docker/run/docker.sock`），不要手填指向它的符號連結。通過不代表已安裝、資料可用或已登入。
2. **已安裝服務狀態**先核對私密安裝 witness，再列出資料庫、後端、後台、收銀與
   入口的容器探測狀態。「已執行／無健康探測」不表示應用健康，資料庫容器的
   探測不代替受限角色實查，也不證明門市 LAN、安全登入或可結帳。
3. **停止**只依原安裝 witness 停止所查證的服務，按入口至資料庫的順序；不刪資料卷。
   無法確認原安裝時拒絕操作；不可改用廣域停機或領用殘留卷來取代身分核對。
   既有安裝用「啟動既有安裝」，不可用「首次安裝」。
4. 自啟、更新、離機備份及完整圖形化還原不能由這兩項診斷推定可用。
   沒有對原命令、還原點、原圖、撤權及停寫狀態完成驗收前不得自動回復營業。
   標準與尚待實測的範圍見 [H1–H8](../../infrastructure/standards/production_runbook.md#mac-mini-rc2-gates)。

### Retained alternative: Windows 11 / WSL2 trial (not a browser prerequisite)

Use the [Windows WSL2 installation guide](WINDOWS-WSL-TRIAL.md) for the native
graphical entry to the existing Linux installer. After verifying the supplied
archive SHA-256, it installs and opens the trial on the same machine using the
selected WSL2 distribution and its local Unix Docker socket. Windows-native
MSI installation and clean-host WSL2/Docker acceptance remain separate and paused; neither is required for a Windows browser terminal to access an approved Mac-hosted store.


Requirements: a local, approved POSIX Docker Engine / Compose 2.24.4+ (Linux or
macOS Docker Desktop already configured), a canonical absolute path to its
local Unix socket, Node 22.12+, free disk space and an Internet connection for
the initial image/dependency build. Secrets are on disk as private files; protect
them with host encryption and an independent encrypted backup. Access to the local Docker socket remains privileged and is not required by browser users. Windows-native installation is not a gate for this Mac-hosted route. Physical printers/scanners, Windows browsers and low-spec terminal performance require independent testing.

1. Validate the supplied archive SHA-256 against an independent record, or
   verify the exact Git commit before building. Unpack the archive to one product
   directory. Open **systems/enterprise-admin**. Make a **separate** private 0700
   directory outside the checkout/build context; never share the key file.
2. Run `node scripts/recovery/local-release.mjs init /absolute/private/keys.json`
   **once**. It creates, without replacement, four unrelated random keys (DB
   owner, runtime, access JWT and refresh JWT). Never use the example env file.
3. Run `node scripts/recovery/local-release.mjs check /absolute/private/keys.json /absolute/docker.sock`.
   This normalizes and validates the actual full Compose model without starting
   an engine or echoing secrets. Private owner/runtime login separation, original
   volume and backend non-root UID 1000 are checked. No shell-provided provider
   tokens or business-policy bypasses are propagated by the wrapper.
4. On an authorized **unused local installation**, `start` with the same two
   arguments builds/starts the stack, applies guarded migrations/runtime grants,
   runs the existing reconciled inventory writer activation on an **empty**
   tenant set, and verifies backend readiness. A private, non-overwriting
   `keys.json.installation` witness seals the installed containers, images,
   ports, network ID and named data-volume identity. Keep it in the same
   private directory as the key file, never in the build context or the repo.
   A previously populated site
   without the V2 writer is rejected; existing volume names are never accepted
   for a new install. The app, images and database use named local volumes.
5. **Create the first, read-only setup login.** In a password manager or other
   private local input source prepare a JSON document with exactly these fields:
   `tenantId` and `adminId` (distinct new UUIDv4), `storeName`, `adminName`,
   `adminEmail` (lowercase, not the demo address), `password` (unique strong
   password, 16–128 chars). Pipe it through **protected stdin** to
   `node scripts/recovery/local-release.mjs first-store /absolute/private/keys.json /absolute/docker.sock`.
   Never type a literal secret in a shell command or allow the JSON to be
   committed, printed or copied into an Issue. The helper refuses terminal
   echo, connects with the existing owner inside the local Compose project,
   and runs in one DB transaction. It refuses Hold, a not-yet-activated V2
   writer, conflicting inputs or an existing populated/adopted shop. Identical
   replays neither add permissions nor reset credentials. Sign in on Admin's
   normal login with that email/password: this identity can view **only** the
   store's users and roles. No demo users, employee-code/POS access, refunds,
   policy grants, or default password are created. After the normalized tenant
   and role are saved, run [first-location provisioning](README.md) using the
   existing tenant UUID; the shop's day-to-day operator permissions require the explicit offline operator
   enrollment below. **Do not** use the demo seed.
6. Use `status` or `stop` with the same arguments. After an intentional stop,
   `resume` checks the **actual** settings and identity of all five long-lived
   containers before attempting any start. It refuses missing/untrusted
   witnesses, another stack, a changed image, data-volume or network identity,
   additional network attachments or published ports, and changed configuration.
   It then starts only those verified IDs, in order; it never rebuilds images,
   recreates volumes, or reruns owner jobs. If startup fails, it attempts to
   stop only containers started by this invocation. Existing RC installs
   without a witness must stay stopped until a separately reviewed recovery
   plan; this helper cannot adopt them. Run one lifecycle operation at a time
   on a trusted local engine; it is not a Docker-admin tampering boundary.
   Do not delete data, use `down -v`, or reuse an incomplete restore target. Containers have
   restart-unless-stopped, but hardware power loss/OS restart is not inferred.
7. **Update / rollback**: stop and drain writers; keep the old images, volume,
   keys and build; use the verified PostgreSQL + READY backup and **new held
   restore target** in the [runbook](README.md). This wrapper deliberately
   refuses implicit replacement/migration of an existing volume. End-to-end
   update/cutover to an existing operating shop, vault recovery, Compose-volume
   export, role re-provisioning and recovery-release approval remain separate
   gates. No real-store data or deployed services were used in these tests.

### 建立操作帳戶（與首次安裝及政策核准分開）

只在已核對、仍在執行的單店安裝上，由資料庫擁有者依門市已確認的人員授權執行。
不變更首次安裝的唯讀帳戶，不授與管理帳號/角色的權限，不任命門市政策負責人，
也不會啟用退款、日結或退貨放行。不可將這個設定入口暴露至網路。
請在密碼管理工具建立唯一的強密碼；不要透過聊天、Git、shell 參數或快取交付。

- 依步驟 5 的同一種受保護標準輸入，把物件交給
  `node scripts/recovery/local-release.mjs enroll-operator /absolute/private/keys.json /absolute/docker.sock`。
  物件欄位：`tenantId`、`storeId`（單店兩者相同）、`readerId`（原安裝唯讀帳戶）、
  `userId`、`operationId`（兩個新的不同 UUIDv4）、`email`、`fullName`、`password`、
  `profile`、`reason`（不要填個資或密碼）、`confirmation`。
  確認字串為 `ENROLL:<storeId>:<userId>:<profile>`，不是通配符。
- `CASHIER` 僅有 POS 操作權；其班別由主管在後台輸入該收銀員的使用者 ID 開班及交班。
  因通用班表權限亦含整店刪除，普通收銀員不持有該權限。`SUPERVISOR` 另有採購、收退貨、
  原圖及退款作業所需的一般權限。**兩者均不具有 policy office**；主管退款、日結和
  負責人例外核准仍受正式政策和實際任命檢查。未封裝正式政策的版本不可作營運驗收。
  這些帳號不設免密碼員工條碼；從本機 [POS 入口](http://127.0.0.1:18770/pos/) 點「門市帳號密碼登入」輸入自己的電子信箱和密碼。不要共用帳密；Admin 登入也不會代替 POS 登入。
- 成功只回傳結果、操作 ID 與權限類型，交易內留下稽核。相同輸入重送只查核原件；
  密碼或資料不一致不得重設。收回該帳號時，改用 `suspend-operator`，保留原租戶、
  門市、讀者、使用者與 profile；提供新的 operationId、原因及
  `SUSPEND:<storeId>:<userId>:<profile>`，不要提供 email、姓名或密碼。
  帳戶和會員資格會停用、既有 token 不再可用；保留所有角色歷史、交易與稽核。
  不用舊 enroll 指令復活，亦不可刪除帳本來回退。
- 安裝機後台：**http://127.0.0.1:18770/**；收銀：**http://127.0.0.1:18770/pos/**。
  這是該安裝機本機入口，不是對外網址。
- 選配的 Mac 離線單據辨識與人工核對工具見封包內
  [操作步驟](../../../../scripts/ocr-evaluation/vision/README.md)。初次編譯需既有 Command
  Line Tools 與 Python 3；它不會自動過帳，也不代表已驗證 Windows OCR。

### Package and verify without deployment

From a Git checkout, `node scripts/recovery/package-local-release.mjs FULL_SHA /existing/artifact-dir`
emits exactly one `pharmacy-rc1-FULL_SHA-v2.tar.gz` and prints its SHA-256 and
size plus the uncompressed tar SHA-256. V2 has a fixed gzip header and explicit
uncompressed deflate blocks, making the gzip bytes independent of platform
headers or the local compression library. It is larger than the legacy v1
archive, which keeps its original name and checksum. Packaging requires
Node 22.12+.
Its tree comes from tracked build/operator inputs of that commit, not the
local working copy. Historical verification artifacts and the example
deployment environment are excluded; the licenses remain included.
It will not replace an existing package. Build-host images from upstream tags
are **not** binaries pinned by this archive: offline/image reproducibility and
production install acceptance need their own image digests and clean-host run.

`node --test scripts/recovery/local-release-config.test.mjs` invokes the real
Docker Compose parser without an engine. Set `PHARMACY_TEST_COMPOSE` to a pinned
standalone Compose binary for this test only. `node scripts/recovery/clean-writer-native.mjs /pg/bin`
tests the boot-time V2/Recovery Hold decisions against an owned PostgreSQL 15
cluster after the actual migrations. No DB/network service is provisioned on
the operator host by either check.

First-identity native regression: `node scripts/recovery/first-store-native.mjs /pg/bin`
uses the built backend, restricted PG runtime, genuine HTTP login/read and denied
write endpoints. Set `PHARMACY_TEST_BUILT_BACKEND` only to an actual compatible
built checkout. Test data and random passwords remain in the owned fixture.

### Optional hosted source-archive smoke (engineering only)

On a review branch containing this CI harness, manually run the existing
**CI/CD Pipeline** with the `rc1_archive_smoke` checkbox. This extra job runs on
a stock GitHub-hosted Linux runner, never as an installation on a workstation.
The run logs both the archive and raw tar SHA-256 before starting. To test an already generated
kit, supply both `rc1_candidate_sha` (full ancestor commit) and
`rc1_archive_sha256` (independently recorded canonical v2 archive digest); a mismatch
fails before boot. Regular CI events do not run this job.

It checks actual clean boot from the extracted tarball, loopback Admin and POS
entry pages and versioned assets, minimal first-account authorization,
refusal to replace existing volumes, and stop/resume using the same container
IDs and synthetic setup account. Newer kits exercise scoped synthetic cashier enrollment and installed POS UI. This does not test an in-place upgrade, promote a held restore, authorize real cashier accounts, or prove production rollback.

Unpack the reviewed git archive under a private parent. Preserve normal read and
directory-search permission on the shipped application files (for example,
extract with umask 022 inside that parent); the runtime container UID does not
own the extracted build context. Keep the operator key directory 0700 and its
files 0600 separately. Never loosen permissions on secrets, uploads or volumes.
If the hosted synthetic smoke fails at startup, it prints only fixed service
names, state/exit/health and predefined failure classes before shutdown. There
is no output of raw Docker logs or configuration.
