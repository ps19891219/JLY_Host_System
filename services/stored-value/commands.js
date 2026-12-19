"use strict";

const M = require("./model");
const Ledger = require("./ledger");

const path = (collection, id) => `${collection}/${String(id)}`;
const txt = value => String(value == null ? "" : value).trim();

function requireActor(actor, permission, studioId) {
  const scope = M.studioId(studioId);
  if (!actor || actor.studioId !== scope || !actor.personId || actor.active !== true ||
      !Array.isArray(actor.permissions) || !actor.permissions.includes(permission)) M.fail("stored_value_permission_denied");
  return scope;
}

function dailyViewId(studioId, date) {
  const scope = M.studioId(studioId);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date || ""))) M.fail("stored_value_daily_date_invalid");
  return `${scope}__${date}`;
}

function view(card) {
  return {
    studioId: card.studioId, programId: card.programId, cardId: card.cardId, personId: card.personId,
    memberNumber: card.memberNumber, holderName: card.holderName || "", balance: card.balance,
    paymentStatus: card.paymentStatus, activationScheduledAt: card.activationScheduledAt,
    activationTimezone: card.activationTimezone || "Asia/Taipei", activationStatus: card.activationStatus,
    claimStatus: card.claimStatus, claimedAt: card.claimedAt || null, purchasedAt: card.purchasedAt || null,
    paymentConfirmedAt: card.paymentConfirmedAt || null, suspendedAt: card.suspendedAt || null,
    closedAt: card.closedAt || null,
    recentTransactions: Array.isArray(card.recentTransactions) ? card.recentTransactions.slice(0, 10) : [],
    updatedAt: card.updatedAt
  };
}

function programView(program) {
  return {
    studioId: program.studioId, programId: program.programId, name: program.name, currency: program.currency,
    purchasePrice: program.purchasePrice, initialCredit: program.initialCredit,
    discountBasisPoints: program.discountBasisPoints, discountRoundingPolicy: program.discountRoundingPolicy || null,
    memberNumberPrefix: program.memberNumberPrefix, status: program.status,
    businessRulesStatus: program.businessRulesStatus, issuedCardCount: program.issuedCardCount || 0,
    updatedAt: program.updatedAt || program.createdAt
  };
}

function assertProgram(program, studioId, { requireActive = false } = {}) {
  const scope = M.studioId(studioId);
  if (!program || program.studioId !== scope || program.programId !== scope || program.currency !== "TWD") M.fail("stored_value_program_invalid");
  M.money(program.purchasePrice, { positive: true }); M.money(program.initialCredit, { positive: true });
  M.basisPoints(program.discountBasisPoints); M.memberNumberPrefix(program.memberNumberPrefix);
  if (requireActive && (program.status !== "active" || program.businessRulesStatus !== "confirmed" || !txt(program.discountRoundingPolicy))) {
    M.fail("stored_value_program_not_active");
  }
  return program;
}

function fingerprint(input) {
  return JSON.stringify(input, Object.keys(input).sort());
}

async function once(tx, studioId, operationId, request, work) {
  const scope = M.studioId(studioId), rawOperationId = M.validateOperationId(operationId);
  const operationPath = path("storedValueOperations", M.operationKey(scope, rawOperationId));
  const operation = await tx.get(operationPath), requestFingerprint = fingerprint(request);
  if (operation) {
    if (operation.fingerprint !== requestFingerprint) M.fail("stored_value_operation_conflict");
    return { ...operation.result, idempotent: true };
  }
  return work({ id: rawOperationId, documentId: M.operationKey(scope, rawOperationId), fingerprint: requestFingerprint });
}

