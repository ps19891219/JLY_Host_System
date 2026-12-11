"use strict";
function enabled(env=process.env){return env.STORED_VALUE_ENABLED==="true";}
function mutationsEnabled(env=process.env){return enabled(env)&&env.STORED_VALUE_MUTATIONS_ENABLED==="true";}
function requireEnabled(env=process.env){if(!enabled(env))throw Object.assign(new Error("stored_value_disabled"),{code:"stored_value_disabled"});}
function requireMutations(env=process.env){if(!mutationsEnabled(env))throw Object.assign(new Error("stored_value_mutations_disabled"),{code:"stored_value_mutations_disabled"});}
module.exports={enabled,mutationsEnabled,requireEnabled,requireMutations};
