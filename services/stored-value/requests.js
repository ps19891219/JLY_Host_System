"use strict";

const crypto = require("node:crypto");
const M = require("./model");
const ManualDebit = require("./manual-debit");
const Commands = require("./commands");
const DebitSessions = require("./debit-sessions");
const Notifications = require("./notifications");

const txt = value => String(value == null ? "" : value).trim();
const path = (collection, id) => `${collection}/${id}`;

function pendingView(view, row, studioId) {
  const scope = M.studioId(studioId);
  const base = view || { schemaVersion: 1, viewType: "pending_action_studio", studioId: scope, actions: [] };
  if (base.studioId !== scope) M.fail("stored_value_scope_invalid");
  const actions = (Array.isArray(base.actions) ? base.actions : []).filter(item => item.id !== row.id);
  actions.push({ id: row.id, type: row.type, responsiblePersonId: null, responsibleStudioId: scope, status: "pending", source: row.source, target: row.target, createdAt: row.createdAt });
  return { ...base, actions, count: actions.length, builtAt: row.createdAt };
}

function validatePaymentMethod(program, paymentMethod) {
  if (paymentMethod !== "cash" && (paymentMethod !== "transfer" || program.paymentInformation?.visible !== true)) {
    M.fail("stored_value_payment_method_unavailable");
  }
  return paymentMethod;
}

function requestId(kind, studioId, lineUserId, operationId) {
  const operation = M.validateOperationId(operationId), scope = M.studioId(studioId), line = txt(lineUserId);
  if (!line) M.fail("stored_value_line_identity_required");
  return `${kind}_${crypto.createHash("sha256").update(JSON.stringify(["stored-value-request-v2", scope, line, operation])).digest("hex").slice(0, 48)}`;
}

async function createClaimRequest(db, { studioId, lineUserId, memberNumber, operationId, now, displayName = "", claimedName = "" }) {
  const scope = M.studioId(studioId), line = txt(lineUserId), number = M.memberNumber(memberNumber);
  M.isoDate(now); if (!line) M.fail("stored_value_line_identity_required");
  const id = requestId("claim", scope, line, operationId), bindingPath = path("storedValueLineBindings", M.lineKey(scope, line));
  return db.transact(async tx => {
    const [old, program, index, binding] = await Promise.all([
      tx.get(path("storedValueClaimRequests", id)), tx.get(path("storedValuePrograms", scope)),
      tx.get(path("storedValueMemberNumbers", M.memberNumberKey(scope, number))), tx.get(bindingPath)
    ]);
    Commands.assertProgram(program, scope, { requireActive: true });
    if (old) return { id, status: old.status, idempotent: true };
    if (binding && ["pending", "active"].includes(binding.status)) M.fail("stored_value_claim_already_pending_or_bound");
    if (!index || index.studioId !== scope) M.fail("stored_value_member_number_not_claimable");
    const [card, pending] = await Promise.all([
      tx.get(path("storedValueCards", index.cardId)), tx.get(path("pendingActionStudioViews", scope))
    ]);
    if (!card || card.studioId !== scope || card.claimStatus !== "unclaimed") M.fail("stored_value_member_number_not_claimable");
    const row = { id, studioId: scope, cardId: card.cardId, memberNumber: number, lineUserId: line,
      displayName: txt(displayName), claimedName: txt(claimedName).slice(0, 80), holderName: card.holderName || "", status: "pending", createdAt: now };
    const action = { id, type: "stored_value_claim_review", responsibleStudioId: scope, status: "pending", source: { type: "storedValueClaimRequests", id }, target: { type: "storedValueCards", id: card.cardId }, createdAt: now };
    tx.create(path("storedValueClaimRequests", id), row);
    Notifications.enqueue(tx, { studioId: scope, eventId: id, type: "claim_request", targetId: id, now });
    tx.set(bindingPath, { studioId: scope, lineKey: M.lineKey(scope, line), lineUserId: line, cardId: card.cardId, status: "pending", requestId: id, createdAt: now });
    tx.create(path("pendingActions", id), action);
    tx.set(path("pendingActionStudioViews", scope), pendingView(pending, action, scope));
    return { id, status: "pending", idempotent: false };
  });
}

