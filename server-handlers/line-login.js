"use strict";

const { getFirestore } = require("../services/firebase/admin");
const { verifyLoginState } = require("../services/line/login-state");
const { createMemberSession, cookieHeader } = require("../services/line/member-session");

function text(value) {
  return String(value || "").trim();
}

function sendJson(res, statusCode, data) {
  res.statusCode = statusCode;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(data));
}

function requestBody(req) {
  if (req.body && typeof req.body === "object") return req.body;
  if (typeof req.body === "string") {
    try { return JSON.parse(req.body); } catch (_error) { return {}; }
  }
  return {};
}

function allowsVerifiedFirstLink(purpose) {
  return ["car_player_entry", "car_dm_entry", "stored_value_member_card"].includes(text(purpose).toLowerCase());
}

function allowsExistingIdentityRecovery(purpose) {
  return [
    "car_player_entry",
    "car_dm_entry",
    "work_schedule_staff_entry",
    "car_repair_entry",
    "play_history_view",
    "stored_value_member_card",
    "stored_value_staff"
  ].includes(text(purpose).toLowerCase());
}

async function exchangeAuthorizationCode(code) {
  const params = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: text(process.env.LINE_REDIRECT_URI),
    client_id: text(process.env.LINE_CHANNEL_ID),
    client_secret: text(process.env.LINE_CHANNEL_SECRET)
  });
  const response = await fetch("https://api.line.me/oauth2/v2.1/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: params.toString()
  });
  const data = await response.json();
  if (!response.ok || !data.access_token) {
    const error = new Error("line_token_exchange_failed");
    error.statusCode = 401;
    throw error;
  }
  return data.access_token;
}

async function fetchLineProfile(accessToken) {
  const response = await fetch("https://api.line.me/v2/profile", {
    headers: { Authorization: `Bearer ${accessToken}` }
  });
  const profile = await response.json();
  if (!response.ok || !profile.userId) {
    const error = new Error("line_profile_failed");
    error.statusCode = 401;
    throw error;
  }
  return profile;
}

function recoveredLinkedProfile(document) {
  const existingData = document.data() || {};
  return {
    profileId: document.id,
    identityId: text(existingData.identityId),
    displayName: text(existingData.displayName || existingData.nickname),
    linked: true,
    recovered: true,
    provisional: false
  };
}

async function linkPlayerProfile(profileId, identityId, lineProfile, options = {}) {
  const db = options.db || getFirestore();
  const duplicate = await db.collection("players")
    .where("lineUserId", "==", lineProfile.userId)
    .limit(1)
    .get();

  if (!profileId || !identityId) {
    if (duplicate.empty) {
      if (options.allowVerifiedFirstLink === true) {
        return {
          profileId: `line:${text(lineProfile.userId)}`,
          identityId: "",
          displayName: text(lineProfile.displayName),
          linked: false,
          recovered: false,
          provisional: true
        };
      }
      const error = new Error("first_link_requires_original_browser");
      error.statusCode = 409;
      throw error;
    }
    return recoveredLinkedProfile(duplicate.docs[0]);
  }

  /*
   * A verified LINE OAuth login proves ownership of this LINE userId. Car entry
   * and Work Schedule staff entry may reuse an already-linked canonical
   * Player/Person identity instead of attempting to bind a temporary browser
   * profile again. First-time provisional identities remain limited to car
   * player/DM entry so staff access cannot create an unreviewed employee link.
   */
  if (
    options.recoverExistingLinkedProfile === true &&
    !duplicate.empty &&
    duplicate.docs[0].id !== profileId
  ) {
    return recoveredLinkedProfile(duplicate.docs[0]);
  }

  const profileRef = db.collection("players").doc(profileId);
  const target = await profileRef.get();
  if (!target.exists) {
    const error = new Error("member_not_found");
    error.statusCode = 404;
    throw error;
  }
  const targetData = target.data() || {};
  if (
    targetData.identityId &&
    text(targetData.identityId) !== identityId
  ) {
    const error = new Error("member_identity_mismatch");
    error.statusCode = 403;
    throw error;
  }
  if (!duplicate.empty && duplicate.docs[0].id !== profileId) {
    const error = new Error("line_already_linked");
    error.statusCode = 409;
    throw error;
  }
  await profileRef.set({
    lineUserId: lineProfile.userId,
    lineDisplayName: text(lineProfile.displayName),
    linePictureUrl: text(lineProfile.pictureUrl),
    isLineLinked: true,
    lineLinkedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  }, { merge: true });
  return {
    profileId,
    identityId: text(targetData.identityId || identityId),
    displayName: text(targetData.displayName || targetData.nickname),
    linked: true,
    recovered: false,
    provisional: false
  };
}

