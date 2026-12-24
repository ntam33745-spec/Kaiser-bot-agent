// Dịch request kiểu Gemini của KAISER sang API chuẩn OpenAI (Ollama Cloud, OpenRouter, Groq) và tự chuyển model khi lỗi.
export const PROVIDERS = {
  ollama: { url: "https://ollama.com/v1/chat/completions", env: "OLLAMA_API_KEY", models: ["deepseek-v4.1-flash", "gpt-oss:120b"] },
  openrouter: { url: "https://openrouter.ai/api/v1/chat/completions", env: "OPENROUTER_API_KEY", models: ["openai/gpt-oss-120b", "deepseek/deepseek-v4.1-flash-1214"] },
  groq: { url: "https://api.groq.com/openai/v1/chat/completions", env: "GROQ_API_KEY", models: ["openai/gpt-oss-120b", "qwen/qwen3.8-27b"] },
} as const;
export type ProviderId = keyof typeof PROVIDERS;
export const ALL_MODELS = Object.entries(PROVIDERS).flatMap(([p, c]) => c.models.map((m) => `${p}|${m}`));

const lower = (s: any): any =>
  Array.isArray(s) ? s.map(lower)
  : s && typeof s === "object" ? Object.fromEntries(Object.entries(s).map(([k, v]) => [k, k === "type" && typeof v === "string" ? v.toLowerCase() : lower(v)]))
  : s;

export function toOpenAI(body: any) {
  const messages: any[] = [];
  const system = body.systemInstruction?.parts?.map((p: any) => p.text).join("\n");
  if (system) messages.push({ role: "system", content: system });
  let pending: string[] = [];
  (body.contents ?? []).forEach((c: any, i: number) => {
    const text = c.parts.filter((p: any) => p.text && !p.thought).map((p: any) => p.text).join("");
    const calls = c.parts.filter((p: any) => p.functionCall);
    if (c.role === "model") {
      const tool_calls = calls.map((p: any, j: number) => ({ id: `call_${i}_${j}`, type: "function", function: { name: p.functionCall.name, arguments: JSON.stringify(p.functionCall.args ?? {}) } }));
      pending = tool_calls.map((t: any) => t.id);
      messages.push({ role: "assistant", content: text, ...(tool_calls.length ? { tool_calls } : {}) });
      return;
    }
    const extra: string[] = [];
    for (const p of c.parts.filter((p: any) => p.functionResponse)) {
      const content = JSON.stringify(p.functionResponse.response);
      const id = pending.shift();
      if (id) messages.push({ role: "tool", tool_call_id: id, content });
      else extra.push(`Kết quả công cụ ${p.functionResponse.name}: ${content}`); // lượt gọi đã bị cắt khỏi ngữ cảnh
    }
    const user = [text, ...extra].filter(Boolean).join("\n");
    if (user) messages.push({ role: "user", content: user });
  });
  const decls = body.tools?.[0]?.functionDeclarations ?? [];
  return {
    messages,
    temperature: body.generationConfig?.temperature,
    max_tokens: body.generationConfig?.maxOutputTokens,
    ...(decls.length ? { tools: decls.map((d: any) => ({ type: "function", function: { name: d.name, description: d.description, parameters: lower(d.parameters ?? { type: "object", properties: {} }) } })) } : {}),
  };
}

export function createGateway(opts: { keys: (p: ProviderId) => Promise<string[]>; preferred: () => Promise<string>; fetchImpl?: typeof fetch }) {
  const doFetch = opts.fetchImpl ?? fetch;
  const state = { lastUsed: "" };
  const gatewayFetch = (async (_url: unknown, init?: RequestInit) => {
    const request = toOpenAI(JSON.parse(String(init?.body)));
    const first = await opts.preferred();
    const errors: string[] = [];
    for (const ref of [...new Set([first, ...ALL_MODELS])].filter((r) => ALL_MODELS.includes(r))) {
      const [provider, model] = ref.split("|") as [ProviderId, string];
      for (const key of await opts.keys(provider)) {
        if (init?.signal?.aborted) throw new Error("Generation cancelled");
        try {
          const res = await doFetch(PROVIDERS[provider].url, {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
            body: JSON.stringify({ model, ...request }),
            signal: AbortSignal.any([AbortSignal.timeout(60_000), ...(init?.signal ? [init.signal] : [])]),
          });
          if (!res.ok) { errors.push(`${ref}: HTTP ${res.status}`); continue; }
          const json: any = await res.json();
          const msg = json.choices?.[0]?.message ?? {};
          const parts: any[] = msg.content ? [{ text: msg.content }] : [];
          for (const t of msg.tool_calls ?? []) {
            let args = {};
            try { args = JSON.parse(t.function.arguments || "{}"); } catch { /* để Runtime báo thiếu tham số */ }
            parts.push({ functionCall: { name: t.function.name, args } });
          }
          if (!parts.length) { errors.push(`${ref}: phản hồi rỗng`); continue; }
          state.lastUsed = ref;
          const u = json.usage ?? {};
          return Response.json({ candidates: [{ content: { parts } }], usageMetadata: { promptTokenCount: u.prompt_tokens, candidatesTokenCount: u.completion_tokens, totalTokenCount: u.total_tokens } });
        } catch (err) {
          errors.push(`${ref}: ${err instanceof Error ? err.message : "lỗi mạng"}`);
        }
      }
    }
    return new Response(errors.join("; ") || "Chưa có API key Ollama, OpenRouter hoặc Groq.", { status: 400 });
  }) as typeof fetch;
  return { fetch: gatewayFetch, state };
}
