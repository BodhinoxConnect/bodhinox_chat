// Whether the page runs inside the Android app from Google Play (integrations/android). Google does not
// let that app sell a Bodhinox plan, so there the site hides every way to buy one (globals.css,
// store-app-wording.ts). Display only: no route reads this and it unlocks nothing.
//
// The app shares cookies and localStorage with Chrome on the same phone, so the answer is kept per tab.
// A link that opens a new tab inside the app starts without the app's referrer and with an empty
// sessionStorage; the standalone rule covers it. That rule also matches the web app installed from
// Chrome on Android, which therefore hides plan buying too (owner decision, 2026-12-22).

export const STORE_APP_PACKAGE = 'in.bodhinoxconnect.app';
export const STORE_APP_KEY = 'bodhinox:store-app';

export function isStoreAppLaunch(input: { referrer: string; search: string; userAgent: string; standalone: boolean }): boolean {
  if (input.referrer === `android-app://${STORE_APP_PACKAGE}` || input.referrer.startsWith(`android-app://${STORE_APP_PACKAGE}/`)) return true;
  return /Android/.test(input.userAgent) && (input.standalone || new URLSearchParams(input.search).get('source') === 'twa');
}

/** isStoreAppLaunch as a script for <head>: it sets html[data-store-app] before the first paint. */
export const STORE_APP_BOOT_SCRIPT = `
(function(){
  var KEY = ${JSON.stringify(STORE_APP_KEY)};
  var APP = ${JSON.stringify(`android-app://${STORE_APP_PACKAGE}`)};
  var saved = false;
  try { saved = sessionStorage.getItem(KEY) === '1'; } catch (_e) {}
  var ref = document.referrer;
  var standalone = !!window.matchMedia && matchMedia('(display-mode: standalone)').matches;
  if (saved || ref === APP || ref.indexOf(APP + '/') === 0
    || (/Android/.test(navigator.userAgent) && (standalone || /[?&]source=twa(&|$)/.test(location.search)))) {
    document.documentElement.dataset.storeApp = '1';
    try { sessionStorage.setItem(KEY, '1'); } catch (_e) {}
  }
})();
`;

/** Browser only, after the boot script; false on the server. Components that render on the server use useStoreApp. */
export function inStoreApp(): boolean {
  return typeof document !== 'undefined' && document.documentElement?.dataset?.storeApp === '1';
}
