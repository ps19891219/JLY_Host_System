"use strict";

const crypto = require("node:crypto");

const CREDIT = new Set(["initial_credit", "legacy_opening_balance", "topup_credit", "purchase_reversal_credit"]);
const DEBIT = new Set(["purchase_debit", "topup_refund_debit"]);

function fail(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

function studioId(value) {
  const id = String(value == null ? "" : value).trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/.test(id)) fail("stored_value_studio_invalid");
  return id;
}

function money(value, { positive = false } = {}) {
  if (!Number.isSafeInteger(value) || value < 0 || (positive && value === 0)) fail("stored_value_invalid_integer_twd");
  return value;
}

function basisPoints(value) {
  if (!Number.isSafeInteger(value) || value < 0 || value > 10000) fail("stored_value_discount_invalid");
  return value;
}

function hash(parts) {
  return crypto.createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

function scopedKey(namespace, rawStudioId, value) {
  const scope = studioId(rawStudioId), normalized = String(value == null ? "" : value).trim();
  if (!normalized) fail("stored_value_scope_value_required");
  return hash([namespace, scope, normalized]);
}

function personKey(rawStudioId, personId) {
  const value = String(personId == null ? "" : personId).trim();
  if (!value) fail("stored_value_person_required");
  return scopedKey("jly-stored-value-person-key-v2", rawStudioId, value);
}

function lineKey(rawStudioId, lineUserId) {
  const value = String(lineUserId == null ? "" : lineUserId).trim();
  if (!value) fail("stored_value_line_identity_required");
  return scopedKey("jly-stored-value-line-v2", rawStudioId, value);
}

function validateOperationId(value) {
  const id = String(value == null ? "" : value).trim();
  if (!/^[A-Za-z0-9_-]{8,100}$/.test(id)) fail("stored_value_operation_invalid");
  return id;
}

function operationKey(rawStudioId, operationId) {
  return scopedKey("jly-stored-value-operation-v2", rawStudioId, validateOperationId(operationId));
}

function transactionKey(rawStudioId, operationId) {
  return scopedKey("jly-stored-value-transaction-v2", rawStudioId, validateOperationId(operationId));
}

function memberNumberPrefix(value) {
  const prefix = String(value == null ? "" : value).trim().toUpperCase();
  if (!/^[A-Z0-9]{2,8}$/.test(prefix)) fail("stored_value_member_number_prefix_invalid");
  return prefix;
}

function memberNumber(value, expectedPrefix = null) {
  const number = String(value || "").trim().toUpperCase();
  if (/^\d{6}$/.test(number) && number !== "000000") return number;
  if (!/^[A-Z0-9]{2,8}-(?:[0-9]{3,12}|[A-Z2-9]{6,12})$/.test(number)) fail("stored_value_member_number_invalid");
  if (expectedPrefix && !number.startsWith(`${memberNumberPrefix(expectedPrefix)}-`)) fail("stored_value_member_number_prefix_mismatch");
  return number;
}

function memberNumberKey(rawStudioId, value) {
  return scopedKey("jly-stored-value-member-number-v2", rawStudioId, memberNumber(value));
}

function auditKey(namespace, rawStudioId, operationId) {
  return scopedKey(`jly-stored-value-${namespace}-v2`, rawStudioId, validateOperationId(operationId));
}

function generateMemberNumber({ studioId: rawStudioId, prefix, seed }) {
  const scope = studioId(rawStudioId), normalizedPrefix = memberNumberPrefix(prefix), alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = typeof seed === "string" && seed.trim()
    ? crypto.createHash("sha256").update(JSON.stringify(["jly-stored-value-member-number-v2", scope, seed.trim()])).digest()
    : crypto.randomBytes(8);
  let output = `${normalizedPrefix}-`;
  for (let index = 0; index < 8; index += 1) output += alphabet[bytes[index] % alphabet.length];
  return output;
}

function isoDate(value) {
  if (typeof value !== "string" || !/^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(\.\d+)?Z$/.test(value) || !Number.isFinite(Date.parse(value))) fail("stored_value_datetime_invalid");
  return value;
}

function taipeiDate(now) {
  return new Date(Date.parse(isoDate(now)) + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function isEffective(card, now, expectedStudioId = null) {
  const current = Date.parse(isoDate(now));
  const activation = card && card.activationScheduledAt ? Date.parse(isoDate(card.activationScheduledAt)) : NaN;
  const scopeMatches = !expectedStudioId || (card && card.studioId === studioId(expectedStudioId));
  return !!card && scopeMatches && card.paymentStatus === "payment_confirmed" && Number.isFinite(activation) && current >= activation &&
    !card.suspendedAt && !card.closedAt && !["suspended", "closed"].includes(card.activationStatus);
}

function computeBalance(balance, type, amount) {
  money(balance); money(amount, { positive: !["legacy_opening_balance", "purchase_debit"].includes(type) });
  const sign = CREDIT.has(type) ? 1 : DEBIT.has(type) ? -1 : 0;
  if (!sign) fail("stored_value_type_invalid");
  const next = balance + sign * amount;
  if (!Number.isSafeInteger(next)) fail("stored_value_overflow");
  if (next < 0) fail("stored_value_insufficient_balance");
  return next;
}

function exactDiscountAmount(originalPrice, discountBasisPoints) {
  const price = money(originalPrice, { positive: true });
  const rate = basisPoints(discountBasisPoints);
  const product = BigInt(price) * BigInt(rate);
  return product % 10000n === 0n ? Number(product / 10000n) : null;
}

module.exports = {
  CREDIT, DEBIT, fail, studioId, money, basisPoints, personKey, lineKey, operationKey, transactionKey,
  memberNumberKey, auditKey, memberNumberPrefix, memberNumber, generateMemberNumber, validateOperationId,
  isoDate, isEffective, computeBalance, exactDiscountAmount
};

module.exports.taipeiDate = taipeiDate;
