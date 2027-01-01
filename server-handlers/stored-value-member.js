"use strict";

const { getFirestore } = require("../services/firebase/admin");
const { readCookie, verifyMemberSession } = require("../services/line/member-session");
const { createFirestoreAdapter, selectStoredValueLedger } = require("../services/stored-value/firestore-adapter");
const Flags = require("../services/stored-value/feature-flags");
const Requests = require("../services/stored-value/requests");
const RateLimit = require("../services/stored-value/rate-limit");
const Commands = require("../services/stored-value/commands");
const { resolveCanonicalPerson } = require("../services/play-history/access");
const Access = require("../services/stored-value/access");
const M = require("../services/stored-value/model");
const DebitSessions = require("../services/stored-value/debit-sessions");
const Notifications = require("../services/stored-value/notifications");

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
      Flags.requireTesterActor(await Access.authorize(identityDb, studioId, session.data, "stored_value.view"));
    }
    const db = selectStoredValueLedger(identityDb, Flags.testMode());
    const allowTestDates = process.env.VERCEL_ENV === "preview" && Flags.testMode();
    const programSnap = await db.collection("storedValuePrograms").doc(studioId).get();
    const program = Commands.assertProgram(programSnap.exists ? programSnap.data() : null, studioId, { requireActive: true });
    const publicProgram = Commands.programView(program);

    const hostPersonId = async () => {
      Flags.requireAdvanced();
      if (session.data.provisional || !txt(session.data.profileId)) M.fail("stored_value_host_access_denied");
      return (await resolveCanonicalPerson(identityDb, session.data.profileId)).id;
    };
    if (req.method === "GET") {
      if (txt(query.type) === "host_sessions") {
        const personId = await hostPersonId();
        const date = txt(query.date);
        const [assignedSnap, scheduleSnap] = await db.getAll(
          db.doc(DebitSessions.hostDayPath(studioId, date, personId)), db.doc(DebitSessions.dayPath(studioId, date)));
        const assigned = assignedSnap.data(), schedule = scheduleSnap.data();
        const ids = new Set(assigned?.studioId === studioId && assigned.hostPersonId === personId ? assigned.items.map(item => item.id) : []);
        const items = schedule?.studioId === studioId ? schedule.sessions.filter(item => ids.has(item.id) && item.status !== "cancelled") : [];
        return send(res, 200, { success: true, items });
      }
      if (txt(query.type) === "host_settlement") {
        const view = await DebitSessions.settlementView(createFirestoreAdapter(db), studioId, txt(query.date), txt(query.sessionId), await hostPersonId());
        return send(res, 200, { success: true, view, allowTestDates });
      }

      if (txt(query.type) === "notifications") {
        if (!lineUserId) M.fail("stored_value_line_identity_required");
        return send(res, 200, { success: true, ...await Notifications.list(db, studioId, lineUserId) });
      }
      if (txt(query.type) === "requests") {
        if (!lineUserId) M.fail("stored_value_line_identity_required");
        const sources = [
          ["storedValueClaimRequests", "claim"],
          ["storedValueMemberApplications", "application"],
          ["storedValueDebitRequests", "debit"]
        ];
        const rows = await Promise.all(sources.map(async ([name, fallback]) => {
          const snapshot = await db.collection(name).where("studioId", "==", studioId)
            .where("lineUserId", "==", lineUserId).orderBy("createdAt", "desc").limit(20).get();
          return snapshot.docs.map(doc => {
            const item = doc.data();
            return { id: doc.id, kind: item.kind || fallback, status: item.status, createdAt: item.createdAt,
              amount: item.amount ?? item.quotedAmount ?? null,
              ...(fallback === "debit" ? { note: item.note || "", sessionStartsAt: item.sessionStartsAt ?? null } : {}) };
          });
        }));
        const items = rows.flat().sort((left, right) => right.createdAt.localeCompare(left.createdAt));
        return send(res, 200, { success: true, studioId, items });
      }
      const binding = await db.collection("storedValueLineBindings").doc(M.lineKey(studioId, lineUserId)).get();
      if (!binding.exists) return send(res, 200, { success: true, state: "unbound", studioId, program: publicProgram });
      const link = binding.data() || {};
      if (link.studioId !== studioId) M.fail("stored_value_scope_invalid");
      if (link.status === "pending") return send(res, 200, { success: true, state: "pending", studioId, program: publicProgram });
      if (link.status !== "active") return send(res, 200, { success: true, state: "unbound", studioId, program: publicProgram });
      if (txt(query.type) === "debit_sessions") {
        if (!allowTestDates && query.date !== M.taipeiDate(new Date().toISOString())) return send(res, 200, { success: true, items: [] });
        const snapshot = await db.doc(DebitSessions.dayPath(studioId, query.date)).get();
        const day = snapshot.data();
        return send(res, 200, { success: true, items: day?.studioId === studioId ? day.sessions.filter(item => item.status !== "cancelled" && item.debitOpen === true) : [] });
      }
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
    if (action === "verify_manual_debit") {
      if (!lineUserId || !program.manualDebitEnabled) M.fail("stored_value_manual_access_denied");
      await RateLimit.consumeClaimAttempt(db, {studioId, lineUserId: "manual:" + lineUserId, now});
      await adapter.transact(tx => require("../services/stored-value/manual-debit").verify(tx, studioId, body.employeePassword));
      return send(res, 200, {success:true});
    }
    if (action === "check_host_payment") {
      const result = await DebitSessions.checkSessionPayment(adapter, studioId, { ...body, hostPersonId: await hostPersonId(), now });
      return send(res, 200, { success: true, ...result });
    }
    if (action === "set_host_intake") {
      const result = await DebitSessions.setSessionIntake(adapter, studioId, { ...body, hostPersonId: await hostPersonId(), now, allowTestDates });
      return send(res, 200, { success: true, ...result });
    }
    if (action === "submit_host_settlement") {
      const result = await DebitSessions.submitSettlement(adapter, studioId, { ...body, hostPersonId: await hostPersonId(), now });
      return send(res, 200, { success: true, ...result });
    }
    if (action === "read_all_notifications") {
      return send(res, 200, { success: true, ...await Notifications.markAllRead(db, studioId, lineUserId, now) });
    }
    if (action === "read_notification") {
      if (!lineUserId) M.fail("stored_value_line_identity_required");
      return send(res, 200, { success: true, ...await Notifications.markRead(db, studioId, lineUserId, body.id, now) });
    }
    if (action === "request_purchase") return send(res, 200, { success: true, studioId, ...await Requests.createMemberApplication(adapter, {
      studioId, lineUserId, operationId: body.operationId, now, name: body.name, contact: body.contact,
      note: body.note, paymentMethod:body.paymentMethod, purchase: true, verifiedProfileId: session.data.provisional ? "" : session.data.profileId
    }) });
    if (action === "request_topup") return send(res, 200, { success: true, studioId, ...await Requests.createTopupRequest(adapter, { studioId, cardId: body.cardId, lineUserId, operationId: body.operationId, now, amount: body.amount, paymentSuffix: body.paymentSuffix, paymentMethod:body.paymentMethod }) });
    if (action === "claim") {
      const claimedName = txt(body.claimedName);
      if (!claimedName || claimedName.length > 80) M.fail("stored_value_applicant_name_invalid");
      await RateLimit.consumeClaimAttempt(db, { studioId, lineUserId, now });
      return send(res, 200, { success: true, studioId, ...await Requests.createClaimRequest(adapter, { studioId, lineUserId, memberNumber: body.memberNumber, operationId: body.operationId, now, displayName: session.data.displayName, claimedName }) });
    }
    if (action === "request_debit" && !txt(body.sessionId)) {
      if (typeof body.employeePassword !== "string" || !body.employeePassword) M.fail("stored_value_manual_access_denied");
      await RateLimit.consumeClaimAttempt(db, {studioId, lineUserId: "manual:" + lineUserId, now});
      if (!txt(body.note) || body.originalPrice == null) M.fail("stored_value_consumption_item_required");
      M.isoDate(body.sessionStartsAt);
    }
    if (action === "request_debit") return send(res, 200, { success: true, studioId, ...await Requests.createDebitRequest(adapter, { studioId, cardId: body.cardId, lineUserId, operationId: body.operationId, now, sessionId: body.sessionId, sessionDate: body.sessionDate, expectedPrice: body.expectedPrice, requireOpen: true, allowTestDates, paymentMode: body.paymentMode ?? "balance", manualPassword: !txt(body.sessionId) ? body.employeePassword : null, paymentMethod: body.paymentMethod, topupAmount: body.topupAmount, note: body.note, originalPrice: body.originalPrice, sessionStartsAt: body.sessionStartsAt }) });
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
