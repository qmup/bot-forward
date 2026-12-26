# bot-forward

Telegram userbot: forward tin nhắn từ một group nguồn, tự động nhận diện các kèo gắn sao (`⭐️`) và chấm/báo kết quả ngay sau khi trận đấu kết thúc.

Có hai cách chạy:

- **Vercel (mặc định):** quét group nguồn và chấm kết quả kèo sao 24/7 mỗi 15 phút (GMT+7).
- **Máy chủ luôn bật (PM2):** forward realtime 24/7 + cron chấm kết quả kèo sao mỗi 15 phút.

## Cài đặt

```bash
npm install
cp .env.example .env
```

Điền `API_ID`, `API_HASH` (từ [my.telegram.org](https://my.telegram.org)), `PHONE`, `SESSION`, `FOOTBALL_DATA_TOKEN` (từ [football-data.org](https://www.football-data.org/)), và tuỳ chọn `API_FOOTBALL_KEY` (gói Free 100 req/ngày tại [dashboard.api-football.com](https://dashboard.api-football.com/) làm fallback cho J-League, Saudi Pro League, K-League, AFC...).

Lấy session / chọn group nguồn:

```bash
npm run get-id
```

Copy session string vào `.env` (`SESSION=`). Source/target IDs nằm trong `src/config.js`.

## Vercel

Push lên `main` sẽ tự deploy. Schedules khai báo trong `vercel.json`:

- `forwarder` — `*/15 * * * *`, `Asia/Ho_Chi_Minh`, gọi `/api/forward`
- `pick-grader` — `*/15 * * * *`, `Asia/Ho_Chi_Minh`, gọi `/api/grade`

Hobby chạy mỗi lượt trễ tối đa 15 phút. Lượt đầu tiên sau khi bot nghỉ chỉ đánh dấu mốc, không chuyển tin cũ. Mỗi lượt xử lý tối đa 20 tin, file trên 20 MB được thay bằng link tới tin gốc (`src/config.js`).

Biến môi trường trên Vercel: `API_ID`, `API_HASH`, `SESSION`, `FOOTBALL_DATA_TOKEN`, `CRON_SECRET`, và `KV_REST_API_URL` / `KV_REST_API_TOKEN` (Upstash Redis, lưu ID tin đã chuyển).

Chạy thử một lượt:

```bash
vercel schedules invoke forwarder
vercel schedules invoke pick-grader
```

Đổi `SESSION` hoặc ID nhóm: cập nhật env trên Vercel / `src/config.js`, rồi deploy lại.

## Máy chủ luôn bật (PM2)

```bash
npm start                 # forwarder realtime
npm run grade -- --dry-run # chạy thử chấm kèo (không gửi Telegram)
npm run grade             # chấm & gửi kết quả kèo sao (chạy tay)
pm2 start ecosystem.config.js
```

- `forward-bot` — process dài, lắng nghe group nguồn
- `pick-grader` — cron `*/15 * * * *` (24/7 mỗi 15 phút)

Không chạy cả Vercel và PM2 cùng lúc, nếu không tin sẽ bị gửi hai lần.

Không commit file `.env`. Session string đủ quyền vào tài khoản Telegram.
