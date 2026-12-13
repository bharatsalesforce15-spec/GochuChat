(() => {
  "use strict";

  const STORAGE_KEYS = {
    clientId: "gochuchat.client_id",
    name: "gochuchat.display_name",
    authToken: "gochuchat.auth_token",
    installDismissed: "gochuchat.install_dismissed",
    notificationsEnabled: "gochuchat.notifications_enabled",
  };

  const els = {
    authView: document.getElementById("auth-view"),
    chatView: document.getElementById("chat-view"),
    authForm: document.getElementById("auth-form"),
    nameInput: document.getElementById("display-name-input"),
    passcodeLabel: document.getElementById("passcode-label"),
    passcodeInput: document.getElementById("passcode-input"),
    passcodeHint: document.getElementById("passcode-hint"),
    authSubmitBtn: document.getElementById("auth-submit-btn"),
    authError: document.getElementById("auth-error"),
    installCard: document.getElementById("install-card"),
    dismissInstallBtn: document.getElementById("dismiss-install-btn"),
    nativeInstallBtn: document.getElementById("native-install-btn"),

    peerStatus: document.getElementById("peer-status"),
    peerStatusText: document.getElementById("peer-status-text"),
    notifyBtn: document.getElementById("notify-btn"),
    notifyIconOff: document.getElementById("notify-icon-off"),
    notifyIconOn: document.getElementById("notify-icon-on"),
    logoutBtn: document.getElementById("logout-btn"),
    connectionBanner: document.getElementById("connection-banner"),
    messagesContainer: document.getElementById("messages-container"),
    emptyState: document.getElementById("empty-state"),
    messagesList: document.getElementById("messages-list"),
    typingIndicator: document.getElementById("typing-indicator"),
    typingText: document.getElementById("typing-text"),
    composerForm: document.getElementById("composer-form"),
    messageInput: document.getElementById("message-input"),
    sendBtn: document.getElementById("send-btn"),
    toast: document.getElementById("toast"),
  };

  const state = {
    clientId: getOrCreateClientId(),
    displayName: localStorage.getItem(STORAGE_KEYS.name) || "",
    authToken: localStorage.getItem(STORAGE_KEYS.authToken) || "",
    inChat: false,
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

  function showAuthError(msg) {
    if (!msg) {
      els.authError.classList.add("hidden");
      els.authError.textContent = "";
      return;
    }
    els.authError.textContent = msg;
    els.authError.classList.remove("hidden");
  }

  function getDisplayName() {
    const raw = els.nameInput.value.trim();
    const cleaned = raw.replace(/\s+/g, " ").slice(0, 32) || state.displayName || "Guest";
    state.displayName = cleaned;
    localStorage.setItem(STORAGE_KEYS.name, cleaned);
    return cleaned;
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

    els.emptyState.classList.add("hidden");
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
      sender.textContent = msg.sender_name || "Partner";
      row.appendChild(sender);
    }

    const bubble = document.createElement("div");
    bubble.className = "msg-bubble";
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
      els.peerStatusText.textContent = `${peer.name} • Online`;
    } else if (users.length >= 1) {
      dot.classList.add("waiting");
      els.peerStatusText.textContent = "Waiting for partner";
    } else {
      dot.classList.add("offline");
      els.peerStatusText.textContent = "Connecting...";
    }
  }

  function handleTypingEvent(data) {
    if (!data || data.sender_id === state.clientId) return;
    clearTimeout(state.peerTypingTimer);
    if (data.is_typing) {
      els.typingText.textContent = `${data.sender_name || "Partner"} is typing...`;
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
      if (!state.inChat || document.visibilityState === "hidden") return;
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

  async function syncMissedMessages() {
    if (!state.inChat || !state.authToken || state.syncInFlight) return;
    state.syncInFlight = true;
    try {
      const params = new URLSearchParams({
        client_id: state.clientId,
        after_id: String(state.lastMessageId),
      });
      const res = await fetch(`/api/chat?${params.toString()}`, {
        headers: { "X-Auth-Token": state.authToken },
      });
      if (res.status === 401) {
        const errData = await res.json().catch(() => ({}));
        signOut("Enter the one-time passcode to reconnect.", Boolean(errData.needs_setup));
        return;
      }
      if (!res.ok) return;
      const data = await res.json();
      if (!state.inChat) return;
      if (Array.isArray(data.messages) && data.messages.length > 0) {
        data.messages.forEach(appendMessage);
      } else if (state.renderedIds.size === 0) {
        els.emptyState.classList.remove("hidden");
      }
      if (data.presence) {
        updatePresence(data.presence);
      }
    } catch (_) {
      // Network still waking up; watchdog/online event will retry
    } finally {
      state.syncInFlight = false;
    }
  }

  function reconnectNow() {
    if (!state.inChat || !state.authToken) return;
    if (!navigator.onLine) {
      setConnectionStatus("Offline — waiting for network...", "offline", true);
      return;
    }
    setConnectionStatus("Reconnecting...", "offline", true);
    syncMissedMessages();
    connectStream();
  }

  function closeStream() {
    if (state.eventSource) {
      state.eventSource.close();
      state.eventSource = null;
    }
  }

  function connectStream() {
    closeStream();
    if (!state.authToken) return;
    touchStreamHeartbeat();
    const params = new URLSearchParams({
      client_id: state.clientId,
      token: state.authToken,
      name: state.displayName,
      after_id: String(state.lastMessageId),
    });
    const es = new EventSource(`/api/chat/events?${params.toString()}`);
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

    es.addEventListener("auth_required", () => {
      signOut("Please enter the passcode to continue.");
    });

    es.addEventListener("room_full", (event) => {
      let msg = "This 1-on-1 chat already has 2 people connected.";
      try {
        const data = JSON.parse(event.data);
        if (data?.error) msg = data.error;
      } catch (_) {}
      setConnectionStatus(msg, "offline", true);
      closeStream();
    });

    es.onerror = () => {
      if (state.inChat) {
        const text = navigator.onLine
          ? "Reconnecting..."
          : "Offline — waiting for network...";
        setConnectionStatus(text, "offline", true);
      }
    };
  }

  function updatePasscodePrompt(needsSetup) {
    if (needsSetup) {
      els.passcodeLabel.textContent = "Create One-Time Passcode";
      els.passcodeInput.placeholder = "Choose a secret code (4+ chars)";
      els.passcodeHint.textContent =
        "First-time setup: create a secret code once and share it with your partner.";
    } else {
      els.passcodeLabel.textContent = "One-Time Passcode";
      els.passcodeInput.placeholder = "Enter secret passcode";
      els.passcodeHint.textContent =
        "Enter once on this phone to stay always connected.";
    }
  }

  async function refreshAuthStatus() {
    try {
      const params = new URLSearchParams({
        client_id: state.clientId,
        token: state.authToken || "",
      });
      const res = await fetch(`/api/auth/status?${params.toString()}`);
      if (!res.ok) return null;
      return await res.json();
    } catch (_) {
      return null;
    }
  }

  async function enterChat() {
    state.inChat = true;
    state.lastMessageId = 0;
    state.renderedIds.clear();
    state.lastDateLabel = null;
    els.messagesList.innerHTML = "";
    els.typingIndicator.classList.add("hidden");
    els.authView.classList.add("hidden");
    els.chatView.classList.remove("hidden");
    updateNotifyButton();

    try {
      const params = new URLSearchParams({
        client_id: state.clientId,
        after_id: "0",
      });
      const res = await fetch(`/api/chat?${params.toString()}`, {
        headers: { "X-Auth-Token": state.authToken },
      });
      if (res.status === 401) {
        const errData = await res.json().catch(() => ({}));
        signOut("", Boolean(errData.needs_setup));
        return;
      }
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data.messages) && data.messages.length > 0) {
          els.emptyState.classList.add("hidden");
          data.messages.forEach(appendMessage);
        } else {
          els.emptyState.classList.remove("hidden");
        }
        updatePresence(data.presence);
        scrollToBottom(false);
      }
    } catch (_) {
      setConnectionStatus(
        navigator.onLine ? "Connecting..." : "Offline — waiting for network...",
        "offline",
        true
      );
    }

    connectStream();
    startWatchdog();
    syncPushSubscription();
    if (window.innerWidth > 680) {
      els.messageInput.focus();
    }
  }

  function signOut(optionalError = "", needsSetup = false) {
    stopWatchdog();
    closeStream();
    sendTyping(false);
    if (state.authToken) {
      unsubscribePush();
    }
    state.inChat = false;
    state.authToken = "";
    localStorage.removeItem(STORAGE_KEYS.authToken);
    els.connectionBanner.classList.add("hidden");
    els.chatView.classList.add("hidden");
    els.authView.classList.remove("hidden");
    els.passcodeInput.value = "";
    updatePasscodePrompt(needsSetup);
    showAuthError(optionalError);
    if (!needsSetup) {
      refreshAuthStatus().then((status) => {
        if (status) updatePasscodePrompt(Boolean(status.needs_setup));
      });
    }
  }

  async function submitAuth(event) {
    event.preventDefault();
    const name = getDisplayName();
    const passcode = els.passcodeInput.value.trim();
    if (!passcode) {
      showAuthError("Please enter the passcode.");
      return;
    }

    showAuthError("");
    els.authSubmitBtn.disabled = true;
    try {
      const res = await fetch("/api/auth", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          client_id: state.clientId,
          name,
          passcode,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.token) {
        showAuthError(data.error || "Invalid passcode.");
        return;
      }
      state.authToken = data.token;
      localStorage.setItem(STORAGE_KEYS.authToken, data.token);
      els.passcodeInput.value = "";
      await enterChat();
    } catch (_) {
      showAuthError("Could not reach the server. Check your connection.");
    } finally {
      els.authSubmitBtn.disabled = false;
    }
  }

  async function sendMessage() {
    if (!state.inChat || !state.authToken || state.sending) return;
    const body = els.messageInput.value.trim();
    if (!body) return;

    state.sending = true;
    els.sendBtn.disabled = true;
    sendTyping(false);

    try {
      const res = await fetch("/api/chat/messages", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Auth-Token": state.authToken,
        },
        body: JSON.stringify({
          client_id: state.clientId,
          name: state.displayName,
          body,
        }),
      });
      if (res.status === 401) {
        signOut("Session expired. Enter passcode once to reconnect.");
        return;
      }
      const data = await res.json();
      if (!res.ok) {
        showToast(data.error || "Failed to send");
        return;
      }
      els.messageInput.value = "";
      autoResizeInput();
      if (data.message) {
        appendMessage(data.message);
      }
    } catch (_) {
      showToast("Network error — try again");
    } finally {
      state.sending = false;
      updateSendButton();
    }
  }

  function sendTyping(isTyping) {
    if (!state.inChat || !state.authToken) return;
    if (state.isTypingSent === isTyping) return;
    state.isTypingSent = isTyping;
    fetch("/api/chat/typing", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Auth-Token": state.authToken,
      },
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

  async function syncPushSubscription() {
    if (
      !state.authToken ||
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
      await fetch("/api/chat/push/subscribe", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Auth-Token": state.authToken,
        },
        body: JSON.stringify({
          client_id: state.clientId,
          name: state.displayName,
          subscription: sub.toJSON(),
        }),
      });
    } catch (_) {}
  }

  async function unsubscribePush() {
    if (!state.authToken) return;
    try {
      let endpoint = null;
      if ("serviceWorker" in navigator) {
        const reg = state.swRegistration || (await navigator.serviceWorker.getRegistration());
        if (reg && reg.pushManager) {
          const sub = await reg.pushManager.getSubscription();
          if (sub) endpoint = sub.endpoint;
        }
      }
      await fetch("/api/chat/push/unsubscribe", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Auth-Token": state.authToken,
        },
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
      unsubscribePush();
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
      await syncPushSubscription();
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

    const title = `${msg.sender_name || "Partner"} • Gochuchat`;
    const options = {
      body: msg.body,
      icon: "/icon-192.png",
      badge: "/icon-192.png",
      tag: "gochuchat-direct",
      renotify: true,
      data: { url: "/" },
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

  function setupViewportResize() {
    const updateViewport = () => {
      const vv = window.visualViewport;
      const h = vv ? vv.height : window.innerHeight;
      document.documentElement.style.setProperty("--app-height", `${h}px`);

      const physMin = Math.min(window.screen?.width || 9999, window.screen?.height || 9999);
      if (navigator.maxTouchPoints > 0 && physMin <= 540 && window.innerWidth >= 680) {
        const scale = Math.min(2.8, Math.max(1, window.innerWidth / physMin));
        document.documentElement.style.fontSize = `${(16 * scale).toFixed(2)}px`;
      } else {
        document.documentElement.style.fontSize = "16px";
      }

      if (window.scrollX !== 0 || window.scrollY !== 0) {
        window.scrollTo(0, 0);
      }
      if (state.inChat && isNearBottom()) {
        scrollToBottom(false);
      }
    };
    updateViewport();
    if (window.visualViewport) {
      window.visualViewport.addEventListener("resize", updateViewport);
      window.visualViewport.addEventListener("scroll", updateViewport);
    } else {
      window.addEventListener("resize", updateViewport);
    }
    const blockMultiTouch = (e) => {
      if (e.touches && e.touches.length > 1) {
        e.preventDefault();
      }
    };
    document.addEventListener("touchstart", blockMultiTouch, { passive: false });
    document.addEventListener("touchmove", blockMultiTouch, { passive: false });
    document.addEventListener("gesturestart", (e) => e.preventDefault(), { passive: false });
    document.addEventListener("gesturechange", (e) => e.preventDefault(), { passive: false });
    document.addEventListener("gestureend", (e) => e.preventDefault(), { passive: false });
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
      const hadController = Boolean(navigator.serviceWorker.controller);
      let reloading = false;
      navigator.serviceWorker.addEventListener("controllerchange", () => {
        if (hadController && !reloading) {
          reloading = true;
          window.location.reload();
        }
      });
      navigator.serviceWorker
        .register("/sw.js", { updateViaCache: "none" })
        .then((reg) => {
          state.swRegistration = reg;
          reg.update().catch(() => {});
        })
        .catch(() => {});
    }
    updateNotifyButton();
  }

  function bindEvents() {
    els.nameInput.value = state.displayName;
    els.nameInput.addEventListener("change", () => getDisplayName());

    els.authForm.addEventListener("submit", submitAuth);
    els.logoutBtn.addEventListener("click", () => signOut());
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
      if (event.key === "Enter" && !event.shiftKey && window.innerWidth > 680) {
        event.preventDefault();
        sendMessage();
      }
    });

    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible" && state.inChat) {
        syncMissedMessages();
        if (
          !state.eventSource ||
          state.eventSource.readyState === EventSource.CLOSED ||
          Date.now() - state.lastEventAt > 15000
        ) {
          connectStream();
        }
      }
    });

    window.addEventListener("pageshow", () => {
      if (state.inChat) {
        reconnectNow();
      }
    });

    window.addEventListener("online", () => {
      if (state.inChat) {
        reconnectNow();
      }
    });

    window.addEventListener("offline", () => {
      if (state.inChat) {
        setConnectionStatus("Offline — waiting for network...", "offline", true);
      }
    });
  }

  async function init() {
    setupViewportResize();
    setupPWAInstall();
    bindEvents();

    // Clean up legacy room-code URL parameter if user had an old bookmark
    if (window.location.search) {
      window.history.replaceState({}, "", "/");
    }

    if (state.authToken) {
      await enterChat();
      return;
    }

    els.authView.classList.remove("hidden");
    const status = await refreshAuthStatus();
    if (status) {
      updatePasscodePrompt(Boolean(status.needs_setup));
    }
  }

  init();
})();
