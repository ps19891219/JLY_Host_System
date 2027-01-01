"use strict";
const test=require("node:test"),assert=require("node:assert/strict"),F=require("../../services/stored-value/feature-flags");
const { assertEmulatorOnly } = require("../../services/stored-value/firestore-adapter");
test("cloud reset targets only the fixed test ledger and refuses oversized resets", async () => {
  const { resetStoredValueTestLedger } = require("../../services/stored-value/firestore-adapter");
  const rootPath = "storedValueTestLedgers/kaiwei-private";
  const deleted = [];
  const collection = { limit: count => ({ count }) };
  const root = { path: rootPath, listCollections: async () => [collection] };
  let size = 1;
  const db = {
    doc(path) { assert.equal(path, rootPath); return root; },
    runTransaction(handler) {
      return handler({
        async get(ref) {
          if (ref === root) return {};
          assert.equal(ref.count, 401);
          return { size, docs: [{ ref: { path: rootPath + "/storedValueCards/demo" } }] };
        },
        delete(ref) { deleted.push(ref.path); }
      });
    }
  };
  assert.deepEqual(await resetStoredValueTestLedger(db), { deleted: 1 });
  assert.deepEqual(deleted, [rootPath + "/storedValueCards/demo", rootPath]);
  size = 401;
  deleted.length = 0;
  await assert.rejects(resetStoredValueTestLedger(db), /stored_value_test_reset_limit/);
  assert.deepEqual(deleted, []);
});
test("test mode requires a signed-in formal LINE identity pinned in server configuration", () => {
  const env = { STORED_VALUE_TEST_MODE: "true", STORED_VALUE_TESTER_LINE_USER_ID: "test-owner-line" };
  const owner = { lineUserId: "test-owner-line", provisional: false };
  assert.doesNotThrow(() => F.requireTesterSession(owner, env));
  for (const session of [null, { ...owner, provisional: true }, { lineUserId: "another-owner" }]) {
    assert.throws(() => F.requireTesterSession(session, env), { code: "stored_value_test_access_denied" });
  }
  assert.throws(() => F.requireTesterSession(owner, { STORED_VALUE_TEST_MODE: "true" }), { code: "stored_value_test_access_denied" });
});
test("local ledger tests reject conflicting project IDs and non-local emulator hosts", () => {
  const env = { GCLOUD_PROJECT: "demo-jly-stored-value", FIRESTORE_EMULATOR_HOST: "127.0.0.1:8180" };
  assert.doesNotThrow(() => assertEmulatorOnly(env));
  assert.throws(() => assertEmulatorOnly({ ...env, FIREBASE_PROJECT_ID: "jly-host-system" }), /stored_value_emulator_only/);
  assert.throws(() => assertEmulatorOnly({ ...env, FIRESTORE_EMULATOR_HOST: "firestore.googleapis.com:443" }), /stored_value_emulator_only/);
});
test("stored value flags are closed unless explicitly enabled",()=>{assert.equal(F.enabled({}),false);assert.equal(F.mutationsEnabled({STORED_VALUE_ENABLED:"true"}),false);assert.equal(F.mutationsEnabled({STORED_VALUE_ENABLED:"true",STORED_VALUE_MUTATIONS_ENABLED:"true"}),true);});
test("mutation guard fails closed",()=>{assert.throws(()=>F.requireMutations({}),{code:"stored_value_mutations_disabled"});});
test("first release only allows Kaiwei unless an explicit Studio allowlist is configured",()=>{assert.equal(F.requireStudio("kaiwei-private",{}),"kaiwei-private");assert.throws(()=>F.requireStudio("second-studio",{}),{code:"stored_value_studio_disabled"});assert.equal(F.requireStudio("second-studio",{STORED_VALUE_ALLOWED_STUDIOS:"kaiwei-private,second-studio"}),"second-studio");});
test("test mode accepts a scoped tester with a verified stored-value grant, independent of the Studio role", () => {
  const tester = { studioId: "kaiwei-private", active: true, roles: ["staff"], permissions: ["stored_value.view"] };
  const env = { STORED_VALUE_TEST_MODE: "true" };
  assert.equal(F.requireTesterActor(tester, env), tester);
  for (const denied of [{ ...tester, studioId: "other" }, { ...tester, active: false }, { ...tester, permissions: [] }]) {
    assert.throws(() => F.requireTesterActor(denied, env), { code: "stored_value_test_access_denied" });
  }
});
test("Vercel Preview fails closed unless it uses the test ledger", () => {
  const preview = { VERCEL_ENV: "preview", STORED_VALUE_ENABLED: "true", STORED_VALUE_MUTATIONS_ENABLED: "true" };
  assert.equal(F.enabled(preview), false);
  assert.equal(F.mutationsEnabled(preview), false);
  assert.equal(F.mutationsEnabled({ ...preview, STORED_VALUE_TEST_MODE: "true" }), true);
});

test("basic production keeps host operations closed and staff notifications confined to the configured LINE recipient", () => {
  const config = { VERCEL_ENV: "production", STORED_VALUE_STAFF_NOTIFICATION_LINE_USER_ID: "U-kaiwei" };
  assert.equal(F.advancedEnabled(config), false);
  assert.throws(() => F.requireAdvanced(config), /stored_value_advanced_disabled/);
  assert.equal(F.staffNotificationsEnabled("U-kaiwei", config), true);
  assert.equal(F.staffNotificationsEnabled("U-organizer", config), false);
  assert.equal(F.staffNotificationsEnabled("U-organizer", {}), false);
});
