// Online play for the stand-alone version of Zeta Strike (not on claude.ai).
// It gives the game the same "room" the claude.ai version has, but players connect with a code
// through PeerJS (a free service that only introduces the two browsers; then they talk directly).
//
// One player is the "hub" (the one whose code the others typed). Everyone sends their state to the hub
// and the hub passes everyone's state on to everyone. With nobody connected you are your own hub.
(function () {
  const PREFIX = 'zetastrike-v1-';
  const ALPHA = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const code = () => { let c = ''; for (let i = 0; i < 6; i++) c += ALPHA[Math.floor(Math.random() * ALPHA.length)]; return c; };

  const W = {
    myCode: '', myId: '', peer: null, ready: false, status: 'Connecting...',
    hubConn: null,            // my connection to the hub (when someone else is the hub)
    clients: new Map(),       // as hub: peer id -> connection
    rooms: new Map(),         // room name -> Map(peer id -> presence)   (the hub keeps these)
    views: new Map(),         // room name -> { list, handlers, connHandlers, joined }   (what I see)
    onStatus: null
  };
  const roomName = n => n || 'lobby';
  function view(name) {
    if (!W.views.has(name)) W.views.set(name, { list: Object.freeze([]), handlers: [], connHandlers: [], joined: name === 'lobby', last: new Map() });
    return W.views.get(name);
  }
  // ---------- the hub keeps everyone's presence and sends the lists out ----------
  const dirty = new Set();
  let flushQueued = false;
  function hubSet(room, id, presence) {
    if (!W.rooms.has(room)) W.rooms.set(room, new Map());
    const r = W.rooms.get(room);
    if (presence === null) r.delete(id); else r.set(id, presence);
    dirty.add(room);
    if (!flushQueued) { flushQueued = true; setTimeout(hubFlush, 30); }
  }
  function hubFlush() {
    flushQueued = false;
    for (const room of dirty) {
      const r = W.rooms.get(room) || new Map();
      const list = [...r.entries()].map(([peer, presence]) => ({ peer, presence }));
      const msg = { t: 'peers', room, list };
      deliver(msg);
      for (const [id, c] of W.clients) if (c.open && r.has(id)) { try { c.send(msg); } catch (e) { /* dropped */ } }
    }
    dirty.clear();
  }
  function hubDrop(id) {
    for (const [room, r] of W.rooms) if (r.delete(id)) { dirty.add(room); }
    if (!flushQueued) { flushQueued = true; setTimeout(hubFlush, 30); }
  }
  // ---------- what everyone receives ----------
  function deliver(msg) {
    if (msg.t !== 'peers') return;
    const v = view(msg.room);
    if (!v.joined) return;
    const now = Date.now();
    const list = msg.list.map(e => Object.freeze({ peer: e.peer, by: null, isMe: e.peer === W.myId, sameTab: e.peer === W.myId, kind: 'viewer', guest: false,
      presence: Object.freeze(e.presence || {}), updatedAt: now }));
    const before = v.last, after = new Map();
    const joined = [], updated = [], left = [];
    for (const p of list) {
      const key = JSON.stringify(p.presence);
      after.set(p.peer, key);
      if (!before.has(p.peer)) joined.push(p); else if (before.get(p.peer) !== key) updated.push(p);
    }
    for (const [id] of before) if (!after.has(id)) left.push(Object.freeze({ peer: id, by: null, isMe: false, sameTab: false, kind: 'viewer', guest: false, presence: Object.freeze({}), updatedAt: now }));
    v.last = after;
    v.list = Object.freeze(list);
    if (!joined.length && !updated.length && !left.length) return;
    const change = { peers: v.list, joined, updated, left };
    v.handlers.forEach(h => { try { h(change); } catch (e) { console.error(e); } });
  }
  // ---------- sending my presence ----------
  const mine = new Map(); // room -> my merged presence
  function sendPresence(room) {
    const p = mine.get(room) || {};
    if (W.hubConn && W.hubConn.open) { try { W.hubConn.send({ t: 'p', room, presence: p }); } catch (e) { /* dropped */ } }
    else hubSet(room, W.myId, p);
  }
  function api(name) {
    const room = roomName(name);
    const v = view(room);
    return {
      name: room,
      presence(patch) {
        const cur = Object.assign({}, mine.get(room) || {});
        for (const k in patch) { if (patch[k] === null) delete cur[k]; else cur[k] = patch[k]; }
        if (JSON.stringify(cur).length > 4096) return Promise.reject({ code: 'invalid_argument', message: 'presence too big' });
        mine.set(room, cur);
        sendPresence(room);
        return Promise.resolve();
      },
      peers() { return v.list; },
      onPeers(h) { v.handlers.push(h); setTimeout(() => { if (v.list.length) h({ peers: v.list, joined: v.list, updated: [], left: [] }); }, 0); return () => { v.handlers = v.handlers.filter(x => x !== h); }; },
      emit() { return Promise.resolve(); }, on() { return () => {}; },
      connected() { return W.ready; },
      onConnection(h) { v.connHandlers.push(h); setTimeout(() => h(W.ready), 0); return () => {}; },
      join(n) {
        if (!/^[a-z0-9][a-z0-9_.-]{0,47}$/.test(n)) return Promise.reject({ code: 'invalid_argument' });
        const jv = view(n); jv.joined = true;
        mine.set(n, mine.get(n) || {});
        sendPresence(n);
        if (W.hubConn && W.hubConn.open) { try { W.hubConn.send({ t: 'join', room: n }); } catch (e) { /* dropped */ } }
        return Promise.resolve(api(n));
      },
      leave() {
        v.joined = false; mine.delete(room); v.list = Object.freeze([]); v.last = new Map();
        if (W.hubConn && W.hubConn.open) { try { W.hubConn.send({ t: 'leave', room }); } catch (e) { /* dropped */ } } else hubSet(room, W.myId, null);
        return Promise.resolve();
      }
    };
  }
  function setStatus(s) { W.status = s; if (W.onStatus) W.onStatus(s); }
  // ---------- connections ----------
  function acceptClient(c) {
    c.on('open', () => {
      W.clients.set(c.peer, c);
      // tell the new player about everyone
      for (const [room] of W.rooms) dirty.add(room);
      hubFlush();
    });
    c.on('data', d => {
      if (!d || typeof d !== 'object') return;
      if (d.t === 'p' && typeof d.room === 'string' && d.presence && typeof d.presence === 'object') {
        if (JSON.stringify(d.presence).length <= 4096) hubSet(d.room, c.peer, d.presence);
      } else if (d.t === 'leave' && typeof d.room === 'string') hubSet(d.room, c.peer, null);
    });
    c.on('close', () => { W.clients.delete(c.peer); hubDrop(c.peer); });
    c.on('error', () => { W.clients.delete(c.peer); hubDrop(c.peer); });
  }
  function start() {
    if (typeof Peer === 'undefined') { setStatus('Online play could not load (no internet?).'); return; }
    W.myCode = code();
    W.myId = PREFIX + W.myCode;
    W.peer = new Peer(W.myId);
    W.peer.on('open', () => { W.ready = true; setStatus(''); hubSet('lobby', W.myId, mine.get('lobby') || {}); view('lobby').connHandlers.forEach(h => h(true)); });
    W.peer.on('connection', c => {
      if (W.hubConn) { c.on('open', () => { try { c.send({ t: 'busy' }); } catch (e) { /* ignore */ } setTimeout(() => c.close(), 300); }); return; }
      acceptClient(c);
    });
    W.peer.on('error', e => {
      if (e && e.type === 'unavailable-id') { W.peer.destroy(); start(); return; }
      if (e && e.type === 'peer-unavailable') { setStatus('Nobody has that code right now. Check the code, and that your friend has the game open.'); return; }
      setStatus('Online problem: ' + (e && e.type ? e.type : 'unknown'));
    });
  }
  // join a friend's code: their game becomes the hub for both of us
  W.joinCode = function (c) {
    c = String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (c.length !== 6) { setStatus('A code has 6 letters and numbers.'); return; }
    if (c === W.myCode) { setStatus('That is your own code! Send it to your friend instead.'); return; }
    if (!W.peer || !W.ready) { setStatus('Still connecting, try again in a moment.'); return; }
    W.leaveHub();
    // stop being a hub for anyone else
    for (const [, cl] of W.clients) cl.close();
    W.clients.clear();
    const conn = W.peer.connect(PREFIX + c, { reliable: true });
    setStatus('Connecting to ' + c + '...');
    conn.on('open', () => {
      W.hubConn = conn; W.hubCode = c;
      setStatus('');
      for (const [room] of mine) { sendPresence(room); }
      if (W.onStatus) W.onStatus('');
    });
    conn.on('data', d => { if (d && d.t === 'busy') { setStatus('Your friend is already in someone else\'s group. Ask for that code!'); conn.close(); return; } if (d && d.t === 'peers' && Array.isArray(d.list)) deliver(d); });
    conn.on('close', () => { if (W.hubConn === conn) { W.hubConn = null; W.hubCode = ''; setStatus('Disconnected from your friend.'); becomeOwnHub(); } });
    conn.on('error', () => { setStatus('Could not connect to ' + c + '.'); });
  };
  function becomeOwnHub() {
    W.rooms = new Map();
    for (const [room, p] of mine) hubSet(room, W.myId, p);
  }
  W.leaveHub = function () {
    if (W.hubConn) { const c = W.hubConn; W.hubConn = null; W.hubCode = ''; c.close(); becomeOwnHub(); }
  };
  W.hubCode = '';
  window.ZSWeb = W;
  // the same door the game uses on claude.ai: claude.use('room')
  const lobby = api('lobby');
  window.claude = { use: async n => (n === 'room' ? lobby : null) };
  start();
})();