async function createDebitRequest(db, { studioId, cardId, lineUserId, operationId, now, note = "", originalPrice = null, sessionStartsAt = null, sessionId = null, sessionDate = null, expectedPrice = null, requireOpen = false, allowTestDates = false, paymentMode = null, paymentMethod = "cash", topupAmount = 0, manualPassword = null }) {
  const scope = M.studioId(studioId), line = txt(lineUserId);
  M.isoDate(now); if (!line) M.fail("stored_value_line_identity_required");
  const id = requestId("debit", scope, line, operationId);
  return db.transact(async tx => {
    const [old, program, card, pending] = await Promise.all([
      tx.get(path("storedValueDebitRequests", id)), tx.get(path("storedValuePrograms", scope)),
      tx.get(path("storedValueCards", cardId)), tx.get(path("pendingActionStudioViews", scope))
    ]);
    Commands.assertProgram(program, scope, { requireActive: true });
    if (!card || card.studioId !== scope || card.claimedLineUserId !== line) M.fail("stored_value_card_access_denied");
    if (old) return { id, status: old.status, idempotent: true };
    if (!M.isEffective(card, now, scope)) M.fail("stored_value_card_not_effective");
    const manual = manualPassword !== null;
    let settlementPath, settlement, proposedOriginalPrice;
    if (manual) {
      await ManualDebit.verify(tx, scope, manualPassword);
      M.isoDate(sessionStartsAt);
      sessionDate = M.taipeiDate(sessionStartsAt);
      const day = await tx.get(DebitSessions.dayPath(scope, sessionDate));
      const matches = day?.studioId === scope ? day.sessions.filter(item => item.status !== "cancelled" &&
        item.title === txt(note) && item.startsAt === sessionStartsAt) : [];
      if (matches.length !== 1) M.fail("stored_value_manual_session_required");
      sessionId = matches[0].id;
      expectedPrice = matches[0].originalPrice ?? null;
      if (expectedPrice != null && originalPrice !== expectedPrice) M.fail("stored_value_session_price_changed");
    }
    if (sessionId) {
      const day = await tx.get(DebitSessions.dayPath(scope, sessionDate));
      const session = day?.studioId === scope && day.sessions.find(candidate => candidate.id === sessionId);
      if (!session || session.status === "cancelled") M.fail("stored_value_session_missing");
      settlementPath = DebitSessions.settlementPath(scope, sessionId);
      settlement = await tx.get(settlementPath);
      if (requireOpen && !manual && ((!allowTestDates && sessionDate !== M.taipeiDate(now)) || session.debitOpen !== true ||
          settlement?.debitOpen !== true || !settlement.hostPersonId || settlement.studioId !== scope)) {
        M.fail("stored_value_session_intake_closed");
      }
      if (manual && (!settlement?.hostPersonId || settlement.studioId !== scope)) M.fail("stored_value_manual_session_required");
      if (settlement?.report?.status) M.fail("stored_value_session_already_submitted");
      if ((settlement?.requestIds || []).length >= 150) M.fail("stored_value_session_request_limit");
      const priorId = settlement?.requestByCard?.[cardId];
      if (priorId) {
        const prior = await tx.get(path("storedValueDebitRequests", priorId));
        if (prior && ["pending", "approved"].includes(prior.status)) M.fail("stored_value_session_card_already_requested");
      }
      const activeIds = Object.entries(settlement?.requestByCard || {}).filter(([id]) => id !== cardId);
      const headcount = settlement?.headcount ?? session.headcount;
      if (headcount && activeIds.length >= headcount) {
        const claims = await Promise.all(activeIds.map(([, id]) => tx.get(path("storedValueDebitRequests", id))));
        if (claims.filter(claim => claim && ["pending", "approved"].includes(claim.status)).length >= headcount) {
          M.fail("stored_value_session_headcount_exceeded");
        }
      }
      if ((session.originalPrice ?? null) !== expectedPrice || (settlement?.configuredPrice != null && settlement.configuredPrice !== expectedPrice)) M.fail("stored_value_session_price_changed");
      note = session.title;
      if (session.originalPrice == null && !manual) proposedOriginalPrice = M.money(originalPrice, { positive: true });
      originalPrice = session.originalPrice ?? (manual ? M.money(originalPrice, { positive: true }) : null);
      sessionStartsAt = session.startsAt;
    }
    const item = txt(note).slice(0, 160);
    if (originalPrice !== null && !item) M.fail("stored_value_consumption_item_required");
    const quotedAmount = originalPrice === null ? null : M.exactDiscountAmount(originalPrice, program.discountBasisPoints);
    const startsAt = sessionStartsAt == null ? null : M.isoDate(sessionStartsAt);
    const row = { id, studioId: scope, cardId, lineUserId: line, note: item, sessionId, sessionStartsAt: startsAt, originalPrice, quotedAmount, status: "pending", createdAt: now };
    if (manual) row.entryMethod = "manual";
    if (paymentMode != null) {
      if (!sessionId || quotedAmount == null) M.fail("stored_value_session_payment_invalid");
      const available = M.money(card.balance - (card.reservedDebitBalance || 0));
      let cardAmount = quotedAmount, topup = 0;
      if (available >= quotedAmount) {
        if (paymentMode !== "balance") M.fail("stored_value_session_payment_invalid");
      } else if (paymentMode === "split" && available > 0) cardAmount = available;
      else if (paymentMode === "direct") cardAmount = 0;
      else if (paymentMode === "topup") {
        topup = M.money(topupAmount, { positive: true });
        if (available + topup < quotedAmount) M.fail("stored_value_insufficient_balance");
      } else M.fail("stored_value_session_payment_invalid");
      const reserved = Math.min(cardAmount, available);
      const onSite = quotedAmount - cardAmount;
      const method = onSite || topup ? paymentMethod : null;
      if (method !== null) validatePaymentMethod(program, method);
      row.sessionPayment = { mode: paymentMode, due: quotedAmount, card: cardAmount, onSite, topup, reserved, method };
      const next = { ...card, reservedDebitBalance: (card.reservedDebitBalance || 0) + reserved };
      tx.set(path("storedValueCards", cardId), next);
      tx.set(path("storedValueCardViews", cardId), Commands.view(next));
    }
    if (proposedOriginalPrice != null) row.proposedOriginalPrice = proposedOriginalPrice;
    if (sessionId) {
      row.holderName = card.holderName || "";
      row.memberNumber = card.memberNumber || "";
      tx.set(settlementPath, { ...settlement, studioId: scope, sessionId, date: sessionDate,
        requestIds: [...(settlement?.requestIds || []), id], requestByCard: { ...settlement?.requestByCard, [cardId]: id } });
    }
    const action = { id, type: "stored_value_debit_review", responsibleStudioId: scope, status: "pending", source: { type: "storedValueDebitRequests", id }, target: { type: "storedValueCards", id: cardId }, createdAt: now };
    tx.create(path("storedValueDebitRequests", id), row);
    Notifications.enqueue(tx, { studioId: scope, eventId: id, type: "debit_request", targetId: id, now });
    tx.create(path("pendingActions", id), action);
    tx.set(path("pendingActionStudioViews", scope), pendingView(pending, action, scope));
    return { id, status: "pending", idempotent: false };
  });
}

