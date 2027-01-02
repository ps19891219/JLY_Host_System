"use strict";

const { getFirestore } = require("../services/firebase/admin");
const { readStaffSession } = require("../services/stored-value/staff-session");
const { createFirestoreAdapter, selectStoredValueLedger, resetStoredValueTestLedger } = require("../services/stored-value/firestore-adapter");
const { resolveCanonicalPerson } = require("../services/play-history/access");
const Flags = require("../services/stored-value/feature-flags");
const Access = require("../services/stored-value/access");
const Commands = require("../services/stored-value/commands");
const Reviews = require("../services/stored-value/reviews");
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
const permission = {
  read_notification: "stored_value.view",
  approve_purchase: "stored_value.issue",
  approve_topup_request: "stored_value.adjust",
  reject_topup_request: "stored_value.adjust",
  reset_test_ledger: "stored_value.adjust",
  configure_manual_debit: "stored_value.issue",
  configure_settlement: "stored_value.issue", confirm_settlement: "stored_value.charge", return_settlement: "stored_value.charge",
  assign_debit_sessions: "stored_value.issue",
  update_debit_sessions: "stored_value.issue",
  import_debit_sessions: "stored_value.issue",
  configure_program: "stored_value.issue", issue: "stored_value.issue", credit: "stored_value.adjust",
  debit: "stored_value.charge", reverse: "stored_value.adjust", refund_topup: "stored_value.adjust",
  update_activation: "stored_value.issue", update_card_status: "stored_value.issue", approve_claim: "stored_value.issue", reject_claim: "stored_value.issue",
  approve_rebind: "stored_value.issue", reject_rebind: "stored_value.issue",
  approve_member_application: "stored_value.issue", approve_debit_request: "stored_value.charge",
  reject_debit_request: "stored_value.charge", reject_member_application: "stored_value.issue"
};

