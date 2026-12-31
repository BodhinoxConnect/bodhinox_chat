// A06 (130): only an instagram.com post, reel or TV link is a post link.
import { describe, expect, it } from 'vitest';

import { postLinkCode } from './post-link';

describe('postLinkCode', () => {
  it('reads the code of each form, with or without extra data', () => {
    for (const link of ['https://www.instagram.com/p/DAbc_1-xY/', 'http://instagram.com/reel/DAbc_1-xY', 'instagram.com/tv/DAbc_1-xY/?igsh=MWx0&img_index=2', ' www.instagram.com/p/DAbc_1-xY#x ']) {
      expect(postLinkCode(link), link).toBe('DAbc_1-xY');
    }
  });

  it('refuses every other address', () => {
    for (const link of [null, undefined, '', 'price', 'https://instagram.com/shop/', 'https://instagram.com/stories/shop/123456/', 'https://instagram.com.evil.example/p/DAbc123/',
      'https://evil.example/instagram.com/p/DAbc123/', 'https://instagram.com@evil.example/p/DAbc123/', 'javascript:instagram.com/p/DAbc123', 'ftp://instagram.com/p/DAbc123',
      'https://instagram.com/p/', 'https://instagram.com/p/a/b', 'https://instagram.com/p/DAbc123/embed', 'https://l.instagram.com/p/DAbc123', `instagram.com/p/DAbc123?${'x'.repeat(500)}`]) {
      expect(postLinkCode(link), String(link)).toBeNull();
    }
  });
});
