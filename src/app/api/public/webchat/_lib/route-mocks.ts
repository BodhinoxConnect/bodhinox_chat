// Test-only: the mocked libraries the website chat route tests share (imported by vi.mock factories).
import { vi } from 'vitest';
import { DEFAULT_APPEARANCE } from '@/lib/webchat/appearance';
import { DEFAULT_DISPLAY_RULES } from '@/lib/webchat/display-rules';

export const KEY = 'wk_abcdefghijklmnopqrstuvwx';
export const TOKEN = `wv_${'A'.repeat(43)}`;
export const GATE = { accountId: '11111111-1111-4111-8111-111111111111', widgetId: '22222222-2222-4222-8222-222222222222',
  allowedDomains: ['shop.example.com'], visitorUploads: false, away: false, appearance: DEFAULT_APPEARANCE, unbranded: false,
  displayRules: DEFAULT_DISPLAY_RULES };
export const APP = 'https://app.test';

export const mocks = {
  widgetGate: vi.fn(),
  openSession: vi.fn(),
  ingestWebchatMessage: vi.fn(),
  listVisitorMessages: vi.fn(),
  markVisitorRead: vi.fn(),
  limitBurst: vi.fn(),
  limitConfig: vi.fn(),
  limitSessionIp: vi.fn(),
  limitSessionVisitor: vi.fn(),
  limitMessageIp: vi.fn(),
  limitMessageVisitor: vi.fn(),
  limitPoll: vi.fn(),
  limitRead: vi.fn(),
};

export function resetMocks(): void {
  for (const fn of Object.values(mocks)) fn.mockReset();
  mocks.widgetGate.mockResolvedValue(GATE);
  mocks.limitBurst.mockReturnValue(null);
  mocks.limitConfig.mockReturnValue(null);
  mocks.limitSessionIp.mockResolvedValue(null);
  mocks.limitSessionVisitor.mockResolvedValue(null);
  mocks.limitMessageIp.mockResolvedValue(null);
  mocks.limitMessageVisitor.mockResolvedValue(null);
  mocks.limitPoll.mockReturnValue(null);
  mocks.limitRead.mockReturnValue(null);
}

export const calledAny = () => Object.values(mocks).some((fn) => fn.mock.calls.length > 0);

export function post(path: string, body: unknown, headers: Record<string, string> = {}): Request {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return new Request(`${APP}/api/public/webchat/${path}`, { method: 'POST', body: text,
    headers: { origin: APP, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json', ...headers } });
}

export const params = (key = KEY) => ({ params: Promise.resolve({ key }) });

/** No response body may carry the account id, the widget name or a token hash. */
export async function expectNoLeak(response: Response): Promise<string> {
  const text = await response.clone().text();
  for (const secret of [GATE.accountId, GATE.widgetId, 'Shop widget', 'a'.repeat(64)]) {
    if (text.includes(secret)) throw new Error(`response leaks ${secret}`);
  }
  return text;
}
