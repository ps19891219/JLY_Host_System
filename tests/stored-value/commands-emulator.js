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

assertEmulatorOnly();
const app = admin.initializeApp({ projectId: process.env.GCLOUD_PROJECT }, `stored-value-test-${process.pid}`);
const db = app.firestore();
const adapter = createFirestoreAdapter(db);
const actor = { studioId: M.STUDIO_ID, personId: "staff-test", active: true, permissions: ["stored_value.issue", "stored_value.adjust", "stored_value.charge"] };
const now = "2026-12-05T00:00:00Z";

test("Firestore transaction issues one card and applies idempotent credits and debits", async () => {
  const personId = `person-test-${process.pid}`;
  const card = await Commands.issueCard(adapter, { personId, number: "KW-8F42P7", operationId: `issue-${process.pid}-0001`, actor, now, activationScheduledAt: "2026-12-04T00:00:00Z" });
  const program=(await db.doc(`storedValuePrograms/${M.PROGRAM_ID}`).get()).data();
  assert.equal(program.initialCredit,10000);assert.equal(program.discountRoundingPolicy,null);
  await assert.rejects(Commands.issueCard(adapter, { personId, number: "KW-9G53Q8", operationId: `issue-${process.pid}-0002`, actor, now, activationScheduledAt: now }), { code: "stored_value_card_already_exists" });
  const credited = await Commands.postCredit(adapter, { cardId: card.cardId, operationId: `credit-${process.pid}-0001`, actor, now, type: "initial_credit", amount: 10000, paymentReference: "emu" });
  const duplicate = await Commands.postCredit(adapter, { cardId: card.cardId, operationId: `credit-${process.pid}-0001`, actor, now, type: "initial_credit", amount: 10000, paymentReference: "emu" });
  assert.equal(credited.balance, 10000);
  assert.equal(duplicate.idempotent, true);
  const claim = await Requests.createClaimRequest(adapter, { lineUserId: "U-test-claim", memberNumber: card.memberNumber, operationId: `claim-${process.pid}-0001`, now, displayName: "Claim Test" });
  assert.equal(claim.status, "pending");
  assert.equal((await db.doc("pendingActionStudioViews/kaiwei-private").get()).data().count, 1);
  await assert.rejects(Commands.postCredit(adapter, { cardId: card.cardId, operationId: `credit-${process.pid}-0001`, actor, now, type: "initial_credit", amount: 9000, paymentReference: "tampered" }), { code: "stored_value_operation_conflict" });
  const debit = await Commands.executeStoredValueDebit(adapter, { cardId: card.cardId, operationId: `debit-${process.pid}-0001`, actor, now, amount: 1080, originalPrice: 1200, workId: "test-work", discountPolicyId: "manual-final-amount" });
  assert.equal(debit.balance, 8920);
  const reversal = await Commands.reversePurchase(adapter, { cardId: card.cardId, transactionId: debit.transactionId, operationId: `reverse-${process.pid}-0001`, actor, now, reason: "emulator verification" });
  assert.equal(reversal.balance, 10000);
  const duplicateDebit = await Commands.executeStoredValueDebit(adapter, { cardId: card.cardId, operationId: debit.transactionId, actor, now, amount: 1080, originalPrice: 1200, workId: "test-work", discountPolicyId: "manual-final-amount" });
  assert.equal(duplicateDebit.idempotent, true);
  await assert.rejects(Commands.reversePurchase(adapter, { cardId: card.cardId, transactionId: debit.transactionId, operationId: `reverse-${process.pid}-0002`, actor, now, reason: "duplicate" }), { code: "stored_value_already_reversed" });
  await assert.rejects(Commands.executeStoredValueDebit(adapter, { cardId: card.cardId, operationId: `debit-${process.pid}-0002`, actor, now, amount: 10001, originalPrice: 10001, workId: "test-work", discountPolicyId: "manual-final-amount" }), { code: "stored_value_insufficient_balance" });
  const stored = await db.doc(`storedValueCards/${card.cardId}`).get();
  const view = await db.doc(`storedValueCardViews/${card.cardId}`).get();
  assert.equal(stored.data().balance, 10000);
  assert.equal(view.data().balance, 10000);
  assert.equal((await db.doc(`storedValueTransactionViews/${debit.transactionId}`).get()).data().cardId,card.cardId);
  assert.equal((await db.doc(`storedValueAdminTransactionViews/${debit.transactionId}`).get()).data().actorPersonId,actor.personId);
  assert.equal((await db.doc(`storedValueDailyViews/${Commands.dailyViewId(now.slice(0,10))}`).get()).data().studioId,M.STUDIO_ID);
});

