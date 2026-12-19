"use strict";

const M = require("./model");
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
    tx.set(path("storedValueAdminViews", card.cardId), Commands.view(nextCard));
    tx.set(bindingPath, { studioId: scope, lineKey: M.lineKey(scope, request.lineUserId), lineUserId: request.lineUserId, personId: card.personId, cardId: card.cardId, status: "active", approvedAt: now, approvedBy: actor.personId });
    tx.set(requestPath, { ...request, status: "approved", approvedAt: now, approvedBy: actor.personId, operationId: rawOperationId });
    tx.set(path("pendingActions", requestId), resolvedAction(action, "accepted", actor, now));
    tx.set(path("pendingActionStudioViews", scope), withoutPending(pending, requestId, now, scope));
    tx.create(path("storedValueClaimAudits", M.auditKey("claim-audit", scope, rawOperationId)), { studioId: scope, operationId: rawOperationId, requestId, cardId: card.cardId, personId: card.personId, lineUserId: request.lineUserId, action: "approve", actorPersonId: actor.personId, createdAt: now });
    tx.create(operationPath, { studioId: scope, operationId: rawOperationId, status: "completed", fingerprint: JSON.stringify({ command: "approve_claim", requestId }), result: { cardId: card.cardId, status: "approved" }, createdAt: now });
    return { cardId: card.cardId, status: "approved", idempotent: false };
  });
}

async function approveDebitRequest(db, { studioId, requestId, operationId, actor, now, amount, originalPrice, workId = null, discountPolicyId }) {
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
    const result = await Commands.executeStoredValueDebitInTransaction(tx, { studioId: scope, cardId: request.cardId, operationId: rawOperationId, actor, now, amount, originalPrice, workId, discountPolicyId });
    tx.set(requestPath, { ...request, status: "approved", approvedAt: now, approvedBy: actor.personId, operationId: rawOperationId, transactionId: result.transactionId, amount, originalPrice, balanceAfter: result.balance });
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
    tx.set(path("storedValueAdminViews", card.cardId), Commands.view(nextCard));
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
    if (!request || request.studioId !== scope || !action || action.responsibleStudioId !== scope) M.fail("stored_value_member_application_missing");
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

async function rejectRequest(db, { studioId, kind, requestId, actor, now, reason }) {
  const permission = kind === "debit" ? "stored_value.charge" : "stored_value.issue";
  const scope = requireActor(actor, permission, studioId);
  M.isoDate(now);
  const collection = kind === "debit" ? "storedValueDebitRequests" : kind === "claim" ? "storedValueClaimRequests" : kind === "rebind" ? "storedValueRebindRequests" : "storedValueMemberApplications";
  return db.transact(async tx => {
    const requestPath = path(collection, requestId);
    const [request, action, pending] = await Promise.all([
      tx.get(requestPath), tx.get(path("pendingActions", requestId)), tx.get(path("pendingActionStudioViews", scope))
    ]);
    if (!request || request.studioId !== scope || !action || action.responsibleStudioId !== scope) M.fail("stored_value_review_request_missing");
    if (request.status === "rejected") return { id: requestId, status: "rejected", idempotent: true };
    if (request.status !== "pending") M.fail("stored_value_review_request_not_pending");
    const normalizedReason = txt(reason);
    if (!normalizedReason) M.fail("stored_value_review_reason_required");
    const bindingLineUserId = kind === "claim" ? request.lineUserId : kind === "rebind" ? request.newLineUserId : null;
    const bindingPath = bindingLineUserId ? path("storedValueLineBindings", M.lineKey(scope, bindingLineUserId)) : null;
    const binding = bindingPath ? await tx.get(bindingPath) : null;
    tx.set(requestPath, { ...request, status: "rejected", rejectedAt: now, rejectedBy: actor.personId, rejectionReason: normalizedReason });
    if (binding && binding.studioId === scope && binding.requestId === requestId) tx.set(bindingPath, { ...binding, status: "rejected", rejectedAt: now, rejectedBy: actor.personId });
    tx.set(path("pendingActions", requestId), resolvedAction(action, "rejected", actor, now));
    tx.set(path("pendingActionStudioViews", scope), withoutPending(pending, requestId, now, scope));
    return { id: requestId, status: "rejected", idempotent: false };
  });
}

module.exports = { approveClaim, approveDebitRequest, approveRebind, approveMemberApplication, rejectRequest };
