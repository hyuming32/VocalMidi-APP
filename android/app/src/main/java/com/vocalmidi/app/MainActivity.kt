package com.vocalmidi.app

import android.Manifest
import android.annotation.SuppressLint
import android.content.ContentValues
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.provider.MediaStore
import android.util.Base64
import android.view.ViewGroup
import android.view.WindowManager
import android.webkit.JavascriptInterface
import android.webkit.PermissionRequest
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.webkit.WebViewAssetLoader
import java.io.File
import java.util.Locale

/**
 * 單一 Activity 容器：以 HTTPS 來源載入本地 assets/www 資源，
 * 提供麥克風權限、跨來源隔離標頭與原生檔案匯出/分享橋接。
 */
class MainActivity : AppCompatActivity() {

    private lateinit var webView: WebView
    private lateinit var keySynth: NativeKeySynth
    private var pendingPermissionRequest: PermissionRequest? = null
    private var fileChooserCallback: ValueCallback<Array<Uri>>? = null

    private val requestAudioPermissionLauncher =
        registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
            val pending = pendingPermissionRequest
            pendingPermissionRequest = null
            if (pending != null) {
                if (granted) {
                    pending.grant(arrayOf(PermissionRequest.RESOURCE_AUDIO_CAPTURE))
                } else {
                    pending.deny()
                }
            }
            if (!granted) {
                Toast.makeText(this, "需要麥克風權限才能錄音", Toast.LENGTH_SHORT).show()
            }
        }

    private val fileChooserLauncher =
        registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
            val callback = fileChooserCallback
            fileChooserCallback = null
            if (callback != null) {
                val uris = WebChromeClient.FileChooserParams.parseResult(
                    result.resultCode,
                    result.data
                )
                callback.onReceiveValue(uris)
            }
        }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        // 保持螢幕常亮，避免錄音或人聲分離過程中螢幕休眠中斷
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)

        // 支援邊到邊顯示並讓系統欄維持深藍品牌色
        WindowCompat.setDecorFitsSystemWindows(window, false)
        val brandColor = Color.parseColor("#1F2A44")
        window.statusBarColor = brandColor
        window.navigationBarColor = brandColor
        WindowInsetsControllerCompat(window, window.decorView).apply {
            isAppearanceLightStatusBars = false
            isAppearanceLightNavigationBars = false
        }

        WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG)

        webView = WebView(this).apply {
            // 彈琴長按時 WebView 會觸發長按震動（觸覺回饋），App 不需要，全部關閉
            isHapticFeedbackEnabled = false
            isLongClickable = false
            setOnLongClickListener { true }
            layoutParams = FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
            setBackgroundColor(brandColor)
        }
        // 使用 FrameLayout 作為根容器承接 WindowInsets（WebView 會忽略自身 padding）
        val container = FrameLayout(this).apply {
            layoutParams = ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
            setBackgroundColor(brandColor)
            addView(webView)
        }
        setContentView(container)

        // 套用系統欄、鍵盤與螢幕挖孔內距，避免網頁內容被狀態列或導覽列遮擋
        ViewCompat.setOnApplyWindowInsetsListener(container) { view, insets ->
            val bars = insets.getInsets(
                WindowInsetsCompat.Type.systemBars() or
                    WindowInsetsCompat.Type.ime() or
                    WindowInsetsCompat.Type.displayCutout()
            )
            view.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            WindowInsetsCompat.CONSUMED
        }

        keySynth = NativeKeySynth(this).apply {
            prepare()
        }

        configureWebView()
        ensureAudioPermissionOnStart()
        setupBackNavigation()

        if (savedInstanceState != null) {
            webView.restoreState(savedInstanceState)
        } else {
            webView.loadUrl(START_URL)
        }
    }

    override fun onResume() {
        super.onResume()
        if (::keySynth.isInitialized) {
            keySynth.onResume()
        }
    }

    override fun onPause() {
        if (::keySynth.isInitialized) {
            keySynth.onPause()
        }
        super.onPause()
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        webView.saveState(outState)
    }

    override fun onDestroy() {
        if (::keySynth.isInitialized) {
            keySynth.release()
        }
        pendingPermissionRequest?.deny()
        pendingPermissionRequest = null
        fileChooserCallback?.onReceiveValue(null)
        fileChooserCallback = null
        webView.destroy()
        super.onDestroy()
    }

    private fun setupBackNavigation() {
        onBackPressedDispatcher.addCallback(
            this,
            object : OnBackPressedCallback(true) {
                override fun handleOnBackPressed() {
                    if (webView.canGoBack()) {
                        webView.goBack()
                    } else {
                        isEnabled = false
                        onBackPressedDispatcher.onBackPressed()
                    }
                }
            }
        )
    }

    private fun ensureAudioPermissionOnStart() {
        val granted = ContextCompat.checkSelfPermission(
            this,
            Manifest.permission.RECORD_AUDIO
        ) == PackageManager.PERMISSION_GRANTED
        if (!granted) {
            requestAudioPermissionLauncher.launch(Manifest.permission.RECORD_AUDIO)
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun configureWebView() {
        webView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            databaseEnabled = true
            mediaPlaybackRequiresUserGesture = false
            setSupportZoom(false)
            builtInZoomControls = false
            displayZoomControls = false
            allowFileAccess = false
            allowContentAccess = false
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
        }

        val assetsHandler = WebViewAssetLoader.AssetsPathHandler(this)
        val assetLoader = WebViewAssetLoader.Builder()
            .setDomain(ASSET_HOST)
            .addPathHandler("/") { path ->
                val normalized = path.trimStart('/').ifEmpty { "index.html" }
                assetsHandler.handle("www/$normalized")
            }
            .build()

        webView.addJavascriptInterface(VocalMidiBridge(), "VocalMidiNative")

        webView.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(
                view: WebView,
                request: WebResourceRequest
            ): WebResourceResponse? {
                val response = assetLoader.shouldInterceptRequest(request.url) ?: return null
                fixMimeType(request.url.path, response)
                val headers = HashMap(response.responseHeaders ?: emptyMap())
                // 啟用跨來源隔離，讓 onnxruntime-web 可使用多執行緒 WASM
                headers["Cross-Origin-Opener-Policy"] = "same-origin"
                headers["Cross-Origin-Embedder-Policy"] = "require-corp"
                headers["Cross-Origin-Resource-Policy"] = "same-origin"
                response.responseHeaders = headers
                return response
            }

            override fun shouldOverrideUrlLoading(
                view: WebView,
                request: WebResourceRequest
            ): Boolean {
                val uri = request.url
                // 只允許本地 App 來源在 WebView 內導覽，外部連結交給系統瀏覽器
                if (uri.scheme == "https" && uri.host == ASSET_HOST) {
                    return false
                }
                return try {
                    startActivity(Intent(Intent.ACTION_VIEW, uri))
                    true
                } catch (_: Exception) {
                    false
                }
            }
        }

        webView.webChromeClient = object : WebChromeClient() {
            override fun onPermissionRequest(request: PermissionRequest) {
                val origin = request.origin
                val isAppOrigin = origin?.scheme == "https" && origin.host == ASSET_HOST
                val wantsAudio = request.resources.contains(PermissionRequest.RESOURCE_AUDIO_CAPTURE)
                if (!isAppOrigin || !wantsAudio) {
                    request.deny()
                    return
                }
                val hasPermission = ContextCompat.checkSelfPermission(
                    this@MainActivity,
                    Manifest.permission.RECORD_AUDIO
                ) == PackageManager.PERMISSION_GRANTED

                if (hasPermission) {
                    request.grant(arrayOf(PermissionRequest.RESOURCE_AUDIO_CAPTURE))
                } else {
                    pendingPermissionRequest?.deny()
                    pendingPermissionRequest = request
                    requestAudioPermissionLauncher.launch(Manifest.permission.RECORD_AUDIO)
                }
            }

            override fun onShowFileChooser(
                webView: WebView,
                filePathCallback: ValueCallback<Array<Uri>>,
                fileChooserParams: FileChooserParams
            ): Boolean {
                fileChooserCallback?.onReceiveValue(null)
                fileChooserCallback = filePathCallback
                return try {
                    fileChooserLauncher.launch(fileChooserParams.createIntent())
                    true
                } catch (_: Exception) {
                    fileChooserCallback = null
                    filePathCallback.onReceiveValue(null)
                    false
                }
            }
        }
    }

    private fun fixMimeType(rawPath: String?, response: WebResourceResponse) {
        val path = rawPath?.lowercase(Locale.ROOT) ?: return
        when {
            path.endsWith(".mjs") || path.endsWith(".js") -> response.mimeType = "text/javascript"
            path.endsWith(".wasm") -> response.mimeType = "application/wasm"
            path.endsWith(".webmanifest") -> response.mimeType = "application/manifest+json"
            path.endsWith(".onnx") -> response.mimeType = "application/octet-stream"
        }
    }

    /**
     * 提供給網頁端呼叫的原生檔案儲存、分享與低延遲鋼琴發聲介面。
     */
    private inner class VocalMidiBridge {

        @JavascriptInterface
        fun nativeNoteOn(midi: Int) {
            keySynth.noteOn(midi)
        }

        @JavascriptInterface
        fun nativeNoteOff(midi: Int) {
            keySynth.noteOff(midi)
        }

        @JavascriptInterface
        fun nativeAllNotesOff() {
            keySynth.allNotesOff()
        }

        @JavascriptInterface
        fun nativeSynthPrepare() {
            keySynth.prepare()
        }

        @JavascriptInterface
        fun saveFile(name: String, mime: String, base64: String): Boolean {
            return try {
                val safeName = sanitizeFileName(name)
                val safeMime = mime.ifBlank { "application/octet-stream" }
                val bytes = Base64.decode(base64, Base64.DEFAULT)

                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    val values = ContentValues().apply {
                        put(MediaStore.Downloads.DISPLAY_NAME, safeName)
                        put(MediaStore.Downloads.MIME_TYPE, safeMime)
                        put(
                            MediaStore.Downloads.RELATIVE_PATH,
                            "${Environment.DIRECTORY_DOWNLOADS}/VocalMIDI"
                        )
                        put(MediaStore.Downloads.IS_PENDING, 1)
                    }
                    val resolver = contentResolver
                    val uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
                        ?: throw IllegalStateException("無法建立 MediaStore 下載項目")
                    resolver.openOutputStream(uri)?.use { it.write(bytes) }
                        ?: throw IllegalStateException("無法開啟下載輸出串流")
                    values.clear()
                    values.put(MediaStore.Downloads.IS_PENDING, 0)
                    resolver.update(uri, values, null, null)
                    showToast("已儲存到 Downloads/VocalMIDI/$safeName")
                } else {
                    val dir = getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS)
                        ?: filesDir
                    if (!dir.exists()) dir.mkdirs()
                    val outFile = uniqueFile(dir, safeName)
                    outFile.writeBytes(bytes)
                    showToast("已儲存：${outFile.absolutePath}")
                }
                true
            } catch (e: Exception) {
                showToast("儲存失敗：${e.message ?: "未知錯誤"}")
                false
            }
        }

        @JavascriptInterface
        fun shareFile(name: String, mime: String, base64: String) {
            try {
                val safeName = sanitizeFileName(name)
                val safeMime = mime.ifBlank { "application/octet-stream" }
                val bytes = Base64.decode(base64, Base64.DEFAULT)

                val exportDir = File(cacheDir, "exports").apply {
                    if (!exists()) mkdirs()
                }
                val outFile = File(exportDir, safeName)
                outFile.writeBytes(bytes)

                val uri = FileProvider.getUriForFile(
                    this@MainActivity,
                    "${BuildConfig.APPLICATION_ID}.fileprovider",
                    outFile
                )
                val intent = Intent(Intent.ACTION_SEND).apply {
                    type = safeMime
                    putExtra(Intent.EXTRA_STREAM, uri)
                    addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                }
                runOnUiThread {
                    startActivity(Intent.createChooser(intent, "分享檔案"))
                }
            } catch (e: Exception) {
                showToast("分享失敗：${e.message ?: "未知錯誤"}")
            }
        }

        private fun sanitizeFileName(raw: String): String {
            val trimmed = raw.substringAfterLast('/').substringAfterLast('\\').trim()
            return trimmed.replace(Regex("[\\\\/:*?\"<>|]"), "_").ifEmpty { "export.bin" }
        }

        private fun uniqueFile(dir: File, name: String): File {
            var candidate = File(dir, name)
            if (!candidate.exists()) return candidate
            val dot = name.lastIndexOf('.')
            val base = if (dot > 0) name.substring(0, dot) else name
            val ext = if (dot > 0) name.substring(dot) else ""
            var idx = 1
            while (candidate.exists()) {
                candidate = File(dir, "$base ($idx)$ext")
                idx++
            }
            return candidate
        }

        private fun showToast(message: String) {
            runOnUiThread {
                Toast.makeText(this@MainActivity, message, Toast.LENGTH_LONG).show()
            }
        }
    }

    companion object {
        private const val ASSET_HOST = "appassets.androidplatform.net"
        private const val START_URL = "https://$ASSET_HOST/index.html"
    }
}
