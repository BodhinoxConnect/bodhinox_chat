// v1.4-c: the committed WordPress plugin zip holds exactly the files of integrations/wordpress/bodhinox-connect.
// Rebuild with `npm run build:wordpress-plugin`.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { inflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';

import { WOO_CART_SIGNATURE_PREFIX, WOO_PLUGIN_META } from './cart-config';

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
      'bodhinox-connect/includes/class-bodhinox-connect-settings.php', 'bodhinox-connect/readme.txt', 'bodhinox-connect/uninstall.php',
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

  it('checks a nonce on every form and on the checkout call', () => {
    expect(source('settings.php').match(/self::guard\( '/g)).toHaveLength(3);
    expect(source('settings.php')).toContain('check_admin_referer( $action )');
    expect(source('cart.php')).toContain("check_ajax_referer( 'bodhinox_cart', 'nonce' )");
  });
});
