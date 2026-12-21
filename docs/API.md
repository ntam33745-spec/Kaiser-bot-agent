# KAISER Render Server API Reference

## Public Endpoints
- `GET /health` — Kiểm tra sống còn cho Render (`{ status: "ok", persistence }`).
- `GET /api/auth/status` — Trạng thái khởi tạo đăng nhập (`needs-claim` | `password` | `env-token`), chế độ lưu trữ DB, cảnh báo khóa mã hóa tạm.
- `POST /api/auth/claim` — Thiết lập mật khẩu quản trị **một lần duy nhất** khi `KAISER_ADMIN_TOKEN` chưa đặt và chưa có mật khẩu trong DB. Trả về `{ token, expiresAt }`.
- `POST /api/auth/login` — Đăng nhập bằng mật khẩu quản trị hoặc `KAISER_ADMIN_TOKEN`. Trả về `{ token, expiresAt }`.
- `POST /api/auth/logout` — Thu hồi session token hiện tại.
- `POST /webhooks/telegram` — Nhận webhook Telegram (bắt buộc header `X-Telegram-Bot-Api-Secret-Token`).

## Protected Endpoints (`Authorization: Bearer <token>`)
- `POST /api/setup/quick` — Lưu nhanh Bot Token (đã xác thực `getMe`), danh sách user ID, danh sách Gemini API key (tối đa 100), System Prompt, model mặc định, bật tự chuyển model khi 503, và tự đăng ký webhook HTTPS.
- `GET /api/overview` — Trạng thái tổng quan, `modelHealth`, `lastFailover`, `activePromptVersion`, logs gần nhất.
- `GET /api/telegram/status`, `POST /api/telegram/set-webhook`, `POST /api/telegram/test-message`
- `GET /api/models`, `PATCH /api/models/:alias`, `POST /api/models/:alias/check`
- `GET /api/keys`, `POST /api/keys`, `POST /api/keys/bulk`, `POST /api/keys/strategy`, `PATCH /api/keys/:id`, `DELETE /api/keys/:id`
- `GET /api/prompt`, `POST /api/prompt`, `POST /api/prompt/restore`
- `GET /api/agents`, `PATCH /api/agents/:role`
- `GET /api/skills`, `PATCH /api/skills/:name`
- `GET /api/runtimes`, `POST /api/runtimes/dispatch`
- `GET /api/memory`
- `GET /api/tasks`, `POST /api/tasks`, `POST /api/tasks/:id/(run|resume|pause|cancel)`
