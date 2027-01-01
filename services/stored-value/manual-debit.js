"use strict";

const { randomBytes, scrypt, timingSafeEqual } = require("node:crypto");
const { promisify } = require("node:util");
const M = require("./model");
const derive = promisify(scrypt);

function settingsPath(studioId) {
  return "storedValuePrograms/" + M.auditKey("manual-debit", studioId, "settings");
}

async function configure(db, { studioId, enabled, password, actor, now }) {
  if (typeof enabled !== "boolean" || (password && (typeof password !== "string" || password.length < 8 || password.length > 128))) {
    M.fail("stored_value_manual_password_invalid");
  }
  const salt = password ? randomBytes(16).toString("hex") : null;
  const digest = salt ? (await derive(password, salt, 32)).toString("hex") : null;
  return db.transact(async tx => {
    const path = settingsPath(studioId);
    const programKey = "storedValuePrograms/" + studioId;
    const [current, program] = await Promise.all([tx.get(path), tx.get(programKey)]);
    if (program?.studioId !== studioId) M.fail("stored_value_program_invalid");
    const next = { ...(current || {}), studioId, enabled, updatedAt: now, updatedBy: actor.personId,
      ...(salt ? { salt, digest } : {}) };
    if (enabled && !next.digest) M.fail("stored_value_manual_password_invalid");
    tx.set(path, next);
    tx.set(programKey, { ...program, manualDebitEnabled: enabled });
    return { enabled };
  });
}

async function verify(tx, studioId, password) {
  const settings = await tx.get(settingsPath(studioId));
  if (settings?.studioId !== studioId || !settings.enabled || typeof password !== "string" ||
      password.length < 8 || password.length > 128) M.fail("stored_value_manual_access_denied");
  const digest = await derive(password, settings.salt, 32);
  const expected = Buffer.from(settings.digest, "hex");
  if (digest.length !== expected.length || !timingSafeEqual(digest, expected)) M.fail("stored_value_manual_access_denied");
}

module.exports = { settingsPath, configure, verify };
