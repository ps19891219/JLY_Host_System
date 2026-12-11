"use strict";
const crypto=require("node:crypto");
const STUDIO_ID="kaiwei-private", PROGRAM_ID="standard-10000", INITIAL_CREDIT=10000;
const CREDIT=new Set(["initial_credit","legacy_opening_balance","topup_credit","purchase_reversal_credit"]);
const DEBIT=new Set(["purchase_debit","topup_refund_debit"]);
function fail(code){const e=new Error(code);e.code=code;throw e;}
function money(v,{positive=false}={}){if(!Number.isSafeInteger(v)||v<0||(positive&&v===0))fail("stored_value_invalid_integer_twd");return v;}
function personKey(id){if(typeof id!=="string"||!id.trim())fail("stored_value_person_required");return crypto.createHash("sha256").update(JSON.stringify(["jly-stored-value-person-key-v1",STUDIO_ID,id.trim()])).digest("hex");}
function lineKey(id){if(typeof id!=="string"||!id.trim())fail("stored_value_line_identity_required");return crypto.createHash("sha256").update(JSON.stringify(["jly-stored-value-line-v1",STUDIO_ID,id.trim()])).digest("hex");}
function memberNumber(v){const n=String(v||"").trim().toUpperCase();if(!/^KW-[A-Z2-9]{6,12}$/.test(n))fail("stored_value_member_number_invalid");return n;}
function generateMemberNumber(seed){const alphabet="ABCDEFGHJKLMNPQRSTUVWXYZ23456789",bytes=typeof seed==="string"&&seed.trim()?crypto.createHash("sha256").update(JSON.stringify(["jly-stored-value-member-number-v1",STUDIO_ID,seed.trim()])).digest():crypto.randomBytes(8);let out="KW-";for(let i=0;i<8;i+=1)out+=alphabet[bytes[i]%alphabet.length];return out;}
function isoDate(v){if(typeof v!=="string"||!/^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(\.\d+)?Z$/.test(v)||!Number.isFinite(Date.parse(v)))fail("stored_value_datetime_invalid");return v;}
function isEffective(c,now){const t=Date.parse(isoDate(now)),a=c&&c.activationScheduledAt?Date.parse(isoDate(c.activationScheduledAt)):NaN;return !!c&&c.studioId===STUDIO_ID&&c.paymentStatus==="payment_confirmed"&&Number.isFinite(a)&&t>=a&&!c.suspendedAt&&!c.closedAt&&!(["suspended","closed"].includes(c.activationStatus));}
function computeBalance(b,type,a){money(b);money(a,{positive:true});const sign=CREDIT.has(type)?1:DEBIT.has(type)?-1:0;if(!sign)fail("stored_value_type_invalid");const n=b+sign*a;if(!Number.isSafeInteger(n))fail("stored_value_overflow");if(n<0)fail("stored_value_insufficient_balance");return n;}
module.exports={STUDIO_ID,PROGRAM_ID,INITIAL_CREDIT,CREDIT,DEBIT,fail,money,personKey,lineKey,memberNumber,generateMemberNumber,isoDate,isEffective,computeBalance};
