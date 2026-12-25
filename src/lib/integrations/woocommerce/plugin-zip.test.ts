// v1.4-c: the committed WordPress plugin zip holds exactly the files of integrations/wordpress/bodhinox-connect.
// Rebuild with `npm run build:wordpress-plugin`.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { inflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';

import { WOO_CART_SIGNATURE_PREFIX, WOO_PLUGIN_META } from './cart-config';
import { WOO_COD_SIGNATURE_PREFIX } from './cod-writeback';
import { embedSnippet } from '@/lib/webchat/config';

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
      'bodhinox-connect/includes/class-bodhinox-connect-cod.php', 'bodhinox-connect/includes/class-bodhinox-connect-settings.php',
      'bodhinox-connect/includes/class-bodhinox-connect-widget.php', 'bodhinox-connect/readme.txt', 'bodhinox-connect/uninstall.php',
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

  it('changes a status only on an order nobody touched since the answer, and says so otherwise', () => {
    const cod = source('cod.php');
    expect(cod.match(/update_status\( /g)).toHaveLength(1);
    expect(cod).toMatch(/if \( \$wanted && self::untouched\( \$order, \$data \) \) \{[^}]*update_status\( \$set_status, \$note \)/);
    // Compared before our own changes are saved, and by the sender's clock alone.
    const untouched = cod.slice(cod.indexOf('function untouched'), cod.indexOf('function saved'));
    expect(untouched).toContain('$order->get_date_modified()');
    expect(untouched).toMatch(/! isset\( \$data\['answered_at'\] \)[\s\S]*has_status\( array\( 'pending', 'on-hold', 'processing' \) \) \) \{\s+return false;/);
    expect(untouched).toContain("$modified->getTimestamp() <= time() - max( 0, $data['sent_at'] - $data['answered_at'] )");
    // A repeated message gets the same reply as the first one.
    expect(cod).toContain("$order->update_meta_data( self::KEPT, 'yes' );");
    expect(cod).toContain("self::saved( 'already', false, 'yes' === $order->get_meta( self::KEPT ) )");
    expect(cod).toMatch(/'status_kept'\s+=> \$status_kept/);
  });

  it('v3.1-f: "unanswered" cancels under the same guard and never replaces an answer the buyer gave', () => {
    const cod = source('cod.php');
    expect(cod).toContain("array( 'confirmed', 'declined', 'unanswered' ), true )");
    expect(cod).toMatch(/if \( 'unanswered' === \$answer && in_array\( \$order->get_meta\( self::META \), array\( 'confirmed', 'declined' \), true \) \) \{\s+return self::saved\( 'already', false, true \);/);
    expect(cod.indexOf("'unanswered' === $answer")).toBeLessThan(cod.indexOf('update_meta_data( self::META'));
    expect(cod).toContain("$wanted = in_array( $answer, array( 'declined', 'unanswered' ), true ) && null !== $set_status");
  });

  it('takes no cart on a WooCommerce older than it declares, and never assumes the shop’s country', () => {
    const main = source('bodhinox-connect.php'), declared = /WC requires at least: ([\d.]+)/.exec(main)![1];
    expect(main).toContain(`define( 'BODHINOX_CONNECT_MIN_WC', '${declared}' )`);
    expect(source('readme.txt')).toContain(`WC requires at least: ${declared}`);
    expect(main.indexOf('version_compare( WC_VERSION')).toBeLessThan(main.indexOf('Bodhinox_Connect_Cart::init()'));
    expect(source('cart.php')).not.toContain('get_base_country');
  });

  /** Runs the checkout script on a page with the box and the fields, with timers and requests in our hands. */
  function checkout({ checked = false } = {}) {
    const bound: { events: string; selector: string; handler: () => void }[] = [];
    const timers = new Map<number, () => void>(), posts: FormData[] = [], answers: (() => void)[] = [];
    const heard: Record<string, (event?: unknown) => void> = {};
    const values: Record<string, string> = { billing_phone: '9876543210', billing_country: 'IN' };
    const box = { id: 'bodhinox_whatsapp_optin', checked };
    const document = {
      readyState: 'complete', body: {}, addEventListener: (name: string, fn: () => void) => { heard[name] = fn; }, querySelector: () => box,
      getElementById: (id: string) => (values[id] ? { value: values[id] } : null),
    };
    let next = 1;
    const window = {
      bodhinoxConnect: { url: '/?wc-ajax=bodhinox_cart', nonce: 'n' }, FormData, clearTimeout: (id: number) => timers.delete(id),
      setTimeout: (fn: () => void) => { timers.set(next, fn); return next++; }, addEventListener: (name: string, fn: () => void) => { heard[name] = fn; },
      fetch: (_url: string, init: { body: FormData }) => {
        posts.push(init.body);
        return { then: (done: () => void) => { answers.push(done); } };
      },
      jQuery: () => ({ on: (events: string, selector: string, handler: () => void) => bound.push({ events, selector, handler }) }),
    };
    new Function('window', 'document', 'FormData', source('checkout.js'))(window, document, FormData);
    return {
      bound, values, timers, sent: () => posts.map((p) => p.get('optin')), posts,
      tick: (on: boolean) => { box.checked = on; heard.change({ target: box }); },
      change: (id: string) => heard.change({ target: { id } }),
      leave: () => heard.pagehide(),
      wait: () => { const due = [...timers.values()]; timers.clear(); due.forEach((fn) => fn()); },
      answer: () => answers.shift()!(),
    };
  }

  it('hears a country that the classic checkout changes through jQuery only', () => {
    const page = checkout();
    expect(page.bound).toMatchObject([{ events: 'change', selector: '#billing_country, #shipping_country' }]);
    page.tick(true);
    page.values.billing_country = 'AE';
    page.bound[0].handler();
    page.wait();
    expect(page.posts.map((p) => [p.get('optin'), p.get('country'), p.get('phone')])).toEqual([['1', 'AE', '9876543210']]);
  });

  it('reports no consent for a box that opened ticked, until the shopper ticks it', () => {
    const page = checkout({ checked: true });
    page.wait();
    page.change('billing_phone');
    page.wait();
    page.leave();
    expect(page.sent()).toEqual([]);
    page.tick(false);
    page.tick(true);
    page.wait();
    expect(page.sent()).toEqual(['0', '1']);
  });

  it('sends an untick at once, and one behind a running report as soon as that has an answer', () => {
    const page = checkout();
    page.tick(true);
    page.tick(false);
    expect([page.sent(), page.timers.size]).toEqual([['0'], 0]);
    page.tick(true);
    page.wait();
    page.tick(false);
    expect(page.sent()).toEqual(['0', '1']);
    page.answer(); // the first untick
    page.answer(); // the report
    expect(page.sent()).toEqual(['0', '1', '0']);
  });

  it('sends what is still waiting when the shopper leaves the page', () => {
    const ticked = checkout();
    ticked.tick(true);
    ticked.leave();
    expect([ticked.sent(), ticked.timers.size]).toEqual([['1'], 0]);
    ticked.tick(false);
    ticked.leave();
    expect(ticked.sent()).toEqual(['1', '0']);
    ticked.answer();
    expect(ticked.sent()).toEqual(['1', '0']);
  });

  // There is no PHP on the test machines, so these read the source.
  it('tells the server that a cart was ordered, with the same retry as a stop, and switches a disabled order webhook on again', () => {
    const cart = source('cart.php'), settings = source('settings.php');
    expect(cart.slice(cart.indexOf('function mark_ordered'))).toMatch(/self::stop\( \$state, 'ordered' \);\s+\$state\['ordered'\] = true;/);
    expect(cart).toContain("add_action( self::STOP, array( __CLASS__, 'confirm_stop' ), 10, 3 )");
    expect(cart).toContain("as_enqueue_async_action( self::STOP, array( $state['token'], 1, $type )");
    expect(cart).toContain("self::STOP, array( (string) $token, $attempt + 1, (string) $type )");
    expect(settings.slice(settings.indexOf('function save'), settings.indexOf('function disconnect'))).toContain('self::enable_webhooks( $webhooks );');
    expect(settings).toMatch(/set_status\( 'active' \);\s+\$webhook->set_failure_count\( 0 \);\s+\$webhook->save\(\);/);
  });

  it('does not promise that the box is never ticked: WooCommerce may show a saved choice', () => {
    for (const name of ['settings.php', 'readme.txt']) {
      expect(source(name)).not.toMatch(/never ticked for/);
      expect(source(name)).toMatch(/in this visit|in the current visit/);
    }
  });

  it('checks a nonce on every form and on the checkout call', () => {
    expect(source('settings.php').match(/self::guard\( '/g)).toHaveLength(3);
    expect(source('settings.php')).toContain('check_admin_referer( $action )');
    expect(source('cart.php')).toContain("check_ajax_referer( 'bodhinox_cart', 'nonce' )");
  });

  it('v1.5-j: the chat widget setting accepts exactly the app\'s install code and prints only that tag', () => {
    const widget = source('widget.php');
    const php = /const SNIPPET = '#(.+)#';/.exec(widget)![1];
    const pattern = new RegExp(php.replace(/\\#/g, '#'));
    expect(pattern.test(embedSnippet('https://app.bodhinoxconnect.in', 'wk_abcdefghijklmnopqrstuvwx'))).toBe(true);
    for (const bad of [embedSnippet('http://app.example.com', 'wk_abcdefghijklmnopqrstuvwx'), embedSnippet('https://app.example.com', 'wk_short'),
      `${embedSnippet('https://app.example.com', 'wk_abcdefghijklmnopqrstuvwx')}<script>alert(1)</script>`,
      embedSnippet('https://evil.example.com/x?', 'wk_abcdefghijklmnopqrstuvwx'), '<script src="https://a.example.com/widget/v1.js"></script>']) {
      expect(pattern.test(bad), bad).toBe(false);
    }
    expect(widget).toContain("check_admin_referer( 'bodhinox_connect_widget' )");
    expect(widget).toContain('current_user_can( Bodhinox_Connect_Settings::CAPABILITY )');
    expect(widget).toContain('wp_print_script_tag(');
    expect(widget).not.toMatch(/\becho\s+\$/);
    expect(source('bodhinox-connect.php')).toContain('Bodhinox_Connect_Widget::init();');
    expect(source('uninstall.php')).toContain("delete_option( 'bodhinox_connect_widget' );");
  });
});
