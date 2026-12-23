// ScreenCast - WebRTC Screen Sharing & Remote Control Architecture
let ws = null;
let currentRole = null; // 'host' or 'viewer'
let activeRoomId = null;

// Host state
let localStream = null;
const peerConnections = new Map(); // viewerId -> RTCPeerConnection

// Viewer state
let viewerPeerConnection = null;

// Facecam & Mic state
let localCamStream = null;
let localMicStream = null;
let isFacecamActive = false;
let isMicActive = false;
let currentCamFacingMode = 'user'; // 'user' or 'environment'
let partnerCamTrackId = null;

// Public STUN servers (automatically augmented by /api/rtc-config if TURN env vars are configured on Render)
let rtcConfig = {
  iceServers: [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun2.l.google.com:19302' },
    { urls: 'stun:stun.cloudflare.com:3478' }
  ]
};
let rtcConfigLoadedPromise = null;

function loadRtcConfig() {
  if (rtcConfigLoadedPromise) return rtcConfigLoadedPromise;
  rtcConfigLoadedPromise = fetch('/api/rtc-config')
    .then(r => (r.ok ? r.json() : null))
    .then(data => {
      if (data && Array.isArray(data.iceServers) && data.iceServers.length > 0) {
        rtcConfig = { iceServers: data.iceServers };
      }
    })
    .catch(() => {});
  return rtcConfigLoadedPromise;
}

// Auto initialize based on URL params
window.addEventListener('DOMContentLoaded', () => {
  loadRtcConfig();
  initWebSocket();
  renderRecentRooms();
  initKeyboardShortcuts();

  const playerWrap = document.getElementById('viewerPlayerWrap');
  if (playerWrap) {
    playerWrap.addEventListener('mousemove', () => showHud(3500));
  }

  // Initialize draggable facecam bubbles
  ['partnerFacecamBubble', 'selfFacecamBubble', 'hostPartnerBubble', 'hostSelfBubble'].forEach(id => {
    const el = document.getElementById(id);
    if (el) makeDraggable(el);
  });

  const urlParams = new URLSearchParams(window.location.search);
  const roomParam = urlParams.get('room');
  const voiceParam = urlParams.get('voice');

  initVoiceInputs();

  if (voiceParam) {
    switchTab('voice');
    const voiceInput = document.getElementById('voiceRoomCodeInput');
    if (voiceInput) {
      voiceInput.value = voiceParam.trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
    }
    setVoiceStatusBanner('Kode ruang suara ' + (voiceInput ? voiceInput.value : '') + ' siap. Klik Gabung untuk masuk.', 'idle');
    updateOtpSlots();
  } else if (roomParam) {
    switchTab('viewer');
    const input = document.getElementById('inputRoomCode');
    if (input) {
      input.value = roomParam.toUpperCase();
      updateOtpSlots();
    }
    setTimeout(() => joinRoomByInput(), 400);
  } else {
    updateOtpSlots();
  }
});

/* ========================================================
 * 1. WebSocket Signaling Connection
 * ======================================================== */
let wsReconnectTimer = null;

function initWebSocket() {
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
    return;
  }
  if (wsReconnectTimer) {
    clearTimeout(wsReconnectTimer);
    wsReconnectTimer = null;
  }

  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const wsUrl = `${protocol}//${window.location.host}`;

  const socket = new WebSocket(wsUrl);
  ws = socket;

  socket.onopen = () => {
    if (ws !== socket) return;
    const dot = document.getElementById('serverStatusDot');
    if (dot) dot.className = 'status-indicator online';
    const text = document.getElementById('serverStatusText');
    if (text) text.textContent = 'Terhubung';

    // Auto-resume voice room after background suspension / network blip (e.g. switching to Roblox)
    if (voiceState.active && voiceState.roomId && voiceState.selfId && voiceState.reconnectToken) {
      socket.send(JSON.stringify({
        type: 'resume-voice-room',
        roomId: voiceState.roomId,
        peerId: voiceState.selfId,
        reconnectToken: voiceState.reconnectToken,
        muted: voiceState.muted,
        deafened: voiceState.deafened
      }));
    }
  };

  socket.onclose = () => {
    if (ws !== socket) return;
    const dot = document.getElementById('serverStatusDot');
    if (dot) dot.className = 'status-indicator';
    const text = document.getElementById('serverStatusText');
    if (text) text.textContent = voiceState.active ? 'Menyambung ulang...' : 'Terputus';
    if (!wsReconnectTimer) {
      wsReconnectTimer = setTimeout(() => {
        wsReconnectTimer = null;
        initWebSocket();
      }, 1500);
    }
  };

  socket.onmessage = async (event) => {
    let data;
    try {
      data = JSON.parse(event.data);
    } catch (e) {
      return;
    }

    switch (data.type) {
      // HOST handlers
      case 'room-created':
        handleRoomCreated(data.roomId);
        break;

      case 'viewer-joined':
        handleViewerJoined(data.viewerId, data.totalViewers);
        break;

      case 'viewer-left':
        handleViewerLeft(data.viewerId, data.totalViewers);
        break;

      // VIEWER handlers
      case 'joined-room':
        handleJoinedRoom(data.roomId, data.viewerId);
        break;

      case 'host-disconnected':
        showToast(data.message || 'Host telah berhenti share screen.');
        stopViewer();
        break;

      // WEBRTC SIGNALING (Offer, Answer, ICE Candidates)
      case 'signal':
        handleWebRTCSignal(data);
        break;

      case 'chat-message':
        renderChatMessage(data);
        break;

      case 'facecam-status':
        handleFacecamStatus(data);
        break;

      // VOICE ROOM (Audio-only Discord-style mode)
      case 'voice-room-joined':
        handleVoiceRoomJoined(data);
        break;

      case 'voice-peer-joined':
        handleVoicePeerJoined(data);
        break;

      case 'voice-peer-left':
        handleVoicePeerLeft(data);
        break;

      case 'voice-signal':
        handleVoiceSignal(data);
        break;

      case 'voice-peer-state':
        handleVoicePeerState(data);
        break;

      case 'voice-chat-message':
        handleVoiceChatMessage(data);
        break;

      case 'voice-error':
        handleVoiceError(data);
        break;

      case 'voice-room-resumed':
        handleVoiceRoomResumed(data);
        break;

      case 'voice-resume-failed':
        handleVoiceResumeFailed(data);
        break;

      case 'voice-peer-connection':
        handleVoicePeerConnection(data);
        break;

      case 'voice-pong':
        voiceState.lastPongAt = Date.now();
        break;

      case 'voice-room-redirect':
        switchTab('voice');
        {
          const vInput = document.getElementById('voiceRoomCodeInput');
          if (vInput) vInput.value = data.roomId || '';
        }
        setVoiceStatusBanner(data.message || 'Kode ini adalah Ruang Suara. Klik Gabung untuk masuk.', 'idle');
        setRoomStatusBanner('Kode tersebut adalah Ruang Suara. Dialihkan ke tab Ruang Suara.', 'idle');
        showToast(data.message || 'Dialihkan ke Ruang Suara.');
        break;

      case 'error':
        showToast(data.message, 'error');
        setRoomStatusBanner(data.message || 'Gagal terhubung ke ruang siaran', 'error');
        break;
    }
  };
}

/* ========================================================
 * 2. Host Logic (Screen Capture & Streaming)
 * ======================================================== */
function preferH264Codec(pc) {
  if (typeof RTCRtpSender.getCapabilities !== 'function') return;
  const capabilities = RTCRtpSender.getCapabilities('video');
  if (!capabilities || !capabilities.codecs) return;

  const h264 = [];
  const others = [];
  for (const c of capabilities.codecs) {
    if (c.mimeType.toLowerCase() === 'video/h264') {
      h264.push(c);
    } else {
      others.push(c);
    }
  }
  const preferred = [...h264, ...others];

  pc.getTransceivers().forEach((transceiver) => {
    if (transceiver.sender && transceiver.sender.track && transceiver.sender.track.kind === 'video') {
      if (typeof transceiver.setCodecPreferences === 'function') {
        try {
          transceiver.setCodecPreferences(preferred);
        } catch (e) {
          console.warn('Could not set codec preference:', e);
        }
      }
    }
  });
}

function tuneSdpBitrate(sdp, bitrateKbps) {
  const lines = sdp.split('\r\n');
  const newLines = [];
  for (let line of lines) {
    newLines.push(line);
    if (line.startsWith('m=video')) {
      newLines.push(`b=AS:${bitrateKbps}`);
      newLines.push(`b=TIAS:${bitrateKbps * 1000}`);
    }
  }
  return newLines.join('\r\n');
}

async function startHostSharing() {
  const isIOS = /iPhone|iPad|iPod/i.test(navigator.userAgent);
  if (isIOS) {
    showToast('Apple membatasi siaran layar di peramban web iOS. Anda dapat menggunakan iPhone sebagai Penonton (Viewer).', 'error');
    return;
  }

  if (!navigator.mediaDevices || typeof navigator.mediaDevices.getDisplayMedia !== 'function') {
    showToast('Peramban ini tidak mendukung siaran layar. Gunakan Chrome di Android, PC, atau Mac.');
    return;
  }

  const isMobile = /Android|webOS|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent);
  const withAudio = isMobile ? false : (document.getElementById('optAudio') ? document.getElementById('optAudio').checked : false);
  const mode = document.getElementById('optMode') ? document.getElementById('optMode').value : 'motion';
  const resChoice = document.getElementById('optResolution') ? document.getElementById('optResolution').value : '1080p';
  const fps = parseInt(document.getElementById('optFps') ? document.getElementById('optFps').value : '60', 10) || 60;

  let displayConstraints;
  if (isMobile) {
    // Android Chrome hanya menerima constraint sederhana dan menolak audio capture
    displayConstraints = {
      video: true,
      audio: false
    };
  } else {
    const isPortrait = window.innerWidth < window.innerHeight;
    const videoConstraints = {
      frameRate: { ideal: fps, max: fps }
    };

    if (resChoice === '1080p') {
      videoConstraints.width = { ideal: isPortrait ? 1080 : 1920 };
      videoConstraints.height = { ideal: isPortrait ? 1920 : 1080 };
    } else if (resChoice === '720p') {
      videoConstraints.width = { ideal: isPortrait ? 720 : 1280 };
      videoConstraints.height = { ideal: isPortrait ? 1280 : 720 };
    }

    displayConstraints = {
      video: videoConstraints,
      audio: withAudio
    };
  }

  try {
    try {
      localStream = await navigator.mediaDevices.getDisplayMedia(displayConstraints);
    } catch (captureErr) {
      if (withAudio) {
        console.warn('Audio capture failed, retrying video only:', captureErr);
        displayConstraints.audio = false;
        localStream = await navigator.mediaDevices.getDisplayMedia(displayConstraints);
      } else {
        throw captureErr;
      }
    }

    const videoTrack = localStream.getVideoTracks()[0];
    if (videoTrack) {
      // KUNCI UTAMA FPS MULUS:
      // Browser secara default menyetel contentHint ke 'detail' untuk screenshare,
      // yang sengaja memotong FPS ke 5-10 fps saat gambar bergerak/fullscreen.
      // Menyetel ke 'motion' memaksa browser memprioritaskan 60/30 FPS lancar!
      if ('contentHint' in videoTrack) {
        videoTrack.contentHint = mode;
      }

      videoTrack.onended = () => {
        stopHostSharing();
      };
    }

    currentRole = 'host';
    document.getElementById('hostPreviewVideo').srcObject = localStream;

    // Send create-room to signaling server
    ws.send(JSON.stringify({ type: 'create-room' }));

  } catch (err) {
    console.error('Gagal mengambil layar:', err);
    showToast('Gagal membagikan layar: ' + (err.message || 'Izin ditolak'));
  }
}

function handleRoomCreated(roomId) {
  activeRoomId = roomId;
  document.body.classList.add('is-broadcasting');
  document.getElementById('hostSetupCard').style.display = 'none';
  document.getElementById('hostActiveDash').style.display = 'grid';
  document.getElementById('displayRoomCode').textContent = roomId;

  // Direct Clickable URL & Button to open in new tab
  const joinUrl = `${window.location.origin}/?room=${roomId}`;
  const directLinkEl = document.getElementById('roomDirectLink');
  if (directLinkEl) {
    directLinkEl.href = joinUrl;
    directLinkEl.textContent = joinUrl;
  }
  const btnOpenTab = document.getElementById('btnOpenRoomTab');
  if (btnOpenTab) {
    btnOpenTab.href = joinUrl;
  }

  // Generate dynamic QR Code for mobile
  const qrContainer = document.getElementById('qrcodeBox');
  if (qrContainer) {
    qrContainer.innerHTML = '';
    new QRCode(qrContainer, {
      text: joinUrl,
      width: 140,
      height: 140,
      colorDark: '#0a0e17',
      colorLight: '#ffffff'
    });
  }

  showToast(`Ruang ${roomId} aktif! Tautan langsung telah disiapkan.`);
}

async function handleViewerJoined(viewerId, totalViewers) {
  document.getElementById('hostViewerCount').textContent = `${totalViewers} Penonton`;
  showToast(`Penonton baru bergabung (${viewerId.slice(-4)})`);

  // Create new RTCPeerConnection for this viewer
  const pc = new RTCPeerConnection(rtcConfig);
  peerConnections.set(viewerId, pc);

  const mode = document.getElementById('optMode') ? document.getElementById('optMode').value : 'motion';
  const fps = parseInt(document.getElementById('optFps') ? document.getElementById('optFps').value : '60', 10) || 60;
  const useH264 = document.getElementById('optHardwareAccel') ? document.getElementById('optHardwareAccel').checked : true;

  // Add local video/audio tracks
  let videoSender = null;
  if (localStream) {
    localStream.getTracks().forEach((track) => {
      const sender = pc.addTrack(track, localStream);
      if (track.kind === 'video') {
        videoSender = sender;
      }
    });
  }

  // If Host has active Facecam or Mic, also stream them to this viewer
  if (localCamStream) {
    localCamStream.getTracks().forEach((track) => {
      pc.addTrack(track, localCamStream);
    });
  }
  if (localMicStream) {
    localMicStream.getTracks().forEach((track) => {
      pc.addTrack(track, localMicStream);
    });
  }

  // Handle incoming streams from viewer (e.g. viewer's facecam/mic)
  pc.ontrack = (event) => {
    if (event.track.kind === 'video') {
      const partnerVideo = document.getElementById('hostPartnerCamVideo');
      const partnerBubble = document.getElementById('hostPartnerBubble');
      if (partnerVideo) {
        partnerVideo.srcObject = event.streams[0] || new MediaStream([event.track]);
      }
      if (partnerBubble) {
        partnerBubble.style.display = 'flex';
      }
    } else if (event.track.kind === 'audio') {
      const audioEl = new Audio();
      const stream = event.streams[0] || new MediaStream([event.track]);
      audioEl.srcObject = stream;
      audioEl.play().catch(() => {});
      startVoiceActivityDetection(stream, 'hostPartnerBubble');
    }
  };

  // Prefer H.264 Hardware Acceleration if supported
  if (useH264) {
    preferH264Codec(pc);
  }

  // Apply sender parameters (framerate & bitrate optimization)
  if (videoSender) {
    try {
      const params = videoSender.getParameters();
      if (!params.encodings || params.encodings.length === 0) {
        params.encodings = [{}];
      }
      const bitrateBps = (fps === 60 ? 6000 : 4000) * 1000;
      params.encodings[0].maxBitrate = bitrateBps;
      params.encodings[0].maxFramerate = fps;
      // maintain-framerate mencegah WebRTC memotong FPS jadi patah-patah
      params.degradationPreference = (mode === 'motion') ? 'maintain-framerate' : 'maintain-resolution';
      await videoSender.setParameters(params);
    } catch (e) {
      console.warn('Sender parameter adjustment error:', e);
    }
  }

  // ICE Candidates
  pc.onicecandidate = (event) => {
    if (event.candidate) {
      ws.send(JSON.stringify({
        type: 'signal',
        targetViewerId: viewerId,
        signal: { candidate: event.candidate }
      }));
    }
  };

  // Create Offer with tuned SDP for high bitrate
  const offer = await pc.createOffer();
  const tunedSdp = tuneSdpBitrate(offer.sdp, fps === 60 ? 6000 : 4000);
  await pc.setLocalDescription(new RTCSessionDescription({ type: 'offer', sdp: tunedSdp }));

  ws.send(JSON.stringify({
    type: 'signal',
    targetViewerId: viewerId,
    signal: { sdp: pc.localDescription }
  }));
}

function handleViewerLeft(viewerId, totalViewers) {
  document.getElementById('hostViewerCount').textContent = `${totalViewers} Penonton`;
  const pc = peerConnections.get(viewerId);
  if (pc) {
    pc.close();
    peerConnections.delete(viewerId);
  }
}

function stopHostSharing() {
  stopAllVoiceActivityDetection();
  stopFacecam();
  if (localMicStream) {
    localMicStream.getTracks().forEach((t) => t.stop());
    localMicStream = null;
  }
  isMicActive = false;
  updateMicButtonsUI(false);

  const hostPartnerVideo = document.getElementById('hostPartnerCamVideo');
  if (hostPartnerVideo) hostPartnerVideo.srcObject = null;
  const hostPartnerBubble = document.getElementById('hostPartnerBubble');
  if (hostPartnerBubble) hostPartnerBubble.style.display = 'none';

  if (localStream) {
    localStream.getTracks().forEach((t) => t.stop());
    localStream = null;
  }
  peerConnections.forEach((pc) => pc.close());
  peerConnections.clear();

  document.body.classList.remove('is-broadcasting');
  document.getElementById('hostActiveDash').style.display = 'none';
  document.getElementById('hostSetupCard').style.display = 'block';
  document.getElementById('hostPreviewVideo').srcObject = null;
  activeRoomId = null;
  currentRole = null;
  showToast('Screen sharing dihentikan.');
}

/* ========================================================
 * 3. Viewer Logic (Watching & Controls)
 * ======================================================== */
function updateOtpSlots() {
  const input = document.getElementById('inputRoomCode');
  if (!input) return;
  const raw = input.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
  if (input.value !== raw) {
    input.value = raw;
  }
  const val = raw;
  const slots = document.querySelectorAll('.otp-slot');
  const isFocused = (document.activeElement === input);

  slots.forEach((slot, index) => {
    const char = val[index] || '';
    const charEl = slot.querySelector('.otp-val');
    if (charEl) charEl.textContent = char;

    slot.classList.toggle('is-filled', !!char);
    slot.classList.toggle('is-empty', !char);

    // Active slot: currently editing index, or last slot if full
    const isActive = isFocused && (index === val.length || (val.length === 6 && index === 5));
    slot.classList.toggle('is-active', isActive);
  });
}

function focusOtpInput() {
  const input = document.getElementById('inputRoomCode');
  if (input) {
    input.focus();
    updateOtpSlots();
  }
}

async function pasteRoomCode() {
  try {
    const text = await navigator.clipboard.readText();
    const clean = text.trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
    if (clean) {
      const input = document.getElementById('inputRoomCode');
      if (input) {
        input.value = clean;
        updateOtpSlots();
        showToast('Kode ditempel: ' + clean);
        if (clean.length === 6) {
          setTimeout(() => joinRoomByInput(), 200);
        }
      }
    }
  } catch (err) {
    showToast('Izinkan akses clipboard atau ketik kode manual');
  }
}

function saveRecentRoom(roomId) {
  try {
    let recent = JSON.parse(localStorage.getItem('screencast_recent') || '[]');
    recent = recent.filter(r => r !== roomId);
    recent.unshift(roomId);
    if (recent.length > 4) recent = recent.slice(0, 4);
    localStorage.setItem('screencast_recent', JSON.stringify(recent));
    renderRecentRooms();
  } catch (e) {}
}

