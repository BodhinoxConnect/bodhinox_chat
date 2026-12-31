// Facebook Login for Business in the browser, for Settings > Ads and the phone app's hand-off pages. Client code.

const SDK_SRC = 'https://connect.facebook.net/en_US/sdk.js';
const GRAPH_VERSION = 'v27.0';

type FbSdk = NonNullable<Window['FB']>;
let sdkPromise: Promise<FbSdk> | null = null;

/** Loads the Facebook JS SDK once, on demand; the first caller's app and version count. */
export function loadMetaSdk(appId: string, version = GRAPH_VERSION): Promise<FbSdk> {
  if (sdkPromise) return sdkPromise;
  sdkPromise = new Promise<FbSdk>((resolve, reject) => {
    const ready = () => {
      if (!window.FB) return reject(new Error('sdk'));
      window.FB.init({ appId, autoLogAppEvents: false, xfbml: false, version });
      resolve(window.FB);
    };
    if (window.FB) return ready();
    window.fbAsyncInit = ready;
    const script = document.createElement('script');
    script.src = SDK_SRC;
    script.async = true;
    script.defer = true;
    script.crossOrigin = 'anonymous';
    script.onerror = () => {
      sdkPromise = null;
      reject(new Error('sdk'));
    };
    document.body.appendChild(script);
  });
  return sdkPromise;
}

/** The Facebook window: its user token, or null when it was closed. Throws when the SDK could not load. */
export async function metaAdsLogin(appId: string, loginConfigId: string): Promise<string | null> {
  const fb = await loadMetaSdk(appId);
  // The popup's user token, not a code: a JavaScript SDK login code cannot be
  // exchanged server side (Meta ties it to an internal redirect address).
  return new Promise((resolve) => {
    fb.login((response) => resolve(response.authResponse?.accessToken ?? null), { config_id: loginConfigId });
  });
}
