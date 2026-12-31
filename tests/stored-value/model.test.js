"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const M=require("../../services/stored-value/model"),{record}=require("../../services/stored-value/ledger");
const STUDIO="kaiwei-private",OTHER="second-studio";
test("TWD amounts are safe integer dollars",()=>{assert.equal(M.money(10000),10000);assert.throws(()=>M.money(10.5),{code:"stored_value_invalid_integer_twd"});assert.throws(()=>M.money(Number.MAX_SAFE_INTEGER+1),{code:"stored_value_invalid_integer_twd"});});
test("canonical Person key is deterministic and studio scoped",()=>{assert.equal(M.personKey(STUDIO," person-a "),M.personKey(STUDIO,"person-a"));assert.notEqual(M.personKey(STUDIO,"person-a"),M.personKey(OTHER,"person-a"));assert.match(M.personKey(STUDIO,"person-a"),/^[a-f0-9]{64}$/);});
test("operation, LINE and member-number keys are studio scoped",()=>{assert.notEqual(M.operationKey(STUDIO,"operation-0001"),M.operationKey(OTHER,"operation-0001"));assert.notEqual(M.lineKey(STUDIO,"U-line"),M.lineKey(OTHER,"U-line"));assert.notEqual(M.memberNumberKey(STUDIO,"KW-8F42P7"),M.memberNumberKey(OTHER,"KW-8F42P7"));});
test("member number is normalized but never an authorization credential",()=>{assert.equal(M.memberNumber("kw-8f42p7"),"KW-8F42P7");assert.throws(()=>M.memberNumber("KW-ABC"),{code:"stored_value_member_number_invalid"});});
test("notification writes use a stable event ID and a Studio-scoped private audience", () => {
  const { enqueue } = require("../../services/stored-value/notifications");
  const entries = [];
  const tx = { create: (path, row) => entries.push({ path, row }) };
  const input = { studioId: STUDIO, eventId: "topup-example-123", type: "topup_completed",
    targetId: "topup-example-123", now: "2026-12-31T00:00:00Z", lineUserId: "U-player" };
  enqueue(tx, input);
  enqueue(tx, input);
  assert.deepEqual(entries[0], entries[1]);
  assert.equal(entries[0].row.audience, M.lineKey(STUDIO, "U-player"));
  assert.equal(entries[0].row.lineUserId, undefined);
  assert.equal(entries[0].row.readAt, null);
});
test("Taipei reconciliation counts only purchase and top-up receipts as actual receipts", () => {
  const { dailyLedgerTotals, taipeiAccountingDate } = require("../../services/stored-value/commands");
  assert.equal(taipeiAccountingDate("2026-12-31T16:00:00Z"), "2027-01-01");
  const daily = [
    {type:"initial_credit", amount:10000}, {type:"topup_credit", amount:3000},
    {type:"purchase_debit", amount:900}, {type:"purchase_reversal_credit", amount:300},
    {type:"legacy_opening_balance", amount:500}
  ].reduce(dailyLedgerTotals, {});
  assert.equal(daily.cashReceived, 13000);
  assert.equal(daily.purchaseDebits, 900);
  assert.equal(daily.purchaseRefunds, 300);
  assert.equal(daily.legacyOpeningBalance, 500);
});
test("hidden bank details are omitted from the player program view", () => {
  const { programView } = require("../../services/stored-value/commands");
  const payment = { bankCode: "004", accountNumber: "00001234", visible: false };
  assert.equal(programView({ paymentInformation: payment }).paymentInformation, null);
  assert.equal(programView({ paymentInformation: payment }, { includeHiddenPayment: true }).paymentInformation.accountNumber, "00001234");
  assert.equal(programView({ paymentInformation: { ...payment, visible: true } }).paymentInformation.bankCode, "004");
});
test("admin search uses normalized name and number fragments without expanding the player view", () => {
  const { adminCardView, normalizeMemberSearch, view } = require("../../services/stored-value/commands");
  const card = { holderName: "王 小明", memberNumber: "000029" };
  const { searchTokens } = adminCardView(card);
  assert.ok(searchTokens.includes("王"));
  assert.ok(searchTokens.includes(normalizeMemberSearch(" 小明 ")));
  assert.ok(searchTokens.includes("29"));
  assert.equal(view(card).searchTokens, undefined);
});
test("exact nine-tenths discounts avoid rounding and preserve safe integer precision", () => {
  assert.equal(M.exactDiscountAmount(1000, 9000), 900);
  assert.equal(M.exactDiscountAmount(999, 9000), null);
  assert.equal(M.exactDiscountAmount(9007199254740990, 9000), 8106479329266891);
});
test("staff-assigned numeric member numbers preserve leading zeroes and the Studio prefix", () => {
  assert.equal(M.memberNumber("000029", "KW"), "000029");
  assert.throws(() => M.memberNumber("000000"), { code: "stored_value_member_number_invalid" });
  assert.equal(M.memberNumber(" kw-001 ", "KW"), "KW-001");
  assert.notEqual(M.memberNumberKey(STUDIO, "KW-001"), M.memberNumberKey(OTHER, "KW-001"));
  assert.throws(() => M.memberNumber("SS-001", "KW"), { code: "stored_value_member_number_prefix_mismatch" });
});
test("system member number is stable per studio and operation",()=>{const input={studioId:STUDIO,prefix:"KW",seed:"issue-stable-0001"},a=M.generateMemberNumber(input),b=M.generateMemberNumber(input);assert.equal(a,b);assert.match(a,/^KW-[A-Z2-9]{8}$/);assert.notEqual(a,M.generateMemberNumber({...input,studioId:OTHER}));});
test("card must belong to scope, be paid and past scheduled activation",()=>{const c={studioId:STUDIO,paymentStatus:"payment_confirmed",activationScheduledAt:"2026-11-28T09:00:00Z",activationStatus:"scheduled"};assert.equal(M.isEffective(c,"2026-11-28T08:59:59Z",STUDIO),false);assert.equal(M.isEffective(c,"2026-11-28T09:00:00Z",STUDIO),true);assert.equal(M.isEffective(c,"2026-11-28T10:00:00Z",OTHER),false);assert.equal(M.isEffective({...c,suspendedAt:"x"},"2026-11-28T10:00:00Z",STUDIO),false);});
test("ledger captures balances and blocks overdraft",()=>{const c={studioId:STUDIO,cardId:"c1",personId:"p1",balance:10000};const base={studioId:STUDIO,card:c,actorPersonId:"staff",now:"2026-11-28T09:00:00Z"};const e=record({...base,operationId:"operation-0001",type:"purchase_debit",amount:1080,originalPrice:1200});assert.equal(e.balanceBefore,10000);assert.equal(e.balanceAfter,8920);assert.throws(()=>record({...base,operationId:"operation-0002",type:"purchase_debit",amount:10001}),{code:"stored_value_insufficient_balance"});assert.throws(()=>record({...base,studioId:OTHER,operationId:"operation-0003",type:"purchase_debit",amount:1}),{code:"stored_value_card_invalid"});});
