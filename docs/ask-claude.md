# Ask Claude

Ask a question from the homepage (or Settings) and Tasky starts a Claude Code
session in the user's own claude.ai account by firing a routine they created.
Code: `convex/askClaude.ts`; UI: Settings → Ask Claude and the homepage's
**Ask Claude** button (`homepage/src/rendering/ask.ts`).

```
homepage button ──POST /api/ask──▶ Worker (session + origin check)
        │ signed, with the session's user ID
        ▼
Convex POST /api/homepage/ask ──▶ claudeAsks row ──▶ routine fire API
        ◀── { status: "started", sessionUrl } ◀── claude.ai session link
```

- One routine per user (`askClaudeConfigs`). The token is encrypted with
  `API_KEYS_ENCRYPTION_SECRET` and is never returned to a client.
- A fire always uses the routine stored for the authenticated user ID. No
  request field can select another user's routine, so one account cannot use
  another's Claude identity.
- The session has the connectors saved on the routine. The fire API cannot add
  or change connectors per request.
- Each ask is its own session, so several can run at once. Tasky allows 20 asks
  per user per hour (the routine API allows 30 fires per routine per hour).
- A fire has no idempotency key. The homepage sends a retry key per question so
  a repeated request returns the first result instead of a second session.
- Tasky cannot read a session: the routine API has no way to fetch a session's
  output or send it a message. Instead the routine sends its answer back with
  the MCP tool `answerAskClaude({ askId, answer })`, which only accepts an
  answer for an ask owned by the calling session's user. The homepage chat and
  Settings show that answer; longer follow-ups happen in the session on
  claude.ai.
- Tasky stores the question, the selected context, the answer and the session
  link for 90 days.
- Only `https://claude.ai/` session links are stored or shown.

## Setup

1. Create a routine at <https://claude.ai/code/routines> using the prompt shown
   in Settings → Ask Claude. Leave the Tasky connector attached.
2. Add an **API** trigger, copy the fire URL and generate a token.
3. Paste both into Settings → Ask Claude and save.
4. Click **Check connector**.

## Connector check

The check fires the routine with a one-time code and asks it to call the MCP
tool `confirmAskClaude` with that code. Settings shows the connector as
verified only when the call arrives through an MCP session belonging to the
same Tasky user, within 30 minutes. The code is stored hashed and is never sent
to a browser. Saving a different routine or token clears the verification.

If the check never completes, the routine is missing the Tasky connector, its
prompt does not handle the check, or the connector is signed in as a different
Tasky account.