module.exports = async function storedValueAdminAction(req, res) {
  try {
    if (req.method !== "POST") { res.setHeader("Allow", "POST"); return send(res, 405, { success: false, error: "method_not_allowed" }); }
    Flags.requireMutations();
    const body = req.body || {}, action = txt(body.action), required = permission[action], studioId = M.studioId(body.studioId);
    const session = readStaffSession(req, studioId, txt(process.env.LINE_CHANNEL_SECRET));
    if (!session.valid) return send(res, 401, { success: false, error: "formal_line_login_required" });
    if (session.data.provisional || !txt(session.data.profileId)) return send(res, 403, { success: false, error: "stored_value_permission_denied" });
    Flags.requireTesterSession(session.data, process.env, studioId);
    Flags.requireStudio(studioId);
    if (!required) return send(res, 400, { success: false, error: "stored_value_admin_action_invalid" });
    const db = getFirestore(), actor = Flags.requireTesterActor(await Access.authorize(db, studioId, session.data, required));
    if (action === "reset_test_ledger") {
      if (!Flags.testMode() || studioId !== "kaiwei-private" || body.confirmation !== "RESET_TEST_LEDGER") {
        return send(res, 403, { success: false, error: "stored_value_test_reset_denied" });
      }
      return send(res, 200, { success: true, studioId, result: await resetStoredValueTestLedger(db) });
    }
    const adapter = createFirestoreAdapter(selectStoredValueLedger(db, Flags.testMode())), now = new Date().toISOString();
    if (action === "read_notification") {
      if (!Flags.staffNotificationsEnabled(session.data.lineUserId)) return send(res, 403, { success: false, error: "stored_value_notifications_not_enabled" });
      return send(res, 200, { success: true, result: await Notifications.markRead(selectStoredValueLedger(db, Flags.testMode()), studioId, null, body.id, now) });
    }
    if (["configure_settlement", "confirm_settlement", "return_settlement"].includes(action)) Flags.requireAdvanced();
    let result;
    if (action === "configure_manual_debit") result = await require("../services/stored-value/manual-debit").configure(
      adapter, { studioId, enabled: body.enabled, password: body.password, actor, now });
    if (action === "configure_settlement") {
      const host = await resolveCanonicalPerson(db, body.hostPersonId);
      result = await DebitSessions.configureSettlement(adapter, studioId, { ...body, hostPersonId: host.id, actor, now });
    }
    if (action === "confirm_settlement") result = await DebitSessions.confirmSettlement(adapter, studioId, { ...body, actor, now });
    if (action === "return_settlement") result = await DebitSessions.returnSettlement(adapter, studioId, { ...body, actor, now });
    if (action === "import_debit_sessions" || action === "assign_debit_sessions") {
      const host = txt(body.hostPersonId) ? await resolveCanonicalPerson(db, body.hostPersonId) : null;
      result = action === "import_debit_sessions"
        ? await DebitSessions.importSessions(adapter, studioId, body.rows, actor, now, host?.id, body.acceptOverlap === true)
        : await DebitSessions.assignSessions(adapter, studioId, { rows: body.rows, hostPersonId: host?.id, actor, now });
    }
    if (action === "update_debit_sessions") result = await DebitSessions.updateSessions(adapter, studioId, { ...body, actor, now });
    if (action === "configure_program") result = await Commands.configureProgram(adapter, { ...body, studioId, actor, now });
    if (action === "issue") {
      if (body.createPerson === true && !txt(body.personId)) {
        result = await Commands.issueCardForNewPerson(adapter, { ...body, studioId, holderName: body.name, actor, now });
      } else {
        const person = await resolveCanonicalPerson(db, body.personId), profile = person.profile || {};
        result = await Commands.issueCard(adapter, { ...body, studioId, personId: person.id, personAliases: person.aliases, holderName: txt(profile.displayName || profile.nickname || profile.playerName || profile.lineDisplayName), actor, now });
      }
    }
    if (action === "credit") result = await Commands.postCredit(adapter, { ...body, studioId, actor, now });
    if (action === "approve_topup_request") result = await Reviews.approveTopupRequest(adapter, { ...body, studioId, actor, now });
    if (action === "reject_topup_request") result = await Reviews.rejectRequest(adapter, { ...body, studioId, kind: "topup", actor, now });
    if (action === "debit") {
      if (!txt(body.workId)) M.fail("stored_value_consumption_item_required");
      const sessionStartsAt = M.isoDate(body.sessionStartsAt);
      result = await Commands.executeStoredValueDebit(adapter, { ...body, studioId, actor, now, sessionId: null, sessionStartsAt, calculateDiscount: true });
    }
    if (action === "reverse") result = await Commands.reversePurchase(adapter, { ...body, studioId, actor, now });
    if (action === "refund_topup") result = await Commands.refundTopup(adapter, { ...body, studioId, actor, now });
    if (action === "update_activation") result = await Commands.updateActivation(adapter, { ...body, studioId, actor, now });
    if (action === "update_card_status") result = await Commands.updateCardStatus(adapter, { ...body, studioId, actor, now, action: body.cardStatusAction });
    if (action === "approve_claim") result = await Reviews.approveClaim(adapter, { ...body, studioId, actor, now });
    if (action === "reject_claim") result = await Reviews.rejectRequest(adapter, { ...body, studioId, kind: "claim", actor, now });
    if (action === "approve_rebind") result = await Reviews.approveRebind(adapter, { ...body, studioId, actor, now });
    if (action === "reject_rebind") result = await Reviews.rejectRequest(adapter, { ...body, studioId, kind: "rebind", actor, now });
    if (action === "approve_member_application") {
      const person = await resolveCanonicalPerson(db, body.personId);
      result = await Reviews.approveMemberApplication(adapter, { ...body, studioId, personId: person.id, actor, now });
    }
    if (action === "approve_purchase") {
      const createPerson = body.createPerson === true;
      const person = createPerson ? null : await resolveCanonicalPerson(db, body.personId);
      result = await Reviews.approvePurchase(adapter, {
        studioId, actor, now, createPerson, personId: person?.id, personAliases: person?.aliases,
        requestId: body.requestId, number: body.number, operationId: body.operationId, paymentReference: body.paymentReference
      });
    }
    if (action === "approve_debit_request") result = await Reviews.approveDebitRequest(adapter, { ...body, studioId, actor, now });
    if (action === "reject_debit_request") result = await Reviews.rejectRequest(adapter, { ...body, studioId, kind: "debit", actor, now });
    if (action === "reject_member_application") result = await Reviews.rejectRequest(adapter, { ...body, studioId, kind: "application", actor, now });
    return send(res, 200, { success: true, studioId, result });
  } catch (error) {
    const code = error.code || error.message || "stored_value_admin_failed";
    const status = /disabled/.test(code) ? 503 : /permission|login/.test(code) ? 403 : 400;
    return send(res, status, { success: false, error: code });
  }
};
