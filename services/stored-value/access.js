"use strict";

const crypto = require("node:crypto");
const M = require("./model");

const KNOWN = new Set(["stored_value.view", "stored_value.issue", "stored_value.charge", "stored_value.adjust", "stored_value.export"]);
const txt = value => String(value == null ? "" : value).trim();

function membershipId(studioId, personId) {
  const scope = M.studioId(studioId), person = txt(personId);
  if (!person) M.fail("stored_value_person_required");
  return crypto.createHash("sha256").update(`${scope}:${person}`).digest("hex").slice(0, 40);
}

function permissions(member = {}) {
  const output = new Set([...(member.permissions || []), ...(member.effectivePermissions || [])].map(txt).filter(value => KNOWN.has(value)));
  const roles = new Set((member.roles || []).map(value => txt(value).toLowerCase()));
  if (roles.has("owner") || roles.has("manager")) KNOWN.forEach(value => output.add(value));
  return output;
}

function trustedPermissions(studioId, session, config = process.env.STORED_VALUE_STAFF_GRANTS) {
  let grants;
  try {
    grants = JSON.parse(config || "[]");
  } catch {
    M.fail("stored_value_permission_denied");
  }
  const personId = txt(session?.profileId), lineUserId = txt(session?.lineUserId);
  if (!Array.isArray(grants) || !personId || !lineUserId || session.provisional) M.fail("stored_value_permission_denied");
  const matches = grants.filter(grant => grant?.studioId === studioId &&
    grant.personId === personId && grant.lineUserId === lineUserId);
  if (matches.length !== 1 || !Array.isArray(matches[0].permissions)) M.fail("stored_value_permission_denied");
  return new Set(matches[0].permissions.filter(permission => KNOWN.has(permission)));
}

async function authorizeVerifiedStaffLine(db, studioId, lineUserId) {
  const grants = JSON.parse(process.env.STORED_VALUE_STAFF_GRANTS || "[]");
  const matches = Array.isArray(grants) ? grants.filter(grant =>
    grant?.studioId === studioId && grant.lineUserId === lineUserId) : [];
  if (matches.length !== 1) M.fail("stored_value_permission_denied");
  const session = { profileId: txt(matches[0].personId), lineUserId };
  await authorize(db, studioId, session, "stored_value.view");
  return session;
}

async function authorize(db, studioId, session, permission) {
  const scope = M.studioId(studioId), person = txt(session?.profileId);
  if (!KNOWN.has(permission)) M.fail("stored_value_permission_invalid");
  const trusted = trustedPermissions(scope, session);
  if (!trusted.has(permission)) M.fail("stored_value_permission_denied");
  const snap = await db.collection("studioMemberships").doc(membershipId(scope, person)).get();
  if (!snap.exists) M.fail("stored_value_permission_denied");
  const member = { id: snap.id, ...snap.data() }, memberStudio = txt(member.studioId || member.studioName).toLowerCase();
  if (txt(member.status || "active") !== "active" || txt(member.personId) !== person || memberStudio !== scope || !permissions(member).has(permission)) M.fail("stored_value_permission_denied");
  return { studioId: scope, personId: person, active: true, roles: Array.isArray(member.roles) ? member.roles.map(txt).filter(Boolean) : [], permissions: [...permissions(member)].filter(value => trusted.has(value)), membershipId: snap.id };
}

module.exports = { KNOWN, membershipId, permissions, trustedPermissions, authorize, authorizeVerifiedStaffLine };
