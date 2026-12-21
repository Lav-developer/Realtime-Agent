const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { io } = require('socket.io-client');
const { start } = require('../server');

const HOST_CODE = process.env.HOST_CODE || 'test-host-secret';
process.env.HOST_CODE = HOST_CODE;
process.env.ENABLE_PERSISTENCE = '0';

let runtime;
let port;
let seq = 0;

function uid(prefix) {
  seq += 1;
  return `${prefix}_${String(seq).padStart(6, '0')}xx`;
}

function connect(name, extra = {}) {
  return new Promise((resolve, reject) => {
    const socket = io(`http://127.0.0.1:${port}`, { transports: ['websocket'], reconnection: false });
    const bag = { socket, events: [], messages: [], typing: [], rooms: [], errors: [], presence: [], session: null, workspace: null, invites: [] };
    const timer = setTimeout(() => reject(new Error(`timeout connecting ${name}`)), 4000);
    socket.on('connect_error', reject);
    socket.on('error-message', (e) => bag.errors.push(e.message));
    socket.on('message', (m) => bag.messages.push(m));
    socket.on('typing', (t) => bag.typing.push(t));
    socket.on('room-joined', (r) => bag.rooms.push(r.room));
    socket.on('presence', (p) => bag.presence.push(p));
    socket.on('session', (s) => { bag.session = s; });
    socket.on('workspace', (w) => { bag.workspace = w; });
    socket.on('dm-invite', (invite) => bag.invites.push(invite));
    socket.on('joined', (user) => {
      bag.user = user;
      clearTimeout(timer);
      resolve(bag);
    });
    socket.on('connect', () => {
      socket.emit('join', { id: extra.id || uid(name.toLowerCase()), name, color: '#3b82f6', room: extra.room || 'General', hostCode: extra.hostCode, sessionToken: extra.sessionToken, hostToken: extra.hostToken });
    });
  });
}

function waitFor(fn, ms = 2000) {
  const startAt = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      try {
        const val = fn();
        if (val) return resolve(val);
      } catch {}
      if (Date.now() - startAt > ms) return reject(new Error('waitFor timeout'));
      setTimeout(tick, 30);
    };
    tick();
  });
}

before(async () => {
  process.env.HOST_CODE = HOST_CODE;
  process.env.ENABLE_PERSISTENCE = '0';
  runtime = await start({ port: 0, host: '127.0.0.1' });
  port = runtime.port;
});

after(async () => {
  if (runtime) await runtime.close();
});

test('health endpoint is live', async () => {
  const res = await fetch(`http://127.0.0.1:${port}/api/health`);
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.ok, true);
  assert.equal(body.live, true);
});

test('two users exchange a public message', async () => {
  const a = await connect('Ada');
  const b = await connect('Byron');
  a.socket.emit('message', { text: 'hello lobby', room: 'General' });
  await waitFor(() => b.messages.find((m) => m.text === 'hello lobby'));
  assert.equal(a.user.role, 'user');
  a.socket.close();
  b.socket.close();
});

test('only General exists until a host creates a room', async () => {
  const guest = await connect('OnlyGen');
  const names = [...runtime.internals.roomsMeta.keys()].filter((n) => (runtime.internals.roomsMeta.get(n) || {}).type !== 'dm');
  assert.deepEqual(names, ['General']);
  guest.socket.emit('join-room', 'Coding');
  await waitFor(() => guest.errors.includes('Room not found'));
  guest.socket.close();
});

test('typing is room-scoped', async () => {
  const host = await connect('TyHost', { hostCode: HOST_CODE });
  host.socket.emit('create-room', { name: 'Coding' });
  await waitFor(() => host.rooms.includes('Coding'));
  const a = await connect('TyA');
  const b = await connect('TyB');
  const c = await connect('TyC');
  c.socket.emit('join-room', 'Coding');
  await waitFor(() => c.rooms.includes('Coding'));
  a.socket.emit('typing');
  await waitFor(() => b.typing.some((t) => t.room === 'General'));
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(c.typing.some((t) => t.room === 'General'), false);
  host.socket.close();
  a.socket.close();
  b.socket.close();
  c.socket.close();
});

