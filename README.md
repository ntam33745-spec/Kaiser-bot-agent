# KAISER — Autonomous Multi-Model AI Agent Harness (Render Edition)

Nền tảng AI Agent mô-đun chạy trực tiếp trên **Render (Node.js 22 + PostgreSQL)**:
- **Trang web cấu hình tích hợp sẵn** ngay trên cùng địa chỉ Render: thiết lập mật khẩu quản trị lần đầu, dán **Telegram Bot Token**, **danh sách tới 100 Gemini API Key**, chỉnh **System Prompt**, bấm **Lưu & Kích Hoạt Bot** là chạy.
- **Tự động chuyển đổi Model khi Gemini lỗi HTTP 503**: chuyển ngay giữa `helium` → `argon` → `neon` → `carbon`, đưa model quá tải vào cooldown 60 giây mà không hạ điểm hay xoay vòng API key khỏe.
- **System Prompt có phiên bản**: gửi kèm `systemInstruction` vào mọi lệnh gọi Gemini, xem/cập nhật qua web hoặc lệnh Telegram `/prompt`.
- **Bảo mật mặc định**: mật khẩu quản trị băm `scrypt`, session Bearer token chỉ giữ trong RAM trình duyệt, Bot Token/Webhook Secret/API keys mã hóa AES-256-GCM trong PostgreSQL bằng truy vấn tham số hóa, xác thực webhook Telegram bằng `X-Telegram-Bot-Api-Secret-Token`.

## Cấu trúc chính
- `apps/server/` — Máy chủ Node.js 22 (REST API, Telegram Webhook, PostgreSQL store, phục vụ web UI)
- `apps/dashboard/` — Giao diện **KAISER Bot Studio**
- `apps/telegram/` — Bộ xử lý lệnh Telegram (`/start`, `/help`, `/status`, `/models`, `/prompt`, `/keys`, `/tasks`, ...)
- `packages/` — 12 gói lõi (harness, key-manager, model-providers, session-memory, skills, mcp, tools, subagents, planning, execution, verification, agent-core)
- `database/schema.postgres.sql` — Lược đồ PostgreSQL tự khởi tạo khi chạy server
- `render.yaml` & `Dockerfile` — Cấu hình triển khai một chạm lên Render

## Triển khai nhanh
Xem hướng dẫn đầy đủ trong [docs/RENDER_DEPLOY.md](docs/RENDER_DEPLOY.md).

## Chạy thử & kiểm tra cục bộ
```bash
npm test
npm start
```
Mở `http://localhost:3000` sau khi chạy `npm start`. (Khi chưa đặt `DATABASE_URL`, server tự chạy bằng bộ nhớ RAM tạm để dễ thử nghiệm cục bộ.)

## Chat web dùng Puter.js (User-Pays)
- `/` : đăng nhập Puter rồi chat. Chi phí AI tính vào hạn mức của từng người dùng, không cần API key.
- `/admin` : Bot Studio cũ (runtimes, skills, sub-agents, task, prompt...). Không còn dùng Gemini API key: Telegram chỉ gửi link sang trang chat.
- `/api/public/prompt` trả System Prompt đang dùng cho mọi người, không đặt thông tin bí mật trong đó.
- Nâng cấp thêm: toàn bộ logic chat ở `apps/dashboard/chat.js`.
