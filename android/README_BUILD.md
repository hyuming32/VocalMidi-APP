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

## 效能實測要點

### 手機上如何比較

1. **錄音畫面彈琴延遲**：
   - 進入錄音頁（`#record`）後，直接點擊下方鋼琴任意琴鍵（含第一次按下尚未按過的音、以及快速連按／滑奏），體感比較手指觸碰螢幕與聽到琴聲之間的延遲與卡頓感。
   - 若要定量觀察，可用另一支手機以慢動作錄影同時拍攝手指觸鍵與螢幕／喇叭反應，計算觸碰到發聲的影格差。
2. **上方音高畫面流暢度**：
   - 在「準備錄音」與「錄音中」狀態下對麥克風發聲，觀察上方音高畫布（`pitchCanvas`）的白色播放線與捲動格線是否穩定以 60 fps 順暢推進（不再因 `AudioContext.currentTime` 分塊跳動而一頓一頓），同時注意下方鋼琴亮鍵與定位線是否仍正確跟隨。
   - 切至「暫停」狀態後觀察畫面是否維持靜止、CPU／電量消耗是否降低，且雙指捏合縮放或旋轉螢幕後仍能即時重繪。

### 本次效能改善摘要

- **平滑音訊時鐘（`src/ui/smoothClock.js`、`sing-app.js`）**：優先使用 `getOutputTimestamp()` 並以 `performance.now()` 低通內插與離群值剔除，解決 Android WebView `AudioContext.currentTime` 跳動造成的畫面頓挫，同時同步用於節拍器擺錘動畫。
- **消除每幀強制排版與無謂 DOM 寫入（`src/ui/pitchCanvas.js`、`src/ui/metronomeIcon.js`、`sing-app.js`）**：改由 `ResizeObserver` 快取畫布尺寸與 DPR、暫停無變化時略過重繪、`onPitch` 節流為每幀最多更新一次鋼琴 SVG、文字與節拍器屬性僅在數值改變時才寫入 DOM。
- **降低鋼琴觸鍵延遲（`src/ui/piano.js`）**：`pressMidi()`／`pressKey()` 改為先觸發 `synth.noteOn()` 再更新畫面；`KeySynth` 於建構時即建立 `interactive` 延遲模式的 `AudioContext` 並在首次使用者手勢提前 `resume()`；面板建立與切換範圍後以 `requestIdleCallback` 逐鍵於閒置時間預渲染可見琴鍵與 C2–C6 的泛音緩衝。
- **Android APK 原生低延遲鋼琴發聲（`NativeKeySynth.kt`、`MainActivity.kt`、`src/ui/piano.js`）**：偵測到 `window.VocalMidiNative?.nativeNoteOn` 時，`KeySynth` 改由原生端 `NativeKeySynth`（`AudioTrack` `PERFORMANCE_MODE_LOW_LATENCY`、`THREAD_PRIORITY_URGENT_AUDIO` 混音執行緒）即時發聲，避開 Android WebView Web Audio 延遲；網頁版維持 Web Audio 路徑不變。
- **Salamander Grand Piano V3 真鋼琴取樣（`src/ui/pianoSamples.js`、`samples/piano/`、`NativeKeySynth.kt`、`sw.js`）**：網頁版與 Android 原生版皆優先使用 `samples/piano/` 內 30 個小三度間隔 MP3 取樣（中央音域先背景載入／解碼，以 `2^((midi-root)/12)` 線性內插變調）；取樣尚未載入或解碼完成前，自動以加法合成音色無阻塞 fallback；Service Worker 對 `samples/piano/` 採獨立長期快取（`vocalmidi-samples-v1`）。