test('public rooms stay isolated', async () => {
  const host = await connect('IsoHost', { hostCode: HOST_CODE });
  host.socket.emit('create-room', { name: 'Focus' });
  await waitFor(() => host.rooms.includes('Focus'));
  const a = await connect('IsoA');
  const b = await connect('IsoB');
  a.socket.emit('join-room', 'Focus');
  await waitFor(() => a.rooms.includes('Focus'));
  a.socket.emit('message', { text: 'only focus', room: 'Focus' });
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(b.messages.some((m) => m.text === 'only focus' && m.room === 'General'), false);
  host.socket.close();
  a.socket.close();
  b.socket.close();
});

test('DM is only received by participants', async () => {
  const a = await connect('DmA');
  const b = await connect('DmB');
  const eve = await connect('Eve');
  a.socket.emit('create-dm', b.user.id);
  await waitFor(() => a.rooms.some((r) => String(r).startsWith('dm-')));
  const dm = a.rooms.find((r) => String(r).startsWith('dm-'));
  a.socket.emit('message', { text: 'secret', room: dm });
  await waitFor(() => b.messages.some((m) => m.text === 'secret'));
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(eve.messages.some((m) => m.text === 'secret'), false);
  a.socket.close();
  b.socket.close();
  eve.socket.close();
});

test('unauthorized user cannot join a DM', async () => {
  const a = await connect('PrivA');
  const b = await connect('PrivB');
  a.socket.emit('create-dm', b.user.id);
  await waitFor(() => a.rooms.some((r) => String(r).startsWith('dm-')));
  const dm = a.rooms.find((r) => String(r).startsWith('dm-'));
  const eve = await connect('Sneak', { room: dm });
  assert.equal(eve.rooms.includes('General'), true);
  assert.equal(eve.rooms.includes(dm), false);
  eve.socket.emit('join-room', dm);
  await waitFor(() => eve.errors.includes('Room not found'));
  a.socket.close();
  b.socket.close();
  eve.socket.close();
});

test('help DM has private membership, supports long IDs, and survives reconnect', async () => {
  // Earlier tests intentionally use a reconnect grace period; start with no host.
  await new Promise((resolve) => setTimeout(resolve, 3700));
  // The shared test server retains a short reconnect grace window. Clear stale
  // test-only presence entries before establishing this exact host/user pair.
  runtime.internals.online.clear();
  // Server UUIDs create a 77-character DM name, which must never be truncated
  // by the public-channel sanitizer on join-room.
  const hostId = `host_${'h'.repeat(55)}`;
  const userId = `user_${'u'.repeat(55)}`;
  const host = await connect('HelpHost', { id: hostId, hostCode: HOST_CODE });
  assert.equal(host.user.role, 'host');
  const user = await connect('HelpUser', { id: userId });
  user.socket.emit('request-help', { title: 'Cannot build', category: 'Coding', description: 'A private detail' });
  const dm = await waitFor(() => [...runtime.internals.roomsMeta.entries()]
    .find(([name, meta]) => meta.help && meta.members.includes(host.user.id) && meta.members.includes(user.user.id))?.[0], 4000);
  assert.ok(dm.length > 40);
  assert.deepEqual(runtime.internals.roomsMeta.get(dm).members.sort(), [host.user.id, user.user.id].sort());
  await waitFor(() => host.workspace?.dms.some((d) => d.room === dm));
  host.socket.emit('join-room', dm);
  await waitFor(() => host.rooms.includes(dm));
  user.socket.emit('join-room', dm);
  await waitFor(() => user.rooms.includes(dm));
  host.socket.emit('message', { room: dm, text: 'I can help.' });
  await waitFor(() => user.messages.some((m) => m.room === dm && m.text === 'I can help.'));

  const outsider = await connect('HelpOutsider');
  outsider.socket.emit('join-room', dm);
  await waitFor(() => outsider.errors.includes('Room not found'));
  assert.equal(outsider.rooms.includes(dm), false);

  host.socket.close();
  const reconnectedHost = await connect('HelpHost', { id: hostId, sessionToken: host.user.sessionToken, hostToken: host.user.hostToken, room: dm });
  await waitFor(() => reconnectedHost.rooms.includes(dm));
  reconnectedHost.socket.emit('message', { room: dm, text: 'Still private.' });
  await waitFor(() => user.messages.some((m) => m.text === 'Still private.'));
  user.socket.close();
  outsider.socket.close();
  reconnectedHost.socket.close();
});

