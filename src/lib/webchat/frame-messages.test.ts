// v1.2-w4: the chat frame ships a small catalogue, not the whole one.
import { describe, expect, it, vi } from 'vitest';
import en from '../../../messages/en.json';
import es from '../../../messages/es.json';
import ko from '../../../messages/ko.json';
import pt from '../../../messages/pt.json';
import { clientMessages, FRAME_NAMESPACES, frameMessages, HANDOFF_NAMESPACES } from './frame-messages';

describe('frameMessages', () => {
  it('keeps only the listed namespaces', () => {
    expect(Object.keys(frameMessages(en)).sort()).toEqual([...FRAME_NAMESPACES].sort());
    expect(frameMessages({ Other: {}, WebchatWidget: { a: 'b' } })).toEqual({ WebchatWidget: { a: 'b' } });
  });

  it('is far smaller than the catalogue', () => {
    expect(JSON.stringify(frameMessages(en)).length * 50).toBeLessThan(JSON.stringify(en).length);
  });

  it.each([['en', en], ['es', es], ['ko', ko], ['pt', pt]])('every namespace exists in %s with the same keys as en', (_l, catalogue) => {
    for (const name of FRAME_NAMESPACES) {
      const ns = (catalogue as Record<string, Record<string, unknown>>)[name];
      expect(ns, name).toBeTruthy();
      expect(Object.keys(ns).sort()).toEqual(Object.keys((en as Record<string, Record<string, unknown>>)[name]).sort());
    }
  });

  it('the new Webchat.settings keys exist in every locale', () => {
    const keys = Object.keys(en.Webchat.settings).sort();
    for (const catalogue of [es, ko, pt]) expect(Object.keys(catalogue.Webchat.settings).sort()).toEqual(keys);
  });
});

describe('clientMessages (root layout helper)', () => {
  it('passes the full catalogue while the switch is off without reading the request headers', async () => {
    vi.stubEnv('WEBCHAT_ENABLED', '');
    const read = vi.fn(async () => '1');
    expect(await clientMessages(en, read)).toBe(en);
    expect(read).not.toHaveBeenCalled();
    vi.unstubAllEnvs();
  });

  it('gives the phone app\'s hand-off page only its own texts, and only while that switch is on', async () => {
    vi.stubEnv('WEBCHAT_ENABLED', '');
    vi.stubEnv('MOBILE_HANDOFF_ENABLED', 'true');
    const handoff = await clientMessages(en, async () => 'handoff');
    expect(Object.keys(handoff).sort()).toEqual([...HANDOFF_NAMESPACES].sort());
    expect(await clientMessages(en, async () => '1')).toBe(en);
    expect(await clientMessages(en, async () => null)).toBe(en);
    vi.stubEnv('WEBCHAT_ENABLED', 'true');
    vi.stubEnv('MOBILE_HANDOFF_ENABLED', '');
    expect(await clientMessages(en, async () => 'handoff')).toBe(en);
    vi.unstubAllEnvs();
  });

  it('trims only for the exact marker while the switch is on', async () => {
    vi.stubEnv('WEBCHAT_ENABLED', 'true');
    expect(await clientMessages(en, async () => null)).toBe(en);
    expect(await clientMessages(en, async () => 'yes')).toBe(en);
    expect(Object.keys(await clientMessages(en, async () => '1'))).toHaveLength(FRAME_NAMESPACES.length);
    vi.unstubAllEnvs();
  });
});