function renderRecentRooms() {
  const box = document.getElementById('viewerRecentRooms');
  const list = document.getElementById('recentRoomsList');
  if (!box || !list) return;

  try {
    const recent = JSON.parse(localStorage.getItem('screencast_recent') || '[]');
    if (recent.length === 0) {
      box.style.display = 'none';
      return;
    }
    box.style.display = 'block';
    list.innerHTML = '';
    recent.forEach(code => {
      const chip = document.createElement('button');
      chip.className = 'recent-room-chip';
      chip.textContent = code;
      chip.onclick = () => {
        const input = document.getElementById('inputRoomCode');
        if (input) {
          input.value = code;
          updateOtpSlots();
        }
        joinRoomByInput();
      };
      list.appendChild(chip);
    });
  } catch (e) {}
}

function setRoomStatusBanner(text, state = 'idle') {
  const banner = document.getElementById('roomStatusBanner');
  if (!banner) return;
  banner.textContent = text;
  banner.className = 'room-status-line state-' + state;
}

function joinRoomByInput() {
  const code = document.getElementById('inputRoomCode').value.trim().toUpperCase();
  if (code.length < 4) {
    setRoomStatusBanner('Masukkan 6 karakter kode ruang yang valid', 'error');
    showToast('Masukkan kode ruang yang valid.');
    return;
  }
  currentRole = 'viewer';
  activeRoomId = code;
  setRoomStatusBanner('Menghubungkan ke ruang ' + code + '...', 'loading');

  ws.send(JSON.stringify({
    type: 'join-room',
    roomId: code
  }));
}

function handleJoinedRoom(roomId, viewerId) {
  saveRecentRoom(roomId);
  setRoomStatusBanner('Terhubung ke ruang ' + roomId, 'active');
  document.body.classList.add('is-watching');

  const roomDisplay = document.getElementById('viewerCurrentRoom');
  if (roomDisplay) roomDisplay.textContent = 'RUANG: ' + roomId;

  document.getElementById('viewerJoinCard').style.display = 'none';
  document.getElementById('viewerActiveScreen').style.display = 'flex';
  document.getElementById('tabsBar').style.display = 'none'; // Fokus penuh ke siaran

  viewerPeerConnection = new RTCPeerConnection(rtcConfig);

  // If Viewer has active Facecam or Mic, add tracks
  if (localCamStream) {
    localCamStream.getTracks().forEach((track) => {
      viewerPeerConnection.addTrack(track, localCamStream);
    });
  }
  if (localMicStream) {
    localMicStream.getTracks().forEach((track) => {
      viewerPeerConnection.addTrack(track, localMicStream);
    });
  }

  viewerPeerConnection.ontrack = (event) => {
    const video = document.getElementById('viewerVideo');
    const isScreenSet = video.srcObject && video.srcObject.getVideoTracks && video.srcObject.getVideoTracks().length > 0;

    if (event.track.kind === 'video') {
      if (!isScreenSet) {
        // First video track received is Screen Share
        video.srcObject = event.streams[0] || new MediaStream([event.track]);
        video.muted = true; // Wajib dimatikan suaranya di awal agar diizinkan Autoplay oleh iOS & Android
        
        const playPromise = video.play();
        if (playPromise !== undefined) {
          playPromise.catch((err) => {
            console.warn('Autoplay tertahan kebijakan browser, butuh interaksi pengguna:', err);
            const statPill = document.getElementById('viewerStatsPill');
            if (statPill) statPill.textContent = 'Ketuk video untuk memulai siaran';
            
            const startPlaybackOnTap = () => {
              video.play().catch(() => {});
              if (statPill) statPill.textContent = 'Stream Aktif (Terhubung)';
              document.removeEventListener('click', startPlaybackOnTap);
            };
            document.addEventListener('click', startPlaybackOnTap, { once: true });
          });
        }
        
        document.getElementById('viewerStatsPill').textContent = 'Stream Aktif (Terhubung)';
        startStatsMonitor(viewerPeerConnection);
      } else {
        // Second video track received is Partner's Facecam
        const partnerVideo = document.getElementById('partnerFacecamVideo');
        const partnerBubble = document.getElementById('partnerFacecamBubble');
        if (partnerVideo) {
          partnerVideo.srcObject = event.streams[0] || new MediaStream([event.track]);
          partnerVideo.play().catch(() => {});
        }
        if (partnerBubble) {
          partnerBubble.style.display = 'flex';
        }
      }
    } else if (event.track.kind === 'audio') {
      // If mic track from partner arrives (even before screen video), play through an Audio element
      const incomingStream = event.streams[0] || new MediaStream([event.track]);
      const isScreenStream = video.srcObject && event.streams[0] && video.srcObject.id === event.streams[0].id;
      if (!isScreenStream) {
        const audioEl = new Audio();
        audioEl.autoplay = true;
        audioEl.playsInline = true;
        audioEl.srcObject = incomingStream;
        audioEl.play().catch(() => {});
        startVoiceActivityDetection(incomingStream, 'partnerFacecamBubble');
      }
    }
  };

  viewerPeerConnection.onicecandidate = (event) => {
    if (event.candidate) {
      ws.send(JSON.stringify({
        type: 'signal',
        signal: { candidate: event.candidate }
      }));
    }
  };

  showToast(`Tersambung ke Ruang ${roomId}`);
  showHud(4000);
}

function stopViewer() {
  stopAllVoiceActivityDetection();
  document.body.classList.remove('is-watching');
  stopFacecam();
  if (localMicStream) {
    localMicStream.getTracks().forEach((t) => t.stop());
    localMicStream = null;
  }
  isMicActive = false;
  updateMicButtonsUI(false);

  const partnerVideo = document.getElementById('partnerFacecamVideo');
  if (partnerVideo) partnerVideo.srcObject = null;
  const partnerBubble = document.getElementById('partnerFacecamBubble');
  if (partnerBubble) partnerBubble.style.display = 'none';

  if (viewerPeerConnection) {
    viewerPeerConnection.close();
    viewerPeerConnection = null;
  }
  document.getElementById('viewerActiveScreen').style.display = 'none';
  document.getElementById('viewerJoinCard').style.display = 'block';
  document.getElementById('tabsBar').style.display = 'flex';
  document.getElementById('viewerVideo').srcObject = null;
  currentRole = null;
  activeRoomId = null;
  showToast('Siaran telah dihentikan.');
}

let viewerFitMode = 'contain';
function toggleViewerFit() {
  const video = document.getElementById('viewerVideo');
  if (!video) return;

  if (viewerFitMode === 'contain') {
    viewerFitMode = 'cover';
    video.style.objectFit = 'cover';
    showToast('Tampilan: Penuh (Zoom tanpa bingkai)');
  } else if (viewerFitMode === 'cover') {
    viewerFitMode = 'fill';
    video.style.objectFit = 'fill';
    showToast('Tampilan: Rentang Penuh (Stretch)');
  } else {
    viewerFitMode = 'contain';
    video.style.objectFit = 'contain';
    showToast('Tampilan: Pas Asli (Contain)');
  }
}

async function toggleViewerPiP() {
  const video = document.getElementById('viewerVideo');
  if (!video) return;
  try {
    if (document.pictureInPictureElement) {
      await document.exitPictureInPicture();
    } else if (document.pictureInPictureEnabled) {
      await video.requestPictureInPicture();
    } else {
      showToast('Picture-in-Picture tidak didukung di peramban ini');
    }
  } catch (err) {
    console.warn('PiP error:', err);
  }
}

let lastPlayerTapTime = 0;
let singleTapTimer = null;
let hudTimer = null;
let isHudVisible = true;

function showHud(autoHideMs = 4000) {
  const top = document.getElementById('playerTopBar');
  const bottom = document.getElementById('playerBottomHud');
  if (!top || !bottom) return;

  top.classList.remove('hud-hidden');
  bottom.classList.remove('hud-hidden');
  isHudVisible = true;

  clearTimeout(hudTimer);
  if (autoHideMs > 0) {
    hudTimer = setTimeout(() => {
      hideHud();
    }, autoHideMs);
  }
}

function hideHud() {
  const top = document.getElementById('playerTopBar');
  const bottom = document.getElementById('playerBottomHud');
  if (!top || !bottom) return;

  top.classList.add('hud-hidden');
  bottom.classList.add('hud-hidden');
  isHudVisible = false;
  clearTimeout(hudTimer);
}

function toggleHud() {
  if (isHudVisible) {
    hideHud();
  } else {
    showHud(4000);
  }
}

function handlePlayerTap(e) {
  if (e && e.target && (e.target.closest('#playerTopBar') || e.target.closest('#playerBottomHud'))) {
    showHud(4000);
    return;
  }

  const now = Date.now();
  const timeSinceLast = now - lastPlayerTapTime;

  if (timeSinceLast < 320 && timeSinceLast > 0) {
    clearTimeout(singleTapTimer);
    singleTapTimer = null;
    lastPlayerTapTime = 0;
    toggleViewerFit();
    showHud(2500);
  } else {
    lastPlayerTapTime = now;
    clearTimeout(singleTapTimer);
    singleTapTimer = setTimeout(() => {
      toggleHud();
      singleTapTimer = null;
    }, 250);
  }
}

/* ========================================================
 * 4. WebRTC Signaling Dispatcher
 * ======================================================== */
async function handleWebRTCSignal(data) {
  if (currentRole === 'host') {
    const pc = peerConnections.get(data.fromViewerId);
    if (!pc) return;

    if (data.signal.sdp) {
      await pc.setRemoteDescription(new RTCSessionDescription(data.signal.sdp));
      // If viewer sent an offer (renegotiation for facecam), host creates and sends answer
      if (data.signal.sdp.type === 'offer') {
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        ws.send(JSON.stringify({
          type: 'signal',
          targetViewerId: data.fromViewerId,
          signal: { sdp: pc.localDescription }
        }));
      }
    } else if (data.signal.candidate) {
      await pc.addIceCandidate(new RTCIceCandidate(data.signal.candidate));
    }
  } else if (currentRole === 'viewer') {
    if (!viewerPeerConnection) return;

    if (data.signal.sdp) {
      await viewerPeerConnection.setRemoteDescription(new RTCSessionDescription(data.signal.sdp));
      if (data.signal.sdp.type === 'offer') {
        const answer = await viewerPeerConnection.createAnswer();
        await viewerPeerConnection.setLocalDescription(answer);

        ws.send(JSON.stringify({
          type: 'signal',
          signal: { sdp: viewerPeerConnection.localDescription }
        }));
      }
    } else if (data.signal.candidate) {
      await viewerPeerConnection.addIceCandidate(new RTCIceCandidate(data.signal.candidate));
    }
  }
}

/* ========================================================
 * 5. Controls & Features (Fullscreen, Audio, Chat, Stats)
 * ======================================================== */
function toggleFullscreen() {
  const wrap = document.getElementById('viewerPlayerWrap');
  const video = document.getElementById('viewerVideo');
  if (!wrap) return;

  const isFs = document.fullscreenElement || document.webkitFullscreenElement || wrap.classList.contains('is-fullscreen');

  if (isFs) {
    if (document.exitFullscreen) {
      document.exitFullscreen().catch(() => {});
    } else if (document.webkitExitFullscreen) {
      document.webkitExitFullscreen();
    }
    wrap.classList.remove('is-fullscreen');
  } else {
    if (wrap.requestFullscreen) {
      wrap.requestFullscreen().catch(() => {
        if (video && video.webkitEnterFullscreen) {
          video.webkitEnterFullscreen();
        } else {
          wrap.classList.add('is-fullscreen');
        }
      });
    } else if (wrap.webkitRequestFullscreen) {
      wrap.webkitRequestFullscreen();
    } else if (video && video.webkitEnterFullscreen) {
      video.webkitEnterFullscreen();
    } else {
      wrap.classList.add('is-fullscreen');
    }
  }
}

document.addEventListener('fullscreenchange', handleFullscreenStateChange);
document.addEventListener('webkitfullscreenchange', handleFullscreenStateChange);

function handleFullscreenStateChange() {
  const isFs = !!(document.fullscreenElement || document.webkitFullscreenElement);
  const wrap = document.getElementById('viewerPlayerWrap');
  if (wrap) {
    if (isFs) {
      wrap.classList.add('is-fullscreen');
    } else {
      wrap.classList.remove('is-fullscreen');
    }
  }
  showHud(4000);
}

function toggleViewerAudio() {
  const video = document.getElementById('viewerVideo');
  if (!video) return;
  video.muted = !video.muted;
  const btn = document.getElementById('btnAudioToggle');
  if (btn) {
    if (video.muted) {
      btn.innerHTML = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="1" y1="1" x2="23" y2="23"></line><path d="M9 9v3a3 3 0 0 0 5.12 2.12M15 9.34V4a3 3 0 0 0-5.94-.6"></path><path d="M17 16.95A7 7 0 0 1 5 12v-2m14 0v2a7 7 0 0 1-.11 1.23"></path><line x1="12" y1="19" x2="12" y2="23"></line><line x1="8" y1="23" x2="16" y2="23"></line></svg>`;
      showToast('Suara dibisukan');
    } else {
      btn.innerHTML = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon><path d="M19.07 4.93a10 10 0 0 1 0 14.14M15.54 8.46a5 5 0 0 1 0 7.07"></path></svg>`;
      showToast('Suara aktif');
    }
  }
}

function toggleViewerChatDrawer() {
  const drawer = document.getElementById('viewerChatDrawer');
  if (!drawer) return;
  drawer.style.display = drawer.style.display === 'none' ? 'flex' : 'none';
}

function sendChat(role) {
  const input = document.getElementById(role === 'host' ? 'hostChatInput' : 'viewerChatInput');
  if (!input) return;
  const text = input.value.trim();
  if (!text) return;
  ws.send(JSON.stringify({ type: 'chat-message', text }));
  input.value = '';
}

function renderChatMessage(msg) {
  const container = document.getElementById(currentRole === 'host' ? 'hostChatBox' : 'viewerChatBox');
  if (!container) return;
  const item = document.createElement('div');
  item.className = 'chat-msg';
  const senderName = msg.sender || 'Pesan';
  const isHostSender = senderName.toLowerCase().includes('host');
  const badgeClass = isHostSender ? 'host' : 'viewer';
  const badgeLabel = isHostSender ? 'Host' : 'Viewer';

  item.innerHTML = `
    <div class="chat-msg-header">
      <span class="sender-badge ${badgeClass}">${escapeHtml(badgeLabel)}</span>
      <span class="chat-time">${escapeHtml(msg.time || '')}</span>
    </div>
    <div class="chat-msg-text">${escapeHtml(msg.text || '')}</div>
  `;
  container.appendChild(item);
  container.scrollTop = container.scrollHeight;
}

function startStatsMonitor(pc) {
  setInterval(async () => {
    if (!pc || pc.connectionState !== 'connected') return;
    const stats = await pc.getStats();
    stats.forEach((report) => {
      if (report.type === 'inbound-rtp' && report.kind === 'video') {
        const fps = report.framesPerSecond || 0;
        const width = report.frameWidth || 0;
        const height = report.frameHeight || 0;
        if (width > 0) {
          const pill = document.getElementById('viewerStatsPill');
          if (pill) {
            pill.textContent = `${width}x${height} @ ${Math.round(fps)} FPS`;
          }
        }
      }
    });
  }, 2000);
}

function copyShareLink() {
  if (!activeRoomId) return;
  const link = `${window.location.origin}/?room=${activeRoomId}`;
  navigator.clipboard.writeText(link).then(() => {
    showToast('Tautan berhasil disalin ke papan klip');
  });
}

function switchTab(mode) {
  document.body.classList.remove('is-watching');
  const isHost = mode === 'host';
  const isVoice = mode === 'voice';
  const isViewer = !isHost && !isVoice;

  const hostBtn = document.getElementById('tabHostBtn');
  const viewerBtn = document.getElementById('tabViewerBtn');
  const voiceBtn = document.getElementById('tabVoiceBtn');

  if (hostBtn) {
    hostBtn.className = isHost ? 'segment-btn active' : 'segment-btn';
    hostBtn.setAttribute('aria-selected', isHost ? 'true' : 'false');
  }
  if (viewerBtn) {
    viewerBtn.className = isViewer ? 'segment-btn active' : 'segment-btn';
    viewerBtn.setAttribute('aria-selected', isViewer ? 'true' : 'false');
  }
  if (voiceBtn) {
    voiceBtn.className = isVoice ? 'segment-btn active' : 'segment-btn';
    voiceBtn.setAttribute('aria-selected', isVoice ? 'true' : 'false');
  }

  const hostSec = document.getElementById('hostSection');
  const viewerSec = document.getElementById('viewerSection');
  const voiceSec = document.getElementById('voiceSection');
  if (hostSec) hostSec.style.display = isHost ? 'block' : 'none';
  if (viewerSec) viewerSec.style.display = isViewer ? 'block' : 'none';
  if (voiceSec) voiceSec.style.display = isVoice ? 'block' : 'none';
}

function showToast(text, type = 'info') {
  const container = document.getElementById('toastContainer');
  const t = document.createElement('div');
  t.className = 'toast';
  t.textContent = text;
  container.appendChild(t);
  setTimeout(() => {
    t.style.opacity = '0';
    setTimeout(() => t.remove(), 300);
  }, 3500);
}

function escapeHtml(str) {
  const div = document.createElement('div');
  div.textContent = str;
  return div.innerHTML;
}

/* ========================================================
 * 6. Simplified Controls: Mic, Camera & Dragging
 * ======================================================== */
async function toggleSelfMic() {
  if (!isMicActive) {
    // Nyalakan Mikrofon
    if (!localMicStream) {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        showToast('Peramban ini tidak mendukung akses mikrofon.', 'error');
        return;
      }
      try {
        localMicStream = await navigator.mediaDevices.getUserMedia({ audio: true });
      } catch (err) {
        console.error('Akses mic gagal:', err);
        showToast('Gagal mengakses mikrofon: ' + (err.message || 'Izin ditolak'), 'error');
        return;
      }

      const audioTrack = localMicStream.getAudioTracks()[0];
      if (currentRole === 'viewer' && viewerPeerConnection) {
        viewerPeerConnection.addTrack(audioTrack, localMicStream);
        try {
          const offer = await viewerPeerConnection.createOffer();
          await viewerPeerConnection.setLocalDescription(offer);
          ws.send(JSON.stringify({
            type: 'signal',
            signal: { sdp: viewerPeerConnection.localDescription }
          }));
        } catch (e) {
          console.warn('Renegotiate mic offer error:', e);
        }
      } else if (currentRole === 'host') {
        peerConnections.forEach(async (pc, vId) => {
          pc.addTrack(audioTrack, localMicStream);
          try {
            const offer = await pc.createOffer();
            await pc.setLocalDescription(offer);
            ws.send(JSON.stringify({
              type: 'signal',
              targetViewerId: vId,
              signal: { sdp: pc.localDescription }
            }));
          } catch (e) {}
        });
      }
    } else {
      localMicStream.getAudioTracks().forEach(t => t.enabled = true);
    }
    isMicActive = true;
    updateMicButtonsUI(true);
    startVoiceActivityDetection(localMicStream, currentRole === 'viewer' ? 'selfFacecamBubble' : 'hostSelfBubble');
    showToast('Mikrofon aktif.');
  } else {
    // Matikan Mikrofon (Bisu)
    if (localMicStream) {
      localMicStream.getAudioTracks().forEach(t => t.enabled = false);
    }
    isMicActive = false;
    updateMicButtonsUI(false);
    stopVoiceActivityDetection('selfFacecamBubble');
    stopVoiceActivityDetection('hostSelfBubble');
    showToast('Mikrofon dibisukan.');
  }
}