test('help request is queued while host is offline and becomes an actionable DM', async () => {
  // Disconnect grace is intentional for reconnects; wait for it to expire so no
  // host from the preceding test can service this request.
  await new Promise((resolve) => setTimeout(resolve, 3700));
  runtime.internals.online.clear();
  const user = await connect('QueuedUser');
  user.socket.emit('request-help', { title: 'Weekend question', category: 'General' });
  await waitFor(() => runtime.internals.pendingHelp.some((item) => item.userId === user.user.id));
  assert.equal([...runtime.internals.roomsMeta.values()].some((meta) => meta.help && meta.members.includes(user.user.id)), false);
  const host = await connect('QueuedHost', { hostCode: HOST_CODE });
  const dm = await waitFor(() => [...runtime.internals.roomsMeta.entries()]
    .find(([name, meta]) => meta.help && meta.members.includes(user.user.id) && meta.members.includes(host.user.id))?.[0]);
  await waitFor(() => host.workspace?.dms.some((d) => d.room === dm));
  host.socket.emit('join-room', dm);
  await waitFor(() => host.rooms.includes(dm));
  user.socket.close();
  host.socket.close();
});

test('reconnect restores the session', async () => {
  const host = await connect('ReHost', { hostCode: HOST_CODE });
  host.socket.emit('create-room', { name: 'Career' });
  await waitFor(() => host.rooms.includes('Career'));
  const id = uid('recon');
  const first = await connect('Rejoin', { id });
  first.socket.emit('join-room', 'Career');
  await waitFor(() => first.rooms.includes('Career'));
  first.socket.close();
  const second = await connect('Rejoin', { id, sessionToken: first.user.sessionToken, room: 'Career' });
  assert.equal(second.user.id, first.user.id);
  assert.ok(second.rooms.includes('Career') || second.user.room === 'Career');
  host.socket.close();
  second.socket.close();
});

test('presence updates on join', async () => {
  const a = await connect('PresA');
  const b = await connect('PresB');
  await waitFor(() => a.presence.some((p) => p.type === 'join' && p.user.name === 'PresB'));
  a.socket.close();
  b.socket.close();
});

test('reactions update the message', async () => {
  const a = await connect('ReactA');
  const b = await connect('ReactB');
  a.socket.emit('message', { text: 'react me', room: 'General' });
  const msg = await waitFor(() => b.messages.find((m) => m.text === 'react me'));
  return new Promise((resolve, reject) => {
    b.socket.on('reaction', (payload) => {
      try {
        assert.ok(payload.reactions['👍']);
        a.socket.close();
        b.socket.close();
        resolve();
      } catch (e) { reject(e); }
    });
    b.socket.emit('reaction', { messageId: msg.id, emoji: '👍' });
    setTimeout(() => reject(new Error('no reaction')), 2000);
  });
});

test('only the author can edit; host can delete others', async () => {
  const host = await connect('Hosty', { hostCode: HOST_CODE });
  const a = await connect('Author');
  const b = await connect('Other');
  assert.equal(host.user.role, 'host');
  a.socket.emit('message', { text: 'original', room: 'General' });
  const msg = await waitFor(() => b.messages.find((m) => m.text === 'original'));
  b.socket.emit('edit-message', { messageId: msg.id, text: 'hacked' });
  await new Promise((r) => setTimeout(r, 80));
  a.socket.emit('edit-message', { messageId: msg.id, text: 'fixed' });
  await waitFor(() => b.messages.some((m) => m.id === msg.id) && runtime.internals.messages.get(msg.id).text === 'fixed');
  host.socket.emit('delete-message', { messageId: msg.id });
  await waitFor(() => runtime.internals.messages.get(msg.id).deleted);
  host.socket.close();
  a.socket.close();
  b.socket.close();
});

test('guest cannot delete another user’s message', async () => {
  const a = await connect('OwnerA');
  const b = await connect('GuestB');
  a.socket.emit('message', { text: 'do not delete', room: 'General' });
  const msg = await waitFor(() => b.messages.find((m) => m.text === 'do not delete'));
  b.socket.emit('delete-message', { messageId: msg.id });
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(!!runtime.internals.messages.get(msg.id).deleted, false);
  await waitFor(() => b.errors.includes('Only the host can delete other people’s messages'));
  a.socket.close();
  b.socket.close();
});

