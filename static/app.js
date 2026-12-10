(() => {
  "use strict";

  const STORAGE_KEYS = {
    clientId: "gochuchat.client_id",
    name: "gochuchat.display_name",
    avatar: "gochuchat.avatar",
    theme: "gochuchat.theme",
    lastRoom: "gochuchat.last_room",
    installDismissed: "gochuchat.install_dismissed",
    notificationsEnabled: "gochuchat.notifications_enabled",
  };

  const THEMES = [
    { id: "gochu", label: "Gochu Pop", color: "#120e1c" },
    { id: "mint", label: "Mint Fizz", color: "#07171b" },
    { id: "mango", label: "Mango Glow", color: "#19120b" },
    { id: "berry", label: "Berry Arcade", color: "#110c21" },
  ];

  const CELEBRATION_EMOJIS = new Set(["🎉", "🥳", "🔥", "🌶️", "❤️", "✨", "🫶"]);

  const els = {
    fxLayer: document.getElementById("fx-layer"),
    lobbyView: document.getElementById("lobby-view"),
    chatView: document.getElementById("chat-view"),
    lobbyThemeBtn: document.getElementById("lobby-theme-btn"),
    avatarPicker: document.getElementById("avatar-picker"),
    selectedAvatarBadge: document.getElementById("selected-avatar-badge"),
    nameInput: document.getElementById("display-name-input"),
    createRoomBtn: document.getElementById("create-room-btn"),
    joinForm: document.getElementById("join-form"),
    roomCodeInput: document.getElementById("room-code-input"),
    joinRoomBtn: document.getElementById("join-room-btn"),
    lobbyError: document.getElementById("lobby-error"),
    installCard: document.getElementById("install-card"),
    dismissInstallBtn: document.getElementById("dismiss-install-btn"),
    nativeInstallBtn: document.getElementById("native-install-btn"),

    leaveRoomBtn: document.getElementById("leave-room-btn"),
    copyCodeBtn: document.getElementById("copy-code-btn"),
    headerRoomCode: document.getElementById("header-room-code"),
    peerStatus: document.getElementById("peer-status"),
    peerStatusText: document.getElementById("peer-status-text"),
    themeBtn: document.getElementById("theme-btn"),
    shareInviteBtn: document.getElementById("share-invite-btn"),
    notifyBtn: document.getElementById("notify-btn"),
    notifyIconOff: document.getElementById("notify-icon-off"),
    notifyIconOn: document.getElementById("notify-icon-on"),
    connectionBanner: document.getElementById("connection-banner"),
    messagesContainer: document.getElementById("messages-container"),
    waitingCard: document.getElementById("waiting-card"),
    waitingRoomCode: document.getElementById("waiting-room-code"),
    waitingShareBtn: document.getElementById("waiting-share-btn"),
    messagesList: document.getElementById("messages-list"),
    typingIndicator: document.getElementById("typing-indicator"),
    typingText: document.getElementById("typing-text"),
    emojiToggleBtn: document.getElementById("emoji-toggle-btn"),
    emojiTray: document.getElementById("emoji-tray"),
    composerForm: document.getElementById("composer-form"),
    messageInput: document.getElementById("message-input"),
    sendBtn: document.getElementById("send-btn"),
    toast: document.getElementById("toast"),
  };

  const state = {
    clientId: getOrCreateClientId(),
    nickname: localStorage.getItem(STORAGE_KEYS.name) || "",
    avatar: localStorage.getItem(STORAGE_KEYS.avatar) || "🌶️",
    displayName: "",
    themeId: localStorage.getItem(STORAGE_KEYS.theme) || "gochu",
    roomCode: null,
    eventSource: null,
    lastMessageId: 0,
    renderedIds: new Set(),
    lastDateLabel: null,
    deferredInstallPrompt: null,
    typingTimer: null,
    isTypingSent: false,
    peerTypingTimer: null,
    toastTimer: null,
    sending: false,
    lastEventAt: 0,
    watchdogTimer: null,
    syncInFlight: false,
    swRegistration: null,
    notificationsEnabled: localStorage.getItem(STORAGE_KEYS.notificationsEnabled) === "1",
    audioCtx: null,
  };

  function getOrCreateClientId() {
    let id = localStorage.getItem(STORAGE_KEYS.clientId);
    if (!id || id.length < 4) {
      if (window.crypto && typeof window.crypto.randomUUID === "function") {
        id = window.crypto.randomUUID().replace(/-/g, "");
      } else {
        id = "c_" + Math.random().toString(36).slice(2) + Date.now().toString(36);
      }
      localStorage.setItem(STORAGE_KEYS.clientId, id);
    }
    return id;
  }

  function showToast(text) {
    els.toast.textContent = text;
    els.toast.classList.remove("hidden");
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => {
      els.toast.classList.add("hidden");
    }, 2200);
  }

  function showLobbyError(msg) {
    if (!msg) {
      els.lobbyError.classList.add("hidden");
      els.lobbyError.textContent = "";
      return;
    }
    els.lobbyError.textContent = msg;
    els.lobbyError.classList.remove("hidden");
  }

  function getDisplayName() {
    const raw = els.nameInput.value.trim();
    const cleaned = raw.replace(/\s+/g, " ").slice(0, 28) || "Guest";
    state.nickname = cleaned;
    localStorage.setItem(STORAGE_KEYS.name, cleaned);
    state.displayName = `${state.avatar} ${cleaned}`.slice(0, 32);
    return state.displayName;
  }

  function applyTheme(themeId, announce = false) {
    const theme = THEMES.find((t) => t.id === themeId) || THEMES[0];
    state.themeId = theme.id;
    document.documentElement.setAttribute("data-theme", theme.id);
    localStorage.setItem(STORAGE_KEYS.theme, theme.id);
    const metaTheme = document.querySelector('meta[name="theme-color"]');
    if (metaTheme) {
      metaTheme.setAttribute("content", theme.color);
    }
    const labelEl = els.lobbyThemeBtn?.querySelector(".theme-name");
    if (labelEl) {
      labelEl.textContent = theme.label;
    }
    if (announce) {
      showToast(`Vibe: ${theme.label}`);
    }
  }

  function cycleTheme() {
    const idx = THEMES.findIndex((t) => t.id === state.themeId);
    const next = THEMES[(idx + 1) % THEMES.length];
    applyTheme(next.id, true);
  }

  function selectAvatar(avatar) {
    state.avatar = avatar || "🌶️";
    localStorage.setItem(STORAGE_KEYS.avatar, state.avatar);
    if (els.selectedAvatarBadge) {
      els.selectedAvatarBadge.textContent = state.avatar;
    }
    if (els.avatarPicker) {
      els.avatarPicker.querySelectorAll(".avatar-opt").forEach((btn) => {
        btn.classList.toggle("selected", btn.dataset.avatar === state.avatar);
      });
    }
    getDisplayName();
  }

  function isEmojiOnly(text) {
    const trimmed = (text || "").trim();
    if (!trimmed || trimmed.length > 16 || /[A-Za-z0-9]/.test(trimmed)) {
      return false;
    }
    try {
      const cleaned = trimmed.replace(/\s+/g, "");
      const emojis = cleaned.match(/\p{Extended_Pictographic}/gu) || [];
      return emojis.length >= 1 && emojis.length <= 3 && !/[!-/:-@\[-`{-~]/.test(cleaned);
    } catch (_) {
      return false;
    }
  }

  function burstSparkles(originEl, choices = ["✨", "🌶️", "🎉", "💫", "❤️"]) {
    if (!els.fxLayer) return;
    const rect = originEl
      ? originEl.getBoundingClientRect()
      : { left: window.innerWidth * 0.5, top: window.innerHeight * 0.45, width: 0, height: 0 };
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;

    for (let i = 0; i < 10; i++) {
      const dot = document.createElement("span");
      dot.className = "spark-dot";
      dot.textContent = choices[i % choices.length];
      const angle = (Math.PI * 2 * i) / 10 + (Math.random() - 0.5) * 0.4;
      const dist = 55 + Math.random() * 65;
      dot.style.left = `${cx}px`;
      dot.style.top = `${cy}px`;
      dot.style.setProperty("--dx", `${Math.round(Math.cos(angle) * dist)}px`);
      dot.style.setProperty("--dy", `${Math.round(Math.sin(angle) * dist - 20)}px`);
      dot.style.setProperty("--rot", `${Math.round((Math.random() - 0.5) * 240)}deg`);
      els.fxLayer.appendChild(dot);
      setTimeout(() => dot.remove(), 950);
    }
  }

  function parseRoomCode(raw) {
    const text = (raw || "").trim();
    if (!text) return "";
    // Support pasting full invite URLs like https://host/?room=ABC123
    try {
      if (text.includes("://") || text.includes("room=")) {
        const url = new URL(text, window.location.origin);
        const param = url.searchParams.get("room");
        if (param) return param.replace(/[^A-Za-z0-9]/g, "").toUpperCase();
      }
    } catch (_) {
      // Fall through to plain code cleanup
    }
    return text.replace(/[^A-Za-z0-9]/g, "").toUpperCase();
  }

  function buildInviteUrl(code) {
    const url = new URL(window.location.href);
    url.search = `?room=${encodeURIComponent(code)}`;
    url.hash = "";
    return url.toString();
  }

  function updateBrowserUrl(code) {
    const url = new URL(window.location.href);
    if (code) {
      url.searchParams.set("room", code);
    } else {
      url.searchParams.delete("room");
    }
    window.history.replaceState({}, "", url.toString());
  }

  function formatTime(epochSeconds) {
    const date = new Date(epochSeconds * 1000);
    return date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  }

  function formatDateLabel(epochSeconds) {
    const date = new Date(epochSeconds * 1000);
    const today = new Date();
    const yesterday = new Date();
    yesterday.setDate(today.getDate() - 1);

    if (date.toDateString() === today.toDateString()) return "Today";
    if (date.toDateString() === yesterday.toDateString()) return "Yesterday";
    return date.toLocaleDateString([], { month: "short", day: "numeric", year: "numeric" });
  }

  function scrollToBottom(smooth = false) {
    const el = els.messagesContainer;
    el.scrollTo({
      top: el.scrollHeight,
      behavior: smooth ? "smooth" : "auto",
    });
  }

  function isNearBottom() {
    const el = els.messagesContainer;
    return el.scrollHeight - el.scrollTop - el.clientHeight < 120;
  }

  function appendMessage(msg) {
    if (!msg || typeof msg.id !== "number") return;
    if (state.renderedIds.has(msg.id)) return;
    state.renderedIds.add(msg.id);
    if (msg.id > state.lastMessageId) {
      state.lastMessageId = msg.id;
    }

    els.waitingCard.classList.add("hidden");
    const shouldScroll = isNearBottom() || msg.sender_id === state.clientId;

    const dateLabel = formatDateLabel(msg.created_at);
    if (dateLabel !== state.lastDateLabel) {
      state.lastDateLabel = dateLabel;
      const divider = document.createElement("div");
      divider.className = "date-divider";
      divider.textContent = dateLabel;
      els.messagesList.appendChild(divider);
    }

    const isOut = msg.sender_id === state.clientId;
    const row = document.createElement("div");
    row.className = `msg-row ${isOut ? "out" : "in"}`;

    if (!isOut) {
      const sender = document.createElement("div");
      sender.className = "msg-sender";
      sender.textContent = msg.sender_name || "Friend";
      row.appendChild(sender);
    }

    const bubble = document.createElement("div");
    bubble.className = "msg-bubble";
    if (isEmojiOnly(msg.body)) {
      bubble.classList.add("emoji-only");
    }
    bubble.textContent = msg.body;
    row.appendChild(bubble);

    const timeEl = document.createElement("div");
    timeEl.className = "msg-time";
    timeEl.textContent = formatTime(msg.created_at);
    row.appendChild(timeEl);

    els.messagesList.appendChild(row);
    if (shouldScroll) {
      scrollToBottom(false);
    }
  }

  function updatePresence(presence) {
    const dot = els.peerStatus.querySelector(".status-dot");
    const users = Array.isArray(presence?.users) ? presence.users : [];
    const peer = users.find((u) => u.id !== state.clientId);

    dot.classList.remove("online", "waiting", "offline");
    if (peer) {
      dot.classList.add("online");
      els.peerStatusText.textContent = `Chatting with ${peer.name}`;
    } else if (users.length >= 1) {
      dot.classList.add("waiting");
      els.peerStatusText.textContent = "Waiting for friend (1/2)";
    } else {
      dot.classList.add("offline");
      els.peerStatusText.textContent = "Connecting...";
    }
  }

  function handleTypingEvent(data) {
    if (!data || data.sender_id === state.clientId) return;
    clearTimeout(state.peerTypingTimer);
    if (data.is_typing) {
      els.typingText.textContent = `${data.sender_name || "Friend"} is typing...`;
      els.typingIndicator.classList.remove("hidden");
      state.peerTypingTimer = setTimeout(() => {
        els.typingIndicator.classList.add("hidden");
      }, 3500);
    } else {
      els.typingIndicator.classList.add("hidden");
    }
  }

  function setConnectionStatus(text, dotState = "offline", showBanner = true) {
    if (showBanner) {
      els.connectionBanner.textContent = text;
      els.connectionBanner.classList.remove("hidden");
    } else {
      els.connectionBanner.classList.add("hidden");
    }
    const dot = els.peerStatus.querySelector(".status-dot");
    dot.classList.remove("online", "waiting", "offline");
    dot.classList.add(dotState);
    if (showBanner) {
      els.peerStatusText.textContent = text;
    }
  }

  function touchStreamHeartbeat() {
    state.lastEventAt = Date.now();
  }

  function stopWatchdog() {
    if (state.watchdogTimer) {
      clearInterval(state.watchdogTimer);
      state.watchdogTimer = null;
    }
  }

  function startWatchdog() {
    stopWatchdog();
    state.watchdogTimer = setInterval(() => {
      if (!state.roomCode || document.visibilityState === "hidden") return;
      if (!navigator.onLine) {
        setConnectionStatus("Offline — waiting for network...", "offline", true);
        return;
      }
      const staleMs = Date.now() - state.lastEventAt;
      if (
        !state.eventSource ||
        state.eventSource.readyState === EventSource.CLOSED ||
        staleMs > 25000
      ) {
        reconnectNow();
      }
    }, 5000);
  }

  async function syncMissedMessages(code) {
    if (!code || state.syncInFlight || state.roomCode !== code) return;
    state.syncInFlight = true;
    try {
      const res = await fetch(
        `/api/rooms/${encodeURIComponent(code)}?after_id=${state.lastMessageId}`
      );
      if (res.status === 404) {
        leaveRoom("This chat room is no longer available.");
        return;
      }
      if (!res.ok) return;
      const data = await res.json();
      if (state.roomCode !== code) return;
      if (Array.isArray(data.messages)) {
        data.messages.forEach(appendMessage);
      }
      if (data.presence) {
        updatePresence(data.presence);
      }
    } catch (_) {
      // Network still unavailable; watchdog/online event will retry
    } finally {
      state.syncInFlight = false;
    }
  }

  function reconnectNow() {
    if (!state.roomCode) return;
    const code = state.roomCode;
    if (!navigator.onLine) {
      setConnectionStatus("Offline — waiting for network...", "offline", true);
      return;
    }
    setConnectionStatus("Reconnecting...", "offline", true);
    syncMissedMessages(code);
    connectStream(code);
  }

  function closeStream() {
    if (state.eventSource) {
      state.eventSource.close();
      state.eventSource = null;
    }
  }

  function connectStream(code) {
    closeStream();
    touchStreamHeartbeat();
    const params = new URLSearchParams({
      client_id: state.clientId,
      name: state.displayName,
      after_id: String(state.lastMessageId),
    });
    const url = `/api/rooms/${encodeURIComponent(code)}/events?${params.toString()}`;
    const es = new EventSource(url);
    state.eventSource = es;

    es.onopen = () => {
      touchStreamHeartbeat();
      els.connectionBanner.classList.add("hidden");
    };

    es.addEventListener("ping", () => {
      touchStreamHeartbeat();
    });

    es.addEventListener("message", (event) => {
      touchStreamHeartbeat();
      try {
        const msg = JSON.parse(event.data);
        const isNew = !state.renderedIds.has(msg.id);
        appendMessage(msg);
        if (isNew && msg.sender_id !== state.clientId) {
          notifyIncomingMessage(msg);
          if (CELEBRATION_EMOJIS.has((msg.body || "").trim())) {
            burstSparkles(els.messagesContainer, [msg.body.trim(), "✨", "💫"]);
          }
        }
      } catch (_) {}
    });

    es.addEventListener("presence", (event) => {
      touchStreamHeartbeat();
      try {
        const presence = JSON.parse(event.data);
        updatePresence(presence);
      } catch (_) {}
    });

    es.addEventListener("typing", (event) => {
      touchStreamHeartbeat();
      try {
        const data = JSON.parse(event.data);
        handleTypingEvent(data);
      } catch (_) {}
    });

    es.addEventListener("room_full", (event) => {
      let msg = "This 1-on-1 room already has 2 people connected.";
      try {
        const data = JSON.parse(event.data);
        if (data?.error) msg = data.error;
      } catch (_) {}
      leaveRoom(msg);
    });

    es.onerror = () => {
      if (state.roomCode === code) {
        const text = navigator.onLine
          ? "Reconnecting..."
          : "Offline — waiting for network...";
        setConnectionStatus(text, "offline", true);
      }
    };
  }

  async function enterRoom(rawCode, { autoResume = false } = {}) {
    const code = parseRoomCode(rawCode);
    if (!code) {
      if (!autoResume) {
        showLobbyError("Please enter a valid room code.");
      }
      return;
    }
    getDisplayName();
    showLobbyError("");

    try {
      const res = await fetch(`/api/rooms/${encodeURIComponent(code)}`);
      const data = await res.json();
      if (!res.ok) {
        if (autoResume && res.status === 404) {
          localStorage.removeItem(STORAGE_KEYS.lastRoom);
          els.roomCodeInput.value = "";
          return;
        }
        showLobbyError(data.error || "Room not found. Check the code and try again.");
        return;
      }

      const users = data.presence?.users || [];
      const alreadyIn = users.some((u) => u.id === state.clientId);
      if (!alreadyIn && users.length >= 2) {
        if (autoResume) {
          localStorage.removeItem(STORAGE_KEYS.lastRoom);
        }
        showLobbyError("This 1-on-1 room already has 2 people connected.");
        return;
      }

      state.roomCode = data.code;
      state.lastMessageId = 0;
      state.renderedIds.clear();
      state.lastDateLabel = null;
      els.messagesList.innerHTML = "";
      els.typingIndicator.classList.add("hidden");

      localStorage.setItem(STORAGE_KEYS.lastRoom, data.code);
      updateBrowserUrl(data.code);

      els.headerRoomCode.textContent = data.code;
      els.waitingRoomCode.textContent = data.code;

      if (Array.isArray(data.messages) && data.messages.length > 0) {
        els.waitingCard.classList.add("hidden");
        data.messages.forEach(appendMessage);
      } else {
        els.waitingCard.classList.remove("hidden");
      }

      updatePresence(data.presence);

      els.lobbyView.classList.add("hidden");
      els.chatView.classList.remove("hidden");
      scrollToBottom(false);

      connectStream(data.code);
      startWatchdog();
      syncPushSubscription(data.code);
      updateNotifyButton();
      // Focus input softly on desktop, avoid jarring keyboard popup on mobile join
      if (window.innerWidth > 680) {
        els.messageInput.focus();
      }
    } catch (_) {
      if (autoResume) {
        // Open straight into the resumed chat view and reconnect automatically once online
        state.roomCode = code;
        state.lastMessageId = 0;
        state.renderedIds.clear();
        state.lastDateLabel = null;
        els.messagesList.innerHTML = "";
        els.headerRoomCode.textContent = code;
        els.waitingRoomCode.textContent = code;
        els.lobbyView.classList.add("hidden");
        els.chatView.classList.remove("hidden");
        setConnectionStatus(
          navigator.onLine ? "Reconnecting..." : "Offline — waiting for network...",
          "offline",
          true
        );
        startWatchdog();
        return;
      }
      showLobbyError("Could not reach the server. Check your connection.");
    }
  }

  function leaveRoom(optionalLobbyError = "") {
    const exitingCode = state.roomCode;
    stopWatchdog();
    closeStream();
    sendTyping(false);
    if (exitingCode) {
      unsubscribePush(exitingCode);
    }
    state.roomCode = null;
    toggleEmojiTray(false);
    localStorage.removeItem(STORAGE_KEYS.lastRoom);
    updateBrowserUrl(null);
    els.connectionBanner.classList.add("hidden");
    els.chatView.classList.add("hidden");
    els.lobbyView.classList.remove("hidden");
    if (optionalLobbyError) {
      showLobbyError(optionalLobbyError);
    }
  }

  async function createNewRoom() {
    getDisplayName();
    showLobbyError("");
    els.createRoomBtn.disabled = true;
    try {
      const res = await fetch("/api/rooms", { method: "POST" });
      const data = await res.json();
      if (!res.ok || !data.code) {
        showLobbyError(data.error || "Could not create room.");
        return;
      }
      burstSparkles(els.createRoomBtn);
      await enterRoom(data.code);
    } catch (_) {
      showLobbyError("Could not reach the server.");
    } finally {
      els.createRoomBtn.disabled = false;
    }
  }

  async function sendMessage(overrideBody = null) {
    if (!state.roomCode || state.sending) return;
    const body = (overrideBody !== null ? overrideBody : els.messageInput.value).trim();
    if (!body) return;

    state.sending = true;
    els.sendBtn.disabled = true;
    sendTyping(false);

    try {
      const res = await fetch(`/api/rooms/${encodeURIComponent(state.roomCode)}/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          client_id: state.clientId,
          name: state.displayName,
          body,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        showToast(data.error || "Failed to send");
        return;
      }
      if (overrideBody === null) {
        els.messageInput.value = "";
        autoResizeInput();
      }
      if (data.message) {
        appendMessage(data.message);
        if (CELEBRATION_EMOJIS.has(body)) {
          burstSparkles(els.sendBtn, [body, "✨", "💫"]);
        }
      }
    } catch (_) {
      showToast("Network error — try again");
    } finally {
      state.sending = false;
      updateSendButton();
    }
  }

  function sendTyping(isTyping) {
    if (!state.roomCode) return;
    if (state.isTypingSent === isTyping) return;
    state.isTypingSent = isTyping;
    fetch(`/api/rooms/${encodeURIComponent(state.roomCode)}/typing`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_id: state.clientId,
        name: state.displayName,
        is_typing: isTyping,
      }),
    }).catch(() => {});
  }

  function autoResizeInput() {
    const el = els.messageInput;
    el.style.height = "auto";
    el.style.height = Math.min(el.scrollHeight, 120) + "px";
  }

  function updateSendButton() {
    els.sendBtn.disabled = !els.messageInput.value.trim() || state.sending;
  }

  async function copyText(text, label) {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
        showToast(`${label} copied`);
        return true;
      }
    } catch (_) {}

    // Fallback for HTTP LAN testing on mobile browsers
    const tmp = document.createElement("textarea");
    tmp.value = text;
    tmp.setAttribute("readonly", "");
    tmp.style.position = "fixed";
    tmp.style.opacity = "0";
    document.body.appendChild(tmp);
    tmp.select();
    let ok = false;
    try {
      ok = document.execCommand("copy");
    } catch (_) {}
    document.body.removeChild(tmp);
    showToast(ok ? `${label} copied` : text);
    return ok;
  }

  function urlBase64ToUint8Array(base64String) {
    const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
    const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
    const rawData = window.atob(base64);
    const outputArray = new Uint8Array(rawData.length);
    for (let i = 0; i < rawData.length; ++i) {
      outputArray[i] = rawData.charCodeAt(i);
    }
    return outputArray;
  }

  function updateNotifyButton() {
    if (!els.notifyBtn) return;
    const supported = "Notification" in window;
    if (!supported) {
      els.notifyBtn.classList.add("hidden");
      return;
    }
    const active =
      state.notificationsEnabled && Notification.permission === "granted";
    els.notifyBtn.classList.toggle("active", active);
    els.notifyIconOn.classList.toggle("hidden", !active);
    els.notifyIconOff.classList.toggle("hidden", active);
    els.notifyBtn.title = active
      ? "Notifications enabled (tap to mute)"
      : "Enable notifications";
  }

  async function syncPushSubscription(code) {
    if (
      !code ||
      !state.notificationsEnabled ||
      !("Notification" in window) ||
      Notification.permission !== "granted" ||
      !("serviceWorker" in navigator)
    ) {
      return;
    }
    try {
      const reg = state.swRegistration || (await navigator.serviceWorker.ready);
      state.swRegistration = reg;
      if (!reg || !reg.pushManager) return;

      const cfgRes = await fetch("/api/push/config");
      if (!cfgRes.ok) return;
      const cfg = await cfgRes.json();
      if (!cfg.supported || !cfg.public_key) return;

      let sub = await reg.pushManager.getSubscription();
      if (!sub) {
        sub = await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(cfg.public_key),
        });
      }
      await fetch(`/api/rooms/${encodeURIComponent(code)}/push/subscribe`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          client_id: state.clientId,
          name: state.displayName,
          subscription: sub.toJSON(),
        }),
      });
    } catch (_) {
      // Fallback to foreground/background Notification API alerts when pushManager isn't available
    }
  }

  async function unsubscribePush(code) {
    if (!code) return;
    try {
      let endpoint = null;
      if ("serviceWorker" in navigator) {
        const reg = state.swRegistration || (await navigator.serviceWorker.getRegistration());
        if (reg && reg.pushManager) {
          const sub = await reg.pushManager.getSubscription();
          if (sub) endpoint = sub.endpoint;
        }
      }
      await fetch(`/api/rooms/${encodeURIComponent(code)}/push/unsubscribe`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          client_id: state.clientId,
          endpoint,
        }),
      });
    } catch (_) {}
  }

  async function toggleNotifications() {
    if (!("Notification" in window)) {
      const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent);
      showToast(
        isIOS
          ? "Add Gochuchat to Home Screen first to enable iPhone alerts"
          : "Notifications are not supported in this browser"
      );
      return;
    }

    if (state.notificationsEnabled && Notification.permission === "granted") {
      state.notificationsEnabled = false;
      localStorage.setItem(STORAGE_KEYS.notificationsEnabled, "0");
      updateNotifyButton();
      if (state.roomCode) unsubscribePush(state.roomCode);
      showToast("Notifications muted");
      return;
    }

    try {
      const permission = await Notification.requestPermission();
      if (permission !== "granted") {
        state.notificationsEnabled = false;
        localStorage.setItem(STORAGE_KEYS.notificationsEnabled, "0");
        updateNotifyButton();
        showToast("Allow notifications in browser settings");
        return;
      }

      state.notificationsEnabled = true;
      localStorage.setItem(STORAGE_KEYS.notificationsEnabled, "1");
      updateNotifyButton();
      if (state.roomCode) {
        await syncPushSubscription(state.roomCode);
      }
      showToast("Notifications enabled");
    } catch (_) {
      showToast("Could not enable notifications");
    }
  }

  function playNotificationChime() {
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      if (!state.audioCtx) {
        state.audioCtx = new AudioCtx();
      }
      if (state.audioCtx.state === "suspended") {
        state.audioCtx.resume().catch(() => {});
      }
      const now = state.audioCtx.currentTime;
      const osc = state.audioCtx.createOscillator();
      const gain = state.audioCtx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(784, now);
      osc.frequency.setValueAtTime(1046.5, now + 0.08);
      gain.gain.setValueAtTime(0.001, now);
      gain.gain.exponentialRampToValueAtTime(0.06, now + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.22);
      osc.connect(gain);
      gain.connect(state.audioCtx.destination);
      osc.start(now);
      osc.stop(now + 0.24);
    } catch (_) {}
  }

  async function notifyIncomingMessage(msg) {
    if (!state.notificationsEnabled) return;
    playNotificationChime();

    const isHidden =
      document.visibilityState !== "visible" || !document.hasFocus();
    if (!isHidden) return;
    if (!("Notification" in window) || Notification.permission !== "granted") return;

    const title = `${msg.sender_name || "Friend"} • Gochuchat`;
    const options = {
      body: msg.body,
      icon: "/icon-192.png",
      badge: "/icon-192.png",
      tag: `gochuchat-${state.roomCode || "chat"}`,
      renotify: true,
      data: { url: state.roomCode ? `/?room=${state.roomCode}` : "/" },
    };

    try {
      const reg =
        state.swRegistration ||
        ("serviceWorker" in navigator
          ? await navigator.serviceWorker.getRegistration()
          : null);
      if (reg && reg.showNotification) {
        await reg.showNotification(title, options);
        return;
      }
      new Notification(title, options);
    } catch (_) {}
  }

  async function shareInvite() {
    if (!state.roomCode) return;
    const url = buildInviteUrl(state.roomCode);
    if (navigator.share) {
      try {
        await navigator.share({
          title: "Join my Gochuchat room",
          text: `Join my private chat room (Code: ${state.roomCode})`,
          url,
        });
        return;
      } catch (err) {
        if (err && err.name === "AbortError") return;
      }
    }
    await copyText(url, "Invite link");
  }

  function setupViewportResize() {
    const updateHeight = () => {
      const h = window.visualViewport ? window.visualViewport.height : window.innerHeight;
      document.documentElement.style.setProperty("--app-height", `${h}px`);
      if (state.roomCode && isNearBottom()) {
        scrollToBottom(false);
      }
    };
    updateHeight();
    if (window.visualViewport) {
      window.visualViewport.addEventListener("resize", updateHeight);
      window.visualViewport.addEventListener("scroll", updateHeight);
    } else {
      window.addEventListener("resize", updateHeight);
    }
  }

  function setupPWAInstall() {
    const isStandalone =
      window.matchMedia("(display-mode: standalone)").matches ||
      window.navigator.standalone === true;
    if (isStandalone || localStorage.getItem(STORAGE_KEYS.installDismissed) === "1") {
      els.installCard.classList.add("hidden");
    }

    els.dismissInstallBtn.addEventListener("click", () => {
      els.installCard.classList.add("hidden");
      localStorage.setItem(STORAGE_KEYS.installDismissed, "1");
    });

    window.addEventListener("beforeinstallprompt", (event) => {
      event.preventDefault();
      state.deferredInstallPrompt = event;
      els.nativeInstallBtn.classList.remove("hidden");
    });

    els.nativeInstallBtn.addEventListener("click", async () => {
      if (!state.deferredInstallPrompt) return;
      state.deferredInstallPrompt.prompt();
      await state.deferredInstallPrompt.userChoice;
      state.deferredInstallPrompt = null;
      els.nativeInstallBtn.classList.add("hidden");
    });

    if ("serviceWorker" in navigator) {
      navigator.serviceWorker
        .register("/sw.js")
        .then((reg) => {
          state.swRegistration = reg;
        })
        .catch(() => {});
    }
    updateNotifyButton();
  }

  function toggleEmojiTray(forceOpen = null) {
    if (!els.emojiTray || !els.emojiToggleBtn) return;
    const isHidden = els.emojiTray.classList.contains("hidden");
    const shouldOpen = forceOpen !== null ? forceOpen : isHidden;
    els.emojiTray.classList.toggle("hidden", !shouldOpen);
    els.emojiToggleBtn.classList.toggle("active", shouldOpen);
  }

  function bindEvents() {
    els.nameInput.value = state.nickname;
    els.nameInput.addEventListener("change", () => getDisplayName());

    if (els.lobbyThemeBtn) {
      els.lobbyThemeBtn.addEventListener("click", cycleTheme);
    }
    if (els.themeBtn) {
      els.themeBtn.addEventListener("click", cycleTheme);
    }
    if (els.avatarPicker) {
      els.avatarPicker.addEventListener("click", (event) => {
        const btn = event.target.closest(".avatar-opt");
        if (btn && btn.dataset.avatar) {
          selectAvatar(btn.dataset.avatar);
        }
      });
    }

    if (els.emojiToggleBtn) {
      els.emojiToggleBtn.addEventListener("click", () => toggleEmojiTray());
    }
    if (els.emojiTray) {
      els.emojiTray.addEventListener("click", (event) => {
        const btn = event.target.closest(".emoji-btn");
        if (!btn || !btn.dataset.emoji) return;
        const emoji = btn.dataset.emoji;
        if (!els.messageInput.value.trim()) {
          toggleEmojiTray(false);
          sendMessage(emoji);
        } else {
          els.messageInput.value += emoji;
          autoResizeInput();
          updateSendButton();
          els.messageInput.focus();
        }
      });
    }

    els.createRoomBtn.addEventListener("click", createNewRoom);

    els.joinForm.addEventListener("submit", (event) => {
      event.preventDefault();
      enterRoom(els.roomCodeInput.value);
    });

    els.leaveRoomBtn.addEventListener("click", () => leaveRoom());
    els.copyCodeBtn.addEventListener("click", () => {
      if (state.roomCode) copyText(state.roomCode, "Room code");
    });
    els.shareInviteBtn.addEventListener("click", shareInvite);
    els.waitingShareBtn.addEventListener("click", shareInvite);
    if (els.notifyBtn) {
      els.notifyBtn.addEventListener("click", toggleNotifications);
    }

    els.composerForm.addEventListener("submit", (event) => {
      event.preventDefault();
      sendMessage();
    });

    els.messageInput.addEventListener("input", () => {
      autoResizeInput();
      updateSendButton();
      if (!els.messageInput.value.trim()) {
        clearTimeout(state.typingTimer);
        sendTyping(false);
        return;
      }
      sendTyping(true);
      clearTimeout(state.typingTimer);
      state.typingTimer = setTimeout(() => sendTyping(false), 2000);
    });

    els.messageInput.addEventListener("keydown", (event) => {
      // Desktop Enter sends; Shift+Enter adds newline; mobile virtual keyboard uses Send button cleanly
      if (event.key === "Enter" && !event.shiftKey && window.innerWidth > 680) {
        event.preventDefault();
        sendMessage();
      }
    });

    // Re-sync cleanly when returning from background or switching Wi-Fi/5G on iOS & Android
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible" && state.roomCode) {
        syncMissedMessages(state.roomCode);
        if (
          !state.eventSource ||
          state.eventSource.readyState === EventSource.CLOSED ||
          Date.now() - state.lastEventAt > 15000
        ) {
          connectStream(state.roomCode);
        }
      }
    });

    window.addEventListener("pageshow", () => {
      if (state.roomCode) {
        reconnectNow();
      }
    });

    window.addEventListener("online", () => {
      if (state.roomCode) {
        reconnectNow();
      }
    });

    window.addEventListener("offline", () => {
      if (state.roomCode) {
        setConnectionStatus("Offline — waiting for network...", "offline", true);
      }
    });
  }

  function init() {
    applyTheme(state.themeId, false);
    selectAvatar(state.avatar);
    setupViewportResize();
    setupPWAInstall();
    bindEvents();

    const params = new URLSearchParams(window.location.search);
    const urlRoom = parseRoomCode(params.get("room") || "");
    if (urlRoom) {
      els.roomCodeInput.value = urlRoom;
      enterRoom(urlRoom);
      return;
    }

    const savedRoom = parseRoomCode(localStorage.getItem(STORAGE_KEYS.lastRoom) || "");
    if (savedRoom) {
      els.roomCodeInput.value = savedRoom;
      enterRoom(savedRoom, { autoResume: true });
    }
  }

  init();
})();
