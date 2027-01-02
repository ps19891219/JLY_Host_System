"use strict";

const { createMemberSession, verifyMemberSession, readCookie, cookieHeader } = require("../line/member-session");

const COOKIE = "jly_stored_value_staff_session";
const signingScope = (studioId, secret) => secret ? `stored-value-staff:${studioId}:${secret}` : "";

function issueStaffCookie(session, studioId, secret) {
  const token = createMemberSession(session, signingScope(studioId, secret));
  return cookieHeader(token, COOKIE);
}

function readStaffSession(req, studioId, secret) {
  const staff = verifyMemberSession(readCookie(req, COOKIE), signingScope(studioId, secret));
  return staff.valid ? staff : verifyMemberSession(readCookie(req), secret);
}

module.exports = { issueStaffCookie, readStaffSession };