test("member debit request creates Pending Action and never changes balance", async () => {
  const cardId=`claimed-card-${process.pid}`,lineUserId="U-claimed-test";
  await db.doc(`storedValueCards/${cardId}`).set({studioId:M.STUDIO_ID,cardId,personId:"person-claimed",memberNumber:"KW-7H64R9",balance:5000,paymentStatus:"payment_confirmed",claimStatus:"claimed",claimedLineUserId:lineUserId,activationStatus:"active",activationScheduledAt:"2026-12-04T00:00:00Z"});
  const request=await Requests.createDebitRequest(adapter,{cardId,lineUserId,operationId:`request-${process.pid}-0001`,now,note:"test purchase"});
  assert.equal(request.status,"pending");
  assert.equal((await db.doc(`storedValueCards/${cardId}`).get()).data().balance,5000);
  assert.equal((await db.doc(`pendingActions/${request.id}`).get()).data().status,"pending");
  await assert.rejects(Requests.createDebitRequest(adapter,{cardId,lineUserId:"U-wrong",operationId:`request-${process.pid}-0002`,now}),{code:"stored_value_card_access_denied"});
});

test("claim approval binds LINE atomically and debit approval uses shared ledger command", async () => {
  const suffix=String(process.pid),personId=`person-review-${suffix}`;
  const issued=await Commands.issueCard(adapter,{personId,number:"KW-6J75S2",operationId:`issue-review-${suffix}`,actor,now,activationScheduledAt:"2026-12-04T00:00:00Z"});
  await Commands.postCredit(adapter,{cardId:issued.cardId,operationId:`credit-review-${suffix}`,actor,now,type:"initial_credit",amount:10000,paymentReference:"emulator-review"});
  const claim=await Requests.createClaimRequest(adapter,{lineUserId:"U-review-test",memberNumber:issued.memberNumber,operationId:`claim-review-${suffix}`,now,displayName:"Review Test"});
  const approved=await Reviews.approveClaim(adapter,{requestId:claim.id,operationId:`approve-claim-${suffix}`,actor,now});
  assert.equal(approved.status,"approved");
  const binding=await db.doc(`storedValueLineBindings/${M.lineKey("U-review-test")}`).get();
  assert.equal(binding.data().cardId,issued.cardId);
  assert.equal((await db.doc(`storedValueCards/${issued.cardId}`).get()).data().claimStatus,"claimed");
  assert.equal((await db.doc(`storedValueCardViews/${issued.cardId}`).get()).data().claimStatus,"claimed");
  const repeated=await Reviews.approveClaim(adapter,{requestId:claim.id,operationId:`approve-claim-other-${suffix}`,actor,now});
  assert.equal(repeated.idempotent,true);
  const request=await Requests.createDebitRequest(adapter,{cardId:issued.cardId,lineUserId:"U-review-test",operationId:`request-review-${suffix}`,now,note:"reviewed purchase"});
  assert.equal((await db.doc(`storedValueCards/${issued.cardId}`).get()).data().balance,10000);
  const debit=await Reviews.approveDebitRequest(adapter,{requestId:request.id,operationId:`approve-debit-${suffix}`,actor,now,amount:900,originalPrice:1000,workId:"work-review",discountPolicyId:"manual-final-amount"});
  assert.equal(debit.balance,9100);
  assert.equal(debit.status,"approved");
  assert.equal((await db.doc(`storedValueDebitRequests/${request.id}`).get()).data().transactionId,`approve-debit-${suffix}`);
  assert.equal((await db.doc(`pendingActions/${request.id}`).get()).data().status,"accepted");
  assert.equal((await db.doc(`storedValueCardViews/${issued.cardId}`).get()).data().recentTransactions[0].amount,900);
});

test("new member application only creates a review request and can be rejected", async () => {
  const application=await Requests.createMemberApplication(adapter,{lineUserId:"U-application-test",operationId:`application-${process.pid}`,now,name:"測試會員",contact:"test@example.invalid",note:"local emulator only"});
  assert.equal(application.status,"pending");
  const row=(await db.doc(`storedValueMemberApplications/${application.id}`).get()).data();
  assert.equal(row.name,"測試會員");
  assert.equal((await db.collection("storedValueCards").where("claimedLineUserId","==","U-application-test").get()).empty,true);
  const rejected=await Reviews.rejectRequest(adapter,{kind:"application",requestId:application.id,actor,now,reason:"needs identity verification"});
  assert.equal(rejected.status,"rejected");
  assert.equal((await db.doc(`pendingActions/${application.id}`).get()).data().status,"rejected");
});

