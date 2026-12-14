/**
 * The `push` half of the service worker.
 *
 * vite-plugin-pwa generates `sw.js` (precache, navigation fallback, update
 * prompt), and `workbox.importScripts: ['push-sw.js']` appends this file to it.
 * It is a separate file on purpose: the generated worker is rebuilt on every
 * deploy, so anything written into it by hand would be lost, and the push
 * handler has to keep working across deploys while an old install is still
 * running an older shell.
 *
 * Rules this file follows:
 *  - The body comes from the server (Arabic, English or Indonesian, whichever
 *    the learner's UI language was when they turned the reminder on). The text
 *    here is only the fallback for a push service that delivered no body.
 *  - A tap always lands on a real route (`/app/trail`), never the bare origin,
 *    and reuses an open window instead of stacking a second copy of the app.
 *  - No payload is required: without the encryption keys the worker could not
 *    send one, and a push with nothing in it still shows a true reminder.
 */

self.addEventListener('push', function (event) {
  var data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch (error) {
    data = {};
  }
  var language = typeof data.lang === 'string' ? data.lang : 'ar';
  var title = typeof data.title === 'string' && data.title ? data.title : 'كَاتْزُو';
  var body =
    typeof data.body === 'string' && data.body
      ? data.body
      : 'بقيت عشر دقائق اليوم. محادثة واحدة وتكفي.';

  event.waitUntil(
    self.registration.showNotification(title, {
      body: body,
      dir: language === 'ar' ? 'rtl' : 'ltr',
      lang: language,
      tag: typeof data.tag === 'string' ? data.tag : 'katzu-daily',
      renotify: false,
      icon: '/assets/logo/logo-192.png',
      badge: '/assets/logo/logo-192.png',
      data: { url: typeof data.url === 'string' && data.url ? data.url : '/app/trail' },
    }),
  );
});

self.addEventListener('notificationclick', function (event) {
  event.notification.close();
  var target = (event.notification.data && event.notification.data.url) || '/app/trail';
  event.waitUntil(
    self.clients
      .matchAll({ type: 'window', includeUncontrolled: true })
      .then(function (windows) {
        for (var index = 0; index < windows.length; index += 1) {
          var client = windows[index];
          if (client.url && 'focus' in client) {
            if (typeof client.navigate === 'function') client.navigate(target);
            return client.focus();
          }
        }
        return self.clients.openWindow(target);
      }),
  );
});
