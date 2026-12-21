# DEPLOYMENT GUIDE

## 1. Create & Push Repository
Upload the contents of `/kaiser/` to your GitHub repository root (e.g. `https://github.com/<you>/kaiser`).

## 2. Provision Cloudflare D1 Database
```bash
npm install
npx wrangler d1 create kaiser-db
# Copy returned database_id into apps/gateway/wrangler.toml
npm run d1:migrate:remote
```

## 3. Configure Worker Secrets (Never Commit!)
```bash
cd apps/gateway
npx wrangler secret put KAISER_MASTER_ENCRYPTION_KEY   # 32+ random bytes base64
npx wrangler secret put KAISER_ADMIN_TOKEN             # high-entropy bearer token
npx wrangler secret put ALLOWED_ORIGIN                 # https://<you>.github.io
npx wrangler secret put TELEGRAM_BOT_TOKEN
npx wrangler secret put TELEGRAM_WEBHOOK_SECRET        # random secret token
npx wrangler secret put TELEGRAM_ALLOWED_USER_IDS      # comma-separated numeric IDs
npx wrangler secret put GITHUB_TOKEN                   # fine-grained repo + actions token
npx wrangler secret put GITHUB_ALLOWED_REPOS           # e.g. owner/repo1,owner/repo2
```

## 4. Deploy Gateway
```bash
npm run gateway:deploy
```

## 5. Register Telegram Webhook
```bash
curl -X POST "https://api.telegram.org/bot<TELEGRAM_BOT_TOKEN>/setWebhook" \
  -H "Content-Type: application/json" \
  -d '{"url":"https://<your-worker>.workers.dev/webhooks/telegram","secret_token":"<TELEGRAM_WEBHOOK_SECRET>"}'
```

## 6. Enable GitHub Pages Dashboard
In GitHub Repository **Settings → Pages → Build and deployment**, select **GitHub Actions**. Pushing to `main` triggers `.github/workflows/deploy-pages.yml`.
