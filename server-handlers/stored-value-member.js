"use strict";

const { getFirestore } = require("../services/firebase/admin");
const { readCookie, verifyMemberSession } = require("../services/line/member-session");
const { createFirestoreAdapter, selectStoredValueLedger } = require("../services/stored-value/firestore-adapter");
const Flags = require("../services/stored-value/feature-flags");
const Requests = require("../services/stored-value/requests");
const RateLimit = require("../services/stored-value/rate-limit");
const Commands = require("../services/stored-value/commands");
const Access = require("../services/stored-value/access");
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
    Flags.requireTesterSession(session.data);
    const body = req.body || {}, query = req.query || {};
    const studioId = M.studioId(req.method === "GET" ? (query.studio || query.studioId) : body.studioId);
    Flags.requireStudio(studioId);
    const lineUserId = txt(session.data.lineUserId), identityDb = getFirestore();
    if (Flags.testMode()) {
      if (session.data.provisional || !txt(session.data.profileId)) return send(res, 403, { success: false, error: "stored_value_test_access_denied" });
      Flags.requireTesterActor(await Access.authorize(identityDb, studioId, session.data.profileId, "stored_value.view"));
    }
    const db = selectStoredValueLedger(identityDb, Flags.testMode());
    const programSnap = await db.collection("storedValuePrograms").doc(studioId).get();
    const program = Commands.assertProgram(programSnap.exists ? programSnap.data() : null, studioId, { requireActive: true });
    const publicProgram = Commands.programView(program);

    if (req.method === "GET") {
      const binding = await db.collection("storedValueLineBindings").doc(M.lineKey(studioId, lineUserId)).get();
      if (!binding.exists) return send(res, 200, { success: true, state: "unbound", studioId, program: publicProgram });
      const link = binding.data() || {};
      if (link.studioId !== studioId) M.fail("stored_value_scope_invalid");
      if (link.status === "pending") return send(res, 200, { success: true, state: "pending", studioId, program: publicProgram });
      if (link.status !== "active") return send(res, 200, { success: true, state: "unbound", studioId, program: publicProgram });
      if (txt(query.type) === "transactions") {
        const limit = Math.min(Math.max(Number(query.limit) || 20, 1), 25);
        let history = db.collection("storedValueTransactionViews").where("studioId", "==", studioId)
          .where("cardId", "==", txt(link.cardId)).orderBy("createdAt", "desc").orderBy("operationId", "desc").limit(limit);
        const after = txt(query.after), afterId = txt(query.afterId);
        if (after || afterId) { M.isoDate(after); if (!afterId) M.fail("stored_value_transaction_cursor_invalid"); history = history.startAfter(after, afterId); }
        const snap = await history.get(), items = snap.docs.map(doc => ({ id: doc.id, ...doc.data() })), last = items[items.length - 1];
        return send(res, 200, { success: true, state: "claimed", studioId, program: publicProgram, items, next: items.length === limit && last ? { after: last.createdAt, afterId: last.operationId } : null, readModel: "storedValueTransactionViews" });
      }
      const card = await db.collection("storedValueCardViews").doc(txt(link.cardId)).get();
      if (!card.exists || card.data().studioId !== studioId) return send(res, 404, { success: false, error: "stored_value_card_view_missing" });
      const value = card.data() || {}, effective = M.isEffective(value, new Date().toISOString(), studioId);
      return send(res, 200, { success: true, state: "claimed", studioId, program: publicProgram, card: { ...value, effective, activationStatus: effective ? "active" : value.activationStatus } });
    }

    if (req.method !== "POST") { res.setHeader("Allow", "GET, POST"); return send(res, 405, { success: false, error: "method_not_allowed" }); }
    Flags.requireMutations();
    const action = txt(body.action), adapter = createFirestoreAdapter(db), now = new Date().toISOString();
    if (action === "claim") {
      await RateLimit.consumeClaimAttempt(db, { studioId, lineUserId, now });
      return send(res, 200, { success: true, studioId, ...await Requests.createClaimRequest(adapter, { studioId, lineUserId, memberNumber: body.memberNumber, operationId: body.operationId, now, displayName: session.data.displayName }) });
    }
    if (action === "request_debit") return send(res, 200, { success: true, studioId, ...await Requests.createDebitRequest(adapter, { studioId, cardId: body.cardId, lineUserId, operationId: body.operationId, now, note: body.note }) });
    if (action === "member_application") return send(res, 200, { success: true, studioId, ...await Requests.createMemberApplication(adapter, { studioId, lineUserId, operationId: body.operationId, now, name: body.name, contact: body.contact, note: body.note }) });
    if (action === "rebind") {
      await RateLimit.consumeClaimAttempt(db, { studioId, lineUserId, now });
      return send(res, 200, { success: true, studioId, ...await Requests.createRebindRequest(adapter, { studioId, lineUserId, memberNumber: body.memberNumber, operationId: body.operationId, now, displayName: session.data.displayName }) });
    }
    return send(res, 400, { success: false, error: "stored_value_member_action_invalid" });
  } catch (error) {
    const code = error.code || error.message || "stored_value_member_failed";
    const status = /disabled/.test(code) ? 503 : /permission|access|login/.test(code) ? 403 : 400;
    return send(res, status, { success: false, error: code });
  }
};
