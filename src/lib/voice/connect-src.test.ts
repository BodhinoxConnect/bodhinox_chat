import { describe, expect, it } from 'vitest';
import { voiceConnectSources, voiceLivekitUrl } from './connect-src';

const sources = (url: string | undefined, flag: string | undefined) =>
  voiceConnectSources({ NEXT_PUBLIC_VOICE_AGENT_ENABLED: flag, NEXT_PUBLIC_VOICE_LIVEKIT_URL: url });
const on = (url: string | undefined) => sources(url, 'true');

describe('voiceConnectSources (ca1-e 3.9)', () => {
  it('adds the socket address and the same host over https when the switch is on', () => {
    expect(on('wss://bodhinox-ab12.livekit.cloud')).toEqual(['wss://bodhinox-ab12.livekit.cloud', 'https://bodhinox-ab12.livekit.cloud']);
    expect(on('wss://bodhinox-ab12.india.rtc.livekit.cloud')).toEqual([
      'wss://bodhinox-ab12.india.rtc.livekit.cloud', 'https://bodhinox-ab12.india.rtc.livekit.cloud',
    ]);
  });

  it.each([undefined, '', 'false', 'TRUE', 'True', '1', ' true', 'true '])('adds nothing while the switch is %j', (flag) => {
    expect(sources('wss://bodhinox-ab12.livekit.cloud', flag)).toEqual([]);
  });

  it.each([
    ['empty', ''],
    ['missing', undefined],
    ['http', 'http://bodhinox.livekit.cloud'],
    ['https', 'https://bodhinox.livekit.cloud'],
    ['ws', 'ws://bodhinox.livekit.cloud'],
    ['a path', 'wss://bodhinox.livekit.cloud/rtc'],
    ['a trailing slash', 'wss://bodhinox.livekit.cloud/'],
    ['a query', 'wss://bodhinox.livekit.cloud?x=1'],
    ['a port', 'wss://bodhinox.livekit.cloud:443'],
    ['a foreign host', 'wss://example.com'],
    ['a look-alike host', 'wss://evil.livekit.cloud.example'],
    ['a look-alike ending', 'wss://evil.example/.livekit.cloud'],
    ['a name before the host', 'wss://bodhinox.livekit.cloud@evil.example'],
    ['a wildcard', 'wss://*.livekit.cloud'],
    ['the bare domain', 'wss://livekit.cloud'],
    ['two labels', 'wss://a.b.livekit.cloud'],
    ['another region path', 'wss://bodhinox.us.rtc.livekit.cloud'],
    ['capitals', 'wss://Bodhinox.livekit.cloud'],
    ['a second source', "wss://bodhinox.livekit.cloud https://evil.example"],
    ['a directive', "wss://bodhinox.livekit.cloud; script-src *"],
    ['a line break', 'wss://bodhinox.livekit.cloud\n'],
    ['a leading space', ' wss://bodhinox.livekit.cloud'],
    ['a label that is too long', `wss://${'a'.repeat(64)}.livekit.cloud`],
  ])('adds nothing for %s', (_name, url) => {
    expect(on(url)).toEqual([]);
    expect(voiceLivekitUrl(url)).toBeNull();
  });

  it('gives the address back unchanged', () => {
    expect(voiceLivekitUrl('wss://bodhinox-ab12.livekit.cloud')).toBe('wss://bodhinox-ab12.livekit.cloud');
  });
});
