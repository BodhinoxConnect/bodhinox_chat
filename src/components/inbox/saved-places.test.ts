import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { forgetPlaces, loadPlaces, readMapPoint, storePlaces } from './saved-places';

/** A browser's storage: the stored keys are its own properties, the methods are not. */
class FakeStorage {
  [key: string]: unknown;
  getItem(key: string) { return (this[key] as string | undefined) ?? null; }
  setItem(key: string, value: string) { this[key] = value; }
  removeItem(key: string) { delete this[key]; }
}
beforeEach(() => { vi.stubGlobal('localStorage', new FakeStorage()); });
afterEach(() => { vi.unstubAllGlobals(); });

describe('forgetPlaces', () => {
  it('removes the saved places of every workspace and nothing else', () => {
    const place = { id: 'p', name: 'Shop', latitude: 17.41, longitude: 78.45 };
    storePlaces('a', [place]);
    storePlaces('b', [place]);
    localStorage.setItem('theme', 'dark');
    expect(loadPlaces('a')).toEqual([place]);
    forgetPlaces();
    expect([loadPlaces('a'), loadPlaces('b')]).toEqual([[], []]);
    expect(localStorage.getItem('theme')).toBe('dark');
  });
  it('does not stop a sign-out when the browser blocks storage', () => {
    vi.stubGlobal('localStorage', undefined);
    expect(() => forgetPlaces()).not.toThrow();
  });
});

describe('readMapPoint', () => {
  const point = (latitude: string, longitude: string) => ({ latitude, longitude });
  it('reads a typed point and a place link', () => {
    for (const typed of ['17.41, 78.45', '17.41,78.45', ' 17.41 78.45 ']) expect(readMapPoint(typed)).toEqual(point('17.41', '78.45'));
    expect(readMapPoint('-33.8, 151')).toEqual(point('-33.8', '151'));
    expect(readMapPoint('https://www.google.com/maps/place/Shop/@17.4,78.4,15z/data=!3d17.41!4d78.45')).toEqual(point('17.41', '78.45'));
    expect(readMapPoint('https://maps.google.com/?q=17.41,78.45')).toEqual(point('17.41', '78.45'));
  });
  it('refuses directions, which hold several places', () => {
    for (const link of [
      'https://www.google.com/maps/dir/17.41,78.45/17.5,78.5/@17.45,78.47,13z',
      'https://www.google.com/maps/dir/?api=1&destination=17.41,78.45',
      'https://www.google.com/maps%2Fdir%2FShop%2F@17.41,78.45',
    ]) expect(readMapPoint(link)).toBeNull();
  });
  it('refuses two whole numbers, which may be one number with a decimal comma', () => {
    for (const typed of ['17,41', '17, 41', '-17,41', '17,4126', '17,41 78,45']) expect(readMapPoint(typed)).toBeNull();
  });
});
