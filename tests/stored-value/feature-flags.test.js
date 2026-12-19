"use strict";
const test=require("node:test"),assert=require("node:assert/strict"),F=require("../../services/stored-value/feature-flags");
test("stored value flags are closed unless explicitly enabled",()=>{assert.equal(F.enabled({}),false);assert.equal(F.mutationsEnabled({STORED_VALUE_ENABLED:"true"}),false);assert.equal(F.mutationsEnabled({STORED_VALUE_ENABLED:"true",STORED_VALUE_MUTATIONS_ENABLED:"true"}),true);});
test("mutation guard fails closed",()=>{assert.throws(()=>F.requireMutations({}),{code:"stored_value_mutations_disabled"});});
test("first release only allows Kaiwei unless an explicit Studio allowlist is configured",()=>{assert.equal(F.requireStudio("kaiwei-private",{}),"kaiwei-private");assert.throws(()=>F.requireStudio("second-studio",{}),{code:"stored_value_studio_disabled"});assert.equal(F.requireStudio("second-studio",{STORED_VALUE_ALLOWED_STUDIOS:"kaiwei-private,second-studio"}),"second-studio");});
