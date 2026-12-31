"use strict";

const { createLoginState } = require("../services/line/login-state");

function body(req) {
  if (req.body && typeof req.body === "object") return req.body;
  if (typeof req.body === "string") {
    try { return JSON.parse(req.body); } catch (_error) { return {}; }
  }
  return {};
}

function send(res, statusCode, data) {
  res.statusCode = statusCode;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(data));
}

function safeReturnPath(value) {
  const path = String(value || "").trim();
  return path.startsWith("/") && !path.startsWith("//")
    ? path
    : "/index.html";
}

function safePurpose(value) {
  const purpose = String(value || "").trim().toLowerCase();
  return [
    "car_player_entry",
    "car_dm_entry",
    "work_schedule_staff_entry",
    "studio_matching_vote",
    "car_repair_entry",
    "play_history_view",
    "stored_value_member_card",
    "stored_value_staff"
  ].includes(purpose)
    ? purpose
    : "";
}

module.exports = async function handler(req, res) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return send(res, 405, { success: false, error: "method_not_allowed" });
  }
  const secret = String(process.env.LINE_CHANNEL_SECRET || "").trim();
  if (!secret) {
    return send(res, 500, { success: false, error: "line_login_environment_missing" });
  }
  const input = body(req);
  const purpose = safePurpose(input.purpose);
  const state = createLoginState({
    playerProfileId: input.playerProfileId,
    identityId: input.identityId,
    returnPath: safeReturnPath(input.returnPath),
    purpose
  }, secret);
  if (process.env.VERCEL_ENV === "preview" &&
      ["stored_value_member_card", "stored_value_staff"].includes(purpose)) {
    const redirectUri = String(process.env.LINE_REDIRECT_URI || "").trim();
    if (process.env.STORED_VALUE_TEST_MODE !== "true" ||
        !/^https:\/\/[a-z0-9-]+\.vercel\.app\/pages\/line-callback\.html$/.test(redirectUri)) {
      return send(res, 503, { success: false, error: "stored_value_preview_login_not_configured" });
    }
    return send(res, 200, { success: true, state, redirectUri });
  }
  return send(res, 200, { success: true, state });
};
