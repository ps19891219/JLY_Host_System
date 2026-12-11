"use strict";

const M = require("./model");
const Ledger = require("./ledger");

// The adapter must implement transact(handler), where transaction get/create/set
// use Firestore document paths and all reads complete before the first write.
function requireActor(actor, permission) {
  if (!actor || actor.studioId !== M.STUDIO_ID || !actor.personId || actor.active !== true ||
      !Array.isArray(actor.permissions) || !actor.permissions.includes(permission)) M.fail("stored_value_permission_denied");
}
function path(collection, id) { return `${collection}/${String(id)}`; }
function dailyViewId(date) { return `${M.STUDIO_ID}__${date}`; }
function view(card) {
  return { studioId: M.STUDIO_ID, cardId: card.cardId, personId: card.personId, memberNumber: card.memberNumber,
    holderName: card.holderName || "",
    balance: card.balance, paymentStatus: card.paymentStatus, activationScheduledAt: card.activationScheduledAt,
    activationStatus: card.activationStatus, claimStatus: card.claimStatus, claimedAt: card.claimedAt || null,
    purchasedAt: card.purchasedAt || null, paymentConfirmedAt: card.paymentConfirmedAt || null,
    suspendedAt: card.suspendedAt || null, closedAt: card.closedAt || null,
    recentTransactions: Array.isArray(card.recentTransactions) ? card.recentTransactions.slice(0, 10) : [], updatedAt: card.updatedAt };
}
async function applyLedger(tx, card, entry, operation, daily) {
  const transactionSummary = { studioId: M.STUDIO_ID, cardId: card.cardId, operationId: entry.operationId, type: entry.type, amount: entry.amount,
    balanceAfter: entry.balanceAfter, createdAt: entry.createdAt, workId: entry.workId || null, originalPrice: entry.originalPrice || null,
    reversesTransactionId: entry.reversesTransactionId || null, refundsTransactionId: entry.refundsTransactionId || null };
  const adminTransactionSummary = { ...transactionSummary, actorPersonId: entry.actorPersonId,
    discountPolicyId: entry.discountPolicyId || null, paymentReference: entry.paymentReference || null, reason: entry.reason || null };
  const next = { ...card, balance: entry.balanceAfter,
    recentTransactions: [transactionSummary, ...(Array.isArray(card.recentTransactions) ? card.recentTransactions : [])].slice(0, 10),
    updatedAt: entry.createdAt, version: (card.version || 0) + 1 };
  if (entry.type === "initial_credit" || entry.type === "legacy_opening_balance") {
    next.paymentStatus = "payment_confirmed";
    next.paymentConfirmedAt = entry.createdAt;
    next.paymentConfirmedBy = entry.actorPersonId;
    next.paymentReference = entry.paymentReference || null;
  }
  const date = entry.createdAt.slice(0, 10);
  const oldDaily = daily || { studioId: M.STUDIO_ID, date, credit: 0, debit: 0, count: 0 };
  const credit = M.CREDIT.has(entry.type);
  await tx.create(path("storedValueTransactions", entry.operationId), entry);
  await tx.create(path("storedValueTransactionViews", entry.operationId), transactionSummary);
  await tx.create(path("storedValueAdminTransactionViews", entry.operationId), adminTransactionSummary);
  await tx.set(path("storedValueCards", card.cardId), next);
  await tx.set(path("storedValueCardViews", card.cardId), view(next));
  await tx.set(path("storedValueAdminViews", card.cardId), view(next));
  await tx.set(path("storedValueDailyViews", dailyViewId(date)), { ...oldDaily, credit: oldDaily.credit + (credit ? entry.amount : 0), debit: oldDaily.debit + (credit ? 0 : entry.amount), count: oldDaily.count + 1, updatedAt: entry.createdAt });
  await tx.create(path("storedValueOperations", operation.id), { status: "completed", fingerprint: operation.fingerprint, result: { cardId: card.cardId, balance: next.balance, transactionId: entry.operationId }, createdAt: entry.createdAt });
  return { card: next, transaction: entry };
}
function fingerprint(input) { return JSON.stringify(input, Object.keys(input).sort()); }
async function once(tx, operationId, request, work) {
  if (typeof operationId !== "string" || !/^[A-Za-z0-9_-]{8,100}$/.test(operationId)) M.fail("stored_value_operation_invalid");
  const opPath = path("storedValueOperations", operationId), op = await tx.get(opPath), fp = fingerprint(request);
  if (op) {
    if (op.fingerprint !== fp) M.fail("stored_value_operation_conflict");
    return { ...op.result, idempotent: true };
  }
  return work({ id: operationId, fingerprint: fp });
}