test("member application approval links an existing canonical Person but does not issue or credit a card", async () => {
  const suffix=String(process.pid),lineUserId=`U-application-approved-${suffix}`,personId=`existing-person-${suffix}`;
  const application=await Requests.createMemberApplication(adapter,{lineUserId,operationId:`application-approved-${suffix}`,now,name:"既有會員",contact:"local only"});
  const result=await Reviews.approveMemberApplication(adapter,{requestId:application.id,personId,operationId:`approve-application-${suffix}`,actor,now});
  assert.equal(result.personId,personId);
  assert.equal((await db.doc(`storedValueMemberApplications/${application.id}`).get()).data().status,"approved");
  assert.equal((await db.collection("storedValueCards").where("personId","==",personId).get()).empty,true);
  assert.equal((await db.collection("storedValueTransactions").where("personId","==",personId).get()).empty,true);
});

test("concurrent issue attempts preserve Person and member-number uniqueness", async () => {
  const suffix=String(process.pid),personId=`person-concurrent-${suffix}`;
  const samePerson=await Promise.allSettled([
    Commands.issueCard(adapter,{personId,number:"KW-5K86T3",operationId:`concurrent-person-a-${suffix}`,actor,now,activationScheduledAt:now}),
    Commands.issueCard(adapter,{personId,number:"KW-4L97U2",operationId:`concurrent-person-b-${suffix}`,actor,now,activationScheduledAt:now})
  ]);
  assert.equal(samePerson.filter(result=>result.status==="fulfilled").length,1);
  assert.equal(samePerson.filter(result=>result.status==="rejected").length,1);
  const sameNumber=await Promise.allSettled([
    Commands.issueCard(adapter,{personId:`person-number-a-${suffix}`,number:"KW-3M28V4",operationId:`concurrent-number-a-${suffix}`,actor,now,activationScheduledAt:now}),
    Commands.issueCard(adapter,{personId:`person-number-b-${suffix}`,number:"KW-3M28V4",operationId:`concurrent-number-b-${suffix}`,actor,now,activationScheduledAt:now})
  ]);
  assert.equal(sameNumber.filter(result=>result.status==="fulfilled").length,1);
  assert.equal(sameNumber.filter(result=>result.status==="rejected").length,1);
});

test("rejected claim releases the LINE identity without exposing the card", async () => {
  const suffix=String(process.pid),lineUserId="U-rejected-claim";
  const issued=await Commands.issueCard(adapter,{personId:`person-rejected-${suffix}`,number:"KW-2N39W5",operationId:`issue-rejected-${suffix}`,actor,now,activationScheduledAt:now});
  const request=await Requests.createClaimRequest(adapter,{lineUserId,memberNumber:issued.memberNumber,operationId:`claim-rejected-${suffix}`,now,displayName:"Rejected"});
  const deniedActor={...actor,permissions:[]};
  await assert.rejects(Reviews.approveClaim(adapter,{requestId:request.id,operationId:`approve-denied-${suffix}`,actor:deniedActor,now}),{code:"stored_value_permission_denied"});
  await Reviews.rejectRequest(adapter,{kind:"claim",requestId:request.id,actor,now,reason:"identity mismatch"});
  assert.equal((await db.doc(`storedValueLineBindings/${M.lineKey(lineUserId)}`).get()).data().status,"rejected");
  assert.equal((await db.doc(`storedValueCards/${issued.cardId}`).get()).data().claimStatus,"unclaimed");
});

test("topup refund and activation changes are append-only and audited", async () => {
  const suffix=String(process.pid),issued=await Commands.issueCard(adapter,{personId:`person-refund-${suffix}`,number:"KW-9P4X6Z",operationId:`issue-refund-${suffix}`,actor,now,activationScheduledAt:"2026-12-04T00:00:00Z"});
  await Commands.postCredit(adapter,{cardId:issued.cardId,operationId:`initial-refund-${suffix}`,actor,now,type:"initial_credit",amount:10000,paymentReference:"initial-paid"});
  const topup=await Commands.postCredit(adapter,{cardId:issued.cardId,operationId:`topup-refund-${suffix}`,actor,now,type:"topup_credit",amount:5000,paymentReference:"topup-paid"});
  assert.equal(topup.balance,15000);
  const refund=await Commands.refundTopup(adapter,{cardId:issued.cardId,transactionId:topup.transactionId,operationId:`refund-topup-${suffix}`,actor,now,reason:"customer refund"});
  assert.equal(refund.balance,10000);
  const repeated=await Commands.refundTopup(adapter,{cardId:issued.cardId,transactionId:topup.transactionId,operationId:`refund-topup-${suffix}`,actor,now,reason:"customer refund"});
  assert.equal(repeated.idempotent,true);
  await assert.rejects(Commands.refundTopup(adapter,{cardId:issued.cardId,transactionId:topup.transactionId,operationId:`refund-other-${suffix}`,actor,now,reason:"duplicate"}),{code:"stored_value_already_refunded"});
  const activation=await Commands.updateActivation(adapter,{cardId:issued.cardId,operationId:`activation-${suffix}`,actor,now,activationScheduledAt:"2026-12-20T08:00:00Z"});
  assert.equal(activation.activationScheduledAt,"2026-12-20T08:00:00Z");
  assert.equal((await db.doc(`storedValueActivationAudits/activation-${suffix}`).get()).data().before,"2026-12-04T00:00:00Z");
  await assert.rejects(Commands.executeStoredValueDebit(adapter,{cardId:issued.cardId,operationId:`debit-future-${suffix}`,actor,now,amount:100,originalPrice:100,discountPolicyId:"manual-final-amount"}),{code:"stored_value_card_not_effective"});
});

