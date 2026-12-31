"use strict";

const M = require("./model");
const collection = "storedValueNotificationOutbox";

function audienceKey(studioId, lineUserId = null) {
  return lineUserId ? M.lineKey(studioId, lineUserId) : `staff:${M.studioId(studioId)}`;
}

function enqueue(tx, { studioId, eventId, type, targetId, now, lineUserId = null }) {
  const audience = audienceKey(studioId, lineUserId);
  const id = M.auditKey("notification-" + type, studioId, eventId);
  tx.create(`${collection}/${id}`, { studioId, audience, type, targetId, createdAt: now, readAt: null });
}

async function list(db, studioId, lineUserId = null) {
  const inbox = db.collection(collection).where("studioId", "==", studioId)
    .where("audience", "==", audienceKey(studioId, lineUserId));
  const [page, unread] = await Promise.all([
    inbox.orderBy("createdAt", "desc").limit(25).get(),
    inbox.where("readAt", "==", null).count().get()
  ]);
  return { items: page.docs.map(doc => {
    const { type, targetId, createdAt, readAt } = doc.data();
    return { id: doc.id, type, targetId, createdAt, readAt };
  }), unread: unread.data().count };
}

async function markRead(db, studioId, lineUserId, id, now) {
  if (!/^[a-f0-9]{64}$/.test(id || "")) M.fail("stored_value_notification_invalid");
  const ref = db.collection(collection).doc(id);
  return db.runTransaction(async tx => {
    const row = (await tx.get(ref)).data();
    if (!row || row.studioId !== studioId || row.audience !== audienceKey(studioId, lineUserId)) M.fail("stored_value_notification_access_denied");
    if (!row.readAt) tx.update(ref, { readAt: now });
    return { id, readAt: row.readAt || now };
  });
}

module.exports = { enqueue, list, markRead };
