"use strict";
const test=require("node:test"),assert=require("node:assert/strict"),fs=require("node:fs"),path=require("node:path");
const root=path.join(__dirname,"../.."),read=file=>fs.readFileSync(path.join(root,file),"utf8");
const sourceFiles=[...fs.readdirSync(path.join(root,"services/stored-value")).filter(file=>file.endsWith(".js")).map(file=>`services/stored-value/${file}`),"server-handlers/stored-value-admin.js","server-handlers/stored-value-admin-action.js","server-handlers/stored-value-member.js"];
function protectedCollections(){return new Set([...read("firestore.rules").matchAll(/'(storedValue[A-Za-z]+)'/g)].map(match=>match[1]));}
test("firebase deploy source points to the reviewed stored-value rules candidate",()=>{const config=JSON.parse(read("firebase.json"));assert.equal(config.firestore.rules,"firestore.rules");assert.match(read("firebase.stored-value-emulator.json"),/"rules": "firestore\.rules"/);});
test("every stored-value collection referenced by runtime is protected by rules",()=>{const runtime=new Set();for(const file of sourceFiles){for(const match of read(file).matchAll(/["'](storedValue[A-Z][A-Za-z]+)["']/g))runtime.add(match[1]);}const protectedSet=protectedCollections(),missing=[...runtime].filter(name=>!protectedSet.has(name)).sort();assert.deepEqual(missing,[]);});
test("rules explicitly reserve future prepared views and notification outbox",()=>{const names=protectedCollections();for(const name of ["storedValueClaimSearchViews","storedValueNotificationOutbox"])assert.equal(names.has(name),true);});