async function applyLedger(tx, card, entry, operation, daily) {
  const scope = card.studioId;
  const transactionSummary = {
    studioId: scope, cardId: card.cardId, operationId: entry.operationId, type: entry.type, amount: entry.amount,
    balanceAfter: entry.balanceAfter, createdAt: entry.createdAt, workId: entry.workId || null,
    originalPrice: entry.originalPrice || null, reversesTransactionId: entry.reversesTransactionId || null,
    refundsTransactionId: entry.refundsTransactionId || null
  };
  const adminTransactionSummary = {
    ...transactionSummary, actorPersonId: entry.actorPersonId, discountPolicyId: entry.discountPolicyId || null,
    paymentReference: entry.paymentReference || null, reason: entry.reason || null
  };
  const next = {
    ...card, balance: entry.balanceAfter,
    recentTransactions: [transactionSummary, ...(Array.isArray(card.recentTransactions) ? card.recentTransactions : [])].slice(0, 10),
    updatedAt: entry.createdAt, version: (card.version || 0) + 1
  };
  if (entry.type === "initial_credit" || entry.type === "legacy_opening_balance") {
    next.paymentStatus = "payment_confirmed";
    next.paymentConfirmedAt = entry.createdAt;
    next.paymentConfirmedBy = entry.actorPersonId;
    next.paymentReference = entry.paymentReference || null;
  }
  const date = entry.createdAt.slice(0, 10);
  const oldDaily = daily || { studioId: scope, date, credit: 0, debit: 0, count: 0 };
  if (oldDaily.studioId !== scope) M.fail("stored_value_scope_invalid");
  const credit = M.CREDIT.has(entry.type);
  tx.create(path("storedValueTransactions", entry.id), entry);
  tx.create(path("storedValueTransactionViews", entry.id), transactionSummary);
  tx.create(path("storedValueAdminTransactionViews", entry.id), adminTransactionSummary);
  tx.set(path("storedValueCards", card.cardId), next);
  tx.set(path("storedValueCardViews", card.cardId), view(next));
  tx.set(path("storedValueAdminViews", card.cardId), view(next));
  tx.set(path("storedValueDailyViews", dailyViewId(scope, date)), {
    ...oldDaily, credit: oldDaily.credit + (credit ? entry.amount : 0), debit: oldDaily.debit + (credit ? 0 : entry.amount),
    count: oldDaily.count + 1, updatedAt: entry.createdAt
  });
  tx.create(path("storedValueOperations", operation.documentId), {
    studioId: scope, operationId: operation.id, status: "completed", fingerprint: operation.fingerprint,
    result: { cardId: card.cardId, balance: next.balance, transactionId: entry.operationId }, createdAt: entry.createdAt
  });
  return { card: next, transaction: entry };
}

async function configureProgram(db, { studioId, operationId, actor, now, name, purchasePrice, initialCredit,
  discountBasisPoints, discountRoundingPolicy, memberNumberPrefix, status = "draft", businessRulesStatus = "pending_confirmation" }) {
  const scope = requireActor(actor, "stored_value.issue", studioId);
  M.isoDate(now); M.money(purchasePrice, { positive: true }); M.money(initialCredit, { positive: true }); M.basisPoints(discountBasisPoints);
  const prefix = M.memberNumberPrefix(memberNumberPrefix), normalizedName = txt(name).slice(0, 100), rounding = txt(discountRoundingPolicy) || null;
  if (!normalizedName) M.fail("stored_value_program_name_required");
  if (!["draft", "active", "suspended"].includes(status) || !["pending_confirmation", "confirmed"].includes(businessRulesStatus)) M.fail("stored_value_program_status_invalid");
  if (status === "active" && (businessRulesStatus !== "confirmed" || !rounding)) M.fail("stored_value_program_rules_required");
  const request = { command: "configure_program", scope, name: normalizedName, purchasePrice, initialCredit, discountBasisPoints, discountRoundingPolicy: rounding, memberNumberPrefix: prefix, status, businessRulesStatus };
  return db.transact(tx => once(tx, scope, operationId, request, async operation => {
    const programPath = path("storedValuePrograms", scope), existing = await tx.get(programPath);
    if (existing && Number(existing.issuedCardCount || 0) > 0) {
      const locked = ["purchasePrice", "initialCredit", "discountBasisPoints", "discountRoundingPolicy", "memberNumberPrefix"];
      if (locked.some(field => existing[field] !== request[field])) M.fail("stored_value_program_financial_terms_locked");
    }
    const program = {
      studioId: scope, programId: scope, name: normalizedName, currency: "TWD", purchasePrice, initialCredit,
      discountBasisPoints, discountRoundingPolicy: rounding, memberNumberPrefix: prefix, status, businessRulesStatus,
      issuedCardCount: existing ? Number(existing.issuedCardCount || 0) : 0,
      createdAt: existing ? existing.createdAt : now, createdBy: existing ? existing.createdBy : actor.personId,
      updatedAt: now, updatedBy: actor.personId
    };
    tx.set(programPath, program);
    tx.create(path("storedValueProgramAudits", M.auditKey("program-audit", scope, operation.id)), {
      studioId: scope, operationId: operation.id, before: existing || null, after: program, actorPersonId: actor.personId, createdAt: now
    });
    tx.create(path("storedValueOperations", operation.documentId), {
      studioId: scope, operationId: operation.id, status: "completed", fingerprint: operation.fingerprint,
      result: { studioId: scope, programId: scope, status: program.status }, createdAt: now
    });
    return { studioId: scope, programId: scope, status: program.status, idempotent: false };
  }));
}