test('guests cannot create rooms; host can', async () => {
  const guest = await connect('Guest');
  guest.socket.emit('create-room', { name: 'SecretLab' });
  await waitFor(() => guest.errors.includes('Only the host can create rooms'));
  const host = await connect('Maker', { hostCode: HOST_CODE });
  host.socket.emit('create-room', { name: 'OfficeHours' });
  await waitFor(() => host.rooms.includes('OfficeHours'));
  guest.socket.close();
  host.socket.close();
});

test('upload allow-list rejects bad types', async () => {
  const guest = await connect('Uploader');
  const headers = { Authorization: 'Bearer ' + guest.user.sessionToken };
  const fd = new FormData();
  fd.append('file', new Blob([Buffer.from('MZ')], { type: 'application/x-msdownload' }), 'x.exe');
  const res = await fetch(`http://127.0.0.1:${port}/upload`, { method: 'POST', body: fd, headers });
  assert.equal(res.status, 400);
  const ok = new FormData();
  ok.append('file', new Blob(['hello'], { type: 'text/plain' }), 'note.txt');
  const res2 = await fetch(`http://127.0.0.1:${port}/upload`, { method: 'POST', body: ok, headers });
  assert.equal(res2.status, 200);
  guest.socket.close();
});

test('leave removes the user immediately so they can join again', async () => {
  const a = await connect('Leaver');
  const b = await connect('Watcher');
  a.socket.emit('leave');
  await waitFor(() => b.presence.some((p) => p.type === 'leave' && p.user.name === 'Leaver'));
  const health = await fetch(`http://127.0.0.1:${port}/api/health`).then((r) => r.json());
  assert.ok(health.users >= 1);
  a.socket.emit('join', { sessionToken: a.user.sessionToken, name: 'Leaver', color: '#3b82f6', room: 'General' });
  await waitFor(() => b.presence.filter((p) => p.type === 'join' && p.user.name === 'Leaver').length >= 1);
  a.socket.close();
  b.socket.close();
});

test('message rate limit kicks in', async () => {
  const a = await connect('Spam');
  for (let i = 0; i < 24; i++) a.socket.emit('message', { text: `n${i}`, room: 'General' });
  await waitFor(() => a.errors.some((e) => /too quickly/i.test(e)));
  a.socket.close();
});

function ack(socket, event, data) {
  return new Promise((resolve,reject) => socket.timeout(3000).emit(event, data, (err,result) => err ? reject(err) : resolve(result)));
}

test('wrong host code is rejected, not silently logged in as a guest', async () => {
  const socket = io(`http://127.0.0.1:${port}`, { transports: ['websocket'], reconnection: false });
  try {
    await new Promise(r => socket.once('connect',r));
    const result = await ack(socket,'join',{name:'Wrong pin',hostCode:'invalid-test-code'});
    assert.equal(result.ok,false);
    assert.match(result.error,/Access code/);
    assert.equal(runtime.internals.online.has('Wrong pin'),false);
    const guest = await ack(socket,'join',{name:'Guest after rejection'});
    assert.equal(guest.ok,true);
  } finally { socket.close(); }
});

test('public device ids cannot impersonate guests or hosts; valid credentials restore host', async () => {
  const host = await connect('ProtectedHost',{hostCode:HOST_CODE});
  const attacker = await connect('Impersonator',{id:host.user.id});
  try {
    assert.notEqual(attacker.user.id,host.user.id);
    assert.equal(attacker.user.role,'user');
    const guest = await connect('SameDeviceGuest',{sessionToken:host.user.sessionToken});
    try { assert.equal(guest.user.id,host.user.id); assert.equal(guest.user.role,'user'); }
    finally { guest.socket.close(); }
    const resumed = await connect('ProtectedHost',{sessionToken:host.user.sessionToken,hostToken:host.user.hostToken});
    try { assert.equal(resumed.user.role,'host'); assert.equal(resumed.user.id,host.user.id); }
    finally { resumed.socket.close(); }
  } finally { host.socket.close(); attacker.socket.close(); }
});

test('acknowledged retries cannot create duplicate messages', async () => {
  const guest = await connect('ReliableSender');
  try {
    const payload = {room:'General',text:'idempotent-chat',clientId:'retry-message-123'};
    const a = await ack(guest.socket,'message',payload);
    const b = await ack(guest.socket,'message',payload);
    assert.equal(a.ok,true);
    assert.equal(b.messageId,a.messageId);
    assert.equal(b.duplicate,true);
    assert.equal(runtime.internals.rooms.get('General').filter(m=>m.id===a.messageId).length,1);
  } finally {guest.socket.close();}
});