function updateMicButtonsUI(isActive) {
  const viewerMicBtn = document.getElementById('btnMicToggle');
  const hostMicBtn = document.getElementById('btnHostMicToggle');
  const hostMicLabel = document.getElementById('hostMicBtnLabel');

  const unmutedSvg = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z"></path><path d="M19 10v2a7 7 0 0 1-14 0v-2"></path><line x1="12" y1="19" x2="12" y2="23"></line><line x1="8" y1="23" x2="16" y2="23"></line></svg>`;
  const mutedSvg = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="1" y1="1" x2="23" y2="23"></line><path d="M9 9v3a3 3 0 0 0 5.12 2.12M15 9.34V4a3 3 0 0 0-5.94-.6"></path><path d="M17 16.95A7 7 0 0 1 5 12v-2m14 0v2a7 7 0 0 1-.11 1.23"></path><line x1="12" y1="19" x2="12" y2="23"></line><line x1="8" y1="23" x2="16" y2="23"></line></svg>`;

  if (viewerMicBtn) {
    if (isActive) {
      viewerMicBtn.classList.remove('is-muted');
      viewerMicBtn.classList.add('is-active');
      viewerMicBtn.innerHTML = unmutedSvg;
      viewerMicBtn.title = 'Mikrofon: Aktif (Klik untuk Bisu)';
    } else {
      viewerMicBtn.classList.remove('is-active');
      viewerMicBtn.classList.add('is-muted');
      viewerMicBtn.innerHTML = mutedSvg;
      viewerMicBtn.title = 'Mikrofon: Bisu (Klik untuk Bicara)';
    }
  }

  if (hostMicBtn) {
    const hostIcon = hostMicBtn.querySelector('svg');
    if (hostIcon) {
      hostIcon.outerHTML = isActive
        ? unmutedSvg.replace('width="18" height="18"', 'width="14" height="14"')
        : mutedSvg.replace('width="18" height="18"', 'width="14" height="14"');
    }
    if (hostMicLabel) hostMicLabel.textContent = isActive ? 'Mic: Aktif' : 'Mic: Mati';
    if (isActive) {
      hostMicBtn.classList.add('active');
    } else {
      hostMicBtn.classList.remove('active');
    }
  }
}

async function toggleFacecam() {
  if (isFacecamActive) {
    stopFacecam();
  } else {
    await startFacecam();
  }
}

async function startFacecam() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    showToast('Peramban ini tidak mendukung akses kamera webcam.', 'error');
    return;
  }

  let camStream;
  try {
    camStream = await navigator.mediaDevices.getUserMedia({
      video: {
        facingMode: currentCamFacingMode,
        width: { ideal: 480 },
        height: { ideal: 480 }
      }
    });
  } catch (vErr) {
    console.error('Camera access failed:', vErr);
    showToast('Gagal mengakses kamera: ' + (vErr.message || 'Izin ditolak'), 'error');
    return;
  }

  localCamStream = camStream;
  isFacecamActive = true;

  // Show self preview
  if (currentRole === 'viewer') {
    const selfVideo = document.getElementById('selfFacecamVideo');
    const selfBubble = document.getElementById('selfFacecamBubble');
    if (selfVideo) selfVideo.srcObject = localCamStream;
    if (selfBubble) selfBubble.style.display = 'flex';

    if (viewerPeerConnection) {
      localCamStream.getTracks().forEach((track) => {
        viewerPeerConnection.addTrack(track, localCamStream);
      });
      try {
        const offer = await viewerPeerConnection.createOffer();
        await viewerPeerConnection.setLocalDescription(offer);
        ws.send(JSON.stringify({
          type: 'signal',
          signal: { sdp: viewerPeerConnection.localDescription }
        }));
      } catch (negErr) {
        console.warn('Renegotiation error:', negErr);
      }
    }
  } else if (currentRole === 'host') {
    const hostSelfVideo = document.getElementById('hostSelfCamVideo');
    const hostSelfBubble = document.getElementById('hostSelfBubble');
    if (hostSelfVideo) hostSelfVideo.srcObject = localCamStream;
    if (hostSelfBubble) hostSelfBubble.style.display = 'flex';

    for (const [vId, pc] of peerConnections.entries()) {
      localCamStream.getTracks().forEach((track) => {
        pc.addTrack(track, localCamStream);
      });
      try {
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        ws.send(JSON.stringify({
          type: 'signal',
          targetViewerId: vId,
          signal: { sdp: pc.localDescription }
        }));
      } catch (negErr) {
        console.warn('Host camera renegotiation error:', negErr);
      }
    }
  }

  updateCameraButtonsUI(true);

  // Notify peer(s)
  const camVideoTrack = localCamStream.getVideoTracks()[0];
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({
      type: 'facecam-status',
      enabled: true,
      camTrackId: camVideoTrack ? camVideoTrack.id : null
    }));
  }

  showToast('Kamera aktif.');
}

function stopFacecam() {
  if (localCamStream) {
    localCamStream.getTracks().forEach((t) => t.stop());
    localCamStream = null;
  }
  isFacecamActive = false;

  // Hide self preview
  const selfBubble = document.getElementById('selfFacecamBubble');
  if (selfBubble) selfBubble.style.display = 'none';
  const selfVideo = document.getElementById('selfFacecamVideo');
  if (selfVideo) selfVideo.srcObject = null;

  const hostSelfBubble = document.getElementById('hostSelfBubble');
  if (hostSelfBubble) hostSelfBubble.style.display = 'none';
  const hostSelfVideo = document.getElementById('hostSelfCamVideo');
  if (hostSelfVideo) hostSelfVideo.srcObject = null;

  updateCameraButtonsUI(false);

  // Notify peer(s)
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({
      type: 'facecam-status',
      enabled: false
    }));
  }

  showToast('Kamera dimatikan.');
}

function updateCameraButtonsUI(isActive) {
  const viewerCamBtn = document.getElementById('btnCameraToggle');
  const hostCamBtn = document.getElementById('btnHostCameraToggle');
  const hostCamLabel = document.getElementById('hostCameraBtnLabel');

  const onSvg = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M23 7l-7 5 7 5V7z"></path><rect x="1" y="5" width="15" height="14" rx="2" ry="2"></rect></svg>`;
  const offSvg = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M16 16v1a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h2m5.66 0H14a2 2 0 0 1 2 2v3.34l1 1L23 7v10"></path><line x1="1" y1="1" x2="23" y2="23"></line></svg>`;

  if (viewerCamBtn) {
    if (isActive) {
      viewerCamBtn.classList.add('is-active');
      viewerCamBtn.innerHTML = onSvg;
      viewerCamBtn.title = 'Kamera: Aktif (Klik untuk Matikan)';
    } else {
      viewerCamBtn.classList.remove('is-active');
      viewerCamBtn.innerHTML = offSvg;
      viewerCamBtn.title = 'Kamera: Mati (Klik untuk Nyalakan)';
    }
  }

  if (hostCamBtn) {
    const hostIcon = hostCamBtn.querySelector('svg');
    if (hostIcon) {
      hostIcon.outerHTML = isActive
        ? onSvg.replace('width="18" height="18"', 'width="14" height="14"')
        : offSvg.replace('width="18" height="18"', 'width="14" height="14"');
    }
    if (hostCamLabel) hostCamLabel.textContent = isActive ? 'Kamera: Aktif' : 'Kamera: Mati';
    if (isActive) {
      hostCamBtn.classList.add('active');
    } else {
      hostCamBtn.classList.remove('active');
    }
  }
}

async function flipFacecamCamera() {
  if (!localCamStream) return;
  currentCamFacingMode = (currentCamFacingMode === 'user') ? 'environment' : 'user';

  const oldVideoTrack = localCamStream.getVideoTracks()[0];
  if (oldVideoTrack) oldVideoTrack.stop();

  try {
    const newStream = await navigator.mediaDevices.getUserMedia({
      video: {
        facingMode: currentCamFacingMode,
        width: { ideal: 480 },
        height: { ideal: 480 }
      }
    });
    const newVideoTrack = newStream.getVideoTracks()[0];

    // Replace track in senders
    if (currentRole === 'viewer' && viewerPeerConnection) {
      const sender = viewerPeerConnection.getSenders().find(s => s.track && s.track.kind === 'video' && s.track !== localStream?.getVideoTracks()[0]);
      if (sender) sender.replaceTrack(newVideoTrack);
    } else if (currentRole === 'host') {
      peerConnections.forEach((pc) => {
        const sender = pc.getSenders().find(s => s.track && s.track.kind === 'video' && s.track !== localStream?.getVideoTracks()[0]);
        if (sender) sender.replaceTrack(newVideoTrack);
      });
    }

    localCamStream.removeTrack(oldVideoTrack);
    localCamStream.addTrack(newVideoTrack);

    const selfVideo = document.getElementById('selfFacecamVideo');
    if (selfVideo) {
      selfVideo.srcObject = localCamStream;
      selfVideo.style.transform = currentCamFacingMode === 'user' ? 'scaleX(-1)' : 'none';
    }

    showToast(currentCamFacingMode === 'user' ? 'Kamera depan aktif' : 'Kamera belakang aktif');
  } catch (err) {
    console.error('Flip camera failed:', err);
    showToast('Gagal memutar kamera: ' + err.message, 'error');
  }
}

function togglePartnerBubbleVisibility() {
  const bubble = document.getElementById('partnerFacecamBubble');
  if (bubble) {
    bubble.style.display = bubble.style.display === 'none' ? 'flex' : 'none';
  }
}

function handleFacecamStatus(data) {
  if (data.enabled) {
    partnerCamTrackId = data.camTrackId;
    if (currentRole === 'viewer') {
      const bubble = document.getElementById('partnerFacecamBubble');
      const label = document.getElementById('partnerFacecamLabel');
      if (label) label.textContent = data.from === 'host' ? 'Host' : 'Viewer';
      if (bubble) bubble.style.display = 'flex';
      showToast(data.from === 'host' ? 'Host menyalakan kamera.' : 'Viewer menyalakan kamera.');
    } else if (currentRole === 'host') {
      const bubble = document.getElementById('hostPartnerBubble');
      if (bubble) bubble.style.display = 'flex';
      showToast('Viewer menyalakan kamera.');
    }
  } else {
    partnerCamTrackId = null;
    if (currentRole === 'viewer') {
      const bubble = document.getElementById('partnerFacecamBubble');
      const video = document.getElementById('partnerFacecamVideo');
      if (bubble) bubble.style.display = 'none';
      if (video) video.srcObject = null;
      showToast(data.from === 'host' ? 'Host mematikan kamera.' : 'Viewer mematikan kamera.');
    } else if (currentRole === 'host') {
      const bubble = document.getElementById('hostPartnerBubble');
      const video = document.getElementById('hostPartnerCamVideo');
      if (bubble) bubble.style.display = 'none';
      if (video) video.srcObject = null;
      showToast('Viewer mematikan kamera.');
    }
  }
}

function makeDraggable(el) {
  if (!el) return;
  const handle = el.querySelector('[data-drag-handle]') || el;

  let isDragging = false;
  let startX = 0, startY = 0;
  let initialLeft = 0, initialTop = 0;

  function onPointerDown(e) {
    if (e.target.closest('button')) return;

    e.preventDefault();
    e.stopPropagation();

    isDragging = true;
    startX = e.clientX ?? (e.touches && e.touches[0] ? e.touches[0].clientX : 0);
    startY = e.clientY ?? (e.touches && e.touches[0] ? e.touches[0].clientY : 0);

    const rect = el.getBoundingClientRect();
    const parent = el.parentElement;
    if (!parent) return;
    const parentRect = parent.getBoundingClientRect();

    initialLeft = rect.left - parentRect.left;
    initialTop = rect.top - parentRect.top;

    el.style.bottom = 'auto';
    el.style.right = 'auto';
    el.style.left = `${initialLeft}px`;
    el.style.top = `${initialTop}px`;

    document.addEventListener('pointermove', onPointerMove, { passive: false });
    document.addEventListener('pointerup', onPointerUp);
    document.addEventListener('touchmove', onPointerMove, { passive: false });
    document.addEventListener('touchend', onPointerUp);
  }

  function onPointerMove(e) {
    if (!isDragging) return;
    e.preventDefault();
    e.stopPropagation();

    const clientX = e.clientX ?? (e.touches && e.touches[0] ? e.touches[0].clientX : 0);
    const clientY = e.clientY ?? (e.touches && e.touches[0] ? e.touches[0].clientY : 0);

    const deltaX = clientX - startX;
    const deltaY = clientY - startY;

    const parent = el.parentElement;
    if (!parent) return;
    const parentRect = parent.getBoundingClientRect();
    const elWidth = el.offsetWidth;
    const elHeight = el.offsetHeight;

    let newLeft = initialLeft + deltaX;
    let newTop = initialTop + deltaY;

    const maxLeft = Math.max(0, parentRect.width - elWidth - 4);
    const maxTop = Math.max(0, parentRect.height - elHeight - 4);

    if (newLeft < 4) newLeft = 4;
    if (newLeft > maxLeft) newLeft = maxLeft;
    if (newTop < 4) newTop = 4;
    if (newTop > maxTop) newTop = maxTop;

    el.style.left = `${newLeft}px`;
    el.style.top = `${newTop}px`;
  }

  function onPointerUp() {
    if (!isDragging) return;
    isDragging = false;
    document.removeEventListener('pointermove', onPointerMove);
    document.removeEventListener('pointerup', onPointerUp);
    document.removeEventListener('touchmove', onPointerMove);
    document.removeEventListener('touchend', onPointerUp);
  }

  handle.addEventListener('pointerdown', onPointerDown);
  handle.addEventListener('touchstart', onPointerDown, { passive: false });
}

/* ========================================================
 * 7. Web Audio Voice Activity Detector (Active Speaker)
 * ======================================================== */
const voiceDetectors = new Map();

function startVoiceActivityDetection(stream, bubbleId) {
  stopVoiceActivityDetection(bubbleId);
  if (!stream || !stream.getAudioTracks || stream.getAudioTracks().length === 0) return;

  try {
    const audioCtx = getSharedVoiceAudioCtx();
    if (!audioCtx) return;
    const sourceNode = audioCtx.createMediaStreamSource(stream);
    const analyserNode = audioCtx.createAnalyser();
    analyserNode.fftSize = 256;
    analyserNode.smoothingTimeConstant = 0.4;
    sourceNode.connect(analyserNode);

    const bufferLength = analyserNode.frequencyBinCount;
    const dataArray = new Uint8Array(bufferLength);
    let releaseTimeout = null;

    const intervalId = setInterval(() => {
      analyserNode.getByteFrequencyData(dataArray);
      let sum = 0;
      for (let i = 0; i < bufferLength; i++) {
        sum += dataArray[i];
      }
      const avg = sum / bufferLength;
      const bubbleEl = document.getElementById(bubbleId);

      // Volume threshold for active speaker
      if (avg > 14) {
        if (releaseTimeout) {
          clearTimeout(releaseTimeout);
          releaseTimeout = null;
        }
        if (bubbleEl && !bubbleEl.classList.contains('is-speaking')) {
          bubbleEl.classList.add('is-speaking');
        }
      } else {
        if (bubbleEl && bubbleEl.classList.contains('is-speaking') && !releaseTimeout) {
          releaseTimeout = setTimeout(() => {
            if (bubbleEl) bubbleEl.classList.remove('is-speaking');
            releaseTimeout = null;
          }, 350);
        }
      }
    }, 100);

    voiceDetectors.set(bubbleId, {
      sourceNode,
      analyserNode,
      intervalId,
      clearHang: () => { if (releaseTimeout) clearTimeout(releaseTimeout); }
    });
  } catch (err) {
    console.warn('Voice activity detection could not start:', err);
  }
}

function stopVoiceActivityDetection(bubbleId) {
  const detector = voiceDetectors.get(bubbleId);
  if (detector) {
    clearInterval(detector.intervalId);
    if (detector.clearHang) detector.clearHang();
    try {
      detector.sourceNode.disconnect();
      detector.analyserNode.disconnect();
    } catch (e) {}
    voiceDetectors.delete(bubbleId);
  }
  const bubbleEl = document.getElementById(bubbleId);
  if (bubbleEl) bubbleEl.classList.remove('is-speaking');
}

function stopAllVoiceActivityDetection() {
  for (const bubbleId of voiceDetectors.keys()) {
    stopVoiceActivityDetection(bubbleId);
  }
}

/* ========================================================
 * 8. Keyboard Shortcuts (21st.dev Utility Pattern)
 *    F: Fullscreen | M: Suara Film | D: Mic | C/V: Kamera
 * ======================================================== */
function initKeyboardShortcuts() {
  window.addEventListener('keydown', (e) => {
    const activeEl = document.activeElement;
    const isTyping = activeEl && (activeEl.tagName === 'INPUT' || activeEl.tagName === 'TEXTAREA' || activeEl.tagName === 'SELECT' || activeEl.isContentEditable);

    if (e.key === 'Escape') {
      const settingsPop = document.getElementById('voiceSettingsPopover');
      if (settingsPop && settingsPop.style.display !== 'none') {
        toggleVoiceSettings(false);
        return;
      }
      const voiceChat = document.getElementById('voiceChatDrawer');
      if (voiceChat && voiceChat.style.display !== 'none') {
        toggleVoiceChatDrawer(false);
        return;
      }
      const pbModal = document.getElementById('photoboothModal');
      if (pbModal && pbModal.style.display !== 'none') {
        closePhotoboothModal();
        return;
      }
      return;
    }

    if (isTyping) return;
    if (e.ctrlKey || e.altKey || e.metaKey) return;

    const key = e.key.toLowerCase();

    // Voice room dedicated shortcuts (Discord-style)
    if (currentRole === 'voice' && voiceState.active) {
      if (e.code === 'Space' && voiceState.pushToTalk) {
        if (activeEl && (activeEl.tagName === 'BUTTON' || activeEl.tagName === 'A')) return;
        e.preventDefault();
        if (!e.repeat) handleVoicePttDown();
        return;
      }
      if (key === 'd') {
        e.preventDefault();
        toggleVoiceMute();
      } else if (key === 'm') {
        e.preventDefault();
        toggleVoiceDeafen();
      }
      return;
    }

    if (key === 'f') {
      e.preventDefault();
      toggleFullscreen();
    } else if (key === 'm') {
      e.preventDefault();
      toggleViewerAudio();
    } else if (key === 'd') {
      e.preventDefault();
      toggleSelfMic();
    } else if (key === 'c' || key === 'v') {
      e.preventDefault();
      toggleFacecam();
    } else if (key === 'p') {
      e.preventDefault();
      triggerPhotobooth();
    }
  });

  window.addEventListener('keyup', (e) => {
    if (currentRole === 'voice' && voiceState.active && voiceState.pushToTalk && e.code === 'Space') {
      handleVoicePttUp();
    }
  });

  window.addEventListener('blur', () => {
    if (currentRole === 'voice' && voiceState.active && voiceState.pushToTalk && voiceState.pttHolding) {
      handleVoicePttUp();
    }
  });
}

/* ========================================================
 * 9. Rollbooth Memories Studio Engine (rollbooth.com Concept)
 * ======================================================== */
let rollboothConfig = {
  layout: 'strip',       // 'strip' | 'grid' | 'polaroid'
  frameColor: 'white',   // 'white' | 'cream' | 'noir' | 'pink' | 'matcha'
  filter: 'vintage',     // 'vintage' | 'normal' | 'bw' | 'sunset'
  caption: 'Movie Night Memories'
};

