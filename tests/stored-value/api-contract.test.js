"use strict";
const test=require("node:test"),assert=require("node:assert/strict"),fs=require("node:fs"),path=require("node:path");
const read=p=>fs.readFileSync(path.join(__dirname,"../..",p),"utf8");
test("member-card Preview login returns only a configured test-site callback", async t => {
  const handler = require("../../server-handlers/line-login-state");
  const redirectUri = "https://kaiwei-example.vercel.app/pages/line-callback.html";
  const call = async purpose => {
    const res = { setHeader() {}, end(value) { this.data = JSON.parse(value); } };
    await handler({ method: "POST", body: { purpose } }, res);
    return res;
  };
  for (const [key, value] of Object.entries({
    VERCEL_ENV: "preview", LINE_REDIRECT_URI: redirectUri, LINE_CHANNEL_SECRET: "test-secret",
    STORED_VALUE_TEST_MODE: "false"
  })) {
    const previous = process.env[key];
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
    process.env[key] = value;
  }
  assert.equal((await call("stored_value_staff")).statusCode, 503);
  process.env.STORED_VALUE_TEST_MODE = "true";
  assert.equal((await call("stored_value_staff")).data.redirectUri, redirectUri);
  assert.equal((await call("stored_value_member_card")).data.redirectUri, redirectUri);
  assert.equal((await call("car_player_entry")).data.redirectUri, undefined);
  process.env.VERCEL_ENV = "production";
  assert.equal((await call("stored_value_staff")).data.redirectUri, undefined);
});
test("member API accepts explicit Studio scope and derives identity from signed LINE session",()=>{const s=read("server-handlers/stored-value-member.js");assert.match(s,/M\.studioId/);assert.match(s,/verifyMemberSession/);assert.match(s,/RateLimit\.consumeClaimAttempt/);assert.match(s,/query\.studio/);assert.match(s,/body\.studioId/);assert.doesNotMatch(s,/M\.STUDIO_ID/);assert.match(s,/storedValueTransactionViews/);assert.match(s,/\.limit\(limit\)/);});
test("all member and admin APIs enforce the first-release Studio allowlist",()=>{for(const file of ["server-handlers/stored-value-member.js","server-handlers/stored-value-admin.js","server-handlers/stored-value-admin-action.js"])assert.match(read(file),/Flags\.requireStudio\(studioId\)/,file);});
test("tester mode rechecks the signed formal Person and the scoped Studio tester grant on every entry",()=>{for(const file of ["server-handlers/stored-value-member.js","server-handlers/stored-value-admin.js","server-handlers/stored-value-admin-action.js"])assert.match(read(file),/Flags\.requireTesterActor/,file);});
test("admin API rechecks formal session, canonical Person, membership permission and feature flag",()=>{const s=read("server-handlers/stored-value-admin-action.js");assert.match(s,/Flags\.requireMutations/);assert.match(s,/Access\.authorize\(db, studioId/);assert.match(s,/resolveCanonicalPerson/);assert.match(s,/session\.data\.provisional/);});
test("admin reads are bounded to Studio prepared views",()=>{const s=read("server-handlers/stored-value-admin.js");assert.match(s,/storedValueAdminViews/);assert.match(s,/pendingActionStudioViews/);assert.match(s,/storedValueDailyViews/);assert.match(s,/storedValueAdminTransactionViews/);assert.match(s,/where\("studioId", "==", studioId\)/);assert.match(s,/\.limit\(limit\)/);assert.doesNotMatch(s,/M\.STUDIO_ID/);assert.match(s,/collection\("players"\)\.where\(field, "==", name\)\.limit\(5\)/);assert.doesNotMatch(s.slice(s.indexOf('if (type === "program")')),/collection\(["'](?:people|persons|players)/);});
test("claim, rebind and reviewed debit actions use atomic review services",()=>{const s=read("server-handlers/stored-value-admin-action.js");assert.match(s,/Reviews\.approveClaim/);assert.match(s,/Reviews\.approveRebind/);assert.match(s,/Reviews\.approveDebitRequest/);assert.match(read("services/stored-value/reviews.js"),/executeStoredValueDebitInTransaction/);});
test("admin exposes audited card suspension, resume and irreversible close through the shared command service",()=>{const api=read("server-handlers/stored-value-admin-action.js"),commands=read("services/stored-value/commands.js"),page=read("pages/studio-stored-value.html");assert.match(api,/Commands\.updateCardStatus/);assert.match(commands,/stored_value_card_closed/);assert.match(commands,/storedValueActivationAudits/);assert.match(page,/update_card_status/);});