test('host controls are enforced server-side and history is access-controlled', async () => {
  const host = await connect('Moderator',{hostCode:HOST_CODE});
  const guest = await connect('ModeratedGuest');
  try {
    assert.equal((await ack(guest.socket,'host-action',{action:'pause',enabled:true})).ok,false);
    assert.equal((await ack(host.socket,'host-action',{action:'announcement',text:'Live workshop'})).ok,true);
    await waitFor(()=>guest.session?.announcement==='Live workshop');
    host.socket.emit('create-room',{name:'ModerationLab'});
    await waitFor(()=>host.rooms.includes('ModerationLab'));
    assert.equal((await ack(host.socket,'host-action',{action:'lock',room:'ModerationLab',enabled:true})).ok,true);
    assert.equal((await ack(guest.socket,'message',{room:'ModerationLab',text:'blocked'})).ok,false);
    assert.equal((await ack(host.socket,'host-action',{action:'lock',room:'ModerationLab',enabled:false})).ok,true);
    const sent=await ack(guest.socket,'message',{room:'ModerationLab',text:'pin this'});
    assert.equal(sent.ok,true);
    assert.equal((await ack(host.socket,'host-action',{action:'pin',room:'ModerationLab',messageId:sent.messageId})).ok,true);
    const history=await ack(guest.socket,'history',{room:'ModerationLab'});
    assert.equal(history.ok,true);
    assert.ok(history.messages.some(m=>m.id===sent.messageId));
    assert.equal((await ack(host.socket,'host-action',{action:'mute',userId:guest.user.id,enabled:true})).ok,true);
    assert.equal((await ack(guest.socket,'message',{room:'General',text:'muted'})).ok,false);
    assert.equal((await ack(host.socket,'host-action',{action:'mute',userId:guest.user.id,enabled:false})).ok,true);
    assert.equal((await ack(host.socket,'host-action',{action:'pause',enabled:true})).ok,true);
    assert.equal((await ack(guest.socket,'message',{room:'General',text:'paused'})).ok,false);
    assert.equal((await ack(host.socket,'host-action',{action:'pause',enabled:false})).ok,true);
  } finally {host.socket.close();guest.socket.close();}
});

test('private attachment requires authenticated room membership', async () => {
  const a=await connect('UploadOwner'), b=await connect('UploadPeer'), outsider=await connect('UploadOutsider');
  try {
    const base=`http://127.0.0.1:${port}`, headers={Authorization:'Bearer '+a.user.sessionToken};
    const fd=new FormData();fd.append('file',new Blob(['private attachment'],{type:'text/plain'}),'private.txt');
    assert.equal((await fetch(base+'/upload',{method:'POST',body:fd})).status,401);
    const uploaded=await fetch(base+'/upload',{method:'POST',body:fd,headers});
    assert.equal(uploaded.status,200);
    const file=await uploaded.json();
    a.socket.emit('create-dm',b.user.id);
    const room=await waitFor(()=>a.rooms.find(r=>r.startsWith('dm-')));
    assert.equal((await ack(a.socket,'message',{room,attachments:[file]})).ok,true);
    const download=await fetch(base+file.url,{headers:{Authorization:'Bearer '+b.user.sessionToken}});
    assert.equal(download.status,200);
    assert.equal(await download.text(),'private attachment');
    assert.equal((await fetch(base+file.url)).status,404);
    assert.equal((await fetch(base+file.url,{headers:{Authorization:'Bearer '+outsider.user.sessionToken}})).status,404);
    assert.equal((await ack(outsider.socket,'history',{room})).ok,false);
    assert.equal((await ack(outsider.socket,'message',{room:'General',attachments:[file]})).ok,false);
    const forged=new FormData();forged.append('file',new Blob(['not a png'],{type:'image/png'}),'forged.png');
    assert.equal((await fetch(base+'/upload',{method:'POST',body:forged,headers})).status,400);
  } finally {a.socket.close();b.socket.close();outsider.socket.close();}
});

test('null or malformed realtime events do not crash the server', async () => {
  const guest=await connect('Malformed');
  try {
    for (const event of ['delete-message','edit-message','reaction','history','host-action']) guest.socket.emit(event,null);
    const res=await ack(guest.socket,'message',{room:'General',text:'still alive'});
    assert.equal(res.ok,true);
  } finally {guest.socket.close();}
});