test("LINE rebind requires review and atomically supersedes the old binding", async () => {
  const suffix=String(process.pid),oldLine="U-rebind-old",newLine="U-rebind-new";
  const issued=await Commands.issueCard(adapter,{personId:`person-rebind-${suffix}`,number:"KW-8Q5Y7A",operationId:`issue-rebind-${suffix}`,actor,now,activationScheduledAt:now});
  const claim=await Requests.createClaimRequest(adapter,{lineUserId:oldLine,memberNumber:issued.memberNumber,operationId:`claim-rebind-base-${suffix}`,now,displayName:"Old Line"});
  await Reviews.approveClaim(adapter,{requestId:claim.id,operationId:`approve-rebind-base-${suffix}`,actor,now});
  const request=await Requests.createRebindRequest(adapter,{lineUserId:newLine,memberNumber:issued.memberNumber,operationId:`request-rebind-${suffix}`,now,displayName:"New Line"});
  assert.equal((await db.doc(`storedValueLineBindings/${M.lineKey(oldLine)}`).get()).data().status,"active");
  assert.equal((await db.doc(`storedValueLineBindings/${M.lineKey(newLine)}`).get()).data().status,"pending");
  const approved=await Reviews.approveRebind(adapter,{requestId:request.id,operationId:`approve-rebind-${suffix}`,actor,now});
  assert.equal(approved.status,"approved");
  assert.equal((await db.doc(`storedValueLineBindings/${M.lineKey(oldLine)}`).get()).data().status,"superseded");
  assert.equal((await db.doc(`storedValueLineBindings/${M.lineKey(newLine)}`).get()).data().status,"active");
  assert.equal((await db.doc(`storedValueCards/${issued.cardId}`).get()).data().claimedLineUserId,newLine);
  assert.equal((await db.doc(`storedValueRebindAudits/approve-rebind-${suffix}`).get()).data().previousLineUserId,oldLine);
});

test("claim attempts are rate limited by exact LINE identity without a collection scan", async () => {
  const lineUserId=`U-rate-${process.pid}`;
  for(let index=0;index<RateLimit.MAX_ATTEMPTS;index+=1){const result=await RateLimit.consumeClaimAttempt(db,{lineUserId,now});assert.equal(result.remaining,RateLimit.MAX_ATTEMPTS-index-1)}
  await assert.rejects(RateLimit.consumeClaimAttempt(db,{lineUserId,now}),{code:"stored_value_claim_rate_limited"});
  assert.equal((await db.doc(`storedValueClaimAttempts/${M.lineKey(lineUserId)}`).get()).data().count,RateLimit.MAX_ATTEMPTS);
});

test("canonical Person aliases share the same lifetime-card uniqueness keys", async () => {
  const suffix=String(process.pid),alias=`legacy-person-${suffix}`;
  const issued=await Commands.issueCard(adapter,{personId:`canonical-person-${suffix}`,personAliases:[alias],number:"KW-7R6Z8B",operationId:`issue-alias-${suffix}`,actor,now,activationScheduledAt:now});
  assert.equal((await db.doc(`storedValuePersonKeys/${M.personKey(alias)}`).get()).data().cardId,issued.cardId);
  await assert.rejects(Commands.issueCard(adapter,{personId:alias,number:"KW-6S7A9C",operationId:`issue-alias-duplicate-${suffix}`,actor,now,activationScheduledAt:now}),{code:"stored_value_card_already_exists"});
});

test.after(async () => { await app.delete(); });
