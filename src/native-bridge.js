/**
 * Android WebView 原生橋接工具：
 * 僅在偵測到 window.VocalMidiNative 時由 sing-app.js 呼叫，不影響網頁版行為。
 */

function bytesToBase64(bytes, mime) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = String(reader.result || '');
      const commaIndex = dataUrl.indexOf(',');
      resolve(commaIndex >= 0 ? dataUrl.slice(commaIndex + 1) : dataUrl);
    };
    reader.onerror = () => reject(reader.error || new Error('無法轉換匯出檔案資料'));
    reader.readAsDataURL(new Blob([bytes], { type: mime || 'application/octet-stream' }));
  });
}

/**
 * 透過 Android 原生 MediaStore / 下載目錄儲存檔案。
 */
export async function nativeSaveFile(bytes, mime, filename) {
  const bridge = window.VocalMidiNative;
  if (!bridge || typeof bridge.saveFile !== 'function') return false;
  const base64 = await bytesToBase64(bytes, mime);
  return Boolean(bridge.saveFile(filename, mime || 'application/octet-stream', base64));
}

/**
 * 透過 Android 原生 FileProvider + ACTION_SEND 分享檔案。
 */
export async function nativeShareFile(bytes, mime, filename) {
  const bridge = window.VocalMidiNative;
  if (!bridge || typeof bridge.shareFile !== 'function') return false;
  const base64 = await bytesToBase64(bytes, mime);
  bridge.shareFile(filename, mime || 'application/octet-stream', base64);
  return true;
}
