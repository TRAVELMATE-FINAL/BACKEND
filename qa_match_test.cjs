const axios = require('axios');
const _geo = new Map();
async function geocodeChennaiPlace(name){
  const k=String(name||'').trim().toLowerCase(); if(!k) return null; if(_geo.has(k)) return _geo.get(k);
  try{ const r=await axios.get('https://nominatim.openstreetmap.org/search',{params:{q:`${name}, Chennai, Tamil Nadu, India`,format:'json',limit:1,countrycodes:'in'},headers:{'User-Agent':'Vooggly/1.0 (test)'},timeout:8000});
    const h=Array.isArray(r.data)&&r.data[0]; const lat=h?Number(h.lat):null, lon=h?Number(h.lon):null;
    const v=(Number.isFinite(lat)&&Number.isFinite(lon))?{lat,lon}:null; _geo.set(k,v); return v;
  }catch(e){ return 'ERR:'+e.code; }
}
const num=v=>Number.isFinite(Number(v))?Number(v):null;
const normStopKey=s=>String(s||'').toLowerCase().replace(/[^a-z0-9]/g,'');
const hav=(a,b,c,d)=>{const R=6371,tr=x=>x*Math.PI/180,dla=tr(c-a),dlo=tr(d-b);const h=Math.sin(dla/2)**2+Math.cos(tr(a))*Math.cos(tr(c))*Math.sin(dlo/2)**2;return 2*R*Math.asin(Math.min(1,Math.sqrt(h)));};
const RAD=6;
function matchScore(rName,rLat,rLon,bs){const a=normStopKey(rName),b=bs.key;let s=0;
  if(a&&b){if(a===b)s=3;else if(a.length>=3&&b.length>=3&&(a.includes(b)||b.includes(a)))s=2;}
  if(s<1){const rl=num(rLat),rn=num(rLon);if(rl!=null&&rn!=null&&bs.lat!=null&&bs.lon!=null&&hav(rl,rn,bs.lat,bs.lon)<=RAD)s=1;}return s;}
function bestIdx(nm,la,lo,seq,lo2,hi){let best={idx:-1,score:0};for(let i=lo2;i<=hi;i++){const s=matchScore(nm,la,lo,seq[i]);if(s>best.score)best={idx:i,score:s};}return best;}

(async()=>{
  const stops=['THAMBARAM','PERUNGALATHUR','VANDALUR','MEDAVAKKAM','SHOLINGANALLUR','OMR'];
  const busSeq=[];
  for(const n of stops){ const g=await geocodeChennaiPlace(n); busSeq.push({name:n,key:normStopKey(n),lat:g&&g.lat,lon:g&&g.lon}); }
  console.log('Geocoded bus stops:'); busSeq.forEach(s=>console.log('  ',s.name,'->',s.lat,s.lon));
  // Real posted rides (coords from live API)
  const rides=[
    {from:'Tambaram, Chennai, Tamil Nadu',to:'IT CORRIDOR...OMR...Thoraipakkam',fromLat:12.9249308,fromLon:80.1000026,toLat:12.9494854,toLon:80.2404066},
    {from:'Chromepet, Tambaram, Tamil Nadu',to:'IT CORRIDOR...OMR...',fromLat:12.951611,fromLon:80.1461663,toLat:12.9494854,toLon:80.2404066},
  ];
  for(const r of rides){
    const rSeq=[{name:r.from,lat:r.fromLat,lon:r.fromLon},{name:r.to,lat:r.toLat,lon:r.toLon}];
    let fi=-1,fri=-1;
    for(let i=0;i<rSeq.length-1;i++){const m=bestIdx(rSeq[i].name,rSeq[i].lat,rSeq[i].lon,busSeq,0,busSeq.length-2);if(m.idx>=0){fi=m.idx;fri=i;break;}}
    let ti=-1; if(fi>=0){for(let j=rSeq.length-1;j>fri;j--){const m=bestIdx(rSeq[j].name,rSeq[j].lat,rSeq[j].lon,busSeq,fi+1,busSeq.length-1);if(m.idx>=0){ti=m.idx;break;}}}
    const matched=(fi>=0&&ti>fi);
    console.log(`\nRide ${r.from.slice(0,12)} -> OMR : fromIdx=${fi}(${busSeq[fi]?.name}) toIdx=${ti}(${busSeq[ti]?.name}) => ${matched?'MATCH ✓':'NO MATCH ✗'}`);
  }
})();
