# OpenRouter agent setup

In AI Agents → Setup, select **OpenRouter**. The preset uses the
existing OpenAI-compatible adapter at `https://openrouter.ai/api/v1`; no new
database schema or environment variable is needed.

Enter the OpenRouter key in the password field, test it, then save. The existing
settings API validates the credentials and encrypts the key with AES-256-GCM
using the server's existing `ENCRYPTION_KEY`. It returns only key availability,
never the key. Do not place a real key in source files or public environment
variables. Changing a compatible API endpoint requires entering its key again.

The default `openrouter/free` selects an available free model automatically.
The **OpenRouter models** list shows every text model in OpenRouter's public
catalogue, paid and free, with its price in US dollars per million tokens
(input / output) and its context size. Search by name or id, turn on **Free
only** to see free models (marked Free; they may be slow or fail at busy
times), pick a row to use it, or copy its id. The list is fetched without the
account key and cached on the server for an hour. If it is unavailable, the
automatic free router remains selectable. A model that is not listed can be
typed in the model id box; any changed model is checked with a one-off test
call before it is saved. Paid models are charged by OpenRouter to the key's
account; the app never switches to a paid model by itself.

Under handoff rules, choose when the AI should answer: **Answer more** (0.35,
the default), **Balanced** (0.5) or **Only when sure** (0.65). An older saved
value is shown as the nearest choice and kept until you pick one. The test chat
beside each agent says what the live agent would do: "Would send", or "Would
hand to a person" with the reason.

If the AI switch or a channel's auto-reply switch is off, or AI is on without a
usable model or key, AI → Activity shows a "skipped" entry once a day per
conversation saying so, so a quiet agent is never a mystery.

Save, open Playground, and send a test prompt. This uses the same configured
provider, conversation history, knowledge retrieval, business prompt, and human
handoff logic as the existing agent. Saving a provider preserves the current
assistant and auto-reply switches. Playground works while the assistant is off;
enable customer auto-replies only when ready.

Free models have request/daily limits, variable latency, and variable availability.
The app distinguishes invalid keys, access policies, exhausted quotas, unavailable
models, and rate limits. It does not retry in a loop or fall back to paid models.
OpenRouter embeddings are not configured by this preset; the existing optional
OpenAI embeddings key or keyword knowledge search continues to apply.

References: [Free router](https://openrouter.ai/docs/guides/routing/routers/free-router),
[limits](https://openrouter.ai/docs/api/reference/limits).