async function issueCard(db, { studioId, personId, personAliases = [], holderName = "", number = null, operationId, actor, now, activationScheduledAt, purchasedAt = null }) {
  const scope = requireActor(actor, "stored_value.issue", studioId);
  M.isoDate(now); M.isoDate(activationScheduledAt); if (purchasedAt) M.isoDate(purchasedAt);
  const canonicalPersonId = txt(personId);
  if (!canonicalPersonId) M.fail("stored_value_person_required");
  const cardId = M.personKey(scope, canonicalPersonId);
  const personIds = [...new Set([canonicalPersonId, ...(Array.isArray(personAliases) ? personAliases : [])].map(txt).filter(Boolean))].sort();
  const personKeys = personIds.map(value => ({ personId: value, id: M.personKey(scope, value) }));
  return db.transact(async tx => {
    const program = assertProgram(await tx.get(path("storedValuePrograms", scope)), scope, { requireActive: true });
    const member = number ? M.memberNumber(number, program.memberNumberPrefix) : M.generateMemberNumber({ studioId: scope, prefix: program.memberNumberPrefix, seed: operationId });
    return once(tx, scope, operationId, { command: "issue", cardId, personKeyIds: personKeys.map(item => item.id), member, activationScheduledAt }, async operation => {
      const memberKey = M.memberNumberKey(scope, member), numberPath = path("storedValueMemberNumbers", memberKey);
      const [existingPersonKeys, numberIndex] = await Promise.all([
        Promise.all(personKeys.map(item => tx.get(path("storedValuePersonKeys", item.id)))), tx.get(numberPath)
      ]);
      if (existingPersonKeys.some(Boolean)) M.fail("stored_value_card_already_exists");
      if (numberIndex) M.fail("stored_value_member_number_taken");
      const card = {
        studioId: scope, programId: scope, cardId, personId: canonicalPersonId, holderName: txt(holderName).slice(0, 80),
        memberNumber: member, balance: 0, paymentStatus: "unpaid", claimStatus: "unclaimed", activationStatus: "scheduled",
        activationScheduledAt, activationTimezone: "Asia/Taipei", purchasedAt, paymentConfirmedAt: null,
        paymentConfirmedBy: null, claimedAt: null, claimedBy: null, claimedLineUserId: null,
        recentTransactions: [], version: 1, createdAt: now, updatedAt: now
      };
      personKeys.forEach(item => tx.create(path("storedValuePersonKeys", item.id), {
        studioId: scope, personId: item.personId, canonicalPersonId: card.personId, cardId
      }));
      tx.create(numberPath, { studioId: scope, memberNumber: member, cardId });
      tx.create(path("storedValueCards", cardId), card);
      tx.set(path("storedValueCardViews", cardId), view(card));
      tx.set(path("storedValueAdminViews", cardId), view(card));
      tx.set(path("storedValuePrograms", scope), { ...program, issuedCardCount: Number(program.issuedCardCount || 0) + 1, updatedAt: now, updatedBy: actor.personId });
      tx.create(path("storedValueOperations", operation.documentId), {
        studioId: scope, operationId: operation.id, status: "completed", fingerprint: operation.fingerprint,
        result: { cardId, memberNumber: member, balance: 0 }, createdAt: now
      });
      return { cardId, memberNumber: member, balance: 0, idempotent: false };
    });
  });
}