let rollboothSnaps = []; // Array of 3 snapshots: [{ movie, cam1, cam2 }, ...]
let isPhotoboothCountingDown = false;
let currentPhotoboothBlob = null;
let currentPhotoboothDataUrl = null;

function triggerPhotobooth() {
  if (isPhotoboothCountingDown) return;
  isPhotoboothCountingDown = true;
  rollboothSnaps = [];

  const overlay = document.getElementById('photoboothCountdownOverlay');
  const countText = document.getElementById('photoboothCountText');
  const stepBadge = document.getElementById('photoboothStepBadge');
  const hintText = document.getElementById('photoboothHintText');
  const modal = document.getElementById('photoboothModal');

  if (modal) modal.style.display = 'none';
  if (overlay) overlay.style.display = 'flex';

  // Step 1: Snapshot 1 (Bersiap)
  if (stepBadge) stepBadge.textContent = 'Foto 1 dari 3: Bersiap!';
  if (hintText) hintText.textContent = 'Pose pertama bersama adegan film!';

  runCountdownStep(3, () => {
    rollboothSnaps[0] = grabCurrentSnap();

    // Step 2: Snapshot 2 (Ganti Pose)
    setTimeout(() => {
      if (stepBadge) stepBadge.textContent = 'Foto 2 dari 3: Ganti Pose!';
      if (hintText) hintText.textContent = 'Ganti ekspresi atau gaya baru!';

      runCountdownStep(2, () => {
        rollboothSnaps[1] = grabCurrentSnap();

        // Step 3: Snapshot 3 (Pose Terakhir)
        setTimeout(() => {
          if (stepBadge) stepBadge.textContent = 'Foto 3 dari 3: Senyum!';
          if (hintText) hintText.textContent = 'Pose terbaik terakhir!';

          runCountdownStep(2, () => {
            rollboothSnaps[2] = grabCurrentSnap();

            // Finish all 3 snaps
            if (overlay) overlay.style.display = 'none';
            isPhotoboothCountingDown = false;

            // Open Rollbooth Studio Modal
            if (modal) modal.style.display = 'flex';
            renderRollboothCanvas();
            showToast('3 Foto berhasil diambil! Selamat berkreasi di Rollbooth Studio.');
          });
        }, 600);
      });
    }, 600);
  });
}

function runCountdownStep(startCount, onFinish) {
  const countText = document.getElementById('photoboothCountText');
  const flash = document.getElementById('photoboothShutterFlash');
  let current = startCount;
  if (countText) countText.textContent = current;

  const timer = setInterval(() => {
    current--;
    if (current > 0) {
      if (countText) countText.textContent = current;
    } else {
      clearInterval(timer);
      if (countText) countText.textContent = 'FLASH!';

      // Trigger Flash & Sound
      if (flash) {
        flash.classList.remove('flash-active');
        void flash.offsetWidth;
        flash.classList.add('flash-active');
        setTimeout(() => flash.classList.remove('flash-active'), 350);
      }
      playShutterSound();

      setTimeout(onFinish, 120);
    }
  }, 900);
}

function createAtmosphericFallbackCanvas(stepIdx) {
  const c = document.createElement('canvas');
  c.width = 640;
  c.height = 480;
  const ctx = c.getContext('2d');

  const palettes = [
    ['#0b132b', '#1c2541', '#1f6feb'],
    ['#0f172a', '#1e3a8a', '#388bfd'],
    ['#111827', '#1d4ed8', '#58a6ff']
  ];
  const pal = palettes[stepIdx % palettes.length];

  const grad = ctx.createLinearGradient(0, 0, c.width, c.height);
  grad.addColorStop(0, pal[0]);
  grad.addColorStop(0.55, pal[1]);
  grad.addColorStop(1, pal[2]);
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, c.width, c.height);

  // Subtle ambient glow
  const radial = ctx.createRadialGradient(c.width * 0.72, c.height * 0.3, 20, c.width * 0.72, c.height * 0.3, 240);
  radial.addColorStop(0, 'rgba(121, 192, 255, 0.32)');
  radial.addColorStop(1, 'rgba(121, 192, 255, 0)');
  ctx.fillStyle = radial;
  ctx.fillRect(0, 0, c.width, c.height);

  ctx.fillStyle = 'rgba(240, 246, 252, 0.88)';
  ctx.font = '700 22px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText('SCREENCAST × ROLLBOOTH', c.width / 2, c.height / 2 - 6);
  ctx.fillStyle = 'rgba(156, 167, 180, 0.85)';
  ctx.font = '500 14px ui-monospace, Menlo, Consolas, monospace';
  ctx.fillText('POSE 0' + ((stepIdx % 3) + 1) + ' · STUDIO PREVIEW', c.width / 2, c.height / 2 + 22);
  ctx.textAlign = 'left';
  return c;
}

function grabCurrentSnap() {
  const movieVid = (currentRole === 'host')
    ? document.getElementById('hostPreviewVideo')
    : document.getElementById('viewerVideo');
  const cam1 = (currentRole === 'host')
    ? document.getElementById('hostSelfCamVideo')
    : document.getElementById('selfFacecamVideo');
  const cam2 = (currentRole === 'host')
    ? document.getElementById('hostPartnerCamVideo')
    : document.getElementById('partnerFacecamVideo');

  function copyVideo(video) {
    if (!video || video.videoWidth === 0 || video.readyState < 2) return null;
    const c = document.createElement('canvas');
    c.width = video.videoWidth;
    c.height = video.videoHeight;
    const ctx = c.getContext('2d');
    ctx.drawImage(video, 0, 0);
    return c;
  }

  const movieCanvas = copyVideo(movieVid);
  const cam1Canvas = copyVideo(cam1);
  const cam2Canvas = copyVideo(cam2);
  const fallback = (!movieCanvas && !cam1Canvas && !cam2Canvas)
    ? createAtmosphericFallbackCanvas(rollboothSnaps.length)
    : null;

  return {
    movie: movieCanvas || cam1Canvas || fallback,
    cam1: cam1Canvas || movieCanvas || fallback,
    cam2: cam2Canvas
  };
}

async function openRollboothStudio() {
  // If user is on the landing page without an active camera, try starting webcam for real 3-pose photos
  if (!localCamStream && navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {
    try {
      localCamStream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: currentFacingMode, width: { ideal: 640 }, height: { ideal: 480 } },
        audio: false
      });
      isCameraActive = true;
      const selfVideo = (currentRole === 'host')
        ? document.getElementById('hostSelfCamVideo')
        : document.getElementById('selfFacecamVideo');
      if (selfVideo) {
        selfVideo.srcObject = localCamStream;
        await selfVideo.play().catch(() => {});
      }
      updateCameraButtonsUI(true);
    } catch (e) {
      // Proceed with atmospheric studio fallback canvas if camera permission is declined
    }
  }
  triggerPhotobooth();
}

function setSampleLayout(layout) {
  const card = document.getElementById('sampleStripCard');
  if (!card) return;
  card.classList.remove('layout-strip', 'layout-grid', 'layout-polaroid');
  card.classList.add('layout-' + layout);
  document.querySelectorAll('[data-sample-layout]').forEach(btn => {
    btn.classList.toggle('active', btn.getAttribute('data-sample-layout') === layout);
  });
}

function setSampleFrame(frame) {
  const card = document.getElementById('sampleStripCard');
  if (!card) return;
  card.classList.remove('frame-white', 'frame-cream', 'frame-noir', 'frame-pink', 'frame-matcha');
  card.classList.add('frame-' + frame);
  document.querySelectorAll('[data-sample-frame]').forEach(btn => {
    btn.classList.toggle('active', btn.getAttribute('data-sample-frame') === frame);
  });
}

function setSampleFilter(filter) {
  const card = document.getElementById('sampleStripCard');
  if (!card) return;
  card.classList.remove('filter-vintage', 'filter-normal', 'filter-bw', 'filter-sunset');
  card.classList.add('filter-' + filter);
  document.querySelectorAll('[data-sample-filter]').forEach(btn => {
    btn.classList.toggle('active', btn.getAttribute('data-sample-filter') === filter);
  });
}

function playShutterSound() {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(850, ctx.currentTime);
    osc.frequency.exponentialRampToValueAtTime(120, ctx.currentTime + 0.07);
    gain.gain.setValueAtTime(0.4, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.01, ctx.currentTime + 0.07);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.07);

    setTimeout(() => {
      try {
        const osc2 = ctx.createOscillator();
        const gain2 = ctx.createGain();
        osc2.type = 'square';
        osc2.frequency.setValueAtTime(360, ctx.currentTime);
        osc2.frequency.exponentialRampToValueAtTime(80, ctx.currentTime + 0.06);
        gain2.gain.setValueAtTime(0.25, ctx.currentTime);
        gain2.gain.exponentialRampToValueAtTime(0.01, ctx.currentTime + 0.06);
        osc2.connect(gain2);
        gain2.connect(ctx.destination);
        osc2.start();
        osc2.stop(ctx.currentTime + 0.06);
      } catch (e) {}
    }, 70);
  } catch (e) {}
}

/* ========================================================
 * Rollbooth Studio Live Controls (Layout, Color, Filter, Caption)
 * ======================================================== */
function setRollboothLayout(layout) {
  rollboothConfig.layout = layout;
  ['layoutBtnStrip', 'layoutBtnGrid', 'layoutBtnPolaroid'].forEach(id => {
    const btn = document.getElementById(id);
    if (btn) btn.classList.remove('active');
  });
  if (layout === 'strip') document.getElementById('layoutBtnStrip')?.classList.add('active');
  if (layout === 'grid') document.getElementById('layoutBtnGrid')?.classList.add('active');
  if (layout === 'polaroid') document.getElementById('layoutBtnPolaroid')?.classList.add('active');
  renderRollboothCanvas();
}

function setRollboothColor(color) {
  rollboothConfig.frameColor = color;
  document.querySelectorAll('.color-swatch-btn').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.color === color);
  });
  renderRollboothCanvas();
}

function setRollboothFilter(filter) {
  rollboothConfig.filter = filter;
  ['filterBtnVintage', 'filterBtnNormal', 'filterBtnBw', 'filterBtnSunset'].forEach(id => {
    const btn = document.getElementById(id);
    if (btn) btn.classList.remove('active');
  });
  if (filter === 'vintage') document.getElementById('filterBtnVintage')?.classList.add('active');
  if (filter === 'normal') document.getElementById('filterBtnNormal')?.classList.add('active');
  if (filter === 'bw') document.getElementById('filterBtnBw')?.classList.add('active');
  if (filter === 'sunset') document.getElementById('filterBtnSunset')?.classList.add('active');
  renderRollboothCanvas();
}

function setRollboothCaption(text) {
  rollboothConfig.caption = text || 'Movie Night Memories';
  renderRollboothCanvas();
}

/* ========================================================
 * Rollbooth Canvas Renderer (Retro Film Strip Aesthetic)
 * ======================================================== */
function renderRollboothCanvas() {
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');

  const themes = {
    white:  { bg: '#fbfbfb', text: '#18181b', subtext: '#71717a', border: '#e4e4e7' },
    cream:  { bg: '#f5efe6', text: '#2c231e', subtext: '#7d6f65', border: '#ded4c5' },
    noir:   { bg: '#12151d', text: '#ffffff', subtext: '#8b949e', border: '#272e3d' },
    pink:   { bg: '#ffe5ec', text: '#421d2a', subtext: '#8a4f65', border: '#f8bbd0' },
    matcha: { bg: '#d8e2dc', text: '#203328', subtext: '#5c7064', border: '#b8c5bc' }
  };

  const theme = themes[rollboothConfig.frameColor] || themes.white;

  const filters = {
    normal:  'none',
    vintage: 'sepia(0.28) contrast(1.15) brightness(1.04) saturate(1.18)',
    bw:      'grayscale(1) contrast(1.25) brightness(0.96)',
    sunset:  'sepia(0.38) hue-rotate(-12deg) contrast(1.12) saturate(1.3)'
  };
  const activeFilter = filters[rollboothConfig.filter] || 'none';

  // Date and room stamp
  const now = new Date();
  const dateStr = now.toLocaleDateString('id-ID', { year: 'numeric', month: '2-digit', day: '2-digit' }).replace(/\//g, '. ');
  const timeStr = now.toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' });
  const roomTag = activeRoomId ? `RUANG: ${activeRoomId}` : 'SCREENCAST';

  const snap1 = rollboothSnaps[0] || {};
  const snap2 = rollboothSnaps[1] || {};
  const snap3 = rollboothSnaps[2] || {};

  if (rollboothConfig.layout === 'strip') {
    // ----------------------------------------------------
    // LAYOUT 1: Iconic Vertical 3-Cut Photostrip (460x1380)
    // ----------------------------------------------------
    const W = 460;
    const H = 1380;
    canvas.width = W;
    canvas.height = H;

    // Background
    ctx.fillStyle = theme.bg;
    ctx.fillRect(0, 0, W, H);

    // Outer subtle border
    ctx.strokeStyle = theme.border;
    ctx.lineWidth = 1.5;
    ctx.strokeRect(1, 1, W - 2, H - 2);

    const padX = 26;
    const padTop = 32;
    const photoW = W - padX * 2; // 408px
    const photoH = 306;          // 4:3 ratio
    const gap = 16;

    // Photo 1 (Top: Movie Scene from Snap 1)
    const y1 = padTop;
    drawFilteredPhoto(ctx, snap1.movie, padX, y1, photoW, photoH, activeFilter, 'LAYAR UTAMA');

    // Photo 2 (Middle: Reactions from Snap 2)
    const y2 = y1 + photoH + gap;
    if (snap2.cam1 && snap2.cam2) {
      // Split side-by-side
      const halfW = (photoW - 10) / 2;
      drawFilteredPhoto(ctx, snap2.cam1, padX, y2, halfW, photoH, activeFilter, currentRole === 'host' ? 'Host' : 'Viewer');
      drawFilteredPhoto(ctx, snap2.cam2, padX + halfW + 10, y2, halfW, photoH, activeFilter, currentRole === 'host' ? 'Viewer' : 'Host');
    } else if (snap2.cam1 || snap2.cam2) {
      drawFilteredPhoto(ctx, snap2.cam1 || snap2.cam2, padX, y2, photoW, photoH, activeFilter, 'REAKSI');
    } else {
      drawFilteredPhoto(ctx, snap2.movie, padX, y2, photoW, photoH, activeFilter, 'ADEGAN II');
    }

    // Photo 3 (Bottom: Final Pose from Snap 3)
    const y3 = y2 + photoH + gap;
    if (snap3.cam1 && snap3.cam2) {
      const halfW = (photoW - 10) / 2;
      drawFilteredPhoto(ctx, snap3.cam1, padX, y3, halfW, photoH, activeFilter, currentRole === 'host' ? 'Host' : 'Viewer');
      drawFilteredPhoto(ctx, snap3.cam2, padX + halfW + 10, y3, halfW, photoH, activeFilter, currentRole === 'host' ? 'Viewer' : 'Host');
    } else if (snap3.cam1 || snap3.cam2) {
      drawFilteredPhoto(ctx, snap3.cam1 || snap3.cam2, padX, y3, photoW, photoH, activeFilter, 'SENYUM');
    } else {
      drawFilteredPhoto(ctx, snap3.movie, padX, y3, photoW, photoH, activeFilter, 'ADEGAN III');
    }

    // Strip Footer
    const footerY = y3 + photoH + 28;
    ctx.textAlign = 'center';

    // Custom Caption
    ctx.fillStyle = theme.text;
    ctx.font = '700 19px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
    ctx.fillText(rollboothConfig.caption || 'Movie Night Memories', W / 2, footerY);

    // Date & Time
    ctx.fillStyle = theme.subtext;
    ctx.font = '500 13px ui-monospace, Menlo, Consolas, monospace';
    ctx.fillText(`${dateStr} · ${timeStr} WIB`, W / 2, footerY + 28);

    // Rollbooth Branding & Barcode
    drawAestheticBarcode(ctx, W / 2 - 100, footerY + 44, 200, 32, theme.text);

    ctx.font = '800 11px ui-monospace, Menlo, Consolas, monospace';
    ctx.fillStyle = theme.text;
    ctx.fillText(`ROLLBOOTH × ${roomTag}`, W / 2, footerY + 98);
    ctx.textAlign = 'left';

  } else if (rollboothConfig.layout === 'grid') {
    // ----------------------------------------------------
    // LAYOUT 2: Korean 2×2 Grid / Life4Cuts (860x1080)
    // ----------------------------------------------------
    const W = 860;
    const H = 1080;
    canvas.width = W;
    canvas.height = H;

    ctx.fillStyle = theme.bg;
    ctx.fillRect(0, 0, W, H);
    ctx.strokeStyle = theme.border;
    ctx.lineWidth = 2;
    ctx.strokeRect(1, 1, W - 2, H - 2);

    const pad = 30;
    const gap = 16;
    const gridW = (W - pad * 2 - gap) / 2; // 392px
    const gridH = 392; // 1:1 square photo

    // Top Row
    const yTop = pad + 16;
    drawFilteredPhoto(ctx, snap1.movie, pad, yTop, gridW, gridH, activeFilter, 'LAYAR 1');
    drawFilteredPhoto(ctx, snap2.cam1 || snap1.movie, pad + gridW + gap, yTop, gridW, gridH, activeFilter, 'HOST');

    // Bottom Row
    const yBot = yTop + gridH + gap;
    drawFilteredPhoto(ctx, snap2.cam2 || snap2.cam1 || snap2.movie, pad, yBot, gridW, gridH, activeFilter, 'VIEWER');
    drawFilteredPhoto(ctx, snap3.movie || snap3.cam1, pad + gridW + gap, yBot, gridW, gridH, activeFilter, 'LAYAR 2');

    // Footer
    const footerY = yBot + gridH + 34;
    ctx.fillStyle = theme.text;
    ctx.font = '700 24px -apple-system, sans-serif';
    ctx.fillText(rollboothConfig.caption || 'Movie Night Memories', pad, footerY);

    ctx.textAlign = 'right';
    ctx.fillStyle = theme.subtext;
    ctx.font = '600 14px ui-monospace, Menlo, Consolas, monospace';
    ctx.fillText(`ROLLBOOTH · ${dateStr} · ${roomTag}`, W - pad, footerY);
    ctx.textAlign = 'left';

  } else {
    // ----------------------------------------------------
    // LAYOUT 3: Wide Polaroid Hero (920x1200)
    // ----------------------------------------------------
    const W = 920;
    const H = 1200;
    canvas.width = W;
    canvas.height = H;

    ctx.fillStyle = theme.bg;
    ctx.fillRect(0, 0, W, H);
    ctx.strokeStyle = theme.border;
    ctx.lineWidth = 2;
    ctx.strokeRect(1, 1, W - 2, H - 2);

    const pad = 36;
    const heroW = W - pad * 2;
    const heroH = Math.round(heroW * (9 / 16)); // ~477px

    // Hero Movie Scene
    drawFilteredPhoto(ctx, snap1.movie, pad, pad, heroW, heroH, activeFilter, 'LAYAR UTAMA');

    // Side-by-side reactions
    const reactY = pad + heroH + 20;
    const halfW = (heroW - 20) / 2;
    const reactH = 440;

    drawFilteredPhoto(ctx, snap2.cam1, pad, reactY, halfW, reactH, activeFilter, currentRole === 'host' ? 'Host' : 'Viewer');
    drawFilteredPhoto(ctx, snap2.cam2 || snap3.cam2, pad + halfW + 20, reactY, halfW, reactH, activeFilter, currentRole === 'host' ? 'Viewer' : 'Host');

    // Footer Polaroid
    const footerY = reactY + reactH + 34;
    ctx.fillStyle = theme.text;
    ctx.font = '700 22px -apple-system, sans-serif';
    ctx.fillText(rollboothConfig.caption || 'Movie Night Memories', pad, footerY);

    ctx.textAlign = 'right';
    ctx.fillStyle = theme.subtext;
    ctx.font = '500 14px ui-monospace, Menlo, Consolas, monospace';
    ctx.fillText(`ROLLBOOTH × SCREENCAST · ${dateStr}`, W - pad, footerY);
    ctx.textAlign = 'left';
  }

  // Update Result Image & Blob
  currentPhotoboothDataUrl = canvas.toDataURL('image/png');
  canvas.toBlob((blob) => {
    currentPhotoboothBlob = blob;
  }, 'image/png');

  const resultImg = document.getElementById('photoboothResultImg');
  if (resultImg) resultImg.src = currentPhotoboothDataUrl;
}

function drawFilteredPhoto(ctx, sourceCanvas, x, y, w, h, filterStr, label) {
  ctx.save();

  // Dark inner slot background
  ctx.fillStyle = '#06080d';
  drawRoundedRect(ctx, x, y, w, h, 6);
  ctx.fill();

  if (sourceCanvas && sourceCanvas.width > 0) {
    ctx.beginPath();
    drawRoundedRect(ctx, x, y, w, h, 6);
    ctx.clip();

    ctx.filter = filterStr;
    drawCoverCanvas(ctx, sourceCanvas, x, y, w, h);
    ctx.filter = 'none';
  } else {
    // Empty camera placeholder
    ctx.fillStyle = 'rgba(0, 0, 0, 0.25)';
    drawRoundedRect(ctx, x, y, w, h, 6);
    ctx.fill();

    ctx.textAlign = 'center';
    ctx.fillStyle = '#8b949e';
    ctx.font = '700 14px ui-monospace, Menlo, Consolas, monospace';
    ctx.fillText('ROLLBOOTH', x + w / 2, y + h / 2 - 6);
    ctx.font = '500 13px -apple-system, sans-serif';
    ctx.fillText(label || 'Foto', x + w / 2, y + h / 2 + 18);
    ctx.textAlign = 'left';
  }

  ctx.restore();

  // Thin photo outline
  ctx.strokeStyle = 'rgba(0, 0, 0, 0.15)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  drawRoundedRect(ctx, x, y, w, h, 6);
  ctx.stroke();
}

function drawCoverCanvas(ctx, img, x, y, w, h) {
  const iW = img.width;
  const iH = img.height;
  const hRatio = w / iW;
  const vRatio = h / iH;
  const ratio = Math.max(hRatio, vRatio);
  const shiftX = (w - iW * ratio) / 2;
  const shiftY = (h - iH * ratio) / 2;

  ctx.drawImage(img, 0, 0, iW, iH, x + shiftX, y + shiftY, iW * ratio, iH * ratio);
}

function drawRoundedRect(ctx, x, y, w, h, r) {
  if (ctx.roundRect) {
    ctx.roundRect(x, y, w, h, r);
  } else {
    ctx.moveTo(x + r, y);
    ctx.lineTo(x + w - r, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + r);
    ctx.lineTo(x + w, y + h - r);
    ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
    ctx.lineTo(x + r, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - r);
    ctx.lineTo(x, y + r);
    ctx.quadraticCurveTo(x, y, x + r, y);
  }
}

function drawAestheticBarcode(ctx, x, y, w, h, barColor) {
  ctx.fillStyle = barColor;
  let curX = x;
  let toggle = true;
  while (curX < x + w) {
    const barW = Math.random() > 0.4 ? 3 : 1.5;
    if (toggle) {
      ctx.fillRect(curX, y, barW, h);
    }
    curX += barW + (Math.random() > 0.5 ? 2.5 : 1.5);
    toggle = !toggle;
  }
}

function closePhotoboothModal() {
  const modal = document.getElementById('photoboothModal');
  if (modal) modal.style.display = 'none';
}

function downloadPhotoboothPhoto() {
  if (!currentPhotoboothDataUrl) return;
  const a = document.createElement('a');
  const filename = `Rollbooth-${rollboothConfig.layout}-${activeRoomId || 'live'}-${Date.now()}.png`;
  a.href = currentPhotoboothDataUrl;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  showToast('Foto Rollbooth berhasil diunduh!');
}

async function copyPhotoboothPhoto() {
  if (!currentPhotoboothBlob) {
    showToast('Gambar belum siap untuk disalin.');
    return;
  }
  try {
    if (navigator.clipboard && window.ClipboardItem) {
      await navigator.clipboard.write([
        new ClipboardItem({ 'image/png': currentPhotoboothBlob })
      ]);
      showToast('Foto Strip disalin ke clipboard! Siap di-paste ke WA/Telegram.');
    } else {
      downloadPhotoboothPhoto();
    }
  } catch (err) {
    console.warn('Clipboard write error:', err);
    downloadPhotoboothPhoto();
  }
}

async function sharePhotoboothPhoto() {
  if (!currentPhotoboothBlob) return;
  try {
    const file = new File([currentPhotoboothBlob], `Rollbooth-${activeRoomId || 'memories'}.png`, { type: 'image/png' });
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      await navigator.share({
        title: 'Rollbooth Movie Memories',
        text: 'Foto strip kebersamaan di ScreenCast!',
        files: [file]
      });
      showToast('Foto berhasil dibagikan!');
    } else if (navigator.share) {
      await navigator.share({
        title: 'Rollbooth Movie Memories',
        text: 'Foto strip kebersamaan di ScreenCast!',
        url: window.location.href
      });
    } else {
      copyPhotoboothPhoto();
    }
  } catch (err) {
    if (err.name !== 'AbortError') {
      copyPhotoboothPhoto();
    }
  }
}

