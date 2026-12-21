const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
test('persistence keeps help requests, moderation and private session signing across reload',()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'agent-persist-'));
  const oldDir=process.env.DATA_DIR,oldFlag=process.env.ENABLE_PERSISTENCE;
  try{
    process.env.DATA_DIR=dir;process.env.ENABLE_PERSISTENCE='true';
    delete require.cache[require.resolve('../lib/store')];
    const store=require('../lib/store');
    const secret=store.signingSecret();
    store.saveRooms({rooms:{General:[]},meta:{General:{type:'public'}},pendingHelp:[{userId:'user12345',title:'Question'}],settings:{announcement:'Notice',paused:true},muted:{user12345:1234},uploads:{}});
    const saved=store.loadRooms();
    assert.equal(saved.pendingHelp[0].title,'Question');
    assert.equal(saved.settings.paused,true);
    assert.equal(saved.muted.user12345,1234);
    assert.equal(store.signingSecret(),secret);
    assert.equal(fs.statSync(path.join(dir,'session.key')).mode & 0o777,0o600);
  }finally{
    if(oldDir===undefined)delete process.env.DATA_DIR;else process.env.DATA_DIR=oldDir;
    if(oldFlag===undefined)delete process.env.ENABLE_PERSISTENCE;else process.env.ENABLE_PERSISTENCE=oldFlag;
    fs.rmSync(dir,{recursive:true,force:true});
  }
});
