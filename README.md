# Realtime Agent · Live help workspace

A real-time community support application running on Node.js, Express and Socket.IO. Guests join without creating an account; authenticated hosts manage support sessions, channels and conversations. The client is responsive, vanilla HTML/CSS/JavaScript and has no build step.

## Features

- Live presence, connection quality, public channels, private DMs, help requests and offline host queue.
- Replies, reactions, editing, moderation deletion, typing, read receipts, mentions, unread states and reconnect.
- Host management panel: announcements, workspace pause, channel locks, ten-minute guest mute/unmute, pin/unpin, and resolve/reopen help conversations.
- Signed server-generated device identity, separate 12-hour host grants, server-side host-code verification, bounded login attempts, authenticated uploads and room-authorized attachment viewing.
- Message acknowledgement and idempotent retry within retained history, per-tab room drafts, older-history loading, search of loaded messages, JSON export.
- Mobile navigation, light/dark themes, notifications and keyboard shortcuts.
- Persistence is **opt-in**; chat history, help queue, announcements, channel state, upload metadata and mute expiry can be recovered across restarts when configured on durable storage.

## Start locally

Node 20+ is recommended (CI also runs Node 22).

```sh
npm ci
npm start
```

Open http://localhost:3000. For host login, expand **I am hosting this session** and enter your configured access code.

```sh
npm run check
npm test
npx playwright install chromium
npm run test:browser
```

The browser smoke test operates two actual browser sessions (host and mobile guest), including file transfer and private help. Use `CHROMIUM_PATH` to point to an existing browser executable.

## Reset a forgotten host PIN

1. In the hosting provider dashboard select the running **backend service**.
2. Set its secret environment variable `HOST_CODE` to a new strong code (maximum 64 characters). Never commit it to GitHub, client code or public configuration.
3. Save, then restart or redeploy that process.
4. Reopen the site, choose **I am hosting this session**, and use the new value.

A wrong code now keeps the login screen open with a clear error; it does not silently join as a guest. Rotation invalidates previous host grants. The legacy server-held digest is retained for existing installations that have not configured HOST_CODE, but production operators should override it with their own secret; the old default is not a recovery code.

## Deployment configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | 3000 | HTTP/Socket.IO port |
| `HOST` | 0.0.0.0 | Bind address |
| `HOST_CODE` | legacy server digest | Set a unique long secret before deploying |
| `SESSION_SECRET` | generated key | Strong stable signing key; set a random 32+ byte value for deployments |
| `CORS_ORIGIN` | * | Comma-separated allowed origins; restrict to your actual origin in production |
| `ENABLE_PERSISTENCE` | false | Persist application state in JSON |
| `DATA_DIR` | ./data | Durable writable state directory |
| `UPLOADS_DIR` | ./uploads | Durable writable attachment directory |
| `TRUST_PROXY_HOPS` | unset | Configure only when you know the exact trusted reverse-proxy hop count |
| `MAX_CONNECTIONS` | 500 | Concurrent Engine.IO connection capacity |
| `MAX_UPLOAD_BYTES` | 536870912 | Total attachment storage budget in bytes |

Use the host dashboard's environment settings (or export variables before `npm start`). The example file documents configuration; Node does not implicitly load it. Serve the application via HTTPS. The Node process must support long-running Socket.IO connections; static-only hosts and request-based serverless functions are not suitable.

For durable usage, mount persistent directories for both DATA_DIR and UPLOADS_DIR. Back up both together, along with SESSION_SECRET (store separately from public code). If SESSION_SECRET is not set and persistence is enabled, the server generates a private signing key in DATA_DIR/session.key. Do not delete or share this key. Without persistence or a stable SESSION_SECRET, identity tokens cannot survive a server restart.

Optional Docker deployment:

```sh
docker build -t realtime-agent .
docker run --rm -p 3000:3000 --env-file .env \
  -v agent-data:/app/data -v agent-uploads:/app/uploads realtime-agent
```

Keep secrets in hosting secret settings or an ignored local .env. The container runs as a non-root user; ensure mounted directories are writable.

## Upgrade and rollback notes (v2 → v3)

- The server no longer trusts browser-supplied public user IDs. Old unsigned identities **cannot be safely migrated automatically**: on the first v3 visit, users receive new signed identities, so pre-upgrade DMs tied to old IDs may be inaccessible. Retained public history remains compatible. Back up persisted state first; do not delete it. This is a deliberate security migration.
- Existing `HOST_CODE` continues to work. Set a new secret if forgotten. Hosts may need to enter it after the upgrade or after a grant expires.
- Keep a single Node process (the state and event routing are local). Graceful SIGINT/SIGTERM saves enabled persistence and closes sockets; a crash can still lose the latest debounced writes.
- Files now require authenticated room access to view/download. Older clients must reload the application to obtain the new client protocol.
- Preserve data/uploads across rollback. Before reverting to v2, be aware that it does not enforce the new identity and private-file controls.
- Verify `/api/health`, host login, public messaging, a private help request, and attachment download after deployment.

## Operational limits and privacy

- Up to 150 retained public/DM conversations per process, 400 messages per room, a page size of 250 initial / 100 older messages, 200 pending help requests, and a configurable upload disk budget. Archive state externally if your community outgrows these limits.
- Attachments are capped at 8 MB and allow-listed. File signatures are checked where applicable; this is **not** antivirus scanning. Never execute untrusted downloads.
- Guests are browser/device identities, not verified person-level accounts. Clearing browser storage loses access to that identity. Host grants are separate from guest identity and stored per tab.
- The server enforces membership but does not provide end-to-end encryption. The deployment operator can read stored data. HTTPS is required for transport protection. Export includes loaded messages only; do not export conversations you do not have permission to retain.
- The app is intentionally single-instance, without a database, distributed queue or cross-device recovery. No third-party sign-in provider or fake integrations are included.

## Source layout

- `server.js`: HTTP endpoints, authenticated realtime events, channels, groups, moderation, help and attachments
- `lib/hostAuth.js` and `lib/session.js`: host verification and signed identity/grants
- `lib/store.js`: optional atomic JSON snapshots and signing key
- `public/`: responsive client
- `test/`, `scripts/browser-smoke.js`: security, persistence and integration checks
