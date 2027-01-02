"use strict";

const M = require("./model");

const WINDOW_MS = 15 * 60 * 1000;
const MAX_ATTEMPTS = 10;

async function consumeClaimAttempt(db, { studioId, lineUserId, now }) {
  if (!db || typeof db.runTransaction !== "function") M.fail("stored_value_firestore_required");
  const scope = M.studioId(studioId);
  M.isoDate(now); const key = M.lineKey(scope, lineUserId), currentTime = Date.parse(now), ref = db.collection("storedValueClaimAttempts").doc(key);
  return db.runTransaction(async tx => {
    const snap = await tx.get(ref), previous = snap.exists ? snap.data() || {} : {}, started = Date.parse(previous.windowStartedAt || "");
    const sameWindow = Number.isFinite(started) && currentTime - started >= 0 && currentTime - started < WINDOW_MS;
    const count = sameWindow ? Number(previous.count || 0) + 1 : 1;
    if (count > MAX_ATTEMPTS) M.fail("stored_value_claim_rate_limited");
    if (previous.studioId && previous.studioId !== scope) M.fail("stored_value_scope_invalid");
    tx.set(ref, { studioId: scope, lineKey: key, windowStartedAt: sameWindow ? previous.windowStartedAt : now, count, updatedAt: now });
    return { remaining: MAX_ATTEMPTS - count };
  });
}

module.exports = { WINDOW_MS, MAX_ATTEMPTS, consumeClaimAttempt };
