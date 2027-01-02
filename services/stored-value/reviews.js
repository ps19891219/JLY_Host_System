"use strict";

const M = require("./model");
const DebitSessions = require("./debit-sessions");
const Notifications = require("./notifications");
const Commands = require("./commands");

const path = (collection, id) => `${collection}/${String(id)}`;
const txt = value => String(value == null ? "" : value).trim();

function requireActor(actor, permission, studioId) {
  const scope = M.studioId(studioId);
  if (!actor || actor.studioId !== scope || !actor.personId || actor.active !== true ||
      !Array.isArray(actor.permissions) || !actor.permissions.includes(permission)) M.fail("stored_value_permission_denied");
  return scope;
}

function withoutPending(view, requestId, now, studioId) {
  const scope = M.studioId(studioId);
  const base = view || { schemaVersion: 1, viewType: "pending_action_studio", studioId: scope, actions: [] };
  if (base.studioId !== scope) M.fail("stored_value_scope_invalid");
  const actions = (Array.isArray(base.actions) ? base.actions : []).filter(row => row.id !== requestId);
  return { ...base, actions, count: actions.length, builtAt: now };
}

function resolvedAction(action, status, actor, now) {
  return { ...action, status, resolvedBy: actor.personId, resolvedAt: now, updatedAt: now };
}

async function approveClaim(db, { studioId, requestId, operationId, actor, now }) {
  const scope = requireActor(actor, "stored_value.issue", studioId), rawOperationId = M.validateOperationId(operationId);
  M.isoDate(now);
  return db.transact(async tx => {
    const requestPath = path("storedValueClaimRequests", requestId), operationPath = path("storedValueOperations", M.operationKey(scope, rawOperationId));
    const [request, action, pending, operation] = await Promise.all([
      tx.get(requestPath), tx.get(path("pendingActions", requestId)), tx.get(path("pendingActionStudioViews", scope)), tx.get(operationPath)
    ]);
    if (!request || request.studioId !== scope || !action || action.responsibleStudioId !== scope) M.fail("stored_value_claim_request_missing");
    if (request.status === "approved") return { cardId: request.cardId, status: "approved", idempotent: true };
    if (request.status !== "pending") M.fail("stored_value_claim_request_not_pending");
    if (operation) M.fail("stored_value_operation_conflict");
    const bindingPath = path("storedValueLineBindings", M.lineKey(scope, request.lineUserId));
    const [card, binding] = await Promise.all([tx.get(path("storedValueCards", request.cardId)), tx.get(bindingPath)]);
    if (!card || card.studioId !== scope || card.memberNumber !== request.memberNumber) M.fail("stored_value_card_missing");
    if (card.claimStatus !== "unclaimed" || card.claimedLineUserId) M.fail("stored_value_card_already_claimed");
    if (binding && (binding.studioId !== scope || binding.status === "active" || binding.cardId !== card.cardId)) M.fail("stored_value_line_already_bound");
    const nextCard = { ...card, claimStatus: "claimed", claimedLineUserId: request.lineUserId, claimedAt: now, claimedBy: actor.personId, updatedAt: now, version: (card.version || 0) + 1 };
    tx.set(path("storedValueCards", card.cardId), nextCard);
    tx.set(path("storedValueCardViews", card.cardId), Commands.view(nextCard));
    tx.set(path("storedValueAdminViews", card.cardId), Commands.adminCardView(nextCard));
    tx.set(bindingPath, { studioId: scope, lineKey: M.lineKey(scope, request.lineUserId), lineUserId: request.lineUserId, personId: card.personId, cardId: card.cardId, status: "active", approvedAt: now, approvedBy: actor.personId });
    Notifications.enqueue(tx, { studioId: scope, eventId: requestId, type: "claim_completed", targetId: requestId, now, lineUserId: request.lineUserId });
    tx.set(requestPath, { ...request, status: "approved", approvedAt: now, approvedBy: actor.personId, operationId: rawOperationId });
    tx.set(path("pendingActions", requestId), resolvedAction(action, "accepted", actor, now));
    tx.set(path("pendingActionStudioViews", scope), withoutPending(pending, requestId, now, scope));
    tx.create(path("storedValueClaimAudits", M.auditKey("claim-audit", scope, rawOperationId)), { studioId: scope, operationId: rawOperationId, requestId, cardId: card.cardId, personId: card.personId, lineUserId: request.lineUserId, action: "approve", actorPersonId: actor.personId, createdAt: now });
    tx.create(operationPath, { studioId: scope, operationId: rawOperationId, status: "completed", fingerprint: JSON.stringify({ command: "approve_claim", requestId }), result: { cardId: card.cardId, status: "approved" }, createdAt: now });
    return { cardId: card.cardId, status: "approved", idempotent: false };
  });
}

