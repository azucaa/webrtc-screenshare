const express = require('express');
const http = require('http');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { WebSocketServer, WebSocket } = require('ws');

const app = express();
const server = http.createServer(app);
const wss = new WebSocketServer({ server });

const PORT = process.env.PORT || 3000;
const VOICE_RECONNECT_GRACE_MS = 45000;

app.use(express.static(path.join(__dirname, 'public'), {
  setHeaders: (res) => {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  }
}));

// Simple API to get network IPs
app.get('/api/info', (req, res) => {
  res.json({
    localIp: getLocalIp(),
    port: PORT,
  });
});

// WebRTC ICE server config (supports optional TURN credentials via Render env vars)
app.get('/api/rtc-config', (req, res) => {
  const iceServers = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun2.l.google.com:19302' },
    { urls: 'stun:stun.cloudflare.com:3478' }
  ];

  const turnUrlsRaw = (process.env.TURN_URLS || '').trim();
  const turnUsername = (process.env.TURN_USERNAME || '').trim();
  const turnCredential = (process.env.TURN_CREDENTIAL || '').trim();

  if (turnUrlsRaw) {
    const urls = turnUrlsRaw.split(',').map(u => u.trim()).filter(Boolean);
    if (urls.length > 0) {
      const turnServer = { urls };
      if (turnUsername) turnServer.username = turnUsername;
      if (turnCredential) turnServer.credential = turnCredential;
      iceServers.push(turnServer);
    }
  }

  res.json({
    iceServers,
    hasTurn: Boolean(turnUrlsRaw)
  });
});

// Room state:
//   Screen room: roomId -> { mode: 'screen', hostWs, viewers: Map<viewerId, viewerWs>, createdAt }
//   Voice room : roomId -> { mode: 'voice', participants: Map<peerId, { ws, name, muted, deafened, joinedAt }>, createdAt }
const rooms = new Map();

function generateRoomId() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let id = '';
  for (let i = 0; i < 6; i++) {
    id += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return id;
}

function generateUniqueRoomId() {
  let id = generateRoomId();
  while (rooms.has(id)) {
    id = generateRoomId();
  }
  return id;
}

function sanitizeDisplayName(rawName, peerId) {
  if (typeof rawName !== 'string') {
    return `Peserta ${peerId.slice(-4).toUpperCase()}`;
  }
  const cleaned = rawName.replace(/\s+/g, ' ').trim().slice(0, 24);
  return cleaned || `Peserta ${peerId.slice(-4).toUpperCase()}`;
}

function serializeVoiceParticipants(room) {
  const list = [];
  room.participants.forEach((info, id) => {
    list.push({
      id,
      name: info.name,
      muted: !!info.muted,
      deafened: !!info.deafened,
      reconnecting: !!info.reconnecting,
      joinedAt: info.joinedAt
    });
  });
  return list;
}

function finalizeVoicePeerRemoval(roomId, peerId) {
  const room = rooms.get(roomId);
  if (!room || room.mode !== 'voice') return;
  const info = room.participants.get(peerId);
  if (!info) return;
  if (info.graceTimer) {
    clearTimeout(info.graceTimer);
    info.graceTimer = null;
  }
  room.participants.delete(peerId);
  console.log(`[Voice Left] ${peerId} left ${roomId}. Remaining: ${room.participants.size}`);
  if (room.participants.size === 0) {
    rooms.delete(roomId);
    console.log(`[Voice Room Closed] Empty room ${roomId} deleted.`);
  } else {
    broadcastVoice(room, {
      type: 'voice-peer-left',
      peerId,
      participants: serializeVoiceParticipants(room)
    });
  }
}

function sendJson(ws, payload) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

function broadcastVoice(room, payload, excludePeerId = null) {
  const encoded = JSON.stringify(payload);
  room.participants.forEach((info, id) => {
    if (excludePeerId && id === excludePeerId) return;
    if (info.ws && info.ws.readyState === WebSocket.OPEN) {
      info.ws.send(encoded);
    }
  });
}