/* ========================================================
 * 10. Discord-Style Audio-Only Voice Room Engine (v5.1)
 * ======================================================== */
const VOICE_AVATAR_PALETTE = ['#1e3a5f', '#1b4332', '#2d3748', '#164e63'];

const VOICE_ICONS = {
  micOn: `<path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z"></path><path d="M19 10v2a7 7 0 0 1-14 0v-2"></path><line x1="12" y1="19" x2="12" y2="23"></line><line x1="8" y1="23" x2="16" y2="23"></line>`,
  micOff: `<line x1="1" y1="1" x2="23" y2="23"></line><path d="M9 9v3a3 3 0 0 0 5.12 2.12M15 9.34V4a3 3 0 0 0-5.94-.6"></path><path d="M17 16.95A7 7 0 0 1 5 12v-2m14 0v2a7 7 0 0 1-.11 1.23"></path><line x1="12" y1="19" x2="12" y2="23"></line><line x1="8" y1="23" x2="16" y2="23"></line>`,
  headphonesOn: `<path d="M3 18v-6a9 9 0 0 1 18 0v6"></path><path d="M21 19a2 2 0 0 1-2 2h-1a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2h3zM3 19a2 2 0 0 0 2 2h1a2 2 0 0 0 2-2v-3a2 2 0 0 0-2-2H3z"></path>`,
  headphonesOff: `<line x1="1" y1="1" x2="23" y2="23"></line><path d="M3 18v-6a9 9 0 0 1 13.38-7.86"></path><path d="M20.49 9A9 9 0 0 1 21 12v6"></path><path d="M21 19a2 2 0 0 1-2 2h-1a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2h3zM3 19a2 2 0 0 0 2 2h1a2 2 0 0 0 2-2v-3a2 2 0 0 0-2-2H3z"></path>`,
  volHigh: `<polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon><path d="M15.54 8.46a5 5 0 0 1 0 7.07"></path>`,
  volMute: `<polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon><line x1="23" y1="9" x2="17" y2="15"></line><line x1="17" y1="9" x2="23" y2="15"></line>`
};

const voiceState = {
  active: false,
  joining: false,
  roomId: null,
  selfId: null,
  reconnectToken: null,
  selfName: '',
  micStream: null,
  micDeviceId: '',
  hasMicPermission: false,
  muted: false,
  deafened: false,
  preDeafenMuted: false,
  pushToTalk: false,
  pttHolding: false,
  masterVolume: 1,
  speaking: false,
  participants: new Map(),
  peerConnections: new Map(),
  pendingCandidates: new Map(),
  signalQueues: new Map(),
  iceRestartAttempts: new Map(),
  iceDisconnectTimers: new Map(),
  audioElements: new Map(),
  vadDetectors: new Map(),
  audioCtx: null,
  remoteLevelInterval: null,
  keepaliveInterval: null,
  lastPongAt: 0,
  wakeLock: null,
  lifecycleBound: false,
  autoplayUnlockBound: false,
  callStartedAt: null,
  timerInterval: null,
  statsInterval: null,
  chatOpen: false,
  unreadCount: 0,
  qrGeneratedForRoom: null
};

function initVoiceInputs() {
  try {
    const savedName = localStorage.getItem('screencast_voice_name') || '';
    const nameInput = document.getElementById('voiceDisplayName');
    if (nameInput && savedName) nameInput.value = savedName;
  } catch (e) {}

  renderVoiceRecentRooms();
  updateVoiceControlButtons();
}

function getVoiceInitials(name) {
  const clean = (name || '?').trim();
  if (!clean) return '?';
  const parts = clean.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    return (parts[0][0] + parts[1][0]).toUpperCase();
  }
  return clean.slice(0, 2).toUpperCase();
}

function getVoiceAvatarColor(seed) {
  const str = String(seed || '0');
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    hash = ((hash << 5) - hash) + str.charCodeAt(i);
    hash |= 0;
  }
  return VOICE_AVATAR_PALETTE[Math.abs(hash) % VOICE_AVATAR_PALETTE.length];
}

function getVoiceDisplayNameInput() {
  const input = document.getElementById('voiceDisplayName');
  const raw = input ? input.value.replace(/\s+/g, ' ').trim().slice(0, 24) : '';
  try {
    if (raw) localStorage.setItem('screencast_voice_name', raw);
  } catch (e) {}
  return raw;
}

function sanitizeVoiceCodeInput(el) {
  if (!el) return;
  const cleaned = el.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
  if (el.value !== cleaned) el.value = cleaned;
}

async function pasteVoiceRoomCode() {
  try {
    const text = await navigator.clipboard.readText();
    const clean = text.trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
    const input = document.getElementById('voiceRoomCodeInput');
    if (input && clean) {
      input.value = clean;
      setVoiceStatusBanner('Kode ' + clean + ' ditempel. Klik Gabung untuk masuk.', 'idle');
      showToast('Kode ruang suara ditempel: ' + clean);
    } else {
      showToast('Tidak ada kode yang valid di clipboard.');
    }
  } catch (err) {
    showToast('Izinkan akses clipboard atau ketik kode manual.');
  }
}

function setVoiceStatusBanner(text, state = 'idle') {
  const banner = document.getElementById('voiceStatusBanner');
  if (!banner) return;
  banner.textContent = text;
  banner.className = 'room-status-line voice-status-banner state-' + state;
}

function saveVoiceRecentRoom(roomId) {
  try {
    let recent = JSON.parse(localStorage.getItem('screencast_recent_voice') || '[]');
    recent = recent.filter(r => r !== roomId);
    recent.unshift(roomId);
    if (recent.length > 4) recent = recent.slice(0, 4);
    localStorage.setItem('screencast_recent_voice', JSON.stringify(recent));
    renderVoiceRecentRooms();
  } catch (e) {}
}

function renderVoiceRecentRooms() {
  const box = document.getElementById('voiceRecentRooms');
  const list = document.getElementById('voiceRecentRoomsList');
  if (!box || !list) return;

  try {
    const recent = JSON.parse(localStorage.getItem('screencast_recent_voice') || '[]');
    if (recent.length === 0) {
      box.style.display = 'none';
      return;
    }
    box.style.display = 'block';
    list.innerHTML = '';
    recent.forEach(code => {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'recent-room-chip';
      chip.textContent = code;
      chip.onclick = () => {
        const input = document.getElementById('voiceRoomCodeInput');
        if (input) input.value = code;
        joinVoiceRoomByInput();
      };
      list.appendChild(chip);
    });
  } catch (e) {}
}

function getSharedVoiceAudioCtx() {
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtx) return null;
  if (!voiceState.audioCtx || voiceState.audioCtx.state === 'closed') {
    voiceState.audioCtx = new AudioCtx();
  }
  if (voiceState.audioCtx.state === 'suspended') {
    voiceState.audioCtx.resume().catch(() => {});
  }
  return voiceState.audioCtx;
}

function playVoiceChime(kind) {
  if (voiceState.deafened && kind === 'peer-join') return;
  try {
    const ctx = getSharedVoiceAudioCtx();
    if (!ctx) return;
    const now = ctx.currentTime;

    function tone(freq, startOffset, duration, peakGain) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, now + startOffset);
      gain.gain.setValueAtTime(0.0001, now + startOffset);
      gain.gain.exponentialRampToValueAtTime(peakGain, now + startOffset + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + startOffset + duration);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + startOffset);
      osc.stop(now + startOffset + duration + 0.02);
    }

    if (kind === 'join') {
      tone(523.25, 0, 0.12, 0.055);
      tone(659.25, 0.09, 0.16, 0.055);
    } else if (kind === 'leave') {
      tone(440, 0, 0.12, 0.05);
      tone(329.63, 0.09, 0.16, 0.045);
    } else if (kind === 'peer-join') {
      tone(587.33, 0, 0.1, 0.04);
      tone(783.99, 0.075, 0.12, 0.04);
    } else if (kind === 'peer-leave') {
      tone(493.88, 0, 0.1, 0.035);
      tone(369.99, 0.075, 0.12, 0.035);
    } else if (kind === 'mute') {
      tone(340, 0, 0.07, 0.04);
    } else if (kind === 'unmute') {
      tone(520, 0, 0.07, 0.04);
    } else if (kind === 'deafen') {
      tone(290, 0, 0.08, 0.04);
      tone(220, 0.06, 0.09, 0.04);
    } else if (kind === 'undeafen') {
      tone(380, 0, 0.08, 0.04);
      tone(540, 0.06, 0.09, 0.04);
    }
  } catch (e) {}
}

function setVoiceJoinButtonsDisabled(disabled) {
  const createBtn = document.getElementById('btnCreateVoiceRoom');
  const joinBtn = document.getElementById('btnJoinVoiceRoom');
  if (createBtn) createBtn.disabled = disabled;
  if (joinBtn) joinBtn.disabled = disabled;
}

async function requestVoiceMicStream(deviceId = '') {
  if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
    return null;
  }

  const audioConstraints = {
    echoCancellation: true,
    noiseSuppression: true,
    autoGainControl: true
  };
  if (deviceId) {
    audioConstraints.deviceId = { exact: deviceId };
  }

  try {
    return await navigator.mediaDevices.getUserMedia({ audio: audioConstraints, video: false });
  } catch (err) {
    if (!deviceId) {
      try {
        return await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
      } catch (fallbackErr) {
        console.warn('Akses mikrofon ditolak/tidak tersedia:', fallbackErr);
        return null;
      }
    }
    console.warn('Gagal membuka perangkat mikrofon terpilih:', err);
    return null;
  }
}

function applyLocalMicTrackState() {
  if (!voiceState.micStream) return;
  const shouldTransmit = !voiceState.deafened && !voiceState.muted && (!voiceState.pushToTalk || voiceState.pttHolding);
  voiceState.micStream.getAudioTracks().forEach(track => {
    track.enabled = shouldTransmit;
  });
}

async function createVoiceRoom() {
  if (voiceState.joining || voiceState.active) return;
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    setVoiceStatusBanner('Koneksi ke server belum siap. Tunggu beberapa saat lalu coba lagi.', 'error');
    return;
  }

  voiceState.joining = true;
  setVoiceJoinButtonsDisabled(true);
  setVoiceStatusBanner('Menyiapkan mikrofon dan membuat ruang suara...', 'loading');
  getSharedVoiceAudioCtx();
  await loadRtcConfig();

  const name = getVoiceDisplayNameInput();
  const stream = await requestVoiceMicStream(voiceState.micDeviceId);
  if (stream) {
    voiceState.micStream = stream;
    voiceState.hasMicPermission = true;
    voiceState.muted = voiceState.pushToTalk ? true : false;
    applyLocalMicTrackState();
  } else {
    voiceState.micStream = null;
    voiceState.hasMicPermission = false;
    voiceState.muted = true;
  }

  voiceState.deafened = false;
  voiceState.preDeafenMuted = voiceState.muted;

  ws.send(JSON.stringify({
    type: 'create-voice-room',
    name,
    muted: voiceState.muted,
    deafened: voiceState.deafened
  }));
}

async function joinVoiceRoomByInput() {
  if (voiceState.joining || voiceState.active) return;
  const input = document.getElementById('voiceRoomCodeInput');
  const code = input ? input.value.trim().toUpperCase().replace(/[^A-Z0-9]/g, '') : '';
  if (code.length < 4) {
    setVoiceStatusBanner('Masukkan minimal 4-6 karakter kode ruang suara yang valid.', 'error');
    if (input) input.focus();
    return;
  }
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    setVoiceStatusBanner('Koneksi ke server belum siap. Tunggu beberapa saat lalu coba lagi.', 'error');
    return;
  }

  voiceState.joining = true;
  setVoiceJoinButtonsDisabled(true);
  setVoiceStatusBanner('Menghubungkan ke ruang suara ' + code + '...', 'loading');
  getSharedVoiceAudioCtx();
  await loadRtcConfig();

  const name = getVoiceDisplayNameInput();
  const stream = await requestVoiceMicStream(voiceState.micDeviceId);
  if (stream) {
    voiceState.micStream = stream;
    voiceState.hasMicPermission = true;
    voiceState.muted = voiceState.pushToTalk ? true : false;
    applyLocalMicTrackState();
  } else {
    voiceState.micStream = null;
    voiceState.hasMicPermission = false;
    voiceState.muted = true;
  }

  voiceState.deafened = false;
  voiceState.preDeafenMuted = voiceState.muted;

  ws.send(JSON.stringify({
    type: 'join-voice-room',
    roomId: code,
    name,
    muted: voiceState.muted,
    deafened: voiceState.deafened
  }));
}

function handleVoiceError(data) {
  voiceState.joining = false;
  setVoiceJoinButtonsDisabled(false);
  if (voiceState.micStream && !voiceState.active) {
    voiceState.micStream.getTracks().forEach(t => t.stop());
    voiceState.micStream = null;
    voiceState.hasMicPermission = false;
  }
  setVoiceStatusBanner(data.message || 'Gagal masuk ke ruang suara.', 'error');
  showToast(data.message || 'Gagal masuk ke ruang suara.', 'error');
}

function upsertVoiceParticipant(raw, existingVolume = null) {
  const prev = voiceState.participants.get(raw.id);
  const record = {
    id: raw.id,
    name: raw.name || (prev ? prev.name : 'Peserta'),
    muted: typeof raw.muted === 'boolean' ? raw.muted : (prev ? prev.muted : false),
    deafened: typeof raw.deafened === 'boolean' ? raw.deafened : (prev ? prev.deafened : false),
    reconnecting: typeof raw.reconnecting === 'boolean' ? raw.reconnecting : (prev ? !!prev.reconnecting : false),
    speaking: prev ? prev.speaking : false,
    connectionState: raw.id === voiceState.selfId ? 'connected' : (prev ? prev.connectionState : 'connecting'),
    rttMs: prev ? prev.rttMs : null,
    volume: existingVolume !== null ? existingVolume : (prev ? prev.volume : 1),
    joinedAt: raw.joinedAt || (prev ? prev.joinedAt : Date.now())
  };
  voiceState.participants.set(raw.id, record);
  return record;
}