async function approveDebitRequest(db, { studioId, requestId, operationId, actor, now, amount, originalPrice, workId = null, discountPolicyId, adjustment = 0, adjustmentReason = "" }) {
  const scope = requireActor(actor, "stored_value.charge", studioId), rawOperationId = M.validateOperationId(operationId);
  M.isoDate(now);
  return db.transact(async tx => {
    const requestPath = path("storedValueDebitRequests", requestId);
    const [request, action, pending] = await Promise.all([
      tx.get(requestPath), tx.get(path("pendingActions", requestId)), tx.get(path("pendingActionStudioViews", scope))
    ]);
    if (!request || request.studioId !== scope || !action || action.responsibleStudioId !== scope) M.fail("stored_value_debit_request_missing");
    if (request.status === "approved") return { cardId: request.cardId, transactionId: request.transactionId, balance: request.balanceAfter, status: "approved", idempotent: true };
    if (request.status !== "pending") M.fail("stored_value_debit_request_not_pending");
    if (request.sessionPayment) M.fail("stored_value_session_confirmation_required");
    if (request.sessionId) {
      const settlement = await tx.get(DebitSessions.settlementPath(scope, request.sessionId));
      if (settlement?.date) {
        const day = await tx.get(DebitSessions.dayPath(scope, settlement.date));
        const session = day?.studioId === scope && day.sessions.find(item => item.id === request.sessionId);
        if (!session || session.status === "cancelled" || session.title !== request.note ||
            (session.originalPrice ?? null) !== request.originalPrice) M.fail("stored_value_session_changed");
      }
      if (settlement?.hostPersonId && settlement.report?.status !== "submitted") M.fail("stored_value_session_submission_required");
    }
    if (request.originalPrice != null) {
      originalPrice = request.originalPrice;
      workId = request.note;
      amount = request.quotedAmount ?? amount;
    }
    if (request.proposedOriginalPrice != null) workId = request.note;
    const result = await Commands.executeStoredValueDebitInTransaction(tx, { studioId: scope, cardId: request.cardId, operationId: rawOperationId, actor, now, amount, originalPrice, workId, discountPolicyId, sessionId: request.sessionId, sessionStartsAt: request.sessionStartsAt, calculateDiscount: request.originalPrice != null || request.proposedOriginalPrice != null, adjustment, adjustmentReason });
    tx.set(requestPath, { ...request, status: "approved", approvedAt: now, approvedBy: actor.personId, operationId: rawOperationId, transactionId: result.transactionId, amount: amount - adjustment, originalPrice, adjustment, adjustmentReason, balanceAfter: result.balance });
    tx.set(path("pendingActions", requestId), resolvedAction(action, "accepted", actor, now));
    tx.set(path("pendingActionStudioViews", scope), withoutPending(pending, requestId, now, scope));
    return { ...result, status: "approved" };
  });
}

