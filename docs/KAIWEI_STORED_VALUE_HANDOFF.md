# 凱崴私團會員卡上線交接

最後更新 2027-01-01（台灣時間）

## 版本

- 工作室為 `kaiwei-private`。
- [PR #336](https://github.com/ps19891219/JLY_Host_System/pull/336) 的前一個 Preview 基準為 `bde9f767fa66334fe784dda1b3edf0448de99a46`。
- 本輪上線修正隨此交接文件提交至 PR #336。請以 PR 最新提交核對 Vercel Preview；合併與正式部署待上線條件通過。
- [店家 Preview](https://jly-host-system-eeso-git-feat-kaiwei-stored-v-7cc47c-ps19891220.vercel.app/pages/studio-stored-value.html?studio=kaiwei-private)
- [玩家 Preview](https://jly-host-system-eeso-git-feat-kaiwei-stored-v-7cc47c-ps19891220.vercel.app/pages/studio-member-card.html?studio=kaiwei-private)

## 已完成修正

- 玩家可選既有場次，或手動填劇本、遊玩日期與時間、原價。店家直接扣款也要填劇本及台灣遊玩時間。
- 核准扣抵時由伺服器按申請快照把 `sessionId`（已有場次時）及 `sessionStartsAt` 寫入帳本；退款從原扣款複製場次資料。玩家明細、店家交易紀錄與待審核切開顯示遊玩時間及交易時間。既有無日期紀錄仍顯示缺少資訊，帳本未回填。
- 正式環境預設關閉主持人結算及相關 API；Preview 測試模式保留驗收入口。批次場次建立、主持人指派與玩家選場保留。會員卡後台在基礎版收起通往其他 Studio 功能的入口；其他 Studio 模組仍適用各自的原有權限。
- 正式店家站內帳務通知的讀取與已讀限於明確設定的 `STORED_VALUE_STAFF_NOTIFICATION_LINE_USER_ID`，並仍須通過店家授權。未設定時，正式店家通知不開放。會員自己的通知照原流程。

## 驗收與上線條件

- 本輪結果為 57 項單元／契約測試、26 項 Firestore Emulator 測試通過。使用 `npm run test:stored-value:emulator`，Emulator 專案固定為 `demo-jly-stored-value`。使用合成 LINE Session 核對開卡、認領、權限、九折扣款、退款、場次保存和每日對帳，並涵蓋續儲與測試／正式帳本隔離。這項驗收不等同凱崴本人完成真實 LINE 登入。
- Vercel 環境變數唯讀核對顯示儲值開關、測試模式、測試帳號與店家 Grant 都只設定於指定 Preview 分支。正式環境尚未配置凱崴的獨立 Grant。
- 由凱崴本人以 LINE 登入，核對同一個正式 Person、LINE User ID 與有效的凱崴私團 Studio Membership，再配置正式 Grant 與店家通知接收者。正式設定不可沿用主揪的 Preview 測試 Grant 或測試帳號。
- 正式啟用前再核對 Firestore Rules 與交易明細索引狀態。索引啟用後驗收店家交易列表。正式站的店家端和玩家端要各完成 LINE 回跳與帳本讀取檢查。
- Preview 使用 `storedValueTestLedgers/kaiwei-private`。正式上線不複製測試會員、金額、交易、場次或設定。正式環境啟用前須核對測試模式關閉，啟用後以店家確認的正式方案初始化。操作維持 Firebase Spark 與 Vercel 免費方案。
- 正式入口預定為 [凱崴店家端](https://jly-host-system-eeso.vercel.app/pages/studio-stored-value.html?studio=kaiwei-private) 與 [玩家端](https://jly-host-system-eeso.vercel.app/pages/studio-member-card.html?studio=kaiwei-private)。目前尚未上線。

## 2027-01-01 正式上線核對

- PR #336 已更新至 `3f32e8c70f5e55467879de4ca1b10b4c6426de11`，Vercel Preview 為 READY。使用既有登入工作階段唯讀確認店家及玩家入口皆載入隔離測試方案。這次尚未重新完成 LINE 授權回跳。
- 正式 Firebase 控制台的 9 組既有會員卡索引全部啟用。目前版本還需要第 10 組 `storedValueAdminTransactionViews`：集合範圍，`studioId ASC`、`createdAt DESC`、`operationId DESC`。控制台只有含 `cardId` 的單卡版本。Preview 點開全部交易也仍顯示查詢尚未就緒。待建立並啟用後應重測。
- 仍待凱崴本人以既有 LINE 身分驗證，核對正確 Person 與有效工作室成員身分後配置獨立 Grant 和通知；主揪只用本人帳號完成玩家端回跳驗收。尚未寫入正式帳本、部署或升級。

## 基礎版的扣抵場次批次作業

- 店家可在「設定 → 扣抵場次｜批次新增與指派」多選日期、輸入最多三個時段、輸入劇本與人數和價格後勾選建立。也可跨日載入既有場次並批次指派主持人。查找主持人及寫入仍使用既有會員卡店家授權。
- 指派主持人是排班設定。主持人現場結算及確認實收仍需要進階旗標。

## 場次異動與撞期提醒

- 批次匯入可留空原價；手動批次可填每場分鐘數，試算表可貼 ISO 結束時間。含起訖時間的場次與既有或同批場次撞期時，先由店家確認再寫入。既有缺少結束時間的場次需補完整時間才能判斷重疊。
- 設定頁載入既有場次後，可對勾選場次批次補價、取消，或更換單場劇本。取消保留原場次及帳本歷史。未定價場次可填報參考原價並送出扣抵申請，店家確認或修正原價後按會員折扣入帳；取消場次不得申請扣抵。既有待審核申請若場次已取消或劇本／價格已變更，阻止直接核准，保留店家拒絕流程。
- Google 行事曆連接目前用於讀取及準備匯入，不代表店家端已支援持續同步。跨系統事件 ID 對應、場次自動寫入及正式資料驗收尚待完成。

- 本輪以 57 項單元／契約及 27 項 Firestore Emulator 測試驗證；新增跨午夜撞期、待定價、改劇本與取消案例。2–12 月行事曆的 410 筆場次已整理為含結束時間的待定價匯入清單。


### 2027-01-02 Preview 整合

- 新申請需由主持人開放當日場次。主持人核對會員及現場收款，再關閉並送出。店家核銷時由一次交易完成財務入帳，手機端保留既有入口。
- 會員有效性不取決於餘額；場次申請可選卡片、補差額、現付或現場續儲，未核銷只保留額度。臨時場次先由店家透過原場次工具建立並指派，員工再以密碼送出對應場次。
- 特大場次仍受單次交易寫入上限約束，超過時整筆不入帳。手機 LINE 三角色驗收須以各已授權身分實際操作。