async function createMemberApplication(db, { studioId, lineUserId, operationId, now, name, contact = "", note = "", purchase = false, verifiedProfileId = "", paymentMethod = "cash" }) {
  const scope = M.studioId(studioId), line = txt(lineUserId), applicantName = txt(name);
  M.isoDate(now); if (!line) M.fail("stored_value_line_identity_required");
  if (applicantName.length < 2 || applicantName.length > 80) M.fail("stored_value_applicant_name_invalid");
  const id = requestId("application", scope, line, operationId);
  return db.transact(async tx => {
    const [old, program, pending] = await Promise.all([
      tx.get(path("storedValueMemberApplications", id)), tx.get(path("storedValuePrograms", scope)),
      tx.get(path("pendingActionStudioViews", scope))
    ]);
    Commands.assertProgram(program, scope, { requireActive: true });
    if (old) return { id, status: old.status, idempotent: true };
    const row = { id, studioId: scope, lineUserId: line, name: applicantName, contact: txt(contact).slice(0, 120), note: txt(note).slice(0, 500), status: "pending", createdAt: now };
    if (purchase) {
      row.kind = "purchase";
      row.paymentMethod = validatePaymentMethod(program, paymentMethod);
      row.verifiedProfileId = txt(verifiedProfileId) || null;
    }
    const action = { id, type: "stored_value_member_application_review", responsibleStudioId: scope, status: "pending", source: { type: "storedValueMemberApplications", id }, target: null, createdAt: now };
    tx.create(path("storedValueMemberApplications", id), row);
    if (purchase) Notifications.enqueue(tx, { studioId: scope, eventId: id, type: "purchase_request", targetId: id, now });
    tx.create(path("pendingActions", id), action);
    tx.set(path("pendingActionStudioViews", scope), pendingView(pending, action, scope));
    return { id, status: "pending", idempotent: false };
  });
}

