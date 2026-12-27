// High-payout digit bets on all 13 volatility indices: setups chosen on the first recorded day, traded on the next 24 hours.
// Run from a folder with vol/ (older ticks) and new/ (newer ticks), one <symbol>.json each: {pip, rows: [[epoch, price]]}
import fs from 'node:fs'
const A=await import('../../frontend/src/engine/autopilot.js')
const {measure,tickFeatures,CONTRACTS,SETUPS,BOTS,score,plan,ladder,DEFAULTS}=A
const V=fs.readdirSync('new').map(f=>f.slice(0,-5)),P={R_100:[.925,1.38,2.125,3.55],'1HZ100V':[.925,1.38,2.125,3.55],'1HZ10V':[.915,1.37,2.11,3.51],'1HZ50V':[.93,1.39,2.145,3.585],'1HZ75V':[.93,1.39,2.145,3.585]},std=[.955,1.425,2.205,3.715]
const ix={even:0,odd:0,over4:0,under5:0,over5:1,under4:1,over6:2,under3:2,over7:3,under2:3},pay=(s,c)=>(P[s]||std)[ix[c]]
const feat=(dir,s)=>{const d=JSON.parse(fs.readFileSync(`${dir}/${s}.json`)),m=new Map(d.rows),e=[...m.keys()].sort((a,b)=>a-b),n=JSON.parse(fs.readFileSync(`new/${s}.json`)).pip;return tickFeatures(e.map(x=>m.get(x)),n)}
const O={},N={};for(const s of V){O[s]=feat('vol',s);N[s]=feat('new',s)}
const hits=(s,c,su,f)=>{const o=[];for(let i=25;i+1<f.n;i++)if(SETUPS[su][1](f,i))o.push(CONTRACTS[c].win(f,i));return o}
console.log('EVERY INDEX, new day, result per 100 bet: betting every tick | every setup')
for(const s of V){const L=[];for(const g of [['even','odd','over4','under5'],['over5','under4'],['over6','under3'],['over7','under2']]){let r=0,n=0,sr=0,sn=0;for(const c of g)for(const su of CONTRACTS[c].setups){const h=hits(s,c,su,N[s]),w=h.reduce((a,x)=>a+x,0),v=w*(1+pay(s,c))-h.length;if(su==='any'){r+=v;n+=h.length}else{sr+=v;sn+=h.length}}L.push(`${(r/n*100).toFixed(1)} | ${(sr/sn*100).toFixed(1)}`)}console.log(s.padEnd(8),L.join('   '))}
console.log('\nBOTS: 12 best setups from old day on lowest-cut markets, on new day')
const W={}
for(const b of ['high_payout','big_win','jackpot']){const R=V.flatMap(s=>measure(s,'ticks',O[s],BOTS[b].contracts).map(r=>score(r,pay(s,r.contract)))).filter(r=>pay(r.symbol,r.contract)===std[ix[r.contract]]).sort((a,b)=>b.ev-a.ev)
 const T=R.slice(0,12);W[b]=T.map(r=>({pay:r.payout,h:hits(r.symbol,r.contract,r.setup,N[r.symbol])}));let v=0,n=0,w=0,q=0,oldv=0,oldn=0
 T.forEach((r,i)=>{const h=W[b][i].h,k=h.reduce((a,x)=>a+x,0);w+=k;n+=h.length;v+=k*(1+r.payout)-h.length;q+=k*(1+r.payout)**2;oldv+=(r.r[0]+r.r[2])*(1+r.payout)-r.trades;oldn+=r.trades})
 const m=v/n;console.log(b,'old day',(oldv/oldn*100).toFixed(2),'| new day',(m*100).toFixed(2),'+-',(Math.sqrt(q/n-(1+m)**2)/Math.sqrt(n)*100).toFixed(2),'per 100 | win rate',(w/n*100).toFixed(1)+'%','| trades',n,'| setups positive on new',W[b].filter(x=>x.h.reduce((a,y)=>a+y,0)*(1+x.pay)>x.h.length).length+'/12')
 console.log('  best 3:',T.slice(0,3).map((r,i)=>`${r.symbol} ${r.contract} ${r.setup} old ${((r.win_rate*(1+r.payout)-1)*100).toFixed(1)} new ${((W[b][i].h.reduce((a,y)=>a+y,0)/W[b][i].h.length*(1+r.payout)-1)*100).toFixed(1)}`).join('; '))}
const lim={max_stake:500,max_exposure_pct:50,min_stake:.35}
console.log('\nSESSIONS of one round, balance 1000: bot | stake% TP% SL% | staking raises | hit TP | avg result | avg trades | biggest stake')
for(const b of ['high_payout','big_win','jackpot'])for(const [k,tp,sl,st,ms] of [[.2,2,2,'flat',0],[.2,2,2,'martingale',2],[.2,2,4,'martingale',8],[.5,5,5,'martingale',2],[.5,10,5,'flat',0],[1,10,5,'flat',0],[1,20,10,'flat',0]]){
 const c={...DEFAULTS,bot:b,staking:st,max_steps:ms,stake_pct:k,take_profit_pct:tp,stop_loss_pct:sl},p=plan(c,1000,lim);let D=0,H=0,S=0,T=0,big=0
 for(const {pay:py,h} of W[b]){const l=ladder({...c,base_stake:p.base,max_steps:p.steps},py);let i=0;while(D<1e9&&i<h.length){let v=0,z=0,ok=null,i0=i;while(i<h.length){let q=l[z];if(q>p.stop_loss+v){z=0;q=p.base}big=Math.max(big,q);const g=h[i++]?q*py:-q;v+=g;z=g>0||z>=l.length-1?0:z+1;if(v>=p.take_profit){ok=1;break}if(p.stop_loss+v<p.base){ok=0;break}}if(ok==null)break;D++;H+=ok;S+=v;T+=i-i0}}
 console.log(`${b} | ${k}/${tp}/${sl} | ${st} ${p.steps} | ${(H/D*100).toFixed(0)}% | ${(S/D).toFixed(2)} | ${(T/D).toFixed(0)} | ${big.toFixed(2)} | rounds ${D}`)}