function handleVoiceRoomJoined(data) {
  voiceState.joining = false;
  setVoiceJoinButtonsDisabled(false);

  voiceState.active = true;
  voiceState.roomId = data.roomId;
  voiceState.selfId = data.selfId;
  voiceState.reconnectToken = data.reconnectToken || null;
  voiceState.callStartedAt = Date.now();
  voiceState.unreadCount = 0;
  voiceState.chatOpen = false;
  voiceState.qrGeneratedForRoom = null;
  currentRole = 'voice';
  activeRoomId = data.roomId;

  bindVoiceMicTrackEnded();
  bindVoiceLifecycleHandlers();
  setVoiceMediaSession(data.roomId);
  requestVoiceWakeLock();
  startVoiceKeepalive();

  voiceState.participants.clear();
  (data.participants || []).forEach(p => {
    const rec = upsertVoiceParticipant(p, 1);
    if (p.id === data.selfId) {
      voiceState.selfName = rec.name;
      rec.muted = voiceState.muted;
      rec.deafened = voiceState.deafened;
    }
  });

  saveVoiceRecentRoom(data.roomId);
  setVoiceStatusBanner('Terhubung ke ruang suara ' + data.roomId, 'active');

  document.body.classList.add('is-voice-active');
  const joinCard = document.getElementById('voiceJoinCard');
  const workspace = document.getElementById('voiceActiveWorkspace');
  if (joinCard) joinCard.style.display = 'none';
  if (workspace) workspace.style.display = 'grid';

  const codeEl = document.getElementById('voiceRoomCodeDisplay');
  const waitCodeEl = document.getElementById('voiceWaitingCode');
  if (codeEl) codeEl.textContent = data.roomId;
  if (waitCodeEl) waitCodeEl.textContent = data.roomId;

  const listenerBanner = document.getElementById('voiceListenerBanner');
  if (listenerBanner) {
    listenerBanner.style.display = voiceState.hasMicPermission ? 'none' : 'flex';
  }

  const autoplayBanner = document.getElementById('voiceAutoplayBanner');
  if (autoplayBanner) autoplayBanner.style.display = 'none';

  // Reset chat thread cleanly for new room
  const chatBox = document.getElementById('voiceChatBox');
  if (chatBox) {
    chatBox.innerHTML = '<div class="voice-chat-empty" id="voiceChatEmpty">Belum ada pesan. Kirim pesan singkat untuk semua peserta.</div>';
  }
  const chatDrawer = document.getElementById('voiceChatDrawer');
  if (chatDrawer) chatDrawer.style.display = 'none';
  updateVoiceUnreadBadge();

  // Render UI
  renderVoiceMemberList();
  renderVoiceGrid();
  updateVoiceControlButtons();

  // Initiate glare-free WebRTC offers to all existing peers
  voiceState.participants.forEach((_, peerId) => {
    if (peerId !== voiceState.selfId) {
      ensureVoicePeerConnection(peerId, true);
    }
  });

  if (voiceState.micStream) {
    startVoiceVad('self', voiceState.micStream, voiceState.selfId);
  }

  enumerateVoiceMicrophones();
  startVoiceCallTimer();
  startVoiceStatsMonitor();
  startVoiceRemoteLevelMonitor();
  playVoiceChime('join');

  if (!voiceState.hasMicPermission) {
    showToast('Bergabung sebagai pendengar. Izinkan mikrofon kapan saja untuk berbicara.');
  } else {
    showToast('Terhubung ke Ruang Suara ' + data.roomId);
  }
}

function handleVoicePeerJoined(data) {
  if (!voiceState.active || !data.peer) return;
  if (data.peer.id === voiceState.selfId) return;

  upsertVoiceParticipant(data.peer);
  renderVoiceMemberList();
  renderVoiceGrid();
  playVoiceChime('peer-join');
  showToast((data.peer.name || 'Peserta') + ' bergabung ke ruang suara.');
}

function handleVoicePeerLeft(data) {
  if (!voiceState.active || !data.peerId) return;
  const peer = voiceState.participants.get(data.peerId);
  const peerName = peer ? peer.name : 'Peserta';

  closeVoicePeer(data.peerId);
  voiceState.participants.delete(data.peerId);

  renderVoiceMemberList();
  renderVoiceGrid();
  playVoiceChime('peer-leave');
  showToast(peerName + ' keluar dari ruang suara.');
}

function ensureVoicePeerConnection(peerId, isInitiator) {
  let pc = voiceState.peerConnections.get(peerId);
  if (pc) return pc;

  pc = new RTCPeerConnection(rtcConfig);
  voiceState.peerConnections.set(peerId, pc);
  if (!voiceState.pendingCandidates.has(peerId)) {
    voiceState.pendingCandidates.set(peerId, []);
  }
  if (!voiceState.iceRestartAttempts.has(peerId)) {
    voiceState.iceRestartAttempts.set(peerId, 0);
  }

  // Attach local mic track if available, otherwise add recvonly transceiver so listener can still receive audio
  const localTrack = voiceState.micStream ? voiceState.micStream.getAudioTracks()[0] : null;
  if (localTrack) {
    pc.addTrack(localTrack, voiceState.micStream);
  } else if (typeof pc.addTransceiver === 'function') {
    try {
      pc.addTransceiver('audio', { direction: 'recvonly' });
    } catch (e) {}
  }

  pc.onicecandidate = (event) => {
    if (event.candidate && ws && ws.readyState === WebSocket.OPEN && voiceState.active) {
      ws.send(JSON.stringify({
        type: 'voice-signal',
        targetPeerId: peerId,
        signal: { candidate: event.candidate }
      }));
    }
  };

  pc.ontrack = (event) => {
    if (event.track.kind !== 'audio') return;
    const stream = event.streams[0] || new MediaStream([event.track]);
    attachRemoteVoiceAudio(peerId, stream, event.track);
  };

  function clearDisconnectTimer() {
    const t = voiceState.iceDisconnectTimers.get(peerId);
    if (t) {
      clearTimeout(t);
      voiceState.iceDisconnectTimers.delete(peerId);
    }
  }

  function scheduleAutoIceRestart() {
    if (!voiceState.active) return;
    const attempts = voiceState.iceRestartAttempts.get(peerId) || 0;
    // Deterministic initiator (higher peer ID) avoids simultaneous offer collisions
    if (voiceState.selfId <= peerId || attempts >= 3) return;
    voiceState.iceRestartAttempts.set(peerId, attempts + 1);
    setTimeout(() => {
      const curPc = voiceState.peerConnections.get(peerId);
      if (voiceState.active && curPc && (curPc.iceConnectionState === 'failed' || curPc.iceConnectionState === 'disconnected')) {
        console.warn('Auto ICE restart for voice peer', peerId, 'attempt', attempts + 1);
        createAndSendVoiceOffer(peerId, curPc, true);
      }
    }, 900 * (attempts + 1));
  }

  pc.onconnectionstatechange = () => {
    const peer = voiceState.participants.get(peerId);
    if (!peer) return;
    peer.connectionState = pc.connectionState || 'connecting';
    if (peer.connectionState === 'connected') {
      clearDisconnectTimer();
      voiceState.iceRestartAttempts.set(peerId, 0);
    }
    updateVoicePeerDomState(peerId);
  };

  pc.oniceconnectionstatechange = () => {
    const peer = voiceState.participants.get(peerId);
    if (!peer) return;
    const state = pc.iceConnectionState;
    if (state === 'connected' || state === 'completed') {
      clearDisconnectTimer();
      voiceState.iceRestartAttempts.set(peerId, 0);
      peer.connectionState = 'connected';
      // Ensure audio element resumes playing once ICE connects
      const audioEl = voiceState.audioElements.get(peerId);
      if (audioEl && audioEl.paused && audioEl.srcObject) {
        audioEl.play().catch(() => showVoiceAutoplayBanner());
      }
    } else if (state === 'failed') {
      clearDisconnectTimer();
      peer.connectionState = 'failed';
      scheduleAutoIceRestart();
    } else if (state === 'disconnected') {
      peer.connectionState = 'disconnected';
      clearDisconnectTimer();
      const timer = setTimeout(() => {
        const curPc = voiceState.peerConnections.get(peerId);
        if (voiceState.active && curPc && curPc.iceConnectionState === 'disconnected') {
          scheduleAutoIceRestart();
        }
      }, 4000);
      voiceState.iceDisconnectTimers.set(peerId, timer);
    }
    updateVoicePeerDomState(peerId);
  };

  if (isInitiator) {
    createAndSendVoiceOffer(peerId, pc, false);
  }

  return pc;
}

async function createAndSendVoiceOffer(peerId, pc, iceRestart = false) {
  try {
    const options = iceRestart ? { iceRestart: true } : undefined;
    const offer = await pc.createOffer(options);
    await pc.setLocalDescription(offer);
    if (ws && ws.readyState === WebSocket.OPEN && voiceState.active) {
      ws.send(JSON.stringify({
        type: 'voice-signal',
        targetPeerId: peerId,
        signal: { sdp: pc.localDescription }
      }));
    }
  } catch (err) {
    console.warn('Voice offer failed for', peerId, err);
  }
}

function reconnectVoicePeer(peerId) {
  if (!voiceState.active || !peerId || peerId === voiceState.selfId) return;
  const peer = voiceState.participants.get(peerId);
  if (peer) {
    peer.connectionState = 'connecting';
    updateVoicePeerDomState(peerId);
  }
  const pc = voiceState.peerConnections.get(peerId);
  if (!pc || pc.connectionState === 'closed') {
    closeVoicePeer(peerId);
    ensureVoicePeerConnection(peerId, true);
  } else {
    voiceState.iceRestartAttempts.set(peerId, 0);
    createAndSendVoiceOffer(peerId, pc, true);
  }
  showToast('Mencoba menyambungkan ulang ke ' + (peer ? peer.name : 'peserta') + '...');
}

function handleVoiceSignal(data) {
  if (!voiceState.active || !data.fromPeerId || !data.signal) return;
  const peerId = data.fromPeerId;
  const prev = voiceState.signalQueues.get(peerId) || Promise.resolve();
  const next = prev
    .then(() => processVoiceSignal(peerId, data.signal))
    .catch((err) => {
      console.warn('Voice signaling queue error for', peerId, err);
    });
  voiceState.signalQueues.set(peerId, next);
}

async function processVoiceSignal(peerId, signal) {
  if (!voiceState.active) return;
  const pc = ensureVoicePeerConnection(peerId, false);
  const isPolite = voiceState.selfId < peerId;

  if (signal.sdp) {
    const desc = new RTCSessionDescription(signal.sdp);
    const offerCollision = desc.type === 'offer' && pc.signalingState !== 'stable';
    if (offerCollision) {
      if (!isPolite) {
        // Impolite peer ignores colliding offer and keeps its own
        return;
      }
      // Polite peer rolls back local offer before applying incoming offer
      try {
        await pc.setLocalDescription({ type: 'rollback' });
      } catch (e) {}
    }

    await pc.setRemoteDescription(desc);

    const queued = voiceState.pendingCandidates.get(peerId) || [];
    while (queued.length > 0) {
      const cand = queued.shift();
      try {
        await pc.addIceCandidate(new RTCIceCandidate(cand));
      } catch (e) {}
    }

    if (desc.type === 'offer') {
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      if (ws && ws.readyState === WebSocket.OPEN && voiceState.active) {
        ws.send(JSON.stringify({
          type: 'voice-signal',
          targetPeerId: peerId,
          signal: { sdp: pc.localDescription }
        }));
      }
    }
  } else if (signal.candidate) {
    if (pc.remoteDescription && pc.remoteDescription.type) {
      try {
        await pc.addIceCandidate(new RTCIceCandidate(signal.candidate));
      } catch (e) {}
    } else {
      const queue = voiceState.pendingCandidates.get(peerId) || [];
      queue.push(signal.candidate);
      voiceState.pendingCandidates.set(peerId, queue);
    }
  }
}

function showVoiceAutoplayBanner() {
  const banner = document.getElementById('voiceAutoplayBanner');
  if (banner) banner.style.display = 'block';
  if (!voiceState.autoplayUnlockBound) {
    voiceState.autoplayUnlockBound = true;
    const onFirstGesture = () => {
      voiceState.autoplayUnlockBound = false;
      unlockVoiceAudioPlayback();
    };
    document.addEventListener('pointerdown', onFirstGesture, { once: true });
    document.addEventListener('keydown', onFirstGesture, { once: true });
  }
}

function attachRemoteVoiceAudio(peerId, stream, track) {
  const sink = document.getElementById('voiceAudioSink');
  let audioEl = voiceState.audioElements.get(peerId);
  if (!audioEl) {
    audioEl = document.createElement('audio');
    audioEl.autoplay = true;
    audioEl.playsInline = true;
    audioEl.setAttribute('playsinline', '');
    audioEl.setAttribute('data-peer-id', peerId);
    if (sink) sink.appendChild(audioEl);
    voiceState.audioElements.set(peerId, audioEl);
  }

  const peer = voiceState.participants.get(peerId);
  if (audioEl.srcObject !== stream) {
    audioEl.srcObject = stream;
  }
  audioEl.muted = voiceState.deafened;
  audioEl.volume = Math.max(0, Math.min(1, (peer ? peer.volume : 1) * voiceState.masterVolume));

  const tryPlay = () => {
    if (!voiceState.active) return;
    const p = audioEl.play();
    if (p && typeof p.catch === 'function') {
      p.catch(() => showVoiceAutoplayBanner());
    }
  };
  tryPlay();

  if (track) {
    track.onunmute = () => {
      tryPlay();
    };
  }

  // Only fall back to WebAudio AnalyserNode if native getSynchronizationSources is unavailable,
  // avoiding Chromium/Safari remote-audio pipeline bugs when 3+ peers join.
  const canUseSyncSources = typeof RTCRtpReceiver !== 'undefined' &&
    RTCRtpReceiver.prototype &&
    typeof RTCRtpReceiver.prototype.getSynchronizationSources === 'function';
  if (!canUseSyncSources) {
    startVoiceVad(peerId, stream, peerId);
  }
}

function startVoiceRemoteLevelMonitor() {
  if (voiceState.remoteLevelInterval) clearInterval(voiceState.remoteLevelInterval);
  const canUseSyncSources = typeof RTCRtpReceiver !== 'undefined' &&
    RTCRtpReceiver.prototype &&
    typeof RTCRtpReceiver.prototype.getSynchronizationSources === 'function';
  if (!canUseSyncSources) return;

  const hangTimers = new Map();

  voiceState.remoteLevelInterval = setInterval(() => {
    if (!voiceState.active) return;
    voiceState.peerConnections.forEach((pc, peerId) => {
      const peer = voiceState.participants.get(peerId);
      if (!peer || peer.muted || peer.deafened) return;

      let maxLevel = 0;
      const receivers = pc.getReceivers ? pc.getReceivers() : [];
      receivers.forEach((receiver) => {
        if (!receiver.track || receiver.track.kind !== 'audio') return;
        try {
          const sources = receiver.getSynchronizationSources();
          if (sources && sources.length > 0 && typeof sources[0].audioLevel === 'number') {
            if (sources[0].audioLevel > maxLevel) maxLevel = sources[0].audioLevel;
          }
        } catch (e) {}
      });

      if (maxLevel > 0.025) {
        const t = hangTimers.get(peerId);
        if (t) {
          clearTimeout(t);
          hangTimers.delete(peerId);
        }
        if (!peer.speaking) {
          peer.speaking = true;
          updateVoicePeerDomState(peerId);
        }
      } else if (peer.speaking && !hangTimers.has(peerId)) {
        const t = setTimeout(() => {
          hangTimers.delete(peerId);
          const curPeer = voiceState.participants.get(peerId);
          if (curPeer && curPeer.speaking) {
            curPeer.speaking = false;
            updateVoicePeerDomState(peerId);
          }
        }, 280);
        hangTimers.set(peerId, t);
      }
    });
  }, 150);
}

function unlockVoiceAudioPlayback() {
  getSharedVoiceAudioCtx();
  let blocked = false;
  voiceState.audioElements.forEach((audioEl) => {
    audioEl.muted = voiceState.deafened;
    const p = audioEl.play();
    if (p && typeof p.catch === 'function') {
      p.catch(() => {
        blocked = true;
      });
    }
  });
  const banner = document.getElementById('voiceAutoplayBanner');
  if (banner && !blocked) banner.style.display = 'none';
}

function closeVoicePeer(peerId) {
  stopVoiceVad(peerId);

  const discTimer = voiceState.iceDisconnectTimers.get(peerId);
  if (discTimer) {
    clearTimeout(discTimer);
    voiceState.iceDisconnectTimers.delete(peerId);
  }
  voiceState.iceRestartAttempts.delete(peerId);
  voiceState.signalQueues.delete(peerId);

  const pc = voiceState.peerConnections.get(peerId);
  if (pc) {
    try { pc.close(); } catch (e) {}
    voiceState.peerConnections.delete(peerId);
  }

  voiceState.pendingCandidates.delete(peerId);

  const audioEl = voiceState.audioElements.get(peerId);
  if (audioEl) {
    try {
      audioEl.pause();
      audioEl.srcObject = null;
      audioEl.remove();
    } catch (e) {}
    voiceState.audioElements.delete(peerId);
  }
}

function startVoiceVad(detectorKey, stream, targetPeerId) {
  stopVoiceVad(detectorKey);
  if (!stream || !stream.getAudioTracks || stream.getAudioTracks().length === 0) return;

  try {
    const audioCtx = getSharedVoiceAudioCtx();
    if (!audioCtx) return;
    const sourceNode = audioCtx.createMediaStreamSource(stream);
    const analyserNode = audioCtx.createAnalyser();
    analyserNode.fftSize = 256;
    analyserNode.smoothingTimeConstant = 0.45;
    sourceNode.connect(analyserNode);

    const dataArray = new Uint8Array(analyserNode.frequencyBinCount);
    let releaseTimeout = null;
    let lastSpeaking = false;

    const intervalId = setInterval(() => {
      const peer = voiceState.participants.get(targetPeerId);
      if (!peer) return;

      // Never show speaking ring for muted/deafened self
      if (targetPeerId === voiceState.selfId && (voiceState.muted || voiceState.deafened || (voiceState.pushToTalk && !voiceState.pttHolding))) {
        if (lastSpeaking) {
          lastSpeaking = false;
          peer.speaking = false;
          voiceState.speaking = false;
          updateVoicePeerDomState(targetPeerId);
          sendVoiceStateUpdate(false);
        }
        return;
      }

      analyserNode.getByteFrequencyData(dataArray);
      let sum = 0;
      for (let i = 0; i < dataArray.length; i++) sum += dataArray[i];
      const avg = sum / dataArray.length;

      if (avg > 14 && !peer.muted && !peer.deafened) {
        if (releaseTimeout) {
          clearTimeout(releaseTimeout);
          releaseTimeout = null;
        }
        if (!lastSpeaking) {
          lastSpeaking = true;
          peer.speaking = true;
          updateVoicePeerDomState(targetPeerId);
          if (targetPeerId === voiceState.selfId) {
            voiceState.speaking = true;
            sendVoiceStateUpdate(true);
          }
        }
      } else if (lastSpeaking && !releaseTimeout) {
        releaseTimeout = setTimeout(() => {
          lastSpeaking = false;
          releaseTimeout = null;
          const curPeer = voiceState.participants.get(targetPeerId);
          if (curPeer) {
            curPeer.speaking = false;
            updateVoicePeerDomState(targetPeerId);
          }
          if (targetPeerId === voiceState.selfId) {
            voiceState.speaking = false;
            sendVoiceStateUpdate(false);
          }
        }, 280);
      }
    }, 90);

    voiceState.vadDetectors.set(detectorKey, {
      sourceNode,
      analyserNode,
      intervalId,
      clearHang: () => { if (releaseTimeout) clearTimeout(releaseTimeout); }
    });
  } catch (err) {
    console.warn('Voice room VAD error:', err);
  }
}

