"use strict";
const crypto=require("node:crypto"),M=require("./model");
const KNOWN=new Set(["stored_value.view","stored_value.issue","stored_value.charge","stored_value.adjust","stored_value.export"]);
const txt=v=>String(v==null?"":v).trim();
function membershipId(personId){return crypto.createHash("sha256").update(`${M.STUDIO_ID}:${txt(personId)}`).digest("hex").slice(0,40);}
function permissions(member={}){const out=new Set([...(member.permissions||[]),...(member.effectivePermissions||[])].map(txt).filter(x=>KNOWN.has(x))),roles=new Set((member.roles||[]).map(x=>txt(x).toLowerCase()));if(roles.has("owner")||roles.has("manager")){KNOWN.forEach(x=>out.add(x));}return out;}
async function authorize(db,personId,permission){if(!KNOWN.has(permission))M.fail("stored_value_permission_invalid");const snap=await db.collection("studioMemberships").doc(membershipId(personId)).get();if(!snap.exists)M.fail("stored_value_permission_denied");const member={id:snap.id,...snap.data()};if(txt(member.status||"active")!=="active"||txt(member.personId)!==txt(personId)||!permissions(member).has(permission))M.fail("stored_value_permission_denied");return{studioId:M.STUDIO_ID,personId:txt(personId),active:true,permissions:[...permissions(member)],membershipId:snap.id};}
module.exports={KNOWN,membershipId,permissions,authorize};
