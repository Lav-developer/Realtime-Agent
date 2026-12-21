# Realtime Agent development

- Node.js + Express + Socket.IO, vanilla client in public/.
- Public IDs are never authentication credentials. Use server-issued signed guest identity and a separate host grant; never trust client role, id or room membership.
- Never place a host code or signing secret in a client bundle, commit, test production fixture or log.
- Default room: General. Only hosts create public rooms. Joining a room must not create it. Internal Socket.IO room keys have a separate namespace.
- Use authenticated attachment transfer and check room access before any download.
- Render user content with textContent and element builders, not user-controlled innerHTML.
- Keep persistence opt-in and backward compatible with public history. Run npm run check, npm test, and npm run test:browser before merging.