async function approveRebind(db, { studioId, requestId, operationId, actor, now }) {
  const scope = requireActor(actor, "stored_value.issue", studioId), rawOperationId = M.validateOperationId(operationId);
  M.isoDate(now);
  return db.transact(async tx => {
    const requestPath = path("storedValueRebindRequests", requestId), operationPath = path("storedValueOperations", M.operationKey(scope, rawOperationId));
    const [request, action, pending, operation] = await Promise.all([
      tx.get(requestPath), tx.get(path("pendingActions", requestId)), tx.get(path("pendingActionStudioViews", scope)), tx.get(operationPath)
    ]);
    if (!request || request.studioId !== scope || !action || action.responsibleStudioId !== scope) M.fail("stored_value_rebind_request_missing");
    if (request.status === "approved") return { cardId: request.cardId, status: "approved", idempotent: true };
    if (request.status !== "pending") M.fail("stored_value_rebind_request_not_pending");
    if (operation) M.fail("stored_value_operation_conflict");
    const newBindingPath = path("storedValueLineBindings", M.lineKey(scope, request.newLineUserId));
    const card = await tx.get(path("storedValueCards", request.cardId));
    if (!card || card.studioId !== scope || card.claimStatus !== "claimed" || !card.claimedLineUserId) M.fail("stored_value_rebind_target_invalid");
    const oldBindingPath = path("storedValueLineBindings", M.lineKey(scope, card.claimedLineUserId));
    const [oldBinding, newBinding] = await Promise.all([tx.get(oldBindingPath), tx.get(newBindingPath)]);
    if (!oldBinding || oldBinding.studioId !== scope || oldBinding.status !== "active" || oldBinding.cardId !== card.cardId) M.fail("stored_value_rebind_target_invalid");
    if (!newBinding || newBinding.studioId !== scope || newBinding.status !== "pending" || newBinding.requestId !== requestId) M.fail("stored_value_rebind_request_invalid");
    const previousLineUserId = card.claimedLineUserId, nextCard = { ...card, claimedLineUserId: request.newLineUserId, updatedAt: now, version: (card.version || 0) + 1 };
    tx.set(path("storedValueCards", card.cardId), nextCard);
    tx.set(path("storedValueCardViews", card.cardId), Commands.view(nextCard));
    tx.set(path("storedValueAdminViews", card.cardId), Commands.adminCardView(nextCard));
    tx.set(oldBindingPath, { ...oldBinding, status: "superseded", supersededAt: now, supersededBy: actor.personId, replacementRequestId: requestId });
    tx.set(newBindingPath, { ...newBinding, status: "active", personId: card.personId, approvedAt: now, approvedBy: actor.personId });
    tx.set(requestPath, { ...request, status: "approved", previousLineUserId, approvedAt: now, approvedBy: actor.personId, operationId: rawOperationId });
    tx.set(path("pendingActions", requestId), resolvedAction(action, "accepted", actor, now));
    tx.set(path("pendingActionStudioViews", scope), withoutPending(pending, requestId, now, scope));
    tx.create(path("storedValueRebindAudits", M.auditKey("rebind-audit", scope, rawOperationId)), { studioId: scope, operationId: rawOperationId, requestId, cardId: card.cardId, personId: card.personId, previousLineUserId, newLineUserId: request.newLineUserId, actorPersonId: actor.personId, createdAt: now });
    tx.create(operationPath, { studioId: scope, operationId: rawOperationId, status: "completed", fingerprint: JSON.stringify({ command: "approve_rebind", requestId }), result: { cardId: card.cardId, status: "approved" }, createdAt: now });
    return { cardId: card.cardId, status: "approved", idempotent: false };
  });
}

async function approveMemberApplication(db, { studioId, requestId, personId, operationId, actor, now }) {
  const scope = requireActor(actor, "stored_value.issue", studioId), rawOperationId = M.validateOperationId(operationId), canonicalPersonId = txt(personId);
  M.isoDate(now); if (!canonicalPersonId) M.fail("stored_value_person_required");
  return db.transact(async tx => {
    const requestPath = path("storedValueMemberApplications", requestId), operationPath = path("storedValueOperations", M.operationKey(scope, rawOperationId));
    const [request, action, pending, operation] = await Promise.all([
      tx.get(requestPath), tx.get(path("pendingActions", requestId)), tx.get(path("pendingActionStudioViews", scope)), tx.get(operationPath)
    ]);
    if (!request || request.kind || request.studioId !== scope || !action || action.responsibleStudioId !== scope) M.fail("stored_value_member_application_missing");
    if (request.status === "approved") return { id: requestId, personId: request.personId, status: "approved", idempotent: true };
    if (request.status !== "pending") M.fail("stored_value_member_application_not_pending");
    if (operation) M.fail("stored_value_operation_conflict");
    tx.set(requestPath, { ...request, status: "approved", personId: canonicalPersonId, approvedAt: now, approvedBy: actor.personId, operationId: rawOperationId });
    tx.set(path("pendingActions", requestId), resolvedAction(action, "accepted", actor, now));
    tx.set(path("pendingActionStudioViews", scope), withoutPending(pending, requestId, now, scope));
    tx.create(path("storedValueMemberApplicationAudits", M.auditKey("member-application-audit", scope, rawOperationId)), { studioId: scope, operationId: rawOperationId, requestId, personId: canonicalPersonId, actorPersonId: actor.personId, action: "approve_existing_person", createdAt: now });
    tx.create(operationPath, { studioId: scope, operationId: rawOperationId, status: "completed", fingerprint: JSON.stringify({ command: "approve_member_application", requestId, personId: canonicalPersonId }), result: { id: requestId, personId: canonicalPersonId, status: "approved" }, createdAt: now });
    return { id: requestId, personId: canonicalPersonId, status: "approved", idempotent: false };
  });
}