async function issueCard(db, { personId, personAliases = [], holderName = "", number, operationId, actor, now, activationScheduledAt, purchasedAt = null }) {
  requireActor(actor, "stored_value.issue"); M.isoDate(now); M.isoDate(activationScheduledAt);
  const canonicalPersonId = String(personId || "").trim(), id = M.personKey(canonicalPersonId), member = M.memberNumber(number);
  const personIds = [...new Set([canonicalPersonId, ...(Array.isArray(personAliases) ? personAliases : [])].map(value => String(value || "").trim()).filter(Boolean))].sort();
  const personKeys = personIds.map(value => ({ personId: value, id: M.personKey(value) }));
  return db.transact(async tx => once(tx, operationId, { command: "issue", id, personKeyIds: personKeys.map(item => item.id), member, activationScheduledAt }, async op => {
    const nk = path("storedValueMemberNumbers", member), programPath = path("storedValuePrograms", M.PROGRAM_ID);
    const [existingPersonKeys, numberKey, program] = await Promise.all([Promise.all(personKeys.map(item => tx.get(path("storedValuePersonKeys", item.id)))), tx.get(nk), tx.get(programPath)]);
    if (existingPersonKeys.some(Boolean)) M.fail("stored_value_card_already_exists");
    if (numberKey) M.fail("stored_value_member_number_taken");
    if (program && (program.studioId !== M.STUDIO_ID || program.currency !== "TWD" || program.initialCredit !== M.INITIAL_CREDIT)) M.fail("stored_value_program_invalid");
    const card = { studioId: M.STUDIO_ID, programId: M.PROGRAM_ID, cardId: id, personId: canonicalPersonId, holderName: String(holderName || "").trim().slice(0, 80), memberNumber: member,
      balance: 0, paymentStatus: "unpaid", claimStatus: "unclaimed", activationStatus: "scheduled", activationScheduledAt,
      activationTimezone: "Asia/Taipei", purchasedAt, paymentConfirmedAt: null, paymentConfirmedBy: null,
      claimedAt: null, claimedBy: null, claimedLineUserId: null, recentTransactions: [], version: 1, createdAt: now, updatedAt: now };
    if (!program) tx.create(programPath, { studioId: M.STUDIO_ID, programId: M.PROGRAM_ID, name: "凱崴私團終身儲值會員卡", currency: "TWD", purchasePrice: M.INITIAL_CREDIT, initialCredit: M.INITIAL_CREDIT, discountBasisPoints: 9000, discountRoundingPolicy: null, businessRulesStatus: "pending_confirmation", createdAt: now, createdBy: actor.personId });
    personKeys.forEach(item => tx.create(path("storedValuePersonKeys", item.id), { studioId: M.STUDIO_ID, personId: item.personId, canonicalPersonId: card.personId, cardId: id }));
    tx.create(nk, { studioId: M.STUDIO_ID, memberNumber: member, cardId: id });
    tx.create(path("storedValueCards", id), card);
    tx.set(path("storedValueCardViews", id), view(card));
    tx.set(path("storedValueAdminViews", id), view(card));
    tx.create(path("storedValueOperations", op.id), { status: "completed", fingerprint: op.fingerprint, result: { cardId: id, memberNumber: member, balance: 0 }, createdAt: now });
    return { cardId: id, memberNumber: member, balance: 0, idempotent: false };
  }));
}

