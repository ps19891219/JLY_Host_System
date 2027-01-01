"use strict";

const M = require("./model");
const Notifications = require("./notifications");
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

function taipeiAccountingDate(iso) {
  return M.taipeiDate(iso);
}

function dailyLedgerTotals(previous, entry) {
  const type = entry.type;
  const add = (field, match) => (previous[field] || 0) + (type === match ? entry.amount : 0);
  const initialReceipts = add("initialReceipts", "initial_credit");
  const topupReceipts = add("topupReceipts", "topup_credit");
  return {
    initialReceipts, topupReceipts, cashReceived: initialReceipts + topupReceipts,
    purchaseDebits: add("purchaseDebits", "purchase_debit"),
    memberOriginalTotal: (previous.memberOriginalTotal || 0) + (type === "purchase_debit" ? entry.originalPrice ?? 0 : 0),
    memberDiscountTotal: (previous.memberDiscountTotal || 0) + (type === "purchase_debit"
      ? (entry.originalPrice ?? entry.amount) - (entry.sessionPayment?.due ?? entry.amount) : 0),
    purchaseRefunds: add("purchaseRefunds", "purchase_reversal_credit"),
    legacyOpeningBalance: add("legacyOpeningBalance", "legacy_opening_balance"),
    cashRefunds: add("cashRefunds", "topup_refund_debit"),
    historicalBreakdownIncomplete: previous.historicalBreakdownIncomplete === true ||
      (previous.count > 0 && previous.cashReceived === undefined)
  };
}

function view(card) {
  return {
    studioId: card.studioId, programId: card.programId, cardId: card.cardId, personId: card.personId,
    memberNumber: card.memberNumber, holderName: card.holderName || "", balance: card.balance, availableBalance: card.balance - (card.reservedDebitBalance || 0),
    paymentStatus: card.paymentStatus, activationScheduledAt: card.activationScheduledAt,
    activationTimezone: card.activationTimezone || "Asia/Taipei", activationStatus: card.activationStatus,
    claimStatus: card.claimStatus, claimedAt: card.claimedAt || null, purchasedAt: card.purchasedAt || null,
    paymentConfirmedAt: card.paymentConfirmedAt || null, suspendedAt: card.suspendedAt || null,
    closedAt: card.closedAt || null,
    recentTransactions: Array.isArray(card.recentTransactions) ? card.recentTransactions.slice(0, 10) : [],
    updatedAt: card.updatedAt
  };
}

function normalizeMemberSearch(value) {
  return txt(value).normalize("NFKC").toLowerCase().replace(/\s+/g, "");
}

function adminCardView(card) {
  const tokens = new Set();
  for (const value of [card.holderName, card.memberNumber]) {
    const chars = [...normalizeMemberSearch(value)].slice(0, 80);
    for (let start = 0; start < chars.length; start++) {
      for (let end = start + 1; end <= Math.min(chars.length, start + 12); end++) {
        tokens.add(chars.slice(start, end).join(""));
      }
    }
  }
  return { ...view(card), searchTokens: [...tokens] };
}

