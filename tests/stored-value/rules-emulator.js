"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { initializeTestEnvironment, assertFails, assertSucceeds } = require("@firebase/rules-unit-testing");
const { collection, doc, getDoc, getDocs, setDoc } = require("firebase/firestore");
const { assertEmulatorOnly } = require("../../services/stored-value/firestore-adapter");

const projectId = process.env.GCLOUD_PROJECT || process.env.FIREBASE_PROJECT_ID || "";
const emulator = process.env.FIRESTORE_EMULATOR_HOST || "";
assertEmulatorOnly();

const STORED_VALUE_COLLECTIONS = [
  "storedValuePrograms", "storedValuePersonKeys", "storedValueCards", "storedValueTransactions",
  "storedValueTransactionViews", "storedValueAdminTransactionViews", "storedValueDebitRequests",
  "storedValueClaimRequests", "storedValueMemberApplications", "storedValueRebindRequests",
  "storedValueOperations", "storedValueCardViews", "storedValueAdminViews", "storedValueClaimSearchViews",
  "storedValueDailyViews", "storedValueLineBindings", "storedValueMemberNumbers", "storedValueClaimAttempts",
  "storedValueRefunds", "storedValueReversals", "storedValueProgramAudits", "storedValueActivationAudits",
  "storedValueClaimAudits", "storedValueRebindAudits", "storedValueMemberApplicationAudits",
  "storedValueNotificationOutbox"
];

async function environment() {
  return initializeTestEnvironment({ projectId, firestore: { host: emulator.split(":")[0], port: Number(emulator.split(":")[1]) } });
}

test("all stored-value documents and collection queries are denied to browser clients", async () => {
  const env = await environment();
  try {
    const db = env.unauthenticatedContext().firestore();
    for (const name of STORED_VALUE_COLLECTIONS) {
      await assertFails(setDoc(doc(db, name, "browser-test"), { studioId: "kaiwei-private", balance: 10000 }));
      await assertFails(getDoc(doc(db, name, "browser-test")));
    }
    await assertFails(getDocs(collection(db, "storedValueCards")));
  } finally {
    await env.cleanup();
  }
});

test("compatibility rule keeps existing non-stored-value browser behavior unchanged", async () => {
  const env = await environment();
  try {
    const db = env.unauthenticatedContext().firestore(), ref = doc(db, "rulesCompatibilityProbe", "existing-runtime");
    await assertSucceeds(setDoc(ref, { ok: true }));
    const snapshot = await assertSucceeds(getDoc(ref));
    assert.equal(snapshot.data().ok, true);
  } finally {
    await env.cleanup();
  }
});

test("signed-in and signed-out browsers cannot access the isolated mobile test ledger", async () => {
  const env = await environment();
  const path = "storedValueTestLedgers/kaiwei-private";
  try {
    await env.withSecurityRulesDisabled(async context => {
      await setDoc(doc(context.firestore(), path, "storedValueCards", "sample"), { balance: 10000 });
    });
    for (const context of [env.authenticatedContext("browser-user"), env.unauthenticatedContext()]) {
      const db = context.firestore();
      await assertFails(getDoc(doc(db, path, "storedValueCards", "sample")));
      await assertFails(getDocs(collection(db, path, "storedValueTransactions")));
      await assertFails(setDoc(doc(db, path, "storedValueDailyViews", "sample"), { debit: 500 }));
      await assertFails(setDoc(doc(db, path), { lastMutation: "tampered" }));
    }
  } finally {
    await env.cleanup();
  }
});