function stopVoiceVad(detectorKey) {
  const det = voiceState.vadDetectors.get(detectorKey);
  if (!det) return;
  clearInterval(det.intervalId);
  if (det.clearHang) det.clearHang();
  try {
    det.sourceNode.disconnect();
    det.analyserNode.disconnect();
  } catch (e) {}
  voiceState.vadDetectors.delete(detectorKey);
}

function stopAllVoiceVad() {
  for (const key of Array.from(voiceState.vadDetectors.keys())) {
    stopVoiceVad(key);
  }
}

function sendVoiceStateUpdate(speakingOverride) {
  if (!ws || ws.readyState !== WebSocket.OPEN || !voiceState.active) return;
  const payload = {
    type: 'voice-state',
    muted: voiceState.muted,
    deafened: voiceState.deafened
  };
  if (typeof speakingOverride === 'boolean') {
    payload.speaking = speakingOverride;
  }
  ws.send(JSON.stringify(payload));
}

function handleVoicePeerState(data) {
  if (!voiceState.active || !data.peerId) return;
  const peer = voiceState.participants.get(data.peerId);
  if (!peer) return;
  if (typeof data.muted === 'boolean') peer.muted = data.muted;
  if (typeof data.deafened === 'boolean') peer.deafened = data.deafened;
  if (typeof data.speaking === 'boolean') {
    peer.speaking = (peer.muted || peer.deafened) ? false : data.speaking;
  }
  updateVoicePeerDomState(data.peerId);
}

function syncSelfParticipantRecord() {
  const self = voiceState.participants.get(voiceState.selfId);
  if (!self) return;
  self.muted = voiceState.muted;
  self.deafened = voiceState.deafened;
  if (self.muted || self.deafened) self.speaking = false;
  updateVoicePeerDomState(voiceState.selfId);
}

async function retryVoiceMicAccess() {
  const stream = await requestVoiceMicStream(voiceState.micDeviceId);
  if (!stream) {
    showToast('Izin mikrofon masih ditolak atau perangkat tidak ditemukan.', 'error');
    return;
  }

  voiceState.micStream = stream;
  voiceState.hasMicPermission = true;
  voiceState.muted = voiceState.pushToTalk ? true : false;
  if (voiceState.deafened) voiceState.deafened = false;
  applyLocalMicTrackState();

  const newTrack = stream.getAudioTracks()[0];
  if (newTrack) {
    for (const [peerId, pc] of voiceState.peerConnections.entries()) {
      let replaced = false;
      const transceivers = typeof pc.getTransceivers === 'function' ? pc.getTransceivers() : [];
      for (const t of transceivers) {
        if (t.sender && t.receiver && t.receiver.track && t.receiver.track.kind === 'audio') {
          try {
            t.direction = 'sendrecv';
            await t.sender.replaceTrack(newTrack);
            replaced = true;
            break;
          } catch (e) {}
        }
      }
      if (!replaced) {
        pc.addTrack(newTrack, stream);
      }
      await createAndSendVoiceOffer(peerId, pc);
    }
  }

  const listenerBanner = document.getElementById('voiceListenerBanner');
  if (listenerBanner) listenerBanner.style.display = 'none';

  startVoiceVad('self', stream, voiceState.selfId);
  enumerateVoiceMicrophones();
  syncSelfParticipantRecord();
  updateVoiceControlButtons();
  sendVoiceStateUpdate(false);
  playVoiceChime('unmute');
  showToast('Mikrofon berhasil diaktifkan.');
}

function toggleVoiceMute() {
  if (!voiceState.active) return;
  if (!voiceState.hasMicPermission || !voiceState.micStream) {
    retryVoiceMicAccess();
    return;
  }

  if (voiceState.pushToTalk && voiceState.muted && !voiceState.deafened) {
    showToast('Mode Push-to-Talk aktif. Tahan tombol Spasi untuk berbicara.');
    return;
  }

  // Discord behavior: unmuting while deafened automatically undeafens too
  if (voiceState.deafened) {
    voiceState.deafened = false;
    voiceState.muted = voiceState.pushToTalk ? true : false;
    voiceState.preDeafenMuted = voiceState.muted;
    voiceState.audioElements.forEach(el => {
      el.muted = false;
      el.play().catch(() => {});
    });
    playVoiceChime('undeafen');
  } else {
    voiceState.muted = !voiceState.muted;
    playVoiceChime(voiceState.muted ? 'mute' : 'unmute');
  }

  applyLocalMicTrackState();
  syncSelfParticipantRecord();
  updateVoiceControlButtons();
  sendVoiceStateUpdate(false);
}

function toggleVoiceDeafen() {
  if (!voiceState.active) return;

  if (!voiceState.deafened) {
    voiceState.preDeafenMuted = voiceState.muted;
    playVoiceChime('deafen');
    voiceState.deafened = true;
    voiceState.muted = true;
    voiceState.audioElements.forEach(el => {
      el.muted = true;
    });
  } else {
    voiceState.deafened = false;
    voiceState.muted = voiceState.hasMicPermission ? voiceState.preDeafenMuted : true;
    voiceState.audioElements.forEach(el => {
      el.muted = false;
      el.play().catch(() => {});
    });
    playVoiceChime('undeafen');
  }

  applyLocalMicTrackState();
  syncSelfParticipantRecord();
  updateVoiceControlButtons();
  sendVoiceStateUpdate(false);
}

function toggleVoicePushToTalk(enabled) {
  voiceState.pushToTalk = !!enabled;
  voiceState.pttHolding = false;

  const badge = document.getElementById('voicePttBadge');
  if (badge) badge.style.display = voiceState.pushToTalk ? 'inline-block' : 'none';

  if (voiceState.pushToTalk && !voiceState.deafened) {
    voiceState.muted = true;
  }
  applyLocalMicTrackState();
  syncSelfParticipantRecord();
  updateVoiceControlButtons();
  sendVoiceStateUpdate(false);
  showToast(voiceState.pushToTalk ? 'Push-to-Talk aktif: tahan Spasi untuk bicara.' : 'Mode deteksi suara otomatis aktif.');
}

function handleVoicePttDown() {
  if (!voiceState.hasMicPermission || !voiceState.micStream || voiceState.deafened) return;
  voiceState.pttHolding = true;
  voiceState.muted = false;
  applyLocalMicTrackState();
  syncSelfParticipantRecord();
  updateVoiceControlButtons();
  sendVoiceStateUpdate();
}

function handleVoicePttUp() {
  if (!voiceState.pttHolding) return;
  voiceState.pttHolding = false;
  voiceState.muted = true;
  applyLocalMicTrackState();
  syncSelfParticipantRecord();
  updateVoiceControlButtons();
  sendVoiceStateUpdate(false);
}

function setVoiceMasterVolume(val) {
  const pct = Math.max(0, Math.min(100, parseInt(val, 10) || 0));
  voiceState.masterVolume = pct / 100;
  const label = document.getElementById('voiceMasterVolumeLabel');
  if (label) label.textContent = pct + '%';

  voiceState.audioElements.forEach((audioEl, peerId) => {
    const peer = voiceState.participants.get(peerId);
    audioEl.volume = Math.max(0, Math.min(1, (peer ? peer.volume : 1) * voiceState.masterVolume));
  });
}

function setVoicePeerVolume(peerId, val) {
  const pct = Math.max(0, Math.min(100, parseInt(val, 10) || 0));
  const peer = voiceState.participants.get(peerId);
  if (!peer) return;
  peer.volume = pct / 100;

  const audioEl = voiceState.audioElements.get(peerId);
  if (audioEl) {
    audioEl.volume = Math.max(0, Math.min(1, peer.volume * voiceState.masterVolume));
  }

  const label = document.getElementById('voice-vol-text-' + peerId);
  if (label) label.textContent = pct + '%';
}

async function enumerateVoiceMicrophones() {
  const select = document.getElementById('voiceMicSelect');
  if (!select || !navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return;
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const audioInputs = devices.filter(d => d.kind === 'audioinput');
    select.innerHTML = '';
    if (audioInputs.length === 0) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = 'Mikrofon tidak terdeteksi';
      select.appendChild(opt);
      return;
    }
    audioInputs.forEach((dev, idx) => {
      const opt = document.createElement('option');
      opt.value = dev.deviceId;
      opt.textContent = dev.label || ('Mikrofon ' + (idx + 1));
      if (dev.deviceId === voiceState.micDeviceId) opt.selected = true;
      select.appendChild(opt);
    });
  } catch (e) {}
}

async function switchVoiceMicDevice(deviceId) {
  voiceState.micDeviceId = deviceId;
  if (!voiceState.active) return;

  const newStream = await requestVoiceMicStream(deviceId);
  if (!newStream) {
    showToast('Gagal mengganti perangkat mikrofon.', 'error');
    return;
  }

  const newTrack = newStream.getAudioTracks()[0];
  if (!newTrack) return;

  const oldStream = voiceState.micStream;
  voiceState.micStream = newStream;
  voiceState.hasMicPermission = true;
  applyLocalMicTrackState();

  for (const pc of voiceState.peerConnections.values()) {
    const sender = pc.getSenders().find(s => s.track && s.track.kind === 'audio');
    if (sender) {
      try { await sender.replaceTrack(newTrack); } catch (e) {}
    }
  }

  if (oldStream) oldStream.getTracks().forEach(t => t.stop());
  startVoiceVad('self', newStream, voiceState.selfId);
  showToast('Perangkat mikrofon diperbarui.');
}

function toggleVoiceSettings(forceState) {
  const pop = document.getElementById('voiceSettingsPopover');
  const btn = document.getElementById('btnVoiceSettings');
  if (!pop || !btn) return;
  const isOpen = pop.style.display !== 'none';
  const next = typeof forceState === 'boolean' ? forceState : !isOpen;
  pop.style.display = next ? 'flex' : 'none';
  btn.setAttribute('aria-expanded', next ? 'true' : 'false');
  btn.classList.toggle('is-active-panel', next);
  if (next) enumerateVoiceMicrophones();
}

function toggleVoiceQrPanel() {
  const panel = document.getElementById('voiceQrPanel');
  const btn = document.getElementById('btnToggleVoiceQr');
  if (!panel || !btn) return;
  const next = panel.style.display === 'none';
  panel.style.display = next ? 'block' : 'none';
  btn.setAttribute('aria-expanded', next ? 'true' : 'false');

  if (next && voiceState.roomId && voiceState.qrGeneratedForRoom !== voiceState.roomId) {
    const qrBox = document.getElementById('voiceQrcodeBox');
    if (qrBox && typeof QRCode === 'function') {
      qrBox.innerHTML = '';
      new QRCode(qrBox, {
        text: `${window.location.origin}/?voice=${voiceState.roomId}`,
        width: 140,
        height: 140,
        colorDark: '#0a0e17',
        colorLight: '#ffffff'
      });
      voiceState.qrGeneratedForRoom = voiceState.roomId;
    }
  }
}

function copyVoiceShareLink() {
  if (!voiceState.roomId) return;
  const link = `${window.location.origin}/?voice=${voiceState.roomId}`;
  navigator.clipboard.writeText(link).then(() => {
    showToast('Tautan ruang suara disalin ke clipboard.');
  }).catch(() => {
    showToast('Salin kode manual: ' + voiceState.roomId);
  });
}

function toggleVoiceChatDrawer(forceState) {
  const drawer = document.getElementById('voiceChatDrawer');
  const topBtn = document.getElementById('btnVoiceChatToggle');
  const dockBtn = document.getElementById('btnVoiceDockChat');
  if (!drawer) return;

  const next = typeof forceState === 'boolean' ? forceState : (drawer.style.display === 'none');
  drawer.style.display = next ? 'flex' : 'none';
  voiceState.chatOpen = next;

  if (topBtn) {
    topBtn.setAttribute('aria-expanded', next ? 'true' : 'false');
    topBtn.classList.toggle('is-active-panel', next);
  }
  if (dockBtn) {
    dockBtn.setAttribute('aria-pressed', next ? 'true' : 'false');
    dockBtn.classList.toggle('is-active-panel', next);
  }

  if (next) {
    voiceState.unreadCount = 0;
    updateVoiceUnreadBadge();
    const input = document.getElementById('voiceChatInput');
    if (input) setTimeout(() => input.focus(), 50);
  }
}

function updateVoiceUnreadBadge() {
  const badge = document.getElementById('voiceChatUnread');
  if (!badge) return;
  if (voiceState.unreadCount > 0) {
    badge.style.display = 'inline-flex';
    badge.textContent = voiceState.unreadCount > 9 ? '9+' : String(voiceState.unreadCount);
  } else {
    badge.style.display = 'none';
  }
}

function sendVoiceChat() {
  if (!voiceState.active || !ws || ws.readyState !== WebSocket.OPEN) return;
  const input = document.getElementById('voiceChatInput');
  if (!input) return;
  const text = input.value.trim();
  if (!text) return;
  ws.send(JSON.stringify({ type: 'voice-chat', text }));
  input.value = '';
}

function handleVoiceChatMessage(msg) {
  if (!voiceState.active) return;
  const box = document.getElementById('voiceChatBox');
  if (!box) return;

  const empty = document.getElementById('voiceChatEmpty');
  if (empty) empty.remove();

  const isSelf = msg.senderId === voiceState.selfId;
  const item = document.createElement('div');
  item.className = 'chat-msg';

  const header = document.createElement('div');
  header.className = 'chat-msg-header';

  const badge = document.createElement('span');
  badge.className = 'sender-badge ' + (isSelf ? 'host' : 'viewer');
  badge.textContent = isSelf ? (msg.senderName + ' (Anda)') : (msg.senderName || 'Peserta');

  const time = document.createElement('span');
  time.className = 'chat-time';
  time.textContent = msg.time || '';

  const text = document.createElement('div');
  text.className = 'chat-msg-text';
  text.textContent = msg.text || '';

  header.appendChild(badge);
  header.appendChild(time);
  item.appendChild(header);
  item.appendChild(text);
  box.appendChild(item);
  box.scrollTop = box.scrollHeight;

  if (!voiceState.chatOpen && !isSelf) {
    voiceState.unreadCount += 1;
    updateVoiceUnreadBadge();
  }
}

function updateVoiceControlButtons() {
  const sidebarMute = document.getElementById('btnVoiceSidebarMute');
  const sidebarDeafen = document.getElementById('btnVoiceSidebarDeafen');
  const dockMute = document.getElementById('btnVoiceDockMute');
  const dockDeafen = document.getElementById('btnVoiceDockDeafen');
  const dockMuteLabel = document.getElementById('voiceDockMuteLabel');
  const dockDeafenLabel = document.getElementById('voiceDockDeafenLabel');

  const selfAvatar = document.getElementById('voiceSelfBarAvatar');
  const selfNameEl = document.getElementById('voiceSelfBarName');
  const selfStateEl = document.getElementById('voiceSelfBarState');

  if (selfAvatar) {
    selfAvatar.textContent = getVoiceInitials(voiceState.selfName);
    selfAvatar.style.background = getVoiceAvatarColor(voiceState.selfId || voiceState.selfName);
  }
  if (selfNameEl) selfNameEl.textContent = voiceState.selfName || 'Anda';
  if (selfStateEl) {
    if (voiceState.deafened) {
      selfStateEl.textContent = 'Deafen';
      selfStateEl.classList.add('is-warn');
    } else if (!voiceState.hasMicPermission) {
      selfStateEl.textContent = 'Pendengar';
      selfStateEl.classList.add('is-warn');
    } else if (voiceState.muted) {
      selfStateEl.textContent = voiceState.pushToTalk ? 'PTT Siaga' : 'Mic Mati';
      selfStateEl.classList.add('is-warn');
    } else {
      selfStateEl.textContent = 'Mic Aktif';
      selfStateEl.classList.remove('is-warn');
    }
  }

  const micSvgPath = voiceState.muted ? VOICE_ICONS.micOff : VOICE_ICONS.micOn;
  const deafenSvgPath = voiceState.deafened ? VOICE_ICONS.headphonesOff : VOICE_ICONS.headphonesOn;

  if (sidebarMute) {
    sidebarMute.innerHTML = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${micSvgPath}</svg>`;
    sidebarMute.classList.toggle('is-danger', voiceState.muted);
    sidebarMute.setAttribute('aria-pressed', voiceState.muted ? 'true' : 'false');
  }
  if (sidebarDeafen) {
    sidebarDeafen.innerHTML = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${deafenSvgPath}</svg>`;
    sidebarDeafen.classList.toggle('is-danger', voiceState.deafened);
    sidebarDeafen.setAttribute('aria-pressed', voiceState.deafened ? 'true' : 'false');
  }
  if (dockMute) {
    const svg = dockMute.querySelector('svg');
    if (svg) svg.innerHTML = micSvgPath;
    dockMute.classList.toggle('is-danger', voiceState.muted);
    dockMute.setAttribute('aria-pressed', voiceState.muted ? 'true' : 'false');
  }
  if (dockDeafen) {
    const svg = dockDeafen.querySelector('svg');
    if (svg) svg.innerHTML = deafenSvgPath;
    dockDeafen.classList.toggle('is-danger', voiceState.deafened);
    dockDeafen.setAttribute('aria-pressed', voiceState.deafened ? 'true' : 'false');
  }
  if (dockMuteLabel) dockMuteLabel.textContent = voiceState.muted ? 'Bisu' : 'Mikrofon';
  if (dockDeafenLabel) dockDeafenLabel.textContent = voiceState.deafened ? 'Deafen Aktif' : 'Deafen';
}

function buildVoiceStatusText(peer) {
  if (peer.deafened) return 'Deafen';
  if (peer.muted) return 'Bisu';
  if (peer.speaking) return 'Bicara';
  if (peer.id !== voiceState.selfId && peer.connectionState && peer.connectionState !== 'connected') {
    if (peer.connectionState === 'failed' || peer.connectionState === 'disconnected') return 'Terputus';
    return 'Menghubungkan...';
  }
  return '';
}

function renderVoiceMemberList() {
  const list = document.getElementById('voiceMemberList');
  const countEl = document.getElementById('voiceParticipantCount');
  if (countEl) countEl.textContent = String(voiceState.participants.size);
  if (!list) return;

  list.innerHTML = '';
  voiceState.participants.forEach((peer) => {
    const isSelf = peer.id === voiceState.selfId;
    const li = document.createElement('li');
    li.className = 'voice-member-row' + (peer.speaking ? ' is-speaking' : '');
    li.id = 'voice-member-' + peer.id;

    const left = document.createElement('div');
    left.className = 'voice-member-left';

    const avatar = document.createElement('div');
    avatar.className = 'voice-mini-avatar';
    avatar.style.background = getVoiceAvatarColor(peer.id);
    avatar.textContent = getVoiceInitials(peer.name);

    const nameWrap = document.createElement('div');
    nameWrap.className = 'voice-member-name-wrap';

    const nameEl = document.createElement('div');
    nameEl.className = 'voice-member-name';
    nameEl.textContent = peer.name;
    if (isSelf) {
      const tag = document.createElement('span');
      tag.className = 'voice-member-self-tag';
      tag.textContent = '(Anda)';
      nameEl.appendChild(tag);
    }
    nameWrap.appendChild(nameEl);
    left.appendChild(avatar);
    left.appendChild(nameWrap);

    const icons = document.createElement('div');
    icons.className = 'voice-member-status-icons';
    icons.id = 'voice-member-icons-' + peer.id;
    icons.innerHTML = renderVoiceMemberStatusIconsHtml(peer);

    li.appendChild(left);
    li.appendChild(icons);
    list.appendChild(li);
  });
}

