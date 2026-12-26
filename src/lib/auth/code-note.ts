/** The LoginPage text for a second step that is a code sent to the person, shown on the login and reset pages. */
export function codeNoteKey(method: string | null | undefined, sent: boolean | undefined) {
  if (method === 'whatsapp') return sent ? 'whatsappCodeSent' as const : 'codeNotDelivered' as const;
  if (method === 'sms') return sent ? 'smsCodeSent' as const : 'codeNotDelivered' as const;
  return sent ? 'emailCodeSent' as const : 'emailCodeNotSent' as const;
}
