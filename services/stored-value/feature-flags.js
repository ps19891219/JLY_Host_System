"use strict";
const DEFAULT_STUDIO_ID="kaiwei-private";
function enabled(env=process.env){return env.STORED_VALUE_ENABLED==="true";}
function mutationsEnabled(env=process.env){return enabled(env)&&env.STORED_VALUE_MUTATIONS_ENABLED==="true";}
function testMode(env=process.env){return env.STORED_VALUE_TEST_MODE==="true";}
function requireEnabled(env=process.env){if(!enabled(env))throw Object.assign(new Error("stored_value_disabled"),{code:"stored_value_disabled"});}
function requireMutations(env=process.env){if(!mutationsEnabled(env))throw Object.assign(new Error("stored_value_mutations_disabled"),{code:"stored_value_mutations_disabled"});}
function allowedStudios(env=process.env){const configured=String(env.STORED_VALUE_ALLOWED_STUDIOS||DEFAULT_STUDIO_ID).split(",").map(value=>value.trim().toLowerCase()).filter(Boolean);return new Set(configured);}
function requireStudio(studioId,env=process.env){const scope=String(studioId||"").trim().toLowerCase();if(!allowedStudios(env).has(scope))throw Object.assign(new Error("stored_value_studio_disabled"),{code:"stored_value_studio_disabled"});return scope;}
function requireTesterActor(actor,env=process.env){if(!testMode(env))return actor;const roles=new Set((actor&&actor.roles||[]).map(value=>String(value).trim().toLowerCase()));if(!roles.has("owner"))throw Object.assign(new Error("stored_value_test_access_denied"),{code:"stored_value_test_access_denied"});return actor;}
function requireTesterSession(session, env = process.env) {
  if (!testMode(env)) return;
  const allowedLineId = String(env.STORED_VALUE_TESTER_LINE_USER_ID || "").trim();
  if (!allowedLineId || !session || session.provisional || session.lineUserId !== allowedLineId) {
    throw Object.assign(new Error("stored_value_test_access_denied"), { code: "stored_value_test_access_denied" });
  }
}
module.exports={DEFAULT_STUDIO_ID,enabled,mutationsEnabled,testMode,requireEnabled,requireMutations,allowedStudios,requireStudio,requireTesterActor,requireTesterSession};