function renderVoiceMemberStatusIconsHtml(peer) {
  let html = '';
  if (peer.deafened) {
    html += `<span class="voice-status-icon is-deafened" title="Deafen" aria-label="Deafen"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${VOICE_ICONS.headphonesOff}</svg></span>`;
  } else if (peer.muted) {
    html += `<span class="voice-status-icon is-muted" title="Mikrofon dibisukan" aria-label="Mikrofon dibisukan"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${VOICE_ICONS.micOff}</svg></span>`;
  } else if (peer.speaking) {
    html += `<span class="voice-status-icon is-speaking" title="Sedang berbicara" aria-label="Sedang berbicara"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${VOICE_ICONS.micOn}</svg></span>`;
  }
  return html;
}

function renderVoiceGrid() {
  const grid = document.getElementById('voiceParticipantGrid');
  const waitingCard = document.getElementById('voiceWaitingCard');
  if (!grid) return;

  const count = voiceState.participants.size;
  grid.setAttribute('data-count', count <= 1 ? '1' : (count === 2 ? '2' : 'many'));
  if (waitingCard) {
    waitingCard.style.display = count <= 1 ? 'block' : 'none';
  }

  grid.innerHTML = '';
  voiceState.participants.forEach((peer) => {
    const isSelf = peer.id === voiceState.selfId;
    const tile = document.createElement('div');
    tile.className = 'voice-tile' + (peer.speaking ? ' is-speaking' : '') + (peer.muted ? ' is-muted' : '');
    tile.id = 'voice-tile-' + peer.id;

    // Top-right explicit status flag (icon + text, never color-only)
    const topRight = document.createElement('div');
    topRight.className = 'voice-tile-top-right';
    topRight.id = 'voice-tile-flag-' + peer.id;
    topRight.innerHTML = renderVoiceTileFlagHtml(peer);

    // Center avatar + speaking waveform
    const avatarWrap = document.createElement('div');
    avatarWrap.className = 'voice-avatar-wrap';

    const avatar = document.createElement('div');
    avatar.className = 'voice-avatar';
    avatar.style.background = getVoiceAvatarColor(peer.id);
    avatar.textContent = getVoiceInitials(peer.name);

    const wave = document.createElement('span');
    wave.className = 'voice-tile-wave';
    wave.setAttribute('aria-hidden', 'true');
    wave.innerHTML = '<span class="wave-bar"></span><span class="wave-bar"></span><span class="wave-bar"></span>';

    avatarWrap.appendChild(avatar);
    avatarWrap.appendChild(wave);

    // Footer: nameplate + optional RTT or per-peer volume slider
    const footer = document.createElement('div');
    footer.className = 'voice-tile-footer';

    const nameplate = document.createElement('div');
    nameplate.className = 'voice-nameplate';
    const nameText = document.createElement('span');
    nameText.className = 'voice-nameplate-text';
    nameText.textContent = isSelf ? (peer.name + ' (Anda)') : peer.name;
    nameplate.appendChild(nameText);
    footer.appendChild(nameplate);

    if (isSelf) {
      const rttLabel = document.createElement('span');
      rttLabel.className = 'voice-rtt-label';
      rttLabel.id = 'voice-rtt-' + peer.id;
      rttLabel.textContent = voiceState.hasMicPermission ? 'Mic siap' : 'Pendengar';
      footer.appendChild(rttLabel);
    } else {
      const volWrap = document.createElement('div');
      volWrap.className = 'voice-peer-volume';

      const volSlider = document.createElement('input');
      volSlider.type = 'range';
      volSlider.min = '0';
      volSlider.max = '100';
      volSlider.value = String(Math.round((peer.volume ?? 1) * 100));
      volSlider.setAttribute('aria-label', 'Volume untuk ' + peer.name);
      volSlider.oninput = (e) => setVoicePeerVolume(peer.id, e.target.value);

      const volText = document.createElement('span');
      volText.className = 'voice-peer-vol-text';
      volText.id = 'voice-vol-text-' + peer.id;
      volText.textContent = Math.round((peer.volume ?? 1) * 100) + '%';

      volWrap.appendChild(volSlider);
      volWrap.appendChild(volText);
      footer.appendChild(volWrap);
    }

    tile.appendChild(topRight);
    tile.appendChild(avatarWrap);
    if (!isSelf) {
      const connRow = document.createElement('div');
      connRow.className = 'voice-tile-conn-row';
      connRow.id = 'voice-conn-row-' + peer.id;
      connRow.innerHTML = renderVoiceConnRowHtml(peer);
      tile.appendChild(connRow);
    }
    tile.appendChild(footer);
    grid.appendChild(tile);
  });
}

function renderVoiceConnRowHtml(peer) {
  if (peer.reconnecting) {
    return `<span class="voice-conn-chip is-warn">Menyambung ulang...</span>`;
  }
  const st = peer.connectionState || 'connecting';
  if (st === 'connected') {
    const label = typeof peer.rttMs === 'number' ? `Terhubung · ${peer.rttMs} ms` : 'Terhubung';
    return `<span class="voice-conn-chip is-ok">${label}</span>`;
  }
  if (st === 'failed' || st === 'disconnected') {
    return `<span class="voice-conn-chip is-warn">Koneksi audio terputus</span><button type="button" class="voice-retry-btn" onclick="reconnectVoicePeer('${escapeHtml(peer.id)}')">Coba Lagi</button>`;
  }
  return `<span class="voice-conn-chip">Menghubungkan...</span>`;
}

function renderVoiceTileFlagHtml(peer) {
  const statusText = buildVoiceStatusText(peer);
  if (!statusText) return '';

  if (peer.deafened) {
    return `<span class="voice-tile-flag is-danger"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${VOICE_ICONS.headphonesOff}</svg><span>Deafen</span></span>`;
  }
  if (peer.muted) {
    return `<span class="voice-tile-flag is-danger"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${VOICE_ICONS.micOff}</svg><span>Bisu</span></span>`;
  }
  if (peer.speaking) {
    return `<span class="voice-tile-flag is-speaking"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${VOICE_ICONS.micOn}</svg><span>Bicara</span></span>`;
  }
  return `<span class="voice-tile-flag is-connecting"><span>${escapeHtml(statusText)}</span></span>`;
}

function updateVoicePeerDomState(peerId) {
  const peer = voiceState.participants.get(peerId);
  if (!peer) return;

  const memberRow = document.getElementById('voice-member-' + peerId);
  if (memberRow) {
    memberRow.classList.toggle('is-speaking', !!peer.speaking);
  }
  const memberIcons = document.getElementById('voice-member-icons-' + peerId);
  if (memberIcons) {
    memberIcons.innerHTML = renderVoiceMemberStatusIconsHtml(peer);
  }

  const tile = document.getElementById('voice-tile-' + peerId);
  if (tile) {
    tile.classList.toggle('is-speaking', !!peer.speaking);
    tile.classList.toggle('is-muted', !!peer.muted);
  }
  const flag = document.getElementById('voice-tile-flag-' + peerId);
  if (flag) {
    flag.innerHTML = renderVoiceTileFlagHtml(peer);
  }
  const connRow = document.getElementById('voice-conn-row-' + peerId);
  if (connRow) {
    connRow.innerHTML = renderVoiceConnRowHtml(peer);
  }

  if (peerId === voiceState.selfId) {
    const userBar = document.querySelector('.voice-user-bar');
    if (userBar) userBar.classList.toggle('is-speaking', !!peer.speaking);
  }
}

function startVoiceCallTimer() {
  if (voiceState.timerInterval) clearInterval(voiceState.timerInterval);
  const timerEl = document.getElementById('voiceCallTimer');
  if (timerEl) timerEl.textContent = '00:00';

  voiceState.timerInterval = setInterval(() => {
    if (!voiceState.active || !voiceState.callStartedAt) return;
    const elapsed = Math.floor((Date.now() - voiceState.callStartedAt) / 1000);
    const hrs = Math.floor(elapsed / 3600);
    const mins = Math.floor((elapsed % 3600) / 60);
    const secs = elapsed % 60;
    const pad = n => String(n).padStart(2, '0');
    if (timerEl) {
      timerEl.textContent = hrs > 0 ? `${pad(hrs)}:${pad(mins)}:${pad(secs)}` : `${pad(mins)}:${pad(secs)}`;
    }
  }, 1000);
}

function startVoiceStatsMonitor() {
  if (voiceState.statsInterval) clearInterval(voiceState.statsInterval);
  voiceState.statsInterval = setInterval(async () => {
    if (!voiceState.active) return;
    const rttEl = document.getElementById('voice-rtt-' + voiceState.selfId);
    if (!rttEl) return;

    let bestRtt = null;
    for (const [peerId, pc] of voiceState.peerConnections.entries()) {
      if (pc.connectionState !== 'connected') continue;
      try {
        const stats = await pc.getStats();
        let peerRtt = null;
        stats.forEach((report) => {
          if (report.type === 'candidate-pair' && report.state === 'succeeded' && typeof report.currentRoundTripTime === 'number') {
            const ms = Math.round(report.currentRoundTripTime * 1000);
            if (peerRtt === null || ms < peerRtt) peerRtt = ms;
            if (bestRtt === null || ms < bestRtt) bestRtt = ms;
          }
        });
        const peer = voiceState.participants.get(peerId);
        if (peer && peer.rttMs !== peerRtt) {
          peer.rttMs = peerRtt;
          updateVoicePeerDomState(peerId);
        }
      } catch (e) {}
    }

    if (bestRtt !== null) {
      rttEl.textContent = bestRtt + ' ms';
    } else if (voiceState.peerConnections.size === 0) {
      rttEl.textContent = voiceState.hasMicPermission ? 'Mic siap' : 'Pendengar';
    }
  }, 2500);
}

function leaveVoiceRoom(skipServerNotify = false) {
  if (!voiceState.active && !voiceState.joining) return;

  if (!skipServerNotify) {
    playVoiceChime('leave');
    if (ws && ws.readyState === WebSocket.OPEN && voiceState.active) {
      ws.send(JSON.stringify({ type: 'leave-voice-room' }));
    }
  }

  stopVoiceKeepalive();
  clearVoiceMediaSession();
  releaseVoiceWakeLock();

  if (voiceState.timerInterval) {
    clearInterval(voiceState.timerInterval);
    voiceState.timerInterval = null;
  }
  if (voiceState.statsInterval) {
    clearInterval(voiceState.statsInterval);
    voiceState.statsInterval = null;
  }
  if (voiceState.remoteLevelInterval) {
    clearInterval(voiceState.remoteLevelInterval);
    voiceState.remoteLevelInterval = null;
  }

  stopAllVoiceVad();

  for (const peerId of Array.from(voiceState.peerConnections.keys())) {
    closeVoicePeer(peerId);
  }
  voiceState.pendingCandidates.clear();
  voiceState.signalQueues.clear();
  voiceState.iceRestartAttempts.clear();
  voiceState.iceDisconnectTimers.forEach(t => clearTimeout(t));
  voiceState.iceDisconnectTimers.clear();
  voiceState.participants.clear();

  if (voiceState.micStream) {
    voiceState.micStream.getTracks().forEach(t => {
      t.onended = null;
      t.stop();
    });
    voiceState.micStream = null;
  }

  voiceState.active = false;
  voiceState.joining = false;
  voiceState.roomId = null;
  voiceState.selfId = null;
  voiceState.reconnectToken = null;
  voiceState.hasMicPermission = false;
  voiceState.muted = false;
  voiceState.deafened = false;
  voiceState.preDeafenMuted = false;
  voiceState.pttHolding = false;
  voiceState.speaking = false;
  voiceState.callStartedAt = null;
  voiceState.chatOpen = false;
  voiceState.unreadCount = 0;
  voiceState.qrGeneratedForRoom = null;

  if (currentRole === 'voice') currentRole = null;
  activeRoomId = null;

  document.body.classList.remove('is-voice-active');
  const workspace = document.getElementById('voiceActiveWorkspace');
  const joinCard = document.getElementById('voiceJoinCard');
  const qrPanel = document.getElementById('voiceQrPanel');
  const settingsPop = document.getElementById('voiceSettingsPopover');
  const chatDrawer = document.getElementById('voiceChatDrawer');

  if (workspace) workspace.style.display = 'none';
  if (joinCard) joinCard.style.display = 'block';
  if (qrPanel) qrPanel.style.display = 'none';
  if (settingsPop) settingsPop.style.display = 'none';
  if (chatDrawer) chatDrawer.style.display = 'none';

  setVoiceJoinButtonsDisabled(false);
  if (!skipServerNotify) {
    setVoiceStatusBanner('Anda telah keluar dari ruang suara.', 'idle');
    showToast('Keluar dari ruang suara.');
  }
  updateVoiceControlButtons();
}

function handleVoiceRoomResumed(data) {
  if (!voiceState.active) return;
  const serverIds = new Set();
  (data.participants || []).forEach(p => {
    serverIds.add(p.id);
    upsertVoiceParticipant(p);
  });

  // Remove peers that actually left while this client was backgrounded
  Array.from(voiceState.participants.keys()).forEach(peerId => {
    if (peerId !== voiceState.selfId && !serverIds.has(peerId)) {
      closeVoicePeer(peerId);
      voiceState.participants.delete(peerId);
    }
  });

  renderVoiceMemberList();
  renderVoiceGrid();

  // Reconnect peer connections that dropped during game/background freeze
  voiceState.participants.forEach((_, peerId) => {
    if (peerId === voiceState.selfId) return;
    const pc = voiceState.peerConnections.get(peerId);
    if (!pc || pc.connectionState === 'closed' || pc.iceConnectionState === 'failed' || pc.iceConnectionState === 'disconnected') {
      if (voiceState.selfId > peerId || !pc || pc.connectionState === 'closed') {
        reconnectVoicePeer(peerId);
      }
    }
  });

  recoverVoiceAudioOnForeground();
  showToast('Koneksi ruang suara dipulihkan.');
}

function handleVoiceResumeFailed(data) {
  if (!voiceState.active) return;
  leaveVoiceRoom(true);
  setVoiceStatusBanner(data.message || 'Sesi ruang suara sudah berakhir. Silakan gabung kembali.', 'error');
  showToast(data.message || 'Sesi ruang suara sudah berakhir.', 'error');
}

function handleVoicePeerConnection(data) {
  if (!voiceState.active || !data.peerId) return;
  const peer = voiceState.participants.get(data.peerId);
  if (!peer) return;
  peer.reconnecting = !!data.reconnecting;
  updateVoicePeerDomState(data.peerId);
}

function startVoiceKeepalive() {
  stopVoiceKeepalive();
  voiceState.lastPongAt = Date.now();
  voiceState.keepaliveInterval = setInterval(() => {
    if (!voiceState.active) return;
    if (!ws || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) {
      initWebSocket();
      return;
    }
    if (ws.readyState === WebSocket.OPEN) {
      // Detect silent half-open TCP socket after mobile OS sleep / game switch
      if (Date.now() - voiceState.lastPongAt > 30000) {
        try { ws.close(); } catch (e) {}
        return;
      }
      ws.send(JSON.stringify({ type: 'voice-ping', ts: Date.now() }));
    }
  }, 12000);
}

function stopVoiceKeepalive() {
  if (voiceState.keepaliveInterval) {
    clearInterval(voiceState.keepaliveInterval);
    voiceState.keepaliveInterval = null;
  }
}

function setVoiceMediaSession(roomId) {
  if (!('mediaSession' in navigator)) return;
  try {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: 'Ruang Suara · ' + roomId,
      artist: 'ScreenCast',
      album: 'Panggilan Suara Aktif'
    });
    navigator.mediaSession.playbackState = 'playing';
  } catch (e) {}
}

function clearVoiceMediaSession() {
  if (!('mediaSession' in navigator)) return;
  try {
    navigator.mediaSession.metadata = null;
    navigator.mediaSession.playbackState = 'none';
  } catch (e) {}
}

async function requestVoiceWakeLock() {
  if (!('wakeLock' in navigator) || !voiceState.active) return;
  if (document.visibilityState !== 'visible') return;
  try {
    if (voiceState.wakeLock) return;
    voiceState.wakeLock = await navigator.wakeLock.request('screen');
    voiceState.wakeLock.addEventListener('release', () => {
      voiceState.wakeLock = null;
    });
  } catch (e) {}
}

function releaseVoiceWakeLock() {
  if (!voiceState.wakeLock) return;
  try {
    voiceState.wakeLock.release().catch(() => {});
  } catch (e) {}
  voiceState.wakeLock = null;
}

function bindVoiceMicTrackEnded() {
  if (!voiceState.micStream) return;
  voiceState.micStream.getAudioTracks().forEach(track => {
    track.onended = () => {
      if (!voiceState.active) return;
      voiceState.hasMicPermission = false;
      const listenerBanner = document.getElementById('voiceListenerBanner');
      if (listenerBanner) listenerBanner.style.display = 'flex';
      syncSelfParticipantRecord();
      updateVoiceControlButtons();
      if (document.visibilityState === 'visible') {
        reacquireVoiceMicSilently();
      }
    };
  });
}

async function reacquireVoiceMicSilently() {
  if (!voiceState.active) return;
  const stream = await requestVoiceMicStream(voiceState.micDeviceId);
  if (!stream) return;
  const newTrack = stream.getAudioTracks()[0];
  if (!newTrack) return;

  if (voiceState.micStream) {
    voiceState.micStream.getTracks().forEach(t => {
      t.onended = null;
      t.stop();
    });
  }
  voiceState.micStream = stream;
  voiceState.hasMicPermission = true;
  bindVoiceMicTrackEnded();
  applyLocalMicTrackState();

  for (const [peerId, pc] of voiceState.peerConnections.entries()) {
    const sender = pc.getSenders().find(s => s.track && s.track.kind === 'audio');
    if (sender) {
      try { await sender.replaceTrack(newTrack); } catch (e) {}
    } else {
      const t = (pc.getTransceivers ? pc.getTransceivers() : []).find(tr => tr.receiver && tr.receiver.track && tr.receiver.track.kind === 'audio');
      if (t) {
        try {
          t.direction = 'sendrecv';
          await t.sender.replaceTrack(newTrack);
          await createAndSendVoiceOffer(peerId, pc, false);
        } catch (e) {}
      }
    }
  }

  const listenerBanner = document.getElementById('voiceListenerBanner');
  if (listenerBanner) listenerBanner.style.display = 'none';
  startVoiceVad('self', stream, voiceState.selfId);
  syncSelfParticipantRecord();
  updateVoiceControlButtons();
}

function recoverVoiceAudioOnForeground() {
  if (!voiceState.active) return;
  getSharedVoiceAudioCtx();
  unlockVoiceAudioPlayback();
  requestVoiceWakeLock();

  if (!ws || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) {
    initWebSocket();
  }

  const curTrack = voiceState.micStream ? voiceState.micStream.getAudioTracks()[0] : null;
  if (curTrack && curTrack.readyState === 'ended') {
    reacquireVoiceMicSilently();
  }

  voiceState.peerConnections.forEach((pc, peerId) => {
    if (pc.iceConnectionState === 'failed' || pc.iceConnectionState === 'disconnected') {
      if (voiceState.selfId > peerId) {
        reconnectVoicePeer(peerId);
      }
    }
  });
}

function bindVoiceLifecycleHandlers() {
  if (voiceState.lifecycleBound) return;
  voiceState.lifecycleBound = true;

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && voiceState.active) {
      recoverVoiceAudioOnForeground();
    }
  });

  window.addEventListener('pageshow', () => {
    if (voiceState.active) {
      recoverVoiceAudioOnForeground();
    }
  });

  window.addEventListener('online', () => {
    if (voiceState.active) {
      recoverVoiceAudioOnForeground();
    }
  });
}
