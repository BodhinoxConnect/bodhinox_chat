// v2.0-b timers for the WhatsApp call shell (src/lib/calls/worker-timers.ts). Browsers slow page timers in a tab that
// has been in the background for a while to about one run a minute, longer than a call rings; worker timers are not
// slowed. A static file, because the Content-Security-Policy allows same-origin workers only (no blob: workers).
// In: { op: 'set', id, ms, repeat } or { op: 'clear', id }. Out: the id, each time its timer fires.
const timers = new Map();

function clear(id) {
  const timer = timers.get(id);
  if (!timer) return;
  if (timer.repeat) clearInterval(timer.handle);
  else clearTimeout(timer.handle);
  timers.delete(id);
}

self.onmessage = ({ data }) => {
  const { op, id, ms, repeat } = data;
  clear(id);
  if (op !== 'set') return;
  const handle = repeat
    ? setInterval(() => self.postMessage(id), ms)
    : setTimeout(() => { timers.delete(id); self.postMessage(id); }, ms);
  timers.set(id, { handle, repeat });
};
