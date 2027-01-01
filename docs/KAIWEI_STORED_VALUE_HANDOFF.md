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
- 正式環境預設關閉主持人結算及相關 API；Preview 測試模式保留驗收入口。基礎場次建立與玩家選場保留。會員卡後台在基礎版收起通往其他 Studio 功能的入口；其他 Studio 模組仍適用各自的原有權限。
- 正式店家站內帳務通知的讀取與已讀限於明確設定的 `STORED_VALUE_STAFF_NOTIFICATION_LINE_USER_ID`，並仍須通過店家授權。未設定時，正式店家通知不開放。會員自己的通知照原流程。

## 驗收與上線條件

- 本輪結果為 57 項單元／契約測試、26 項 Firestore Emulator 測試通過。使用 `npm run test:stored-value:emulator`，Emulator 專案固定為 `demo-jly-stored-value`。使用合成 LINE Session 核對開卡、認領、權限、九折扣款、退款、場次保存和每日對帳，並涵蓋續儲與測試／正式帳本隔離。這項驗收不等同凱崴本人完成真實 LINE 登入。
- Vercel 環境變數唯讀核對顯示儲值開關、測試模式、測試帳號與店家 Grant 都只設定於指定 Preview 分支。正式環境尚未配置凱崴的獨立 Grant。
- 由凱崴本人以 LINE 登入，核對同一個正式 Person、LINE User ID 與有效的凱崴私團 Studio Membership，再配置正式 Grant 與店家通知接收者。正式設定不可沿用主揪的 Preview 測試 Grant 或測試帳號。
- 正式啟用前再核對 Firestore Rules 與交易明細索引狀態。索引啟用後驗收店家交易列表。正式站的店家端和玩家端要各完成 LINE 回跳與帳本讀取檢查。
- Preview 使用 `storedValueTestLedgers/kaiwei-private`。正式上線不複製測試會員、金額、交易、場次或設定。正式環境啟用前須核對測試模式關閉，啟用後以店家確認的正式方案初始化。操作維持 Firebase Spark 與 Vercel 免費方案。
- 正式入口預定為 [凱崴店家端](https://jly-host-system-eeso.vercel.app/pages/studio-stored-value.html?studio=kaiwei-private) 與 [玩家端](https://jly-host-system-eeso.vercel.app/pages/studio-member-card.html?studio=kaiwei-private)。目前尚未上線。
