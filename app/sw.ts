import { defaultCache } from '@serwist/turbopack/worker';
import type { PrecacheEntry, SerwistGlobalConfig } from 'serwist';
import { ExpirationPlugin, NetworkFirst, NetworkOnly, Serwist } from 'serwist';

declare global {
  interface WorkerGlobalScope extends SerwistGlobalConfig {
    __SW_MANIFEST: (PrecacheEntry | string)[] | undefined;
  }
}

declare const self: ServiceWorkerGlobalScope;

// skipWaiting + clientsClaim and Workbox-style default runtime caching, as
// the previous next-pwa config intended. cleanupOutdatedCaches drops
// precaches from older service worker versions.
const serwist = new Serwist({
  precacheEntries: self.__SW_MANIFEST,
  precacheOptions: { cleanupOutdatedCaches: true },
  skipWaiting: true,
  clientsClaim: true,
  navigationPreload: true,
  runtimeCaching: [
    // Never cache Supabase API calls: screens outside the live match read live
    // data, and cached rows could outlive a sign-out on a shared device.
    // Offline match data lives in RxDB, not in the HTTP cache.
    {
      matcher: ({ url }) =>
        url.hostname.endsWith('.supabase.co') &&
        /^\/(rest|auth|functions|realtime)\/v1\//.test(url.pathname),
      handler: new NetworkOnly(),
    },
    // The two pages that lead back to a live match open from their saved copy when the server stays silent.
    // Same cache and limits as defaultCache's rule for pages ("others"): that is where the copies of earlier
    // visits are, those of cacheOnNavigation included.
    {
      matcher: ({ request, sameOrigin, url }) =>
        sameOrigin && request.mode === 'navigate' && (url.pathname === '/' || url.pathname === '/matches/live'),
      handler: new NetworkFirst({
        cacheName: 'others',
        networkTimeoutSeconds: 5,
        plugins: [new ExpirationPlugin({ maxEntries: 32, maxAgeSeconds: 24 * 60 * 60 })],
      }),
    },
    ...defaultCache,
  ],
  // A page that can't load (offline, weak signal) shows the app's offline page instead of the
  // browser's error page. Client-side navigations whose data fetch fails fall back to a full page
  // load, so they end up here too.
  fallbacks: {
    entries: [{ url: '/offline.html', matcher: ({ request }) => request.destination === 'document' }],
  },
});

serwist.addEventListeners();
