"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const admin = require("firebase-admin");
const { createFirestoreAdapter, assertEmulatorOnly } = require("../../services/stored-value/firestore-adapter");
const Commands = require("../../services/stored-value/commands");
const M = require("../../services/stored-value/model");
const Requests = require("../../services/stored-value/requests");
const Reviews = require("../../services/stored-value/reviews");
const RateLimit = require("../../services/stored-value/rate-limit");

const STUDIO_ID = "kaiwei-private";
const OTHER_STUDIO_ID = "second-studio";
const DISCOUNT_POLICY = "staff_confirmed_manual_amount";

assertEmulatorOnly();
const app = admin.initializeApp({ projectId: process.env.GCLOUD_PROJECT });
const db = app.firestore();
const adapter = createFirestoreAdapter(db);
const actor = { studioId: STUDIO_ID, personId: "staff-test", active: true, permissions: ["stored_value.issue", "stored_value.adjust", "stored_value.charge"] };
const otherActor = { ...actor, studioId: OTHER_STUDIO_ID };
const now = "2026-12-05T00:00:00Z";

test("test ledger writes stay under the test root, including pending action views", async () => {
  const { selectStoredValueLedger, resetStoredValueTestLedger } = require("../../services/stored-value/firestore-adapter");
  const isolated = createFirestoreAdapter(selectStoredValueLedger(db, true));
  for (const name of ["storedValueCards", "storedValueTransactions", "pendingActionStudioViews"]) {
    const document = `${name}/isolation-test`;
    await isolated.transact(tx => tx.create(document, { marker: "test" }));
    assert.equal((await db.doc(document).get()).exists, false);
    assert.equal((await db.doc(`storedValueTestLedgers/kaiwei-private/${document}`).get()).get("marker"), "test");
  }
  const liveCard = db.doc("storedValueCards/reset-protection-sentinel");
  await liveCard.set({ balance: 3700 });
  assert.deepEqual(await resetStoredValueTestLedger(db), { deleted: 3 });
  for (const name of ["storedValueCards", "storedValueTransactions", "pendingActionStudioViews"]) {
    assert.equal((await db.doc(`storedValueTestLedgers/kaiwei-private/${name}/isolation-test`).get()).exists, false);
  }
  assert.equal((await liveCard.get()).get("balance"), 3700);
  await liveCard.delete();
});

test("isolated transactions reconcile receipts, debits, refunds and final card balance in Taipei", async () => {
  const { selectStoredValueLedger, resetStoredValueTestLedger } = require("../../services/stored-value/firestore-adapter");
  const isolated = createFirestoreAdapter(selectStoredValueLedger(db, true));
  const common = { studioId: STUDIO_ID, actor, now: "2026-12-06T16:05:00Z" };
  await Commands.configureProgram(isolated, {
    ...common, operationId: "reconcile-program", name: "Isolated reconciliation",
    purchasePrice: 10000, initialCredit: 10000, discountBasisPoints: 9000,
    discountRoundingPolicy: DISCOUNT_POLICY, memberNumberPrefix: "KW",
    status: "active", businessRulesStatus: "confirmed"
  });
  const card = await Commands.issueCard(isolated, {
    ...common, personId: "isolated-reconcile-person", operationId: "reconcile-issue", activationScheduledAt: common.now
  });
  const input = { ...common, cardId: card.cardId };
  await Commands.postCredit(isolated, { ...input, operationId: "reconcile-initial", type: "initial_credit", amount: 10000, paymentReference: "local" });
  const topup = await Commands.postCredit(isolated, { ...input, operationId: "reconcile-topup", type: "topup_credit", amount: 3000, paymentReference: "local" });
  const debit = await Commands.executeStoredValueDebit(isolated, {
    ...input, operationId: "reconcile-debit", amount: 900, originalPrice: 1000, workId: "local", discountPolicyId: DISCOUNT_POLICY
  });
  await Commands.reversePurchase(isolated, { ...input, operationId: "reconcile-reversal", transactionId: debit.transactionId, amount: 300, reason: "local" });
  const refund = await Commands.refundTopup(isolated, { ...input, operationId: "reconcile-refund", transactionId: topup.transactionId, reason: "local" });
  assert.equal(refund.balance, 9400);
  const day = Commands.dailyViewId(STUDIO_ID, "2026-12-07");
  const dailyPath = `storedValueDailyViews/${day}`;
  const root = "storedValueTestLedgers/kaiwei-private";
  const daily = (await db.doc(`${root}/${dailyPath}`).get()).data();
  assert.equal(daily.cashReceived, 13000);
  assert.equal(daily.cashRefunds, 3000);
  assert.equal(daily.purchaseDebits, 900);
  assert.equal(daily.purchaseRefunds, 300);
  assert.equal((await db.doc(dailyPath).get()).exists, false);
  await resetStoredValueTestLedger(db);
  assert.equal((await db.doc(`${root}/${dailyPath}`).get()).exists, false);
});

