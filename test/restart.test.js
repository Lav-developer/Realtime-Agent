const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const {io}=require('socket.io-client');

test('host code rotation invalidates host grant but preserves device identity and queued help across restart',async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'agent-restart-'));
  process.env.DATA_DIR=dir;
  process.env.ENABLE_PERSISTENCE='true';
  process.env.HOST_CODE='first-test-code';
  delete process.env.SESSION_SECRET;
  const {start}=require('../server');
  const sockets=[];
  let runtime;
  const boot=()=>start({port:0,host:'127.0.0.1',uploadsDir:path.join(dir,'uploads')});
  function join(payload){
    return new Promise((resolve,reject)=>{
      const socket=io(`http://127.0.0.1:${runtime.port}`,{transports:['websocket'],reconnection:false});
      sockets.push(socket);
      const timeout=setTimeout(()=>reject(Error('join timeout')),3000);
      socket.once('connect',()=>socket.emit('join',payload));
      socket.once('joined',user=>{clearTimeout(timeout);resolve({socket,user});});
      socket.once('connect_error',err=>{clearTimeout(timeout);reject(err);});
    });
  }
  const ack=(socket,event,payload)=>new Promise((resolve,reject)=>socket.timeout(3000).emit(event,payload,(err,result)=>err?reject(err):resolve(result)));
  try{
    runtime=await boot();
    const host=await join({name:'Original host',hostCode:'first-test-code'});
    const guest=await join({name:'Returning guest'});
    // Persist a normal room message and the host grant, then disconnect host.
    await ack(guest.socket,'message',{room:'General',text:'saved before restart'});
    host.socket.close();
    const queued=await ack(guest.socket,'request-help',{title:'queued before restart'});
    assert.equal(queued.queued,true);
    guest.socket.close();
    await runtime.close();
    process.env.HOST_CODE='rotated-test-code';
    runtime=await boot();
    assert.equal(runtime.internals.pendingHelp.length,1);
    assert.ok(runtime.internals.rooms.get('General').some(m=>m.text==='saved before restart'));
    const oldGrant=await join({name:'Original host',sessionToken:host.user.sessionToken,hostToken:host.user.hostToken});
    assert.equal(oldGrant.user.role,'user');
    assert.equal(oldGrant.user.id,host.user.id);
    oldGrant.socket.close();
    const newGrant=await join({name:'Original host',sessionToken:host.user.sessionToken,hostCode:'rotated-test-code'});
    assert.equal(newGrant.user.role,'host');
    assert.equal(newGrant.user.id,host.user.id);
    const returnedGuest=await join({name:'Returning guest',sessionToken:guest.user.sessionToken});
    assert.equal(returnedGuest.user.id,guest.user.id);
    assert.ok([...runtime.internals.roomsMeta.values()].some(m=>m.help && m.members.includes(guest.user.id)));
  }finally{
    sockets.forEach(s=>s.close());
    if(runtime) await runtime.close();
    fs.rmSync(dir,{recursive:true,force:true});
  }
});
