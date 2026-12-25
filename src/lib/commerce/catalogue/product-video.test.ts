import { describe, expect, it } from 'vitest';
import { productVideo } from './product-video';

describe('product video address', () => {
  it('takes an https mp4 or webm file and YouTube or Vimeo pages', () => {
    expect(productVideo('https://cdn.example.com/clip.mp4')).toEqual({ kind: 'file', url: 'https://cdn.example.com/clip.mp4' });
    expect(productVideo('https://cdn.example.com/a/clip.WEBM?v=2')?.kind).toBe('file');
    expect(productVideo('https://www.youtube.com/watch?v=dQw4w9WgXcQ')?.kind).toBe('youtube');
    expect(productVideo('https://youtu.be/dQw4w9WgXcQ')?.kind).toBe('youtube');
    expect(productVideo('https://vimeo.com/123456789')?.kind).toBe('vimeo');
  });
  it('refuses anything else', () => {
    for (const bad of ['http://cdn.example.com/clip.mp4', 'https://cdn.example.com/page.html', 'https://localhost/clip.mp4', 'https://127.0.0.1/clip.mp4',
      'https://user:pw@cdn.example.com/clip.mp4', 'https://www.youtube.com/', 'https://vimeo.com/about', 'javascript:alert(1)', '', null, 5])
      expect(productVideo(bad)).toBeNull();
  });
});
