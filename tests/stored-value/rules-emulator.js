"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { initializeTestEnvironment, assertFails } = require("@firebase/rules-unit-testing");
const { doc, setDoc, getDoc } = require("firebase/firestore");

const projectId = process.env.GCLOUD_PROJECT || process.env.FIREBASE_PROJECT_ID || "";
const emulator = process.env.FIRESTORE_EMULATOR_HOST || "";
if (!/^demo-jly-stored-value(?:-[a-z0-9-]+)?$/.test(projectId) || !emulator) {
  throw new Error("stored_value_emulator_only: use demo-jly-stored-value project and Firestore Emulator");
}

test("browser clients cannot read or mutate stored value documents", async () => {
  const env = await initializeTestEnvironment({ projectId, firestore: { host: emulator.split(":")[0], port: Number(emulator.split(":")[1]), rules: "" } });
  try {
    const db = env.unauthenticatedContext().firestore();
    await assertFails(setDoc(doc(db, "storedValueCards/card-test"), { balance: 10000 }));
    await assertFails(getDoc(doc(db, "storedValueCards/card-test")));
  } finally {
    await env.cleanup();
  }
});
