(() => {
  "use strict";

  const STORAGE_KEYS = {
    theme: "focusaudio_theme",
    backendUrl: "focusaudio_backend_url",
    history: "focusaudio_history",
    speed: "focusaudio_playback_speed",
  };

  const DIRECT_AUDIO_EXT_RE = /\.(mp3|m4a|wav|ogg|aac)$/i;
  const MAX_HISTORY_ITEMS = 25;
  const SKIP_SECONDS = 15;

  // DOM Elements
  const audio = document.getElementById("audio-player");
  const themeToggleBtn = document.getElementById("theme-toggle");
  const themeColorMeta = document.getElementById("theme-color-meta");

  const urlForm = document.getElementById("url-form");
  const urlInput = document.getElementById("url-input");
  const clearInputBtn = document.getElementById("clear-input-btn");
  const pastePlayBtn = document.getElementById("paste-play-btn");
  const clipboardBtn = document.getElementById("clipboard-btn");
  const statusBanner = document.getElementById("status-banner");

  const trackModeBadge = document.getElementById("track-mode-badge");
  const trackDomainEl = document.getElementById("track-domain");
  const trackTitleEl = document.getElementById("track-title");
  const trackAuthorEl = document.getElementById("track-author");

  const seekSlider = document.getElementById("seek-slider");
  const timeElapsedEl = document.getElementById("time-elapsed");
  const timeRemainingEl = document.getElementById("time-remaining");

  const skipBackBtn = document.getElementById("skip-back-btn");
  const playPauseBtn = document.getElementById("play-pause-btn");
  const skipForwardBtn = document.getElementById("skip-forward-btn");
  const iconPlay = document.getElementById("icon-play");
  const iconPause = document.getElementById("icon-pause");
  const playSpinner = document.getElementById("play-spinner");
  const speedButtons = Array.from(document.querySelectorAll(".speed-btn"));

  const historyListEl = document.getElementById("history-list");
  const historyEmptyEl = document.getElementById("history-empty");
  const clearHistoryBtn = document.getElementById("clear-history-btn");

  const settingsDetails = document.getElementById("settings-details");
  const backendUrlInput = document.getElementById("backend-url-input");
  const saveBackendBtn = document.getElementById("save-backend-btn");
  const testBackendBtn = document.getElementById("test-backend-btn");
  const backendStatusPill = document.getElementById("backend-status-pill");
  const settingsFeedback = document.getElementById("settings-feedback");

  // App State
  const state = {
    currentTrack: null,
    isSeeking: false,
    isLoading: false,
    isLive: false,
    playbackRate: loadSavedSpeed(),
    backendUrl: loadBackendUrl(),
    history: loadHistory(),
    artworkUrl: createArtworkDataUrl(),
    coldStartTimer: null,
    activeRequestId: 0,
    infoPending: false,
    backendError: null,
  };

  // --- Initialization ---
  initTheme();
  initSpeed();
  initBackendSettings();
  renderHistory();
  setupMediaSessionHandlers();
  updateClearInputVisibility();

  // --- Theme Management ---
  function initTheme() {
    const saved = localStorage.getItem(STORAGE_KEYS.theme);
    const prefersDark =
      window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
    const theme = saved || (prefersDark ? "dark" : "light");
    applyTheme(theme);

    themeToggleBtn.addEventListener("click", () => {
      const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
      applyTheme(next);
      localStorage.setItem(STORAGE_KEYS.theme, next);
    });
  }

  function applyTheme(theme) {
    document.documentElement.dataset.theme = theme;
    if (themeColorMeta) {
      themeColorMeta.setAttribute("content", theme === "dark" ? "#161616" : "#fbfbfa");
    }
  }

  // --- Speed Management ---
  function loadSavedSpeed() {
    const raw = parseFloat(localStorage.getItem(STORAGE_KEYS.speed) || "1");
    return [1, 1.25, 1.5, 2].includes(raw) ? raw : 1;
  }

  function initSpeed() {
    setPlaybackSpeed(state.playbackRate);
    speedButtons.forEach((btn) => {
      btn.addEventListener("click", () => {
        const speed = parseFloat(btn.dataset.speed || "1");
        setPlaybackSpeed(speed);
      });
    });
  }

  function setPlaybackSpeed(speed) {
    state.playbackRate = speed;
    audio.playbackRate = speed;
    localStorage.setItem(STORAGE_KEYS.speed, String(speed));
    speedButtons.forEach((btn) => {
      const btnSpeed = parseFloat(btn.dataset.speed || "1");
      btn.classList.toggle("active", btnSpeed === speed);
    });
    syncMediaSessionPosition();
  }

  // --- Backend Settings ---
  function normalizeBackendUrl(raw) {
    const trimmed = (raw || "").trim().replace(/\/+$/, "");
    if (!trimmed) return "";
    if (!/^https?:\/\//i.test(trimmed)) {
      return `https://${trimmed}`;
    }
    return trimmed;
  }

  function loadBackendUrl() {
    return normalizeBackendUrl(localStorage.getItem(STORAGE_KEYS.backendUrl) || "");
  }

  function initBackendSettings() {
    backendUrlInput.value = state.backendUrl;
    updateBackendStatusPill();

    saveBackendBtn.addEventListener("click", () => {
      const normalized = normalizeBackendUrl(backendUrlInput.value);
      state.backendUrl = normalized;
      backendUrlInput.value = normalized;
      localStorage.setItem(STORAGE_KEYS.backendUrl, normalized);
      updateBackendStatusPill();
      showSettingsFeedback(
        normalized ? "Backend URL saved." : "Backend URL cleared.",
        normalized ? "success" : ""
      );
    });

    testBackendBtn.addEventListener("click", async () => {
      const normalized = normalizeBackendUrl(backendUrlInput.value);
      if (!normalized) {
        showSettingsFeedback("Enter your Render backend URL first.", "error");
        return;
      }
      state.backendUrl = normalized;
      backendUrlInput.value = normalized;
      localStorage.setItem(STORAGE_KEYS.backendUrl, normalized);
      updateBackendStatusPill();

      showSettingsFeedback("Connecting (Render free tier may take ~30s to wake)…", "");
      try {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 60000);
        const resp = await fetch(`${normalized}/health`, { signal: controller.signal });
        clearTimeout(timeoutId);
        if (!resp.ok) {
          throw new Error(`HTTP ${resp.status}`);
        }
        const data = await resp.json();
        if (data && data.status === "ok") {
          backendStatusPill.textContent = "Connected";
          backendStatusPill.classList.add("connected");
          showSettingsFeedback("Connected to FocusAudio backend.", "success");
        } else {
          throw new Error("Unexpected response");
        }
      } catch (err) {
        backendStatusPill.textContent = "Unreachable";
        backendStatusPill.classList.remove("connected");
        showSettingsFeedback(
          `Could not reach backend (${err.name === "AbortError" ? "timed out" : err.message}).`,
          "error"
        );
      }
    });
  }

  function updateBackendStatusPill() {
    if (state.backendUrl) {
      backendStatusPill.textContent = "Configured";
      backendStatusPill.classList.add("connected");
    } else {
      backendStatusPill.textContent = "Not set";
      backendStatusPill.classList.remove("connected");
    }
  }

  function showSettingsFeedback(message, type) {
    settingsFeedback.textContent = message;
    settingsFeedback.className = "settings-feedback";
    if (type) settingsFeedback.classList.add(type);
    settingsFeedback.classList.remove("hidden");
  }

  // --- URL Parsing & Smart Link Handling ---
  function parseValidUrl(raw) {
    const trimmed = (raw || "").trim();
    if (!trimmed) return null;
    try {
      const candidate = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
      const parsed = new URL(candidate);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
      return parsed;
    } catch {
      return null;
    }
  }

  function isDirectAudioUrl(parsedUrl) {
    return DIRECT_AUDIO_EXT_RE.test(parsedUrl.pathname || "");
  }

  function deriveFallbackTitle(parsedUrl) {
    const segments = (parsedUrl.pathname || "").split("/").filter(Boolean);
    const last = segments[segments.length - 1];
    if (last) {
      try {
        return decodeURIComponent(last).replace(/\.[^.]+$/, "").replace(/[-_]+/g, " ");
      } catch {
        return last;
      }
    }
    return parsedUrl.hostname.replace(/^www\./, "");
  }

  function cleanDomain(parsedUrl) {
    return parsedUrl.hostname.replace(/^www\./, "");
  }

  // --- Input & Clipboard Events ---
  urlInput.addEventListener("input", updateClearInputVisibility);

  clearInputBtn.addEventListener("click", () => {
    urlInput.value = "";
    updateClearInputVisibility();
    urlInput.focus();
  });

  function updateClearInputVisibility() {
    clearInputBtn.classList.toggle("hidden", !urlInput.value.trim());
  }

  clipboardBtn.addEventListener("click", async () => {
    const text = await readClipboardText();
    if (text !== null) {
      urlInput.value = text.trim();
      updateClearInputVisibility();
      if (urlInput.value) {
        showStatus("Pasted from clipboard. Tap Paste & Play to listen.", "success");
      } else {
        showStatus("Clipboard is empty.", "info");
      }
    }
  });

  urlForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    let raw = urlInput.value.trim();

    if (!raw) {
      const clip = await readClipboardText();
      if (!clip || !clip.trim()) {
        showStatus("Paste an audio or video URL first.", "error");
        urlInput.focus();
        return;
      }
      raw = clip.trim();
      urlInput.value = raw;
      updateClearInputVisibility();
    }

    await loadAndPlayUrl(raw);
  });

  async function readClipboardText() {
    if (!navigator.clipboard || !navigator.clipboard.readText) {
      showStatus("Clipboard access is unavailable here. Please paste into the box.", "info");
      return null;
    }
    try {
      return await navigator.clipboard.readText();
    } catch {
      showStatus("Clipboard permission denied. Tap inside the box and paste manually.", "info");
      return null;
    }
  }

  // --- Core Playback Logic ---
  async function loadAndPlayUrl(rawUrl, savedMeta = null) {
    const parsed = parseValidUrl(rawUrl);
    if (!parsed) {
      showStatus("Please enter a valid http:// or https:// URL.", "error");
      return;
    }

    const cleanUrl = parsed.toString();
    const direct = isDirectAudioUrl(parsed);

    if (!direct && !state.backendUrl) {
      showStatus(
        "Set your Render Backend URL in Backend Settings below to play YouTube or webpage links.",
        "error"
      );
      settingsDetails.open = true;
      backendUrlInput.focus();
      return;
    }

    clearStatus();
    clearColdStartTimer();
    const requestId = ++state.activeRequestId;
    state.infoPending = !direct;
    state.backendError = null;

    const domain = cleanDomain(parsed);
    const initialTitle = (savedMeta && savedMeta.title) || deriveFallbackTitle(parsed);
    const initialAuthor = (savedMeta && savedMeta.author) || domain;

    state.currentTrack = {
      url: cleanUrl,
      title: initialTitle,
      author: initialAuthor,
      domain,
      direct,
      isLive: false,
      artwork: state.artworkUrl,
    };
    state.isLive = false;

    setLoadingState(true);
    updateTrackUI();
    resetScrubber();

    const streamSrc = direct
      ? cleanUrl
      : `${state.backendUrl}/api/stream?url=${encodeURIComponent(cleanUrl)}`;

    if (!direct) {
      state.coldStartTimer = setTimeout(() => {
        if (state.activeRequestId === requestId && state.isLoading) {
          showStatus(
            "Waking up your Render backend (free tier takes ~20–45s on first play)…",
            "info"
          );
        }
      }, 4000);
    }

    // Load and start playback immediately within the user gesture window
    audio.src = streamSrc;
    audio.playbackRate = state.playbackRate;
    audio.load();

    const playPromise = audio.play();
    if (playPromise && typeof playPromise.catch === "function") {
      playPromise.catch((err) => {
        if (err && err.name === "AbortError") return;
        if (err && err.name === "NotAllowedError") {
          showStatus("Tap Play to start audio playback.", "info");
          setLoadingState(false);
        }
      });
    }

    addToHistory({
      url: cleanUrl,
      title: initialTitle,
      author: initialAuthor,
      domain,
      direct,
    });

    // Fetch rich metadata concurrently for extracted streams
    if (!direct) {
      fetchTrackInfo(cleanUrl, requestId);
    } else {
      updateMediaSessionMetadata();
    }
  }

  async function fetchTrackInfo(cleanUrl, requestId) {
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 60000);
      const resp = await fetch(
        `${state.backendUrl}/api/info?url=${encodeURIComponent(cleanUrl)}`,
        { signal: controller.signal }
      );
      clearTimeout(timeoutId);

      if (!resp.ok) {
        let detail = `Backend returned HTTP ${resp.status}`;
        try {
          const errJson = await resp.json();
          if (errJson && errJson.detail) detail = errJson.detail;
        } catch {
          // ignore JSON parse error
        }
        throw new Error(detail);
      }

      const info = await resp.json();
      if (state.activeRequestId !== requestId || !state.currentTrack) return;

      state.currentTrack.title = info.title || state.currentTrack.title;
      state.currentTrack.author = info.author || state.currentTrack.domain;
      state.currentTrack.domain = info.source || state.currentTrack.domain;
      state.currentTrack.isLive = Boolean(info.is_live);
      if (info.thumbnail) {
        state.currentTrack.artwork = info.thumbnail;
      }

      state.isLive = state.currentTrack.isLive;
      updateTrackUI();
      updateMediaSessionMetadata();

      addToHistory({
        url: cleanUrl,
        title: state.currentTrack.title,
        author: state.currentTrack.author,
        domain: state.currentTrack.domain,
        direct: false,
      });
    } catch (err) {
      if (state.activeRequestId !== requestId) return;
      if (err && err.name !== "AbortError") {
        state.backendError = err.message || "Could not extract audio from this link.";
        if (audio.paused && audio.readyState < 2) {
          showStatus(state.backendError, "error");
        }
      }
    } finally {
      if (state.activeRequestId === requestId) {
        state.infoPending = false;
      }
    }
  }

  // --- Audio Element Events ---
  audio.addEventListener("loadstart", () => {
    if (state.currentTrack) {
      setLoadingState(true);
    }
  });

  audio.addEventListener("waiting", () => {
    if (state.currentTrack) {
      setLoadingState(true);
    }
  });

  audio.addEventListener("canplay", () => {
    clearColdStartTimer();
    setLoadingState(false);
    clearStatusIfInfo();
  });

  audio.addEventListener("loadedmetadata", () => {
    clearColdStartTimer();
    audio.playbackRate = state.playbackRate;
    const isFiniteDuration = Number.isFinite(audio.duration) && audio.duration > 0;
    state.isLive = state.isLive || !isFiniteDuration;
    enableControls(true);
    updateTrackUI();
    updateTimeAndScrubber();
    updateMediaSessionMetadata();
    syncMediaSessionPosition();
  });

  audio.addEventListener("play", () => {
    setLoadingState(false);
    clearColdStartTimer();
    clearStatusIfInfo();
    updatePlayPauseIcons(true);
    if ("mediaSession" in navigator) {
      navigator.mediaSession.playbackState = "playing";
    }
    syncMediaSessionPosition();
  });

  audio.addEventListener("playing", () => {
    setLoadingState(false);
    updatePlayPauseIcons(true);
  });

  audio.addEventListener("pause", () => {
    setLoadingState(false);
    updatePlayPauseIcons(false);
    if ("mediaSession" in navigator) {
      navigator.mediaSession.playbackState = "paused";
    }
    syncMediaSessionPosition();
  });

  audio.addEventListener("ended", () => {
    updatePlayPauseIcons(false);
    if ("mediaSession" in navigator) {
      navigator.mediaSession.playbackState = "none";
    }
  });

  audio.addEventListener("timeupdate", () => {
    if (!state.isSeeking) {
      updateTimeAndScrubber();
    }
  });

  audio.addEventListener("ratechange", () => {
    syncMediaSessionPosition();
  });

  audio.addEventListener("error", () => {
    clearColdStartTimer();
    setLoadingState(false);
    updatePlayPauseIcons(false);
    if (!state.currentTrack) return;

    if (state.backendError) {
      showStatus(state.backendError, "error");
      return;
    }
    if (!state.currentTrack.direct && state.infoPending) {
      // Wait for concurrent /api/info to surface the exact backend error detail
      return;
    }

    const msg = state.currentTrack.direct
      ? "Could not play this audio link. Check that the file is accessible and supported."
      : "Stream failed to load. Verify your Backend URL or try another link.";
    showStatus(msg, "error");
  });

  // --- Player Control Events ---
  playPauseBtn.addEventListener("click", () => {
    if (!state.currentTrack) return;
    if (audio.paused) {
      audio.play().catch(() => {
        showStatus("Unable to resume playback. Try tapping Play again.", "info");
      });
    } else {
      audio.pause();
    }
  });

  skipBackBtn.addEventListener("click", () => seekBy(-SKIP_SECONDS));
  skipForwardBtn.addEventListener("click", () => seekBy(SKIP_SECONDS));

  function seekBy(offsetSeconds) {
    if (!state.currentTrack || state.isLive) return;
    if (!Number.isFinite(audio.duration) || audio.duration <= 0) return;
    const nextTime = Math.min(Math.max(0, audio.currentTime + offsetSeconds), audio.duration);
    audio.currentTime = nextTime;
    updateTimeAndScrubber();
    syncMediaSessionPosition();
  }

  // Smooth Scrubbing (pointer & touch friendly)
  seekSlider.addEventListener("pointerdown", () => {
    state.isSeeking = true;
  });

  seekSlider.addEventListener("input", () => {
    state.isSeeking = true;
    const ratio = Number(seekSlider.value) / 1000;
    setSliderProgressCss(ratio * 100);
    if (Number.isFinite(audio.duration) && audio.duration > 0) {
      const previewTime = ratio * audio.duration;
      timeElapsedEl.textContent = formatTime(previewTime);
      timeRemainingEl.textContent = `-${formatTime(Math.max(0, audio.duration - previewTime))}`;
    }
  });

  const commitSeek = () => {
    if (!state.isSeeking) return;
    state.isSeeking = false;
    if (Number.isFinite(audio.duration) && audio.duration > 0) {
      const target = (Number(seekSlider.value) / 1000) * audio.duration;
      audio.currentTime = Math.min(Math.max(0, target), audio.duration);
      syncMediaSessionPosition();
    }
  };

  seekSlider.addEventListener("change", commitSeek);
  seekSlider.addEventListener("pointerup", commitSeek);

  // --- Media Session API (Lock Screen & Notification Controls) ---
  function setupMediaSessionHandlers() {
    if (!("mediaSession" in navigator)) return;

    const safeSetHandler = (action, handler) => {
      try {
        navigator.mediaSession.setActionHandler(action, handler);
      } catch {
        // Unsupported MediaSession action on this browser
      }
    };

    safeSetHandler("play", () => {
      audio.play().catch(() => {});
    });

    safeSetHandler("pause", () => {
      audio.pause();
    });

    safeSetHandler("seekbackward", (details) => {
      const offset = (details && details.seekOffset) || SKIP_SECONDS;
      seekBy(-offset);
    });

    safeSetHandler("seekforward", (details) => {
      const offset = (details && details.seekOffset) || SKIP_SECONDS;
      seekBy(offset);
    });

    safeSetHandler("seekto", (details) => {
      if (!details || typeof details.seekTime !== "number") return;
      if (Number.isFinite(audio.duration) && audio.duration > 0) {
        if (details.fastSeek && typeof audio.fastSeek === "function") {
          audio.fastSeek(details.seekTime);
        } else {
          audio.currentTime = details.seekTime;
        }
        updateTimeAndScrubber();
        syncMediaSessionPosition();
      }
    });

    safeSetHandler("stop", () => {
      audio.pause();
      if (Number.isFinite(audio.duration)) {
        audio.currentTime = 0;
      }
    });
  }

  function updateMediaSessionMetadata() {
    if (!("mediaSession" in navigator) || !state.currentTrack) return;

    const artwork = [{ src: state.artworkUrl, sizes: "256x256", type: "image/png" }];
    if (state.currentTrack.artwork && state.currentTrack.artwork !== state.artworkUrl) {
      artwork.unshift({ src: state.currentTrack.artwork, sizes: "512x512" });
    }

    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: state.currentTrack.title,
        artist: state.currentTrack.author || state.currentTrack.domain,
        album: "FocusAudio",
        artwork,
      });
    } catch {
      // Fallback without external artwork URL
      navigator.mediaSession.metadata = new MediaMetadata({
        title: state.currentTrack.title,
        artist: state.currentTrack.author || state.currentTrack.domain,
        album: "FocusAudio",
        artwork: [{ src: state.artworkUrl, sizes: "256x256", type: "image/png" }],
      });
    }
  }

  function syncMediaSessionPosition() {
    if (!("mediaSession" in navigator) || typeof navigator.mediaSession.setPositionState !== "function") {
      return;
    }
    if (!Number.isFinite(audio.duration) || audio.duration <= 0) return;

    try {
      navigator.mediaSession.setPositionState({
        duration: audio.duration,
        playbackRate: audio.playbackRate || 1,
        position: Math.min(Math.max(0, audio.currentTime || 0), audio.duration),
      });
    } catch {
      // Ignore invalid position state during track transitions
    }
  }

  function createArtworkDataUrl() {
    try {
      const canvas = document.createElement("canvas");
      canvas.width = 256;
      canvas.height = 256;
      const ctx = canvas.getContext("2d");
      if (!ctx) return "";

      ctx.fillStyle = "#191918";
      ctx.fillRect(0, 0, 256, 256);

      ctx.strokeStyle = "#ffffff";
      ctx.lineWidth = 18;
      ctx.lineCap = "round";

      const bars = [
        [76, 108, 148],
        [110, 74, 182],
        [146, 92, 164],
        [180, 108, 148],
      ];
      bars.forEach(([x, y1, y2]) => {
        ctx.beginPath();
        ctx.moveTo(x, y1);
        ctx.lineTo(x, y2);
        ctx.stroke();
      });

      return canvas.toDataURL("image/png");
    } catch {
      return "";
    }
  }

  // --- UI Helpers ---
  function updateTrackUI() {
    if (!state.currentTrack) return;
    trackTitleEl.textContent = state.currentTrack.title;
    trackAuthorEl.textContent = state.currentTrack.author || state.currentTrack.domain;
    trackDomainEl.textContent = state.currentTrack.domain;

    trackModeBadge.classList.remove("live");
    if (state.isLive) {
      trackModeBadge.textContent = "LIVE";
      trackModeBadge.classList.add("live");
    } else if (state.currentTrack.direct) {
      trackModeBadge.textContent = "Direct Audio";
    } else {
      trackModeBadge.textContent = "Extracted Stream";
    }

    seekSlider.disabled = state.isLive || !Number.isFinite(audio.duration);
    skipBackBtn.disabled = state.isLive || !Number.isFinite(audio.duration);
    skipForwardBtn.disabled = state.isLive || !Number.isFinite(audio.duration);
    playPauseBtn.disabled = false;
  }

  function enableControls(enabled) {
    playPauseBtn.disabled = !enabled;
    const seekable = enabled && !state.isLive && Number.isFinite(audio.duration) && audio.duration > 0;
    seekSlider.disabled = !seekable;
    skipBackBtn.disabled = !seekable;
    skipForwardBtn.disabled = !seekable;
  }

  function setLoadingState(loading) {
    state.isLoading = loading;
    playSpinner.classList.toggle("hidden", !loading);
    if (loading) {
      iconPlay.classList.add("hidden");
      iconPause.classList.add("hidden");
    } else {
      updatePlayPauseIcons(!audio.paused);
    }
  }

  function updatePlayPauseIcons(isPlaying) {
    if (state.isLoading) return;
    iconPlay.classList.toggle("hidden", isPlaying);
    iconPause.classList.toggle("hidden", !isPlaying);
  }

  function resetScrubber() {
    seekSlider.value = "0";
    setSliderProgressCss(0);
    timeElapsedEl.textContent = "0:00";
    timeRemainingEl.textContent = state.isLive ? "LIVE" : "-0:00";
  }

  function updateTimeAndScrubber() {
    const current = audio.currentTime || 0;
    const duration = audio.duration;

    timeElapsedEl.textContent = formatTime(current);

    if (!Number.isFinite(duration) || duration <= 0) {
      timeRemainingEl.textContent = state.isLive ? "LIVE" : "--:--";
      seekSlider.value = "0";
      setSliderProgressCss(0);
      return;
    }

    const ratio = Math.min(Math.max(current / duration, 0), 1);
    seekSlider.value = String(Math.round(ratio * 1000));
    setSliderProgressCss(ratio * 100);
    timeRemainingEl.textContent = `-${formatTime(Math.max(0, duration - current))}`;
  }

  function setSliderProgressCss(percent) {
    seekSlider.style.setProperty("--progress", `${percent}%`);
  }

  function formatTime(totalSeconds) {
    if (!Number.isFinite(totalSeconds) || totalSeconds < 0) return "0:00";
    const sec = Math.floor(totalSeconds);
    const hours = Math.floor(sec / 3600);
    const mins = Math.floor((sec % 3600) / 60);
    const secs = sec % 60;
    if (hours > 0) {
      return `${hours}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
    }
    return `${mins}:${String(secs).padStart(2, "0")}`;
  }

  function showStatus(message, type = "") {
    statusBanner.textContent = message;
    statusBanner.className = "status-banner";
    if (type) statusBanner.classList.add(type);
    statusBanner.classList.remove("hidden");
  }

  function clearStatus() {
    statusBanner.classList.add("hidden");
    statusBanner.textContent = "";
  }

  function clearStatusIfInfo() {
    if (!statusBanner.classList.contains("error")) {
      clearStatus();
    }
  }

  function clearColdStartTimer() {
    if (state.coldStartTimer) {
      clearTimeout(state.coldStartTimer);
      state.coldStartTimer = null;
    }
  }

  // --- Queue / History Management ---
  function loadHistory() {
    try {
      const parsed = JSON.parse(localStorage.getItem(STORAGE_KEYS.history) || "[]");
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  function saveHistory() {
    localStorage.setItem(STORAGE_KEYS.history, JSON.stringify(state.history));
  }

  function addToHistory(item) {
    const filtered = state.history.filter((entry) => entry.url !== item.url);
    filtered.unshift({
      url: item.url,
      title: item.title,
      author: item.author || item.domain,
      domain: item.domain,
      direct: Boolean(item.direct),
      playedAt: Date.now(),
    });
    state.history = filtered.slice(0, MAX_HISTORY_ITEMS);
    saveHistory();
    renderHistory();
  }

  function removeFromHistory(url) {
    state.history = state.history.filter((entry) => entry.url !== url);
    saveHistory();
    renderHistory();
  }

  clearHistoryBtn.addEventListener("click", () => {
    state.history = [];
    saveHistory();
    renderHistory();
  });

  function renderHistory() {
    historyListEl.innerHTML = "";
    const hasItems = state.history.length > 0;
    historyEmptyEl.classList.toggle("hidden", hasItems);
    clearHistoryBtn.classList.toggle("hidden", !hasItems);

    if (!hasItems) return;

    const fragment = document.createDocumentFragment();

    state.history.forEach((item) => {
      const li = document.createElement("li");
      li.className = "history-item";
      if (state.currentTrack && state.currentTrack.url === item.url) {
        li.classList.add("active");
      }

      const playTrigger = document.createElement("button");
      playTrigger.type = "button";
      playTrigger.className = "history-play-trigger";
      playTrigger.setAttribute("aria-label", `Play ${item.title}`);

      const titleSpan = document.createElement("span");
      titleSpan.className = "history-item-title";
      titleSpan.textContent = item.title;

      const metaSpan = document.createElement("span");
      metaSpan.className = "history-item-meta";
      metaSpan.textContent = `${item.domain} · ${item.direct ? "Direct" : "Stream"}`;

      playTrigger.appendChild(titleSpan);
      playTrigger.appendChild(metaSpan);
      playTrigger.addEventListener("click", () => {
        urlInput.value = item.url;
        updateClearInputVisibility();
        loadAndPlayUrl(item.url, item);
      });

      const removeBtn = document.createElement("button");
      removeBtn.type = "button";
      removeBtn.className = "history-remove-btn";
      removeBtn.setAttribute("aria-label", `Remove ${item.title}`);
      removeBtn.title = "Remove";
      removeBtn.innerHTML =
        '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>';
      removeBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        removeFromHistory(item.url);
      });

      li.appendChild(playTrigger);
      li.appendChild(removeBtn);
      fragment.appendChild(li);
    });

    historyListEl.appendChild(fragment);
  }
})();