async function postCredit(db, { studioId, cardId, operationId, actor, now, type, amount, paymentReference = null }) {
  const scope = requireActor(actor, "stored_value.adjust", studioId);
  M.isoDate(now); M.money(amount, { positive: true });
  const reference = txt(paymentReference).slice(0, 160);
  if (!reference) M.fail("stored_value_payment_reference_required");
  if (!["initial_credit", "legacy_opening_balance", "topup_credit"].includes(type)) M.fail("stored_value_type_invalid");
  return db.transact(tx => once(tx, scope, operationId, { command: "credit", cardId, type, amount, paymentReference: reference }, async operation => {
    const date = now.slice(0, 10);
    const [card, daily, program] = await Promise.all([
      tx.get(path("storedValueCards", cardId)), tx.get(path("storedValueDailyViews", dailyViewId(scope, date))),
      tx.get(path("storedValuePrograms", scope))
    ]);
    assertProgram(program, scope, { requireActive: true });
    if (!card || card.studioId !== scope) M.fail("stored_value_card_missing");
    if (type === "initial_credit" && (card.paymentStatus !== "unpaid" || amount !== program.initialCredit)) M.fail("stored_value_initial_credit_invalid");
    if (type === "topup_credit" && card.paymentStatus !== "payment_confirmed") M.fail("stored_value_topup_requires_paid_card");
    if (type === "legacy_opening_balance" && card.balance !== 0) M.fail("stored_value_legacy_opening_invalid");
    const entry = Ledger.record({ studioId: scope, operationId, type, amount, card, actorPersonId: actor.personId, now });
    entry.paymentReference = reference;
    const result = await applyLedger(tx, card, entry, operation, daily);
    return { cardId, transactionId: operationId, balance: result.card.balance, idempotent: false };
  }));
}

async function executeStoredValueDebitInTransaction(tx, { studioId, cardId, operationId, actor, now, amount, originalPrice, workId = null, discountPolicyId }) {
  const scope = requireActor(actor, "stored_value.charge", studioId);
  M.isoDate(now); M.money(amount, { positive: true }); M.money(originalPrice, { positive: true });
  if (!discountPolicyId || amount > originalPrice) M.fail("stored_value_discount_policy_required");
  return once(tx, scope, operationId, { command: "debit", cardId, amount, originalPrice, workId, discountPolicyId }, async operation => {
    const [card, daily, program] = await Promise.all([
      tx.get(path("storedValueCards", cardId)), tx.get(path("storedValueDailyViews", dailyViewId(scope, now.slice(0, 10)))),
      tx.get(path("storedValuePrograms", scope))
    ]);
    assertProgram(program, scope, { requireActive: true });
    if (!card || card.studioId !== scope) M.fail("stored_value_card_missing");
    if (!M.isEffective(card, now, scope)) M.fail("stored_value_card_not_effective");
    if (discountPolicyId !== program.discountRoundingPolicy) M.fail("stored_value_discount_policy_mismatch");
    const entry = Ledger.record({ studioId: scope, operationId, type: "purchase_debit", amount, card, actorPersonId: actor.personId, now, originalPrice, workId });
    entry.discountPolicyId = discountPolicyId;
    const result = await applyLedger(tx, card, entry, operation, daily);
    return { cardId, transactionId: operationId, balance: result.card.balance, idempotent: false };
  });
}

