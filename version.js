// 版本號唯一來源：頁面（sing-app.js 匯入）與 service worker（sw.js importScripts）共用。
// 每次發佈都要改這裡 —— 改了 service worker 才會換新的離線快取，App 上顯示的版本也會跟著變。
self.APP_VERSION = '0.3.2';
self.APP_BUILD = '2026-12-02 21:36';
