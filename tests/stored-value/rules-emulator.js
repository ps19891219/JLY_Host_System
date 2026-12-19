"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { initializeTestEnvironment, assertFails, assertSucceeds } = require("@firebase/rules-unit-testing");
const { collection, doc, getDoc, getDocs, setDoc } = require("firebase/firestore");

const projectId = process.env.GCLOUD_PROJECT || process.env.FIREBASE_PROJECT_ID || "";
const emulator = process.env.FIRESTORE_EMULATOR_HOST || "";
if (!/^demo-jly-stored-value(?:-[a-z0-9-]+)?$/.test(projectId) || !emulator) {
  throw new Error("stored_value_emulator_only: use demo-jly-stored-value project and Firestore Emulator");
}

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
