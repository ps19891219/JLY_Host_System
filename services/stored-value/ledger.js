"use strict";

const M = require("./model");

function record({ studioId, operationId, type, amount, card, actorPersonId, now, originalPrice = null, workId = null, sessionId = null, sessionStartsAt = null, reversesTransactionId = null }) {
  const scope = M.studioId(studioId), rawOperationId = M.validateOperationId(operationId);
  if (!card || card.studioId !== scope || !card.cardId || !card.personId) M.fail("stored_value_card_invalid");
  M.money(amount, { positive: !["legacy_opening_balance", "purchase_debit"].includes(type) });
  const before = M.money(card.balance);
  return {
    id: M.transactionKey(scope, rawOperationId), operationId: rawOperationId, studioId: scope, cardId: card.cardId,
    personId: card.personId, type, amount, balanceBefore: before, balanceAfter: M.computeBalance(before, type, amount),
    actorPersonId: String(actorPersonId || ""), originalPrice: originalPrice === null ? null : M.money(originalPrice, { positive: true }),
    workId: workId || null, ...(sessionId ? { sessionId } : {}),
    ...(sessionStartsAt ? { sessionStartsAt: M.isoDate(sessionStartsAt) } : {}), reversesTransactionId: reversesTransactionId || null, createdAt: M.isoDate(now)
  };
}

module.exports = { record };
