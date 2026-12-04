# VocalMIDI Android 建置與實機測試指南

本資料夾為 VocalMIDI 網頁版（純前端 PWA）的原生 Android WebView 封裝專案。

## 專案架構說明

- **載入方式**：透過 `androidx.webkit.WebViewAssetLoader` 將 `android/app/src/main/assets/www/` 對應至 `https://appassets.androidplatform.net/`，提供安全的 HTTPS 來源（支援麥克風錄音、`AudioWorklet` 與多執行緒 WASM）。
- **資源同步**：`app/build.gradle.kts` 中的 `syncWebAssets` 任務掛載於 `preBuild`，每次建置會自動從工作區根目錄同步網頁檔、模型檔（`models/`）與執行環境（`vendor/`），不需手動複製。
- **不壓縮設定**：`androidResources.noCompress` 包含 `onnx`、`wasm`、`mjs`，避免模型與 WebAssembly 檔案在 APK 內被壓縮損壞。
- **跨來源隔離**：`WebViewClient.shouldInterceptRequest` 會補上 `Cross-Origin-Opener-Policy: same-origin` 與 `Cross-Origin-Embedder-Policy: require-corp` 標頭，並修正 `.mjs` / `.wasm` / `.webmanifest` 的 MIME 類型。
- **原生橋接**：`src/native-bridge.js` 在偵測到 `window.VocalMidiNative` 時，將下載導向 `MediaStore`（Android 10+ 存於 `Downloads/VocalMIDI/`；Android 8–9 存於 App 專屬下載目錄），分享則透過 `FileProvider` 呼叫系統分享選單。

## 建置前置條件

1. **JDK**：可使用 Android Studio 內建的 JBR：
   ```zsh
   export JAVA_HOME="/Applications/Android Studio.app/Contents/jbr/Contents/Home"
   ```
2. **Android SDK**：需安裝於 `~/Library/Android/sdk`（包含 `platform-tools`、`platforms;android-34`、`build-tools;34.0.0`），並於 `android/local.properties` 設定：
   ```properties
   sdk.dir=/Users/<使用者名稱>/Library/Android/sdk
   ```

## 建置 Debug APK

```zsh
cd /Users/corn/AI-Gemini/vocalmidi-app_gemini_android/android
JAVA_HOME="/Applications/Android Studio.app/Contents/jbr/Contents/Home" ./gradlew assembleDebug
```

產出檔案位置：
`android/app/build/outputs/apk/debug/app-debug.apk`

安裝到已開啟 USB 偵錯的手機：
```zsh
~/Library/Android/sdk/platform-tools/adb install -r app/build/outputs/apk/debug/app-debug.apk
```

## 產物檢查（確認未壓縮與資源完整）

```zsh
unzip -l app/build/outputs/apk/debug/app-debug.apk | grep -E "assets/www/(index\.html|models/|vendor/|src/)"
```
確認 `.onnx` 與 `.wasm` 項目顯示為 `Stored`（壓縮率 0%）。

## 手機實機測試步驟

1. **錄音權限與麥克風**：
   - 開啟 App 時應跳出麥克風權限詢問，點選「僅在使用該應用程式時允許」。
   - 進入錄音頁（`#record`）試唱一段，確認音高線條即時反應且回放正常。
   - 確認螢幕在錄音期間不會自動熄滅，且旋轉螢幕為橫向時錄音狀態不會被重設。
2. **離線人聲分離**：
   - 開啟飛航模式（確認完全離線）。
   - 選擇一首手機內的音訊檔執行人聲分離，觀察紀錄區是否顯示 `跨來源隔離 true`（多執行緒 WASM）或順利退回單執行緒完成分離。
3. **旋律轉 MIDI 與匯出至 Downloads**：
   - 進入編輯與匯出頁（`#export/...`），點選下載 `.mid`（或同時下載 `.wav`）。
   - 確認畫面下方出現 Toast 提示已儲存至 `Downloads/VocalMIDI/`，並在手機的「檔案」App 中確認檔案可開啟且內容正常。
   - 點選「分享」按鈕，確認可正常開啟 Android 系統分享選單。
