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
    ["stored_value_staff", false, "studio-stored-value"]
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
