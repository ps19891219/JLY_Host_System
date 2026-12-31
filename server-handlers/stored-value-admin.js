"use strict";

const { getFirestore } = require("../services/firebase/admin");
const { selectStoredValueLedger } = require("../services/stored-value/firestore-adapter");
const { readCookie, verifyMemberSession } = require("../services/line/member-session");
const Flags = require("../services/stored-value/feature-flags");
const Access = require("../services/stored-value/access");
const Commands = require("../services/stored-value/commands");
const M = require("../services/stored-value/model");

const txt = value => String(value == null ? "" : value).trim();
const send = (res, status, body) => {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "private, no-store");
  res.end(JSON.stringify(body));
};
const allowedSources = new Set(["storedValueClaimRequests", "storedValueDebitRequests", "storedValueMemberApplications", "storedValueRebindRequests"]);

module.exports = async function storedValueAdmin(req, res) {
  try {
    if (req.method !== "GET") { res.setHeader("Allow", "GET"); return send(res, 405, { success: false, error: "method_not_allowed" }); }
    Flags.requireEnabled();
    const session = verifyMemberSession(readCookie(req), txt(process.env.LINE_CHANNEL_SECRET));
    if (!session.valid || session.data.provisional || !txt(session.data.profileId)) return send(res, 401, { success: false, error: "formal_line_login_required" });
    Flags.requireTesterSession(session.data);
    const query = req.query || {}, studioId = M.studioId(query.studio || query.studioId), identityDb = getFirestore();
    Flags.requireStudio(studioId);
    Flags.requireTesterActor(await Access.authorize(identityDb, studioId, session.data.profileId, "stored_value.view"));
    const db = selectStoredValueLedger(identityDb, Flags.testMode());
    const type = txt(query.type || "cards"), limit = Math.min(Math.max(Number(query.limit) || 20, 1), 25);
    if (type === "program") {
      const snap = await db.collection("storedValuePrograms").doc(studioId).get();
      return send(res, 200, { success: true, studioId, testMode: Flags.testMode(), program: snap.exists ? Commands.programView(snap.data()) : null, readModel: "storedValuePrograms" });
    }
    if (type === "cards") {
      let cards = db.collection("storedValueAdminViews").where("studioId", "==", studioId).orderBy("memberNumber").limit(limit);
      if (txt(query.after)) cards = cards.startAfter(txt(query.after));
      const snap = await cards.get(), items = snap.docs.map(doc => ({ id: doc.id, ...doc.data() }));
      return send(res, 200, { success: true, studioId, items, next: items.length === limit ? items[items.length - 1].memberNumber : null, readModel: "storedValueAdminViews" });
    }
    if (type === "pending") {
      const view = await db.collection("pendingActionStudioViews").doc(studioId).get();
      const actions = (view.exists && Array.isArray(view.data().actions) ? view.data().actions : [])
        .filter(row => row.responsibleStudioId === studioId && txt(row.type).startsWith("stored_value_")).slice(0, 25);
      const refs = actions.map(row => row.source).filter(source => source && allowedSources.has(source.type) && txt(source.id)).map(source => db.collection(source.type).doc(source.id));
      const docs = refs.length ? await db.getAll(...refs) : [];
      const details = Object.fromEntries(docs.filter(doc => doc.exists && doc.data().studioId === studioId).map(doc => [doc.id, { id: doc.id, ...doc.data() }]));
      return send(res, 200, { success: true, studioId, items: actions.map(action => ({ ...action, detail: details[action.id] || null })), readModel: "pendingActionStudioViews" });
    }
    if (type === "transactions") {
      const cardId = txt(query.cardId);
      if (!cardId) M.fail("stored_value_card_required");
      const card = await db.collection("storedValueAdminViews").doc(cardId).get();
      if (!card.exists || card.data().studioId !== studioId) M.fail("stored_value_card_missing");
      let history = db.collection("storedValueAdminTransactionViews").where("studioId", "==", studioId).where("cardId", "==", cardId)
        .orderBy("createdAt", "desc").orderBy("operationId", "desc").limit(limit);
      const after = txt(query.after), afterId = txt(query.afterId);
      if (after || afterId) { M.isoDate(after); if (!afterId) M.fail("stored_value_transaction_cursor_invalid"); history = history.startAfter(after, afterId); }
      const snap = await history.get(), items = snap.docs.map(doc => ({ id: doc.id, ...doc.data() })), last = items[items.length - 1];
      return send(res, 200, { success: true, studioId, items, next: items.length === limit && last ? { after: last.createdAt, afterId: last.operationId } : null, readModel: "storedValueAdminTransactionViews" });
    }
    if (type === "daily") {
      const date = txt(query.date);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) M.fail("stored_value_daily_date_invalid");
      const snap = await db.collection("storedValueDailyViews").doc(Commands.dailyViewId(studioId, date)).get();
      const value = snap.exists ? snap.data() : { studioId, date, credit: 0, debit: 0, count: 0 };
      if (value.studioId !== studioId) M.fail("stored_value_scope_invalid");
      return send(res, 200, { success: true, studioId, daily: value, readModel: "storedValueDailyViews" });
    }
    if (type === "card") {
      const cardId = txt(query.cardId);
      if (!cardId) M.fail("stored_value_card_required");
      const snap = await db.collection("storedValueAdminViews").doc(cardId).get();
      if (!snap.exists || snap.data().studioId !== studioId) return send(res, 404, { success: false, error: "stored_value_card_missing" });
      return send(res, 200, { success: true, studioId, card: { id: snap.id, ...snap.data() }, readModel: "storedValueAdminViews" });
    }
    return send(res, 400, { success: false, error: "stored_value_admin_query_invalid" });
  } catch (error) {
    const code = error.code || error.message || "stored_value_admin_read_failed";
    const status = /disabled/.test(code) ? 503 : /permission|login/.test(code) ? 403 : 400;
    return send(res, status, { success: false, error: code });
  }
};
