"use strict";
const test=require("node:test"),assert=require("node:assert/strict"),Access=require("../../services/stored-value/access");
test("owner and manager receive explicit stored value permissions",()=>{for(const role of ["owner","manager"]){const p=Access.permissions({roles:[role]});assert.equal(p.has("stored_value.charge"),true);assert.equal(p.has("stored_value.adjust"),true);}});
test("staff receives only explicitly assigned stored value permissions",()=>{const p=Access.permissions({roles:["staff"],permissions:["stored_value.view"]});assert.deepEqual([...p],["stored_value.view"]);});
test("unknown permissions are discarded",()=>{assert.equal(Access.permissions({permissions:["stored_value.root"]}).size,0);});
test("membership documents are scoped by Studio",()=>{assert.notEqual(Access.membershipId("kaiwei-private","person-a"),Access.membershipId("second-studio","person-a"));});