test("member and staff API handlers complete a claim, debit approval and reversal", async t => {
  const { createMemberSession, COOKIE_NAME } = require("../../services/line/member-session");
  const { membershipId } = require("../../services/stored-value/access");
  const member = require("../../server-handlers/stored-value-member");
  const staff = require("../../server-handlers/stored-value-admin-action");
  const staffRead = require("../../server-handlers/stored-value-admin");
  const secret = "fake-session-secret-for-emulator-only";
  const profileId = `api-owner-${process.pid}`;
  const owner = { profileId, lineUserId: "U-emulator-owner" };
  const grants = [{ personId: profileId, lineUserId: owner.lineUserId, studioId: STUDIO_ID,
    permissions: ["stored_value.view", "stored_value.issue", "stored_value.charge", "stored_value.adjust"] }];
  const settings = { LINE_CHANNEL_SECRET: secret, STORED_VALUE_ENABLED: "true", STORED_VALUE_MUTATIONS_ENABLED: "true", STORED_VALUE_TEST_MODE: "false", STORED_VALUE_ADVANCED_ENABLED: "true", STORED_VALUE_ALLOWED_STUDIOS: STUDIO_ID, STORED_VALUE_STAFF_GRANTS: JSON.stringify(grants) };
  for (const [key, value] of Object.entries(settings)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  const personId = `api-member-${process.pid}`;
  const customer = { lineUserId: "U-emulator-customer", provisional: true };
  const call = async (handler, session, body, status = 200, query = {}) => {
    let result;
    const res = { setHeader() {}, end(value) { result = JSON.parse(value); } };
    const headers = session ? { cookie: `${COOKIE_NAME}=${createMemberSession(session, secret)}` } : {};
    await handler({ method: body ? "POST" : "GET", headers, query: { studio: STUDIO_ID, ...query }, body: body && { ...body, studioId: STUDIO_ID } }, res);
    assert.equal(res.statusCode, status, JSON.stringify(result));
    return result;
  };
  const action = async (name, fields) => (await call(staff, owner, { operationId: `api-${name}-${process.pid}`, ...fields, action: name })).result;
  await db.doc(`players/${personId}`).set({ displayName: "測試會員" });
  await db.doc(`studioMemberships/${membershipId(STUDIO_ID, profileId)}`).set({ studioId: STUDIO_ID, personId: profileId, roles: ["owner"] });
  await call(member, null, null, 401);
  await call(staff, { profileId, lineUserId: "U-emulator-unapproved" }, { action: "issue", personId }, 403);
  const programSettings = { name: "凱崴私團終身儲值會員卡", purchasePrice: 10000, initialCredit: 10000,
    discountBasisPoints: 9000, discountRoundingPolicy: DISCOUNT_POLICY, memberNumberPrefix: "KW",
    status: "active", businessRulesStatus: "confirmed" };
  const paymentInformation = { bankName: "測試銀行", bankCode: "001", accountNumber: "000123",
    accountName: "測試戶名", instructions: "測試匯款", visible: true };
  await action("configure_program", { ...programSettings, paymentInformation });
  assert.deepEqual((await call(staffRead, owner, null, 200, { type: "program" })).program.paymentInformation, paymentInformation);
  assert.deepEqual((await call(member, customer)).program.paymentInformation, paymentInformation);
  const hiddenPayment = { ...paymentInformation, visible: false };
  await action("configure_program", { ...programSettings, paymentInformation: hiddenPayment,
    operationId: `api-hide-payment-${process.pid}` });
  assert.equal((await call(member, customer)).program.paymentInformation, null);
  assert.deepEqual((await call(staffRead, owner, null, 200, { type: "program" })).program.paymentInformation, hiddenPayment);
  const card = await action("issue", { personId, activationScheduledAt: "2026-01-01T00:00:00Z" });
  const { cardId, memberNumber } = card;
  const credited = await action("credit", { cardId, type: "initial_credit", amount: 10000, paymentReference: "fake-api-payment" });
  assert.equal(credited.balance, 10000);
  const claim = await call(member, customer, { action: "claim", memberNumber, claimedName: "測試會員", operationId: `api-claim-${process.pid}` });
  const pending = await call(member, customer);
  assert.equal(pending.state, "pending");
  assert.equal(pending.card, undefined);
  await action("approve_claim", { requestId: claim.id });
  assert.equal((await call(member, customer)).card.balance, 10000);
  const manualLegacy = { studioId:STUDIO_ID, cardId, operationId:`api-request-${process.pid}`,
    note:"測試消費", originalPrice:1000, sessionStartsAt:"2027-01-01T11:00:00.000Z" };
  await call(member, customer, {action:"request_debit", ...manualLegacy}, 403);
  const request = await Requests.createDebitRequest(adapter, {...manualLegacy, lineUserId:customer.lineUserId, now:new Date().toISOString()});
  assert.equal((await call(member, customer)).card.balance, 10000);
  const debit = await action("approve_debit_request", { requestId: request.id, amount: 900, originalPrice: 1000, workId: "api-test-work", discountPolicyId: DISCOUNT_POLICY });
  assert.equal((await call(member, customer)).card.balance, 9100);
  await action("reverse", { cardId, transactionId: debit.transactionId, reason: "測試沖正" });
  const latest = (await call(member, customer)).card;
  assert.equal(latest.balance, 10000);
  const transactions = latest.recentTransactions.filter(row => ["purchase_debit", "purchase_reversal_credit"].includes(row.type));
  assert.equal(transactions.length, 2);
  for (const row of transactions) {
    assert.equal(row.sessionStartsAt, "2027-01-01T11:00:00.000Z");
    assert.equal(row.workId, "測試消費");
    const ledger = (await db.doc("storedValueTransactions/" + M.transactionKey(STUDIO_ID, row.operationId)).get()).data();
    assert.equal(ledger.sessionStartsAt, row.sessionStartsAt);
  }
  const daily = await call(staffRead, owner, null, 200, { type:"daily", date: Commands.taipeiAccountingDate(transactions[0].createdAt) });
  assert.ok(daily.daily.purchaseRefunds >= 900);
  const eventDate = M.taipeiDate(new Date().toISOString());
  await action("import_debit_sessions", { rows: [{date:eventDate, time:"19:00", title:"晚場", originalPrice:1200, headcount:6}] });
  const { dayPath } = require("../../services/stored-value/debit-sessions");
  const [show] = (await db.doc(dayPath(STUDIO_ID, eventDate)).get()).data().sessions;
  assert.equal(show.startsAt, eventDate + "T11:00:00.000Z");
  assert.deepEqual((await call(member, customer, null, 200, { type:"debit_sessions", date:eventDate })).items, []);
  await call(member, customer, {action:"request_debit", cardId, sessionDate:eventDate, sessionId:show.id,
    expectedPrice:1200, operationId:`api-closed-request-${process.pid}`}, 400);
  await db.doc(`players/${profileId}`).set({displayName:"主持人"});
  await action("configure_settlement", {date:eventDate, sessionId:show.id, hostPersonId:profileId, headcount:6});
  await call(member, owner, {action:"set_host_intake", date:eventDate, sessionId:show.id, open:true});
  assert.ok((await call(member, customer, null, 200, { type:"debit_sessions", date:eventDate })).items.some(row => row.id === show.id));
  const listed = await call(member, customer, { action:"request_debit", cardId, sessionDate:eventDate,
    sessionId:show.id, expectedPrice:1200, operationId:`api-listed-request-${process.pid}` });
  await call(member, owner, {action:"set_host_intake", date:eventDate, sessionId:show.id, open:false});
  assert.deepEqual((await call(member, customer, null, 200, { type:"debit_sessions", date:eventDate })).items, []);
  await call(member, owner, {action:"submit_host_settlement", date:eventDate, sessionId:show.id,
    cashReceived:6000, transferReceived:0, cashCount:5, transferCount:0}, 400);
  await call(member, customer, {action:"check_host_payment", date:eventDate, sessionId:show.id, requestId:listed.id, checked:true}, 403);
  await call(member, owner, {action:"check_host_payment", date:eventDate, sessionId:show.id, requestId:listed.id, checked:true});
  const report = {action:"submit_host_settlement", date:eventDate, sessionId:show.id,
    cashReceived:6000, transferReceived:0, cashCount:5, transferCount:0};
  await call(member, owner, report);
  await action("return_settlement", {date:eventDate, sessionId:show.id});
  await call(member, owner, report);
  assert.equal((await call(member, customer)).card.availableBalance, 8920);
  assert.equal((await call(member, customer)).card.balance, 10000);
  const settlement = {date:eventDate, sessionId:show.id};
  assert.equal((await action("confirm_settlement", settlement)).status, "settled");
  assert.equal((await action("confirm_settlement", settlement)).idempotent, true);
  assert.equal((await call(member, customer)).card.balance, 8920);
  const adminRows = await call(staffRead, owner, null, 200, { type:"transactions", cardId });
  const saved = adminRows.items.find(row => row.operationId === "session-debit-" + listed.id);
  assert.equal(saved.sessionId, show.id);
  assert.equal(saved.sessionStartsAt, show.startsAt);
  assert.equal(saved.amount, 1080);
  const reconciled = await call(staffRead, owner, null, 200, {type:"daily", date:eventDate});
  assert.equal(reconciled.daily.sessionCashReceived, 6000);

  await Commands.executeStoredValueDebit(adapter, {studioId:STUDIO_ID, cardId, actor,
    now:new Date().toISOString(), amount:8420, originalPrice:8420, discountPolicyId:DISCOUNT_POLICY,
    operationId:`api-setup-low-balance-${process.pid}`});
  await action("configure_manual_debit", {enabled:true, password:"fixture-only-password"});
  const scenarios = [
    {time:"14:00", mode:"topup", received:1000, topup:1000, card:1350, balance:150},
    {time:"15:00", mode:"split", received:1200, card:150, balance:0, manual:true, transfer:true},
    {time:"16:00", mode:"direct", received:1350, card:0, balance:0}
  ];
  for (const example of scenarios) {
    await action("import_debit_sessions", {rows:[{date:eventDate, time:example.time, title:"混合付款", originalPrice:1500, headcount:1}]});
    const [slot] = (await db.doc(dayPath(STUDIO_ID, eventDate)).get()).data().sessions.filter(row => row.time === example.time);
    const selected = {date:eventDate, sessionId:slot.id};
    await action("configure_settlement", {...selected, hostPersonId:profileId, headcount:1});
    if (!example.manual) await call(member, owner, {action:"set_host_intake", ...selected, open:true});
    const fields = example.manual ? {note:slot.title, sessionStartsAt:slot.startsAt, originalPrice:1500, employeePassword:"fixture-only-password"}
      : {sessionDate:eventDate, sessionId:slot.id, expectedPrice:1500};
    const requestBody = {action:"request_debit", cardId, ...fields, paymentMode:example.mode,
      paymentMethod:example.transfer ? "transfer" : "cash",
      topupAmount:example.topup ?? 0, operationId:`api-payment-${example.mode}-${process.pid}`};
    if (example.transfer) {
      const blocked = await call(member, customer, requestBody, 400);
      assert.equal(blocked.error, "stored_value_payment_method_unavailable");
      await action("configure_program", {...programSettings, paymentInformation, operationId:`api-enable-transfer-${process.pid}`});
    }
    const request = await call(member, customer, requestBody);
    const host = await call(member, owner, null, 200, {type:"host_settlement", ...selected});
    assert.equal(host.view.cardCount, 1);
    assert.equal(host.view.cards[0].payment.card, example.card);
    if (example.manual) assert.equal(host.view.cards[0].entryMethod, "manual");
    await call(member, owner, {action:"check_host_payment", ...selected, requestId:request.id, checked:true});
    if (!example.manual) await call(member, owner, {action:"set_host_intake", ...selected, open:false});
    await call(member, owner, {action:"submit_host_settlement", ...selected,
      cashReceived:example.transfer ? 0 : example.received, transferReceived:example.transfer ? example.received : 0, cashCount:0, transferCount:0});
    await action("confirm_settlement", selected);
    assert.equal((await call(member, customer)).card.balance, example.balance);
    assert.equal((await action("confirm_settlement", selected)).idempotent, true);
  }
  const mixedDaily = (await call(staffRead, owner, null, 200, {type:"daily", date:eventDate})).daily;
  assert.equal(mixedDaily.topupReceipts, reconciled.daily.topupReceipts + 1000);
  assert.equal(mixedDaily.sessionCashReceived, 7350);
  assert.equal(mixedDaily.sessionTransferReceived, 1200);
  assert.equal(mixedDaily.memberOnSiteReceipts, 2550);
});

test.before(async () => {
  const configure = (studioId, currentActor, prefix, name) => Commands.configureProgram(adapter, {
    studioId, operationId: `program-${studioId}-0001`, actor: currentActor, now, name,
    purchasePrice: 10000, initialCredit: 10000, discountBasisPoints: 9000,
    discountRoundingPolicy: DISCOUNT_POLICY, memberNumberPrefix: prefix,
    status: "active", businessRulesStatus: "confirmed"
  });
  await configure(STUDIO_ID, actor, "KW", "凱崴私團終身儲值會員卡");
  await configure(OTHER_STUDIO_ID, otherActor, "SS", "第二工作室儲值會員卡");
});

test("Firestore transaction issues one card and applies idempotent credits and debits", async () => {
  const personId = `person-test-${process.pid}`;
  const card = await Commands.issueCard(adapter, {studioId:STUDIO_ID, personId, number: "KW-8F42P7", operationId: `issue-${process.pid}-0001`, actor, now, activationScheduledAt: "2026-12-04T00:00:00Z" });
  const program=(await db.doc(`storedValuePrograms/${STUDIO_ID}`).get()).data();
  assert.equal(program.initialCredit,10000);assert.equal(program.discountRoundingPolicy,DISCOUNT_POLICY);
  await assert.rejects(Commands.issueCard(adapter, {studioId:STUDIO_ID, personId, number: "KW-9G53Q8", operationId: `issue-${process.pid}-0002`, actor, now, activationScheduledAt: now }), { code: "stored_value_card_already_exists" });
  const credited = await Commands.postCredit(adapter, {studioId:STUDIO_ID, cardId: card.cardId, operationId: `credit-${process.pid}-0001`, actor, now, type: "initial_credit", amount: 10000, paymentReference: "emu" });
  const duplicate = await Commands.postCredit(adapter, {studioId:STUDIO_ID, cardId: card.cardId, operationId: `credit-${process.pid}-0001`, actor, now, type: "initial_credit", amount: 10000, paymentReference: "emu" });
  assert.equal(credited.balance, 10000);
  assert.equal(duplicate.idempotent, true);
  const claim = await Requests.createClaimRequest(adapter, {studioId:STUDIO_ID, lineUserId: "U-test-claim", memberNumber: card.memberNumber, operationId: `claim-${process.pid}-0001`, now, displayName: "Claim Test" });
  assert.equal(claim.status, "pending");
  assert.equal((await db.doc("pendingActionStudioViews/kaiwei-private").get()).data().count, 1);
  await assert.rejects(Commands.postCredit(adapter, {studioId:STUDIO_ID, cardId: card.cardId, operationId: `credit-${process.pid}-0001`, actor, now, type: "initial_credit", amount: 9000, paymentReference: "tampered" }), { code: "stored_value_operation_conflict" });
  await assert.rejects(Commands.executeStoredValueDebit(adapter, {studioId:STUDIO_ID, cardId: card.cardId, operationId: `debit-policy-${process.pid}`, actor, now, amount: 1080, originalPrice: 1200, workId: "test-work", discountPolicyId: "unapproved-policy" }), { code: "stored_value_discount_policy_mismatch" });
  const debit = await Commands.executeStoredValueDebit(adapter, {studioId:STUDIO_ID, cardId: card.cardId, operationId: `debit-${process.pid}-0001`, actor, now, amount: 1080, originalPrice: 1200, workId: "test-work", discountPolicyId: DISCOUNT_POLICY });
  assert.equal(debit.balance, 8920);
  const reversal = await Commands.reversePurchase(adapter, {studioId:STUDIO_ID, cardId: card.cardId, transactionId: debit.transactionId, operationId: `reverse-${process.pid}-0001`, actor, now, reason: "emulator verification" });
  assert.equal(reversal.balance, 10000);
  const duplicateDebit = await Commands.executeStoredValueDebit(adapter, {studioId:STUDIO_ID, cardId: card.cardId, operationId: debit.transactionId, actor, now, amount: 1080, originalPrice: 1200, workId: "test-work", discountPolicyId: DISCOUNT_POLICY });
  assert.equal(duplicateDebit.idempotent, true);
  await assert.rejects(Commands.reversePurchase(adapter, {studioId:STUDIO_ID, cardId: card.cardId, transactionId: debit.transactionId, operationId: `reverse-${process.pid}-0002`, actor, now, reason: "duplicate" }), { code: "stored_value_already_reversed" });
  await assert.rejects(Commands.executeStoredValueDebit(adapter, {studioId:STUDIO_ID, cardId: card.cardId, operationId: `debit-${process.pid}-0002`, actor, now, amount: 10001, originalPrice: 10001, workId: "test-work", discountPolicyId: DISCOUNT_POLICY }), { code: "stored_value_insufficient_balance" });
  const stored = await db.doc(`storedValueCards/${card.cardId}`).get();
  const view = await db.doc(`storedValueCardViews/${card.cardId}`).get();
  assert.equal(stored.data().balance, 10000);
  assert.equal(view.data().balance, 10000);
  assert.equal((await db.doc(`storedValueTransactionViews/${M.transactionKey(STUDIO_ID,debit.transactionId)}`).get()).data().cardId,card.cardId);
  assert.equal((await db.doc(`storedValueAdminTransactionViews/${M.transactionKey(STUDIO_ID,debit.transactionId)}`).get()).data().actorPersonId,actor.personId);
  assert.equal((await db.doc(`storedValueDailyViews/${Commands.dailyViewId(STUDIO_ID,now.slice(0,10))}`).get()).data().studioId,STUDIO_ID);
});

test("member debit request creates Pending Action and never changes balance", async () => {
  const cardId=`claimed-card-${process.pid}`,lineUserId="U-claimed-test";
  await db.doc(`storedValueCards/${cardId}`).set({studioId:STUDIO_ID,cardId,personId:"person-claimed",memberNumber:"KW-7H64R9",balance:5000,paymentStatus:"payment_confirmed",claimStatus:"claimed",claimedLineUserId:lineUserId,activationStatus:"active",activationScheduledAt:"2026-12-04T00:00:00Z"});
  const request=await Requests.createDebitRequest(adapter,{studioId:STUDIO_ID,cardId,lineUserId,operationId:`request-${process.pid}-0001`,now,note:"test purchase"});
  assert.equal(request.status,"pending");
  assert.equal((await db.doc(`storedValueCards/${cardId}`).get()).data().balance,5000);
  assert.equal((await db.doc(`pendingActions/${request.id}`).get()).data().status,"pending");
  await assert.rejects(Requests.createDebitRequest(adapter,{studioId:STUDIO_ID,cardId,lineUserId:"U-wrong",operationId:`request-${process.pid}-0002`,now}),{code:"stored_value_card_access_denied"});
});

test("partial consumption refunds credit the card and cannot exceed the original debit", async () => {
  const card = await Commands.issueCard(adapter, { studioId: STUDIO_ID, personId: "partial-refund-member", operationId: "partial-refund-issue", actor, now, activationScheduledAt: now });
  const input = { studioId: STUDIO_ID, cardId: card.cardId, actor, now };
  await Commands.postCredit(adapter, { ...input, operationId: "partial-refund-credit", type: "initial_credit", amount: 10000, paymentReference: "emulator" });
  const debit = await Commands.executeStoredValueDebit(adapter, { ...input, operationId: "partial-refund-debit", amount: 900, originalPrice: 1000, workId: "test", discountPolicyId: DISCOUNT_POLICY });
  const refund = { ...input, transactionId: debit.transactionId };
  const first = { ...refund, amount: 300, operationId: "partial-refund-first" };
  assert.equal((await Commands.reversePurchase(adapter, first)).balance, 9400);
  assert.equal((await Commands.reversePurchase(adapter, first)).idempotent, true);
  await assert.rejects(Commands.reversePurchase(adapter, { ...refund, amount: 601, operationId: "partial-refund-over" }), { code: "stored_value_refund_exceeds_remaining" });
  assert.equal((await Commands.reversePurchase(adapter, { ...refund, amount: 600, operationId: "partial-refund-final" })).balance, 10000);
  assert.equal((await db.doc(`storedValueTransactions/${M.transactionKey(STUDIO_ID, debit.transactionId)}`).get()).get("amount"), 900);
});

test("Kaiwei automatic six-digit numbers skip assigned numbers and are stable on retry", async () => {
  const input = { studioId: STUDIO_ID, actor, now, activationScheduledAt: now };
  const program = await db.doc(`storedValuePrograms/${STUDIO_ID}`).get();
  const sequence = program.get("nextMemberSequence") ?? 1;
  const reserved = String(sequence).padStart(6, "0");
  await Commands.issueCard(adapter, { ...input, personId: "number-manual-test", operationId: "number-manual-test", number: reserved });
  const autoInput = { ...input, personId: "number-auto-test", operationId: "number-auto-test" };
  const auto = await Commands.issueCard(adapter, autoInput);
  assert.equal(auto.memberNumber, String(sequence + 1).padStart(6, "0"));
  assert.equal((await Commands.issueCard(adapter, autoInput)).memberNumber, auto.memberNumber);
  await assert.rejects(Commands.issueCard(adapter, { ...input, personId: "number-duplicate-test", operationId: "number-duplicate-test", number: reserved }), { code: "stored_value_member_number_taken" });
});

test("paid issuance atomically credits 10000 and zero-balance legacy issuance preserves eligibility", async () => {
  const input = { studioId: STUDIO_ID, actor, now, activationScheduledAt: now };
  const programRef = db.doc(`storedValuePrograms/${STUDIO_ID}`);
  const previousTotal = (await programRef.get()).get("totalBalance");
  const paidInput = { ...input, personId: "atomic-paid-member", operationId: "atomic-paid-issue", opening: {type: "initial_credit", amount: 10000, paymentReference: "emulator"} };
  await assert.rejects(Commands.issueCard(adapter, { ...paidInput, opening: { ...paidInput.opening, amount: 9999 } }), { code: "stored_value_initial_credit_invalid" });
  const paid = await Commands.issueCard(adapter, paidInput);
  assert.equal(paid.balance, 10000);
  assert.equal((await Commands.issueCard(adapter, paidInput)).memberNumber, paid.memberNumber);
  assert.equal((await db.doc(`storedValueTransactions/${M.transactionKey(STUDIO_ID, paid.transactionId)}`).get()).get("amount"), 10000);
  const legacy = await Commands.issueCard(adapter, { ...input, personId: "atomic-legacy-member", operationId: "atomic-legacy-issue", opening: {type: "legacy_opening_balance", amount: 0} });
  assert.equal(legacy.balance, 0);
  const card = (await db.doc(`storedValueCards/${legacy.cardId}`).get()).data();
  assert.equal((await programRef.get()).get("totalBalance"), previousTotal + 10000);
  assert.equal(card.paymentStatus, "payment_confirmed");
  assert.equal(M.isEffective(card, now, STUDIO_ID), true);
});

test("purchase and top-up approvals credit once, bind the buyer and produce one notification each", async () => {
  const lineUserId = "U-emulator-purchase-flow";
  const base = { studioId: STUDIO_ID, now };
  const purchase = await Requests.createMemberApplication(adapter, {
    ...base, lineUserId, operationId: "integrated-buy-request", name: "驗收購卡", purchase: true
  });
  const approved = await Reviews.approvePurchase(adapter, {
    ...base, requestId: purchase.id, personId: "integration-purchase-person",
    operationId: "integrated-buy-approve", actor, paymentReference: "emulator only"
  });
  assert.equal(approved.balance, 10000);
  const cardRef = db.doc(`storedValueCards/${approved.cardId}`);
  assert.equal((await cardRef.get()).get("claimedLineUserId"), lineUserId);
  const topup = await Requests.createTopupRequest(adapter, {
    ...base, cardId: approved.cardId, lineUserId, operationId: "integrated-topup-request", amount: 250
  });
  assert.equal((await cardRef.get()).get("balance"), 10000);
  const review = { ...base, requestId: topup.id, operationId: "integrated-topup-approve", actor };
  assert.equal((await Reviews.approveTopupRequest(adapter, review)).balance, 10250);
  assert.equal((await Reviews.approveTopupRequest(adapter, { ...review, operationId: "integrated-topup-retry" })).idempotent, true);
  assert.equal((await cardRef.get()).get("balance"), 10250);
  const Notifications = require("../../services/stored-value/notifications");
  const inbox = await Notifications.list(db, STUDIO_ID, lineUserId);
  assert.equal(inbox.unread, 2);
  assert.deepEqual(inbox.items.map(item => item.type).sort(), ["purchase_completed", "topup_completed"]);
  await assert.rejects(Notifications.markRead(db, STUDIO_ID, "U-not-the-owner", inbox.items[0].id, now), { code: "stored_value_notification_access_denied" });
  await Notifications.markRead(db, STUDIO_ID, lineUserId, inbox.items[0].id, now);
  assert.equal((await Notifications.list(db, STUDIO_ID, lineUserId)).unread, 1);
});

test("purchase approval can create a new player once and refuses an existing matching name", async () => {
  const lineUserId = "U-first-stored-value-member";
  const input = { studioId: STUDIO_ID, now, lineUserId, name: "新會員驗收甲", operationId: "new-member-purchase", purchase: true };
  const app = await Requests.createMemberApplication(adapter, input);
  const approval = { studioId: STUDIO_ID, requestId: app.id, actor, now, operationId: "new-member-approve", paymentReference: "emulator", createPerson: true };
  const result = await Reviews.approvePurchase(adapter, approval);
  const personId = `sv_${M.lineKey(STUDIO_ID, lineUserId)}`;
  const player = await db.doc(`players/${personId}`).get();
  assert.equal(player.get("displayName"), input.name);
  assert.deepEqual(player.get("roles"), []);
  assert.equal((await db.doc(`storedValueCards/${result.cardId}`).get()).get("personId"), personId);
  assert.equal((await Reviews.approvePurchase(adapter, approval)).idempotent, true);
  const duplicate = await Requests.createMemberApplication(adapter, { ...input, lineUserId: "U-different", operationId: "new-member-duplicate" });
  await assert.rejects(Reviews.approvePurchase(adapter, { ...approval, requestId: duplicate.id, operationId: "new-member-duplicate-approve" }), { code: "stored_value_person_match_exists" });
});

test("staff can open a new member by name and retry without another card or receipt", async () => {
  const input = { studioId: STUDIO_ID, holderName: "直接開卡驗收乙", operationId: "staff-new-person-issue", actor, now,
    activationScheduledAt: now, opening: { type: "initial_credit", amount: 10000, paymentReference: "emulator only" } };
  const card = await Commands.issueCardForNewPerson(adapter, input);
  assert.equal(card.balance, 10000);
  assert.equal((await Commands.issueCardForNewPerson(adapter, input)).idempotent, true);
  await assert.rejects(Commands.issueCardForNewPerson(adapter, { ...input, operationId: "staff-new-person-duplicate" }), { code: "stored_value_person_match_exists" });
});

test("claim approval binds LINE atomically and debit approval uses shared ledger command", async () => {
  const suffix=String(process.pid),personId=`person-review-${suffix}`;
  const issued=await Commands.issueCard(adapter,{studioId:STUDIO_ID,personId,number:"KW-6J75S2",operationId:`issue-review-${suffix}`,actor,now,activationScheduledAt:"2026-12-04T00:00:00Z"});
  await Commands.postCredit(adapter,{studioId:STUDIO_ID,cardId:issued.cardId,operationId:`credit-review-${suffix}`,actor,now,type:"initial_credit",amount:10000,paymentReference:"emulator-review"});
  const claim=await Requests.createClaimRequest(adapter,{studioId:STUDIO_ID,lineUserId:"U-review-test",memberNumber:issued.memberNumber,operationId:`claim-review-${suffix}`,now,displayName:"Review Test"});
  const approved=await Reviews.approveClaim(adapter,{studioId:STUDIO_ID,requestId:claim.id,operationId:`approve-claim-${suffix}`,actor,now});
  assert.equal(approved.status,"approved");
  const binding=await db.doc(`storedValueLineBindings/${M.lineKey(STUDIO_ID,"U-review-test")}`).get();
  assert.equal(binding.data().cardId,issued.cardId);
  assert.equal((await db.doc(`storedValueCards/${issued.cardId}`).get()).data().claimStatus,"claimed");
  assert.equal((await db.doc(`storedValueCardViews/${issued.cardId}`).get()).data().claimStatus,"claimed");
  const repeated=await Reviews.approveClaim(adapter,{studioId:STUDIO_ID,requestId:claim.id,operationId:`approve-claim-other-${suffix}`,actor,now});
  assert.equal(repeated.idempotent,true);
  const request=await Requests.createDebitRequest(adapter,{studioId:STUDIO_ID,cardId:issued.cardId,lineUserId:"U-review-test",operationId:`request-review-${suffix}`,now,note:"reviewed purchase"});
  assert.equal((await db.doc(`storedValueCards/${issued.cardId}`).get()).data().balance,10000);
  const debit=await Reviews.approveDebitRequest(adapter,{studioId:STUDIO_ID,requestId:request.id,operationId:`approve-debit-${suffix}`,actor,now,amount:900,originalPrice:1000,workId:"work-review",discountPolicyId:DISCOUNT_POLICY});
  assert.equal(debit.balance,9100);
  assert.equal(debit.status,"approved");
  assert.equal((await db.doc(`storedValueDebitRequests/${request.id}`).get()).data().transactionId,`approve-debit-${suffix}`);
  assert.equal((await db.doc(`pendingActions/${request.id}`).get()).data().status,"accepted");
  assert.equal((await db.doc(`storedValueCardViews/${issued.cardId}`).get()).data().recentTransactions[0].amount,900);
});

test("new member application only creates a review request and can be rejected", async () => {
  const application=await Requests.createMemberApplication(adapter,{studioId:STUDIO_ID,lineUserId:"U-application-test",operationId:`application-${process.pid}`,now,name:"測試會員",contact:"test@example.invalid",note:"local emulator only"});
  assert.equal(application.status,"pending");
  const row=(await db.doc(`storedValueMemberApplications/${application.id}`).get()).data();
  assert.equal(row.name,"測試會員");
  assert.equal((await db.collection("storedValueCards").where("claimedLineUserId","==","U-application-test").get()).empty,true);
  const rejected=await Reviews.rejectRequest(adapter,{studioId:STUDIO_ID,kind:"application",requestId:application.id,actor,now,reason:"needs identity verification"});
  assert.equal(rejected.status,"rejected");
  assert.equal((await db.doc(`pendingActions/${application.id}`).get()).data().status,"rejected");
});

test("member application approval links an existing canonical Person but does not issue or credit a card", async () => {
  const suffix=String(process.pid),lineUserId=`U-application-approved-${suffix}`,personId=`existing-person-${suffix}`;
  const application=await Requests.createMemberApplication(adapter,{studioId:STUDIO_ID,lineUserId,operationId:`application-approved-${suffix}`,now,name:"既有會員",contact:"local only"});
  const result=await Reviews.approveMemberApplication(adapter,{studioId:STUDIO_ID,requestId:application.id,personId,operationId:`approve-application-${suffix}`,actor,now});
  assert.equal(result.personId,personId);
  assert.equal((await db.doc(`storedValueMemberApplications/${application.id}`).get()).data().status,"approved");
  assert.equal((await db.collection("storedValueCards").where("personId","==",personId).get()).empty,true);
  assert.equal((await db.collection("storedValueTransactions").where("personId","==",personId).get()).empty,true);
});

test("concurrent issue attempts preserve Person and member-number uniqueness", async () => {
  const suffix=String(process.pid),personId=`person-concurrent-${suffix}`;
  const samePerson=await Promise.allSettled([
    Commands.issueCard(adapter,{studioId:STUDIO_ID,personId,number:"KW-5K86T3",operationId:`concurrent-person-a-${suffix}`,actor,now,activationScheduledAt:now}),
    Commands.issueCard(adapter,{studioId:STUDIO_ID,personId,number:"KW-4L97U2",operationId:`concurrent-person-b-${suffix}`,actor,now,activationScheduledAt:now})
  ]);
  assert.equal(samePerson.filter(result=>result.status==="fulfilled").length,1);
  assert.equal(samePerson.filter(result=>result.status==="rejected").length,1);
  const sameNumber=await Promise.allSettled([
    Commands.issueCard(adapter,{studioId:STUDIO_ID,personId:`person-number-a-${suffix}`,number:"KW-3M28V4",operationId:`concurrent-number-a-${suffix}`,actor,now,activationScheduledAt:now}),
    Commands.issueCard(adapter,{studioId:STUDIO_ID,personId:`person-number-b-${suffix}`,number:"KW-3M28V4",operationId:`concurrent-number-b-${suffix}`,actor,now,activationScheduledAt:now})
  ]);
  assert.equal(sameNumber.filter(result=>result.status==="fulfilled").length,1);
  assert.equal(sameNumber.filter(result=>result.status==="rejected").length,1);
});

test("rejected claim releases the LINE identity without exposing the card", async () => {
  const suffix=String(process.pid),lineUserId="U-rejected-claim";
  const issued=await Commands.issueCard(adapter,{studioId:STUDIO_ID,personId:`person-rejected-${suffix}`,number:"KW-2N39W5",operationId:`issue-rejected-${suffix}`,actor,now,activationScheduledAt:now});
  const request=await Requests.createClaimRequest(adapter,{studioId:STUDIO_ID,lineUserId,memberNumber:issued.memberNumber,operationId:`claim-rejected-${suffix}`,now,displayName:"Rejected"});
  const deniedActor={...actor,permissions:[]};
  await assert.rejects(Reviews.approveClaim(adapter,{studioId:STUDIO_ID,requestId:request.id,operationId:`approve-denied-${suffix}`,actor:deniedActor,now}),{code:"stored_value_permission_denied"});
  await Reviews.rejectRequest(adapter,{studioId:STUDIO_ID,kind:"claim",requestId:request.id,actor,now,reason:"identity mismatch"});
  assert.equal((await db.doc(`storedValueLineBindings/${M.lineKey(STUDIO_ID,lineUserId)}`).get()).data().status,"rejected");
  assert.equal((await db.doc(`storedValueCards/${issued.cardId}`).get()).data().claimStatus,"unclaimed");
});

test("topup refund and activation changes are append-only and audited", async () => {
  const suffix=String(process.pid),issued=await Commands.issueCard(adapter,{studioId:STUDIO_ID,personId:`person-refund-${suffix}`,number:"KW-9P4X6Z",operationId:`issue-refund-${suffix}`,actor,now,activationScheduledAt:"2026-12-04T00:00:00Z"});
  await Commands.postCredit(adapter,{studioId:STUDIO_ID,cardId:issued.cardId,operationId:`initial-refund-${suffix}`,actor,now,type:"initial_credit",amount:10000,paymentReference:"initial-paid"});
  const topup=await Commands.postCredit(adapter,{studioId:STUDIO_ID,cardId:issued.cardId,operationId:`topup-refund-${suffix}`,actor,now,type:"topup_credit",amount:5000,paymentReference:"topup-paid"});
  assert.equal(topup.balance,15000);
  const refund=await Commands.refundTopup(adapter,{studioId:STUDIO_ID,cardId:issued.cardId,transactionId:topup.transactionId,operationId:`refund-topup-${suffix}`,actor,now,reason:"customer refund"});
  assert.equal(refund.balance,10000);
  const repeated=await Commands.refundTopup(adapter,{studioId:STUDIO_ID,cardId:issued.cardId,transactionId:topup.transactionId,operationId:`refund-topup-${suffix}`,actor,now,reason:"customer refund"});
  assert.equal(repeated.idempotent,true);
  await assert.rejects(Commands.refundTopup(adapter,{studioId:STUDIO_ID,cardId:issued.cardId,transactionId:topup.transactionId,operationId:`refund-other-${suffix}`,actor,now,reason:"duplicate"}),{code:"stored_value_already_refunded"});
  const activation=await Commands.updateActivation(adapter,{studioId:STUDIO_ID,cardId:issued.cardId,operationId:`activation-${suffix}`,actor,now,activationScheduledAt:"2026-12-20T08:00:00Z"});
  assert.equal(activation.activationScheduledAt,"2026-12-20T08:00:00Z");
  assert.equal((await db.doc(`storedValueActivationAudits/${M.auditKey("activation-audit",STUDIO_ID,`activation-${suffix}`)}`).get()).data().before,"2026-12-04T00:00:00Z");
  await assert.rejects(Commands.executeStoredValueDebit(adapter,{studioId:STUDIO_ID,cardId:issued.cardId,operationId:`debit-future-${suffix}`,actor,now,amount:100,originalPrice:100,discountPolicyId:DISCOUNT_POLICY}),{code:"stored_value_card_not_effective"});
});

test("LINE rebind requires review and atomically supersedes the old binding", async () => {
  const suffix=String(process.pid),oldLine="U-rebind-old",newLine="U-rebind-new";
  const issued=await Commands.issueCard(adapter,{studioId:STUDIO_ID,personId:`person-rebind-${suffix}`,number:"KW-8Q5Y7A",operationId:`issue-rebind-${suffix}`,actor,now,activationScheduledAt:now});
  const claim=await Requests.createClaimRequest(adapter,{studioId:STUDIO_ID,lineUserId:oldLine,memberNumber:issued.memberNumber,operationId:`claim-rebind-base-${suffix}`,now,displayName:"Old Line"});
  await Reviews.approveClaim(adapter,{studioId:STUDIO_ID,requestId:claim.id,operationId:`approve-rebind-base-${suffix}`,actor,now});
  const request=await Requests.createRebindRequest(adapter,{studioId:STUDIO_ID,lineUserId:newLine,memberNumber:issued.memberNumber,operationId:`request-rebind-${suffix}`,now,displayName:"New Line"});
  assert.equal((await db.doc(`storedValueLineBindings/${M.lineKey(STUDIO_ID,oldLine)}`).get()).data().status,"active");
  assert.equal((await db.doc(`storedValueLineBindings/${M.lineKey(STUDIO_ID,newLine)}`).get()).data().status,"pending");
  const approved=await Reviews.approveRebind(adapter,{studioId:STUDIO_ID,requestId:request.id,operationId:`approve-rebind-${suffix}`,actor,now});
  assert.equal(approved.status,"approved");
  assert.equal((await db.doc(`storedValueLineBindings/${M.lineKey(STUDIO_ID,oldLine)}`).get()).data().status,"superseded");
  assert.equal((await db.doc(`storedValueLineBindings/${M.lineKey(STUDIO_ID,newLine)}`).get()).data().status,"active");
  assert.equal((await db.doc(`storedValueCards/${issued.cardId}`).get()).data().claimedLineUserId,newLine);
  assert.equal((await db.doc(`storedValueRebindAudits/${M.auditKey("rebind-audit",STUDIO_ID,`approve-rebind-${suffix}`)}`).get()).data().previousLineUserId,oldLine);
});

test("claim attempts are rate limited by exact LINE identity without a collection scan", async () => {
  const lineUserId=`U-rate-${process.pid}`;
  for(let index=0;index<RateLimit.MAX_ATTEMPTS;index+=1){const result=await RateLimit.consumeClaimAttempt(db,{studioId:STUDIO_ID,lineUserId,now});assert.equal(result.remaining,RateLimit.MAX_ATTEMPTS-index-1)}
  await assert.rejects(RateLimit.consumeClaimAttempt(db,{studioId:STUDIO_ID,lineUserId,now}),{code:"stored_value_claim_rate_limited"});
  assert.equal((await db.doc(`storedValueClaimAttempts/${M.lineKey(STUDIO_ID,lineUserId)}`).get()).data().count,RateLimit.MAX_ATTEMPTS);
});

test("canonical Person aliases share the same lifetime-card uniqueness keys", async () => {
  const suffix=String(process.pid),alias=`legacy-person-${suffix}`;
  const issued=await Commands.issueCard(adapter,{studioId:STUDIO_ID,personId:`canonical-person-${suffix}`,personAliases:[alias],number:"KW-7R6Z8B",operationId:`issue-alias-${suffix}`,actor,now,activationScheduledAt:now});
  assert.equal((await db.doc(`storedValuePersonKeys/${M.personKey(STUDIO_ID,alias)}`).get()).data().cardId,issued.cardId);
  await assert.rejects(Commands.issueCard(adapter,{studioId:STUDIO_ID,personId:alias,number:"KW-6S7A9C",operationId:`issue-alias-duplicate-${suffix}`,actor,now,activationScheduledAt:now}),{code:"stored_value_card_already_exists"});
});

test("the same Person, member number and operation ID are isolated between Studios", async () => {
  const suffix=String(process.pid),personId=`cross-studio-person-${suffix}`,operationId=`cross-studio-issue-${suffix}`;
  const first=await Commands.issueCard(adapter,{studioId:STUDIO_ID,personId,number:"KW-2A3B4C",operationId,actor,now,activationScheduledAt:now});
  const second=await Commands.issueCard(adapter,{studioId:OTHER_STUDIO_ID,personId,number:"SS-2A3B4C",operationId,actor:otherActor,now,activationScheduledAt:now});
  assert.notEqual(first.cardId,second.cardId);
  assert.equal((await db.doc(`storedValueCards/${first.cardId}`).get()).data().studioId,STUDIO_ID);
  assert.equal((await db.doc(`storedValueCards/${second.cardId}`).get()).data().studioId,OTHER_STUDIO_ID);
  await assert.rejects(Commands.postCredit(adapter,{studioId:OTHER_STUDIO_ID,cardId:first.cardId,operationId:`cross-credit-${suffix}`,actor:otherActor,now,type:"initial_credit",amount:10000,paymentReference:"wrong studio"}),{code:"stored_value_card_missing"});
});

test("legacy opening balance requires an audit reference and updates ledger plus prepared views", async () => {
  const suffix=String(process.pid),issued=await Commands.issueCard(adapter,{studioId:STUDIO_ID,personId:`legacy-person-balance-${suffix}`,number:"KW-4T8B6D",operationId:`issue-legacy-${suffix}`,actor,now,activationScheduledAt:"2026-12-04T00:00:00Z"});
  await assert.rejects(Commands.postCredit(adapter,{studioId:STUDIO_ID,cardId:issued.cardId,operationId:`legacy-missing-ref-${suffix}`,actor,now,type:"legacy_opening_balance",amount:4321,paymentReference:""}),{code:"stored_value_payment_reference_required"});
  const result=await Commands.postCredit(adapter,{studioId:STUDIO_ID,cardId:issued.cardId,operationId:`legacy-credit-${suffix}`,actor,now,type:"legacy_opening_balance",amount:4321,paymentReference:"舊手工卡盤點 2026-12-20"});
  assert.equal(result.balance,4321);
  const card=(await db.doc(`storedValueCards/${issued.cardId}`).get()).data(),view=(await db.doc(`storedValueCardViews/${issued.cardId}`).get()).data();
  assert.equal(card.paymentStatus,"payment_confirmed");
  assert.equal(card.paymentReference,"舊手工卡盤點 2026-12-20");
  assert.equal(view.balance,4321);
  await assert.rejects(Commands.postCredit(adapter,{studioId:STUDIO_ID,cardId:issued.cardId,operationId:`legacy-second-${suffix}`,actor,now,type:"legacy_opening_balance",amount:1,paymentReference:"不可重複"}),{code:"stored_value_legacy_opening_invalid"});
});

test("card suspension blocks debit, resume restores eligibility, and close is irreversible", async () => {
  const suffix=String(process.pid),issued=await Commands.issueCard(adapter,{studioId:STUDIO_ID,personId:`status-person-${suffix}`,number:"KW-5U9C7E",operationId:`issue-status-${suffix}`,actor,now,activationScheduledAt:"2026-12-04T00:00:00Z"});
  await Commands.postCredit(adapter,{studioId:STUDIO_ID,cardId:issued.cardId,operationId:`status-credit-${suffix}`,actor,now,type:"initial_credit",amount:10000,paymentReference:"status-test-paid"});
  const suspended=await Commands.updateCardStatus(adapter,{studioId:STUDIO_ID,cardId:issued.cardId,operationId:`status-suspend-${suffix}`,actor,now,action:"suspend",reason:"本地驗收暫停"});
  assert.equal(suspended.activationStatus,"suspended");
  await assert.rejects(Commands.executeStoredValueDebit(adapter,{studioId:STUDIO_ID,cardId:issued.cardId,operationId:`status-debit-blocked-${suffix}`,actor,now,amount:100,originalPrice:100,discountPolicyId:DISCOUNT_POLICY}),{code:"stored_value_card_not_effective"});
  const resumed=await Commands.updateCardStatus(adapter,{studioId:STUDIO_ID,cardId:issued.cardId,operationId:`status-resume-${suffix}`,actor,now,action:"resume",reason:"完成身分核對"});
  assert.equal(resumed.activationStatus,"scheduled");
  const debit=await Commands.executeStoredValueDebit(adapter,{studioId:STUDIO_ID,cardId:issued.cardId,operationId:`status-debit-${suffix}`,actor,now,amount:100,originalPrice:100,discountPolicyId:DISCOUNT_POLICY});
  assert.equal(debit.balance,9900);
  const closed=await Commands.updateCardStatus(adapter,{studioId:STUDIO_ID,cardId:issued.cardId,operationId:`status-close-${suffix}`,actor,now,action:"close",reason:"會員申請永久關閉"});
  assert.equal(closed.activationStatus,"closed");
  await assert.rejects(Commands.updateCardStatus(adapter,{studioId:STUDIO_ID,cardId:issued.cardId,operationId:`status-reopen-${suffix}`,actor,now,action:"resume",reason:"不可重新開啟"}),{code:"stored_value_card_closed"});
  await assert.rejects(Commands.executeStoredValueDebit(adapter,{studioId:STUDIO_ID,cardId:issued.cardId,operationId:`status-debit-closed-${suffix}`,actor,now,amount:100,originalPrice:100,discountPolicyId:DISCOUNT_POLICY}),{code:"stored_value_card_not_effective"});
  const audit=(await db.doc(`storedValueActivationAudits/${M.auditKey("card-status-audit",STUDIO_ID,`status-close-${suffix}`)}`).get()).data();
  assert.equal(audit.action,"close");
  assert.equal(audit.after.activationStatus,"closed");
});

test.after(async () => { await app.delete(); });

test("store can import unpriced sessions, confirm an overnight overlap, update prices and cancel", async () => {
  const sessions = require("../../services/stored-value/debit-sessions");
  const first = { date: "2027-06-21", time: "23:00", title: "夜場", headcount: 6, endsAt: "2027-06-21T17:00:00.000Z" };
  const second = { date: "2027-06-22", time: "00:30", title: "晚場", headcount: 6, endsAt: "2027-06-21T18:00:00.000Z" };
  const readDay = async date => (await db.doc(sessions.dayPath(STUDIO_ID, date)).get()).data();
  await sessions.importSessions(adapter, STUDIO_ID, [first], actor, now);
  assert.equal((await readDay(first.date)).sessions[0].originalPrice, null);

  const warning = await sessions.importSessions(adapter, STUDIO_ID, [second], actor, now);
  assert.equal(warning.conflicts[0].otherTitle, first.title);
  assert.equal(await readDay(second.date), undefined);
  await sessions.importSessions(adapter, STUDIO_ID, [second], actor, now, null, true);

  const { id } = (await readDay(second.date)).sessions[0];
  const rows = [{ date: second.date, sessionId: id }];
  await sessions.updateSessions(adapter, STUDIO_ID, { rows, originalPrice: 1200, title: "新劇本", actor, now });
  let saved = (await readDay(second.date)).sessions[0];
  assert.equal(saved.id, id);
  assert.equal(saved.title, "新劇本");
  assert.equal(saved.originalPrice, 1200);
  await sessions.updateSessions(adapter, STUDIO_ID, { rows, cancel: true, actor, now });
  saved = (await readDay(second.date)).sessions[0];
  assert.equal(saved.status, "cancelled");
  await assert.rejects(sessions.assignSessions(adapter, STUDIO_ID, {rows, hostPersonId:"test-host", actor, now}),
    /stored_value_session_cancelled/);
  const firstId = (await readDay(first.date)).sessions[0].id;
  const firstRows = [{date:first.date, sessionId:firstId}];
  await sessions.assignSessions(adapter, STUDIO_ID, {rows:firstRows, hostPersonId:"test-host", actor, now});
  const intake = { ...firstRows[0], hostPersonId:"test-host", open:true, now };
  await assert.rejects(sessions.setSessionIntake(adapter, STUDIO_ID, intake), /stored_value_session_intake_not_today/);
  await assert.rejects(sessions.setSessionIntake(adapter, STUDIO_ID, {...intake, allowTestDates:true}), /stored_value_session_intake_unpriced/);
  assert.deepEqual(await sessions.setSessionIntake(adapter, STUDIO_ID, {...intake, allowTestDates:true, originalPrice:1200}), {open:true});
  assert.equal((await readDay(first.date)).sessions[0].originalPrice, 1200);
  await assert.rejects(sessions.setSessionIntake(adapter, STUDIO_ID, {...intake, allowTestDates:true, originalPrice:1}), /stored_value_session_price_changed/);
  assert.equal(saved.originalPrice, 1200);
});
