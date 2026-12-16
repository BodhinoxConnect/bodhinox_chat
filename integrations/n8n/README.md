# n8n-nodes-bodhinox-connect

n8n community nodes for Bodhinox Connect: **Bodhinox Connect** (send WhatsApp messages, work with contacts, start flows)
and **Bodhinox Connect Trigger** (14 events).

## Use

1. In n8n, open Settings > Community nodes > Install and enter `n8n-nodes-bodhinox-connect` (once it is published).
2. In Bodhinox Connect, an admin creates an API key in Settings > API keys with the scopes `contacts:read`,
   `contacts:write`, `messages:send`, `webhooks:manage`, `templates:read` and `flows:read`.
3. Add a **Bodhinox Connect API** credential in n8n with that key.

The credential's address must start with `https://`: the key is never sent to any other. The trigger needs an n8n address
that is public and starts with `https://`.

**Leave "Retry On Fail" off for the send operations and Start Flow without an idempotency key.** If the answer to a send
was lost, the message may have gone out, and trying again can send it twice.

The trigger checks the signature of every delivery and answers 401 to one it cannot verify. The contact, tag, assignment,
closing and deal events can be chosen only where the installation offers them.

n8n keeps the trigger's signing secret in the workflow's own data, which can be part of an exported workflow. Do not share
the export of an active workflow; deactivate it first, which removes the secret.

## Develop

```bash
npm ci
npm test   # builds to dist/, no network
```

To try it in a local n8n: `npm run build`, `npm link`, then `npm link n8n-nodes-bodhinox-connect` in `~/.n8n/custom`.

## For the owner: publishing

Not published yet. Publish with an npm account that belongs to the company (`npm publish`), try it on a real n8n, then
submit it for verification in n8n's creator portal. n8n's rules for verified nodes change; read them before submitting.
