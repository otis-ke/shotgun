// RULES FIXED BEFORE RESULTS. Choose on oldest 60%: after-cost z >= 2. Test once on newest 40%:
// pass = profit after cost AND one-sided z >= Bonferroni level (5% / finalists). Entry at bar close, exit h bars later, no overlap.
import fs from 'node:fs'
const src=process.argv[2],M={}
if(src==='deriv'){for(const f of fs.readdirSync('fx'))M[f.slice(0,-5)]=JSON.parse(fs.readFileSync('fx/'+f)).map(r=>[r[0]/3600,r[4]])}
else{const [h,...L]=fs.readFileSync('ecb/eurofxref-hist.csv','utf8').trim().split(/\r?\n/).map(l=>l.split(','));L.reverse()
 for(const c of ['USD','JPY','GBP','CHF','AUD','CAD','NZD','SEK','NOK']){const k=h.indexOf(c),u=h.indexOf('USD')
  M['EUR'+c]=L.map((r,i)=>[i,+r[k]]).filter(x=>x[1]>0);if(c!=='USD')M['USD'+c]=L.map((r,i)=>[i,+r[k]/+r[u]]).filter(x=>x[1]>0)}}
const cost=s=>s==='cryBTCUSD'?.00034:s==='cryETHUSD'?.00066:.0001 // crypto: quoted by Deriv. Others: ASSUMED, on the kind side
const holds=src==='deriv'?[1,4,24]:[1,5,20]
const mom=n=>(p,i)=>i<n?0:Math.sign(p[i]-p[i-n]),neg=f=>(...a)=>-f(...a)
const ma=(a,b)=>(p,i)=>{if(i<b)return 0;let x=0,y=0;for(let j=0;j<b;j++){y+=p[i-j];if(j<a)x+=p[i-j]}return Math.sign(x/a-y/b)}
const brk=n=>(p,i)=>{if(i<n)return 0;let hi=-1/0,lo=1/0;for(let j=1;j<=n;j++){hi=Math.max(hi,p[i-j]);lo=Math.min(lo,p[i-j])}return p[i]>hi?1:p[i]<lo?-1:0}
const rsi=(p,i)=>{if(i<14)return 0;let u=0,d=0;for(let j=0;j<14;j++){const x=p[i-j]-p[i-j-1];x>0?u+=x:d-=x}const r=100*u/(u+d||1);return r<30?1:r>70?-1:0}
const Z={};for(const n of [1,5,20,120]){Z['follow'+n]=mom(n);Z['fade'+n]=neg(mom(n))}
for(const [a,b] of [[5,20],[20,100]])Z[`ma${a}/${b}`]=ma(a,b)
for(const n of [20,120]){Z['breakout'+n]=brk(n);Z['fadebreak'+n]=neg(brk(n))}
Z.rsi=rsi;Z.long=()=>1;Z.short=()=>-1
const st=a=>{const n=a.length;if(n<30)return{n,m:0,z:0};const m=a.reduce((x,y)=>x+y,0)/n,v=a.reduce((x,y)=>x+(y-m)**2,0)/(n-1);return{n,m,z:m/Math.sqrt(v/n)}}
const R=[],T0={};let trades=0
const cut=(()=>{const t=Object.values(M).flatMap(r=>[r[0][0],r.at(-1)[0]]);const a=Math.min(...t),b=Math.max(...t);return a+(b-a)*.6})()
function add(s,name,h,o,n){const A=st(o.map(x=>x[0])),B=st(n.map(x=>x[0]));if(A.n<30||B.n<30)return;R.push({s,name,h,A,B,w:[o,n].map(q=>q.filter(x=>x[1]).length/q.length)})}
const rules=Object.entries(Z).flatMap(([k,f])=>holds.map(h=>[k,f,h]));if(src==='deriv')for(let q=0;q<24;q++)for(const d of [1,-1])rules.push([`hour${q}${d>0?'up':'down'}`,(p,i,t)=>t%24===q?d:0,1])
for(const [k,f,h] of rules){const O=new Map(),N=new Map()
 for(const [s,r] of Object.entries(M)){const p=r.map(x=>x[1]),o=[],n=[]
  for(let i=0;i+h<p.length;i++){const t=r[i][0];if(t%h)continue;if(t<=cut&&r[i+h][0]>cut)continue;const g=f(p,i,t);if(!g)continue
   const raw=g*(p[i+h]/p[i]-1),x=raw-cost(s);trades++;(t<=cut?o:n).push([x,raw>0]);const Q=t<=cut?O:N;if(!Q.has(t))Q.set(t,[]);Q.get(t).push([x,raw>0])}
  add(s,k,h,o,n)}
 const av=Q=>[...Q.values()].map(a=>[a.reduce((x,y)=>x+y[0],0)/a.length,a.filter(y=>y[1]).length*2>a.length]);add('ALL',k,h,av(O),av(N))}
const cdf=z=>{const t=1/(1+.2316419*Math.abs(z)),d=.3989423*Math.exp(-z*z/2)*t*(.3193815+t*(-.3565638+t*(1.781478+t*(-1.821256+t*1.330274))));return z>0?1-d:d}
const F=R.filter(r=>r.A.z>=2).sort((a,b)=>b.A.z-a.A.z),pas=F.filter(r=>r.B.m>0&&1-cdf(r.B.z)<.05/F.length)
const sh=r=>`${r.s} ${r.name} hold${r.h} | old ${(r.A.m*1e4).toFixed(2)}bp z${r.A.z.toFixed(1)} win${(r.w[0]*100).toFixed(1)}% | new ${(r.B.m*1e4).toFixed(2)}bp z${r.B.z.toFixed(1)} win${(r.w[1]*100).toFixed(1)}% n${r.B.n}`
console.log(src,'markets',Object.keys(M).length,'setups',R.length,'trades',trades,'| finalists',F.length,'| profitable on newer',F.filter(r=>r.B.m>0).length,'| PASS',pas.length)
console.log(pas.map(sh).join('\n'));console.log('top finalists:\n'+F.slice(0,12).map(sh).join('\n'))
const w=R.filter(r=>r.s!=='ALL'&&r.B.n>=100).sort((a,b)=>b.w[1]-a.w[1]);console.log('highest newer win rates (hindsight):\n'+w.slice(0,3).map(sh).join('\n'))
console.log('finalists: newer win rate max '+(100*Math.max(...F.map(r=>r.w[1]))).toFixed(1)+'%')
