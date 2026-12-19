"use strict";
const DEFAULT_STUDIO_ID="kaiwei-private";
function enabled(env=process.env){return env.STORED_VALUE_ENABLED==="true";}
function mutationsEnabled(env=process.env){return enabled(env)&&env.STORED_VALUE_MUTATIONS_ENABLED==="true";}
function requireEnabled(env=process.env){if(!enabled(env))throw Object.assign(new Error("stored_value_disabled"),{code:"stored_value_disabled"});}
function requireMutations(env=process.env){if(!mutationsEnabled(env))throw Object.assign(new Error("stored_value_mutations_disabled"),{code:"stored_value_mutations_disabled"});}
function allowedStudios(env=process.env){const configured=String(env.STORED_VALUE_ALLOWED_STUDIOS||DEFAULT_STUDIO_ID).split(",").map(value=>value.trim().toLowerCase()).filter(Boolean);return new Set(configured);}
function requireStudio(studioId,env=process.env){const scope=String(studioId||"").trim().toLowerCase();if(!allowedStudios(env).has(scope))throw Object.assign(new Error("stored_value_studio_disabled"),{code:"stored_value_studio_disabled"});return scope;}
module.exports={DEFAULT_STUDIO_ID,enabled,mutationsEnabled,requireEnabled,requireMutations,allowedStudios,requireStudio};