function createHandler(dependencies = {}) {
  const exchange = dependencies.exchangeAuthorizationCode || exchangeAuthorizationCode;
  const getProfile = dependencies.fetchLineProfile || fetchLineProfile;
  const link = dependencies.linkPlayerProfile || linkPlayerProfile;

  return async function handler(req, res) {
    if (req.method !== "POST") {
      res.setHeader("Allow", "POST");
      return sendJson(res, 405, { success: false, error: "method_not_allowed" });
    }
    const body = requestBody(req);
    const code = text(body.code);
    const stateResult = (
      dependencies.verifyLoginState || verifyLoginState
    )(
      body.state,
      dependencies.stateSecret || process.env.LINE_CHANNEL_SECRET
    );
    const profileId = stateResult.valid
      ? text(stateResult.data.playerProfileId)
      : "";
    const identityId = stateResult.valid
      ? text(stateResult.data.identityId)
      : "";
    if (!code) {
      return sendJson(res, 400, { success: false, error: "authorization_code_missing" });
    }
    if (!stateResult.valid) {
      return sendJson(res, 401, {
        success: false,
        error: stateResult.reason
      });
    }
    if (
      !dependencies.exchangeAuthorizationCode &&
      (!text(process.env.LINE_CHANNEL_ID) ||
        !text(process.env.LINE_CHANNEL_SECRET) ||
        !text(process.env.LINE_REDIRECT_URI))
    ) {
      return sendJson(res, 500, { success: false, error: "line_login_environment_missing" });
    }
    try {
      const accessToken = await exchange(code);
      const lineUser = await getProfile(accessToken);
      if (stateResult.data.purpose === "stored_value_staff") {
        const returnUrl = new URL(stateResult.data.returnPath, "https://jly.local");
        if (returnUrl.origin === "https://jly.local" && returnUrl.pathname === "/pages/studio-stored-value.html") {
          const Flags = require("../services/stored-value/feature-flags");
          const Access = require("../services/stored-value/access");
          const { issueStaffCookie } = require("../services/stored-value/staff-session");
          Flags.requireEnabled();
          const studioId = Flags.requireStudio(returnUrl.searchParams.get("studio"));
          let session;
          try {
            session = await Access.authorizeVerifiedStaffLine((dependencies.getFirestore || getFirestore)(), studioId, lineUser.userId);
            Flags.requireTesterSession(session, process.env, studioId);
          } catch (error) {
            if (!["stored_value_permission_denied", "stored_value_test_access_denied"].includes(error.code || error.message)) throw error;
            session = { lineUserId: lineUser.userId, provisional: true };
          }
          res.setHeader("Set-Cookie", issueStaffCookie(session, studioId, dependencies.stateSecret || process.env.LINE_CHANNEL_SECRET));
          return sendJson(res, 200, { success: true, returnPath: returnUrl.pathname + returnUrl.search, storedValueStaff: true });
        }
      }
      const allowFirstLink = allowsVerifiedFirstLink(stateResult.data.purpose);
      const recoverExisting = allowsExistingIdentityRecovery(stateResult.data.purpose);
      const storedValueEntry = ["stored_value_member_card", "stored_value_staff"].includes(stateResult.data.purpose);
      const linkResult = await link(storedValueEntry ? "" : profileId, storedValueEntry ? "" : identityId, lineUser, {
        allowVerifiedFirstLink: allowFirstLink,
        recoverExistingLinkedProfile: recoverExisting
      });
      const memberSession = createMemberSession({
        profileId: linkResult.profileId,
        identityId: linkResult.identityId,
        lineUserId: lineUser.userId,
        displayName: linkResult.displayName || lineUser.displayName,
        provisional: linkResult.provisional === true
      }, dependencies.stateSecret || process.env.LINE_CHANNEL_SECRET);
      res.setHeader("Set-Cookie", cookieHeader(memberSession));
      return sendJson(res, 200, {
        success: true,
        lineUser: {
          userId: lineUser.userId,
          displayName: text(lineUser.displayName),
          pictureUrl: text(lineUser.pictureUrl)
        },
        memberLink: linkResult,
        returnPath: stateResult.data.returnPath || "/index.html"
      });
    } catch (error) {
      console.error("LINE member link failed.", error);
      const needsStaffLink = stateResult.data.purpose === "stored_value_staff" &&
        error.message === "first_link_requires_original_browser";
      return sendJson(res, error.statusCode || (/stored_value_.*(?:denied|disabled)/.test(error.message) ? 403 : 500), {
        success: false,
        error: needsStaffLink ? "stored_value_staff_line_not_linked" : error.message || "line_member_link_failed"
      });
    }
  };
}

module.exports = createHandler();
module.exports.createHandler = createHandler;
module.exports.linkPlayerProfile = linkPlayerProfile;
module.exports.allowsVerifiedFirstLink = allowsVerifiedFirstLink;
module.exports.allowsExistingIdentityRecovery = allowsExistingIdentityRecovery;
