import { SIGN_IN_STORAGE } from "@earendil-works/pi-roam/v1";
import { PATH, PREFERENCES_PATH } from "./contract.ts";

export function turnstilePage(nonce: string, passkeys: boolean): string {
	if (!/^[A-Za-z0-9+/_-]+=*$/.test(nonce)) throw new Error("Invalid nonce");
	return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><title>Turnstile · Sign in to Pi Roam</title>
<link rel="stylesheet" href="/tokens.css"><style nonce="${nonce}">
:root{color-scheme:light dark;--paper:#fff;--ink:#202124;--line:#777;--accent:#345ca8}
@media(prefers-color-scheme:dark){:root{--paper:#191a1c;--ink:#f4f4f5;--line:#95969b;--accent:#a9c5ff}}
*{box-sizing:border-box}body{margin:0;min-height:100vh;min-height:100svh;display:grid;place-items:center;padding:1rem;background:var(--semantic-color-background-canvas,var(--paper));color:var(--semantic-color-text-primary,var(--ink));font:1rem/1.5 system-ui,sans-serif}
main{width:min(100%,20rem)}h1{font-size:1.25rem;line-height:1.2;margin:0 0 .7rem}label{display:block;margin-bottom:.3rem}input,button{font:inherit;color:inherit}input,.primary{width:100%;border-radius:.5rem;padding:.65rem .85rem}input{background:transparent;border:1px solid var(--line);margin-bottom:.75rem}.primary{background:var(--semantic-color-text-primary,var(--ink));color:var(--semantic-color-background-canvas,var(--paper));border:0;font-weight:600}button{cursor:pointer}button:disabled{opacity:.6;cursor:default}.link{display:block;text-decoration:underline;text-underline-offset:.2em;background:none;border:0;padding:.5rem 0}.link[hidden],[hidden]{display:none}:focus-visible{outline:2px solid var(--accent);outline-offset:3px}#status{margin:.65rem 0}#status:empty{display:none}.otp-row{display:grid;grid-template-columns:minmax(0,1fr) max-content;gap:.45rem;margin-top:.65rem}.otp-row input{margin:0;font:500 1.1rem/1.3 ui-monospace,monospace;letter-spacing:.18em}.otp-row .primary{width:auto}.code-hint{margin:0;color:var(--semantic-color-text-secondary,var(--ink));font-size:.875rem}.code-actions{display:flex;flex-wrap:wrap;gap:.25rem .75rem;margin-top:.4rem}.code-actions button{font-size:.875rem}
</style></head><body><main><h1 id="title">Sign in to Pi Roam</h1>
<section id="keys"><button class="primary" id="key">Use a passkey</button><button class="link" id="instead">Use a code instead</button></section>
<form id="accounts" autocomplete="off" hidden><label for="account">Account</label><input id="account" type="text" spellcheck="false" autocapitalize="none" autocomplete="off" maxlength="64" required><button class="primary">Continue</button></form>
<form id="codes" hidden><p class="code-hint">Use the six digits from your authenticator app.</p><div class="otp-row"><input id="code" type="text" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" placeholder="··· ···" aria-label="Six-digit code" required><button class="primary">Verify</button></div></form>
<div class="code-actions"><button class="link" id="change" hidden>Change account</button><button class="link" id="back" hidden>Use a passkey</button></div>
<p id="status" role="status" aria-live="polite"></p><noscript>Enable JavaScript to sign in.</noscript></main>
<script nonce="${nonce}">
'use strict';
const $=id=>document.getElementById(id), K=window.PublicKeyCredential;
const policy=document.permissionsPolicy || document.featurePolicy;
let capable=${passkeys}&&!!(isSecureContext && K && navigator.credentials && navigator.credentials.get && window.AbortController);
if(policy && policy.allowsFeature && (!policy.features || policy.features().includes('publickey-credentials-get')) && !policy.allowsFeature('publickey-credentials-get')) capable=false;
let generation=0, controller, attempt, selectedLabel;
function begin(){generation++;if(controller)controller.abort();controller=window.AbortController?new AbortController():null;attempt=null;$('status').textContent='';return generation}
function show(view){$('title').textContent=view==='codes'?'Enter your code':view==='accounts'?'Enter your sign-in name':'Sign in to Pi Roam';for(const id of ['keys','accounts','codes'])$(id).hidden=id!==view;
 $('change').hidden=view!=='codes'||selectedLabel===undefined;$('back').hidden=view==='keys'||!capable;
 $('account').value='';$('code').value='';if(view==='accounts')$('account').focus();if(view==='codes'){$('codes').querySelector('button').disabled=false;$('code').focus()}}
// With the page's no-referrer policy, Firefox and WebKit send Origin: null on these POSTs.
// Override it for this same-origin request only. Never send the current URL's query or fragment.
const providerPath=${JSON.stringify(PATH)};
async function post(route,body){const r=await fetch(providerPath+route,{method:'POST',mode:'same-origin',credentials:'same-origin',redirect:'error',referrerPolicy:'same-origin',referrer:location.origin+providerPath,cache:'no-store',signal:controller?controller.signal:undefined,headers:{'Content-Type':'application/json','X-Pi-Turnstile':'1'},body:JSON.stringify(body)});if(!r.ok)throw Error();return r.json()}
function done(result,fromCode){if(typeof result.token!=='string'||!result.token)throw Error();localStorage.setItem(${JSON.stringify(SIGN_IN_STORAGE)},result.token);location.replace(fromCode && capable?${JSON.stringify(PREFERENCES_PATH)}:'/')}
function bytes(s){return Uint8Array.from(atob(s.replace(/-/g,'+').replace(/_/g,'/')),c=>c.charCodeAt(0))}
function b64(b){return btoa(Array.from(new Uint8Array(b),n=>String.fromCharCode(n)).join('')).replace(/\\+/g,'-').replace(/\\//g,'_').replace(/=+$/,'')}
function options(o){if(K.parseRequestOptionsFromJSON)return K.parseRequestOptionsFromJSON(o);o.challenge=bytes(o.challenge);for(const d of o.allowCredentials||[])d.id=bytes(d.id);return o}
function assertion(c){if(c.toJSON)return c.toJSON();const r=c.response;return {id:c.id,rawId:b64(c.rawId),type:c.type,authenticatorAttachment:c.authenticatorAttachment,clientExtensionResults:c.getClientExtensionResults(),response:{authenticatorData:b64(r.authenticatorData),clientDataJSON:b64(r.clientDataJSON),signature:b64(r.signature),userHandle:r.userHandle?b64(r.userHandle):null}}}
const failure='Could not sign in. Try again.';
async function passkey(conditional){const g=begin();show('keys');$('key').disabled=!conditional;
 try{if(conditional && (!K.isConditionalMediationAvailable || !await K.isConditionalMediationAvailable()))return;if(g!==generation)return;
 const s=await post('passkey/start',{});if(g!==generation)return;
 const request={publicKey:options(s.options),signal:controller.signal};if(conditional)request.mediation='conditional';
 let c;try{c=await navigator.credentials.get(request)}catch(e){if(g!==generation)return;if(e.name==='NotSupportedError' && !conditional){capable=false;return startCode()}throw e}
 if(g!==generation)return;const result=await post('passkey/verify',{attempt:s.attempt,response:assertion(c)});if(g===generation)done(result,false)
 }catch{if(!conditional&&g===generation)$('status').textContent='Could not use a passkey. Try again or use a code.'}finally{if(g===generation)$('key').disabled=false}}
async function startCode(label){selectedLabel=label;const g=begin();show(label===undefined?'keys':'accounts');$('key').hidden=!capable;$('key').disabled=false;$('instead').disabled=true;$('accounts').querySelector('button').disabled=true;
 try{const s=await post('code/start',label===undefined?{}:{label});if(g!==generation)return;
 if(s.needsAccount===true){show('accounts');return}if(typeof s.attempt!=='string'||!s.attempt)throw Error();attempt=s.attempt;show('codes')
 }catch{if(g===generation){$('status').textContent=failure;if(label!==undefined)$('account').focus()}}finally{if(g===generation){$('instead').disabled=false;$('accounts').querySelector('button').disabled=false}}}
$('key').onclick=$('back').onclick=()=>{ $('instead').disabled=false;passkey(false) };
$('instead').onclick=()=>startCode();$('change').onclick=()=>{selectedLabel=undefined;begin();show('accounts');$('accounts').querySelector('button').disabled=false};
$('accounts').onsubmit=e=>{e.preventDefault();const label=$('account').value;$('account').value='';startCode(label)};
$('code').onpaste=e=>{const text=e.clipboardData?.getData('text');if(text===undefined)return;const field=$('code'),start=field.selectionStart??0,end=field.selectionEnd??start;e.preventDefault();field.value=(field.value.slice(0,start)+text+field.value.slice(end)).replace(/[^0-9]/g,'').slice(0,6);};
$('codes').onsubmit=async e=>{e.preventDefault();if(!attempt)return;const a=attempt,code=$('code').value,g=begin();$('code').value='';const button=$('codes').querySelector('button');button.disabled=true;
 try{const r=await post('code/verify',{attempt:a,code});if(g===generation)done(r,true)}catch{if(g===generation){await startCode(selectedLabel);if(generation===g+1)$('status').textContent=failure}}finally{if(g===generation)button.disabled=false}};
window.addEventListener('pagehide',()=>{selectedLabel=undefined;begin();$('account').value='';$('code').value=''});window.addEventListener('pageshow',e=>{if(e.persisted)location.reload()});
if(capable)passkey(true);else startCode();
</script></body></html>`;
}