async function executeStoredValueDebit(db, input) {
  return db.transact(tx => executeStoredValueDebitInTransaction(tx, input));
}

async function reversePurchase(db, { studioId, cardId, transactionId, operationId, actor, now, reason }) {
  const scope = requireActor(actor, "stored_value.adjust", studioId);
  M.isoDate(now); const normalizedReason = txt(reason);
  if (!normalizedReason) M.fail("stored_value_reversal_reason_required");
  return db.transact(tx => once(tx, scope, operationId, { command: "reverse_purchase", cardId, transactionId, reason: normalizedReason }, async operation => {
    const reversalId = M.auditKey("reversal-target", scope, transactionId), reversalPath = path("storedValueReversals", reversalId);
    const [original, already, card, daily] = await Promise.all([
      tx.get(path("storedValueTransactions", M.transactionKey(scope, transactionId))), tx.get(reversalPath),
      tx.get(path("storedValueCards", cardId)), tx.get(path("storedValueDailyViews", dailyViewId(scope, now.slice(0, 10))))
    ]);
    if (!original || original.type !== "purchase_debit" || original.cardId !== cardId || original.studioId !== scope) M.fail("stored_value_reversal_target_invalid");
    if (already) M.fail("stored_value_already_reversed");
    if (!card || card.studioId !== scope) M.fail("stored_value_card_missing");
    const entry = Ledger.record({ studioId: scope, operationId, type: "purchase_reversal_credit", amount: original.amount, card, actorPersonId: actor.personId, now, originalPrice: original.originalPrice, workId: original.workId, reversesTransactionId: transactionId });
    entry.reason = normalizedReason;
    tx.create(reversalPath, { studioId: scope, operationId, transactionId, cardId, actorPersonId: actor.personId, reason: normalizedReason, createdAt: now });
    const result = await applyLedger(tx, card, entry, operation, daily);
    return { cardId, transactionId: operationId, balance: result.card.balance, idempotent: false };
  }));
}

async function refundTopup(db, { studioId, cardId, transactionId, operationId, actor, now, reason }) {
  const scope = requireActor(actor, "stored_value.adjust", studioId);
  M.isoDate(now); const normalizedReason = txt(reason);
  if (!normalizedReason) M.fail("stored_value_refund_reason_required");
  return db.transact(tx => once(tx, scope, operationId, { command: "refund_topup", cardId, transactionId, reason: normalizedReason }, async operation => {
    const refundId = M.auditKey("refund-target", scope, transactionId), refundPath = path("storedValueRefunds", refundId);
    const [original, already, card, daily] = await Promise.all([
      tx.get(path("storedValueTransactions", M.transactionKey(scope, transactionId))), tx.get(refundPath),
      tx.get(path("storedValueCards", cardId)), tx.get(path("storedValueDailyViews", dailyViewId(scope, now.slice(0, 10))))
    ]);
    if (!original || original.type !== "topup_credit" || original.cardId !== cardId || original.studioId !== scope) M.fail("stored_value_refund_target_invalid");
    if (already) M.fail("stored_value_already_refunded");
    if (!card || card.studioId !== scope) M.fail("stored_value_card_missing");
    const entry = Ledger.record({ studioId: scope, operationId, type: "topup_refund_debit", amount: original.amount, card, actorPersonId: actor.personId, now });
    entry.reason = normalizedReason; entry.refundsTransactionId = transactionId;
    tx.create(refundPath, { studioId: scope, operationId, transactionId, cardId, amount: original.amount, actorPersonId: actor.personId, reason: normalizedReason, createdAt: now });
    const result = await applyLedger(tx, card, entry, operation, daily);
    return { cardId, transactionId: operationId, balance: result.card.balance, idempotent: false };
  }));
}