async function approvePurchase(db, { studioId, requestId, personId, personAliases, createPerson = false, number, operationId, actor, now, paymentReference }) {
  const scope = requireActor(actor, "stored_value.issue", studioId);
  requireActor(actor, "stored_value.adjust", scope);
  return db.transact(async tx => {
    const requestPath = path("storedValueMemberApplications", requestId);
    const actionPath = path("pendingActions", requestId);
    const pendingPath = path("pendingActionStudioViews", scope);
    const [request, action, pending] = await Promise.all([tx.get(requestPath), tx.get(actionPath), tx.get(pendingPath)]);
    if (request?.kind !== "purchase" || request.studioId !== scope ||
        action?.type !== "stored_value_member_application_review" || action.responsibleStudioId !== scope) M.fail("stored_value_member_application_missing");
    if (request.status === "approved") return { ...request.result, status: "approved", idempotent: true };
    if (request.status !== "pending") M.fail("stored_value_member_application_not_pending");
    const lineUserId = txt(request.lineUserId);
    if (!lineUserId) M.fail("stored_value_line_identity_required");
    const binding = await tx.get(path("storedValueLineBindings", M.lineKey(scope, lineUserId)));
    if (binding) M.fail("stored_value_line_already_bound");
    let newPerson = null;
    if (createPerson === true) {
      if (personId || request.verifiedProfileId) M.fail("stored_value_purchase_identity_mismatch");
      const name = txt(request.name);
      const matches = await Promise.all([
        tx.findPlayers("lineUserId", lineUserId), tx.findPlayers("lineIdentityId", lineUserId),
        ...["displayName", "playerName", "nickname"].map(field => tx.findPlayers(field, name))
      ]);
      if (matches.some(rows => rows.length)) M.fail("stored_value_person_match_exists");
      personId = `sv_${M.lineKey(scope, lineUserId)}`;
      if (await tx.get(path("players", personId))) M.fail("stored_value_person_match_exists");
      personAliases = [];
      newPerson = { displayName: name, playerName: name, nickname: name, roles: [],
        identityStatus: "guest", source: "stored_value_staff", createdAt: now, updatedAt: now };
    }
    if (request.verifiedProfileId && ![personId, ...(personAliases || [])].includes(request.verifiedProfileId)) M.fail("stored_value_purchase_identity_mismatch");
    const result = await Commands.issueCardInTransaction(tx, {
      studioId: scope, personId, personAliases, holderName: request.name, number, operationId, actor, now,
      activationScheduledAt: now, purchasedAt: now, opening: { type: "initial_credit", amount: 10000, paymentReference }
    }, { requestId, lineUserId });
    if (newPerson && !result.idempotent) tx.create(path("players", personId), newPerson);
    tx.set(requestPath, { ...request, status: "approved", personId, approvedAt: now, approvedBy: actor.personId, result });
    tx.set(actionPath, resolvedAction(action, "accepted", actor, now));
    tx.set(pendingPath, withoutPending(pending, requestId, now, scope));
    return { ...result, status: "approved" };
  });
}

