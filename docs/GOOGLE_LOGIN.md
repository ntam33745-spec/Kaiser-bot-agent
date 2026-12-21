# Đăng nhập Google cho trang cấu hình bot

Mỗi điện thoại/trình duyệt chỉ cần đăng nhập Google **một lần**; phiên được ghi nhớ trên thiết bị (30 ngày) và vẫn dùng được sau khi Render khởi động lại.

## Thiết lập
1. Vào https://console.cloud.google.com → APIs & Services → Credentials → **Create Credentials → OAuth client ID** → loại **Web application**.
2. Ở **Authorized JavaScript origins** thêm địa chỉ Render của bạn, ví dụ `https://kaiser-bot.onrender.com`.
3. Trên Render → Environment, thêm 2 biến (cần **cả hai**):
   - `GOOGLE_CLIENT_ID` = Client ID vừa tạo
   - `KAISER_ALLOWED_GOOGLE_EMAILS` = email được phép, ngăn cách bằng dấu phẩy
4. Deploy lại. Trang đăng nhập sẽ có nút "Sign in with Google"; mật khẩu quản trị vẫn dùng được làm phương án dự phòng.

Chỉ email đã xác minh **và** nằm trong danh sách mới vào được. Bấm "Đăng xuất" sẽ xóa phiên đã lưu trên thiết bị đó.
