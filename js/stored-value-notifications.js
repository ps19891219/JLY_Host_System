(function () {
  "use strict";

  const labels = {
    claim_request: "新會員卡認領", purchase_request: "新購卡申請",
    topup_request: "新儲值申請", debit_request: "新扣抵申請",
    purchase_completed: "購卡完成", claim_completed: "會員認領成功",
    topup_completed: "儲值完成", debit_completed: "扣款完成",
    refund_completed: "退款已退回會員卡", request_rejected: "申請未通過"
  };

  window.createStoredValueInbox = function ({ load, markRead, open, onRefresh }) {
    const panel = document.getElementById("storedValueInbox");
    const count = document.getElementById("storedValueUnread");
    const list = document.getElementById("storedValueNotificationList");
    async function refresh() {
      try {
        const data = await load();
        panel.hidden = false;
        count.textContent = data.unread;
        list.replaceChildren();
        for (const item of data.items) {
          const button = document.createElement("button");
          button.type = "button";
          button.className = "gray";
          const date = new Date(item.createdAt).toLocaleString("zh-TW", { timeZone: "Asia/Taipei" });
          const title = `${item.readAt ? "" : "未讀 · "}${labels[item.type] || "會員卡通知"}`;
          if (panel.tagName === "SECTION" || panel.classList.contains("member-inbox")) {
            button.classList.add("notification-item");
            const heading = document.createElement("strong");
            const timestamp = document.createElement("small");
            heading.textContent = title;
            timestamp.textContent = date;
            button.append(heading, timestamp);
          } else {
            button.textContent = `${title}｜${date}`;
          }
          button.onclick = async () => {
            button.disabled = true;
            try {
              if (!item.readAt) await markRead(item.id);
              await open(item);
              await refresh();
            } catch {
              button.disabled = false;
              button.textContent = "無法開啟通知，請重試";
            }
          };
          list.append(button);
        }
        if (!data.items.length) list.textContent = "目前沒有通知。";
        onRefresh?.(data, labels);
      } catch {
        list.textContent = "暫時無法讀取通知。";
      }
    }
    panel.addEventListener("toggle", () => { if (panel.open) refresh(); });
    return refresh;
  };
})();
