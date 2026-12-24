const $ = (id) => document.getElementById(id);
let token = sessionStorage.getItem("kaiser_token") || "";
let session = "web-" + Date.now();
let running = null;

const add = (cls, text) => {
  document.querySelector(".empty")?.remove();
  const el = Object.assign(document.createElement("div"), { className: cls, textContent: text });
  $("log").append(el);
  el.scrollIntoView({ block: "end" });
  return el;
};
async function api(path, body, signal) {
  const res = await fetch(path, {
    method: body ? "POST" : "GET",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: body && JSON.stringify(body),
    signal,
  });
  if (res.status === 401) { signedIn(false); throw new Error("Hãy đăng nhập lại."); }
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `Lỗi ${res.status}`);
  return res;
}
function signedIn(on) {
  $("login").hidden = on;
  for (const id of ["chat", "settings", "model", "new"]) $(id).hidden = !on;
}
async function load() {
  const info = await (await api("/api/llm")).json();
  $("model").replaceChildren(...info.models.map((m) => new Option(m.replace("|", ": "), m, false, m === info.model)));
  $("settings").open = !Object.values(info.providers).some(Boolean);
  signedIn(true);
}
const report = (e) => add("run", e.message);

$("login").onsubmit = async (e) => {
  e.preventDefault();
  try {
    token = (await (await api("/api/auth/login", { password: $("password").value })).json()).token;
    sessionStorage.setItem("kaiser_token", token);
    await load();
  } catch (err) { report(err); }
};
$("keys").onsubmit = async (e) => {
  e.preventDefault();
  try {
    await api("/api/llm", { keys: Object.fromEntries(new FormData(e.target)) });
    e.target.reset();
    add("run", "Đã lưu key.");
    await load();
  } catch (err) { report(err); }
};
$("model").onchange = () => api("/api/llm", { model: $("model").value }).catch(report);
$("new").onclick = () => { session = "web-" + Date.now(); $("log").replaceChildren(); };
$("text").onkeydown = (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing && matchMedia("(pointer: fine)").matches) { e.preventDefault(); $("chat").requestSubmit(); }
};
$("chat").onsubmit = async (e) => {
  e.preventDefault();
  if (running) return running.abort();
  const text = $("text").value.trim();
  if (!text) return;
  $("text").value = "";
  add("msg user", text);
  const status = add("run", "Đang suy nghĩ…");
  running = new AbortController();
  $("send").textContent = "Dừng";
  try {
    const res = await api("/api/chat", { text, sessionId: session, stream: true }, running.signal);
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += value;
      const blocks = buffer.split("\n\n");
      buffer = blocks.pop();
      for (const block of blocks) {
        const event = block.match(/^event: (.*)$/m)?.[1];
        const data = JSON.parse(block.match(/^data: (.*)$/m)?.[1] || "{}");
        if (event === "tool_start") add("run", `Đang chạy ${data.name}`);
        if (event === "tool_result") add("run", data.ok ? `${data.name} xong` : `${data.name} lỗi: ${data.error}`);
        if (event === "final") add("msg", data.text);
        if (event === "error") add("run", data.error);
      }
    }
    const info = await (await api("/api/llm")).json();
    status.textContent = info.lastUsed.replace("|", ": ");
  } catch (err) {
    status.textContent = err.name === "AbortError" ? "Đã dừng." : err.message;
  } finally {
    running = null;
    $("send").textContent = "Gửi";
  }
};
if (token) load().catch(report);
