// v1.4-c: the committed WordPress plugin zip holds exactly the files of integrations/wordpress/bodhinox-connect.
// Rebuild with `npm run build:wordpress-plugin`.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { inflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';

import { WOO_CART_SIGNATURE_PREFIX, WOO_PLUGIN_META } from './cart-config';
import { WOO_COD_SIGNATURE_PREFIX } from './cod-writeback';

const require = createRequire(import.meta.url);
const { buildPluginZip, pluginFiles, OUT } = require('../../../../scripts/build-wordpress-plugin.cjs') as {
  buildPluginZip(): Buffer; pluginFiles(): { name: string; data: Buffer }[]; OUT: string;
};

/** Reads our own zips. The content is compared, not the bytes: deflate output may differ between zlib builds. */
function unzip(zip: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  for (let at = 0; zip.readUInt32LE(at) === 0x04034b50;) {
    const packed = zip.readUInt32LE(at + 18), nameLength = zip.readUInt16LE(at + 26), start = at + 30 + nameLength;
    out[zip.toString('utf8', at + 30, start)] = inflateRawSync(zip.subarray(start, start + packed)).toString('utf8');
    at = start + packed;
  }
  return out;
}

const files = pluginFiles();
const source = (name: string) => files.find((f) => f.name.endsWith(name))!.data.toString('utf8');

describe('the WordPress plugin', () => {
  it('is committed as built', () => {
    const committed = unzip(readFileSync(OUT));
    expect(committed).toEqual(unzip(buildPluginZip()));
    expect(Object.keys(committed)).toEqual([
      'bodhinox-connect/assets/checkout.js', 'bodhinox-connect/bodhinox-connect.php', 'bodhinox-connect/includes/class-bodhinox-connect-cart.php',
      'bodhinox-connect/includes/class-bodhinox-connect-cod.php', 'bodhinox-connect/includes/class-bodhinox-connect-settings.php', 'bodhinox-connect/readme.txt', 'bodhinox-connect/uninstall.php',
    ]);
  });

  it('guards every PHP file and holds no address or secret of ours', () => {
    for (const { name, data } of files) {
      const text = data.toString('utf8');
      if (name.endsWith('.php')) expect(text, name).toContain("defined( 'ABSPATH' ) || exit;");
      expect(text, name).not.toMatch(/bodhinoxconnect\.in|railway\.app|eval\(|unserialize\(/);
    }
  });

  it('signs and marks as the server expects', () => {
    expect(source('settings.php')).toContain(JSON.stringify(WOO_CART_SIGNATURE_PREFIX));
    for (const key of Object.values(WOO_PLUGIN_META)) expect(source('cart.php')).toContain(`'${key}'`);
  });

  it('takes a cash on delivery answer only when signed with its own prefix and fresh, before it loads an order', () => {
    const cod = source('cod.php');
    expect(cod).toContain(JSON.stringify(WOO_COD_SIGNATURE_PREFIX));
    expect(cod).toContain("'permission_callback' => array( __CLASS__, 'allowed' )");
    const allowed = cod.slice(cod.indexOf('function allowed'), cod.indexOf('function answer'));
    expect(allowed).toContain('hash_equals( $expected, $given )');
    expect(allowed).toContain('self::MAX_AGE');
    expect(allowed).not.toContain('wc_get_order');
    expect(source('bodhinox-connect.php')).toContain('Bodhinox_Connect_Cod::init()');
    // One version everywhere, so WordPress offers the update.
    const version = /\* Version: ([\d.]+)/.exec(source('bodhinox-connect.php'))![1];
    expect(source('bodhinox-connect.php')).toContain(`'BODHINOX_CONNECT_VERSION', '${version}'`);
    expect(source('readme.txt')).toContain(`Stable tag: ${version}`);
  });

  it('takes no cart on a WooCommerce older than it declares, and never assumes the shop’s country', () => {
    const main = source('bodhinox-connect.php'), declared = /WC requires at least: ([\d.]+)/.exec(main)![1];
    expect(main).toContain(`define( 'BODHINOX_CONNECT_MIN_WC', '${declared}' )`);
    expect(source('readme.txt')).toContain(`WC requires at least: ${declared}`);
    expect(main.indexOf('version_compare( WC_VERSION')).toBeLessThan(main.indexOf('Bodhinox_Connect_Cart::init()'));
    expect(source('cart.php')).not.toContain('get_base_country');
  });

  it('hears a country that the classic checkout changes through jQuery only', () => {
    const bound: { events: string; selector: string; handler: () => void }[] = [];
    const timers: (() => void)[] = [], posts: FormData[] = [];
    const values: Record<string, string> = { billing_phone: '9876543210', billing_country: 'IN' };
    const document = {
      readyState: 'complete', body: {}, addEventListener: () => {}, querySelector: () => ({ checked: true }),
      getElementById: (id: string) => (values[id] ? { value: values[id] } : null),
    };
    const window = {
      bodhinoxConnect: { url: '/?wc-ajax=bodhinox_cart', nonce: 'n' }, FormData, clearTimeout: () => {}, setTimeout: (fn: () => void) => timers.push(fn),
      fetch: (_url: string, init: { body: FormData }) => { posts.push(init.body); return Promise.resolve(); },
      jQuery: () => ({ on: (events: string, selector: string, handler: () => void) => bound.push({ events, selector, handler }) }),
    };
    new Function('window', 'document', 'FormData', source('checkout.js'))(window, document, FormData);
    expect(bound).toMatchObject([{ events: 'change', selector: '#billing_country, #shipping_country' }]);
    timers.length = 0;
    values.billing_country = 'AE';
    bound[0].handler();
    timers[0]();
    expect(posts.map((p) => [p.get('optin'), p.get('country'), p.get('phone')])).toEqual([['1', 'AE', '9876543210']]);
  });

  it('checks a nonce on every form and on the checkout call', () => {
    expect(source('settings.php').match(/self::guard\( '/g)).toHaveLength(3);
    expect(source('settings.php')).toContain('check_admin_referer( $action )');
    expect(source('cart.php')).toContain("check_ajax_referer( 'bodhinox_cart', 'nonce' )");
  });
});