wss.on('connection', (ws) => {
  let userRole = null;
  let currentRoomId = null;
  let viewerId = null;
  let voicePeerId = null;

  function leaveCurrentRoom(isExplicitLeave = false) {
    if (!currentRoomId) return;
    const room = rooms.get(currentRoomId);
    const oldRoomId = currentRoomId;
    const oldRole = userRole;
    const oldViewerId = viewerId;
    const oldVoicePeerId = voicePeerId;

    userRole = null;
    currentRoomId = null;
    viewerId = null;
    voicePeerId = null;

    if (!room) return;

    if (oldRole === 'host') {
      console.log(`[Host Left] Closing room ${oldRoomId}`);
      room.viewers.forEach((vWs) => {
        sendJson(vWs, {
          type: 'host-disconnected',
          message: 'Host telah menghentikan screen sharing.'
        });
      });
      rooms.delete(oldRoomId);
    } else if (oldRole === 'viewer' && oldViewerId) {
      room.viewers.delete(oldViewerId);
      console.log(`[Viewer Left] ${oldViewerId} left ${oldRoomId}. Remaining: ${room.viewers.size}`);
      sendJson(room.hostWs, {
        type: 'viewer-left',
        viewerId: oldViewerId,
        totalViewers: room.viewers.size
      });
    } else if (oldRole === 'voice' && oldVoicePeerId) {
      if (room.mode === 'voice') {
        const info = room.participants.get(oldVoicePeerId);
        if (!info) return;
        // Ignore late close events from a superseded socket after client already resumed
        if (info.ws && info.ws !== ws) return;

        if (isExplicitLeave) {
          finalizeVoicePeerRemoval(oldRoomId, oldVoicePeerId);
        } else {
          // Keep slot alive during background app switches (e.g. mobile game / Roblox)
          info.ws = null;
          info.reconnecting = true;
          if (info.graceTimer) clearTimeout(info.graceTimer);
          info.graceTimer = setTimeout(() => {
            finalizeVoicePeerRemoval(oldRoomId, oldVoicePeerId);
          }, VOICE_RECONNECT_GRACE_MS);

          console.log(`[Voice Grace] ${oldVoicePeerId} socket dropped in ${oldRoomId}, holding slot for ${VOICE_RECONNECT_GRACE_MS / 1000}s`);
          broadcastVoice(room, {
            type: 'voice-peer-connection',
            peerId: oldVoicePeerId,
            reconnecting: true
          }, oldVoicePeerId);
        }
      }
    }
  }

  ws.on('message', (message) => {
    let data;
    try {
      data = JSON.parse(message);
    } catch (e) {
      return;
    }

    const { type, roomId } = data;

    switch (type) {
      case 'create-room': {
        leaveCurrentRoom();
        const newRoomId = generateUniqueRoomId();
        userRole = 'host';
        currentRoomId = newRoomId;

        rooms.set(newRoomId, {
          mode: 'screen',
          hostWs: ws,
          viewers: new Map(),
          createdAt: Date.now()
        });

        sendJson(ws, {
          type: 'room-created',
          roomId: newRoomId
        });
        console.log(`[Room Created] Room ID: ${newRoomId}`);
        break;
      }

      case 'join-room': {
        const normalizedId = typeof roomId === 'string' ? roomId.trim().toUpperCase() : '';
        const targetRoom = rooms.get(normalizedId);
        if (!targetRoom) {
          sendJson(ws, {
            type: 'error',
            message: 'Room tidak ditemukan atau Host sudah tidak aktif.'
          });
          return;
        }
        if (targetRoom.mode === 'voice') {
          sendJson(ws, {
            type: 'voice-room-redirect',
            roomId: normalizedId,
            message: 'Kode ini adalah Ruang Suara. Mengalihkan ke tab Ruang Suara.'
          });
          return;
        }
        if (!targetRoom.hostWs || targetRoom.hostWs.readyState !== WebSocket.OPEN) {
          sendJson(ws, {
            type: 'error',
            message: 'Room tidak ditemukan atau Host sudah tidak aktif.'
          });
          return;
        }

        leaveCurrentRoom();
        userRole = 'viewer';
        currentRoomId = normalizedId;
        viewerId = 'v_' + Math.random().toString(36).substring(2, 9);

        targetRoom.viewers.set(viewerId, ws);

        sendJson(ws, {
          type: 'joined-room',
          roomId: normalizedId,
          viewerId
        });

        sendJson(targetRoom.hostWs, {
          type: 'viewer-joined',
          viewerId,
          totalViewers: targetRoom.viewers.size
        });

        console.log(`[Viewer Joined] ${viewerId} joined ${normalizedId}. Total: ${targetRoom.viewers.size}`);
        break;
      }

      case 'create-voice-room': {
        leaveCurrentRoom(true);
        const newRoomId = generateUniqueRoomId();
        const peerId = 'p_' + Math.random().toString(36).substring(2, 9);
        const reconnectToken = crypto.randomBytes(16).toString('hex');
        const name = sanitizeDisplayName(data.name, peerId);
        const joinedAt = Date.now();
        const room = {
          mode: 'voice',
          participants: new Map(),
          createdAt: joinedAt
        };
        room.participants.set(peerId, {
          ws,
          name,
          muted: !!data.muted,
          deafened: !!data.deafened,
          reconnecting: false,
          graceTimer: null,
          reconnectToken,
          joinedAt
        });
        rooms.set(newRoomId, room);

        userRole = 'voice';
        currentRoomId = newRoomId;
        voicePeerId = peerId;

        sendJson(ws, {
          type: 'voice-room-joined',
          roomId: newRoomId,
          selfId: peerId,
          reconnectToken,
          participants: serializeVoiceParticipants(room)
        });
        console.log(`[Voice Room Created] Room ID: ${newRoomId} by ${name} (${peerId})`);
        break;
      }

      case 'join-voice-room': {
        const normalizedId = typeof roomId === 'string' ? roomId.trim().toUpperCase() : '';
        const targetRoom = rooms.get(normalizedId);
        if (!targetRoom) {
          sendJson(ws, {
            type: 'voice-error',
            message: 'Ruang suara tidak ditemukan atau sudah berakhir.'
          });
          return;
        }
        if (targetRoom.mode !== 'voice') {
          sendJson(ws, {
            type: 'voice-error',
            message: 'Kode tersebut adalah ruang siaran layar. Buka tab Tonton Layar.'
          });
          return;
        }

        leaveCurrentRoom(true);
        const peerId = 'p_' + Math.random().toString(36).substring(2, 9);
        const reconnectToken = crypto.randomBytes(16).toString('hex');
        const name = sanitizeDisplayName(data.name, peerId);
        const joinedAt = Date.now();
        const peerRecord = {
          ws,
          name,
          muted: !!data.muted,
          deafened: !!data.deafened,
          reconnecting: false,
          graceTimer: null,
          reconnectToken,
          joinedAt
        };
        targetRoom.participants.set(peerId, peerRecord);

        userRole = 'voice';
        currentRoomId = normalizedId;
        voicePeerId = peerId;

        const participants = serializeVoiceParticipants(targetRoom);

        sendJson(ws, {
          type: 'voice-room-joined',
          roomId: normalizedId,
          selfId: peerId,
          reconnectToken,
          participants
        });

        broadcastVoice(targetRoom, {
          type: 'voice-peer-joined',
          peer: {
            id: peerId,
            name: peerRecord.name,
            muted: peerRecord.muted,
            deafened: peerRecord.deafened,
            reconnecting: false,
            joinedAt: peerRecord.joinedAt
          },
          participants
        }, peerId);

        console.log(`[Voice Joined] ${name} (${peerId}) joined ${normalizedId}. Total: ${targetRoom.participants.size}`);
        break;
      }

      case 'resume-voice-room': {
        const normalizedId = typeof roomId === 'string' ? roomId.trim().toUpperCase() : '';
        const targetRoom = rooms.get(normalizedId);
        if (!targetRoom || targetRoom.mode !== 'voice') {
          sendJson(ws, {
            type: 'voice-resume-failed',
            message: 'Sesi ruang suara sudah berakhir.'
          });
          return;
        }
        const info = targetRoom.participants.get(data.peerId);
        if (!info || !data.reconnectToken || info.reconnectToken !== data.reconnectToken) {
          sendJson(ws, {
            type: 'voice-resume-failed',
            message: 'Sesi ruang suara tidak dapat dipulihkan. Silakan gabung kembali.'
          });
          return;
        }

        if (info.graceTimer) {
          clearTimeout(info.graceTimer);
          info.graceTimer = null;
        }
        info.ws = ws;
        info.reconnecting = false;
        if (typeof data.muted === 'boolean') info.muted = data.muted;
        if (typeof data.deafened === 'boolean') info.deafened = data.deafened;

        userRole = 'voice';
        currentRoomId = normalizedId;
        voicePeerId = data.peerId;

        sendJson(ws, {
          type: 'voice-room-resumed',
          roomId: normalizedId,
          selfId: data.peerId,
          participants: serializeVoiceParticipants(targetRoom)
        });

        broadcastVoice(targetRoom, {
          type: 'voice-peer-connection',
          peerId: data.peerId,
          reconnecting: false
        }, data.peerId);

        console.log(`[Voice Resumed] ${info.name} (${data.peerId}) resumed ${normalizedId}`);
        break;
      }

      case 'voice-ping': {
        sendJson(ws, {
          type: 'voice-pong',
          ts: data.ts || Date.now()
        });
        break;
      }

      case 'voice-signal': {
        if (userRole !== 'voice' || !currentRoomId || !voicePeerId) return;
        const targetRoom = rooms.get(currentRoomId);
        if (!targetRoom || targetRoom.mode !== 'voice') return;
        const targetPeer = targetRoom.participants.get(data.targetPeerId);
        if (targetPeer) {
          sendJson(targetPeer.ws, {
            type: 'voice-signal',
            fromPeerId: voicePeerId,
            signal: data.signal
          });
        }
        break;
      }

      case 'voice-state': {
        if (userRole !== 'voice' || !currentRoomId || !voicePeerId) return;
        const targetRoom = rooms.get(currentRoomId);
        if (!targetRoom || targetRoom.mode !== 'voice') return;
        const selfRecord = targetRoom.participants.get(voicePeerId);
        if (!selfRecord) return;

        if (typeof data.muted === 'boolean') selfRecord.muted = data.muted;
        if (typeof data.deafened === 'boolean') selfRecord.deafened = data.deafened;

        broadcastVoice(targetRoom, {
          type: 'voice-peer-state',
          peerId: voicePeerId,
          muted: selfRecord.muted,
          deafened: selfRecord.deafened,
          speaking: typeof data.speaking === 'boolean' ? data.speaking : undefined
        }, voicePeerId);
        break;
      }

      case 'voice-chat': {
        if (userRole !== 'voice' || !currentRoomId || !voicePeerId) return;
        const targetRoom = rooms.get(currentRoomId);
        if (!targetRoom || targetRoom.mode !== 'voice') return;
        const selfRecord = targetRoom.participants.get(voicePeerId);
        if (!selfRecord) return;

        const text = typeof data.text === 'string' ? data.text.trim().slice(0, 500) : '';
        if (!text) return;

        broadcastVoice(targetRoom, {
          type: 'voice-chat-message',
          senderId: voicePeerId,
          senderName: selfRecord.name,
          text,
          time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
        });
        break;
      }

      case 'leave-voice-room': {
        if (userRole === 'voice') {
          leaveCurrentRoom(true);
        }
        break;
      }

      case 'signal': {
        const targetRoom = rooms.get(currentRoomId);
        if (!targetRoom || targetRoom.mode === 'voice') return;

        if (userRole === 'host') {
          const targetViewerWs = targetRoom.viewers.get(data.targetViewerId);
          sendJson(targetViewerWs, {
            type: 'signal',
            signal: data.signal,
            from: 'host'
          });
        } else if (userRole === 'viewer') {
          sendJson(targetRoom.hostWs, {
            type: 'signal',
            signal: data.signal,
            fromViewerId: viewerId
          });
        }
        break;
      }

      case 'control-event': {
        const targetRoom = rooms.get(currentRoomId);
        if (targetRoom && targetRoom.mode !== 'voice') {
          sendJson(targetRoom.hostWs, {
            type: 'control-event',
            fromViewerId: viewerId,
            event: data.event
          });
        }
        break;
      }

      case 'facecam-status': {
        const targetRoom = rooms.get(currentRoomId);
        if (!targetRoom || targetRoom.mode === 'voice') return;
        const payload = JSON.stringify({
          type: 'facecam-status',
          from: userRole,
          fromViewerId: viewerId,
          enabled: data.enabled,
          camTrackId: data.camTrackId
        });
        if (userRole === 'host') {
          targetRoom.viewers.forEach(vWs => {
            if (vWs.readyState === WebSocket.OPEN) vWs.send(payload);
          });
        } else if (userRole === 'viewer') {
          if (targetRoom.hostWs && targetRoom.hostWs.readyState === WebSocket.OPEN) {
            targetRoom.hostWs.send(payload);
          }
          targetRoom.viewers.forEach((vWs, vId) => {
            if (vId !== viewerId && vWs.readyState === WebSocket.OPEN) {
              vWs.send(payload);
            }
          });
        }
        break;
      }

      case 'chat-message': {
        const targetRoom = rooms.get(currentRoomId);
        if (!targetRoom || targetRoom.mode === 'voice') return;
        const chatPayload = JSON.stringify({
          type: 'chat-message',
          sender: userRole === 'host' ? 'Host (PC)' : `Viewer (${viewerId.slice(-4)})`,
          text: data.text,
          time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
        });

        if (targetRoom.hostWs && targetRoom.hostWs.readyState === WebSocket.OPEN) {
          targetRoom.hostWs.send(chatPayload);
        }
        targetRoom.viewers.forEach((vWs) => {
          if (vWs.readyState === WebSocket.OPEN) vWs.send(chatPayload);
        });
        break;
      }
    }
  });

  ws.on('close', () => {
    leaveCurrentRoom();
  });
});

function getLocalIp() {
  const interfaces = os.networkInterfaces();
  for (const name of Object.keys(interfaces)) {
    for (const iface of interfaces[name]) {
      if (iface.family === 'IPv4' && !iface.internal) {
        return iface.address;
      }
    }
  }
  return 'localhost';
}

server.listen(PORT, '0.0.0.0', () => {
  const localIp = getLocalIp();
  console.log(`\n======================================================`);
  console.log(`🚀 WebRTC Screen Share Server running!`);
  console.log(`   - Local PC  : http://localhost:${PORT}`);
  console.log(`   - Same Wi-Fi: http://${localIp}:${PORT}`);
  console.log(`======================================================\n`);
});
