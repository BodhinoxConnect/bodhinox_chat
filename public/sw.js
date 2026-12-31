/*
 * Bodhinox service worker: browser push, and the installed app's offline page. It stores nothing: no
 * copies of pages, API answers or files.
 *
 * Most pushes carry no payload: the alert text is the translated label the app
 * passed in this script's URL when it registered (?title=&body=), and a click
 * opens the in-app notification list, which needs a signed-in session. For a
 * member who turned previews on, the push carries the contact's name and
 * message, encrypted to this device (the browser vendor's push service cannot
 * read it), and a click opens that chat. Only paths of this app are opened.
 *
 * The offline page exists only when the app registered this script with pwa=1 (PWA_INSTALL_ENABLED on);
 * without it there is no fetch handler at all. Its translated text also comes from this URL.
 */
const params = new URL(self.location.href).searchParams;
const TITLE = (params.get('title') || 'Bodhinox').slice(0, 80);
const BODY = (params.get('body') || '').slice(0, 160);

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

/** A path of this app, else the notification list. */
function safeLink(value) {
  if (typeof value !== 'string' || value.length > 500 || !value.startsWith('/') || value.startsWith('//')
    || /[\\\u0000-\u001f\u007f]/.test(value)) return '/notifications';
  try {
    const url = new URL(value, self.location.origin);
    return url.origin === self.location.origin ? url.pathname + url.search : '/notifications';
  } catch {
    return '/notifications';
  }
}

/** The push's payload, or null for the generic alert. */
function readPayload(event) {
  try {
    const data = event.data ? event.data.json() : null;
    return data && data.v === 1 && typeof data.title === 'string' && typeof data.body === 'string' ? data : null;
  } catch {
    return null;
  }
}

/** The payload's title (this script's own when it is empty), with the number of new messages: "Asha (3)". */
function titleOf(payload) {
  if (!payload || !payload.title) return TITLE;
  const many = Number.isInteger(payload.count) && payload.count > 1 && payload.count < 10000;
  return payload.title.slice(0, 80) + (many ? ` (${payload.count})` : '');
}

// Every push shows an alert: iOS ends the subscription of an app that stays silent.
self.addEventListener('push', (event) => {
  const payload = readPayload(event);
  event.waitUntil(self.registration.showNotification(titleOf(payload), {
    body: payload ? payload.body.slice(0, 200) : BODY,
    tag: payload && typeof payload.tag === 'string' && /^[a-z0-9-]{1,80}$/i.test(payload.tag) ? payload.tag : 'bodhinox-notification',
    renotify: true,
    icon: '/brand/khaga-mark-sun-orange.webp',
    data: { link: payload ? safeLink(payload.link) : '/notifications' },
  }));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil((async () => {
    const target = new URL(safeLink(event.notification.data && event.notification.data.link), self.location.origin).href;
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of windows) {
      if (new URL(client.url).origin !== self.location.origin) continue;
      if ('navigate' in client) await client.navigate(target).catch(() => undefined);
      if ('focus' in client) return client.focus();
    }
    return self.clients.openWindow(target);
  })());
});

// Installable app: when a signed-in page cannot load because there is no connection, answer with a small
// offline page. Everything else (API calls, files, frames, public pages) is left to the browser.
const PWA = params.get('pwa') === '1';
const LANG = params.get('lang') || '';
const OFFLINE = {
  title: (params.get('ot') || 'You are offline').slice(0, 80),
  body: (params.get('ob') || '').slice(0, 200),
  retry: (params.get('or') || 'Try again').slice(0, 40),
  lang: /^[a-z]{2}(-[A-Za-z]{2,4})?$/.test(LANG) ? LANG : 'en',
};
const SKIP = /^\/(api|widget|_next|s|book|shop|r|w|join|my-booking|unsubscribe|c|f|u|m)(\/|$)/;
const ENTITIES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = (value) => value.replace(/[&<>"']/g, (c) => ENTITIES[c]);

function offlineResponse() {
  const html = `<!doctype html>
<html lang="${OFFLINE.lang}"${OFFLINE.lang === 'ar' ? ' dir="rtl"' : ''}>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(OFFLINE.title)}</title>
<style>
:root { color-scheme: light dark; }
body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #f8f7f4; color: #1c1c1e; font: 16px/1.5 system-ui, sans-serif; }
main { max-width: 22rem; padding: 2rem; text-align: center; }
h1 { margin: 0 0 .5rem; font-size: 1.375rem; }
p { margin: 0 0 1.5rem; opacity: .75; }
a { display: inline-block; min-width: 8rem; padding: .75rem 1.25rem; border-radius: .75rem; background: #1c1c1e; color: #fff; text-decoration: none; font-weight: 600; }
@media (prefers-color-scheme: dark) { body { background: #1c1c1e; color: #f5f5f7; } a { background: #f5f5f7; color: #1c1c1e; } }
</style>
</head>
<body>
<main><h1>${esc(OFFLINE.title)}</h1><p>${esc(OFFLINE.body)}</p><a href="">${esc(OFFLINE.retry)}</a></main>
</body>
</html>`;
  return new Response(html, { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
}

if (PWA) self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET' || request.mode !== 'navigate' || request.destination !== 'document') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || SKIP.test(url.pathname)) return;
  event.respondWith(fetch(request).catch(() => offlineResponse()));
});
