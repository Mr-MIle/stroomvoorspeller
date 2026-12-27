// Opent elke pagina in een echte (onzichtbare) Chrome en meldt scriptfouten, ontbrekende bestanden en
// tekst als "NaN" of "undefined". Gebruik: node scripts/paginacontrole.mjs [alle|kern] [datum en tijd]
// Met een datum doet de pagina alsof het dat moment is, bijvoorbeeld 2027-01-01T09:00:00+01:00.
import fs from 'fs';import path from 'path';import http from 'http';import {spawn} from 'child_process';
import os from 'os';import {fileURLToPath} from 'url';
const welk=process.argv[2]||'kern',nep=process.argv[3]||new Date().toISOString(),poort=+process.env.POORT||8790;const P=path.join(path.dirname(fileURLToPath(import.meta.url)),'..','public');const T={'.html':'text/html;charset=utf-8','.js':'text/javascript','.css':'text/css','.json':'application/json','.svg':'image/svg+xml','.woff2':'font/woff2','.xml':'text/xml'};
http.createServer((q,r)=>{const u=decodeURIComponent(q.url.split('?')[0]);if(u.startsWith('/api')||u.startsWith('/_vercel')){r.statusCode=204;return r.end()}let f=path.join(P,u);for(const k of [f,f+'.html',path.join(f,'index.html')])if(fs.existsSync(k)&&fs.statSync(k).isFile()){r.setHeader('content-type',T[path.extname(k)]||'application/octet-stream');return r.end(fs.readFileSync(k))}r.statusCode=404;r.end('x')}).listen(+poort,'127.0.0.1');
const lijst=(d,b='')=>fs.readdirSync(d,{withFileTypes:true}).flatMap(e=>e.isDirectory()?lijst(path.join(d,e.name),b+'/'+e.name):e.name.endsWith('.html')?[(b+'/'+e.name).replace(/index\.html$/,'').replace(/\.html$/,'')]:[]);
let pag=lijst(P).filter(x=>!/^\/(uit|beheer|404)/.test(x));const hist=pag.filter(x=>x.startsWith('/historisch/'));pag=pag.filter(x=>!x.startsWith('/historisch/')).concat(hist.filter(x=>/202[67]/.test(x)));
if(welk==='kern')pag=pag.filter(x=>!x.startsWith('/kennisbank/')&&!x.startsWith('/historisch/'));
const ch=[process.env.CHROME||'','/usr/bin/google-chrome','C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(fs.existsSync);const dp=+poort+1000;
if(!ch){console.log('Chrome niet gevonden; zet CHROME op het pad.');process.exit(2)}const prof=fs.mkdtempSync(path.join(os.tmpdir(),'paginacontrole-'));
const c=spawn(ch,['--headless=new','--disable-gpu','--no-first-run','--lang=nl',`--remote-debugging-port=${dp}`,'--no-sandbox',`--user-data-dir=${prof}`,'about:blank'],{stdio:'ignore'});
const w=ms=>new Promise(r=>setTimeout(r,ms));let ver;for(let i=0;i<300&&!ver;i++){await w(200);ver=await fetch(`http://127.0.0.1:${dp}/json/version`).then(r=>r.json()).catch(()=>0)}
if(!ver){console.log('Chrome startte niet binnen een minuut; de pagina\'s zijn niet bekeken.');c.kill();process.exit(2)}
const klok=`(()=>{const R=Date,v=new R('${nep}').getTime()-R.now();class D extends R{constructor(...a){a.length?super(...a):super(R.now()+v)}static now(){return R.now()+v}}window.Date=D;try{delete Navigator.prototype.serviceWorker}catch(e){}})()`;
const uit={};
async function werk(){const t=await fetch(`http://127.0.0.1:${dp}/json/new?about:blank`,{method:'PUT'}).then(r=>r.json());const ws=new WebSocket(t.webSocketDebuggerUrl);await new Promise(r=>ws.onopen=r);let id=0;const wacht={};let fout=[],laad;ws.onmessage=e=>{const m=JSON.parse(e.data);if(m.id)wacht[m.id]?.(m.result);else if(m.method==='Runtime.exceptionThrown')fout.push('EXC '+(m.params.exceptionDetails.exception?.description||m.params.exceptionDetails.text).slice(0,250));else if(m.method==='Runtime.consoleAPICalled'&&m.params.type==='error')fout.push('CON '+m.params.args.map(a=>a.value||a.description).join(' ').slice(0,200));else if(m.method==='Network.responseReceived'&&m.params.response.status>=400)fout.push(m.params.response.status+' '+m.params.response.url);else if(m.method==='Page.loadEventFired')laad?.()};
const s=(method,params={})=>new Promise(r=>{wacht[++id]=r;ws.send(JSON.stringify({id,method,params}))});
await Promise.all([s('Page.enable'),s('Runtime.enable'),s('Network.enable'),s('Emulation.setTimezoneOverride',{timezoneId:'Europe/Amsterdam'}),s('Network.setBlockedURLs',{urls:['*cloudflareinsights*','*googletagmanager*']}),s('Page.addScriptToEvaluateOnNewDocument',{source:klok}),s('Emulation.setDeviceMetricsOverride',{width:1200,height:900,deviceScaleFactor:1,mobile:false})]);
while(pag.length){const p=pag.shift();fout=[];const l=new Promise(r=>laad=r);await s('Page.navigate',{url:`http://127.0.0.1:${poort}${p||'/'}`});await Promise.race([l,w(10000)]);await w(p.startsWith('/kennisbank/')||p.startsWith('/historisch/')?350:1500);
const r=await s('Runtime.evaluate',{returnByValue:true,expression:'document.body.innerText'});const tx=r?.result?.value||'';uit[p]={fout:[...new Set(fout)],tekst:tx};}
ws.close()}
await Promise.all(Array.from({length:4},werk));c.kill();
let mis=0;for(const [p,x] of Object.entries(uit)){const v=x.tekst.match(/.{0,50}\b(NaN|undefined|Invalid Date|null ct|Infinity)\b.{0,40}/g);if(x.fout.length||v||x.tekst.length<200){mis++;console.log((p||'/')+': '+[...x.fout.slice(0,3),...(v||[]).slice(0,3),x.tekst.length<200?'bijna geen tekst':''].filter(Boolean).join(' | '))}}
const al=uit['/auto-laden']?.tekst||'';if(!/Begin (meteen|vandaag|morgen|vannacht|nu)|goedkoopste kwartieren/i.test(al)&&!/niet nodig|nog geen prijzen/.test(al)){mis++;console.log('/auto-laden: geen advies in beeld')}
console.log(Object.keys(uit).length+" pagina's bekeken, "+mis+' met een fout');process.exit(mis?1:0);
