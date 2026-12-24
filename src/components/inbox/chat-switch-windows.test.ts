// The Inbox keeps one MessageThread for every chat, and a desktop alert can open another chat while a window is open.
// Anything that window sends must not reach the next customer. The unit suite has no DOM, so this reads the source.
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

const source = readFileSync('src/components/inbox/message-thread.tsx', 'utf8');

it('starts a new composer and template picker for each chat', () => {
  for (const name of ['MessageComposer', 'TemplatePicker']) {
    expect(source, name).toMatch(new RegExp(`<${name}\\s(?:\\s*//[^\\n]*\\n)?\\s*key=\\{conversation\\.id\\}`));
  }
});
it('closes every window of the thread when another chat opens', () => {
  const reset = source.match(/if \(windowsFor !== conversationId\) \{([\s\S]*?)\n {2}\}/)?.[1] ?? '';
  const windows = [...source.matchAll(/const \[\w+, (set\w*(?:Open|For))\] = useState/g)].map((m) => m[1])
    // Notes re-read the open chat (keyed); the failed load is already tied to its chat.
    .filter((name) => !['setNotesOpen', 'setLoadFailedFor'].includes(name));
  expect(windows.length).toBeGreaterThan(6);
  for (const name of windows) expect(reset, name).toContain(`${name}(`);
  // Two windows keep their state elsewhere: the WhatsApp block question and the request to call.
  expect(reset).toContain('spam.ask(null)');
  expect(source).toContain('<CallButton key={`call-${conversation.id}`}');
});
