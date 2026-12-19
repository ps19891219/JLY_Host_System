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

async function authorize(db, studioId, personId, permission) {
  const scope = M.studioId(studioId), person = txt(personId);
  if (!KNOWN.has(permission)) M.fail("stored_value_permission_invalid");
  const snap = await db.collection("studioMemberships").doc(membershipId(scope, person)).get();
  if (!snap.exists) M.fail("stored_value_permission_denied");
  const member = { id: snap.id, ...snap.data() }, memberStudio = txt(member.studioId || member.studioName).toLowerCase();
  if (txt(member.status || "active") !== "active" || txt(member.personId) !== person || memberStudio !== scope || !permissions(member).has(permission)) M.fail("stored_value_permission_denied");
  return { studioId: scope, personId: person, active: true, roles: Array.isArray(member.roles) ? member.roles.map(txt).filter(Boolean) : [], permissions: [...permissions(member)], membershipId: snap.id };
}

module.exports = { KNOWN, membershipId, permissions, authorize };