async function postCredit(db, { cardId, operationId, actor, now, type, amount, paymentReference = null }) {
  requireActor(actor, "stored_value.adjust"); M.isoDate(now); M.money(amount, { positive: true });
  if (!["initial_credit", "legacy_opening_balance", "topup_credit"].includes(type)) M.fail("stored_value_type_invalid");
  return db.transact(async tx => once(tx, operationId, { command: "credit", cardId, type, amount, paymentReference }, async op => {
    const cardPath = path("storedValueCards", cardId), date = now.slice(0, 10);
    const [card, daily] = await Promise.all([tx.get(cardPath), tx.get(path("storedValueDailyViews", dailyViewId(date)))]);
    if (!card) M.fail("stored_value_card_missing");
    if (type === "initial_credit" && (card.paymentStatus !== "unpaid" || amount !== M.INITIAL_CREDIT)) M.fail("stored_value_initial_credit_invalid");
    if (type === "topup_credit" && card.paymentStatus !== "payment_confirmed") M.fail("stored_value_topup_requires_paid_card");
    if (type === "legacy_opening_balance" && card.balance !== 0) M.fail("stored_value_legacy_opening_invalid");
    const entry = Ledger.record({ operationId, type, amount, card, actorPersonId: actor.personId, now }); entry.paymentReference = paymentReference;
    const result = await applyLedger(tx, card, entry, op, daily);
    return { cardId, transactionId: operationId, balance: result.card.balance, idempotent: false };
  }));
}

async function executeStoredValueDebitInTransaction(tx, { cardId, operationId, actor, now, amount, originalPrice, workId = null, discountPolicyId }) {
  requireActor(actor, "stored_value.charge"); M.isoDate(now); M.money(amount, { positive: true }); M.money(originalPrice, { positive: true });
  if (!discountPolicyId || amount > originalPrice) M.fail("stored_value_discount_policy_required");
  return once(tx, operationId, { command: "debit", cardId, amount, originalPrice, workId, discountPolicyId }, async op => {
    const [card, daily] = await Promise.all([tx.get(path("storedValueCards", cardId)), tx.get(path("storedValueDailyViews", dailyViewId(now.slice(0, 10))))]);
    if (!card) M.fail("stored_value_card_missing");
    if (!M.isEffective(card, now)) M.fail("stored_value_card_not_effective");
    const entry = Ledger.record({ operationId, type: "purchase_debit", amount, card, actorPersonId: actor.personId, now, originalPrice, workId });
    entry.discountPolicyId = discountPolicyId;
    const result = await applyLedger(tx, card, entry, op, daily);
    return { cardId, transactionId: operationId, balance: result.card.balance, idempotent: false };
  });
}
async function executeStoredValueDebit(db, input) {
  return db.transact(tx => executeStoredValueDebitInTransaction(tx, input));
}

