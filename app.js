// ============================================================================
// IIT MADRAS | CIL-CSE INTERACTIVE QUIZ — v2 PUBLIC VISITOR ENGINE (app.js)
// v2 Additions: Live Branding Tab Sync, Maroon/Green Theme Switch, Tailored
//               Category Badges, Category Rank + Style P-A Percentile &
//               Category-Filtered End-of-Quiz Leaderboard
// ============================================================================

(function () {
  "use strict";

  const CFG = window.APP_CONFIG || {};
  const STORAGE_KEY = "iitm_gt_quiz_session_v1";
  const THEME_CACHE_KEY = "iitm_gt_theme_v2";
  const LETTERS = ["A", "B", "C", "D", "E", "F", "G", "H"];

  const state = {
    publicConfig: null,
    selectedAudience: "",
    selectedTopic: "",
    lastResultAudience: "",
    turnstileToken: "",
    turnstileWidgetId: null,
    session: null,
    lobbyPollTimer: null,
    lobbyTickTimer: null,
    quizTickTimer: null,
    submitting: false,
    retryTimer: null
  };

  const $ = (id) => document.getElementById(id);

  // ==========================================================================
  // 1. SUPABASE API & THEME HELPERS
  // ==========================================================================

  function buildHeaders() {
    const key = String(CFG.SUPABASE_PUBLISHABLE_KEY || "").trim();
    const headers = {
      "apikey": key,
      "Content-Type": "application/json",
      "Accept": "application/json"
    };
    if (key.startsWith("eyJ")) {
      headers["Authorization"] = "Bearer " + key;
    }
    return headers;
  }

  async function callRpc(rpcName, params) {
    const url = CFG.SUPABASE_URL.replace(/\/+$/, "") + "/rest/v1/rpc/" + rpcName;
    const res = await fetch(url, {
      method: "POST",
      headers: buildHeaders(),
      body: JSON.stringify(params || {})
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.message || data.error || "Server error (" + res.status + ")");
    }
    return data;
  }

  async function callEdgeFunction(fnName, payload) {
    const url = CFG.SUPABASE_URL.replace(/\/+$/, "") + "/functions/v1/" + fnName;
    const res = await fetch(url, {
      method: "POST",
      headers: buildHeaders(),
      body: JSON.stringify(payload || {})
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.error) {
      throw new Error(data.error || data.message || "Request failed (" + res.status + ")");
    }
    return data;
  }

  function applyColorTheme(themeName) {
    const theme = String(themeName || "MAROON").toUpperCase() === "GREEN" ? "GREEN" : "MAROON";
    if (theme === "GREEN") {
      document.documentElement.setAttribute("data-theme", "GREEN");
    } else {
      document.documentElement.removeAttribute("data-theme");
    }
    const meta = $("meta-theme-color");
    if (meta) meta.setAttribute("content", theme === "GREEN" ? "#0B4F50" : "#7B1E1E");
    try { localStorage.setItem(THEME_CACHE_KEY, theme); } catch (_) {}
  }

  function getAudienceMeta(aud) {
    const s = String(aud || "").trim();
    const low = s.toLowerCase();
    if (low.includes("junior") || low.includes("8th") || low === "school") {
      return { emoji: "🎒", sub: "School learners (Upto Class 8)" };
    }
    if (low.includes("senior") || low.includes("9th") || low.includes("12th")) {
      return { emoji: "📘", sub: "High school (Classes 9–12)" };
    }
    if (low.includes("non-technical") || low.includes("non technical")) {
      return { emoji: "🎓", sub: "General & non-technical stream" };
    }
    if (low.includes("technical")) {
      return { emoji: "⚙️", sub: "Engineering & technical stream" };
    }
    if (low === "college") return { emoji: "🎓", sub: "Engineering & concepts" };
    if (low === "industry") return { emoji: "🏭", sub: "Field & technical depth" };
    if (low === "ministry") return { emoji: "🏛️", sub: "Policy & national scale" };
    return { emoji: "👤", sub: "Participant category" };
  }

  function escapeHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function safeImageUrl(filename) {
    const f = String(filename || "").trim();
    if (!f || f.toLowerCase() === "nan" || f.includes("/") || f.includes("\\") || f.includes("..")) {
      return "";
    }
    return (CFG.IMAGES_FOLDER || "./images/") + encodeURIComponent(f);
  }

  function formatMMSS(totalSec) {
    const s = Math.max(0, Math.floor(totalSec));
    const mm = String(Math.floor(s / 60)).padStart(2, "0");
    const ss = String(s % 60).padStart(2, "0");
    return mm + ":" + ss;
  }

  // ==========================================================================
  // 2. LOCALSTORAGE SAFETY NET & NETWORK LISTENERS
  // ==========================================================================

  function saveSession() {
    if (!state.session) {
      localStorage.removeItem(STORAGE_KEY);
      return;
    }
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(state.session)); } catch (_) {}
  }

  function loadSavedSession() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch (_) {
      return null;
    }
  }

  function clearSession() {
    state.session = null;
    localStorage.removeItem(STORAGE_KEY);
    stopAllTimers();
    $("pending-sync-banner").classList.add("hidden");
  }

  function stopAllTimers() {
    clearInterval(state.lobbyPollTimer);
    clearInterval(state.lobbyTickTimer);
    clearInterval(state.quizTickTimer);
    clearTimeout(state.retryTimer);
    state.lobbyPollTimer = null;
    state.lobbyTickTimer = null;
    state.quizTickTimer = null;
    state.retryTimer = null;
  }

  function setupNetworkListeners() {
    const updateNet = () => {
      const offline = !navigator.onLine;
      $("offline-banner").classList.toggle("hidden", !offline);
      if (!offline && state.session && state.session.pending_submit) {
        submitQuizNow(state.session.auto_submitted);
      }
    };
    window.addEventListener("online", updateNet);
    window.addEventListener("offline", updateNet);
    updateNet();
  }

  // ==========================================================================
  // 3. INITIALIZATION, BRANDING & CLOUDFLARE TURNSTILE
  // ==========================================================================

  function initLogos() {
    const iitmUrl = safeImageUrl(CFG.IITM_LOGO_FILE);
    const cilUrl = safeImageUrl(CFG.CIL_LOGO_FILE);
    if (iitmUrl) {
      const img = $("hdr-logo-iitm");
      img.onload = () => {
        img.classList.remove("hidden");
        $("hdr-logo-fallback").classList.add("hidden");
      };
      img.onerror = () => img.classList.add("hidden");
      img.src = iitmUrl;
    }
    if (cilUrl) {
      const img2 = $("hdr-logo-cil");
      img2.onload = () => img2.classList.remove("hidden");
      img2.onerror = () => img2.classList.add("hidden");
      img2.src = cilUrl;
    }
    if (CFG.INSTITUTE_LABEL) {
      $("footer-text").textContent = CFG.INSTITUTE_LABEL;
    }
  }

  function initTurnstile() {
    if (!CFG.TURNSTILE_SITE_KEY || CFG.TURNSTILE_SITE_KEY.includes("YOUR_SITE_KEY")) {
      return;
    }
    const tryRender = () => {
      if (window.turnstile && $("turnstile-container")) {
        if (state.turnstileWidgetId !== null) return;
        state.turnstileWidgetId = window.turnstile.render("#turnstile-container", {
          sitekey: CFG.TURNSTILE_SITE_KEY,
          theme: "light",
          callback: (token) => { state.turnstileToken = token; },
          "expired-callback": () => { state.turnstileToken = ""; },
          "error-callback": () => { state.turnstileToken = ""; }
        });
      } else {
        setTimeout(tryRender, 250);
      }
    };
    tryRender();
  }

  function resetTurnstile() {
    state.turnstileToken = "";
    if (window.turnstile && state.turnstileWidgetId !== null) {
      try { window.turnstile.reset(state.turnstileWidgetId); } catch (_) {}
    }
  }

  function showScreen(name) {
    ["setup", "lobby", "quiz", "result"].forEach((s) => {
      $("screen-" + s).classList.toggle("hidden", s !== name);
    });
    const isQuiz = name === "quiz";
    $("hdr-quiz-hud").classList.toggle("hidden", !isQuiz);
    $("top-progress-wrap").classList.toggle("hidden", !isQuiz);
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  function applyFieldMode(fieldKey, mode) {
    const wrap = $("wrap-" + fieldKey);
    const badge = $("req-" + fieldKey);
    if (!wrap || !badge) return;
    if (mode === "HIDDEN") {
      wrap.classList.add("hidden");
      return;
    }
    wrap.classList.remove("hidden");
    if (mode === "MANDATORY") {
      badge.className = "req-star";
      badge.textContent = "*";
    } else {
      badge.className = "opt-tag";
      badge.textContent = "Optional";
    }
  }

  function renderPublicConfig(cfg) {
    state.publicConfig = cfg;

    // 1. Apply Live Maroon / CSE Deep Green Theme
    applyColorTheme(cfg.color_theme || "MAROON");

    // 2. Apply All 6 Dynamic Branding Variables (Sheet #1 Branding Tab / Admin Portal)
    const b = cfg.branding || {};
    const hdrTitle = b.header_title !== undefined ? b.header_title : (cfg.event_title || "IIT Madras | CIL-CSE");
    const hdrSub   = b.header_subtitle !== undefined ? b.header_subtitle : (cfg.event_subtitle || "");
    const eyebrow  = b.hero_eyebrow !== undefined ? b.hero_eyebrow : "⚡ IIT MADRAS × COAL INDIA LIMITED — CSE";
    const hTitle   = b.hero_title !== undefined ? b.hero_title : hdrTitle;
    const hSub     = b.hero_subtitle !== undefined ? b.hero_subtitle : hdrSub;
    const fText    = b.footer_text !== undefined ? b.footer_text : (CFG.INSTITUTE_LABEL || "");

    $("hdr-title").textContent = hdrTitle;
    document.title = hdrTitle || "IIT Madras | CIL-CSE Quiz";

    $("hdr-subtitle").textContent = hdrSub;
    $("hdr-subtitle").classList.toggle("hidden", !String(hdrSub).trim());

    $("hero-eyebrow").textContent = eyebrow;
    $("hero-eyebrow").classList.toggle("hidden", !String(eyebrow).trim());

    $("hero-title").textContent = hTitle;
    $("hero-subtitle").textContent = hSub;
    $("hero-subtitle").classList.toggle("hidden", !String(hSub).trim());

    $("footer-text").textContent = fText;
    $("app-footer").classList.toggle("hidden", !String(fText).trim());

    // 3. Quiz Meta Pills
    const mins = Math.round((cfg.total_time_seconds || 300) / 60);
    $("pill-qcount").textContent = "📝 " + (cfg.questions_per_round || 10) + " Questions";
    $("pill-time").textContent = "⏱️ " + mins + " Min Timer";

    let markTxt = "🎯 +" + cfg.points_correct + " Correct";
    if (Number(cfg.points_wrong) < 0) markTxt += " | " + cfg.points_wrong + " Wrong";
    $("pill-marks").textContent = markTxt;

    const modeLabels = {
      MANUAL_APPROVAL: "🪪 Volunteer Check-In",
      DYNAMIC_QR_PIN: "🔑 Live Stall PIN",
      BOTH: "🔐 PIN + Volunteer Check-In",
      OPEN: "⚡ Instant Entry"
    };
    $("pill-mode").textContent = modeLabels[cfg.access_mode] || "🔐 Verified Entry";

    $("paused-banner").classList.toggle("hidden", !cfg.quiz_paused);
    $("btn-start").disabled = Boolean(cfg.quiz_paused);

    // 4. Dynamic Mandatory / Optional / Hidden Visitor Fields
    const f = cfg.fields || {};
    applyFieldMode("name", f.name || "MANDATORY");
    applyFieldMode("affiliation", f.affiliation || "MANDATORY");
    applyFieldMode("phone", f.phone || "MANDATORY");
    applyFieldMode("email", f.email || "OPTIONAL");
    applyFieldMode("city", f.city || "OPTIONAL");

    // 5. Dynamic Stall PIN Box (+ auto-fill from ?pin=XXXX QR parameter)
    const needsPin = cfg.access_mode === "DYNAMIC_QR_PIN" || cfg.access_mode === "BOTH";
    $("wrap-pin").classList.toggle("hidden", !needsPin);
    if (needsPin) {
      const urlPin = new URLSearchParams(window.location.search).get("pin");
      if (urlPin && /^\d{4}$/.test(urlPin.trim())) {
        $("inp-pin").value = urlPin.trim();
      }
    }

    // 6. Audience Profile Cards (with tailored emojis & subtitles)
    const audGrid = $("audience-grid");
    audGrid.innerHTML = "";
    const audiences = cfg.active_audiences || [];
    if (state.selectedAudience && !audiences.includes(state.selectedAudience)) {
      state.selectedAudience = "";
    }
    audiences.forEach((aud) => {
      const meta = getAudienceMeta(aud);
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "choice-btn" + (state.selectedAudience === aud ? " selected" : "");
      btn.innerHTML =
        '<span class="choice-emoji">' + meta.emoji + "</span>" +
        '<span>' + escapeHtml(aud) + '<span class="choice-sub">' + escapeHtml(meta.sub) + "</span></span>";
      btn.addEventListener("click", () => {
        state.selectedAudience = aud;
        audGrid.querySelectorAll(".choice-btn").forEach((b) => b.classList.remove("selected"));
        btn.classList.add("selected");
      });
      audGrid.appendChild(btn);
    });

    // 7. Topic Cards
    const topGrid = $("topic-grid");
    topGrid.innerHTML = "";
    const topics = cfg.active_topics || [];
    if (state.selectedTopic && !topics.includes(state.selectedTopic)) {
      state.selectedTopic = "";
    }
    if (topics.length === 0) {
      topGrid.innerHTML = '<div style="color:var(--text-light); font-size:0.9rem;">No active topics available yet.</div>';
    } else {
      topics.forEach((topic) => {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "choice-btn" + (state.selectedTopic === topic ? " selected" : "");
        btn.innerHTML = '<span class="choice-emoji">📘</span><span>' + escapeHtml(topic) + "</span>";
        btn.addEventListener("click", () => {
          state.selectedTopic = topic;
          topGrid.querySelectorAll(".choice-btn").forEach((b) => b.classList.remove("selected"));
          btn.classList.add("selected");
        });
        topGrid.appendChild(btn);
      });
      if (topics.length === 1 && !state.selectedTopic) {
        state.selectedTopic = topics[0];
        topGrid.firstChild.classList.add("selected");
      }
    }
  }

  // ==========================================================================
  // 4. REGISTRATION & 4-MODE GATEKEEPER FLOW
  // ==========================================================================

  function showSetupError(msg) {
    const el = $("setup-error");
    if (!msg) {
      el.classList.add("hidden");
      el.textContent = "";
    } else {
      el.textContent = "⚠️ " + msg;
      el.classList.remove("hidden");
    }
  }

  async function handleStartSubmit(e) {
    e.preventDefault();
    showSetupError("");

    const cfg = state.publicConfig;
    if (!cfg) {
      showSetupError("Still loading quiz configuration. Please wait a second.");
      return;
    }
    if (cfg.quiz_paused) {
      showSetupError("The quiz is currently paused by the stall coordinator.");
      return;
    }

    const f = cfg.fields || {};
    const name = $("inp-name").value.trim();
    const affiliation = $("inp-affiliation").value.trim();
    const phone = $("inp-phone").value.trim();
    const email = $("inp-email").value.trim();
    const city = $("inp-city").value.trim();
    const stallPin = $("inp-pin").value.trim();
    const website = $("inp-website").value;

    if (f.name === "MANDATORY" && name.length < 2) return showSetupError("Please enter your full name.");
    if (f.affiliation === "MANDATORY" && affiliation.length < 2) return showSetupError("Please enter your institute or organization.");
    if (f.phone === "MANDATORY" && phone.length < 7) return showSetupError("Please enter a valid mobile number.");
    if (f.email === "MANDATORY" && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return showSetupError("Please enter a valid email address.");
    if (f.city === "MANDATORY" && city.length < 2) return showSetupError("Please enter your city / location.");

    const needsPin = cfg.access_mode === "DYNAMIC_QR_PIN" || cfg.access_mode === "BOTH";
    if (needsPin && !/^\d{4}$/.test(stallPin)) {
      return showSetupError("Please enter the live 4-digit Stall PIN shown on the stall screen.");
    }
    if (!state.selectedAudience) return showSetupError("Please select your Audience Profile.");
    if (!state.selectedTopic) return showSetupError("Please select a Quiz Topic.");
    if (!state.turnstileToken) return showSetupError("Security verification is still loading. Please wait 2 seconds and click Start again.");

    const btn = $("btn-start");
    btn.disabled = true;
    btn.textContent = "⏳ Verifying & Preparing Quiz...";

    try {
      const res = await callEdgeFunction("register-session", {
        name,
        affiliation,
        phone,
        email,
        city,
        audience: state.selectedAudience,
        topic: state.selectedTopic,
        stall_pin: stallPin,
        website,
        turnstile_token: state.turnstileToken
      });

      if (res.status === "APPROVED") {
        startApprovedQuizSession({
          session_id: res.session_id,
          session_secret: res.session_secret,
          token_display: res.token_display,
          name: name || "Visitor",
          topic: state.selectedTopic,
          audience: state.selectedAudience,
          questions: res.questions || [],
          total_time_seconds: res.total_time_seconds || cfg.total_time_seconds,
          quiz_seconds_remaining: res.quiz_seconds_remaining || cfg.total_time_seconds
        });
      } else {
        enterWaitingLobby({
          session_id: res.session_id,
          session_secret: res.session_secret,
          token_display: res.token_display,
          name: name || "Visitor",
          topic: state.selectedTopic,
          audience: state.selectedAudience,
          lobby_seconds_remaining: res.lobby_seconds_remaining || cfg.lobby_timeout_seconds || 120,
          lobby_total_seconds: cfg.lobby_timeout_seconds || 120
        });
      }
    } catch (err) {
      showSetupError(err.message || "Could not start quiz. Please retry.");
      resetTurnstile();
    } finally {
      btn.disabled = false;
      btn.textContent = "🚀 Start Challenge";
    }
  }

  // ==========================================================================
  // 5. WAITING APPROVAL LOBBY (4-SECOND LIGHTWEIGHT POLLING)
  // ==========================================================================

  function enterWaitingLobby(info) {
    stopAllTimers();
    state.session = {
      session_id: info.session_id,
      session_secret: info.session_secret,
      status: "PENDING",
      token_display: info.token_display,
      name: info.name,
      topic: info.topic,
      audience: info.audience,
      lobby_total_seconds: info.lobby_total_seconds || 120,
      lobby_deadline_ms: Date.now() + (info.lobby_seconds_remaining * 1000)
    };
    saveSession();
    resumeWaitingLobbyUI();
  }

  function resumeWaitingLobbyUI() {
    showScreen("lobby");
    const s = state.session;
    $("lobby-token").textContent = s.token_display || "#---";
    $("lobby-name-topic").textContent = s.name + "  •  " + s.audience + "  •  " + s.topic;
    $("lobby-waiting-box").classList.remove("hidden");
    $("lobby-rejected-box").classList.add("hidden");

    const updateBar = () => {
      const leftSec = Math.max(0, Math.ceil((s.lobby_deadline_ms - Date.now()) / 1000));
      $("lobby-countdown-text").textContent = formatMMSS(leftSec);
      const pct = Math.min(100, (leftSec / (s.lobby_total_seconds || 120)) * 100);
      $("lobby-progress-fill").style.width = pct + "%";
      if (leftSec <= 0) pollLobbyStatus();
    };
    updateBar();
    state.lobbyTickTimer = setInterval(updateBar, 500);
    state.lobbyPollTimer = setInterval(pollLobbyStatus, 4000);
  }

  async function pollLobbyStatus() {
    if (!state.session || state.session.status !== "PENDING") return;
    try {
      const res = await callRpc("check_session_status", {
        p_session_id: state.session.session_id,
        p_session_secret: state.session.session_secret
      });

      if (res.status === "APPROVED") {
        stopAllTimers();
        startApprovedQuizSession({
          session_id: state.session.session_id,
          session_secret: state.session.session_secret,
          token_display: res.token_display || state.session.token_display,
          name: res.name || state.session.name,
          topic: res.topic || state.session.topic,
          audience: res.audience || state.session.audience,
          questions: res.questions || [],
          total_time_seconds: res.total_time_seconds || 300,
          quiz_seconds_remaining: res.quiz_seconds_remaining || 300
        });
      } else if (res.status === "REJECTED" || res.status === "EXPIRED") {
        stopAllTimers();
        $("lobby-waiting-box").classList.add("hidden");
        $("lobby-rejected-box").classList.remove("hidden");
        $("lobby-rejected-title").textContent =
          res.status === "REJECTED" ? "Entry Request Not Approved" : "Entry Request Timed Out";
        $("lobby-rejected-desc").textContent =
          res.status === "REJECTED"
            ? "The stall coordinator declined this request. Please speak with the desk volunteer."
            : "Your check-in window expired. Please approach the stall desk and tap Try Again.";
        localStorage.removeItem(STORAGE_KEY);
      } else if (res.status === "PENDING" && typeof res.lobby_seconds_remaining === "number") {
        state.session.lobby_deadline_ms = Date.now() + (res.lobby_seconds_remaining * 1000);
        saveSession();
      }
    } catch (_) {}
  }

  // ==========================================================================
  // 6. ACTIVE QUIZ ENGINE (PALETTE, IMAGE SPLIT, SERVER-ANCHORED TIMER)
  // ==========================================================================

  function preloadQuestionImages(questions) {
    (questions || []).forEach((q) => {
      const url = safeImageUrl(q.image_filename);
      if (url) {
        const img = new Image();
        img.src = url;
      }
    });
  }

  function startApprovedQuizSession(info) {
    stopAllTimers();
    state.session = {
      session_id: info.session_id,
      session_secret: info.session_secret,
      status: "APPROVED",
      token_display: info.token_display,
      name: info.name,
      topic: info.topic,
      audience: info.audience,
      questions: info.questions || [],
      answers: {},
      marked: {},
      current_index: 0,
      total_time_seconds: info.total_time_seconds || 300,
      deadline_ms: Date.now() + (info.quiz_seconds_remaining * 1000),
      pending_submit: false,
      auto_submitted: false
    };
    saveSession();
    preloadQuestionImages(state.session.questions);
    enterActiveQuizUI();
  }

  function enterActiveQuizUI() {
    showScreen("quiz");
    const s = state.session;
    $("hud-topic").textContent = "📘 " + s.topic;
    renderCurrentQuestion();
    renderPalette();
    startQuizCountdown();
  }

  function startQuizCountdown() {
    clearInterval(state.quizTickTimer);
    const tick = () => {
      if (!state.session || state.session.status !== "APPROVED") return;
      const leftSec = Math.max(0, Math.ceil((state.session.deadline_ms - Date.now()) / 1000));
      const el = $("hud-timer");
      el.textContent = "⏱️ " + formatMMSS(leftSec);
      el.classList.toggle("timer-warn", leftSec <= 60 && leftSec > 30);
      el.classList.toggle("timer-danger", leftSec <= 30);

      if (leftSec <= 0 && !state.submitting) {
        clearInterval(state.quizTickTimer);
        closeModals();
        submitQuizNow(true);
      }
    };
    tick();
    state.quizTickTimer = setInterval(tick, 500);
  }

  function getStatsCounts() {
    const s = state.session;
    const total = s.questions.length;
    let attempted = 0;
    let marked = 0;
    s.questions.forEach((q) => {
      if (s.answers[q.question_id]) attempted++;
      if (s.marked[q.question_id]) marked++;
    });
    return { total, attempted, pending: total - attempted, marked };
  }

  function renderCurrentQuestion() {
    const s = state.session;
    const q = s.questions[s.current_index];
    if (!q) return;

    const total = s.questions.length;
    const numStr = String(s.current_index + 1).padStart(2, "0") + " / " + String(total).padStart(2, "0");
    const counts = getStatsCounts();

    $("hud-qnum").textContent = "Q " + (s.current_index + 1) + " / " + total;
    $("hud-attempted").textContent = counts.attempted;
    $("hud-pending").textContent = counts.pending;
    $("top-progress-bar").style.width = ((counts.attempted / Math.max(1, total)) * 100) + "%";

    $("q-badge-type").textContent = q.question_type || "Multiple Choice";
    $("q-badge-num").textContent = "Question " + numStr;
    const isMarked = Boolean(s.marked[q.question_id]);
    $("q-marked-badge").classList.toggle("hidden", !isMarked);
    $("btn-mark").classList.toggle("btn-mark-active", isMarked);
    $("btn-mark").textContent = isMarked ? "🚩 Marked" : "🚩 Mark";

    $("q-text").textContent = q.question_text;

    const imgUrl = safeImageUrl(q.image_filename);
    const workspace = $("quiz-workspace");
    const imgPanel = $("quiz-image-panel");
    const imgEl = $("quiz-image");

    if (imgUrl) {
      imgEl.onload = () => {
        workspace.classList.add("has-image");
        imgPanel.classList.remove("hidden");
      };
      imgEl.onerror = () => {
        workspace.classList.remove("has-image");
        imgPanel.classList.add("hidden");
      };
      imgEl.src = imgUrl;
    } else {
      workspace.classList.remove("has-image");
      imgPanel.classList.add("hidden");
      imgEl.removeAttribute("src");
    }

    const opts = Array.isArray(q.options) ? q.options : [];
    const maxLen = opts.reduce((m, o) => Math.max(m, String(o).length), 0);
    const optWrap = $("q-options");
    optWrap.innerHTML = "";
    optWrap.classList.toggle("grid-2col", opts.length === 4 && maxLen <= 42);

    const selectedVal = s.answers[q.question_id] || "";
    opts.forEach((optText, idx) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "option-pill" + (selectedVal === optText ? " selected" : "");
      btn.innerHTML =
        '<span class="option-letter">' + (LETTERS[idx] || (idx + 1)) + "</span>" +
        "<span>" + escapeHtml(optText) + "</span>";
      btn.addEventListener("click", () => {
        s.answers[q.question_id] = optText;
        saveSession();
        renderCurrentQuestion();
        renderPalette();
      });
      optWrap.appendChild(btn);
    });

    $("btn-prev").disabled = s.current_index === 0;
    $("btn-clear").disabled = !selectedVal;
    const isLast = s.current_index === total - 1;
    $("btn-next").classList.toggle("hidden", isLast);
    $("btn-submit-quiz").classList.toggle("hidden", !isLast);
  }

  function renderPalette() {
    const s = state.session;
    const counts = getStatsCounts();
    $("pal-stat-att").textContent = counts.attempted;
    $("pal-stat-pend").textContent = counts.pending;
    $("pal-stat-mark").textContent = counts.marked;

    const grid = $("palette-grid");
    grid.innerHTML = "";
    s.questions.forEach((q, idx) => {
      const btn = document.createElement("button");
      btn.type = "button";
      let cls = "pal-num";
      if (s.answers[q.question_id]) cls += " answered";
      if (s.marked[q.question_id]) cls += " marked";
      if (idx === s.current_index) cls += " current";
      btn.className = cls;
      btn.textContent = String(idx + 1);
      btn.addEventListener("click", () => {
        s.current_index = idx;
        saveSession();
        renderCurrentQuestion();
        renderPalette();
        toggleMobilePalette(false);
      });
      grid.appendChild(btn);
    });
  }

  function toggleMobilePalette(open) {
    $("palette-drawer").classList.toggle("mobile-open", open);
    $("palette-overlay").classList.toggle("mobile-open", open);
  }

  function closeModals() {
    $("submit-modal").classList.add("hidden");
    $("lightbox-modal").classList.add("hidden");
    toggleMobilePalette(false);
  }

  // ==========================================================================
  // 7. SERVER-SIDE GRADING, AUTO-RETRY SAFETY NET & v2 RESULT SCREEN
  // ==========================================================================

  function openSubmitConfirm() {
    const counts = getStatsCounts();
    let msg = "You have attempted " + counts.attempted + " out of " + counts.total + " questions.";
    if (counts.pending > 0) msg += " " + counts.pending + " unanswered question(s) will be marked as Unattempted.";
    if (counts.marked > 0) msg += " (" + counts.marked + " marked for review.)";
    $("submit-modal-summary").textContent = msg;
    $("submit-modal").classList.remove("hidden");
  }

  async function submitQuizNow(isAutoSubmitted, retryDelayMs = 3000) {
    if (!state.session || state.submitting) return;
    state.submitting = true;
    state.session.pending_submit = true;
    state.session.auto_submitted = Boolean(isAutoSubmitted);
    saveSession();

    const confirmBtn = $("btn-confirm-submit");
    confirmBtn.disabled = true;
    confirmBtn.textContent = "⏳ Grading...";

    try {
      const res = await callRpc("submit_quiz", {
        p_session_id: state.session.session_id,
        p_session_secret: state.session.session_secret,
        p_answers: state.session.answers || {},
        p_auto_submitted: Boolean(isAutoSubmitted)
      });

      if (res.error) throw new Error(res.error);

      stopAllTimers();
      closeModals();
      $("pending-sync-banner").classList.add("hidden");
      localStorage.removeItem(STORAGE_KEY);
      state.session = null;
      renderResultScreen(res);
    } catch (_) {
      $("pending-sync-banner").classList.remove("hidden");
      closeModals();
      const nextDelay = Math.min(20000, Math.round(retryDelayMs * 1.5));
      clearTimeout(state.retryTimer);
      state.retryTimer = setTimeout(() => {
        state.submitting = false;
        submitQuizNow(isAutoSubmitted, nextDelay);
      }, retryDelayMs);
    } finally {
      state.submitting = false;
      confirmBtn.disabled = false;
      confirmBtn.textContent = "Submit Now";
    }
  }

  function renderResultScreen(res) {
    showScreen("result");
    state.lastResultAudience = res.audience || "";

    $("res-greeting").textContent = "Mission Complete, " + (res.name || "Visitor") + "!";
    $("res-auto-badge").classList.toggle("hidden", !res.auto_submitted);

    const roundPill = $("res-round-pill");
    if (res.round_label) {
      roundPill.textContent = "🏆 " + res.round_label;
      roundPill.classList.remove("hidden");
    } else {
      roundPill.classList.add("hidden");
    }

    $("res-rank-badge").textContent = "🏆 " + (res.rank_title || "Participant");

    // v2 Category-Specific Rank (only if <= cutoff) + Style P-A Milestone Percentile
    const standingBanner = $("res-standing-banner");
    const rankChip = $("res-standing-rank");
    const pctChip = $("res-standing-pct");
    const catLbl = $("res-standing-cat");

    if (res.percentile_label) {
      standingBanner.classList.remove("hidden");
      if (res.show_exact_rank && res.category_rank) {
        rankChip.textContent = "🏅 Rank #" + res.category_rank;
        rankChip.classList.remove("hidden");
      } else {
        rankChip.classList.add("hidden");
      }
      pctChip.textContent = "🌟 " + res.percentile_label;
      catLbl.textContent =
        "Category Standing: " + (res.audience || "Your Category") +
        (res.category_total ? " (" + res.category_total + " participant" + (res.category_total === 1 ? "" : "s") + ")" : "");
    } else {
      standingBanner.classList.add("hidden");
    }

    $("res-score").textContent = res.score;
    $("res-max-score").textContent = "Score (Max " + (res.max_score ?? res.total_questions) + ")";
    $("res-correct").textContent = res.correct_count;
    $("res-wrong").textContent = res.wrong_count;
    $("res-unattempted").textContent = res.unattempted_count;
    $("res-time").textContent = formatMMSS(res.time_taken_sec || 0);

    // Category-Only Participant Leaderboard (Toggled via Settings YES/NO)
    const lbSec = $("res-leaderboard-section");
    if (res.show_leaderboard) {
      lbSec.classList.remove("hidden");
      $("res-lb-title").textContent =
        "🏆 Live Top Leaderboard — " + (res.audience || "Your Category");
      renderLeaderboardRows(res.leaderboard || []);
    } else {
      lbSec.classList.add("hidden");
    }

    // Full Post-Submission Review + Correct Answers + Fun Facts
    const revSec = $("res-review-section");
    const revList = $("res-review-list");
    revList.innerHTML = "";

    if (res.show_review && Array.isArray(res.review) && res.review.length > 0) {
      revSec.classList.remove("hidden");
      res.review.forEach((item, idx) => {
        const statusKey = String(item.result || "UNATTEMPTED").toLowerCase();
        const statusText =
          statusKey === "correct" ? "✅ Correct" :
          statusKey === "wrong" ? "❌ Incorrect" : "⏳ Unanswered";

        const div = document.createElement("div");
        div.className = "review-item " + statusKey;
        div.innerHTML =
          '<span class="review-status ' + statusKey + '">Q' + (idx + 1) + " • " + statusText + "</span>" +
          '<div class="review-q">' + escapeHtml(item.question_text) + "</div>" +
          '<div class="review-ans-row"><strong>Your Answer:</strong> ' +
            (item.selected_answer ? escapeHtml(item.selected_answer) : "<em>Not attempted</em>") +
          "</div>" +
          '<div class="review-ans-row" style="color:var(--green);"><strong>Correct Answer:</strong> ' +
            escapeHtml(item.correct_answer) +
          "</div>" +
          (item.fun_fact
            ? '<div class="fun-fact-box"><strong>💡 Fun Fact &amp; Discussion:</strong> ' + escapeHtml(item.fun_fact) + "</div>"
            : "");
        revList.appendChild(div);
      });
    } else {
      revSec.classList.add("hidden");
    }
  }

  function renderLeaderboardRows(entries) {
    const tbody = $("res-lb-body");
    tbody.innerHTML = "";
    if (!entries || entries.length === 0) {
      tbody.innerHTML = '<tr><td colspan="6" style="text-align:center; color:var(--text-light);">No completed entries yet in this category.</td></tr>';
      return;
    }
    const medals = { 1: "🥇", 2: "🥈", 3: "🥉" };
    entries.forEach((e) => {
      const tr = document.createElement("tr");
      const loc = [e.affiliation, e.city].filter(Boolean).join(", ");
      tr.innerHTML =
        "<td><strong>" + (medals[e.rank] || ("#" + e.rank)) + "</strong></td>" +
        "<td><strong>" + escapeHtml(e.name) + "</strong></td>" +
        "<td>" + escapeHtml(loc || "—") + "</td>" +
        "<td>" + escapeHtml(e.topic) + "</td>" +
        "<td><strong>" + escapeHtml(e.score) + "</strong> <small style='color:var(--text-light);'>(" + e.correct_count + "/" + e.total_questions + ")</small></td>" +
        "<td>" + formatMMSS(e.time_taken_sec || 0) + "</td>";
      tbody.appendChild(tr);
    });
  }

  // ==========================================================================
  // 8. EVENT BINDINGS & BOOTSTRAP
  // ==========================================================================

  function bindEvents() {
    $("setup-form").addEventListener("submit", handleStartSubmit);

    $("btn-lobby-retry").addEventListener("click", () => {
      clearSession();
      resetTurnstile();
      showScreen("setup");
    });

    $("btn-prev").addEventListener("click", () => {
      if (state.session && state.session.current_index > 0) {
        state.session.current_index--;
        saveSession();
        renderCurrentQuestion();
        renderPalette();
      }
    });

    $("btn-next").addEventListener("click", () => {
      if (state.session && state.session.current_index < state.session.questions.length - 1) {
        state.session.current_index++;
        saveSession();
        renderCurrentQuestion();
        renderPalette();
      }
    });

    $("btn-clear").addEventListener("click", () => {
      if (!state.session) return;
      const q = state.session.questions[state.session.current_index];
      if (q) {
        delete state.session.answers[q.question_id];
        saveSession();
        renderCurrentQuestion();
        renderPalette();
      }
    });

    $("btn-mark").addEventListener("click", () => {
      if (!state.session) return;
      const q = state.session.questions[state.session.current_index];
      if (q) {
        if (state.session.marked[q.question_id]) {
          delete state.session.marked[q.question_id];
        } else {
          state.session.marked[q.question_id] = true;
        }
        saveSession();
        renderCurrentQuestion();
        renderPalette();
      }
    });

    $("btn-submit-quiz").addEventListener("click", openSubmitConfirm);
    $("btn-palette-submit").addEventListener("click", () => {
      toggleMobilePalette(false);
      openSubmitConfirm();
    });
    $("btn-cancel-submit").addEventListener("click", closeModals);
    $("btn-confirm-submit").addEventListener("click", () => submitQuizNow(false));

    $("btn-open-palette").addEventListener("click", () => toggleMobilePalette(true));
    $("btn-close-pal").addEventListener("click", () => toggleMobilePalette(false));
    $("palette-overlay").addEventListener("click", () => toggleMobilePalette(false));

    const openZoom = () => {
      const src = $("quiz-image").src;
      if (!src) return;
      $("lightbox-img").src = src;
      $("lightbox-modal").classList.remove("hidden");
    };
    $("quiz-image").addEventListener("click", openZoom);
    $("btn-zoom-img").addEventListener("click", openZoom);
    $("btn-close-lightbox").addEventListener("click", closeModals);
    $("lightbox-modal").addEventListener("click", (e) => {
      if (e.target === $("lightbox-modal")) closeModals();
    });

    $("btn-retry-sync").addEventListener("click", () => {
      if (state.session && state.session.pending_submit) {
        submitQuizNow(state.session.auto_submitted);
      }
    });

    $("btn-refresh-lb").addEventListener("click", async () => {
      try {
        const res = await callRpc("get_public_leaderboard", {
          p_audience: state.lastResultAudience || null
        });
        if (res.visible) renderLeaderboardRows(res.entries || []);
      } catch (_) {}
    });

    $("btn-new-quiz").addEventListener("click", async () => {
      clearSession();
      resetTurnstile();
      showScreen("setup");
      try {
        const cfg = await callRpc("get_public_config", {});
        renderPublicConfig(cfg);
      } catch (_) {}
    });
  }

  async function bootstrap() {
    initLogos();
    bindEvents();
    setupNetworkListeners();
    initTurnstile();

    try {
      const cfg = await callRpc("get_public_config", {});
      renderPublicConfig(cfg);
    } catch (_) {
      showSetupError("Could not reach the quiz server. Check config.js and your internet connection.");
    }

    const saved = loadSavedSession();
    if (saved && saved.session_id && saved.session_secret) {
      state.session = saved;
      if (saved.pending_submit) {
        $("pending-sync-banner").classList.remove("hidden");
        submitQuizNow(saved.auto_submitted);
      } else if (saved.status === "APPROVED" && Array.isArray(saved.questions) && saved.questions.length > 0) {
        enterActiveQuizUI();
      } else if (saved.status === "PENDING") {
        resumeWaitingLobbyUI();
        pollLobbyStatus();
      } else {
        clearSession();
      }
    }
  }

  document.addEventListener("DOMContentLoaded", bootstrap);
})();