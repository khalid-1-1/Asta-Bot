// Test-only module hooks: stand-ins for npm packages that are not installed in a bare checkout
// (chalk, jsonion, fs-extra, baileys...). Used by pluginWiring.selftest.mjs ONLY.
const make = (code) => `data:text/javascript,${encodeURIComponent(code)}`;
const CHALK = `const h={get:(t,k)=>k==='hex'||k==='bgHex'?(()=>(x)=>String(x)):p,apply:(t,th,a)=>String(a[0]??'')};const p=new Proxy(function(){},h);export default p;`;
const JSONION = `export class db{constructor(f){this.f=f;this.d={jids:[],lids:[],twice:{},ids:[]}}get(k){return this.d[k]}set(k,v){this.d[k]=v}pushToPath(k,v){(this.d[k]??=[]).push(v)}removeFromPath(k,v){this.d[k]=(this.d[k]||[]).filter(x=>x!==v)}}`;
const FSEXTRA = `import fs from 'node:fs';const f={...fs,pathExists:async(p)=>fs.existsSync(p),ensureDir:async(p)=>fs.mkdirSync(p,{recursive:true}),readdir:(p,o)=>fs.promises.readdir(p,o),readJsonSync:(p)=>JSON.parse(fs.readFileSync(p,'utf8')),writeJsonSync:(p,v)=>fs.writeFileSync(p,JSON.stringify(v)),ensureDirSync:(p)=>fs.mkdirSync(p,{recursive:true})};export default f;export const pathExists=f.pathExists,ensureDir=f.ensureDir,readdir=f.readdir;`;
const BAILEYS = `export default {};export const jidDecode=(j)=>({user:String(j).split('@')[0].split(':')[0]});export const DisconnectReason={};export const downloadContentFromMessage=async()=>{};`;
const AXIOS = `export default {get:async()=>{throw new Error('no network in tests')}};`;
const STUBS = { chalk: CHALK, jsonion: JSONION, 'fs-extra': FSEXTRA, '@whiskeysockets/baileys': BAILEYS, axios: AXIOS };
export async function resolve(specifier, context, next) {
  if (STUBS[specifier]) return { url: make(STUBS[specifier]), shortCircuit: true };
  return next(specifier, context);
}
