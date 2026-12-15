const fs = require('fs');
const mongoose = require('mongoose');
const env = fs.readFileSync('.env','utf8');
const uri = (env.match(/^MONGO_URI=(.*)$/m)||[])[1];
(async () => {
  if(!uri){console.log('NO MONGO_URI');return;}
  const host=(/@([^/?]+)/.exec(uri)||[])[1];
  console.log('cluster host:', host);
  try{
    await mongoose.connect(uri,{dbName:'Travelmate',serverSelectionTimeoutMS:15000});
    const db=mongoose.connection.db;
    console.log('db:', db.databaseName);
    const rides=db.collection('rides');
    console.log('TOTAL rides:', await rides.countDocuments({}));
    const now=new Date(); const todayStr=now.toISOString().slice(0,10);
    console.log('rides with date>=today:', await rides.countDocuments({date:{$gte:todayStr}}));
    console.log('status breakdown:');
    const byStatus=await rides.aggregate([{$group:{_id:'$status',n:{$sum:1}}}]).toArray();
    byStatus.forEach(s=>console.log('   ', JSON.stringify(s._id), s.n));
    const recent=await rides.find({}).sort({createdAt:-1}).limit(6).toArray();
    console.log('newest rides:');
    recent.forEach(r=>console.log('   ', String(r._id).slice(-6),'|',(r.from||'').slice(0,20),'->',(r.to||'').slice(0,20),'| date',r.date,'| status',r.status,'| fare',r.farePerSeat,'| created',r.createdAt&&r.createdAt.toISOString&&r.createdAt.toISOString().slice(0,16)));
  }catch(e){console.log('CONNECT ERROR:', e.message);}
  finally{await mongoose.disconnect().catch(()=>{});}
})();
