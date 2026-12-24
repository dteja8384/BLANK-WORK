const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });

app.use(cors());
app.use(express.json());
const PUBLIC_DIR = path.join(__dirname, 'public');
app.use(express.static(PUBLIC_DIR));
app.use(express.static(__dirname));

function sendAppIndex(req, res) {
  const candidates = [
    path.join(PUBLIC_DIR, 'index.html'),
    path.join(__dirname, 'index.html'),
    path.join(__dirname, 'blankwork_app.html')
  ];
  for (const filePath of candidates) {
    if (fs.existsSync(filePath)) return res.sendFile(filePath);
  }
  res.status(404).send('index.html not found. Make sure public/index.html is uploaded in your repository.');
}
app.get('/', sendAppIndex);

// Normal JSON File Storage (No SQL)
const DATA_DIR = path.join(__dirname, 'data');
const STORE_FILE = path.join(DATA_DIR, 'store.json');
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

function hashPassword(pw) {
  return crypto.createHash('sha256').update('bw_salt_' + pw).digest('hex');
}

function loadStore() {
  try {
    if (fs.existsSync(STORE_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(STORE_FILE, 'utf8'));
      if (parsed && Array.isArray(parsed.users)) return parsed;
    }
  } catch (err) {
    console.error('Store read error:', err.message);
  }
  return { users: [], contacts: [], messages: [], sheet_cells: [], notes: [] };
}

let store = loadStore();
let saveTimer = null;
function saveStore() {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try {
      fs.writeFileSync(STORE_FILE, JSON.stringify(store, null, 2), 'utf8');
    } catch (err) {
      console.error('Store write error:', err.message);
    }
  }, 150);
}

function roomKeyFor(a, b) {
  return [a, b].sort().join('__');
}

function generatePermanentCode(userId, displayName) {
  const cleanId = String(userId || '').trim().toLowerCase();
  const letters = ((String(displayName || cleanId).replace(/[^a-zA-Z]/g, '').toUpperCase()) + 'XX').slice(0, 2);
  // Deterministic hash from user_id so the same user ALWAYS keeps the exact same permanent unique code
  const hashHex = crypto.createHash('sha256').update('bw_perm_code_' + cleanId).digest('hex');
  const num = 1000 + (parseInt(hashHex.slice(0, 8), 16) % 9000);
  return `BW-${num}-${letters}`;
}

function publicUser(u) {
  return { user_id: u.user_id, display_name: u.display_name, unique_code: u.unique_code };
}

// REST API
app.post('/api/signup', (req, res) => {
  const { name, user_id, password } = req.body || {};
  const uid = String(user_id || '').trim().toLowerCase().replace(/\s+/g, '_');
  const displayName = String(name || '').trim();
  const pw = String(password || '');
  if (!uid || !displayName || pw.length < 4) {
    return res.status(400).json({ error: 'Name, User ID, and Password (min 4 chars) are required.' });
  }
  if (store.users.some(u => u.user_id === uid)) {
    return res.status(409).json({ error: `User ID "${uid}" already exists.` });
  }
  const user = {
    user_id: uid,
    password_hash: hashPassword(pw),
    display_name: displayName,
    unique_code: generatePermanentCode(uid, displayName),
    created_at: new Date().toISOString()
  };
  store.users.push(user);
  saveStore();
  res.json({ user: publicUser(user) });
});

app.post('/api/login', (req, res) => {
  const { user_id, password } = req.body || {};
  const uid = String(user_id || '').trim().toLowerCase();
  const pw = String(password || '');
  const user = store.users.find(u => u.user_id === uid && u.password_hash === hashPassword(pw));
  if (!user) return res.status(401).json({ error: 'Invalid User ID or Password.' });
  res.json({ user: publicUser(user) });
});

// Restore remembered session seamlessly (even after free-tier server sleep/restart)
app.post('/api/session', (req, res) => {
  const { user_id, display_name, unique_code, password_hash } = req.body || {};
  const uid = String(user_id || '').trim().toLowerCase();
  if (!uid) return res.status(400).json({ error: 'Invalid session' });
  let user = store.users.find(u => u.user_id === uid);
  if (!user) {
    user = {
      user_id: uid,
      password_hash: password_hash || hashPassword('restored_' + uid),
      display_name: String(display_name || uid).trim(),
      unique_code: unique_code || generatePermanentCode(uid, display_name || uid),
      created_at: new Date().toISOString()
    };
    store.users.push(user);
    saveStore();
  }
  res.json({ user: publicUser(user) });
});

app.get('/api/contacts/:userId', (req, res) => {
  const uid = req.params.userId.toLowerCase();
  const list = store.contacts
    .filter(c => c.owner_id === uid)
    .map(c => {
      const peer = store.users.find(u => u.user_id === c.peer_user_id);
      return peer ? { ...publicUser(peer), role: c.role } : null;
    })
    .filter(Boolean);
  res.json({ contacts: list });
});

