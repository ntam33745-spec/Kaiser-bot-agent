# KAISER v3 — Đối chiếu với Master Engineering Prompt

Trạng thái: ✅ đã làm & có test · 🟡 có sẵn trong bản gộp, chưa đạt đủ yêu cầu · ❌ chưa làm

## Đã làm trong v3 (các file đã sửa)
| File | Thay đổi | Phần prompt |
|---|---|---|
| `packages/model-providers/src/index.ts` | `generateContent()` với **Gemini native Function Calling** (`tools.functionDeclarations`, `functionCall`/`functionResponse`), hủy request qua `AbortSignal`, `streamText()` SSE, giữ nguyên failover model + xoay key | 3.3, 4 ✅ |
| `packages/tool-runtime/src/index.ts` | Schema tham số cho từng tool, kiểm tra đối số do model sinh ra, `riskLevel`/`requiresApproval` (không có hook phê duyệt ⇒ từ chối), chỉ khai báo tool trong phạm vi quyền, sửa rò timer/timeout, huỷ lan truyền | 6.1, 6.5, 8 ✅ |
| `packages/agent-core/src/index.ts` | Vòng lặp Agent thật `converse()`: giới hạn vòng lặp / số tool / timeout tổng, chặn gọi trùng, hủy, kết quả tool bị đánh dấu *không đáng tin* + redact + cắt độ dài, tổng kết trung thực khi chạm giới hạn, lịch sử hội thoại lưu bền qua memory runtime. `chat()` ủy quyền cho `converse()` (một nguồn logic duy nhất cho Web và Telegram) | 3.3 ✅ |
| `apps/server/src/app.ts` | `POST /api/chat` (JSON hoặc SSE `stream:true`), `POST /api/chat/cancel`, tự hủy khi client ngắt kết nối, `KAISER_CHAT_PERMISSIONS` | 3.1, 3.2 ✅ |
| `tsconfig.json`, `package.json`, `.env.example` | Bỏ cấu hình Cloudflare cũ; `npm test` chạy mọi `tests/*.test.ts` | — |
| `tests/agent-loop.test.ts` (mới), `tests/kaiser-core.test.ts` | 10 test mới (chat trực tiếp, function calling nhiều bước, schema, quyền, phê duyệt, timeout, hủy, vòng lặp vô hạn, trùng lặp, lưu lịch sử); sửa đường dẫn dashboard sai | 11 ✅ |

Kết quả: `npm test` → 21/21 pass (mock Gemini, không dùng key thật).

## Có sẵn nhưng chưa đạt đủ (🟡)
- **API Key Manager** (Phần 5): mã hóa AES-GCM, tối đa 100 key, cooldown, phân loại lỗi, nhiều chiến lược — đã có; chưa kiểm tra tải đồng thời lớn.
- **Session/Memory** (6.4): lịch sử chat nay được lưu qua memory runtime; chưa có tóm tắt ngữ cảnh theo token, hết hạn bộ nhớ, kiểm soát truy cập.
- **Skills / MCP / Sub-agent / Planning** (6.2, 6.3, 6.8, 7): có khung và test cơ bản; MCP chưa dùng SDK chính thức/transport thật.
- **PostgreSQL** (Phần 9): có schema và `pg-store`; chưa có hệ migration, chính sách lưu giữ, bảng audit/approval riêng.
- **Bảo mật** (Phần 8): rate limit, SSRF HTTPS guard, path confinement, redact — có.

## Chưa làm (❌)
- Streaming từng token **kèm** function calling (SSE hiện phát sự kiện tiến trình + kết quả cuối; `streamText()` chỉ cho hội thoại không tool).
- File Runtime đầy đủ (6.6), Browser Runtime (6.7), sandbox chạy lệnh (Docker/isolated).
- Hệ thống phê duyệt có giao diện (hiện chỉ là hook `requestApproval`).
- Health check chi tiết từng subsystem, graceful shutdown, migrations, audit log bền.
- Chưa chạy `tsc` (môi trường không có mạng để cài `@types/node`) và chưa test với Gemini thật.

## Cập nhật bảo mật & giao diện (v3.1)
- Telegram chỉ còn `/start`, `/help`, `/new` và chat thường; các lệnh `/status /models /keys /prompt /tasks /resume /cancel /skills /agents /memory /task` bị gỡ (trả lời "không khả dụng"). Chat Telegram không được cấp công cụ nào, và lỗi nội bộ không còn gửi chi tiết ra Telegram.
- Trang cấu hình: đăng nhập Google (xem `docs/GOOGLE_LOGIN.md`), phiên lưu trên thiết bị, ô nhập API key kiểu "+" (tối đa 100).
- Server không còn sập nếu `key-manager` thiếu `resetHealth` (ghi log cảnh báo).
