(() => {
  'use strict';

  const CONFIG = window.ALOTHMANIYOUN_CONFIG || {};
  const GROUP_ROOM_ID = 'family';
  const STORAGE_KEY = 'alothmaniyoun_session_v2';
  const THEME_KEY = 'alothmaniyoun_theme';
  const DEVICE_KEY = 'alothmaniyoun_device_id';

  const AVATAR_COLORS = [
    '#0B5D4A', '#1E6F5C', '#2E8B57', '#0F766E',
    '#B45309', '#9A3412', '#7C3AED', '#2563EB',
    '#0369A1', '#BE123C', '#4338CA', '#4D7C0F',
  ];

  const EMOJIS = [
    '😀','😄','😁','😂','🤣','😊','😍','🥰','😘','🤗','😎','🤩','😇','🙏',
    '❤️','💚','💛','🤍','💖','🎉','✨','🌙','⭐','🕌','🌹','☕','🍵','🫖',
    '👍','👏','🤝','💪','🙌','👌','✌️','🔥','💯','✅','📌','📣','😄','😅',
    '😢','😭','😮','🤔','😴','🤍','🎂','🍽️','🏠','🚗','📞','💬','👋','🤲',
  ];

  // ---------------------------------------------------------------------------
  // Server URL helpers
  // ---------------------------------------------------------------------------
  function getApiBase() {
    const raw = (CONFIG.serverUrl || '').trim().replace(/\/+$/, '');
    if (raw) return raw;
    return window.location.origin;
  }

  function getWsUrl(token) {
    const base = getApiBase();
    const wsBase = base.replace(/^https:/i, 'wss:').replace(/^http:/i, 'ws:');
    return `${wsBase}/ws?token=${encodeURIComponent(token)}`;
  }

  function resolveMediaUrl(url) {
    if (!url) return '';
    if (/^https?:\/\//i.test(url) || url.startsWith('data:')) return url;
    return `${getApiBase()}${url.startsWith('/') ? '' : '/'}${url}`;
  }

  // ---------------------------------------------------------------------------
  // State
  // ---------------------------------------------------------------------------
  const state = {
    token: null,
    me: null,
    members: [],
    conversations: {}, // roomId -> { lastMessage, unread }
    messages: {},      // roomId -> Array<msg>
    hasMore: {},       // roomId -> boolean
    announcement: null,
    activeTab: 'chats',
    activeRoomId: null,
    searchQuery: '',
    selectedColor: AVATAR_COLORS[0],
    replyTo: null,
    actionMsg: null,
    reportTarget: null,
    muteTargetId: null,
    openReports: 0,
    ownerData: null,
    ownerReportFilter: 'open',
    typingByRoom: {}, // roomId -> Map<memberId, { name, timer }>
    ws: null,
    wsReconnectDelay: 1200,
    wsReconnectTimer: null,
    pingTimer: null,
    myTypingTimer: null,
    isRecording: false,
    mediaRecorder: null,
    recChunks: [],
    recTimerInterval: null,
    recSeconds: 0,
    recStream: null,
    activeAudio: null,
    activeAudioBtn: null,
    maxUploadMb: 15,
    scrollUnread: 0,
  };

  // ---------------------------------------------------------------------------
  // DOM Helpers
  // ---------------------------------------------------------------------------
  const $ = (id) => document.getElementById(id);

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function dmRoomId(a, b) {
    return 'dm:' + [a, b].sort().join(':');
  }

  function getMember(id) {
    return state.members.find((m) => m.id === id) || null;
  }

  function getOtherMemberIdFromDm(roomId) {
    if (!roomId || !roomId.startsWith('dm:') || !state.me) return null;
    const parts = roomId.slice(3).split(':');
    return parts[0] === state.me.id ? parts[1] : parts[0];
  }

  function getInitial(name) {
    const t = String(name || 'ع').trim();
    return t ? t[0] : 'ع';
  }

  function getDeviceId() {
    let id = localStorage.getItem(DEVICE_KEY);
    if (!id) {
      id = 'dev_' + Math.random().toString(36).slice(2) + Date.now().toString(36);
      localStorage.setItem(DEVICE_KEY, id);
    }
    return id;
  }

  function formatTime(ts) {
    if (!ts) return '';
    return new Date(ts).toLocaleTimeString('ar-EG', { hour: '2-digit', minute: '2-digit' });
  }

  function formatDateLabel(ts) {
    const d = new Date(ts);
    const now = new Date();
    const startOfDay = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
    const diffDays = Math.round((startOfDay(now) - startOfDay(d)) / 86400000);
    if (diffDays === 0) return 'اليوم';
    if (diffDays === 1) return 'أمس';
    return d.toLocaleDateString('ar-EG', { day: 'numeric', month: 'long', year: d.getFullYear() !== now.getFullYear() ? 'numeric' : undefined });
  }

  function formatLastSeen(ts) {
    if (!ts) return 'غير متصل';
    const diffSec = Math.floor((Date.now() - ts) / 1000);
    if (diffSec < 60) return 'آخر ظهور قبل لحظات';
    if (diffSec < 3600) return `آخر ظهور قبل ${Math.floor(diffSec / 60)} د`;
    if (diffSec < 86400) return `آخر ظهور اليوم ${formatTime(ts)}`;
    return `آخر ظهور ${formatDateLabel(ts)} ${formatTime(ts)}`;
  }

  function formatBytes(bytes) {
    if (!bytes) return '';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1048576) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / 1048576).toFixed(1)} MB`;
  }

  function formatDuration(sec) {
    const s = Math.max(0, Math.round(Number(sec || 0)));
    const m = Math.floor(s / 60);
    const r = s % 60;
    return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
  }

  function messagePreviewText(msg) {
    if (!msg) return 'لا توجد رسائل بعد';
    if (msg.deleted || msg.type === 'deleted') return '🚫 تم حذف هذه الرسالة';
    if (msg.type === 'image') return msg.text ? `📷 ${msg.text}` : '📷 صورة';
    if (msg.type === 'audio') return `🎤 رسالة صوتية (${formatDuration(msg.duration)})`;
    if (msg.type === 'file') return `📎 ${msg.mediaName || 'ملف مرفق'}`;
    return msg.text || '';
  }

  let toastTimer = null;
  function showToast(text, duration = 2800) {
    const el = $('toast');
    el.textContent = text;
    el.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), duration);
  }

  function showConnBanner(visible, text = 'جاري إعادة الاتصال بخادم العائلة...') {
    const el = $('conn-banner');
    $('conn-banner-text').textContent = text;
    el.classList.toggle('hidden', !visible);
  }

  function notifyNative(title, body, roomId) {
    try {
      if (window.AndroidBridge && typeof window.AndroidBridge.showNotification === 'function') {
        window.AndroidBridge.showNotification(String(title), String(body), String(roomId || ''));
      }
    } catch {
      // ignore
    }
  }

  // Soft audio ping using Web Audio API
  let audioCtx = null;
  function playChime(isReport = false) {
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      if (!audioCtx) audioCtx = new Ctx();
      if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.type = isReport ? 'triangle' : 'sine';
      osc.frequency.setValueAtTime(isReport ? 660 : 520, audioCtx.currentTime);
      osc.frequency.exponentialRampToValueAtTime(isReport ? 880 : 740, audioCtx.currentTime + 0.11);
      gain.gain.setValueAtTime(0.08, audioCtx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, audioCtx.currentTime + 0.22);
      osc.connect(gain);
      gain.connect(audioCtx.destination);
      osc.start();
      osc.stop(audioCtx.currentTime + 0.24);
    } catch {
      // ignore
    }
  }

  // ---------------------------------------------------------------------------
  // API Helper
  // ---------------------------------------------------------------------------
  async function api(path, opts = {}) {
    const headers = Object.assign({ 'Content-Type': 'application/json' }, opts.headers || {});
    if (state.token) headers.Authorization = `Bearer ${state.token}`;
    let res;
    try {
      res = await fetch(`${getApiBase()}${path}`, Object.assign({}, opts, { headers }));
    } catch {
      const netErr = new Error('تعذر الاتصال بخادم العائلة حاليًا. تأكد من اتصالك بالإنترنت وحاول مرة أخرى.');
      netErr.isNetwork = true;
      throw netErr;
    }
    let data = {};
    try {
      data = await res.json();
    } catch {
      data = {};
    }
    if (!res.ok) {
      let fallbackMsg = 'تعذر الاتصال بخادم العائلة حاليًا. حاول مرة أخرى بعد لحظات.';
      if (res.status === 404) {
        fallbackMsg = 'خادم العائلة غير متاح على هذا العنوان حاليًا. يرجى التواصل مع المالك للتأكد من تشغيل الخادم.';
      } else if (res.status >= 500) {
        fallbackMsg = 'الخادم يمر بعطل مؤقت حاليًا. يرجى المحاولة بعد قليل.';
      } else if (res.status === 401) {
        fallbackMsg = 'انتهت صلاحية الجلسة، يرجى إعادة الدخول.';
      } else if (res.status === 403) {
        fallbackMsg = 'غير مسموح بهذا الإجراء.';
      }
      const err = new Error(data.error || fallbackMsg);
      err.status = res.status;
      throw err;
    }
    return data;
  }

  // ---------------------------------------------------------------------------
  // Theme & Colors
  // ---------------------------------------------------------------------------
  function initTheme() {
    const saved = localStorage.getItem(THEME_KEY);
    if (saved === 'dark') document.body.classList.add('dark');
    $('theme-toggle-btn').addEventListener('click', () => {
      document.body.classList.toggle('dark');
      localStorage.setItem(THEME_KEY, document.body.classList.contains('dark') ? 'dark' : 'light');
    });
  }

  function initColorPicker() {
    const row = $('color-picker-row');
    row.innerHTML = '';
    AVATAR_COLORS.forEach((color) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'color-swatch' + (color === state.selectedColor ? ' active' : '');
      b.style.background = color;
      b.addEventListener('click', () => {
        state.selectedColor = color;
        row.querySelectorAll('.color-swatch').forEach((s) => s.classList.remove('active'));
        b.classList.add('active');
        $('auth-avatar-preview').style.background = color;
      });
      row.appendChild(b);
    });
    $('auth-avatar-preview').style.background = state.selectedColor;
    $('name-input').addEventListener('input', (e) => {
      $('auth-avatar-preview').textContent = getInitial(e.target.value);
    });
  }

  function initEmojiPicker() {
    const el = $('emoji-picker');
    el.innerHTML = EMOJIS.map((em) => `<button type="button" class="emoji-btn-item">${em}</button>`).join('');
    el.addEventListener('click', (e) => {
      const btn = e.target.closest('.emoji-btn-item');
      if (!btn) return;
      const input = $('message-input');
      input.value += btn.textContent;
      input.dispatchEvent(new Event('input'));
      input.focus();
    });
  }

  // ---------------------------------------------------------------------------
  // Session Persistence
  // ---------------------------------------------------------------------------
  function saveSession() {
    if (state.token) {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ token: state.token }));
    }
  }

  function clearSession() {
    localStorage.removeItem(STORAGE_KEY);
    state.token = null;
    state.me = null;
    state.members = [];
    state.conversations = {};
    state.messages = {};
    state.activeRoomId = null;
    state.ownerData = null;
    if (state.ws) {
      try { state.ws.close(); } catch {}
      state.ws = null;
    }
    clearTimeout(state.wsReconnectTimer);
    clearInterval(state.pingTimer);
  }

  async function logout(reason) {
    if (state.token) {
      try { await api('/api/auth/logout', { method: 'POST' }); } catch {}
    }
    clearSession();
    showAuthScreen();
    if (reason) showToast(reason, 4000);
  }

  function showAuthScreen() {
    $('auth-screen').classList.remove('hidden');
    $('app-shell').classList.add('hidden');
    $('app-shell').classList.remove('chat-open');
    showConnBanner(false);
  }

  function showAppShell() {
    $('auth-screen').classList.add('hidden');
    $('app-shell').classList.remove('hidden');
    const isOwner = state.me?.role === 'owner';
    $('owner-crown-btn').classList.toggle('hidden', !isOwner);
    $('owner-tab-btn').classList.toggle('hidden', !isOwner);
    $('menu-owner-label').textContent = isOwner ? 'فتح لوحة المالك' : 'دخول المالك (برمز سري)';
    updateOwnerBadges();
    renderAnnouncement();
    renderAllLists();
    updateMutedBanner();
  }

  // ---------------------------------------------------------------------------
  // Bootstrap & WebSocket
  // ---------------------------------------------------------------------------
  async function bootstrapAndConnect() {
    try {
      const data = await api('/api/bootstrap');
      state.me = data.me;
      state.members = data.members || [];
      state.conversations = data.conversations || {};
      state.announcement = data.announcement || null;
      state.openReports = data.openReports || 0;
      state.maxUploadMb = data.maxUploadMb || 15;
      showConnBanner(false);
      showAppShell();
      connectWebSocket();

      // Restore current room if open
      if (state.activeRoomId) {
        renderChatHeader();
        await loadRoomMessages(state.activeRoomId, false);
      } else if (window.innerWidth > 820) {
        openRoom(GROUP_ROOM_ID);
      }
    } catch (err) {
      if (err.status === 401) {
        clearSession();
        showAuthScreen();
      } else {
        showConnBanner(true, 'تعذر الاتصال بخادم العائلة — جاري إعادة المحاولة...');
        setTimeout(() => {
          if (state.token) bootstrapAndConnect();
        }, 3500);
      }
    }
  }

  function connectWebSocket() {
    if (!state.token) return;
    clearTimeout(state.wsReconnectTimer);
    if (state.ws) {
      try { state.ws.close(); } catch {}
    }

    const ws = new WebSocket(getWsUrl(state.token));
    state.ws = ws;

    ws.onopen = () => {
      state.wsReconnectDelay = 1200;
      showConnBanner(false);
      $('header-me-status').textContent = state.me?.role === 'owner' ? '👑 المالك • متصل' : 'متصل الآن';
      clearInterval(state.pingTimer);
      state.pingTimer = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'ping' }));
        }
      }, 22000);
    };

    ws.onmessage = (evt) => {
      let msg;
      try { msg = JSON.parse(evt.data); } catch { return; }
      handleWsEvent(msg);
    };

    ws.onclose = () => {
      clearInterval(state.pingTimer);
      if (!state.token) return;
      $('header-me-status').textContent = 'جاري الاتصال...';
      showConnBanner(true, 'انقطع الاتصال مؤقتًا — جاري إعادة الاتصال...');
      state.wsReconnectTimer = setTimeout(() => {
        connectWebSocket();
      }, state.wsReconnectDelay);
      state.wsReconnectDelay = Math.min(10000, Math.round(state.wsReconnectDelay * 1.5));
    };

    ws.onerror = () => {
      // handled by onclose
    };
  }

  function handleWsEvent(evt) {
    switch (evt.type) {
      case 'hello': {
        state.me = evt.me;
        const onlineSet = new Set(evt.onlineMemberIds || []);
        state.members.forEach((m) => { m.online = onlineSet.has(m.id); });
        state.openReports = evt.openReports || state.openReports;
        updateOwnerBadges();
        updateMutedBanner();
        renderAllLists();
        renderChatHeader();
        if (state.activeRoomId) sendReadReceipt(state.activeRoomId);
        break;
      }
      case 'presence:update': {
        const m = getMember(evt.memberId);
        if (m) {
          m.online = !!evt.online;
          m.lastSeen = evt.lastSeen || Date.now();
        }
        renderAllLists();
        renderChatHeader();
        if (state.activeTab === 'owner') loadOwnerOverview(true);
        break;
      }
      case 'member:updated': {
        const updated = evt.member;
        const idx = state.members.findIndex((m) => m.id === updated.id);
        if (idx >= 0) state.members[idx] = updated;
        else state.members.push(updated);
        if (state.me && updated.id === state.me.id) {
          state.me = updated;
          updateMutedBanner();
        }
        renderAllLists();
        renderChatHeader();
        if (state.activeTab === 'owner') loadOwnerOverview(true);
        break;
      }
      case 'member:removed': {
        state.members = state.members.filter((m) => m.id !== evt.memberId);
        renderAllLists();
        if (state.activeTab === 'owner') loadOwnerOverview(true);
        break;
      }
      case 'announcement:updated': {
        state.announcement = evt.announcement;
        renderAnnouncement();
        showToast('📌 تم تحديث الإعلان العائلي المثبّت');
        break;
      }
      case 'message:new': {
        const msg = evt.message;
        const roomId = msg.roomId;
        if (!state.messages[roomId]) state.messages[roomId] = [];
        if (!state.messages[roomId].some((x) => x.id === msg.id)) {
          state.messages[roomId].push(msg);
        }
        if (!state.conversations[roomId]) {
          state.conversations[roomId] = { lastMessage: msg, unread: 0 };
        }
        state.conversations[roomId].lastMessage = msg;

        const isMine = state.me && msg.senderId === state.me.id;
        const viewingThis = state.activeRoomId === roomId && !document.hidden;

        if (!isMine && !viewingThis) {
          state.conversations[roomId].unread = (state.conversations[roomId].unread || 0) + 1;
          playChime(false);
          const roomTitle = roomId === GROUP_ROOM_ID ? `مجلس العثمانيون • ${msg.senderName}` : msg.senderName;
          notifyNative(roomTitle, messagePreviewText(msg), roomId);
        }

        if (state.activeRoomId === roomId) {
          const nearBottom = isNearBottom();
          appendMessageElement(msg);
          if (isMine || nearBottom) {
            scrollToBottom(true);
          } else if (!isMine) {
            state.scrollUnread += 1;
            updateScrollFab();
          }
          if (!isMine && viewingThis) {
            sendReadReceipt(roomId);
          }
        }
        renderChatsList();
        break;
      }
      case 'message:deleted': {
        const { roomId, messageId, deletedBy } = evt;
        const list = state.messages[roomId];
        if (list) {
          const target = list.find((m) => m.id === messageId);
          if (target) {
            target.deleted = true;
            target.type = 'deleted';
            target.text = '';
            target.mediaUrl = null;
            target.deletedBy = deletedBy;
          }
        }
        if (state.conversations[roomId]?.lastMessage?.id === messageId) {
          state.conversations[roomId].lastMessage.deleted = true;
          state.conversations[roomId].lastMessage.type = 'deleted';
        }
        if (state.activeRoomId === roomId) renderMessages();
        renderChatsList();
        break;
      }
      case 'messages:read': {
        const { roomId, readerId, messageIds } = evt;
        const list = state.messages[roomId];
        if (list && Array.isArray(messageIds)) {
          const idSet = new Set(messageIds);
          for (const m of list) {
            if (idSet.has(m.id)) {
              if (!Array.isArray(m.readBy)) m.readBy = [];
              if (!m.readBy.includes(readerId)) m.readBy.push(readerId);
            }
          }
        }
        if (state.activeRoomId === roomId) renderMessages();
        break;
      }
      case 'typing': {
        if (!state.typingByRoom[evt.roomId]) state.typingByRoom[evt.roomId] = new Map();
        const map = state.typingByRoom[evt.roomId];
        const prev = map.get(evt.memberId);
        if (prev) clearTimeout(prev.timer);
        if (evt.isTyping) {
          const timer = setTimeout(() => {
            map.delete(evt.memberId);
            renderChatHeader();
          }, 3500);
          map.set(evt.memberId, { name: evt.memberName, timer });
        } else {
          map.delete(evt.memberId);
        }
        if (state.activeRoomId === evt.roomId) renderChatHeader();
        break;
      }
      case 'report:new': {
        state.openReports = evt.openReports ?? (state.openReports + 1);
        updateOwnerBadges();
        playChime(true);
        showToast(`🚩 بلاغ جديد من ${evt.report.reporterName}`, 4000);
        notifyNative('بلاغ جديد في العثمانيون', `من ${evt.report.reporterName}: ${evt.report.reason}`, 'owner');
        if (state.activeTab === 'owner') loadOwnerOverview(true);
        break;
      }
      case 'report:updated': {
        state.openReports = evt.openReports ?? state.openReports;
        updateOwnerBadges();
        if (state.activeTab === 'owner') loadOwnerOverview(true);
        break;
      }
      case 'force:logout': {
        logout(evt.reason || 'تم إنهاء جلستك.');
        break;
      }
      case 'error': {
        if (evt.error) showToast(evt.error, 3500);
        break;
      }
      default:
        break;
    }
  }

  function sendWs(obj) {
    if (state.ws && state.ws.readyState === WebSocket.OPEN) {
      state.ws.send(JSON.stringify(obj));
      return true;
    }
    return false;
  }

  function sendReadReceipt(roomId) {
    if (!roomId) return;
    if (state.conversations[roomId]) state.conversations[roomId].unread = 0;
    if (!sendWs({ type: 'message:read', roomId })) {
      api('/api/messages/read', { method: 'POST', body: JSON.stringify({ roomId }) }).catch(() => {});
    }
    renderChatsList();
  }

  // ---------------------------------------------------------------------------
  // Rendering: Lists, Header, Announcement
  // ---------------------------------------------------------------------------
  function renderAnnouncement() {
    const bar = $('announcement-bar');
    const txt = (state.announcement?.text || '').trim();
    if (!txt) {
      bar.classList.add('hidden');
      return;
    }
    $('announcement-text').textContent = txt;
    bar.classList.remove('hidden');
  }

  function updateMutedBanner() {
    const muted = !!state.me?.muted;
    $('muted-banner').classList.toggle('hidden', !muted);
    if (muted) {
      const text = state.me.mutedUntil === -1
        ? 'أنت مكتوم من قِبل المالك ولا يمكنك إرسال رسائل حاليًا.'
        : `أنت مكتوم مؤقتًا حتى ${new Date(state.me.mutedUntil).toLocaleString('ar-EG')}`;
      $('muted-banner-text').textContent = text;
    }
  }

  function updateOwnerBadges() {
    const n = state.openReports || 0;
    const crownBadge = $('owner-reports-badge');
    const tabBadge = $('owner-tab-badge');
    crownBadge.textContent = n > 99 ? '99+' : n;
    crownBadge.classList.toggle('hidden', n <= 0);
    tabBadge.textContent = n > 99 ? '99+' : n;
    tabBadge.classList.toggle('hidden', n <= 0);
  }

  function renderAllLists() {
    renderChatsList();
    renderMembersList();
  }

  function renderChatsList() {
    const container = $('chats-list');
    const q = state.searchQuery.trim().toLowerCase();
    const visibleMembers = state.members.filter((m) => !m.banned && state.me && m.id !== state.me.id);

    const items = [];

    // Family Group always first
    const groupSummary = state.conversations[GROUP_ROOM_ID] || { lastMessage: null, unread: 0 };
    if (!q || 'مجلس العثمانيون'.includes(q) || 'الأسرة'.includes(q)) {
      items.push({
        roomId: GROUP_ROOM_ID,
        isGroup: true,
        title: 'مجلس العثمانيون',
        subtitle: messagePreviewText(groupSummary.lastMessage),
        time: groupSummary.lastMessage?.createdAt || 0,
        unread: groupSummary.unread || 0,
        online: false,
        avatarColor: '',
      });
    }

    let totalUnread = groupSummary.unread || 0;

    // 1-to-1 DMs with family members
    for (const m of visibleMembers) {
      const roomId = dmRoomId(state.me.id, m.id);
      const summary = state.conversations[roomId] || { lastMessage: null, unread: 0 };
      totalUnread += summary.unread || 0;
      if (q && !m.name.toLowerCase().includes(q)) continue;
      items.push({
        roomId,
        isGroup: false,
        member: m,
        title: m.name,
        subtitle: summary.lastMessage
          ? messagePreviewText(summary.lastMessage)
          : (m.online ? 'متصل الآن — اضغط للمراسلة' : formatLastSeen(m.lastSeen)),
        time: summary.lastMessage?.createdAt || 0,
        unread: summary.unread || 0,
        online: m.online,
        avatarColor: m.avatarColor,
      });
    }

    // Sort DMs by latest message, then online status
    const head = items.filter((i) => i.isGroup);
    const tail = items.filter((i) => !i.isGroup).sort((a, b) => {
      if (a.time !== b.time) return b.time - a.time;
      if (a.online !== b.online) return a.online ? -1 : 1;
      return a.title.localeCompare(b.title, 'ar');
    });

    const all = [...head, ...tail];
    const totalEl = $('chats-unread-total');
    totalEl.textContent = totalUnread > 99 ? '99+' : totalUnread;
    totalEl.classList.toggle('hidden', totalUnread <= 0);

    container.innerHTML = all.map((it) => {
      const activeClass = state.activeRoomId === it.roomId ? ' active' : '';
      const timeStr = it.time ? formatTime(it.time) : '';
      const crown = it.member?.role === 'owner' ? ' <span title="المالك">👑</span>' : '';
      const avatarHtml = it.isGroup
        ? `<div class="avatar avatar-md avatar-group">☪</div>`
        : `<div class="avatar avatar-md" style="background:${escapeHtml(it.avatarColor)}">${escapeHtml(getInitial(it.title))}${it.online ? '<span class="avatar-online-dot"></span>' : ''}</div>`;
      return `
        <div class="list-item${activeClass}" data-room-id="${escapeHtml(it.roomId)}">
          ${avatarHtml}
          <div class="list-item-body">
            <div class="list-item-top">
              <div class="list-item-name">${escapeHtml(it.title)}${crown}</div>
              <div class="list-item-time${it.unread > 0 ? ' unread' : ''}">${escapeHtml(timeStr)}</div>
            </div>
            <div class="list-item-bottom">
              <div class="list-item-preview">${escapeHtml(it.subtitle)}</div>
              ${it.unread > 0 ? `<span class="unread-pill">${it.unread}</span>` : ''}
            </div>
          </div>
        </div>`;
    }).join('');

    container.querySelectorAll('.list-item').forEach((el) => {
      el.addEventListener('click', () => openRoom(el.dataset.roomId));
    });
  }

  function renderMembersList() {
    const container = $('members-list');
    const q = state.searchQuery.trim().toLowerCase();
    const visible = state.members.filter((m) => !m.banned && (!q || m.name.toLowerCase().includes(q)));
    const onlineCount = visible.filter((m) => m.online).length;
    $('members-online-count').textContent = onlineCount;

    container.innerHTML = visible.map((m) => {
      const isMe = state.me && m.id === state.me.id;
      const pills = [];
      if (m.role === 'owner') pills.push('<span class="role-pill owner">👑 المالك</span>');
      if (m.muted) pills.push('<span class="role-pill muted">مكتوم</span>');
      if (m.online) pills.push('<span class="role-pill online">متصل</span>');
      return `
        <div class="list-item" data-member-id="${escapeHtml(m.id)}">
          <div class="avatar avatar-md" style="background:${escapeHtml(m.avatarColor)}">
            ${escapeHtml(getInitial(m.name))}
            ${m.online ? '<span class="avatar-online-dot"></span>' : ''}
          </div>
          <div class="list-item-body">
            <div class="list-item-top">
              <div class="list-item-name">${escapeHtml(m.name)}${isMe ? ' <span class="muted-text">(أنت)</span>' : ''}</div>
              <div style="display:flex;gap:4px;">${pills.join('')}</div>
            </div>
            <div class="list-item-bottom">
              <div class="list-item-preview">${m.online ? 'متصل الآن' : formatLastSeen(m.lastSeen)}</div>
            </div>
          </div>
        </div>`;
    }).join('');

    container.querySelectorAll('.list-item').forEach((el) => {
      el.addEventListener('click', () => {
        const id = el.dataset.memberId;
        if (state.me && id === state.me.id) {
          showProfileModal();
        } else {
          openRoom(dmRoomId(state.me.id, id));
        }
      });
    });
  }

  function renderChatHeader() {
    if (!state.activeRoomId) return;
    const roomId = state.activeRoomId;
    const avatarEl = $('chat-header-avatar');
    const titleEl = $('chat-header-title');
    const subEl = $('chat-header-sub');
    const reportBtn = $('chat-report-member-btn');

    const typingMap = state.typingByRoom[roomId];
    const typingNames = typingMap ? Array.from(typingMap.values()).map((x) => x.name) : [];

    if (roomId === GROUP_ROOM_ID) {
      avatarEl.className = 'avatar avatar-sm avatar-group';
      avatarEl.style.background = '';
      avatarEl.textContent = '☪';
      titleEl.textContent = 'مجلس العثمانيون';
      reportBtn.classList.add('hidden');
      if (typingNames.length > 0) {
        subEl.textContent = `${typingNames.slice(0, 2).join('، ')} يكتب الآن...`;
        subEl.classList.add('typing');
      } else {
        const activeMembers = state.members.filter((m) => !m.banned);
        const onlineCount = activeMembers.filter((m) => m.online).length;
        subEl.textContent = `${activeMembers.length} عضوًا • ${onlineCount} متصل الآن`;
        subEl.classList.remove('typing');
      }
    } else {
      const otherId = getOtherMemberIdFromDm(roomId);
      const other = getMember(otherId);
      avatarEl.className = 'avatar avatar-sm';
      avatarEl.style.background = other?.avatarColor || '#64748B';
      avatarEl.textContent = getInitial(other?.name || 'ع');
      titleEl.textContent = (other?.name || 'عضو') + (other?.role === 'owner' ? ' 👑' : '');
      reportBtn.classList.toggle('hidden', !other || other.role === 'owner');
      if (typingNames.length > 0) {
        subEl.textContent = 'يكتب الآن...';
        subEl.classList.add('typing');
      } else if (other?.online) {
        subEl.textContent = 'متصل الآن';
        subEl.classList.add('typing');
      } else {
        subEl.textContent = formatLastSeen(other?.lastSeen);
        subEl.classList.remove('typing');
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Conversation & Messages
  // ---------------------------------------------------------------------------
  async function openRoom(roomId) {
    state.activeRoomId = roomId;
    state.replyTo = null;
    state.scrollUnread = 0;
    updateReplyBar();
    updateScrollFab();

    $('chat-empty-state').classList.add('hidden');
    $('owner-desktop-view').classList.add('hidden');
    $('chat-view').classList.remove('hidden');
    $('app-shell').classList.add('chat-open');

    renderChatHeader();
    renderChatsList();
    await loadRoomMessages(roomId, false);
    sendReadReceipt(roomId);
  }

  async function loadRoomMessages(roomId, loadOlder = false) {
    const existing = state.messages[roomId] || [];
    const before = loadOlder && existing.length > 0 ? existing[0].createdAt : 0;
    const scroller = $('messages-scroll');
    const prevHeight = scroller.scrollHeight;

    try {
      const url = `/api/messages/${encodeURIComponent(roomId)}?limit=60${before ? `&before=${before}` : ''}`;
      const data = await api(url);
      if (loadOlder) {
        const merged = [...data.messages];
        const ids = new Set(merged.map((m) => m.id));
        for (const m of existing) {
          if (!ids.has(m.id)) merged.push(m);
        }
        state.messages[roomId] = merged;
      } else {
        state.messages[roomId] = data.messages;
      }
      state.hasMore[roomId] = !!data.hasMore;
      if (state.activeRoomId === roomId) {
        renderMessages();
        if (loadOlder) {
          scroller.scrollTop = scroller.scrollHeight - prevHeight;
        } else {
          scrollToBottom(false);
        }
      }
    } catch (err) {
      showToast(err.message || 'تعذر تحميل الرسائل');
    }
  }

  function renderTickHtml(msg) {
    if (!state.me || msg.senderId !== state.me.id || msg.deleted) return '';
    const readCount = (msg.readBy || []).length;
    const deliveredCount = (msg.deliveredTo || []).length;
    const doubleSvg = '<svg viewBox="0 0 18 18"><path fill="currentColor" d="M17.39 5.04l-1.06-1.06-7.42 7.42-2.83-2.83-1.06 1.06 3.89 3.89 8.48-8.48zm-4.24 0l-1.06-1.06-3.18 3.18 1.06 1.06 3.18-3.18zM6.56 12.46L3.73 9.63 2.67 10.69l3.89 3.89 1.06-1.06-1.06-1.06z"/></svg>';
    const singleSvg = '<svg viewBox="0 0 18 18"><path fill="currentColor" d="M6.9 13.5L2.4 9l1.1-1.1 3.4 3.4 7.6-7.6L15.6 4.8 6.9 13.5z"/></svg>';
    if (readCount > 0) return `<span class="ticks read" title="تمت القراءة">${doubleSvg}</span>`;
    if (deliveredCount > 0) return `<span class="ticks delivered" title="تم التوصيل">${doubleSvg}</span>`;
    return `<span class="ticks sent" title="تم الإرسال">${singleSvg}</span>`;
  }

  function buildMessageHtml(msg) {
    const isMine = state.me && msg.senderId === state.me.id;
    const isGroup = msg.roomId === GROUP_ROOM_ID;

    let inner = '';
    if (isGroup && !isMine && !msg.deleted) {
      const crown = msg.senderRole === 'owner' ? ' 👑' : '';
      inner += `<div class="msg-sender" style="color:${escapeHtml(msg.senderColor || '#0B5D4A')}">${escapeHtml(msg.senderName)}${crown}</div>`;
    }

    if (msg.replyPreview && !msg.deleted) {
      const rp = msg.replyPreview;
      const rpText = rp.type === 'image' ? '📷 صورة' : rp.type === 'audio' ? '🎤 رسالة صوتية' : rp.type === 'file' ? `📎 ${rp.mediaName || 'ملف'}` : rp.text;
      inner += `
        <div class="msg-reply-box">
          <div class="msg-reply-sender">${escapeHtml(rp.senderName)}</div>
          <div class="msg-reply-text">${escapeHtml(rpText || '')}</div>
        </div>`;
    }

    if (msg.deleted || msg.type === 'deleted') {
      const delLabel = msg.deletedBy === 'owner' ? '🚫 حذف المالك هذه الرسالة' : '🚫 تم حذف هذه الرسالة';
      inner += `<div class="msg-deleted">${delLabel}</div>`;
    } else if (msg.type === 'image') {
      const fullUrl = resolveMediaUrl(msg.mediaUrl);
      inner += `<img src="${escapeHtml(fullUrl)}" alt="${escapeHtml(msg.mediaName || 'صورة')}" class="msg-image" data-lightbox="${escapeHtml(fullUrl)}" loading="lazy" />`;
      if (msg.text) inner += `<div class="msg-text">${escapeHtml(msg.text)}</div>`;
    } else if (msg.type === 'audio') {
      const fullUrl = resolveMediaUrl(msg.mediaUrl);
      const bars = [35, 65, 50, 85, 60, 40, 90, 75, 55, 45, 80, 65, 35, 70, 50, 85, 60, 40, 72, 48]
        .map((h) => `<span class="audio-bar" style="height:${Math.round(h * 0.22)}px"></span>`)
        .join('');
      inner += `
        <div class="audio-player" data-audio-url="${escapeHtml(fullUrl)}" data-duration="${msg.duration || 0}">
          <button type="button" class="audio-play-btn" aria-label="تشغيل">▶</button>
          <div class="audio-wave-wrap">
            <div class="audio-bars">${bars}</div>
            <div class="audio-meta">
              <span class="audio-time">${formatDuration(msg.duration)}</span>
              <span>🎤 صوتية</span>
            </div>
          </div>
        </div>`;
    } else if (msg.type === 'file') {
      const fullUrl = resolveMediaUrl(msg.mediaUrl);
      const ext = (msg.mediaName || 'FILE').split('.').pop().slice(0, 4).toUpperCase();
      inner += `
        <a href="${escapeHtml(fullUrl)}" target="_blank" download="${escapeHtml(msg.mediaName || 'file')}" class="msg-file-card" onclick="event.stopPropagation();">
          <div class="file-icon-box">${escapeHtml(ext)}</div>
          <div class="file-info">
            <div class="file-name">${escapeHtml(msg.mediaName || 'ملف مرفق')}</div>
            <div class="file-size">${formatBytes(msg.mediaSize)} • اضغط للتنزيل</div>
          </div>
        </a>`;
      if (msg.text) inner += `<div class="msg-text" style="margin-top:4px;">${escapeHtml(msg.text)}</div>`;
    } else {
      inner += `<div class="msg-text">${escapeHtml(msg.text)}</div>`;
    }

    inner += `
      <div class="msg-footer">
        <span>${formatTime(msg.createdAt)}</span>
        ${renderTickHtml(msg)}
      </div>`;

    return `<div class="msg-row ${isMine ? 'out' : 'in'}" data-msg-id="${escapeHtml(msg.id)}"><div class="msg-bubble">${inner}</div></div>`;
  }

  function renderMessages() {
    const roomId = state.activeRoomId;
    const container = $('messages-container');
    const msgs = state.messages[roomId] || [];
    $('load-more-btn').classList.toggle('hidden', !state.hasMore[roomId]);

    if (msgs.length === 0) {
      container.innerHTML = `<div class="date-sep">ابدأ المحادثة الآن بإرسال أول رسالة ✨</div>`;
      return;
    }

    let html = '';
    let lastDate = '';
    for (const msg of msgs) {
      const dateLabel = formatDateLabel(msg.createdAt);
      if (dateLabel !== lastDate) {
        html += `<div class="date-sep">${escapeHtml(dateLabel)}</div>`;
        lastDate = dateLabel;
      }
      html += buildMessageHtml(msg);
    }
    container.innerHTML = html;
    bindMessageEvents(container);
  }

  function appendMessageElement(msg) {
    const container = $('messages-container');
    const sepOnly = container.children.length === 1 && container.firstElementChild?.textContent?.includes('ابدأ المحادثة');
    if (sepOnly) container.innerHTML = '';

    const dateLabel = formatDateLabel(msg.createdAt);
    const allSeps = container.querySelectorAll('.date-sep');
    const lastSep = allSeps.length ? allSeps[allSeps.length - 1].textContent : '';
    if (dateLabel !== lastSep) {
      container.insertAdjacentHTML('beforeend', `<div class="date-sep">${escapeHtml(dateLabel)}</div>`);
    }
    container.insertAdjacentHTML('beforeend', buildMessageHtml(msg));
    const el = container.lastElementChild;
    if (el) bindMessageEvents(el.parentElement);
  }

  function bindMessageEvents(root) {
    root.querySelectorAll('.msg-row').forEach((row) => {
      if (row.dataset.bound) return;
      row.dataset.bound = '1';
      row.querySelector('.msg-bubble')?.addEventListener('click', (e) => {
        if (e.target.closest('[data-lightbox]')) {
          openLightbox(e.target.closest('[data-lightbox]').dataset.lightbox);
          return;
        }
        if (e.target.closest('.audio-player')) return;
        const id = row.dataset.msgId;
        const msg = (state.messages[state.activeRoomId] || []).find((m) => m.id === id);
        if (msg && !msg.deleted) openMessageActions(msg);
      });
    });

    root.querySelectorAll('.audio-player').forEach((player) => {
      if (player.dataset.bound) return;
      player.dataset.bound = '1';
      const btn = player.querySelector('.audio-play-btn');
      const timeEl = player.querySelector('.audio-time');
      const bars = player.querySelectorAll('.audio-bar');
      const url = player.dataset.audioUrl;
      const fallbackDur = Number(player.dataset.duration || 0);

      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (state.activeAudio && state.activeAudioBtn === btn) {
          if (state.activeAudio.paused) {
            state.activeAudio.play();
            btn.textContent = '⏸';
          } else {
            state.activeAudio.pause();
            btn.textContent = '▶';
          }
          return;
        }
        if (state.activeAudio) {
          state.activeAudio.pause();
          if (state.activeAudioBtn) state.activeAudioBtn.textContent = '▶';
        }
        const audio = new Audio(url);
        state.activeAudio = audio;
        state.activeAudioBtn = btn;
        btn.textContent = '⏸';

        audio.addEventListener('timeupdate', () => {
          const dur = isFinite(audio.duration) && audio.duration > 0 ? audio.duration : fallbackDur;
          const pct = dur > 0 ? audio.currentTime / dur : 0;
          bars.forEach((b, idx) => b.classList.toggle('played', idx / bars.length <= pct));
          timeEl.textContent = formatDuration(audio.currentTime);
        });
        audio.addEventListener('ended', () => {
          btn.textContent = '▶';
          bars.forEach((b) => b.classList.remove('played'));
          timeEl.textContent = formatDuration(fallbackDur || audio.duration);
        });
        audio.addEventListener('error', () => {
          btn.textContent = '▶';
          showToast('تعذر تشغيل التسجيل الصوتي');
        });
        audio.play().catch(() => {
          btn.textContent = '▶';
        });
      });
    });
  }

  function isNearBottom() {
    const s = $('messages-scroll');
    return s.scrollHeight - s.scrollTop - s.clientHeight < 120;
  }

  function scrollToBottom(smooth = false) {
    const s = $('messages-scroll');
    s.scrollTo({ top: s.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
    state.scrollUnread = 0;
    updateScrollFab();
  }

  function updateScrollFab() {
    const show = !isNearBottom();
    $('scroll-bottom-btn').classList.toggle('hidden', !show);
    const badge = $('scroll-unread-badge');
    badge.textContent = state.scrollUnread;
    badge.classList.toggle('hidden', state.scrollUnread <= 0);
  }

  // ---------------------------------------------------------------------------
  // Sending Messages, Images, Files & Voice Notes
  // ---------------------------------------------------------------------------
  function updateSendOrMicButton() {
    const hasText = $('message-input').value.trim().length > 0;
    $('mic-icon').classList.toggle('hidden', hasText);
    $('send-icon').classList.toggle('hidden', !hasText);
    $('send-or-mic-btn').setAttribute('aria-label', hasText ? 'إرسال' : 'تسجيل صوتي');
  }

  function updateReplyBar() {
    const bar = $('reply-bar');
    if (!state.replyTo) {
      bar.classList.add('hidden');
      return;
    }
    $('reply-bar-sender').textContent = state.replyTo.senderName;
    $('reply-bar-text').textContent = messagePreviewText(state.replyTo);
    bar.classList.remove('hidden');
  }

  async function dispatchMessage(payload) {
    if (!state.activeRoomId) return;
    const msgPayload = Object.assign({
      type: 'message:send',
      roomId: state.activeRoomId,
      replyToId: state.replyTo?.id || null,
      clientTempId: 'tmp_' + Date.now(),
    }, payload);

    // Override type for message content vs WS envelope
    const contentType = payload.msgType || 'text';
    msgPayload.type = 'message:send';
    const sendObj = {
      type: 'message:send',
      roomId: state.activeRoomId,
      replyToId: state.replyTo?.id || null,
      clientTempId: msgPayload.clientTempId,
      mediaUrl: payload.mediaUrl,
      mediaMime: payload.mediaMime,
      mediaName: payload.mediaName,
      mediaSize: payload.mediaSize,
      duration: payload.duration,
      text: payload.text || '',
    };

    // Pass content type cleanly via REST fallback if WS closed; server expects `type` for msg kind!
    // NOTE: REST expects { type: 'text'|'image'|'audio'|'file' }, so send cleanly via REST to avoid key collision
    // OR let's use POST /api/messages for media and handle properly!
    try {
      const restBody = {
        roomId: sendObj.roomId,
        type: contentType,
        text: sendObj.text,
        mediaUrl: sendObj.mediaUrl,
        mediaMime: sendObj.mediaMime,
        mediaName: sendObj.mediaName,
        mediaSize: sendObj.mediaSize,
        duration: sendObj.duration,
        replyToId: sendObj.replyToId,
      };
      await api('/api/messages', { method: 'POST', body: JSON.stringify(restBody) });
      state.replyTo = null;
      updateReplyBar();
      sendWs({ type: 'typing', roomId: state.activeRoomId, isTyping: false });
    } catch (err) {
      showToast(err.message || 'تعذر إرسال الرسالة', 3500);
    }
  }

  async function sendTextMessage() {
    const input = $('message-input');
    const text = input.value.trim();
    if (!text) return;
    if (state.me?.muted) {
      showToast('أنت مكتوم مؤقتًا من قِبل المالك');
      return;
    }
    input.value = '';
    input.style.height = 'auto';
    updateSendOrMicButton();
    $('emoji-picker').classList.add('hidden');
    await dispatchMessage({ msgType: 'text', text });
  }

  function fileToBase64(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });
  }

  async function uploadAndSendFile(file, kind) {
    if (!file) return;
    if (file.size > state.maxUploadMb * 1024 * 1024) {
      showToast(`الحد الأقصى لحجم الملف هو ${state.maxUploadMb} ميجابايت`);
      return;
    }
    if (state.me?.muted) {
      showToast('أنت مكتوم ولا يمكنك إرسال مرفقات');
      return;
    }
    showToast('جاري رفع الملف...');
    try {
      const dataBase64 = await fileToBase64(file);
      const uploaded = await api('/api/upload', {
        method: 'POST',
        body: JSON.stringify({
          filename: file.name || (kind === 'image' ? 'image.jpg' : 'file'),
          mimeType: file.type || (kind === 'image' ? 'image/jpeg' : 'application/octet-stream'),
          dataBase64,
          kind,
        }),
      });
      await dispatchMessage({
        msgType: kind,
        mediaUrl: uploaded.mediaUrl,
        mediaMime: uploaded.mediaMime,
        mediaName: uploaded.mediaName,
        mediaSize: uploaded.mediaSize,
      });
    } catch (err) {
      showToast(err.message || 'فشل رفع الملف');
    }
  }

  async function startVoiceRecording() {
    if (state.me?.muted) {
      showToast('أنت مكتوم ولا يمكنك إرسال رسائل صوتية');
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      showToast('التسجيل الصوتي غير مدعوم على هذا الجهاز');
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      state.recStream = stream;
      state.recChunks = [];
      state.recSeconds = 0;
      const mime = MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
        ? 'audio/webm;codecs=opus'
        : MediaRecorder.isTypeSupported('audio/mp4') ? 'audio/mp4' : '';
      const recorder = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
      state.mediaRecorder = recorder;
      state.isRecording = true;

      recorder.ondataavailable = (e) => {
        if (e.data && e.data.size > 0) state.recChunks.push(e.data);
      };

      $('composer-row').classList.add('hidden');
      $('recording-bar').classList.remove('hidden');
      $('rec-timer').textContent = '00:00';
      state.recTimerInterval = setInterval(() => {
        state.recSeconds += 1;
        $('rec-timer').textContent = formatDuration(state.recSeconds);
        if (state.recSeconds >= 180) stopVoiceRecording(true);
      }, 1000);
      recorder.start();
    } catch {
      showToast('يرجى السماح بصلاحية الميكروفون لتسجيل رسالة صوتية');
    }
  }

  function stopVoiceRecording(shouldSend) {
    if (!state.isRecording) return;
    state.isRecording = false;
    clearInterval(state.recTimerInterval);
    $('recording-bar').classList.add('hidden');
    $('composer-row').classList.remove('hidden');

    const recorder = state.mediaRecorder;
    const duration = Math.max(1, state.recSeconds);
    const stream = state.recStream;

    if (!recorder) return;
    recorder.onstop = async () => {
      if (stream) stream.getTracks().forEach((t) => t.stop());
      if (!shouldSend || state.recChunks.length === 0) return;
      const mimeType = recorder.mimeType || 'audio/webm';
      const blob = new Blob(state.recChunks, { type: mimeType });
      const ext = mimeType.includes('mp4') ? 'm4a' : mimeType.includes('ogg') ? 'ogg' : 'webm';
      showToast('جاري إرسال الرسالة الصوتية...');
      try {
        const dataBase64 = await fileToBase64(blob);
        const uploaded = await api('/api/upload', {
          method: 'POST',
          body: JSON.stringify({
            filename: `voice-${Date.now()}.${ext}`,
            mimeType: mimeType.split(';')[0],
            dataBase64,
            kind: 'audio',
          }),
        });
        await dispatchMessage({
          msgType: 'audio',
          mediaUrl: uploaded.mediaUrl,
          mediaMime: uploaded.mediaMime,
          mediaName: uploaded.mediaName,
          mediaSize: uploaded.mediaSize,
          duration,
        });
      } catch (err) {
        showToast(err.message || 'فشل إرسال الرسالة الصوتية');
      }
    };
    try { recorder.stop(); } catch {}
  }

  // ---------------------------------------------------------------------------
  // Modals: Message Actions, Report, Info, Lightbox, Profile
  // ---------------------------------------------------------------------------
  function openModal(id) { $(id).classList.remove('hidden'); }
  function closeModal(id) { $(id).classList.add('hidden'); }

  function openLightbox(url) {
    $('lightbox-img').src = url;
    $('lightbox-download').href = url;
    $('lightbox').classList.remove('hidden');
  }

  function openMessageActions(msg) {
    state.actionMsg = msg;
    const isMine = state.me && msg.senderId === state.me.id;
    const isOwner = state.me?.role === 'owner';
    $('msg-action-preview').textContent = `${msg.senderName}: ${messagePreviewText(msg)}`;
    $('act-copy').classList.toggle('hidden', !msg.text);
    $('act-report').classList.toggle('hidden', isMine || msg.senderRole === 'owner');
    $('act-delete').classList.toggle('hidden', !(isMine || isOwner));
    openModal('msg-action-modal');
  }

  function openReportModal(target) {
    state.reportTarget = target;
    $('report-note-input').value = '';
    const summaryEl = $('report-target-summary');
    if (target.targetType === 'message') {
      summaryEl.innerHTML = `<strong>الإبلاغ عن رسالة من:</strong> ${escapeHtml(target.memberName)}<br><span class="muted-text">${escapeHtml(target.preview)}</span>`;
    } else {
      summaryEl.innerHTML = `<strong>الإبلاغ عن العضو:</strong> ${escapeHtml(target.memberName)}`;
    }
    openModal('report-modal');
  }

  function showProfileModal() {
    if (!state.me) return;
    $('info-modal-title').textContent = 'ملفي الشخصي';
    $('info-modal-body').innerHTML = `
      <div style="text-align:center;padding:8px 0;">
        <div class="avatar avatar-lg" style="background:${escapeHtml(state.me.avatarColor)};margin:0 auto 10px;">${escapeHtml(getInitial(state.me.name))}</div>
        <h3 style="margin:0;">${escapeHtml(state.me.name)} ${state.me.role === 'owner' ? '👑' : ''}</h3>
        <p class="muted-text">${state.me.role === 'owner' ? 'مالك مجلس العثمانيون' : 'عضو في أسرة العثمانيون'}</p>
      </div>
      <div style="background:var(--surface-2);padding:10px 12px;border-radius:12px;font-size:13px;">
        <div><strong>حالة الحساب:</strong> ${state.me.muted ? 'مكتوم مؤقتًا' : 'نشط'}</div>
        <div><strong>إصدار التطبيق:</strong> العثمانيون ${escapeHtml(CONFIG.version || '2.0')}</div>
      </div>
      <button type="button" class="btn-outline btn-block" id="profile-close-btn">إغلاق</button>
    `;
    $('profile-close-btn').addEventListener('click', () => closeModal('info-modal'));
    openModal('info-modal');
  }

  function showChatInfoModal() {
    if (!state.activeRoomId) return;
    if (state.activeRoomId === GROUP_ROOM_ID) {
      const active = state.members.filter((m) => !m.banned);
      const online = active.filter((m) => m.online).length;
      $('info-modal-title').textContent = 'مجلس العثمانيون';
      $('info-modal-body').innerHTML = `
        <div style="text-align:center;">
          <div class="avatar avatar-lg avatar-group" style="margin:0 auto 10px;">☪</div>
          <h3 style="margin:0;">مجلس العثمانيون</h3>
          <p class="muted-text">${active.length} عضوًا • ${online} متصل الآن</p>
        </div>
        ${state.announcement?.text ? `<div class="report-summary"><strong>📌 الإعلان المثبّت:</strong><br>${escapeHtml(state.announcement.text)}</div>` : ''}
        <div style="max-height:220px;overflow-y:auto;">
          ${active.map((m) => `
            <div class="owner-member-row">
              <div class="owner-member-info">
                <div class="avatar avatar-sm" style="background:${escapeHtml(m.avatarColor)}">${escapeHtml(getInitial(m.name))}</div>
                <div>
                  <div style="font-weight:700;font-size:14px;">${escapeHtml(m.name)} ${m.role === 'owner' ? '👑' : ''}</div>
                  <div class="muted-text small">${m.online ? 'متصل الآن' : formatLastSeen(m.lastSeen)}</div>
                </div>
              </div>
              ${state.me && m.id !== state.me.id ? `<button type="button" class="mini-btn" data-dm-member="${escapeHtml(m.id)}">محادثة</button>` : ''}
            </div>`).join('')}
        </div>`;
      $('info-modal-body').querySelectorAll('[data-dm-member]').forEach((b) => {
        b.addEventListener('click', () => {
          closeModal('info-modal');
          openRoom(dmRoomId(state.me.id, b.dataset.dmMember));
        });
      });
    } else {
      const other = getMember(getOtherMemberIdFromDm(state.activeRoomId));
      if (!other) return;
      $('info-modal-title').textContent = other.name;
      $('info-modal-body').innerHTML = `
        <div style="text-align:center;">
          <div class="avatar avatar-lg" style="background:${escapeHtml(other.avatarColor)};margin:0 auto 10px;">${escapeHtml(getInitial(other.name))}</div>
          <h3 style="margin:0;">${escapeHtml(other.name)} ${other.role === 'owner' ? '👑' : ''}</h3>
          <p class="muted-text">${other.online ? 'متصل الآن' : formatLastSeen(other.lastSeen)}</p>
        </div>
        ${other.role !== 'owner' ? `<button type="button" class="btn-danger btn-block" id="info-report-btn">🚩 الإبلاغ عن ${escapeHtml(other.name)} للمالك</button>` : ''}`;
      $('info-report-btn')?.addEventListener('click', () => {
        closeModal('info-modal');
        openReportModal({ targetType: 'member', targetId: other.id, memberName: other.name });
      });
    }
    openModal('info-modal');
  }

  // ---------------------------------------------------------------------------
  // Owner Control Panel
  // ---------------------------------------------------------------------------
  async function loadOwnerOverview(silent = false) {
    if (state.me?.role !== 'owner') return;
    try {
      const data = await api('/api/owner/overview');
      state.ownerData = data;
      state.openReports = data.stats.openReports;
      updateOwnerBadges();
      renderOwnerPanel();
    } catch (err) {
      if (!silent) showToast(err.message || 'تعذر تحميل لوحة المالك');
    }
  }

  function renderOwnerPanel() {
    const data = state.ownerData;
    if (!data) return;
    const isDesktop = window.innerWidth > 820;
    const targetContainer = isDesktop ? $('owner-desktop-container') : $('owner-mobile-container');
    if (!targetContainer) return;

    const filter = state.ownerReportFilter;
    const filteredReports = data.reports.filter((r) => filter === 'all' ? true : r.status === filter);

    const html = `
      ${data.usingDefaultPin ? `<div class="pin-warning">⚠️ تنبيه أمني: ما زال الخادم يستخدم الرمز السري الافتراضي. غيّره الآن من قسم «تغيير رمز المالك» بالأسفل.</div>` : ''}

      <div class="owner-stats-grid">
        <div class="stat-card"><div class="stat-value">${data.stats.totalMembers}</div><div class="stat-label">أعضاء نشطون</div></div>
        <div class="stat-card"><div class="stat-value">${data.stats.onlineMembers}</div><div class="stat-label">متصلون الآن</div></div>
        <div class="stat-card"><div class="stat-value">${data.stats.totalMessages}</div><div class="stat-label">إجمالي الرسائل</div></div>
        <div class="stat-card"><div class="stat-value ${data.stats.openReports > 0 ? 'danger' : ''}">${data.stats.openReports}</div><div class="stat-label">بلاغات مفتوحة</div></div>
      </div>

      <div class="owner-section">
        <h3>📌 الإعلان المثبّت للأسرة</h3>
        <textarea id="owner-ann-input" rows="2" maxlength="400" class="text-input" placeholder="اكتب إعلانًا يظهر أعلى التطبيق لجميع أفراد الأسرة...">${escapeHtml(data.announcement?.text || '')}</textarea>
        <div class="action-row" style="margin-top:8px;">
          <button type="button" class="btn-primary" id="owner-ann-save">حفظ وتثبيت للجميع</button>
          <button type="button" class="btn-outline" id="owner-ann-clear">إخفاء الإعلان</button>
        </div>
      </div>

      <div class="owner-section">
        <h3>
          <span>🚩 البلاغات الواردة (${data.reports.length})</span>
        </h3>
        <div class="filter-pills">
          <button type="button" class="filter-pill ${filter === 'open' ? 'active' : ''}" data-rfilter="open">مفتوحة (${data.stats.openReports})</button>
          <button type="button" class="filter-pill ${filter === 'resolved' ? 'active' : ''}" data-rfilter="resolved">مغلقة</button>
          <button type="button" class="filter-pill ${filter === 'all' ? 'active' : ''}" data-rfilter="all">الكل</button>
        </div>
        ${filteredReports.length === 0 ? `<p class="muted-text" style="text-align:center;padding:14px;">لا توجد بلاغات في هذا القسم ✨</p>` : filteredReports.map((r) => `
          <div class="report-card ${r.status === 'resolved' ? 'resolved' : ''}">
            <div class="report-head">
              <span>${r.status === 'open' ? '🔴' : '✅'} ${escapeHtml(r.reason)}</span>
              <span class="muted-text small">${formatDateLabel(r.createdAt)} ${formatTime(r.createdAt)}</span>
            </div>
            <div class="report-meta">
              <strong>المُبلِّغ:</strong> ${escapeHtml(r.reporterName)} • <strong>ضد:</strong> ${escapeHtml(r.targetMemberName)}
            </div>
            ${r.messageSnapshot ? `<div class="report-snapshot">«${escapeHtml(r.messageSnapshot.text || r.messageSnapshot.mediaName || 'رسالة وسائط')}» ${r.messageDeleted ? '<span class="muted-text">(تم حذفها)</span>' : ''}</div>` : ''}
            ${r.note ? `<div class="report-meta"><strong>ملاحظة:</strong> ${escapeHtml(r.note)}</div>` : ''}
            <div class="action-row">
              ${r.targetType === 'message' && !r.messageDeleted ? `<button type="button" class="mini-btn danger" data-del-msg="${escapeHtml(r.targetId)}">حذف الرسالة</button>` : ''}
              ${r.targetMemberId && !r.targetMemberMuted ? `<button type="button" class="mini-btn warn" data-open-mute="${escapeHtml(r.targetMemberId)}" data-mute-name="${escapeHtml(r.targetMemberName)}">كتم العضو</button>` : ''}
              ${r.targetMemberId && !r.targetMemberBanned ? `<button type="button" class="mini-btn danger" data-ban-id="${escapeHtml(r.targetMemberId)}" data-ban-val="1">حظر العضو</button>` : ''}
              ${r.status === 'open'
                ? `<button type="button" class="mini-btn ok" data-resolve-id="${escapeHtml(r.id)}" data-resolve-val="resolved">إغلاق البلاغ</button>`
                : `<button type="button" class="mini-btn" data-resolve-id="${escapeHtml(r.id)}" data-resolve-val="open">إعادة فتح</button>`}
            </div>
          </div>`).join('')}
      </div>

      <div class="owner-section">
        <h3>👥 التحكم في أعضاء الأسرة (${data.members.length})</h3>
        ${data.members.map((m) => `
          <div class="owner-member-row">
            <div class="owner-member-info">
              <div class="avatar avatar-sm" style="background:${escapeHtml(m.avatarColor)}">
                ${escapeHtml(getInitial(m.name))}
                ${m.online ? '<span class="avatar-online-dot"></span>' : ''}
              </div>
              <div>
                <div style="font-weight:700;font-size:14px;">${escapeHtml(m.name)} ${m.role === 'owner' ? '👑' : ''}</div>
                <div class="muted-text small">
                  ${m.banned ? 'محظور' : m.muted ? 'مكتوم' : m.online ? 'متصل الآن' : formatLastSeen(m.lastSeen)}
                </div>
              </div>
            </div>
            ${m.role !== 'owner' ? `
              <div class="action-row">
                <button type="button" class="mini-btn" data-dm-id="${escapeHtml(m.id)}">محادثة</button>
                ${m.muted
                  ? `<button type="button" class="mini-btn ok" data-unmute-id="${escapeHtml(m.id)}">فك الكتم</button>`
                  : `<button type="button" class="mini-btn warn" data-open-mute="${escapeHtml(m.id)}" data-mute-name="${escapeHtml(m.name)}">كتم</button>`}
                ${!m.banned ? `<button type="button" class="mini-btn" data-kick-id="${escapeHtml(m.id)}">طرد</button>` : ''}
                ${m.banned
                  ? `<button type="button" class="mini-btn ok" data-ban-id="${escapeHtml(m.id)}" data-ban-val="0">فك الحظر</button>`
                  : `<button type="button" class="mini-btn danger" data-ban-id="${escapeHtml(m.id)}" data-ban-val="1">حظر</button>`}
                <button type="button" class="mini-btn danger" data-del-member="${escapeHtml(m.id)}" data-del-name="${escapeHtml(m.name)}">حذف</button>
              </div>` : '<span class="role-pill owner">صلاحيات كاملة</span>'}
          </div>`).join('')}
      </div>

      <div class="owner-section">
        <h3>🔐 تغيير الرمز السري للمالك (PIN)</h3>
        <div style="display:flex;gap:8px;">
          <input id="owner-new-pin" type="password" inputmode="numeric" maxlength="20" class="text-input" placeholder="رمز جديد (4 أرقام أو أكثر)" />
          <button type="button" class="btn-primary" id="owner-pin-save">حفظ</button>
        </div>
      </div>
    `;

    targetContainer.innerHTML = html;

    // Bind Owner actions
    targetContainer.querySelector('#owner-ann-save')?.addEventListener('click', async () => {
      const text = targetContainer.querySelector('#owner-ann-input').value.trim();
      try {
        await api('/api/owner/announcement', { method: 'PUT', body: JSON.stringify({ text }) });
        showToast('تم تثبيت الإعلان لجميع أفراد الأسرة');
        loadOwnerOverview(true);
      } catch (err) { showToast(err.message); }
    });
    targetContainer.querySelector('#owner-ann-clear')?.addEventListener('click', async () => {
      try {
        await api('/api/owner/announcement', { method: 'PUT', body: JSON.stringify({ text: '' }) });
        showToast('تم إخفاء الإعلان');
        loadOwnerOverview(true);
      } catch (err) { showToast(err.message); }
    });
    targetContainer.querySelector('#owner-pin-save')?.addEventListener('click', async () => {
      const newPin = targetContainer.querySelector('#owner-new-pin').value.trim();
      try {
        await api('/api/owner/pin', { method: 'PUT', body: JSON.stringify({ newPin }) });
        targetContainer.querySelector('#owner-new-pin').value = '';
        showToast('تم تغيير الرمز السري للمالك بنجاح 🔐');
        loadOwnerOverview(true);
      } catch (err) { showToast(err.message); }
    });
    targetContainer.querySelectorAll('[data-rfilter]').forEach((b) => {
      b.addEventListener('click', () => {
        state.ownerReportFilter = b.dataset.rfilter;
        renderOwnerPanel();
      });
    });
    targetContainer.querySelectorAll('[data-del-msg]').forEach((b) => {
      b.addEventListener('click', async () => {
        try {
          await api(`/api/messages/${encodeURIComponent(b.dataset.delMsg)}`, { method: 'DELETE' });
          showToast('تم حذف الرسالة');
          loadOwnerOverview(true);
        } catch (err) { showToast(err.message); }
      });
    });
    targetContainer.querySelectorAll('[data-resolve-id]').forEach((b) => {
      b.addEventListener('click', async () => {
        try {
          await api(`/api/owner/reports/${encodeURIComponent(b.dataset.resolveId)}`, {
            method: 'PATCH',
            body: JSON.stringify({ status: b.dataset.resolveVal }),
          });
          showToast(b.dataset.resolveVal === 'resolved' ? 'تم إغلاق البلاغ' : 'تمت إعادة فتح البلاغ');
          loadOwnerOverview(true);
        } catch (err) { showToast(err.message); }
      });
    });
    targetContainer.querySelectorAll('[data-open-mute]').forEach((b) => {
      b.addEventListener('click', () => {
        state.muteTargetId = b.dataset.openMute;
        $('mute-target-label').textContent = `اختر مدة كتم العضو «${b.dataset.muteName}»:`;
        openModal('mute-modal');
      });
    });
    targetContainer.querySelectorAll('[data-unmute-id]').forEach((b) => {
      b.addEventListener('click', async () => {
        try {
          await api(`/api/owner/members/${encodeURIComponent(b.dataset.unmuteId)}/mute`, {
            method: 'POST', body: JSON.stringify({ muted: false }),
          });
          showToast('تم فك الكتم');
          loadOwnerOverview(true);
        } catch (err) { showToast(err.message); }
      });
    });
    targetContainer.querySelectorAll('[data-kick-id]').forEach((b) => {
      b.addEventListener('click', async () => {
        try {
          await api(`/api/owner/members/${encodeURIComponent(b.dataset.kickId)}/kick`, { method: 'POST' });
          showToast('تم طرد العضو من الجلسة');
          loadOwnerOverview(true);
        } catch (err) { showToast(err.message); }
      });
    });
    targetContainer.querySelectorAll('[data-ban-id]').forEach((b) => {
      b.addEventListener('click', async () => {
        const banned = b.dataset.banVal === '1';
        try {
          await api(`/api/owner/members/${encodeURIComponent(b.dataset.banId)}/ban`, {
            method: 'POST', body: JSON.stringify({ banned }),
          });
          showToast(banned ? 'تم حظر العضو بنجاح' : 'تم فك الحظر عن العضو');
          loadOwnerOverview(true);
        } catch (err) { showToast(err.message); }
      });
    });
    targetContainer.querySelectorAll('[data-del-member]').forEach((b) => {
      b.addEventListener('click', async () => {
        if (!confirm(`هل أنت متأكد من حذف العضو «${b.dataset.delName}» نهائيًا؟`)) return;
        try {
          await api(`/api/owner/members/${encodeURIComponent(b.dataset.delMember)}`, { method: 'DELETE' });
          showToast('تم حذف العضو');
          loadOwnerOverview(true);
        } catch (err) { showToast(err.message); }
      });
    });
    targetContainer.querySelectorAll('[data-dm-id]').forEach((b) => {
      b.addEventListener('click', () => {
        switchTab('chats');
        openRoom(dmRoomId(state.me.id, b.dataset.dmId));
      });
    });
  }

  function switchTab(tab) {
    state.activeTab = tab;
    document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === tab));
    $('panel-chats').classList.toggle('hidden', tab !== 'chats');
    $('panel-members').classList.toggle('hidden', tab !== 'members');
    $('panel-owner').classList.toggle('hidden', tab !== 'owner');

    if (tab === 'owner') {
      if (window.innerWidth > 820) {
        $('chat-empty-state').classList.add('hidden');
        $('chat-view').classList.add('hidden');
        $('owner-desktop-view').classList.remove('hidden');
      }
      loadOwnerOverview();
    } else if (window.innerWidth > 820) {
      $('owner-desktop-view').classList.add('hidden');
      if (state.activeRoomId) $('chat-view').classList.remove('hidden');
      else $('chat-empty-state').classList.remove('hidden');
    }
  }

  // ---------------------------------------------------------------------------
  // Android Hardware Back Button Handler
  // ---------------------------------------------------------------------------
  window.handleAndroidBack = function () {
    const lightbox = $('lightbox');
    if (!lightbox.classList.contains('hidden')) {
      lightbox.classList.add('hidden');
      return true;
    }
    for (const id of ['mute-modal', 'info-modal', 'report-modal', 'msg-action-modal', 'owner-login-modal']) {
      if (!$(id).classList.contains('hidden')) {
        closeModal(id);
        return true;
      }
    }
    if (!$('emoji-picker').classList.contains('hidden')) {
      $('emoji-picker').classList.add('hidden');
      return true;
    }
    if (!$('attach-menu').classList.contains('hidden')) {
      $('attach-menu').classList.add('hidden');
      return true;
    }
    if ($('app-shell').classList.contains('chat-open')) {
      $('app-shell').classList.remove('chat-open');
      state.activeRoomId = null;
      return true;
    }
    if (state.activeTab !== 'chats') {
      switchTab('chats');
      return true;
    }
    return false;
  };

  // ---------------------------------------------------------------------------
  // Event Binding
  // ---------------------------------------------------------------------------
  function bindEvents() {
    // Join form (name only!)
    $('join-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const name = $('name-input').value.trim();
      const errEl = $('auth-error');
      errEl.classList.add('hidden');
      if (name.length < 2) {
        errEl.textContent = 'يرجى كتابة اسم من حرفين على الأقل';
        errEl.classList.remove('hidden');
        return;
      }
      const btn = $('join-btn');
      btn.disabled = true;
      try {
        const res = await api('/api/auth/join', {
          method: 'POST',
          body: JSON.stringify({
            name,
            avatarColor: state.selectedColor,
            deviceId: getDeviceId(),
          }),
        });
        state.token = res.token;
        state.me = res.me;
        saveSession();
        await bootstrapAndConnect();
        openRoom(GROUP_ROOM_ID);
      } catch (err) {
        errEl.textContent = err.message || 'تعذر الاتصال بخادم العائلة الآن';
        errEl.classList.remove('hidden');
      } finally {
        btn.disabled = false;
      }
    });

    // Owner login modal
    $('open-owner-login-btn').addEventListener('click', () => {
      $('owner-login-error').classList.add('hidden');
      $('owner-pin-input').value = '';
      openModal('owner-login-modal');
    });

    $('owner-login-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const errEl = $('owner-login-error');
      errEl.classList.add('hidden');
      try {
        const res = await api('/api/auth/owner', {
          method: 'POST',
          body: JSON.stringify({
            pin: $('owner-pin-input').value.trim(),
            name: $('owner-name-input').value.trim(),
            deviceId: getDeviceId(),
          }),
        });
        state.token = res.token;
        state.me = res.me;
        saveSession();
        closeModal('owner-login-modal');
        await bootstrapAndConnect();
        showToast('أهلًا بك بصفتك المالك 👑');
        switchTab('owner');
      } catch (err) {
        errEl.textContent = err.message || 'الرمز غير صحيح';
        errEl.classList.remove('hidden');
      }
    });

    // Tabs
    document.querySelectorAll('.tab').forEach((tab) => {
      tab.addEventListener('click', () => switchTab(tab.dataset.tab));
    });

    $('owner-crown-btn').addEventListener('click', () => switchTab('owner'));
    $('owner-refresh-btn').addEventListener('click', () => loadOwnerOverview());
    $('empty-open-family-btn').addEventListener('click', () => openRoom(GROUP_ROOM_ID));
    $('conn-retry-btn').addEventListener('click', () => connectWebSocket());

    // Header menu
    $('menu-btn').addEventListener('click', (e) => {
      e.stopPropagation();
      $('header-menu').classList.toggle('hidden');
    });
    document.addEventListener('click', (e) => {
      if (!e.target.closest('#header-menu') && !e.target.closest('#menu-btn')) {
        $('header-menu').classList.add('hidden');
      }
      if (!e.target.closest('#attach-menu') && !e.target.closest('#attach-btn')) {
        $('attach-menu').classList.add('hidden');
      }
    });
    $('menu-profile-btn').addEventListener('click', () => {
      $('header-menu').classList.add('hidden');
      showProfileModal();
    });
    $('menu-owner-btn').addEventListener('click', () => {
      $('header-menu').classList.add('hidden');
      if (state.me?.role === 'owner') switchTab('owner');
      else openModal('owner-login-modal');
    });
    $('menu-logout-btn').addEventListener('click', () => {
      $('header-menu').classList.add('hidden');
      logout();
    });

    // Search
    $('search-toggle-btn').addEventListener('click', () => {
      $('search-bar').classList.toggle('hidden');
      if (!$('search-bar').classList.contains('hidden')) $('search-input').focus();
    });
    $('search-close-btn').addEventListener('click', () => {
      state.searchQuery = '';
      $('search-input').value = '';
      $('search-bar').classList.add('hidden');
      renderAllLists();
    });
    $('search-input').addEventListener('input', (e) => {
      state.searchQuery = e.target.value;
      renderAllLists();
    });

    // Chat header & back
    $('chat-back-btn').addEventListener('click', () => {
      $('app-shell').classList.remove('chat-open');
      state.activeRoomId = null;
      renderChatsList();
    });
    $('chat-header-target').addEventListener('click', showChatInfoModal);
    $('chat-info-btn').addEventListener('click', showChatInfoModal);
    $('chat-report-member-btn').addEventListener('click', () => {
      const other = getMember(getOtherMemberIdFromDm(state.activeRoomId));
      if (other) openReportModal({ targetType: 'member', targetId: other.id, memberName: other.name });
    });

    // Scroll
    $('messages-scroll').addEventListener('scroll', () => {
      if (isNearBottom()) state.scrollUnread = 0;
      updateScrollFab();
    });
    $('scroll-bottom-btn').addEventListener('click', () => scrollToBottom(true));
    $('load-more-btn').addEventListener('click', () => {
      if (state.activeRoomId) loadRoomMessages(state.activeRoomId, true);
    });

    // Composer input
    const input = $('message-input');
    input.addEventListener('input', () => {
      input.style.height = 'auto';
      input.style.height = Math.min(118, input.scrollHeight) + 'px';
      updateSendOrMicButton();
      if (state.activeRoomId) {
        sendWs({ type: 'typing', roomId: state.activeRoomId, isTyping: input.value.trim().length > 0 });
        clearTimeout(state.myTypingTimer);
        state.myTypingTimer = setTimeout(() => {
          if (state.activeRoomId) sendWs({ type: 'typing', roomId: state.activeRoomId, isTyping: false });
        }, 2500);
      }
    });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && window.innerWidth > 720) {
        e.preventDefault();
        sendTextMessage();
      }
    });

    $('send-or-mic-btn').addEventListener('click', () => {
      if ($('message-input').value.trim().length > 0) sendTextMessage();
      else startVoiceRecording();
    });
    $('rec-cancel-btn').addEventListener('click', () => stopVoiceRecording(false));
    $('rec-send-btn').addEventListener('click', () => stopVoiceRecording(true));

    // Emoji & Attach
    $('emoji-btn').addEventListener('click', () => $('emoji-picker').classList.toggle('hidden'));
    $('attach-btn').addEventListener('click', (e) => {
      e.stopPropagation();
      $('attach-menu').classList.toggle('hidden');
    });
    $('attach-image-btn').addEventListener('click', () => {
      $('attach-menu').classList.add('hidden');
      $('file-input-image').click();
    });
    $('attach-file-btn').addEventListener('click', () => {
      $('attach-menu').classList.add('hidden');
      $('file-input-any').click();
    });
    $('file-input-image').addEventListener('change', (e) => {
      const f = e.target.files?.[0];
      e.target.value = '';
      if (f) uploadAndSendFile(f, 'image');
    });
    $('file-input-any').addEventListener('change', (e) => {
      const f = e.target.files?.[0];
      e.target.value = '';
      if (f) uploadAndSendFile(f, f.type?.startsWith('image/') ? 'image' : f.type?.startsWith('audio/') ? 'audio' : 'file');
    });

    // Reply cancel
    $('reply-cancel-btn').addEventListener('click', () => {
      state.replyTo = null;
      updateReplyBar();
    });

    // Message Action Sheet
    $('act-reply').addEventListener('click', () => {
      state.replyTo = state.actionMsg;
      closeModal('msg-action-modal');
      updateReplyBar();
      $('message-input').focus();
    });
    $('act-copy').addEventListener('click', async () => {
      const txt = state.actionMsg?.text || '';
      closeModal('msg-action-modal');
      try {
        await navigator.clipboard.writeText(txt);
        showToast('تم نسخ النص');
      } catch {
        showToast('تعذر النسخ التلقائي');
      }
    });
    $('act-report').addEventListener('click', () => {
      const m = state.actionMsg;
      closeModal('msg-action-modal');
      if (m) {
        openReportModal({
          targetType: 'message',
          targetId: m.id,
          memberName: m.senderName,
          preview: messagePreviewText(m),
        });
      }
    });
    $('act-delete').addEventListener('click', async () => {
      const m = state.actionMsg;
      closeModal('msg-action-modal');
      if (!m) return;
      try {
        await api(`/api/messages/${encodeURIComponent(m.id)}`, { method: 'DELETE' });
        showToast('تم حذف الرسالة');
      } catch (err) {
        showToast(err.message || 'تعذر حذف الرسالة');
      }
    });

    // Report Modal
    $('report-reasons').addEventListener('click', (e) => {
      const chip = e.target.closest('.chip');
      if (!chip) return;
      $('report-reasons').querySelectorAll('.chip').forEach((c) => c.classList.remove('active'));
      chip.classList.add('active');
    });
    $('report-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!state.reportTarget) return;
      const reason = $('report-reasons').querySelector('.chip.active')?.dataset.reason || 'محتوى غير لائق';
      const note = $('report-note-input').value.trim();
      try {
        await api('/api/reports', {
          method: 'POST',
          body: JSON.stringify({
            targetType: state.reportTarget.targetType,
            targetId: state.reportTarget.targetId,
            roomId: state.activeRoomId,
            reason,
            note,
          }),
        });
        closeModal('report-modal');
        showToast('✅ تم إرسال بلاغك إلى المالك بسرية تامة');
      } catch (err) {
        showToast(err.message || 'تعذر إرسال البلاغ');
      }
    });

    // Mute Modal
    document.querySelectorAll('[data-mute-mins]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        if (!state.muteTargetId) return;
        const mins = Number(btn.dataset.muteMins || 0);
        try {
          await api(`/api/owner/members/${encodeURIComponent(state.muteTargetId)}/mute`, {
            method: 'POST',
            body: JSON.stringify({ muted: true, minutes: mins }),
          });
          closeModal('mute-modal');
          showToast('تم كتم العضو بنجاح');
          loadOwnerOverview(true);
        } catch (err) {
          showToast(err.message);
        }
      });
    });

    // Generic modal close buttons & backdrop clicks
    document.querySelectorAll('[data-close]').forEach((b) => {
      b.addEventListener('click', () => closeModal(b.dataset.close));
    });
    document.querySelectorAll('.modal-backdrop').forEach((bd) => {
      bd.addEventListener('click', (e) => {
        if (e.target === bd) bd.classList.add('hidden');
      });
    });
    $('lightbox-close').addEventListener('click', () => $('lightbox').classList.add('hidden'));
    $('lightbox').addEventListener('click', (e) => {
      if (e.target === $('lightbox')) $('lightbox').classList.add('hidden');
    });

    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && state.activeRoomId) {
        sendReadReceipt(state.activeRoomId);
      }
    });
  }

  // ---------------------------------------------------------------------------
  // Init
  // ---------------------------------------------------------------------------
  function init() {
    initTheme();
    initColorPicker();
    initEmojiPicker();
    bindEvents();

    const savedRaw = localStorage.getItem(STORAGE_KEY);
    if (savedRaw) {
      try {
        const parsed = JSON.parse(savedRaw);
        if (parsed.token) {
          state.token = parsed.token;
          bootstrapAndConnect();
          return;
        }
      } catch {
        // ignore
      }
    }
    showAuthScreen();
  }

  init();
})();
