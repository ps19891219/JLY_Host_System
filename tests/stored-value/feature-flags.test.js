"use strict";
const test=require("node:test"),assert=require("node:assert/strict"),F=require("../../services/stored-value/feature-flags");
test("stored value flags are closed unless explicitly enabled",()=>{assert.equal(F.enabled({}),false);assert.equal(F.mutationsEnabled({STORED_VALUE_ENABLED:"true"}),false);assert.equal(F.mutationsEnabled({STORED_VALUE_ENABLED:"true",STORED_VALUE_MUTATIONS_ENABLED:"true"}),true);});
test("mutation guard fails closed",()=>{assert.throws(()=>F.requireMutations({}),{code:"stored_value_mutations_disabled"});});