async function reversePurchase(db, { cardId, transactionId, operationId, actor, now, reason }) {
  requireActor(actor, "stored_value.adjust"); M.isoDate(now);
  if (!String(reason || "").trim()) M.fail("stored_value_reversal_reason_required");
  return db.transact(async tx => once(tx, operationId, { command: "reverse_purchase", cardId, transactionId, reason: String(reason).trim() }, async op => {
    const reversalPath = path("storedValueReversals", transactionId);
    const [original, already, card, daily] = await Promise.all([
      tx.get(path("storedValueTransactions", transactionId)),
      tx.get(reversalPath),
      tx.get(path("storedValueCards", cardId)),
      tx.get(path("storedValueDailyViews", dailyViewId(now.slice(0, 10))))
    ]);
    if (!original || original.type !== "purchase_debit" || original.cardId !== cardId || original.studioId !== M.STUDIO_ID) M.fail("stored_value_reversal_target_invalid");
    if (already) M.fail("stored_value_already_reversed");
    if (!card) M.fail("stored_value_card_missing");
    const entry = Ledger.record({ operationId, type: "purchase_reversal_credit", amount: original.amount, card, actorPersonId: actor.personId, now, originalPrice: original.originalPrice, workId: original.workId, reversesTransactionId: transactionId });
    entry.reason = String(reason).trim();
    tx.create(reversalPath, { operationId, transactionId, cardId, actorPersonId: actor.personId, reason: entry.reason, createdAt: now });
    const result = await applyLedger(tx, card, entry, op, daily);
    return { cardId, transactionId: operationId, balance: result.card.balance, idempotent: false };
  }));
}

async function refundTopup(db, { cardId, transactionId, operationId, actor, now, reason }) {
  requireActor(actor, "stored_value.adjust"); M.isoDate(now);
  const normalizedReason = String(reason || "").trim();
  if (!normalizedReason) M.fail("stored_value_refund_reason_required");
  return db.transact(async tx => once(tx, operationId, { command: "refund_topup", cardId, transactionId, reason: normalizedReason }, async op => {
    const refundPath = path("storedValueRefunds", transactionId);
    const [original, already, card, daily] = await Promise.all([
      tx.get(path("storedValueTransactions", transactionId)), tx.get(refundPath), tx.get(path("storedValueCards", cardId)),
      tx.get(path("storedValueDailyViews", dailyViewId(now.slice(0, 10))))
    ]);
    if (!original || original.type !== "topup_credit" || original.cardId !== cardId || original.studioId !== M.STUDIO_ID) M.fail("stored_value_refund_target_invalid");
    if (already) M.fail("stored_value_already_refunded");
    if (!card) M.fail("stored_value_card_missing");
    const entry = Ledger.record({ operationId, type: "topup_refund_debit", amount: original.amount, card, actorPersonId: actor.personId, now });
    entry.reason = normalizedReason; entry.refundsTransactionId = transactionId;
    tx.create(refundPath, { operationId, transactionId, cardId, amount: original.amount, actorPersonId: actor.personId, reason: normalizedReason, createdAt: now });
    const result = await applyLedger(tx, card, entry, op, daily);
    return { cardId, transactionId: operationId, balance: result.card.balance, idempotent: false };
  }));
}

async function updateActivation(db, { cardId, operationId, actor, now, activationScheduledAt }) {
  requireActor(actor, "stored_value.issue"); M.isoDate(now); M.isoDate(activationScheduledAt);
  return db.transact(async tx => once(tx, operationId, { command: "update_activation", cardId, activationScheduledAt }, async op => {
    const card = await tx.get(path("storedValueCards", cardId));
    if (!card || card.studioId !== M.STUDIO_ID) M.fail("stored_value_card_missing");
    const next = { ...card, activationScheduledAt, activationStatus: "scheduled", updatedAt: now, version: (card.version || 0) + 1 };
    tx.set(path("storedValueCards", cardId), next); tx.set(path("storedValueCardViews", cardId), view(next)); tx.set(path("storedValueAdminViews", cardId), view(next));
    tx.create(path("storedValueActivationAudits", operationId), { studioId: M.STUDIO_ID, cardId, before: card.activationScheduledAt || null, after: activationScheduledAt, actorPersonId: actor.personId, createdAt: now });
    tx.create(path("storedValueOperations", op.id), { status: "completed", fingerprint: op.fingerprint, result: { cardId, activationScheduledAt }, createdAt: now });
    return { cardId, activationScheduledAt, idempotent: false };
  }));
}

module.exports = { issueCard, postCredit, executeStoredValueDebit, executeStoredValueDebitInTransaction, reversePurchase, refundTopup, updateActivation, view, dailyViewId };