async function approveTopupRequest(db, { studioId, requestId, operationId, actor, now }) {
  const scope = requireActor(actor, "stored_value.adjust", studioId);
  M.isoDate(now);
  return db.transact(async tx => {
    const requestPath = path("storedValueMemberApplications", requestId);
    const actionPath = path("pendingActions", requestId);
    const pendingPath = path("pendingActionStudioViews", scope);
    const [request, action, pending] = await Promise.all([tx.get(requestPath), tx.get(actionPath), tx.get(pendingPath)]);
    if (request?.kind !== "topup" || request.studioId !== scope ||
        action?.type !== "stored_value_topup_review" || action.responsibleStudioId !== scope) M.fail("stored_value_review_request_missing");
    if (request.status === "approved") return { ...request.result, status: "approved", idempotent: true };
    if (request.status !== "pending") M.fail("stored_value_review_request_not_pending");
    const result = await Commands.postCreditInTransaction(tx, {
      studioId: scope, cardId: request.cardId, operationId, actor, now, type: "topup_credit",
      amount: request.amount, paymentReference: `儲值申請 ${requestId}${request.paymentSuffix ? `｜末五碼 ${request.paymentSuffix}` : ""}`
    });
    tx.set(requestPath, { ...request, status: "approved", approvedBy: actor.personId, approvedAt: now, result });
    tx.set(actionPath, resolvedAction(action, "accepted", actor, now));
    tx.set(pendingPath, withoutPending(pending, requestId, now, scope));
    return { ...result, status: "approved" };
  });
}

async function rejectRequest(db, { studioId, kind, requestId, actor, now, reason }) {
  const permission = kind === "debit" ? "stored_value.charge" : kind === "topup" ? "stored_value.adjust" : "stored_value.issue";
  const scope = requireActor(actor, permission, studioId);
  M.isoDate(now);
  const collection = kind === "debit" ? "storedValueDebitRequests" : kind === "claim" ? "storedValueClaimRequests" : kind === "rebind" ? "storedValueRebindRequests" : "storedValueMemberApplications";
  return db.transact(async tx => {
    const requestPath = path(collection, requestId);
    const [request, action, pending] = await Promise.all([
      tx.get(requestPath), tx.get(path("pendingActions", requestId)), tx.get(path("pendingActionStudioViews", scope))
    ]);
    if (!request || request.studioId !== scope || !action || action.responsibleStudioId !== scope) M.fail("stored_value_review_request_missing");
    if ((kind === "topup") !== (request.kind === "topup")) M.fail("stored_value_review_request_missing");
    if (request.status === "rejected") return { id: requestId, status: "rejected", idempotent: true };
    if (request.status !== "pending") M.fail("stored_value_review_request_not_pending");
    const normalizedReason = txt(reason);
    if (!normalizedReason) M.fail("stored_value_review_reason_required");
    const bindingLineUserId = kind === "claim" ? request.lineUserId : kind === "rebind" ? request.newLineUserId : null;
    const bindingPath = bindingLineUserId ? path("storedValueLineBindings", M.lineKey(scope, bindingLineUserId)) : null;
    const binding = bindingPath ? await tx.get(bindingPath) : null;
    if (kind === "debit" && request.sessionPayment) {
      const cardKey = path("storedValueCards", request.cardId);
      const card = await tx.get(cardKey);
      if (card?.studioId !== scope) M.fail("stored_value_card_missing");
      const next = { ...card, reservedDebitBalance: M.money((card.reservedDebitBalance || 0) - request.sessionPayment.reserved) };
      tx.set(cardKey, next);
      tx.set(path("storedValueCardViews", request.cardId), Commands.view(next));
    }
    tx.set(requestPath, { ...request, status: "rejected", rejectedAt: now, rejectedBy: actor.personId, rejectionReason: normalizedReason });
    if (request.lineUserId) Notifications.enqueue(tx, { studioId: scope, eventId: requestId, type: "request_rejected", targetId: requestId, now, lineUserId: request.lineUserId });
    if (binding && binding.studioId === scope && binding.requestId === requestId) tx.set(bindingPath, { ...binding, status: "rejected", rejectedAt: now, rejectedBy: actor.personId });
    tx.set(path("pendingActions", requestId), resolvedAction(action, "rejected", actor, now));
    tx.set(path("pendingActionStudioViews", scope), withoutPending(pending, requestId, now, scope));
    return { id: requestId, status: "rejected", idempotent: false };
  });
}

module.exports = { approveClaim, approveDebitRequest, approveRebind, approveMemberApplication, approvePurchase, approveTopupRequest, rejectRequest };
