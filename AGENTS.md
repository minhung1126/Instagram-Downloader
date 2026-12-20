# AGENTS.md

本文件記錄此 `Instagram-Downloader` fork（`minhung1126/Instagram-Downloader`，上游為 `hoaianle/Instagram-Downloader`，舊名 `HOAIAN2/Instagram-Downloader`）的版號規則、架構邊界與開發規範。

## 1. Fork 隔離與檔案邊界

為確保未來能平滑合併上游更新，所有修改應維持最小侵入與隔離原則：

- **Fork 專屬程式碼一律集中於 `src/profile/`**：不要隨意修改上游檔案（`src/js/`、`src/style/`、`src/muxer/`、`scripts/`、`lib/`、`icons/`、`Makefile`、`.prettierrc.json`）。
- **必要修改的上游檔案需採附加式（additive）**：
  - `manifest.json`：僅維護 `version`、`permissions`（`downloads`、`storage`、`offscreen`）、`background.service_worker`（`src/profile/background.js`），以及附加於 `content_scripts` 尾端的 `src/profile/*` 項目。
  - `.github/workflows/release.yml`：fork 的自動發版流程。
- **根目錄文件（如 `AGENTS.md`）與 Fork 自動化腳本**：`.github/workflows/check-upstream.yml` 屬 fork 專屬 CI 通知檔案，連同 `AGENTS.md` 皆不會被打包進發佈的擴充功能 ZIP（`release.yml` 僅打包 `manifest.json`、`icons`、`lib`、`src`、`LICENSE`、`README.md`）。

## 2. 版號規則（Versioning）

本 fork 採用 **4 碼版號 `<upstream>.<fork>`**（例如 `6.0.7.1`、`6.0.7.3`），完全相容 Chrome MV3 `manifest.json` 規格（1–4 組 `0`–`65535` 整數），且不會與上游 3 碼版號（如 `6.0.7`、`6.0.8`、`6.1.0`）重疊。

- **同一上游基底的 fork 修改**：遞增第 4 碼（`6.0.7.3` → `6.0.7.4` → `6.0.7.5`）。
- **合併上游新版本時**：前三碼對齊上游版號，第 4 碼歸 1（例如合併上游 `6.0.8` 後改為 `6.0.8.1`）。
- **禁止事項**：
  - 不可使用 3 碼版號（如 `6.1.0`）作為 fork 版號，避免與上游未來版本或 tag 撞號。
  - 不可手動建立或推送上游的 3 碼 `v*` tag（如 `v6.0.7`），以免觸發 `.github/workflows/release.yml` 發出非預期 Release 或與上游 tag 衝突。
  - 不可將 tag 指向 `manifest.json` 版號不一致的 commit：`scripts/check-version.sh` 會驗證 `v${MANIFEST_VERSION} == GITHUB_REF_NAME`，不符時會自動刪除該遠端 tag。

## 3. 發版流程與 Commit 規範

### 自動發版（GitHub Actions）
- 推送至 `main` 會同時觸發：
  - **CI**（`.github/workflows/ci.yml`）：執行 `make format-check` 檢查 `./src` 的 Prettier 格式。
  - **Release**（`.github/workflows/release.yml`）：讀取 `manifest.json` 的 `version`：
    - 若 GitHub Release `v${version}` **尚未存在**：自動建立並推送 annotated tag `v${version}`、執行 `scripts/generate-release-note.js`、打包 `Instagram-Downloader-v${version}.zip` 並發佈 Release。
    - 若該 Release **已存在**：自動跳過發版，不會重複建立。
- **何時更新版號**：
  - 僅文件、測試、純格式化等不需對外發版的變更：**不要**修改 `manifest.json` 的 `version`。
  - 需要發佈新版本時：遞增 `manifest.json` 的第 4 碼並 push 到 `main`，由 workflow 自動建 tag 與發版（不需手動 push tag）。發版後可執行 `git fetch --tags origin` 同步本地 tag。
