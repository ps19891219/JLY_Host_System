"use strict";

const { getFirestore } = require("../services/firebase/admin");
const { createFirestoreAdapter, selectStoredValueLedger } = require("../services/stored-value/firestore-adapter");
const DebitSessions = require("../services/stored-value/debit-sessions");
const Notifications = require("../services/stored-value/notifications");
const { readStaffSession } = require("../services/stored-value/staff-session");
const Flags = require("../services/stored-value/feature-flags");
const Access = require("../services/stored-value/access");
const Live = require("../services/stored-value/live-updates");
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
    const query = req.query || {}, studioId = M.studioId(query.studio || query.studioId), identityDb = getFirestore();
    const session = readStaffSession(req, studioId, txt(process.env.LINE_CHANNEL_SECRET));
    if (!session.valid) return send(res, 401, { success: false, error: "formal_line_login_required" });
    if (session.data.provisional || !txt(session.data.profileId)) return send(res, 403, { success: false, error: "stored_value_permission_denied" });
    Flags.requireTesterSession(session.data, process.env, studioId);
    Flags.requireStudio(studioId);
    const actor = Flags.requireTesterActor(await Access.authorize(identityDb, studioId, session.data, "stored_value.view"));
    const db = selectStoredValueLedger(identityDb, Flags.testMode());
    const type = txt(query.type || "cards"), limit = Math.min(Math.max(Number(query.limit) || 20, 1), 25);
    if (type === "notifications") {
      if (!Flags.staffNotificationsEnabled(session.data.lineUserId)) return send(res, 403, { success: false, error: "stored_value_notifications_not_enabled" });
      return send(res, 200, { success: true, ...await Notifications.list(db, studioId) });
    }
    if (type === "settlement_batch_sessions") {
      if (!actor.permissions.some(permission => ["stored_value.issue", "stored_value.charge"].includes(permission))) {
        M.fail("stored_value_permission_denied");
      }
      const dates = [...new Set(txt(query.dates).split(",").filter(Boolean))];
      if (!dates.length || dates.length > 200) M.fail("stored_value_session_import_limit");
      const refs = dates.map(date => db.doc(DebitSessions.dayPath(studioId, date)));
      const docs = await db.getAll(...refs);
      const items = docs.map(doc => doc.data()).filter(day => day?.studioId === studioId)
        .flatMap(day => day.sessions);
      if (items.length > 200) M.fail("stored_value_session_import_limit");
      return send(res, 200, { success: true, items: items.sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time)) });
    }
    if (type === "settlement_sessions") {
      Flags.requireAdvanced();
      await Access.authorize(identityDb, studioId, session.data, "stored_value.charge");
      const day = (await db.doc(DebitSessions.dayPath(studioId, txt(query.date))).get()).data();
      return send(res, 200, { success: true, items: day?.studioId === studioId ? day.sessions : [] });
    }
    if (type === "settlement") {
      Flags.requireAdvanced();
      await Access.authorize(identityDb, studioId, session.data, "stored_value.charge");
      const view = await DebitSessions.settlementView(createFirestoreAdapter(db), studioId, txt(query.date), txt(query.sessionId));
      return send(res, 200, { success: true, view });
    }
    if (type === "issue_lookup") {
      await Access.authorize(identityDb, studioId, session.data, "stored_value.issue");
      const name = txt(query.name), number = txt(query.number);
      if ((!name && !number) || name.length > 80) M.fail("stored_value_applicant_name_invalid");
      const numberKey = number ? M.memberNumberKey(studioId, number) : null;
      const snapshots = name ? await Promise.all(["displayName", "playerName", "nickname"].map(field =>
        identityDb.collection("players").where(field, "==", name).limit(5).get())) : [];
      const candidates = new Map();
      for (const snap of snapshots) for (const person of snap.docs) {
        const value = person.data();
        candidates.set(person.id, { personId: person.id, name: txt(value.displayName || value.playerName || value.nickname) });
      }
      const index = numberKey ? await db.collection("storedValueMemberNumbers").doc(numberKey).get() : null;
      return send(res, 200, { success: true, candidates: [...candidates.values()], numberTaken: index?.exists === true });
    }
    if (type === "program") {
      const snap = await db.collection("storedValuePrograms").doc(studioId).get();
      return send(res, 200, { success: true, studioId, testMode: Flags.testMode(), advancedEnabled: Flags.advancedEnabled(),
        staffNotificationsEnabled: Flags.staffNotificationsEnabled(session.data.lineUserId), program: snap.exists ? Commands.programView(snap.data(), { includeHiddenPayment: true }) : null, readModel: "storedValuePrograms" });
    }
    if (type === "cards") {
      const term = Commands.normalizeMemberSearch(query.q);
      if ([...term].length > 12) M.fail("stored_value_search_too_long");
      let cards = db.collection("storedValueAdminViews").where("studioId", "==", studioId);
      if (term) cards = cards.where("searchTokens", "array-contains", term);
      cards = cards.orderBy("memberNumber").limit(limit);
      if (txt(query.after)) cards = cards.startAfter(txt(query.after));
      const snap = await cards.get(), items = snap.docs.map(doc => {
        const { searchTokens, ...card } = doc.data();
        return { id: doc.id, ...card };
      });
      return send(res, 200, { success: true, studioId, items, next: items.length === limit ? items[items.length - 1].memberNumber : null, readModel: "storedValueAdminViews" });
    }
    if (type === "pending") {
      const view = await db.collection("pendingActionStudioViews").doc(studioId).get();
      const pending = (view.exists && Array.isArray(view.data().actions) ? view.data().actions : [])
        .filter(row => row.responsibleStudioId === studioId && row.status === "pending" && txt(row.type).startsWith("stored_value_"));
      const cursor = txt(query.cursor), found = cursor ? pending.findIndex(row => row.id === cursor) : -1;
      const actions = pending.slice(found + 1, found + 1 + limit);
      const refs = actions.map(row => row.source).filter(source => source && allowedSources.has(source.type) && txt(source.id)).map(source => db.collection(source.type).doc(source.id));
      const docs = refs.length ? await db.getAll(...refs) : [];
      const details = Object.fromEntries(docs.filter(doc => doc.exists && doc.data().studioId === studioId).map(doc => [doc.id, { id: doc.id, ...doc.data() }]));
      return send(res, 200, { success: true, studioId, count: pending.length,
        next: found + 1 + actions.length < pending.length ? actions.at(-1)?.id || null : null,
        items: actions.map(action => ({ ...action, detail: details[action.id] || null })), readModel: "pendingActionStudioViews" });
    }
    if (type === "refund_quote") {
      const cardId = txt(query.cardId), transactionId = txt(query.transactionId);
      if (!cardId) M.fail("stored_value_card_required");
      const [card, original, reversal] = await Promise.all([
        db.collection("storedValueAdminViews").doc(cardId).get(),
        db.collection("storedValueTransactions").doc(M.transactionKey(studioId, transactionId)).get(),
        db.collection("storedValueReversals").doc(M.auditKey("reversal-target", studioId, transactionId)).get()
      ]);
      const entry = original.data();
      if (card.data()?.studioId !== studioId || entry?.studioId !== studioId ||
          entry?.cardId !== cardId || entry.type !== "purchase_debit") M.fail("stored_value_reversal_target_invalid");
      const refunded = reversal.exists ? (reversal.data().refundedAmount ?? entry.amount) : 0;
      return send(res, 200, { success: true, studioId, quote: {
        originalAmount: entry.amount, refunded, remaining: entry.amount - refunded, balance: card.data().balance
      } });
    }
    if (type === "transactions") {
      const cardId = txt(query.cardId);
      let history = db.collection("storedValueAdminTransactionViews").where("studioId", "==", studioId);
      if (cardId) {
        const card = await db.collection("storedValueAdminViews").doc(cardId).get();
        if (!card.exists || card.data().studioId !== studioId) M.fail("stored_value_card_missing");
        history = history.where("cardId", "==", cardId);
      }
      const date = txt(query.date);
      if (date) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) M.fail("stored_value_daily_date_invalid");
        const start = new Date(date + "T00:00:00+08:00");
        if (!Number.isFinite(start.getTime()) || Commands.taipeiAccountingDate(start.toISOString()) !== date) {
          M.fail("stored_value_daily_date_invalid");
        }
        const end = new Date(start.getTime() + 86400000);
        history = history.where("createdAt", ">=", start.toISOString()).where("createdAt", "<", end.toISOString());
      }
      history = history.orderBy("createdAt", "desc").orderBy("operationId", "desc").limit(limit);
      const after = txt(query.after), afterId = txt(query.afterId);
      if (after || afterId) { M.isoDate(after); if (!afterId) M.fail("stored_value_transaction_cursor_invalid"); history = history.startAfter(after, afterId); }
      const snap = await history.get(), items = snap.docs.map(doc => ({ id: doc.id, ...doc.data() })), last = items[items.length - 1];
      const debits = items.filter(item => item.type === "purchase_debit");
      if (debits.length) {
        const refs = debits.map(item => db.collection("storedValueReversals")
          .doc(M.auditKey("reversal-target", studioId, item.operationId)));
        const reversals = await db.getAll(...refs);
        const byId = new Map(reversals.map(doc => [doc.id, doc]));
        debits.forEach((item, index) => {
          const reversal = byId.get(refs[index].id);
          const refunded = reversal?.exists ? (reversal.data().refundedAmount ?? item.amount) : 0;
          item.refundableAmount = Math.max(0, item.amount - refunded);
        });
      }
      if (!cardId && items.length) {
        const ids = [...new Set(items.map(item => item.cardId).filter(Boolean))];
        const cards = ids.length ? await db.getAll(...ids.map(id => db.collection("storedValueAdminViews").doc(id))) : [];
        const members = new Map(cards.filter(doc => doc.exists && doc.data().studioId === studioId)
          .map(doc => [doc.id, doc.data()]));
        for (const item of items) {
          const member = members.get(item.cardId);
          item.memberNumber = member?.memberNumber || null;
          item.holderName = member?.holderName || null;
        }
      }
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
