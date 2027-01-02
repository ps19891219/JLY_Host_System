"use strict";
const DEFAULT_STUDIO_ID="kaiwei-private";
function enabled(env=process.env){return env.STORED_VALUE_ENABLED==="true"&&(env.VERCEL_ENV!=="preview"||testMode(env));}
function mutationsEnabled(env=process.env){return enabled(env)&&env.STORED_VALUE_MUTATIONS_ENABLED==="true";}
function testMode(env=process.env){return env.STORED_VALUE_TEST_MODE==="true";}
function requireEnabled(env=process.env){if(!enabled(env))throw Object.assign(new Error("stored_value_disabled"),{code:"stored_value_disabled"});}
function requireMutations(env=process.env){if(!mutationsEnabled(env))throw Object.assign(new Error("stored_value_mutations_disabled"),{code:"stored_value_mutations_disabled"});}
function allowedStudios(env=process.env){const configured=String(env.STORED_VALUE_ALLOWED_STUDIOS||DEFAULT_STUDIO_ID).split(",").map(value=>value.trim().toLowerCase()).filter(Boolean);return new Set(configured);}
function requireStudio(studioId,env=process.env){const scope=String(studioId||"").trim().toLowerCase();if(!allowedStudios(env).has(scope))throw Object.assign(new Error("stored_value_studio_disabled"),{code:"stored_value_studio_disabled"});return scope;}
function requireTesterActor(actor, env = process.env) {
  if (!testMode(env)) return actor;
  // Each caller first verifies the pinned LINE session and obtains this actor
  // from Access.authorize, which intersects explicit grants and membership.
  if (actor?.studioId !== DEFAULT_STUDIO_ID || actor.active !== true || !actor.permissions?.includes("stored_value.view")) {
    throw Object.assign(new Error("stored_value_test_access_denied"), { code: "stored_value_test_access_denied" });
  }
  return actor;
}
function requireTesterSession(session, env = process.env, staffStudioId) {
  if (!testMode(env)) return;
  const allowedLineId = String(env.STORED_VALUE_TESTER_LINE_USER_ID || "").trim();
  const staffLineId = staffStudioId === DEFAULT_STUDIO_ID ? String(env.STORED_VALUE_TEST_STAFF_LINE_USER_ID || "").trim() : "";
  if (!session?.lineUserId || session.provisional || ![allowedLineId, staffLineId].includes(session.lineUserId)) {
    throw Object.assign(new Error("stored_value_test_access_denied"), { code: "stored_value_test_access_denied" });
  }
}
function advancedEnabled(env = process.env) {
  return testMode(env) || env.STORED_VALUE_ADVANCED_ENABLED === "true";
}
function requireAdvanced(env = process.env) {
  if (!advancedEnabled(env)) throw Object.assign(new Error("stored_value_advanced_disabled"), { code: "stored_value_advanced_disabled" });
}
function staffNotificationsEnabled(lineUserId, env = process.env) {
  if (testMode(env)) return true;
  const recipient = String(env.STORED_VALUE_STAFF_NOTIFICATION_LINE_USER_ID || "").trim();
  return Boolean(recipient && lineUserId === recipient);
}
module.exports={DEFAULT_STUDIO_ID,enabled,mutationsEnabled,testMode,requireEnabled,requireMutations,allowedStudios,requireStudio,requireTesterActor,requireTesterSession,advancedEnabled,requireAdvanced,staffNotificationsEnabled};
