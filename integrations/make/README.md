# Bodhinox Connect for Make (draft for the Make editor)

Sources for a Make custom app, to paste into Make's web editor. **Draft:** they were written from Make's documentation and
their structure is tested here (`npm test`), but nobody has run them in Make yet. The operation list is in
`../operations.json`.

They are not a deployable bundle: Make writes its own file layout when it syncs with GitHub.

## Pasting it in

Create an app in Make (Custom apps), then:

| File | Where it goes |
| --- | --- |
| `app/base.json` | Base |
| `app/connection.json` | A new **Basic** connection: `parameters` and `communication` in their own tabs |
| `app/rpcs/*.json` | One remote procedure each, named as in `name`, with the connection |
| `app/webhook.json` | A new **dedicated, attached** webhook: `parameters`, `communication`, `attach` and `detach` in their own tabs |
| `app/modules/*.json` | One module each, of the kind in `type`: `communication`, `static_parameters`, `mappable_parameters`, `interface`, `samples` |

Make gives the connection and the webhook names of its own (such as `bodhinox-connect-1`). Choose them in the module's
settings; the names in the files only say which belongs where.

## Check after pasting

1. The connection takes a real key and shows the workspace's name.
2. The three lists fill, also past the first 100 rows.
3. **Watch Events** subscribes (the webhook appears in Settings > API & webhooks), receives an event, and the webhook is
   gone after it is deleted in Make.
4. **Create or Update Contact** changes the name of a contact that is already there, and keeps a name you leave empty.
5. Each action on a test contact, and the logs: the key and the webhook's secret must not be readable in them.

## Good to know

- **Deliveries are not signature-checked in Make.** A Make webhook cannot compute an HMAC over the raw body without custom
  code. The webhook's address is the secret: do not share it.
- **Never repeat a send.** A failed send step stops with a RuntimeError, so Make does not store it and run it again. Keep
  it so: the message may have gone out.
- **Find Contact by Phone** fails with a `DataError` for an unknown number, because Make treats every 404 as an error. Add
  an error handler to go on without a contact.