app.post('/api/connect', (req, res) => {
  const { user_id, code, role } = req.body || {};
  const uid = String(user_id || '').trim().toLowerCase();
  const normCode = String(code || '').trim().toUpperCase();
  const safeRole = role === 'Guest' ? 'Guest' : 'Friend';

  const me = store.users.find(u => u.user_id === uid);
  const peer = store.users.find(u => u.unique_code.toUpperCase() === normCode);
  if (!me) return res.status(401).json({ error: 'Sign in first.' });
  if (!peer) return res.status(404).json({ error: `Code "${normCode}" not found.` });
  if (peer.user_id === me.user_id) return res.status(400).json({ error: 'Use someone else’s code.' });

  const now = new Date().toISOString();
  const existing = store.contacts.find(c => c.owner_id === me.user_id && c.peer_user_id === peer.user_id);
  if (!existing) {
    store.contacts.push({ owner_id: me.user_id, peer_user_id: peer.user_id, role: safeRole, added_at: now });
    if (!store.contacts.some(c => c.owner_id === peer.user_id && c.peer_user_id === me.user_id)) {
      store.contacts.push({ owner_id: peer.user_id, peer_user_id: me.user_id, role: safeRole, added_at: now });
    }
    saveStore();
  }
  const rk = roomKeyFor(me.user_id, peer.user_id);
  res.json({
    peer: publicUser(peer),
    role: existing ? existing.role : safeRole,
    room_key: rk,
    messages: store.messages.filter(m => m.room_key === rk),
    sheet_cells: store.sheet_cells.filter(c => c.room_key === rk),
    notes: (store.notes.find(n => n.room_key === rk) || {}).content || ''
  });
});

app.get('/api/room/:roomKey', (req, res) => {
  const rk = req.params.roomKey;
  res.json({
    messages: store.messages.filter(m => m.room_key === rk),
    sheet_cells: store.sheet_cells.filter(c => c.room_key === rk),
    notes: (store.notes.find(n => n.room_key === rk) || {}).content || ''
  });
});

// Real-Time Socket.IO (Chat, Open Sheet, Notes, WebRTC Call Signaling)
io.on('connection', socket => {
  socket.on('join_room', ({ room_key }) => {
    if (room_key) socket.join(room_key);
  });

  socket.on('send_message', ({ room_key, sender_id, content, msg_type }) => {
    if (!room_key || !sender_id || !String(content || '').trim()) return;
    const msg = {
      id: Date.now(),
      room_key,
      sender_id,
      content: String(content).trim(),
      msg_type: msg_type || 'text',
      created_at: new Date().toISOString()
    };
    store.messages.push(msg);
    saveStore();
    io.to(room_key).emit('new_message', msg);
  });

  socket.on('sheet_update', ({ room_key, cell_ref, cell_value, updated_by }) => {
    if (!room_key || !cell_ref) return;
    const idx = store.sheet_cells.findIndex(c => c.room_key === room_key && c.cell_ref === cell_ref);
    if (cell_value === '') {
      if (idx >= 0) store.sheet_cells.splice(idx, 1);
    } else if (idx >= 0) {
      store.sheet_cells[idx].cell_value = cell_value;
      store.sheet_cells[idx].updated_at = new Date().toISOString();
    } else {
      store.sheet_cells.push({ room_key, cell_ref, cell_value, updated_by, updated_at: new Date().toISOString() });
    }
    saveStore();
    socket.to(room_key).emit('sheet_updated', { cell_ref, cell_value });
  });

  socket.on('sheet_clear', ({ room_key }) => {
    store.sheet_cells = store.sheet_cells.filter(c => c.room_key !== room_key);
    saveStore();
    io.to(room_key).emit('sheet_cleared');
  });

  socket.on('notes_update', ({ room_key, content }) => {
    const idx = store.notes.findIndex(n => n.room_key === room_key);
    if (idx >= 0) store.notes[idx].content = content;
    else store.notes.push({ room_key, content });
    saveStore();
    socket.to(room_key).emit('notes_updated', { content });
  });

  // Register logged-in user so incoming calls ring from any screen
  socket.on('register_user', ({ user_id }) => {
    if (!user_id) return;
    socket.data.user_id = String(user_id).toLowerCase();
    socket.join('user:' + socket.data.user_id);
  });

  // Real WebRTC Voice & Video Call Signaling
  socket.on('call_invite', ({ to_user_id, from_user, room_key, call_type }) => {
    if (!to_user_id || !from_user) return;
    io.to('user:' + String(to_user_id).toLowerCase()).emit('call_incoming', {
      from_user,
      room_key,
      call_type: call_type === 'video' ? 'video' : 'voice'
    });
  });

  socket.on('call_accept', ({ to_user_id, from_user_id, room_key, call_type }) => {
    if (!to_user_id) return;
    io.to('user:' + String(to_user_id).toLowerCase()).emit('call_accepted', {
      from_user_id,
      room_key,
      call_type
    });
  });

  socket.on('call_decline', ({ to_user_id, from_user_id, room_key }) => {
    if (!to_user_id) return;
    io.to('user:' + String(to_user_id).toLowerCase()).emit('call_declined', {
      from_user_id,
      room_key
    });
  });

  socket.on('call_offer', ({ to_user_id, from_user_id, room_key, sdp, call_type }) => {
    if (!to_user_id || !sdp) return;
    io.to('user:' + String(to_user_id).toLowerCase()).emit('call_offer', {
      from_user_id,
      room_key,
      sdp,
      call_type
    });
  });

  socket.on('call_answer', ({ to_user_id, from_user_id, room_key, sdp }) => {
    if (!to_user_id || !sdp) return;
    io.to('user:' + String(to_user_id).toLowerCase()).emit('call_answer', {
      from_user_id,
      room_key,
      sdp
    });
  });

  socket.on('ice_candidate', ({ to_user_id, room_key, candidate }) => {
    if (!to_user_id || !candidate) return;
    io.to('user:' + String(to_user_id).toLowerCase()).emit('ice_candidate', {
      room_key,
      candidate
    });
  });

  socket.on('call_end', ({ to_user_id, room_key }) => {
    if (to_user_id) io.to('user:' + String(to_user_id).toLowerCase()).emit('call_ended', { room_key });
    if (room_key) socket.to(room_key).emit('call_ended', { room_key });
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`BlankWork Full-Stack running on http://localhost:${PORT}`);
});
