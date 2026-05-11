# A-Dex Backend

Node.js backend for A-Dex Android remote access tool.

## Quick Deploy to Render

1. Fork this repo to GitHub
2. Go to [render.com](https://render.com) → Connect GitHub
3. Create **New PostgreSQL** → Copy connection string
4. Create **New Web Service** → Select this repo
5. Set:
   - **Build Command:** `npm install`
   - **Start Command:** `npm start`
6. Add Environment Variables:
   - `BOT_HMAC_SECRET` = random secret
   - `BOT_WS_TOKEN` = your Discord bot token
   - `OWNER_DISCORD_USER_ID` = your Discord ID
   - `DATABASE_URL` = PostgreSQL connection string

## Local Development

```bash
npm install
npm start
```

## API Endpoints

| Method | Endpoint | Auth | Description |
|--------|----------|------|-------------|
| GET | `/health` | None | Health check |
| GET | `/api/v1/capabilities` | None | List commands |
| POST | `/api/v1/pairing/code` | None | Register device |
| POST | `/api/v1/pairing/claim` | Bot | Claim pairing code |
| POST | `/api/v1/commands` | Bot+Admin | Send command to device |
| GET | `/api/v1/devices` | Bot+Admin | List guild devices |
| POST | `/api/v1/admins` | Bot+Admin | Add guild admin |
| POST | `/api/v1/channel-bindings` | Bot+Admin | Bind device to channel |

## Architecture

```
┌─────────────┐     ┌─────────────┐     ┌─────────────┐
│  Android    │────▶│  Backend    │◄────│  Discord    │
│  App (A-Dex)│◄────│  (Node.js)  │────▶│  Bot        │
└─────────────┘     └─────────────┘     └─────────────┘
      WebSocket          HTTP             WebSocket
```

## Commands Supported

40+ commands including: `apps`, `lock`, `say`, `screenshot`, `files`, `location`, `camerasnap`, `getclipboard`, `recordaudio`, `getwhatsapp`, `lockapp`, `prank_mode`, `scary_mode`, `spoof`, and more.