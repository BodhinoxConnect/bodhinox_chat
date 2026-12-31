/** The LoginPage text for a second step that is a code sent to the person, shown on the login and reset pages. */
export function codeNoteKey(method: string | null | undefined, sent: boolean | undefined, limited?: boolean) {
  // A code to the phone that a send limit refused: a minute later is no better.
  if (limited && !sent && (method === 'whatsapp' || method === 'sms')) return 'codeLimited' as const;
  if (method === 'whatsapp') return sent ? 'whatsappCodeSent' as const : 'codeNotDelivered' as const;
  if (method === 'sms') return sent ? 'smsCodeSent' as const : 'codeNotDelivered' as const;
  return sent ? 'emailCodeSent' as const : 'emailCodeNotSent' as const;
}