function programView(program, { includeHiddenPayment = false } = {}) {
  const payment = program.paymentInformation;
  return {
    studioId: program.studioId, programId: program.programId, name: program.name, currency: program.currency,
    purchasePrice: program.purchasePrice, initialCredit: program.initialCredit,
    discountBasisPoints: program.discountBasisPoints, discountRoundingPolicy: program.discountRoundingPolicy || null,
    memberNumberPrefix: program.memberNumberPrefix, status: program.status,
    manualDebitEnabled: program.manualDebitEnabled === true,
    pendingSettlementCount: program.pendingSettlementCount ?? 0,
    businessRulesStatus: program.businessRulesStatus, issuedCardCount: program.issuedCardCount || 0,
    updatedAt: program.updatedAt || program.createdAt,
    paymentInformation: payment && (payment.visible || includeHiddenPayment) ? payment : null,
    ...(includeHiddenPayment ? { totalBalance: program.totalBalance ?? (program.issuedCardCount ? null : 0) } : {})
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

async function applyLedger(tx, card, entry, operation, daily, program) {
  const scope = card.studioId;
  if (entry.balanceAfter < (card.reservedDebitBalance || 0)) M.fail("stored_value_reserved_balance");
  const transactionSummary = {
    studioId: scope, cardId: card.cardId, operationId: entry.operationId, type: entry.type, amount: entry.amount,
    balanceAfter: entry.balanceAfter, createdAt: entry.createdAt, workId: entry.workId || null,
    ...(entry.sessionId ? { sessionId: entry.sessionId } : {}),
    ...(entry.sessionStartsAt ? { sessionStartsAt: entry.sessionStartsAt } : {}),
    ...(entry.sessionPayment ? { sessionPayment: entry.sessionPayment } : {}),
    originalPrice: entry.originalPrice || null, reversesTransactionId: entry.reversesTransactionId || null,
    refundsTransactionId: entry.refundsTransactionId || null
  };
  const adminTransactionSummary = {
    ...transactionSummary, balanceBefore: entry.balanceBefore, actorPersonId: entry.actorPersonId, discountPolicyId: entry.discountPolicyId || null,
    paymentReference: entry.paymentReference || null, reason: entry.reason || null,
    ...(entry.adjustment ? { adjustment: entry.adjustment, adjustmentReason: entry.adjustmentReason } : {})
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
  const date = taipeiAccountingDate(entry.createdAt);
  const oldDaily = daily || { studioId: scope, date, credit: 0, debit: 0, count: 0 };
  if (oldDaily.studioId !== scope) M.fail("stored_value_scope_invalid");
  const credit = M.CREDIT.has(entry.type);
  if (program && Number.isSafeInteger(program.totalBalance)) {
    const nextTotal = M.money(program.totalBalance + (entry.balanceAfter - entry.balanceBefore));
    tx.set(path("storedValuePrograms", scope), { ...program, totalBalance: nextTotal });
  } else if (program) {
    tx.set(path("storedValuePrograms", scope), program);
  }
  tx.create(path("storedValueTransactions", entry.id), entry);
  const notificationType = {
    initial_credit: "purchase_completed", topup_credit: "topup_completed",
    purchase_debit: "debit_completed", purchase_reversal_credit: "refund_completed"
  }[entry.type];
  if (notificationType && card.claimedLineUserId) {
    Notifications.enqueue(tx, { studioId: scope, eventId: entry.operationId, type: notificationType,
      targetId: entry.operationId, now: entry.createdAt, lineUserId: card.claimedLineUserId });
  }
  tx.create(path("storedValueTransactionViews", entry.id), transactionSummary);
  tx.create(path("storedValueAdminTransactionViews", entry.id), adminTransactionSummary);
  tx.set(path("storedValueCards", card.cardId), next);
  tx.set(path("storedValueCardViews", card.cardId), view(next));
  tx.set(path("storedValueAdminViews", card.cardId), adminCardView(next));
  tx.set(path("storedValueDailyViews", dailyViewId(scope, date)), {
    ...oldDaily, ...dailyLedgerTotals(oldDaily, entry),
    credit: oldDaily.credit + (credit ? entry.amount : 0), debit: oldDaily.debit + (credit ? 0 : entry.amount),
    count: oldDaily.count + 1, updatedAt: entry.createdAt
  });
  tx.create(path("storedValueOperations", operation.documentId), {
    studioId: scope, operationId: operation.id, status: "completed", fingerprint: operation.fingerprint,
    result: { cardId: card.cardId, memberNumber: card.memberNumber || null, balance: next.balance, transactionId: entry.operationId }, createdAt: entry.createdAt
  });
  return { card: next, transaction: entry };
}

async function configureProgram(db, { studioId, operationId, actor, now, name, purchasePrice, initialCredit,
  discountBasisPoints, discountRoundingPolicy, memberNumberPrefix, status = "draft", businessRulesStatus = "pending_confirmation", paymentInformation }) {
  const scope = requireActor(actor, "stored_value.issue", studioId);
  M.isoDate(now); M.money(purchasePrice, { positive: true }); M.money(initialCredit, { positive: true }); M.basisPoints(discountBasisPoints);
  const prefix = M.memberNumberPrefix(memberNumberPrefix), normalizedName = txt(name).slice(0, 100), rounding = txt(discountRoundingPolicy) || null;
  if (!normalizedName) M.fail("stored_value_program_name_required");
  if (!["draft", "active", "suspended"].includes(status) || !["pending_confirmation", "confirmed"].includes(businessRulesStatus)) M.fail("stored_value_program_status_invalid");
  if (status === "active" && (businessRulesStatus !== "confirmed" || !rounding)) M.fail("stored_value_program_rules_required");
  const request = { command: "configure_program", scope, name: normalizedName, purchasePrice, initialCredit, discountBasisPoints, discountRoundingPolicy: rounding, memberNumberPrefix: prefix, status, businessRulesStatus };
  if (paymentInformation !== undefined) {
    if (!paymentInformation || typeof paymentInformation !== "object" || Array.isArray(paymentInformation)) M.fail("stored_value_payment_information_invalid");
    const { bankName, bankCode, accountNumber, accountName, instructions, visible } = paymentInformation;
    request.paymentInformation = {
      bankName: txt(bankName).slice(0, 80), bankCode: txt(bankCode),
      accountNumber: txt(accountNumber).replace(/\s+/g, ""), accountName: txt(accountName).slice(0, 80),
      instructions: txt(instructions).slice(0, 500), visible: visible === true
    };
    const payment = request.paymentInformation;
    if ((payment.bankCode && !/^\d{3}$/.test(payment.bankCode)) ||
        (payment.accountNumber && !/^\d{1,24}$/.test(payment.accountNumber)) ||
        (payment.visible && (!payment.bankName || !payment.bankCode || !payment.accountNumber))) M.fail("stored_value_payment_information_invalid");
  }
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
      nextMemberSequence: existing?.nextMemberSequence ?? 1,
      totalBalance: existing?.totalBalance ?? (existing?.issuedCardCount ? null : 0),
      manualDebitEnabled: existing?.manualDebitEnabled === true,
      pendingSettlementCount: existing?.pendingSettlementCount ?? 0,
      paymentInformation: request.paymentInformation ?? existing?.paymentInformation ?? null,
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

async function issueCardInTransaction(tx, { studioId, personId, personAliases = [], holderName = "", number = null, operationId, actor, now, activationScheduledAt, purchasedAt = null, opening = null }, purchaseBinding = null) {
  const scope = requireActor(actor, "stored_value.issue", studioId);
  M.isoDate(now); M.isoDate(activationScheduledAt); if (purchasedAt) M.isoDate(purchasedAt);
  const canonicalPersonId = txt(personId);
  if (!canonicalPersonId) M.fail("stored_value_person_required");
  const cardId = M.personKey(scope, canonicalPersonId);
  let openingEntry = null;
  if (opening !== null) {
    requireActor(actor, "stored_value.adjust", scope);
    const { type, amount } = opening;
    if (!["initial_credit", "legacy_opening_balance"].includes(type)) M.fail("stored_value_type_invalid");
    M.money(amount, { positive: type === "initial_credit" });
    const paymentReference = txt(opening.paymentReference).slice(0, 160);
    if (type === "initial_credit" && !paymentReference) M.fail("stored_value_payment_reference_required");
    openingEntry = { type, amount, paymentReference };
  }
  const personIds = [...new Set([canonicalPersonId, ...(Array.isArray(personAliases) ? personAliases : [])].map(txt).filter(Boolean))].sort();
  const personKeys = personIds.map(value => ({ personId: value, id: M.personKey(scope, value) }));
  {
    const program = assertProgram(await tx.get(path("storedValuePrograms", scope)), scope, { requireActive: true });
    const assigned = number ? M.memberNumber(number, program.memberNumberPrefix) : null;
    // Keep the previous automatic request fingerprint for already issued cards.
    const fingerprintNumber = assigned ?? M.generateMemberNumber({ studioId: scope, prefix: program.memberNumberPrefix, seed: operationId });
    const request = { command: "issue", cardId, personKeyIds: personKeys.map(item => item.id), member: fingerprintNumber, activationScheduledAt };
    if (openingEntry) request.opening = openingEntry;
    if (purchaseBinding) request.purchaseRequestId = purchaseBinding.requestId;
    return once(tx, scope, operationId, request, async operation => {
      if (openingEntry?.type === "initial_credit" && (openingEntry.amount !== program.initialCredit || (scope === "kaiwei-private" && openingEntry.amount !== 10000))) M.fail("stored_value_initial_credit_invalid");
      const daily = openingEntry ? await tx.get(path("storedValueDailyViews", dailyViewId(scope, taipeiAccountingDate(now)))) : null;
      const existingPersonKeys = await Promise.all(personKeys.map(item => tx.get(path("storedValuePersonKeys", item.id))));
      if (existingPersonKeys.some(Boolean)) M.fail("stored_value_card_already_exists");
      const indexPath = member => path("storedValueMemberNumbers", M.memberNumberKey(scope, member));
      let member = assigned ?? (scope === "kaiwei-private" ? null : fingerprintNumber);
      let nextMemberSequence = program.nextMemberSequence ?? 1;
      if (member) {
        if (await tx.get(indexPath(member))) M.fail("stored_value_member_number_taken");
      } else {
        for (let attempt = 0; attempt < 50 && nextMemberSequence <= 999999; attempt++) {
          const candidate = String(nextMemberSequence++).padStart(6, "0");
          if (!(await tx.get(indexPath(candidate)))) {
            member = candidate;
            break;
          }
        }
        if (!member) M.fail("stored_value_member_number_auto_unavailable");
      }
      const card = {
        studioId: scope, programId: scope, cardId, personId: canonicalPersonId, holderName: txt(holderName).slice(0, 80),
        memberNumber: member, balance: 0, paymentStatus: "unpaid", claimStatus: "unclaimed", activationStatus: "scheduled",
        activationScheduledAt, activationTimezone: "Asia/Taipei", purchasedAt, paymentConfirmedAt: null,
        paymentConfirmedBy: null, claimedAt: null, claimedBy: null, claimedLineUserId: null,
        recentTransactions: [], version: 1, createdAt: now, updatedAt: now
      };
      if (purchaseBinding) {
        const { lineUserId } = purchaseBinding;
        card.claimStatus = "claimed";
        card.claimedLineUserId = lineUserId;
        card.claimedAt = now;
        card.claimedBy = actor.personId;
        tx.create(path("storedValueLineBindings", M.lineKey(scope, lineUserId)), {
          studioId: scope, lineKey: M.lineKey(scope, lineUserId), lineUserId,
          personId: canonicalPersonId, cardId, status: "active", approvedAt: now, approvedBy: actor.personId
        });
      }
      personKeys.forEach(item => tx.create(path("storedValuePersonKeys", item.id), {
        studioId: scope, personId: item.personId, canonicalPersonId: card.personId, cardId
      }));
      tx.create(indexPath(member), { studioId: scope, memberNumber: member, cardId });
      const nextProgram = { ...program, nextMemberSequence, issuedCardCount: Number(program.issuedCardCount || 0) + 1,
        totalBalance: program.totalBalance ?? (program.issuedCardCount ? null : 0), updatedAt: now, updatedBy: actor.personId };
      if (openingEntry) {
        const entry = Ledger.record({ ...openingEntry, studioId: scope, operationId, card, actorPersonId: actor.personId, now });
        entry.paymentReference = openingEntry.paymentReference || null;
        const result = await applyLedger(tx, card, entry, operation, daily, nextProgram);
        return { cardId, memberNumber: member, balance: result.card.balance, transactionId: operationId, idempotent: false };
      }
      tx.set(path("storedValuePrograms", scope), nextProgram);
      tx.create(path("storedValueCards", cardId), card);
      tx.set(path("storedValueCardViews", cardId), view(card));
      tx.set(path("storedValueAdminViews", cardId), adminCardView(card));
      tx.create(path("storedValueOperations", operation.documentId), {
        studioId: scope, operationId: operation.id, status: "completed", fingerprint: operation.fingerprint,
        result: { cardId, memberNumber: member, balance: 0 }, createdAt: now
      });
      return { cardId, memberNumber: member, balance: 0, idempotent: false };
    });
  }
}

async function issueCard(db, input) {
  return db.transact(tx => issueCardInTransaction(tx, input));
}

async function issueCardForNewPerson(db, input) {
  const scope = requireActor(input.actor, "stored_value.issue", input.studioId);
  requireActor(input.actor, "stored_value.adjust", scope);
  const name = txt(input.holderName);
  if (!name || name.length > 80 || !input.opening) M.fail("stored_value_applicant_name_invalid");
  const personId = `sv_${M.auditKey("staff-person", scope, input.operationId)}`;
  return db.transact(async tx => {
    const existing = await tx.get(path("players", personId));
    if (existing && existing.displayName !== name) M.fail("stored_value_operation_conflict");
    if (!existing) {
      const candidates = await Promise.all(["displayName", "playerName", "nickname"].map(field => tx.findPlayers(field, name)));
      if (candidates.some(rows => rows.length)) M.fail("stored_value_person_match_exists");
    }
    const result = await issueCardInTransaction(tx, { ...input, studioId: scope, personId, personAliases: [], holderName: name });
    if (!existing && !result.idempotent) {
      tx.create(path("players", personId), { displayName: name, playerName: name, nickname: name, roles: [],
        identityStatus: "guest", source: "stored_value_staff", createdAt: input.now, updatedAt: input.now });
    }
    return result;
  });
}

async function postCreditInTransaction(tx, { studioId, cardId, operationId, actor, now, type, amount, paymentReference = null }) {
  const scope = requireActor(actor, "stored_value.adjust", studioId);
  M.isoDate(now); M.money(amount, { positive: true });
  const reference = txt(paymentReference).slice(0, 160);
  if (!reference) M.fail("stored_value_payment_reference_required");
  if (!["initial_credit", "legacy_opening_balance", "topup_credit"].includes(type)) M.fail("stored_value_type_invalid");
  return once(tx, scope, operationId, { command: "credit", cardId, type, amount, paymentReference: reference }, async operation => {
    const date = taipeiAccountingDate(now);
    const [card, daily, program] = await Promise.all([
      tx.get(path("storedValueCards", cardId)), tx.get(path("storedValueDailyViews", dailyViewId(scope, date))),
      tx.get(path("storedValuePrograms", scope))
    ]);
    assertProgram(program, scope, { requireActive: true });
    if (!card || card.studioId !== scope) M.fail("stored_value_card_missing");
    if (type === "initial_credit" && (card.paymentStatus !== "unpaid" || amount !== program.initialCredit)) M.fail("stored_value_initial_credit_invalid");
    if (type === "topup_credit" && card.paymentStatus !== "payment_confirmed") M.fail("stored_value_topup_requires_paid_card");
    if (type === "legacy_opening_balance" && (card.balance !== 0 || card.paymentStatus !== "unpaid")) M.fail("stored_value_legacy_opening_invalid");
    const entry = Ledger.record({ studioId: scope, operationId, type, amount, card, actorPersonId: actor.personId, now });
    entry.paymentReference = reference;
    const result = await applyLedger(tx, card, entry, operation, daily, program);
    return { cardId, transactionId: operationId, balance: result.card.balance, idempotent: false };
  });
}

async function settleSessionPayment(tx, { studioId, actor, row, now }) {
  const scope = requireActor(actor, "stored_value.charge", studioId);
  const payment = row.sessionPayment;
  const cardKey = path("storedValueCards", row.cardId);
  const dailyKey = path("storedValueDailyViews", dailyViewId(scope, taipeiAccountingDate(now)));
  const programKey = path("storedValuePrograms", scope);
  const [card, program] = await Promise.all([tx.get(cardKey), tx.get(programKey)]);
  assertProgram(program, scope, { requireActive: true });
  if (!M.isEffective(card, now, scope) || !payment ||
      (card.reservedDebitBalance || 0) < payment.reserved) M.fail("stored_value_session_payment_invalid");
  if (payment.topup) {
    await postCreditInTransaction(tx, {studioId: scope, cardId: row.cardId, operationId: "session-topup-" + row.id,
      actor, now, type: "topup_credit", amount: payment.topup, paymentReference: "場次核銷 " + row.sessionId});
  }
  return once(tx, scope, "session-debit-" + row.id, { requestId: row.id, payment }, async operation => {
    const [funded, daily, currentProgram] = await Promise.all([tx.get(cardKey), tx.get(dailyKey), tx.get(programKey)]);
    const released = { ...funded, reservedDebitBalance: funded.reservedDebitBalance - payment.reserved };
    const entry = Ledger.record({studioId: scope, operationId: operation.id, type: "purchase_debit",
      amount: payment.card, card: released, actorPersonId: actor.personId, now, originalPrice: row.originalPrice,
      workId: row.note, sessionId: row.sessionId, sessionStartsAt: row.sessionStartsAt});
    entry.sessionPayment = payment;
    entry.discountPolicyId = currentProgram.discountRoundingPolicy;
    const result = await applyLedger(tx, released, entry, operation, daily, currentProgram);
    return { transactionId: operation.id, balance: result.card.balance };
  });
}

async function postCredit(db, input) {
  return db.transact(tx => postCreditInTransaction(tx, input));
}

async function executeStoredValueDebitInTransaction(tx, { studioId, cardId, operationId, actor, now, amount, originalPrice, workId = null, sessionId = null, sessionStartsAt = null, discountPolicyId, calculateDiscount = false, adjustment = 0, adjustmentReason = "" }) {
  const scope = requireActor(actor, "stored_value.charge", studioId);
  M.isoDate(now); M.money(amount, { positive: true }); M.money(originalPrice, { positive: true });
  if (!discountPolicyId || amount > originalPrice) M.fail("stored_value_discount_policy_required");
  M.money(adjustment);
  const reason = txt(adjustmentReason).slice(0, 160);
  if (adjustment && !reason) M.fail("stored_value_settlement_adjustment_invalid");
  const charged = M.money(amount - adjustment, { positive: true });
  if (sessionStartsAt != null) M.isoDate(sessionStartsAt);
  if (sessionId && !/^[a-f0-9]{64}$/.test(sessionId)) M.fail("stored_value_session_invalid");
  const request = { command: "debit", cardId, amount, originalPrice, workId, discountPolicyId,
    ...(sessionId ? { sessionId } : {}), ...(sessionStartsAt ? { sessionStartsAt } : {}),
    ...(adjustment ? { adjustment, adjustmentReason: reason } : {}) };
  return once(tx, scope, operationId, request, async operation => {
    const [card, daily, program] = await Promise.all([
      tx.get(path("storedValueCards", cardId)), tx.get(path("storedValueDailyViews", dailyViewId(scope, taipeiAccountingDate(now)))),
      tx.get(path("storedValuePrograms", scope))
    ]);
    assertProgram(program, scope, { requireActive: true });
    if (!card || card.studioId !== scope) M.fail("stored_value_card_missing");
    if (!M.isEffective(card, now, scope)) M.fail("stored_value_card_not_effective");
    if (discountPolicyId !== program.discountRoundingPolicy) M.fail("stored_value_discount_policy_mismatch");
    if (calculateDiscount) {
      const expected = M.exactDiscountAmount(originalPrice, program.discountBasisPoints);
      if (expected !== null && amount !== expected) M.fail("stored_value_discount_amount_changed");
    }
    const entry = Ledger.record({ studioId: scope, operationId, type: "purchase_debit", amount: charged, card, actorPersonId: actor.personId, now, originalPrice, workId, sessionId, sessionStartsAt });
    entry.discountPolicyId = discountPolicyId;
    if (adjustment) { entry.adjustment = adjustment; entry.adjustmentReason = reason; }
    const result = await applyLedger(tx, card, entry, operation, daily, program);
    return { cardId, transactionId: operationId, balance: result.card.balance, idempotent: false };
  });
}

async function executeStoredValueDebit(db, input) {
  return db.transact(tx => executeStoredValueDebitInTransaction(tx, input));
}

async function reversePurchase(db, { studioId, cardId, transactionId, operationId, actor, now, reason, amount = null }) {
  const scope = requireActor(actor, "stored_value.adjust", studioId);
  M.isoDate(now); const normalizedReason = txt(reason);
  if (amount !== null && (!Number.isSafeInteger(amount) || amount <= 0)) M.fail("stored_value_refund_amount_invalid");
  const request = { command: "reverse_purchase", cardId, transactionId, reason: normalizedReason };
  if (amount !== null) request.amount = amount;
  return db.transact(tx => once(tx, scope, operationId, request, async operation => {
    const reversalId = M.auditKey("reversal-target", scope, transactionId), reversalPath = path("storedValueReversals", reversalId);
    const [original, already, card, daily, program] = await Promise.all([
      tx.get(path("storedValueTransactions", M.transactionKey(scope, transactionId))), tx.get(reversalPath),
      tx.get(path("storedValueCards", cardId)), tx.get(path("storedValueDailyViews", dailyViewId(scope, taipeiAccountingDate(now)))),
      tx.get(path("storedValuePrograms", scope))
    ]);
    if (!original || original.type !== "purchase_debit" || original.cardId !== cardId || original.studioId !== scope) M.fail("stored_value_reversal_target_invalid");
    // Historical reversal markers represent a full refund.
    const refunded = already ? (already.refundedAmount ?? original.amount) : 0;
    const remaining = original.amount - refunded;
    if (remaining <= 0) M.fail("stored_value_already_reversed");
    const refundAmount = amount ?? remaining;
    if (refundAmount > remaining) M.fail("stored_value_refund_exceeds_remaining");
    if (!card || card.studioId !== scope) M.fail("stored_value_card_missing");
    const entry = Ledger.record({ studioId: scope, operationId, type: "purchase_reversal_credit", amount: refundAmount, card, actorPersonId: actor.personId, now, originalPrice: original.originalPrice, workId: original.workId, sessionId: original.sessionId, sessionStartsAt: original.sessionStartsAt, reversesTransactionId: transactionId });
    entry.reason = normalizedReason;
    tx.set(reversalPath, { studioId: scope, operationId, transactionId, cardId, actorPersonId: actor.personId, reason: normalizedReason, refundedAmount: refunded + refundAmount, createdAt: already?.createdAt ?? now, updatedAt: now });
    const result = await applyLedger(tx, card, entry, operation, daily, program);
    return { cardId, transactionId: operationId, balance: result.card.balance, idempotent: false };
  }));
}

async function refundTopup(db, { studioId, cardId, transactionId, operationId, actor, now, reason }) {
  const scope = requireActor(actor, "stored_value.adjust", studioId);
  M.isoDate(now); const normalizedReason = txt(reason);
  if (!normalizedReason) M.fail("stored_value_refund_reason_required");
  return db.transact(tx => once(tx, scope, operationId, { command: "refund_topup", cardId, transactionId, reason: normalizedReason }, async operation => {
    const refundId = M.auditKey("refund-target", scope, transactionId), refundPath = path("storedValueRefunds", refundId);
    const [original, already, card, daily, program] = await Promise.all([
      tx.get(path("storedValueTransactions", M.transactionKey(scope, transactionId))), tx.get(refundPath),
      tx.get(path("storedValueCards", cardId)), tx.get(path("storedValueDailyViews", dailyViewId(scope, taipeiAccountingDate(now)))),
      tx.get(path("storedValuePrograms", scope))
    ]);
    if (!original || original.type !== "topup_credit" || original.cardId !== cardId || original.studioId !== scope) M.fail("stored_value_refund_target_invalid");
    if (already) M.fail("stored_value_already_refunded");
    if (!card || card.studioId !== scope) M.fail("stored_value_card_missing");
    const entry = Ledger.record({ studioId: scope, operationId, type: "topup_refund_debit", amount: original.amount, card, actorPersonId: actor.personId, now });
    entry.reason = normalizedReason; entry.refundsTransactionId = transactionId;
    tx.create(refundPath, { studioId: scope, operationId, transactionId, cardId, amount: original.amount, actorPersonId: actor.personId, reason: normalizedReason, createdAt: now });
    const result = await applyLedger(tx, card, entry, operation, daily, program);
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
    tx.set(path("storedValueAdminViews", cardId), adminCardView(next));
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
    tx.set(path("storedValueAdminViews", cardId), adminCardView(next));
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
  configureProgram, issueCard, issueCardForNewPerson, issueCardInTransaction, postCredit, postCreditInTransaction, executeStoredValueDebit, executeStoredValueDebitInTransaction,
  settleSessionPayment, reversePurchase, refundTopup, updateActivation, updateCardStatus, view, adminCardView, normalizeMemberSearch, programView, assertProgram, dailyViewId, taipeiAccountingDate, dailyLedgerTotals
};
