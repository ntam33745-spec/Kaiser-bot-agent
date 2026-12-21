/*
 * KAISER Bot Studio — Unified Render Web Control Panel
 * - Same-origin REST API (no external backend URL needed)
 * - First-run admin password setup or login (session token cached on this device so it stays signed in)
 * - Quick Setup: paste Telegram Bot Token + Gemini API Key list + System Prompt -> Save & Activate
 * - Live management: Telegram webhook, 3 Gemini models + HTTP 503 auto-failover, 100 API keys,
 *   System Prompt versioning, 6 Sub-Agents, 10 Skills, Runtimes, Memory & Tasks.
 * - Strictly renders dynamic text with createElement + textContent.
 */
(() => {
  const DEFAULT_PROMPT = [
    "You are Kaiser, an autonomous engineering AI Agent.",
    "",
    "Your purpose is to understand, plan, execute, verify and complete complex technical tasks.",
    "You operate through a modular Agent Harness with access to approved tools, skills, sub-agents, memory and execution runtimes.",
    "You must inspect existing work before replacing it, preserve existing architecture, and never claim an operation succeeded without verification.",
    "You must save task progress, recover unfinished work, and distinguish verified results from assumptions.",
  ].join("\n");

  // Cached login: this device stays signed in until the (signed) token expires or the user logs out.
  const SESSION_KEY = "kaiser.session.v1";
  function saveSession(token, expiresAt) {
    try { localStorage.setItem(SESSION_KEY, JSON.stringify({ token, expiresAt })); } catch { /* storage may be blocked */ }
  }
  function loadSession() {
    try {
      const v = JSON.parse(localStorage.getItem(SESSION_KEY) || "null");
      if (v && typeof v.token === "string" && (!v.expiresAt || Date.parse(v.expiresAt) > Date.now())) return v;
    } catch { /* ignore */ }
    return null;
  }
  function clearSession() {
    try { localStorage.removeItem(SESSION_KEY); } catch { /* ignore */ }
  }

  const state = {
    googleEnabled: false,
    googleClientId: "",
    token: "",
    page: "setup",
    authMode: "needs-claim",
    persistenceMode: "in-memory-ephemeral",
    ephemeralMasterKey: false,
    renderExternalUrl: "",
    lastQuickResult: null,
  };

  const els = {
    authGate: document.getElementById("authGate"),
    authTitle: document.getElementById("authTitle"),
    authSubtitle: document.getElementById("authSubtitle"),
    authForm: document.getElementById("authForm"),
    authPassword: document.getElementById("authPassword"),
    authSubmitBtn: document.getElementById("authSubmitBtn"),
    authError: document.getElementById("authError"),
    googleSignIn: document.getElementById("googleSignIn"),
    authDivider: document.getElementById("authDivider"),
    appShell: document.getElementById("appShell"),
    navList: document.getElementById("navList"),
    logoutBtn: document.getElementById("logoutBtn"),
    pageTitle: document.getElementById("pageTitle"),
    pageSubtitle: document.getElementById("pageSubtitle"),
    persistenceBadge: document.getElementById("persistenceBadge"),
    connDot: document.getElementById("connDot"),
    connLabel: document.getElementById("connLabel"),
    warnBanner: document.getElementById("warnBanner"),
    toast: document.getElementById("toast"),
    contentArea: document.getElementById("contentArea"),
  };

  function el(tag, attrs = {}, children = []) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === "class") node.className = v;
      else if (k === "text") node.textContent = String(v);
      else if (k === "checked") node.checked = Boolean(v);
      else if (k === "value") node.value = String(v);
      else if (k.startsWith("on") && typeof v === "function") {
        node.addEventListener(k.slice(2).toLowerCase(), v);
      } else if (v !== undefined && v !== null) {
        node.setAttribute(k, String(v));
      }
    }
    for (const child of children) {
      if (child !== null && child !== undefined && child !== false) {
        node.appendChild(typeof child === "string" ? document.createTextNode(child) : child);
      }
    }
    return node;
  }

  // List of API key inputs: one input = one key, "+" adds another input.
  function createKeyListInput(initialRows = 1) {
    const list = el("div", { class: "key-list" });
    const rows = [];

    function addRow(value = "") {
      const input = el("input", {
        type: "password",
        class: "key-input",
        placeholder: "Dán 1 API Key",
        autocomplete: "off",
        spellcheck: "false",
      });
      input.value = value;
      const toggle = el("button", { class: "btn secondary key-btn", type: "button", text: "Hiện", title: "Hiện/ẩn key" });
      toggle.addEventListener("click", () => {
        const show = input.type === "password";
        input.type = show ? "text" : "password";
        toggle.textContent = show ? "Ẩn" : "Hiện";
      });
      const remove = el("button", { class: "btn secondary key-btn", type: "button", text: "×", title: "Xóa ô này" });
      const row = el("div", { class: "key-row" }, [input, toggle, remove]);
      remove.addEventListener("click", () => {
        if (rows.length <= 1) {
          input.value = "";
          return;
        }
        rows.splice(rows.indexOf(row), 1);
        row.remove();
      });
      // Pasting several keys at once (one per line or comma separated) spreads them over several inputs
      input.addEventListener("paste", (ev) => {
        const text = (ev.clipboardData || window.clipboardData)?.getData("text") ?? "";
        const parts = text.split(/[\r\n,;]+/).map((p) => p.trim()).filter(Boolean);
        if (parts.length > 1) {
          ev.preventDefault();
          input.value = parts[0];
          for (const extra of parts.slice(1)) addRow(extra);
        }
      });
      row.inputEl = input;
      rows.push(row);
      list.appendChild(row);
      return row;
    }

    for (let i = 0; i < initialRows; i += 1) addRow();

    const counter = el("span", { class: "key-count", text: "1/100" });
    const addBtn = el("button", {
      class: "btn secondary key-add-plus",
      type: "button",
      text: "+",
      title: "Thêm ô nhập API Key",
      "aria-label": "Thêm ô nhập API Key",
      onclick: () => {
        if (rows.length >= 100) {
          showToast("Tối đa 100 API key.");
          return;
        }
        addRow().inputEl.focus();
      },
    });
    const addRowEl = el("div", { class: "key-add-row" }, [addBtn, counter]);
    const refresh = () => {
      counter.textContent = `${rows.length}/100`;
      addBtn.disabled = rows.length >= 100;
    };
    new MutationObserver(refresh).observe(list, { childList: true });
    refresh();

    const node = el("div", { class: "key-list-wrap" }, [list, addRowEl]);
    return {
      node,
      getValue() {
        const seen = new Set();
        const out = [];
        for (const r of rows) {
          const v = r.inputEl.value.trim();
          if (v && !seen.has(v)) {
            seen.add(v);
            out.push(v);
          }
        }
        return out.join("\n");
      },
      clear() {
        while (rows.length > 1) rows.pop().remove();
        rows[0].inputEl.value = "";
      },
    };
  }

  function showToast(message) {
    els.toast.textContent = message;
    els.toast.classList.remove("hidden");
    setTimeout(() => els.toast.classList.add("hidden"), 3800);
  }

  function clearContent() {
    while (els.contentArea.firstChild) els.contentArea.removeChild(els.contentArea.firstChild);
  }

  const HEALTH_VI = {
    healthy: "khỏe",
    degraded: "suy giảm",
    cooldown: "đang chờ (cooldown)",
    invalid: "không hợp lệ",
    disabled: "đã tắt",
  };
  const viHealth = (h) => HEALTH_VI[String(h).toLowerCase()] || String(h);

  function badgeClass(val) {
    const s = String(val).toLowerCase();
    if (["healthy", "completed", "ready", "enabled", "on", "ok", "true", "postgresql"].includes(s)) return "badge ok";
    if (["cooldown", "paused", "partially_completed", "degraded", "planning", "running"].includes(s)) return "badge warn";
    if (["invalid", "failed", "disabled", "off", "error", "false"].includes(s)) return "badge err";
    return "badge purple";
  }

  async function api(path, options = {}) {
    const headers = {
      "Content-Type": "application/json",
      ...(state.token ? { Authorization: `Bearer ${state.token}` } : {}),
      ...(options.headers || {}),
    };
    const res = await fetch(path, { ...options, headers });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401 && path !== "/api/auth/login" && path !== "/api/auth/claim" && path !== "/api/auth/google") {
      state.token = "";
      clearSession();
      showAuthScreen();
    }
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  }

  const PAGE_META = {
    setup: [
      "Cấu Hình Nhanh Bot",
      "Dán Bot Token, danh sách Gemini API Key và System Prompt — bấm Lưu & Kích Hoạt để bot hoạt động ngay.",
    ],
    telegram: [
      "Bot Telegram",
      "Kiểm tra kết nối @bot, trạng thái webhook HTTPS và gửi tin nhắn test.",
    ],
    overview: ["Tổng Quan", "Trạng thái Agent, model mặc định, sức khoẻ API Key Pool và sự kiện chuyển đổi 503."],
    models: ["Model Manager", "Cấu hình độc lập Gemini Helium, Neon, Carbon và Argon (tự đổi khi 503)."],
    keys: ["API Key Pool (100)", "Quản lý tối đa 100 Gemini API key mã hóa AES-256-GCM và xoay vòng theo quota."],
    agents: ["Sub-Agents (6)", "Xem quyền hạn và bật/tắt 6 agent chuyên biệt."],
    runtimes: ["Runtimes & GitHub Actions", "Danh sách tool allowlist và dispatch workflow GitHub Actions."],
    skills: ["Skills (10)", "Bật/tắt các skill tải theo ngữ cảnh (lazy loading)."],
    prompt: ["System Prompt", "Chỉnh sửa, lưu phiên bản và khôi phục System Prompt cho Agent."],
    memory: ["Memory & Recovery", "Theo dõi bộ nhớ ngắn/dài hạn và tác vụ có thể tiếp tục."],
    tasks: ["Task Center", "Tạo, chạy, tạm dừng, tiếp tục hoặc hủy tác vụ."],
  };

  function showAuthScreen() {
    els.appShell.classList.add("hidden");
    els.authGate.classList.remove("hidden");
    els.connDot.classList.remove("online");
    els.connLabel.textContent = "Chưa đăng nhập";
    els.authPassword.value = "";
    els.authError.classList.add("hidden");
    setupGoogleButton();

    if (state.authMode === "needs-claim") {
      els.authTitle.textContent = "Thiết lập mật khẩu quản trị (lần đầu)";
      els.authSubtitle.textContent =
        "Tạo mật khẩu quản trị tối thiểu 8 ký tự để bảo vệ Bot Token và API Key của bạn.";
      els.authPassword.placeholder = "Tạo mật khẩu mới (tối thiểu 8 ký tự)";
      els.authSubmitBtn.textContent = "Tạo mật khẩu & Bắt đầu";
    } else if (state.authMode === "env-token") {
      els.authTitle.textContent = "Đăng nhập bằng Admin Token";
      els.authSubtitle.textContent = "Server đã cấu hình KAISER_ADMIN_TOKEN trong biến môi trường Render.";
      els.authPassword.placeholder = "Nhập KAISER_ADMIN_TOKEN";
      els.authSubmitBtn.textContent = "Đăng nhập";
    } else {
      els.authTitle.textContent = "Đăng nhập KAISER";
      els.authSubtitle.textContent = "Nhập mật khẩu quản trị đã tạo để quản lý Bot và API Key.";
      els.authPassword.placeholder = "Mật khẩu quản trị";
      els.authSubmitBtn.textContent = "Đăng nhập";
    }
  }

  let googleScriptRequested = false;
  function setupGoogleButton() {
    const on = state.googleEnabled && state.googleClientId;
    els.googleSignIn.classList.toggle("hidden", !on);
    els.authDivider.classList.toggle("hidden", !on);
    if (!on) return;
    const render = () => {
      if (!window.google?.accounts?.id) return;
      window.google.accounts.id.initialize({
        client_id: state.googleClientId,
        callback: async (resp) => {
          els.authError.classList.add("hidden");
          try {
            const res = await api("/api/auth/google", { method: "POST", body: JSON.stringify({ credential: resp.credential }) });
            state.token = res.token;
            saveSession(res.token, res.expiresAt);
            showAppShell();
            navigate("setup");
          } catch (err) {
            els.authError.textContent = err.message;
            els.authError.classList.remove("hidden");
          }
        },
      });
      els.googleSignIn.textContent = "";
      window.google.accounts.id.renderButton(els.googleSignIn, {
        theme: "filled_black", size: "large", shape: "pill", text: "signin_with", width: 280,
      });
    };
    if (window.google?.accounts?.id) { render(); return; }
    if (googleScriptRequested) return;
    googleScriptRequested = true;
    const sc = document.createElement("script");
    sc.src = "https://accounts.google.com/gsi/client";
    sc.async = true;
    sc.onload = render;
    sc.onerror = () => { els.googleSignIn.textContent = "Không tải được Google Sign-In."; };
    document.head.appendChild(sc);
  }

  function showAppShell() {
    els.authGate.classList.add("hidden");
    els.appShell.classList.remove("hidden");
    els.connDot.classList.add("online");
    els.connLabel.textContent = "Đã kết nối server";
    els.persistenceBadge.textContent =
      state.persistenceMode === "postgresql" ? "PostgreSQL (bền vững)" : "RAM tạm thời";
    els.persistenceBadge.className = badgeClass(state.persistenceMode === "postgresql" ? "postgresql" : "cooldown");

    const warnings = [];
    if (state.persistenceMode !== "postgresql") {
      warnings.push("Chưa gắn DATABASE_URL (PostgreSQL): dữ liệu sẽ mất khi server khởi động lại.");
    }
    if (state.ephemeralMasterKey) {
      warnings.push("Chưa đặt KAISER_MASTER_ENCRYPTION_KEY: khóa mã hóa sẽ tạo mới sau mỗi lần restart.");
    }
    if (warnings.length > 0) {
      els.warnBanner.textContent = warnings.join(" ");
      els.warnBanner.classList.remove("hidden");
    } else {
      els.warnBanner.classList.add("hidden");
    }
  }

  async function renderSetup() {
    clearContent();
    let activePrompt = DEFAULT_PROMPT;
    let botConfigured = false;
    let botUsername = "";
    let keysTotal = 0;
    let defaultAlias = "helium";

    try {
      const [overview, promptData] = await Promise.all([api("/api/overview"), api("/api/prompt")]);
      botConfigured = Boolean(overview.botConfigured);
      botUsername = overview.botUsername || "";
      keysTotal = overview.keys?.total ?? 0;
      defaultAlias = overview.defaultModel?.alias || "helium";
      activePrompt = promptData.active?.content || DEFAULT_PROMPT;
    } catch {
      // Keep default form values if first call has an issue
    }

    const statusLine = el("div", { class: "card glass" }, [
      el("h3", { text: "Trạng thái hiện tại" }),
      el("div", { class: "grid-3" }, [
        el("div", {}, [
          el("div", { class: "muted", text: "Bot Telegram" }),
          el("div", {
            class: "metric",
            text: botConfigured ? (botUsername ? `@${botUsername}` : "Đã cấu hình") : "Chưa nhập",
          }),
        ]),
        el("div", {}, [
          el("div", { class: "muted", text: "Gemini API Keys" }),
          el("div", { class: "metric", text: `${keysTotal}/100` }),
        ]),
        el("div", {}, [
          el("div", { class: "muted", text: "Model mặc định" }),
          el("div", { class: "metric", text: defaultAlias }),
        ]),
      ]),
    ]);

    const botTokenInput = el("input", {
      type: "password",
      placeholder: botConfigured
        ? "Đã có Bot Token (để trống nếu không muốn đổi)"
        : "Dán Telegram Bot Token từ @BotFather (vd: 123456:ABC...)",
      autocomplete: "off",
    });
    const allowedUsersInput = el("input", {
      type: "text",
      placeholder: "Telegram User ID được phép dùng bot (vd: 123456789, cách nhau dấu phẩy — bỏ trống nếu mở)",
    });
    const publicUrlInput = el("input", {
      type: "url",
      value: state.renderExternalUrl || (window.location.protocol === "https:" ? window.location.origin : ""),
      placeholder: "https://kaiser-bot.onrender.com (dùng để tự đăng ký webhook)",
    });
    const keysInput = createKeyListInput(1);
    const modelSelect = el("select", {}, [
      el("option", { value: "helium", text: "Gemini Helium (gemini-helium — mặc định, nhanh)" }),
      el("option", { value: "neon", text: "Gemini Neon (gemini-4-neon — cân bằng, gói trả phí)" }),
      el("option", { value: "carbon", text: "Gemini Carbon (gemini-4-carbon — suy luận sâu nhất)" }),
      el("option", { value: "argon", text: "Gemini Argon (gemini-4-argon — hiệu quả)" }),
    ]);
    modelSelect.value = defaultAlias;

    const failoverCheck = el("input", { type: "checkbox", checked: true });
    const webhookCheck = el("input", { type: "checkbox", checked: true });
    const promptTextarea = el("textarea", { class: "code-input", value: activePrompt });
    const resultContainer = el("div");

    if (state.lastQuickResult) {
      resultContainer.appendChild(el("div", { class: "result-box", text: state.lastQuickResult }));
    }

    const submitBtn = el("button", {
      class: "btn primary",
      type: "button",
      text: "Lưu & Kích Hoạt Bot",
      onclick: async () => {
        submitBtn.disabled = true;
        submitBtn.textContent = "Đang xác thực & kích hoạt...";
        try {
          const res = await api("/api/setup/quick", {
            method: "POST",
            body: JSON.stringify({
              botToken: botTokenInput.value.trim(),
              allowedUserIds: allowedUsersInput.value.trim(),
              apiKeysRaw: keysInput.getValue(),
              systemPrompt: promptTextarea.value.trim(),
              defaultModel: modelSelect.value,
              autoFailoverOn503: failoverCheck.checked,
              publicUrl: publicUrlInput.value.trim(),
              autoRegisterWebhook: webhookCheck.checked,
            }),
          });
          const lines = [
            "Đã lưu và kích hoạt thành công!",
            res.botUsername ? `• Bot: @${res.botUsername}` : "• Bot: đã sẵn sàng",
            `• API Keys: thêm mới ${res.keysAdded}, tổng ${res.keysTotal}/100`,
            `• System Prompt: v${res.promptVersion}`,
            res.webhookRegistered
              ? `• Webhook Telegram: đã đăng ký (${res.webhookUrl})`
              : `• Webhook Telegram: ${res.webhookWarning || "chưa đăng ký"}`,
          ];
          if (res.skippedKeys?.length) {
            lines.push(`• Key bỏ qua: ${res.skippedKeys.join(", ")}`);
          }
          state.lastQuickResult = lines.join("\n");
          showToast("Đã kích hoạt KAISER Bot!");
          botTokenInput.value = "";
          keysInput.clear();
          renderSetup();
        } catch (err) {
          showToast(`Lỗi kích hoạt: ${err.message}`);
          submitBtn.disabled = false;
          submitBtn.textContent = "Lưu & Kích Hoạt Bot";
        }
      },
    });

    const formCard = el("div", { class: "card glass" }, [
      el("h3", { text: "Nhập thông tin để bot chạy ngay" }),
      el("p", {
        class: "muted",
        text: "Toàn bộ Bot Token và API Key được mã hóa AES-256-GCM ở phía máy chủ và không bao giờ lưu vào trình duyệt.",
      }),
      el("label", { class: "muted", text: "1. Telegram Bot Token" }),
      botTokenInput,
      el("label", { class: "muted", text: "2. Telegram User ID được phép (khuyến nghị)" }),
      allowedUsersInput,
      el("label", { class: "muted", text: "3. Địa chỉ public HTTPS của Render" }),
      publicUrlInput,
      el("label", { class: "muted", text: "4. Gemini API Keys (mỗi ô 1 key, bấm + để thêm, tối đa 100)" }),
      keysInput.node,
      el("label", { class: "muted", text: "5. Model Gemini mặc định" }),
      modelSelect,
      el("label", { class: "row-inline" }, [
        failoverCheck,
        el("span", { text: "Tự động chuyển sang model Gemini khác khi gặp HTTP 503 (không hạ điểm API key khỏe)" }),
      ]),
      el("label", { class: "row-inline" }, [
        webhookCheck,
        el("span", { text: "Tự động đăng ký webhook Telegram ngay sau khi lưu" }),
      ]),
      el("label", { class: "muted", text: "6. System Prompt" }),
      promptTextarea,
      el("div", { class: "row-actions" }, [submitBtn]),
      resultContainer,
    ]);

    els.contentArea.appendChild(statusLine);
    els.contentArea.appendChild(formCard);
  }

  async function renderTelegram() {
    clearContent();
    const data = await api("/api/telegram/status");
    const hookInput = el("input", {
      type: "url",
      value: data.webhook?.url || `${state.renderExternalUrl || window.location.origin}/webhooks/telegram`,
      placeholder: "https://kaiser-bot.onrender.com/webhooks/telegram",
    });
    const chatIdInput = el("input", {
      type: "text",
      value: data.allowedUserIds?.[0] || "",
      placeholder: "Chat ID để gửi tin test",
    });
    const textInput = el("input", {
      type: "text",
      value: "KAISER trên Render đang hoạt động bình thường!",
      placeholder: "Nội dung tin nhắn test",
    });

    const card = el("div", { class: "card glass" }, [
      el("h3", { text: "Trạng thái Bot Telegram" }),
      el("div", { class: "grid-3" }, [
        el("div", {}, [
          el("div", { class: "muted", text: "Bot Token" }),
          el("span", {
            class: badgeClass(data.tokenConfigured ? "ok" : "err"),
            text: data.tokenConfigured ? "Đã mã hóa trên server" : "Chưa nhập",
          }),
        ]),
        el("div", {}, [
          el("div", { class: "muted", text: "Webhook Secret" }),
          el("span", {
            class: badgeClass(data.webhookSecretSet ? "ok" : "warn"),
            text: data.webhookSecretSet ? "Đã cấu hình" : "Tự tạo khi đăng ký",
          }),
        ]),
        el("div", {}, [
          el("div", { class: "muted", text: "Bot Info" }),
          el("span", { text: data.bot ? `@${data.bot.username} (${data.bot.id})` : "—" }),
        ]),
      ]),
      data.error ? el("p", { class: "auth-error", text: data.error }) : null,
      data.webhook
        ? el("p", {
            class: "muted",
            text: `Webhook hiện tại: ${data.webhook.url || "(chưa đặt)"} · Pending: ${data.webhook.pendingUpdateCount}${
              data.webhook.lastErrorMessage ? ` · Lỗi cuối: ${data.webhook.lastErrorMessage}` : ""
            }`,
          })
        : null,
      el("label", { class: "muted", text: "Đăng ký / Cập nhật Webhook HTTPS" }),
      hookInput,
      el("button", {
        class: "btn primary",
        type: "button",
        text: "Đăng ký Webhook",
        onclick: async () => {
          try {
            const res = await api("/api/telegram/set-webhook", {
              method: "POST",
              body: JSON.stringify({ webhookUrl: hookInput.value.trim() }),
            });
            showToast(`Đã đăng ký webhook: ${res.webhookUrl}`);
            renderTelegram();
          } catch (err) {
            showToast(`Lỗi: ${err.message}`);
          }
        },
      }),
      el("hr", { style: "border-color: var(--border); margin: 12px 0;" }),
      el("label", { class: "muted", text: "Gửi tin nhắn kiểm tra" }),
      chatIdInput,
      textInput,
      el("button", {
        class: "btn secondary",
        type: "button",
        text: "Gửi tin test",
        onclick: async () => {
          try {
            await api("/api/telegram/test-message", {
              method: "POST",
              body: JSON.stringify({ chatId: chatIdInput.value.trim(), text: textInput.value.trim() }),
            });
            showToast("Đã gửi tin nhắn test thành công!");
          } catch (err) {
            showToast(`Lỗi: ${err.message}`);
          }
        },
      }),
    ]);
    els.contentArea.appendChild(card);
  }

  async function renderOverview() {
    clearContent();
    const d = await api("/api/overview");
    els.contentArea.appendChild(
      el("div", { class: "grid-3" }, [
        el("div", { class: "card glass" }, [
          el("div", { class: "muted", text: "Model mặc định" }),
          el("div", { class: "metric", text: d.defaultModel?.displayName || "—" }),
          el("div", { class: "muted", text: d.defaultModel?.modelId || "" }),
        ]),
        el("div", { class: "card glass" }, [
          el("div", { class: "muted", text: "API Key Pool" }),
          el("div", { class: "metric", text: `${d.keys.total}/${d.keys.max}` }),
          el("div", { class: "muted", text: `Khỏe: ${d.keys.healthy} · Cooldown: ${d.keys.cooldown}` }),
        ]),
        el("div", { class: "card glass" }, [
          el("div", { class: "muted", text: "System Prompt & Tasks" }),
          el("div", { class: "metric", text: `v${d.activePromptVersion}` }),
          el("div", { class: "muted", text: `Tasks: ${d.tasks.total} (${d.tasks.completed} xong)` }),
        ]),
      ]),
    );

    const lastSw = d.lastFailover;
    els.contentArea.appendChild(
      el("div", { class: "card glass" }, [
        el("h3", { text: "Tự động chuyển đổi Model khi HTTP 503" }),
        el("p", {
          class: "muted",
          text: lastSw
            ? `Lần chuyển gần nhất: ${lastSw.fromAlias} (${lastSw.fromModelId}) → ${lastSw.toAlias} (${lastSw.toModelId}) lúc ${lastSw.at} (${lastSw.reason})`
            : "Đang bật (chưa ghi nhận lỗi HTTP 503 nào trong phiên hiện tại).",
        }),
        el(
          "div",
          { class: "row-actions" },
          (d.modelHealth || []).map((m) =>
            el("span", {
              class: badgeClass(m.inCooldown ? "cooldown" : m.enabled ? "ok" : "off"),
              text: `${m.alias}: ${m.inCooldown ? "503 COOLDOWN" : m.enabled ? "sẵn sàng" : "tắt"}`,
            }),
          ),
        ),
      ]),
    );

    const logs = (d.recentLogs || [])
      .map((l) => `[${l.level.toUpperCase()}] ${l.scope}: ${l.message}`)
      .join("\n");
    els.contentArea.appendChild(
      el("div", { class: "card glass" }, [
        el("h3", { text: "Nhật ký gần nhất" }),
        el("pre", { class: "code-block", text: logs || "Chưa có log nào." }),
      ]),
    );
  }

  async function renderModels() {
    clearContent();
    const d = await api("/api/models");
    const healthMap = new Map((d.modelHealth || []).map((h) => [h.alias, h]));
    const table = el("table", { class: "table" }, [
      el("thead", {}, [
        el("tr", {}, [
          el("th", { text: "Alias" }),
          el("th", { text: "Model ID" }),
          el("th", { text: "Fallback" }),
          el("th", { text: "Trạng thái 503" }),
          el("th", { text: "Thao tác" }),
        ]),
      ]),
      el(
        "tbody",
        {},
        (d.models || []).map((m) => {
          const h = healthMap.get(m.alias);
          const idInput = el("input", { type: "text", value: m.modelId });
          return el("tr", {}, [
            el("td", { text: `${m.displayName}${m.isDefault ? " ★" : ""}` }),
            el("td", {}, [idInput]),
            el("td", { text: m.fallbackAlias || "auto" }),
            el("td", {}, [
              el("span", {
                class: badgeClass(h?.inCooldown ? "cooldown" : m.enabled ? "ok" : "off"),
                text: h?.inCooldown ? "503 COOLDOWN" : m.enabled ? "Sẵn sàng" : "Đã tắt",
              }),
            ]),
            el("td", { class: "row-actions" }, [
              el("button", {
                class: "btn secondary",
                type: "button",
                text: "Lưu",
                onclick: async () => {
                  try {
                    await api(`/api/models/${m.alias}`, {
                      method: "PATCH",
                      body: JSON.stringify({ modelId: idInput.value.trim() }),
                    });
                    showToast(`Đã cập nhật ${m.alias}`);
                    renderModels();
                  } catch (err) {
                    showToast(`Lỗi: ${err.message}`);
                  }
                },
              }),
              el("button", {
                class: "btn primary",
                type: "button",
                text: "Đặt mặc định",
                onclick: async () => {
                  await api(`/api/models/${m.alias}`, {
                    method: "PATCH",
                    body: JSON.stringify({ isDefault: true, enabled: true }),
                  });
                  showToast(`${m.alias} đã là model mặc định`);
                  renderModels();
                },
              }),
            ]),
          ]);
        }),
      ),
    ]);
    els.contentArea.appendChild(el("div", { class: "card glass" }, [el("h3", { text: "Gemini Model Aliases" }), table]));
  }

  async function renderKeys() {
    clearContent();
    const d = await api("/api/keys");
    const bulkInput = createKeyListInput(1);
    const strategySelect = el("select", {}, [
      el("option", { value: "health_aware", text: "Health-Aware (khuyến nghị)" }),
      el("option", { value: "round_robin", text: "Round Robin" }),
    ]);
    strategySelect.value = d.strategy || "health_aware";

    els.contentArea.appendChild(
      el("div", { class: "card glass" }, [
        el("h3", { text: `Thêm API Key (${d.keys.length}/${d.max})` }),
        bulkInput.node,
        el("div", { class: "row-actions" }, [
          el("button", {
            class: "btn primary",
            type: "button",
            text: "Lưu các key",
            onclick: async () => {
              try {
                const res = await api("/api/keys/bulk", {
                  method: "POST",
                  body: JSON.stringify({ rawList: bulkInput.getValue() }),
                });
                showToast(`Đã thêm ${res.added} key (tổng ${res.total}/100)`);
                renderKeys();
              } catch (err) {
                showToast(`Lỗi: ${err.message}`);
              }
            },
          }),
          el("button", {
            class: "btn secondary",
            type: "button",
            text: "Reset trạng thái key",
            onclick: async () => {
              try {
                const res = await api("/api/keys/reset", { method: "POST", body: "{}" });
                showToast(`Đã reset ${res.reset} key`);
                renderKeys();
              } catch (err) {
                showToast(`Lỗi: ${err.message}`);
              }
            },
          }),
          strategySelect,
          el("button", {
            class: "btn secondary",
            type: "button",
            text: "Lưu chiến lược",
            onclick: async () => {
              await api("/api/keys/strategy", {
                method: "POST",
                body: JSON.stringify({ strategy: strategySelect.value }),
              });
              showToast("Đã cập nhật chiến lược xoay vòng");
            },
          }),
        ]),
      ]),
    );

    const rows = (d.keys || []).map((k) =>
      el("tr", {}, [
        el("td", { text: k.label }),
        el("td", { text: k.projectId }),
        el("td", { text: k.maskedKey }),
        el("td", {}, [el("span", { class: badgeClass(k.inCooldown ? "cooldown" : k.health), text: viHealth(k.inCooldown ? "cooldown" : k.health) })]),
        el("td", { text: `${k.successCount}/${k.failureCount}` }),
        el("td", {}, [
          el("button", {
            class: "btn secondary",
            type: "button",
            text: "Xóa",
            onclick: async () => {
              await api(`/api/keys/${k.id}`, { method: "DELETE" });
              showToast(`Đã xóa ${k.label}`);
              renderKeys();
            },
          }),
        ]),
      ]),
    );
    els.contentArea.appendChild(
      el("div", { class: "card glass" }, [
        el("h3", { text: "Danh sách API Key đã mã hóa" }),
        el("table", { class: "table" }, [
          el("thead", {}, [
            el("tr", {}, [
              el("th", { text: "Nhãn" }),
              el("th", { text: "Project" }),
              el("th", { text: "Key (che)" }),
              el("th", { text: "Trạng thái" }),
              el("th", { text: "OK/Lỗi" }),
              el("th", { text: "Thao tác" }),
            ]),
          ]),
          el("tbody", {}, rows),
        ]),
      ]),
    );
  }

  async function renderAgents() {
    clearContent();
    const d = await api("/api/agents");
    els.contentArea.appendChild(
      el("div", { class: "card glass" }, [
        el("h3", { text: "Sub-Agents" }),
        el("table", { class: "table" }, [
          el("thead", {}, [
            el("tr", {}, [el("th", { text: "Agent" }), el("th", { text: "Model" }), el("th", { text: "Trạng thái" }), el("th", { text: "Thao tác" })]),
          ]),
          el(
            "tbody",
            {},
            (d.agents || []).map((a) =>
              el("tr", {}, [
                el("td", { text: `${a.displayName} (${a.role})` }),
                el("td", { text: a.preferredModelAlias }),
                el("td", {}, [el("span", { class: badgeClass(a.enabled ? "on" : "off"), text: a.enabled ? "Bật" : "Tắt" })]),
                el("td", {}, [
                  el("button", {
                    class: "btn secondary",
                    type: "button",
                    text: a.enabled ? "Tắt" : "Bật",
                    onclick: async () => {
                      await api(`/api/agents/${a.role}`, { method: "PATCH", body: JSON.stringify({ enabled: !a.enabled }) });
                      renderAgents();
                    },
                  }),
                ]),
              ]),
            ),
          ),
        ]),
      ]),
    );
  }

  async function renderRuntimes() {
    clearContent();
    const d = await api("/api/runtimes");
    els.contentArea.appendChild(
      el("div", { class: "card glass" }, [
        el("h3", { text: "Allowed Tools" }),
        el("p", {
          class: "muted",
          text: `GitHub Repos được phép: ${(d.githubAllowedRepos || []).join(", ") || "chưa cấu hình"}`,
        }),
        el(
          "div",
          { class: "row-actions" },
          (d.tools || []).map((t) => el("span", { class: "badge purple", text: t.name })),
        ),
      ]),
    );
  }

  async function renderSkills() {
    clearContent();
    const d = await api("/api/skills");
    els.contentArea.appendChild(
      el("div", { class: "card glass" }, [
        el("h3", { text: "Skills Runtime" }),
        el("table", { class: "table" }, [
          el("thead", {}, [
            el("tr", {}, [el("th", { text: "Skill" }), el("th", { text: "Mô tả" }), el("th", { text: "Trạng thái" }), el("th", { text: "Thao tác" })]),
          ]),
          el(
            "tbody",
            {},
            (d.skills || []).map((s) =>
              el("tr", {}, [
                el("td", { text: `${s.name}@${s.version}` }),
                el("td", { text: s.description }),
                el("td", {}, [el("span", { class: badgeClass(s.enabled ? "on" : "off"), text: s.enabled ? "Bật" : "Tắt" })]),
                el("td", {}, [
                  el("button", {
                    class: "btn secondary",
                    type: "button",
                    text: s.enabled ? "Tắt" : "Bật",
                    onclick: async () => {
                      await api(`/api/skills/${s.name}`, { method: "PATCH", body: JSON.stringify({ enabled: !s.enabled }) });
                      renderSkills();
                    },
                  }),
                ]),
              ]),
            ),
          ),
        ]),
      ]),
    );
  }

  async function renderPrompt() {
    clearContent();
    const d = await api("/api/prompt");
    const textarea = el("textarea", { class: "code-input", value: d.active?.content || DEFAULT_PROMPT });
    const noteInput = el("input", { type: "text", placeholder: "Ghi chú phiên bản (vd: Tối ưu trả lời ngắn gọn)" });

    els.contentArea.appendChild(
      el("div", { class: "card glass" }, [
        el("h3", { text: `System Prompt hiện tại (v${d.active?.version ?? 1})` }),
        textarea,
        noteInput,
        el("button", {
          class: "btn primary",
          type: "button",
          text: "Lưu phiên bản mới",
          onclick: async () => {
            try {
              const saved = await api("/api/prompt", {
                method: "POST",
                body: JSON.stringify({ content: textarea.value.trim(), note: noteInput.value.trim() }),
              });
              showToast(`Đã lưu System Prompt v${saved.active.version}`);
              renderPrompt();
            } catch (err) {
              showToast(`Lỗi: ${err.message}`);
            }
          },
        }),
      ]),
    );
    els.contentArea.appendChild(
      el("div", { class: "card glass" }, [
        el("h3", { text: "Lịch sử phiên bản" }),
        el(
          "div",
          { class: "stack" },
          (d.versions || [])
            .slice()
            .reverse()
            .map((v) =>
              el("div", { class: "row-actions" }, [
                el("span", { class: "badge purple", text: `v${v.version}` }),
                el("span", { text: `${v.author} — ${v.note}` }),
                el("button", {
                  class: "btn secondary",
                  type: "button",
                  text: "Khôi phục",
                  onclick: async () => {
                    await api("/api/prompt/restore", { method: "POST", body: JSON.stringify({ version: v.version }) });
                    showToast(`Đã khôi phục về v${v.version}`);
                    renderPrompt();
                  },
                }),
              ]),
            ),
        ),
      ]),
    );
  }

  async function renderMemory() {
    clearContent();
    const d = await api("/api/memory");
    els.contentArea.appendChild(
      el("div", { class: "card glass" }, [
        el("h3", { text: `Bộ nhớ (${(d.entries || []).length} mục) · Task cần khôi phục: ${(d.recoverableTasks || []).length}` }),
        el(
          "pre",
          {
            class: "code-block",
            text:
              (d.entries || [])
                .slice(0, 30)
                .map((e) => `[${e.scope}] ${e.key}: ${e.value.slice(0, 140)}`)
                .join("\n") || "Chưa có mục bộ nhớ nào.",
          },
        ),
      ]),
    );
  }

  async function renderTasks() {
    clearContent();
    const d = await api("/api/tasks");
    const promptInput = el("textarea", { class: "code-input", placeholder: "Nhập yêu cầu tác vụ cho KAISER..." });
    els.contentArea.appendChild(
      el("div", { class: "card glass" }, [
        el("h3", { text: "Tạo tác vụ mới" }),
        promptInput,
        el("button", {
          class: "btn primary",
          type: "button",
          text: "Tạo & Chạy",
          onclick: async () => {
            try {
              await api("/api/tasks", {
                method: "POST",
                body: JSON.stringify({ prompt: promptInput.value.trim(), autoRun: true }),
              });
              showToast("Đã chạy tác vụ");
              renderTasks();
            } catch (err) {
              showToast(`Lỗi: ${err.message}`);
            }
          },
        }),
      ]),
    );
    els.contentArea.appendChild(
      el("div", { class: "card glass" }, [
        el("h3", { text: "Danh sách tác vụ" }),
        el(
          "table",
          { class: "table" },
          [
            el("thead", {}, [el("tr", {}, [el("th", { text: "ID" }), el("th", { text: "Tiêu đề" }), el("th", { text: "Trạng thái" }), el("th", { text: "Model" })])]),
            el(
              "tbody",
              {},
              (d.tasks || []).map((t) =>
                el("tr", {}, [
                  el("td", { text: t.id }),
                  el("td", { text: t.title }),
                  el("td", {}, [el("span", { class: badgeClass(t.status), text: t.status })]),
                  el("td", { text: t.modelAlias }),
                ]),
              ),
            ),
          ],
        ),
      ]),
    );
  }

  const RENDERERS = {
    setup: renderSetup,
    telegram: renderTelegram,
    overview: renderOverview,
    models: renderModels,
    keys: renderKeys,
    agents: renderAgents,
    runtimes: renderRuntimes,
    skills: renderSkills,
    prompt: renderPrompt,
    memory: renderMemory,
    tasks: renderTasks,
  };

  function navigate(page) {
    state.page = page;
    const [title, subtitle] = PAGE_META[page] || PAGE_META.setup;
    els.pageTitle.textContent = title;
    els.pageSubtitle.textContent = subtitle;
    for (const btn of els.navList.querySelectorAll(".nav-item")) {
      btn.classList.toggle("active", btn.getAttribute("data-page") === page);
    }
    const fn = RENDERERS[page] || renderSetup;
    fn().catch((err) => showToast(`Lỗi tải trang: ${err.message}`));
  }

  els.navList.addEventListener("click", (e) => {
    const btn = e.target.closest(".nav-item");
    if (!btn) return;
    navigate(btn.getAttribute("data-page"));
  });

  els.logoutBtn.addEventListener("click", async () => {
    try {
      await api("/api/auth/logout", { method: "POST" });
    } catch {
      // ignore
    }
    state.token = "";
    clearSession();
    try { window.google?.accounts?.id?.disableAutoSelect(); } catch { /* ignore */ }
    const status = await fetch("/api/auth/status").then((r) => r.json());
    state.authMode = status.mode;
    showAuthScreen();
  });

  els.authForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    els.authError.classList.add("hidden");
    const pw = els.authPassword.value;
    const endpoint = state.authMode === "needs-claim" ? "/api/auth/claim" : "/api/auth/login";
    try {
      const res = await api(endpoint, {
        method: "POST",
        body: JSON.stringify({ password: pw }),
      });
      state.token = res.token;
      saveSession(res.token, res.expiresAt);
      state.authMode = state.authMode === "needs-claim" ? "password" : state.authMode;
      showAppShell();
      navigate("setup");
    } catch (err) {
      els.authError.textContent = err.message;
      els.authError.classList.remove("hidden");
    }
  });

  async function boot() {
    try {
      const status = await fetch("/api/auth/status").then((r) => r.json());
      state.authMode = status.mode;
      state.persistenceMode = status.persistenceMode;
      state.ephemeralMasterKey = Boolean(status.ephemeralMasterKey);
      state.renderExternalUrl = status.renderExternalUrl || "";
      state.googleEnabled = Boolean(status.googleEnabled);
      state.googleClientId = status.googleClientId || "";
    } catch {
      els.authTitle.textContent = "Không kết nối được máy chủ";
      els.authSubtitle.textContent = "Hãy kiểm tra lại server Render đang chạy.";
      return;
    }
    // Device already signed in before? Reuse the cached session.
    const saved = loadSession();
    if (saved) {
      state.token = saved.token;
      try {
        await api("/api/auth/me");
        showAppShell();
        navigate("setup");
        return;
      } catch {
        state.token = "";
        clearSession();
      }
    }
    showAuthScreen();
  }

  boot();
})();
