// Liên kết Telegram với tài khoản Puter: mỗi người chat bằng hạn mức của chính họ (User-Pays).
import { randomBytes } from "node:crypto";

const API = "https://api.puter.com/puterai/openai/v1/chat/completions";
const TTL_MS = 5 * 60_000;

export interface PuterLinkDeps {
  save: (userId: string, token: string) => Promise<void>; // chuỗi rỗng = xóa
  load: (userId: string) => Promise<string>;
  systemPrompt: () => Promise<string>;
  defaultModel: () => Promise<string>;
  fetchImpl?: typeof fetch;
}

export function createPuterLink(deps: PuterLinkDeps) {
  const pending = new Map<string, { token: string; expires: number }>();
  const history = new Map<string, { role: string; content: string }[]>();
  const models = new Map<string, string>();

  return {
    // Web gọi sau khi người dùng đăng nhập Puter và bấm đồng ý liên kết.
    createCode(token: string): string {
      for (const [k, v] of pending) if (v.expires < Date.now()) pending.delete(k);
      if (pending.size >= 500) throw new Error("Đang quá tải, hãy thử lại sau.");
      const code = randomBytes(18).toString("base64url");
      pending.set(code, { token, expires: Date.now() + TTL_MS });
      return code;
    },
    async confirm(userId: string, code: string): Promise<boolean> {
      const item = pending.get(code);
      pending.delete(code); // mỗi mã dùng một lần
      if (!item || item.expires < Date.now()) return false;
      await deps.save(userId, item.token);
      history.delete(userId);
      return true;
    },
    async logout(userId: string): Promise<void> {
      history.delete(userId);
      await deps.save(userId, "");
    },
    clear(userId: string): void {
      history.delete(userId);
    },
    async setModel(userId: string, model: string): Promise<string> {
      if (model) models.set(userId, model);
      return models.get(userId) ?? (await deps.defaultModel());
    },
    async chat(userId: string, text: string): Promise<string> {
      const token = await deps.load(userId);
      if (!token) return "Bạn chưa đăng nhập. Gửi /login để liên kết tài khoản Puter.";
      const past = history.get(userId) ?? [];
      const res = await (deps.fetchImpl ?? fetch)(API, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          model: models.get(userId) ?? (await deps.defaultModel()),
          messages: [{ role: "system", content: await deps.systemPrompt() }, ...past, { role: "user", content: text }],
        }),
        signal: AbortSignal.timeout(90_000),
      });
      if (res.status === 401) return "Phiên đăng nhập đã hết hạn. Gửi /login để đăng nhập lại.";
      if (res.status === 402) return "Tài khoản Puter của bạn đã hết hạn mức. Kiểm tra tại puter.com/dashboard.";
      if (!res.ok) return `Puter báo lỗi ${res.status}. Thử lại, hoặc đổi model bằng /model <tên model>.`;
      const data = (await res.json()) as { choices?: { message?: { content?: string } }[] };
      const answer = data.choices?.[0]?.message?.content;
      if (!answer) return "Model không trả về nội dung, hãy thử model khác bằng /model.";
      history.set(userId, [...past, { role: "user", content: text }, { role: "assistant", content: answer }].slice(-20));
      return answer;
    },
  };
}
export type PuterLink = ReturnType<typeof createPuterLink>;
