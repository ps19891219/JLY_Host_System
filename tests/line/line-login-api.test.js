"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createHandler } = require("../../server-handlers/line-login");

function response() {
  return {
    headers: {},
    setHeader(name, value) { this.headers[name] = value; },
    end(body) { this.body = JSON.parse(body); }
  };
}

test("stored-value LINE entry recovers verified identities and only the player entry allows first-time sessions", async () => {
  for (const [purpose, allowFirst, page] of [
    ["stored_value_member_card", true, "studio-member-card"],
    ["stored_value_staff", false, "studio-stored-value-host"]
  ]) {
    const returnPath = `/pages/${page}.html?studio=kaiwei-private`;
    const handler = createHandler({
      stateSecret: "test-secret",
      verifyLoginState: () => ({ valid: true, data: { purpose, returnPath, playerProfileId: "browser-profile", identityId: "browser-identity" } }),
      exchangeAuthorizationCode: async () => "test-token",
      fetchLineProfile: async () => ({ userId: "U-verified", displayName: "測試玩家" }),
      linkPlayerProfile: async (profileId, identityId, line, options) => {
        assert.equal(profileId, "");
        assert.equal(identityId, "");
        assert.equal(line.userId, "U-verified");
        assert.equal(options.allowVerifiedFirstLink, allowFirst);
        assert.equal(options.recoverExistingLinkedProfile, true);
        return { profileId: "verified-profile", provisional: allowFirst };
      }
    });
    const res = response();
    await handler({ method: "POST", body: { code: "test-code" } }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.returnPath, returnPath);
  }
});

test("LINE login verifies identity and links the current member", async function () {
  let linked = null;
  const handler = createHandler({
    stateSecret: "test-secret",
    verifyLoginState: () => ({
      valid: true,
      data: {
        playerProfileId: "player-1",
        identityId: "identity-1",
        returnPath: "/pages/myprofile.html"
      }
    }),
    exchangeAuthorizationCode: async code => {
      assert.equal(code, "auth-code");
      return "access-token";
    },
    fetchLineProfile: async token => {
      assert.equal(token, "access-token");
      return { userId: "line-1", displayName: "小明" };
    },
    linkPlayerProfile: async (profileId, identityId, lineUser) => {
      linked = { profileId, identityId, lineUser };
      return { profileId, linked: true };
    }
  });
  const res = response();
  await handler({
    method: "POST",
    body: {
      code: "auth-code",
      playerProfileId: "player-1",
      identityId: "identity-1"
    }
  }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.equal(linked.profileId, "player-1");
  assert.equal(linked.lineUser.userId, "line-1");
  assert.ok(res.headers["Set-Cookie"].includes("HttpOnly"));
});

test("LINE login can recover an already-linked member in a new browser", async function () {
  let received = null;
  const handler = createHandler({
    stateSecret: "test-secret",
    verifyLoginState: () => ({
      valid: true,
      data: { returnPath: "/index.html" }
    }),
    exchangeAuthorizationCode: async () => "access-token",
    fetchLineProfile: async () => ({ userId: "line-1" }),
    linkPlayerProfile: async (profileId, identityId) => {
      received = { profileId, identityId };
      return {
        profileId: "player-1",
        identityId: "identity-1",
        linked: true,
        recovered: true
      };
    }
  });
  const res = response();
  await handler({
    method: "POST",
    body: { code: "auth-code" }
  }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.memberLink.recovered, true);
  assert.equal(received.profileId, "");
  assert.equal(received.identityId, "");
});

test("store login uses an explicitly authorized LINE identity and issues a studio-only cookie", async t => {
  const Flags = require("../../services/stored-value/feature-flags");
  const Access = require("../../services/stored-value/access");
  const Staff = require("../../services/stored-value/staff-session");
  const Sessions = require("../../services/line/member-session");
  t.mock.method(Flags, "requireEnabled", () => {});
  t.mock.method(Flags, "requireTesterSession", () => {});
  t.mock.method(Access, "authorizeVerifiedStaffLine", async (_db, studioId, lineUserId) => {
    assert.equal(studioId, "kaiwei-private");
    if (lineUserId !== "U-staff") throw new Error("stored_value_permission_denied");
    return {profileId: "approved-person", lineUserId};
  });
  let lineUserId = "U-staff";
  const handler = createHandler({
    stateSecret: "fixture-secret",
    verifyLoginState: () => ({valid: true, data: {purpose: "stored_value_staff", returnPath: "/pages/studio-stored-value.html?studio=kaiwei-private"}}),
    exchangeAuthorizationCode: async () => "fixture-token",
    fetchLineProfile: async () => ({userId: lineUserId}),
    getFirestore: () => ({}),
    linkPlayerProfile: async () => assert.fail("Store sign-in must not bind a player profile")
  });
  const req = {method: "POST", body: {code: "fixture-code"}};
  const res = response();
  await handler(req, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.storedValueStaff, true);
  const request = {headers: {cookie: res.headers["Set-Cookie"].split(";")[0]}};
  assert.equal(Staff.readStaffSession(request, "kaiwei-private", "fixture-secret").data.profileId, "approved-person");
  assert.equal(Staff.readStaffSession(request, "other-studio", "fixture-secret").valid, false);
  assert.equal(Sessions.readCookie(request), "");
  lineUserId = "U-other";
  const denied = response();
  await handler(req, denied);
  assert.equal(denied.statusCode, 200);
  const unauthorizedRequest = {headers: {cookie: denied.headers["Set-Cookie"].split(";")[0]}};
  const verified = Staff.readStaffSession(unauthorizedRequest, "kaiwei-private", "fixture-secret");
  assert.equal(verified.data.provisional, true);
  assert.equal(verified.data.profileId, "");
  assert.equal(Sessions.readCookie(unauthorizedRequest), "");
});
