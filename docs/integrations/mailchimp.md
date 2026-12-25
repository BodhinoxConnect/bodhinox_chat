# Mailchimp (v2.4-g)

Bodhinox Connect can send the leads it collects to one Mailchimp audience. It is off until the owner turns on `EMAIL_TOOLS_ENABLED`
(web and worker) and the build variable `NEXT_PUBLIC_EMAIL_TOOLS_ENABLED`. Mailchimp is the only email tool for now.

## Connect

1. In Mailchimp: profile menu > **Account & billing** > **Extras** > **API keys** > **Create A Key**. Copy the key. It ends in your
   data centre, for example `...-us21`.
2. In Bodhinox Connect (an admin): **Settings > Integrations > Mailchimp**, paste the key and press **Connect**. The key is checked
   with Mailchimp, then stored encrypted. It is never shown again; to change it, disconnect and connect again (or paste a new one
   when the card says the key stopped working).
3. Choose the **audience** new leads go to. One audience per workspace.

Only keys of the exact form `<32 hex digits>-us<number>` are accepted. Bodhinox only ever calls `https://us<number>.api.mailchimp.com`.

## Where leads come from

- **Web forms.** In a web form's **Settings**, under **Send to Mailchimp**, choose the form's email field and its opt-in field
  ("Email me news", type *opt-in*). A finished form is sent only when the visitor ticked the opt-in. Nothing else about the form changes,
  and the contact in Bodhinox is not updated by this.
- **Flows.** The action **Add to Mailchimp list** sends the contact's email. Ask first with a button or list step ("Can we email you?"),
  then in the action choose its **Consent button** (the "Yes" button); the step cannot be saved without one. Give that button a reply id
  no other button or list row in the flow uses: a flow where several steps share it (say two questions with `btn_1`) cannot go live. It
  only runs when the customer's newest message is their own tap on exactly that button, on the message that step sent in this run,
  within 15 minutes. A tap on
  any other button ("No"), a typed answer or an old tap skips the step (`email_consent_needs_button_tap`) and the flow goes on to its
  next step. A contact without an email is skipped. Each step is its own push, so a later step in the same run still sends after an
  earlier one was skipped (say, before the contact gave an email). On Instagram a tap does not name the message it answers, so
  its reply id and title must both match and it must come after this run asked. The step is skipped when another question with the same
  reply id and title went out in that chat in the 24 hours before the tap: give the consent button its own title.

## Double opt-in

Every new person is added as **pending**: Mailchimp sends them its own confirmation email, and they join the audience only after they
confirm. Bodhinox never adds anyone as subscribed. Bodhinox only adds new people: someone already in the audience is left exactly as
they are (status and name), so a person who unsubscribed is never subscribed again and nobody can rename an existing subscriber through
a form. Sending the same lead twice changes nothing and sends no second email. Audiences with other required fields still take the
lead (only email and first name are sent: the first word of the contact's or form's name, as FNAME).

## What Bodhinox keeps

The **Recent pushes** list on the card shows the last 50 pushes: when, from a form or a flow, and how it ended. It keeps only ids and a
reason code (never the email, name or answers), for 90 days.

| Reason | Meaning |
| --- | --- |
| `no_consent` | The form's opt-in was not ticked. Nothing was sent. |
| `no_email` | No valid email (form answer or the contact's email). |
| `form_changed` | The form's chosen email or opt-in field no longer exists or changed type. Choose the fields again. |
| `refused_by_tool` | Mailchimp would not take this address (it unsubscribed or was cleaned, was permanently deleted, or is not a real address). |
| `key_invalid` | Mailchimp refused the key (or it can no longer be read). Paste a new key. Leads collected until then are listed with this reason and are not sent later. |
| `not_connected` | No audience was chosen. Leads collected until then are listed with this reason and are not sent later. |
| `list_missing` | The chosen audience no longer exists. Choose another. |
| `unreachable` | Mailchimp did not answer after 6 tries. |
| `unexpected_answer` | Mailchimp answered something Bodhinox does not recognise. Nothing was guessed. |

## What it does not do

- Deleting a contact, or a contact opting out here, does **not** remove or unsubscribe them in Mailchimp. Do that in Mailchimp.
- Disconnecting deletes the key and the push log; people already sent stay in Mailchimp. A push that was already being sent checks the
  connection again right before the call, so after a disconnect (or a new key or audience) it sends nothing.
- Only the first 100 audiences of the Mailchimp account can be chosen.
- No tags, no fields other than email and first name (FNAME, when the audience has it), no audience per form or per flow step, no bulk
  export of existing contacts and no retry button.
