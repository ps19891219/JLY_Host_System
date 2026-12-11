"use strict";

const { getFirestore } = require("../services/firebase/admin");
const { readCookie, verifyMemberSession } = require("../services/line/member-session");
const { createFirestoreAdapter } = require("../services/stored-value/firestore-adapter");
const Flags = require("../services/stored-value/feature-flags");
const Requests = require("../services/stored-value/requests");
const RateLimit = require("../services/stored-value/rate-limit");
const M = require("../services/stored-value/model");

const txt = value => String(value == null ? "" : value).trim();
const send = (res, status, body) => {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "private, no-store");
  res.end(JSON.stringify(body));
};

module.exports = async function storedValueMember(req, res) {
  try {
    Flags.requireEnabled();
    const session = verifyMemberSession(readCookie(req), txt(process.env.LINE_CHANNEL_SECRET));
    if (!session.valid) return send(res, 401, { success: false, error: "line_login_required" });
    const lineUserId = txt(session.data.lineUserId), db = getFirestore();

    if (req.method === "GET") {
      const binding = await db.collection("storedValueLineBindings").doc(M.lineKey(lineUserId)).get();
      if (!binding.exists) return send(res, 200, { success: true, state: "unbound", studioId: M.STUDIO_ID });
      const link = binding.data() || {};
      if (link.status === "pending") return send(res, 200, { success: true, state: "pending", studioId: M.STUDIO_ID });
      if (link.status !== "active") return send(res, 200, { success: true, state: "unbound", studioId: M.STUDIO_ID });
      if (txt(req.query && req.query.type) === "transactions") {
        const limit = Math.min(Math.max(Number(req.query && req.query.limit) || 20, 1), 25);
        let query = db.collection("storedValueTransactionViews").where("studioId", "==", M.STUDIO_ID)
          .where("cardId", "==", txt(link.cardId)).orderBy("createdAt", "desc").orderBy("operationId", "desc").limit(limit);
        const after = txt(req.query && req.query.after), afterId = txt(req.query && req.query.afterId);
        if (after || afterId) { M.isoDate(after); if (!afterId) M.fail("stored_value_transaction_cursor_invalid"); query = query.startAfter(after, afterId); }
        const snap = await query.get(), items = snap.docs.map(doc => ({ id: doc.id, ...doc.data() })), last = items[items.length - 1];
        return send(res, 200, { success: true, state: "claimed", studioId: M.STUDIO_ID, items,
          next: items.length === limit && last ? { after: last.createdAt, afterId: last.operationId } : null, readModel: "storedValueTransactionViews" });
      }
      const card = await db.collection("storedValueCardViews").doc(txt(link.cardId)).get();
      if (!card.exists) return send(res, 404, { success: false, error: "stored_value_card_view_missing" });
      const value = card.data() || {}, effective = M.isEffective(value, new Date().toISOString());
      return send(res, 200, { success: true, state: "claimed", studioId: M.STUDIO_ID, card: { ...value, effective, activationStatus: effective ? "active" : value.activationStatus } });
    }

    if (req.method !== "POST") { res.setHeader("Allow", "GET, POST"); return send(res, 405, { success: false, error: "method_not_allowed" }); }
    Flags.requireMutations();
    const body = req.body || {}, action = txt(body.action), adapter = createFirestoreAdapter(db), now = new Date().toISOString();
    if (action === "claim") { await RateLimit.consumeClaimAttempt(db, { lineUserId, now }); return send(res, 200, { success: true, ...await Requests.createClaimRequest(adapter, { lineUserId, memberNumber: body.memberNumber, operationId: body.operationId, now, displayName: session.data.displayName }) }); }
    if (action === "request_debit") return send(res, 200, { success: true, ...await Requests.createDebitRequest(adapter, { cardId: body.cardId, lineUserId, operationId: body.operationId, now, note: body.note }) });
    if (action === "member_application") return send(res, 200, { success: true, ...await Requests.createMemberApplication(adapter, { lineUserId, operationId: body.operationId, now, name: body.name, contact: body.contact, note: body.note }) });
    if (action === "rebind") { await RateLimit.consumeClaimAttempt(db, { lineUserId, now }); return send(res, 200, { success: true, ...await Requests.createRebindRequest(adapter, { lineUserId, memberNumber: body.memberNumber, operationId: body.operationId, now, displayName: session.data.displayName }) }); }
    return send(res, 400, { success: false, error: "stored_value_member_action_invalid" });
  } catch (error) {
    const code = error.code || error.message || "stored_value_member_failed";
    const status = /disabled/.test(code) ? 503 : /permission|access|login/.test(code) ? 403 : 400;
    return send(res, status, { success: false, error: code });
  }
};