async function createRebindRequest(db, { studioId, lineUserId, memberNumber, operationId, now, displayName = "" }) {
  const scope = M.studioId(studioId), line = txt(lineUserId), number = M.memberNumber(memberNumber);
  M.isoDate(now); if (!line) M.fail("stored_value_line_identity_required");
  const id = requestId("rebind", scope, line, operationId), bindingPath = path("storedValueLineBindings", M.lineKey(scope, line));
  return db.transact(async tx => {
    const [old, program, index, binding] = await Promise.all([
      tx.get(path("storedValueRebindRequests", id)), tx.get(path("storedValuePrograms", scope)),
      tx.get(path("storedValueMemberNumbers", M.memberNumberKey(scope, number))), tx.get(bindingPath)
    ]);
    Commands.assertProgram(program, scope, { requireActive: true });
    if (old) return { id, status: old.status, idempotent: true };
    if (binding && ["pending", "active"].includes(binding.status)) M.fail("stored_value_claim_already_pending_or_bound");
    if (!index || index.studioId !== scope) M.fail("stored_value_member_number_not_claimable");
    const [card, pending] = await Promise.all([
      tx.get(path("storedValueCards", index.cardId)), tx.get(path("pendingActionStudioViews", scope))
    ]);
    if (!card || card.studioId !== scope || card.claimStatus !== "claimed" || !card.claimedLineUserId || card.claimedLineUserId === line) M.fail("stored_value_rebind_not_available");
    const row = { id, studioId: scope, cardId: card.cardId, memberNumber: number, newLineUserId: line, displayName: txt(displayName), status: "pending", createdAt: now };
    const action = { id, type: "stored_value_rebind_review", responsibleStudioId: scope, status: "pending", source: { type: "storedValueRebindRequests", id }, target: { type: "storedValueCards", id: card.cardId }, createdAt: now };
    tx.create(path("storedValueRebindRequests", id), row);
    tx.set(bindingPath, { studioId: scope, lineKey: M.lineKey(scope, line), lineUserId: line, cardId: card.cardId, status: "pending", requestId: id, bindingType: "rebind", createdAt: now });
    tx.create(path("pendingActions", id), action);
    tx.set(path("pendingActionStudioViews", scope), pendingView(pending, action, scope));
    return { id, status: "pending", idempotent: false };
  });
}

async function createTopupRequest(db, { studioId, cardId, lineUserId, operationId, now, amount, paymentSuffix, paymentMethod }) {
  const scope = M.studioId(studioId), line = txt(lineUserId);
  if (!line) M.fail("stored_value_line_identity_required");
  M.isoDate(now);
  M.money(amount, { positive: true });
  const suffix = txt(paymentSuffix);
  if (suffix && !/^\d{5}$/.test(suffix)) M.fail("stored_value_payment_suffix_invalid");
  const id = requestId("topup", scope, line, operationId);
  return db.transact(async tx => {
    const requestPath = path("storedValueMemberApplications", id);
    const [old, card, program, pending] = await Promise.all([
      tx.get(requestPath), tx.get(path("storedValueCards", cardId)),
      tx.get(path("storedValuePrograms", scope)), tx.get(path("pendingActionStudioViews", scope))
    ]);
    Commands.assertProgram(program, scope, { requireActive: true });
    if (!card || card.studioId !== scope || card.claimedLineUserId !== line) M.fail("stored_value_card_access_denied");
    if (old) {
      if (old.cardId !== cardId || old.amount !== amount || old.paymentSuffix !== suffix || (paymentMethod != null && old.paymentMethod !== paymentMethod)) M.fail("stored_value_operation_conflict");
      return { id, status: old.status, idempotent: true };
    }
    if (card.paymentStatus !== "payment_confirmed" || card.closedAt) M.fail("stored_value_topup_requires_paid_card");
    const method = paymentMethod == null ? (suffix && program.paymentInformation?.visible ? "transfer" : "cash") : validatePaymentMethod(program, paymentMethod);
    const row = { id, kind: "topup", studioId: scope, cardId, lineUserId: line, amount, paymentMethod: method, paymentSuffix: suffix,
      memberNumber: card.memberNumber, name: card.holderName || "", status: "pending", createdAt: now };
    const action = { id, type: "stored_value_topup_review", responsibleStudioId: scope, status: "pending",
      source: { type: "storedValueMemberApplications", id }, target: { type: "storedValueCards", id: cardId }, createdAt: now };
    tx.create(requestPath, row);
    Notifications.enqueue(tx, { studioId: scope, eventId: id, type: "topup_request", targetId: id, now });
    tx.create(path("pendingActions", id), action);
    tx.set(path("pendingActionStudioViews", scope), pendingView(pending, action, scope));
    return { id, status: "pending", idempotent: false };
  });
}

module.exports = { createClaimRequest, createDebitRequest, createMemberApplication, createTopupRequest, createRebindRequest, pendingView, requestId };