async function updateActivation(db, { studioId, cardId, operationId, actor, now, activationScheduledAt }) {
  const scope = requireActor(actor, "stored_value.issue", studioId);
  M.isoDate(now); M.isoDate(activationScheduledAt);
  return db.transact(tx => once(tx, scope, operationId, { command: "update_activation", cardId, activationScheduledAt }, async operation => {
    const card = await tx.get(path("storedValueCards", cardId));
    if (!card || card.studioId !== scope) M.fail("stored_value_card_missing");
    const next = { ...card, activationScheduledAt, activationStatus: "scheduled", updatedAt: now, version: (card.version || 0) + 1 };
    tx.set(path("storedValueCards", cardId), next);
    tx.set(path("storedValueCardViews", cardId), view(next));
    tx.set(path("storedValueAdminViews", cardId), view(next));
    tx.create(path("storedValueActivationAudits", M.auditKey("activation-audit", scope, operation.id)), {
      studioId: scope, operationId: operation.id, cardId, before: card.activationScheduledAt || null,
      after: activationScheduledAt, actorPersonId: actor.personId, createdAt: now
    });
    tx.create(path("storedValueOperations", operation.documentId), {
      studioId: scope, operationId: operation.id, status: "completed", fingerprint: operation.fingerprint,
      result: { cardId, activationScheduledAt }, createdAt: now
    });
    return { cardId, activationScheduledAt, idempotent: false };
  }));
}

async function updateCardStatus(db, { studioId, cardId, operationId, actor, now, action, reason }) {
  const scope = requireActor(actor, "stored_value.issue", studioId), normalizedReason = txt(reason).slice(0, 500);
  M.isoDate(now);
  if (!["suspend", "resume", "close"].includes(action)) M.fail("stored_value_card_status_action_invalid");
  if (!normalizedReason) M.fail("stored_value_card_status_reason_required");
  return db.transact(tx => once(tx, scope, operationId, { command: "update_card_status", cardId, action, reason: normalizedReason }, async operation => {
    const card = await tx.get(path("storedValueCards", cardId));
    if (!card || card.studioId !== scope) M.fail("stored_value_card_missing");
    if (card.closedAt) M.fail("stored_value_card_closed");
    if (action === "suspend" && card.suspendedAt) M.fail("stored_value_card_already_suspended");
    if (action === "resume" && !card.suspendedAt) M.fail("stored_value_card_not_suspended");
    const before = { activationStatus: card.activationStatus, suspendedAt: card.suspendedAt || null, closedAt: card.closedAt || null };
    const next = { ...card, updatedAt: now, version: (card.version || 0) + 1 };
    if (action === "suspend") { next.activationStatus = "suspended"; next.suspendedAt = now; }
    if (action === "resume") { next.activationStatus = "scheduled"; next.suspendedAt = null; }
    if (action === "close") { next.activationStatus = "closed"; next.closedAt = now; next.suspendedAt = null; }
    tx.set(path("storedValueCards", cardId), next);
    tx.set(path("storedValueCardViews", cardId), view(next));
    tx.set(path("storedValueAdminViews", cardId), view(next));
    tx.create(path("storedValueActivationAudits", M.auditKey("card-status-audit", scope, operation.id)), {
      studioId: scope, operationId: operation.id, cardId, action, reason: normalizedReason, before,
      after: { activationStatus: next.activationStatus, suspendedAt: next.suspendedAt || null, closedAt: next.closedAt || null },
      actorPersonId: actor.personId, createdAt: now
    });
    tx.create(path("storedValueOperations", operation.documentId), {
      studioId: scope, operationId: operation.id, status: "completed", fingerprint: operation.fingerprint,
      result: { cardId, activationStatus: next.activationStatus }, createdAt: now
    });
    return { cardId, activationStatus: next.activationStatus, idempotent: false };
  }));
}

module.exports = {
  configureProgram, issueCard, postCredit, executeStoredValueDebit, executeStoredValueDebitInTransaction,
  reversePurchase, refundTopup, updateActivation, updateCardStatus, view, programView, assertProgram, dailyViewId
};
