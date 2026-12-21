# Hướng dẫn triển khai KAISER lên Render

## 1. Đưa repo lên GitHub
Tạo một repository mới trên GitHub và upload **toàn bộ nội dung bên trong thư mục `kaiser/`** (không cần thư mục Android ở bên ngoài).

## 2. Triển khai tự động trên Render (Blueprint)
1. Đăng nhập [Render](https://render.com) → chọn **New +** → **Blueprint**.
2. Kết nối tới repo GitHub vừa tạo. Render sẽ tự đọc file `render.yaml` và tạo:
   - Web Service: `kaiser-bot` (Docker Node.js 22)
   - Database: `kaiser-db` (PostgreSQL miễn phí, tự nối `DATABASE_URL`)
   - Tự sinh khóa mã hóa `KAISER_MASTER_ENCRYPTION_KEY`
3. Bấm **Apply** và chờ khoảng 2–3 phút để build xong.

## 3. Kích hoạt Bot ngay trên Website
1. Mở địa chỉ Render của bạn: `https://<ten-service>.onrender.com`.
2. Lần đầu vào web, tạo **mật khẩu quản trị** (tối thiểu 8 ký tự).
3. Ở màn **Cấu Hình Nhanh Bot**:
   - Dán **Telegram Bot Token** (từ `@BotFather`).
   - Dán **Telegram User ID** của bạn để giới hạn quyền dùng bot.
   - Dán **danh sách Gemini API Keys** (mỗi dòng 1 key, tối đa 100 key).
   - Giữ bật **Tự động chuyển sang model Gemini khác khi gặp HTTP 503**.
   - Chỉnh **System Prompt** nếu muốn.
   - Bấm **Lưu & Kích Hoạt Bot**.

Server sẽ tự xác thực Bot Token, mã hóa toàn bộ token/key bằng AES-256-GCM vào PostgreSQL, lưu System Prompt, và tự đăng ký Telegram webhook tại `https://<ten-service>.onrender.com/webhooks/telegram`.

## Lưu ý gói Render miễn phí
- Web Service gói Free sẽ ngủ sau ~15 phút không truy cập; tin nhắn Telegram đầu tiên sau khi ngủ có thể mất 30–60 giây để đánh thức server.
- Nên giữ PostgreSQL (`kaiser-db`) đi kèm để Bot Token, API keys, model config và lịch sử prompt không bị mất khi deploy lại.
- Biến môi trường `KAISER_ADMIN_TOKEN` (tùy chọn) sẽ ghi đè màn hình mật khẩu nếu bạn muốn đăng nhập bằng mã cố định.
