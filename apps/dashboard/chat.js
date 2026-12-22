(() => {
  const $ = (id) => document.getElementById(id);
  const FALLBACK_PROMPT = "Bạn là KAISER, trợ lý AI hữu ích. Trả lời bằng ngôn ngữ của người dùng, rõ ràng và trung thực.";
  const MICRO_PER_USD = 100_000_000;
  let models = [], history = [], uid = "", remaining = null, lastTokens = "", busy = false;

  const read = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
  const write = (k, v) => { try { v === null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch { /* bộ nhớ đầy hoặc bị chặn */ } };
  const key = (name) => `kaiser:${uid}:${name}`;
  const errText = (e) => e?.error?.message || e?.message || e?.msg || (typeof e?.error === "string" ? e.error : "Lỗi không xác định");
  const modelId = (m) => m.puterId || m.id;

  // Prompt chỉ chỉnh ở trang quản trị; lấy mới mỗi lượt để thay đổi có hiệu lực ngay.
  async function systemPrompt() {
    const res = await fetch("/api/public/prompt", { cache: "no-store" });
    if (res.status === 404) return FALLBACK_PROMPT; // chạy như web tĩnh, không có server
    if (!res.ok) throw new Error("Không tải được System Prompt, hãy thử lại.");
    return (await res.json()).prompt;
  }

  function bubble(role, text) {
    const d = document.createElement("div");
    d.className = `msg ${role}`;
    d.textContent = text;
    $("log").appendChild(d);
    $("log").scrollTop = $("log").scrollHeight;
    return d;
  }

  function renderModels() {
    const q = $("search").value.trim().toLowerCase();
    const current = $("model").value || read(key("model"));
    const groups = new Map();
    for (const m of models) {
      if (q && !`${m.name} ${modelId(m)} ${m.provider}`.toLowerCase().includes(q) && modelId(m) !== current) continue;
      if (!groups.has(m.provider)) groups.set(m.provider, []);
      groups.get(m.provider).push(m);
    }
    $("model").replaceChildren(...[...groups].sort(([a], [b]) => a.localeCompare(b)).map(([provider, list]) => {
      const g = document.createElement("optgroup");
      g.label = `${provider} (${list.length})`;
      g.append(...list.map((m) => new Option(m.name || m.id, modelId(m))));
      return g;
    }));
    if (models.some((m) => modelId(m) === current)) $("model").value = current;
  }

  function renderQuota() {
    if (!remaining) return;
    const { left, total } = remaining;
    let text = `Còn $${(left / MICRO_PER_USD).toFixed(4)}`;
    if (total) text += ` / hạn mức tháng $${(total / MICRO_PER_USD).toFixed(2)}`;
    // Puter tính theo tiền, không theo token: số token chỉ là ước tính theo giá model đang chọn.
    const m = models.find((x) => modelId(x) === $("model").value);
    const price = m?.cost?.[m.output_cost_key || "output"];
    if (price > 0 && m.cost.tokens) {
      const tokens = Math.max(0, Math.floor(left / (price * 1_000_000 / m.cost.tokens)));
      text += ` · ≈ ${tokens.toLocaleString("vi-VN")} token đầu ra`;
    }
    $("quota").textContent = text + lastTokens;
    $("bar").value = total ? Math.max(0, Math.min(1, left / total)) : 0;
  }

  async function refreshQuota() {
    try {
      const { allowanceInfo: a } = await puter.auth.getMonthlyUsage();
      remaining = { left: a.remaining, total: a.monthUsageAllowance };
      renderQuota();
    } catch (e) {
      $("quota").textContent = `Không đọc được hạn mức: ${errText(e)}`;
    }
  }

  async function enter() {
    const user = await puter.auth.getUser();
    uid = user.uuid || user.username;
    $("user").textContent = user.username;
    $("login").hidden = true;
    $("app").hidden = false;

    try { history = JSON.parse(read(key("history")) || "[]"); } catch { history = []; }
    $("log").replaceChildren();
    history.forEach((m) => bubble(m.role, m.content));

    refreshQuota();
    try {
      models = await puter.ai.listModels();
      renderModels();
      renderQuota();
    } catch (e) {
      bubble("assistant", `Không tải được danh sách model: ${errText(e)}`);
    }
  }

  $("signIn").onclick = async () => {
    $("loginError").textContent = "";
    try {
      await puter.auth.signIn({ attempt_temp_user_creation: true }); // phải gọi trực tiếp từ cú bấm, nếu không popup bị chặn
      await enter();
    } catch (e) {
      $("loginError").textContent = `Đăng nhập thất bại: ${errText(e)}`;
    }
  };

  $("signInFull").onclick = async () => {
    try { await puter.auth.signIn(); await enter(); } catch (e) { $("loginError").textContent = `Đăng nhập thất bại: ${errText(e)}`; }
  };

  $("linkTg").onclick = async () => {
    const out = $("tgResult");
    out.textContent = "Đang tạo liên kết…";
    try {
      const res = await fetch("/api/public/tg-link", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: puter.authToken }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      const a = document.createElement("a");
      a.href = data.url;
      a.textContent = "Mở Telegram và bấm Start để hoàn tất (trong 5 phút). Bot sẽ dùng hạn mức Puter của bạn.";
      a.style.color = "#c4b5fd";
      out.replaceChildren(a);
    } catch (e) {
      out.textContent = errText(e);
    }
  };

  $("signOut").onclick = async () => { await puter.auth.signOut(); location.reload(); };
  $("newChat").onclick = () => { if (busy) return; history = []; write(key("history"), null); $("log").replaceChildren(); };
  $("search").oninput = () => { renderModels(); renderQuota(); };
  $("model").onchange = () => { write(key("model"), $("model").value); renderQuota(); };
  $("input").onkeydown = (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); $("form").requestSubmit(); }
  };

  $("form").onsubmit = async (e) => {
    e.preventDefault();
    const text = $("input").value.trim();
    const model = $("model").value;
    if (!text || !model || busy) return;
    busy = true;
    $("send").disabled = true;
    $("input").value = "";
    bubble("user", text);
    const out = bubble("assistant", "…");
    let answer = "";
    try {
      const messages = [
        { role: "system", content: await systemPrompt() },
        ...history.slice(-20),
        { role: "user", content: text },
      ];
      const stream = await puter.ai.chat(messages, { model, stream: true });
      for await (const part of stream) {
        if (part?.type === "error") throw new Error(part.message || "Lỗi stream");
        if (part?.type === "usage") {
          const u = part.usage || {};
          const used = Object.entries(u).filter(([k]) => /tokens$/.test(k)).reduce((s, [, v]) => s + (Number(v) || 0), 0);
          if (used) lastTokens = ` · lượt vừa rồi: ${used.toLocaleString("vi-VN")} token`;
        }
        if (part?.text) {
          answer += part.text;
          out.textContent = answer;
          $("log").scrollTop = $("log").scrollHeight;
        }
      }
      if (!answer) throw new Error("Model không trả về nội dung, hãy thử model khác.");
      history.push({ role: "user", content: text }, { role: "assistant", content: answer });
      history = history.slice(-60);
      write(key("history"), JSON.stringify(history));
    } catch (err) {
      out.textContent = `${answer}\n⚠️ ${errText(err)}`;
      $("input").value = text;
      if (!puter.auth.isSignedIn()) { $("app").hidden = true; $("login").hidden = false; } // phiên hết hạn
    } finally {
      busy = false;
      $("send").disabled = false;
      refreshQuota();
    }
  };

  if (!window.puter) {
    $("loginError").textContent = "Không tải được Puter.js. Kiểm tra mạng hoặc trình chặn quảng cáo.";
  } else {
    $("signIn").disabled = false;
    $("signInFull").disabled = false;
    if (puter.auth.isSignedIn()) enter().catch((e) => { $("loginError").textContent = errText(e); });
  }
})();