- 使用 `gh` CLI 時，若未設定預設 repo，請加上 `-R minhung1126/Instagram-Downloader`。

### 上游更新通知（Issue）
- `.github/workflows/check-upstream.yml` 每日排程（`23 2 * * *` UTC，亦可手動 `workflow_dispatch`）先以 `git ls-remote --tags` 檢查上游 `hoaianle/Instagram-Downloader` 是否有比目前 fork 基底版號（`manifest.json` 前三碼）更新的 `vX.Y.Z` 版號 tag；若無新版號則直接跳過 `git fetch`。
- 僅在偵測到上游新版號 tag 時才以 `git fetch --no-tags ... refs/tags/<tag>` 抓取該版號 commit（不追蹤未發版的 `main` commit，絕不引入上游 3 碼 tag，且不自動合併或推分支），並建立或更新單一追蹤 Issue（同一版號與 commit 不重複通知；合併並更新 fork 版號回 `main` 後下次檢查會自動關閉該 Issue），人工於本地完成合併與測試後再依版號規則發版。

### Commit 訊息與 Release Notes
- 使用 Conventional Commits 前綴（如 `feat(profile):`、`fix(profile):`、`chore:`、`docs:`、`style:`）。
- 需要列入自動產生 Release Notes 的提交（由 `scripts/generate-release-note.js` 解析），請在 commit body 加上：
  ```text
  Release Notes:

  - feat(profile): 簡要說明使用者可見的變更
  ```
- 內部維護或不需要公開列出的提交可省略 `Release Notes:` 或填 `- N/A`。

## 4. 程式碼格式與檢查

- 嚴格遵守 `.prettierrc.json` 設定：
  - `tabWidth: 4`、`useTabs: false`
  - `semi: true`、`singleQuote: true`
  - `endOfLine: "lf"`、`printWidth: 120`
- **修改 `./src` 內任何檔案（含 `src/profile/`）後，提交前務必執行 `make format` 並確認 `make format-check` 通過**，避免 CI 的 `format-check` 失敗。
- 若本地環境無 Node/Prettier，仍須手動嚴格符合 `.prettierrc.json` 格式，並在 push 後確認 GitHub Actions `CI` 通過。

## 5. Chrome MV3 與擴充功能開發原則

- **無建置步驟（No Build Step）**：擴充功能直接從原始檔載入與打包。新增執行期檔案時，請確認位於會被 `release.yml` 打包的目錄（`src/profile/` 等），且路徑與 `manifest.json` 一致。
- **維持改動聚焦、避免非必要重構**（對齊 `CONTRIBUTING.md`）：只改與目標問題／功能直接相關的程式，不隨意重構正常運作的程式碼，也不要在未討論前移除既有功能。
- **避免脆弱的 DOM Selector**：Instagram 前端經常改版，不要依賴混淆／動態 class name 或死板的 DOM 階層；優先採用語意屬性、GraphQL／Relay 攔截或具備 fallback 的定位方式。
- **Execution World 與架構分工**：
  - `src/profile/profile-view-handler.js` 運行於 `world: "MAIN"`、`run_at: "document_start"`，負責被動攔截 Instagram Relay GraphQL 請求與初始資料。
  - `src/profile/profile.js` 與 `src/profile/profile-download-button.js` 運行於預設 isolated world，透過 Chrome Extension messaging 與 `src/profile/background.js`（MV3 Service Worker）及 Offscreen Document 協作。
- **下載檔名與路徑安全**：
  - 檔名與資料夾名稱需過濾非法字元與 Windows 保留字，並與左側 Downloader 設定的檔名模板保持一致。
  - 避免 Chrome MV3 blob URL 下載產生 UUID 檔名的問題（維持 File System Access API 寫入或 `chrome.downloads.onDeterminingFilename` 搭配直接 HTTPS 下載）。
- **速率限制與穩定性**：批次抓取與下載流程需保留 rate-limit 退避延遲、重複檔案檢查，以及暫停／中止狀態管理。
