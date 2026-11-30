package com.igseek.app

import android.annotation.SuppressLint
import android.app.Dialog
import android.content.Context
import android.content.Intent
import android.content.SharedPreferences
import android.graphics.Color
import android.net.Uri
import android.os.Bundle
import android.os.Message
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.webkit.*
import android.widget.FrameLayout
import android.widget.ImageButton
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity
import androidx.core.view.WindowInsetsControllerCompat

class MainActivity : AppCompatActivity() {

    private lateinit var webView: WebView
    private var fileUploadCallback: ValueCallback<Array<Uri>>? = null
    private var activePopupDialog: Dialog? = null
    private var activePopupWebView: WebView? = null

    /** Root container: the WebView plus the launch overlay that hides the hand-off. */
    private lateinit var rootLayout: FrameLayout
    private var splashOverlay: View? = null
    private var splashHidden = false
    private var bodyBg: Int = Color.parseColor("#F8F8FA")

    private inner class NativeStorageBridge(context: Context) {
        private val prefs = context.applicationContext.getSharedPreferences(
            "igseek_persist_prefs",
            Context.MODE_PRIVATE
        )

        @JavascriptInterface
        fun getItem(key: String?): String? {
            if (key.isNullOrEmpty()) return null
            return prefs.getString(key, null)
        }

        @JavascriptInterface
        fun setItem(key: String?, value: String?) {
            if (key.isNullOrEmpty()) return
            prefs.edit().putString(key, value ?: "").commit()
        }

        @JavascriptInterface
        fun removeItem(key: String?) {
            if (key.isNullOrEmpty()) return
            prefs.edit().remove(key).commit()
        }

        /** Tells the web build that it is running inside the APK (native shell mode). */
        @JavascriptInterface
        fun getRuntime(): String = "apk"

        /**
         * Called by the site as soon as the first real frame is painted.
         * Only then the launch overlay is removed, so the user sees the finished
         * interface instead of a white flash between the launcher and the page.
         */
        @JavascriptInterface
        fun pageReady() {
            runOnUiThread { hideSplash() }
        }
    }

    private lateinit var nativeBridge: NativeStorageBridge

    // Target web app URL (an intent extra is honoured for QA / staging builds).
    private val targetUrl: String by lazy {
        intent?.getStringExtra(EXTRA_TARGET_URL)?.takeIf { it.startsWith("http") }
            ?: getString(R.string.app_web_url)
    }

    private val themePrefs: SharedPreferences
        get() = getSharedPreferences("igseek_persist_prefs", Context.MODE_PRIVATE)

    private fun isDarkThemeChosen(): Boolean =
        themePrefs.getString("igseek:theme", null) == "dark"

    /**
     * Window chrome follows the same palette as the web build, so the status and
     * navigation bars do not change colour at the moment the WebView takes over.
     */
    private fun applyWindowChrome() {
        val dark = isDarkThemeChosen()
        bodyBg = Color.parseColor(if (dark) "#09090B" else "#F8F8FA")
        window.statusBarColor = bodyBg
        window.navigationBarColor = bodyBg
        WindowInsetsControllerCompat(window, window.decorView).apply {
            isAppearanceLightStatusBars = !dark
            isAppearanceLightNavigationBars = !dark
        }
    }

    /**
     * Launch overlay painted in the app colours: it looks exactly like the native
     * splash screen, so the hand-off to the WebView stays invisible for the user.
     */
    private fun buildSplashOverlay(): View {
        val dark = isDarkThemeChosen()
        val bg = Color.parseColor(if (dark) "#09090B" else "#F8F8FA")
        val fg = Color.parseColor(if (dark) "#F4F4F6" else "#09090B")
        val muted = Color.parseColor(if (dark) "#8A8A96" else "#71717A")

        val column = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            layoutParams = FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
        }

        val wordmark = TextView(this).apply {
            text = "IGseek"
            setTextColor(fg)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 28f)
            typeface = android.graphics.Typeface.DEFAULT_BOLD
            gravity = Gravity.CENTER
            letterSpacing = -0.02f
        }

        val caption = TextView(this).apply {
            text = "AI copilot for creators & builders"
            setTextColor(muted)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
            gravity = Gravity.CENTER
        }

        val spinner = ProgressBar(this).apply {
            indeterminateTintList = android.content.res.ColorStateList.valueOf(
                Color.parseColor("#EF4444")
            )
            val sizePx = TypedValue.applyDimension(
                TypedValue.COMPLEX_UNIT_DIP, 22f, resources.displayMetrics
            ).toInt()
            layoutParams = LinearLayout.LayoutParams(sizePx, sizePx).apply {
                topMargin = TypedValue.applyDimension(
                    TypedValue.COMPLEX_UNIT_DIP, 22f, resources.displayMetrics
                ).toInt()
            }
        }

        val captionParams = LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT,
            ViewGroup.LayoutParams.WRAP_CONTENT
        ).apply {
            topMargin = TypedValue.applyDimension(
                TypedValue.COMPLEX_UNIT_DIP, 6f, resources.displayMetrics
            ).toInt()
        }

        column.addView(wordmark)
        column.addView(caption, captionParams)
        column.addView(spinner)

        return FrameLayout(this).apply {
            setBackgroundColor(bg)
            layoutParams = FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
            addView(column)
            isClickable = true
        }
    }

    private fun hideSplash() {
        if (splashHidden) return
        splashHidden = true
        val overlay = splashOverlay ?: return
        splashOverlay = null
        overlay.animate()
            .alpha(0f)
            .setDuration(180L)
            .withEndAction {
                try {
                    rootLayout.removeView(overlay)
                } catch (_: Exception) {
                }
            }
            .start()
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun configureSettings(settings: WebSettings, isPopup: Boolean = false) {
        settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            databaseEnabled = true
            allowFileAccess = true
            allowContentAccess = true
            loadWithOverviewMode = true
            useWideViewPort = true
            mediaPlaybackRequiresUserGesture = false
            mixedContentMode = WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
            javaScriptCanOpenWindowsAutomatically = true
            setSupportMultipleWindows(true)
            val cleanUa = userAgentString
                .replace("; wv", "")
                .replace("wv;", "")
                .replace(Regex("""Version/\d+(?:\.\d+)?\s*"""), "")
                .replace(Regex("""\s+"""), " ")
                .trim()
            userAgentString = if (isPopup) {
                cleanUa
            } else if (!cleanUa.contains("IGseekAndroidApp")) {
                "$cleanUa IGseekAndroidApp/1.0"
            } else {
                cleanUa
            }
        }
    }

    private fun handleNonHttpScheme(url: String?, targetView: WebView?): Boolean {
        if (url.isNullOrBlank()) return false
        val lower = url.lowercase()
        // Keep ALL HTTP/HTTPS web, auth, and registration URLs strictly inside the APK WebView.
        if (
            lower.startsWith("http://") ||
            lower.startsWith("https://") ||
            lower.startsWith("about:") ||
            lower.startsWith("blob:") ||
            lower.startsWith("data:") ||
            lower.startsWith("javascript:")
        ) {
            return false
        }
        if (lower.startsWith("intent:")) {
            try {
                val intent = Intent.parseUri(url, Intent.URI_INTENT_SCHEME)
                val fallbackUrl = intent.getStringExtra("browser_fallback_url")
                val dataStr = intent.dataString
                val innerWebUrl = when {
                    !dataStr.isNullOrBlank() && (dataStr.startsWith("http://", true) || dataStr.startsWith("https://", true)) -> dataStr
                    !fallbackUrl.isNullOrBlank() && (fallbackUrl.startsWith("http://", true) || fallbackUrl.startsWith("https://", true)) -> fallbackUrl
                    else -> null
                }
                if (innerWebUrl != null) {
                    targetView?.loadUrl(innerWebUrl)
                    return true
                }
                startActivity(intent)
                return true
            } catch (_: Exception) {
                return true
            }
        }
        return try {
            val intent = Intent(Intent.ACTION_VIEW, Uri.parse(url))
            startActivity(intent)
            true
        } catch (_: Exception) {
            true
        }
    }

    private fun openInAppPopup(resultMsg: Message?): Boolean {
        val transport = resultMsg?.obj as? WebView.WebViewTransport ?: return false

        activePopupDialog?.dismiss()
        activePopupDialog = null
        activePopupWebView = null

        val container = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            layoutParams = ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
            setBackgroundColor(Color.WHITE)
        }

        val titleView = TextView(this).apply {
            text = "IGseek"
            setTextColor(Color.parseColor("#18181B"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
            layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
        }

        val closeBtn = ImageButton(this).apply {
            setImageResource(android.R.drawable.ic_menu_close_clear_cancel)
            setColorFilter(Color.parseColor("#18181B"))
            setBackgroundColor(Color.TRANSPARENT)
            contentDescription = "Close"
            val sizePx = TypedValue.applyDimension(
                TypedValue.COMPLEX_UNIT_DIP, 40f, resources.displayMetrics
            ).toInt()
            layoutParams = LinearLayout.LayoutParams(sizePx, sizePx)
        }

        val headerPad = TypedValue.applyDimension(
            TypedValue.COMPLEX_UNIT_DIP, 12f, resources.displayMetrics
        ).toInt()
        val header = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(headerPad, headerPad / 2, headerPad / 2, headerPad / 2)
            setBackgroundColor(Color.parseColor("#F4F4F5"))
            addView(titleView)
            addView(closeBtn)
        }

        val popupWebView = WebView(this).apply {
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                0,
                1f
            )
            configureSettings(settings, isPopup = true)
            addJavascriptInterface(nativeBridge, "IGseekNativeBridge")
            CookieManager.getInstance().setAcceptThirdPartyCookies(this, true)
        }

        val dialog = Dialog(this, android.R.style.Theme_DeviceDefault_Light_NoActionBar)
        closeBtn.setOnClickListener {
            dialog.dismiss()
        }

        popupWebView.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
                return handleNonHttpScheme(request?.url?.toString(), view)
            }

            @Deprecated("Deprecated in Java")
            override fun shouldOverrideUrlLoading(view: WebView?, url: String?): Boolean {
                return handleNonHttpScheme(url, view)
            }

            override fun onPageFinished(view: WebView?, url: String?) {
                super.onPageFinished(view, url)
                val pageTitle = view?.title?.takeIf { it.isNotBlank() }
                if (pageTitle != null) {
                    titleView.text = pageTitle
                }
            }
        }

        popupWebView.webChromeClient = object : WebChromeClient() {
            override fun onCloseWindow(window: WebView?) {
                dialog.dismiss()
            }

            override fun onCreateWindow(
                view: WebView?,
                isDialog: Boolean,
                isUserGesture: Boolean,
                nestedResultMsg: Message?
            ): Boolean {
                val hitUrl = view?.hitTestResult?.extra
                if (!hitUrl.isNullOrBlank() && !handleNonHttpScheme(hitUrl, popupWebView)) {
                    popupWebView.loadUrl(hitUrl)
                    return false
                }
                return openInAppPopup(nestedResultMsg)
            }

            override fun onShowFileChooser(
                webView: WebView?,
                filePathCallback: ValueCallback<Array<Uri>>?,
                fileChooserParams: FileChooserParams?
            ): Boolean {
                return startFileChooser(filePathCallback, fileChooserParams)
            }
        }

        dialog.setOnDismissListener {
            try {
                CookieManager.getInstance().flush()
            } catch (_: Exception) {
            }
            try {
                (popupWebView.parent as? ViewGroup)?.removeView(popupWebView)
                popupWebView.destroy()
            } catch (_: Exception) {
            }
            if (activePopupDialog === dialog) {
                activePopupDialog = null
                activePopupWebView = null
            }
        }

        container.addView(header)
        container.addView(popupWebView)
        dialog.setContentView(container)

        activePopupDialog = dialog
        activePopupWebView = popupWebView
        dialog.show()

        transport.webView = popupWebView
        resultMsg.sendToTarget()
        return true
    }

    private fun startFileChooser(
        filePathCallback: ValueCallback<Array<Uri>>?,
        fileChooserParams: WebChromeClient.FileChooserParams?
    ): Boolean {
        fileUploadCallback?.onReceiveValue(null)
        fileUploadCallback = filePathCallback

        val intent = fileChooserParams?.createIntent() ?: Intent(Intent.ACTION_GET_CONTENT).apply {
            type = "*/*"
        }
        return try {
            startActivityForResult(intent, 1001)
            true
        } catch (_: Exception) {
            fileUploadCallback = null
            false
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        nativeBridge = NativeStorageBridge(this)
        applyWindowChrome()

        val cookieManager = CookieManager.getInstance()
        cookieManager.setAcceptCookie(true)

        webView = WebView(this).apply {
            configureSettings(settings, isPopup = false)
            addJavascriptInterface(nativeBridge, "IGseekNativeBridge")
            cookieManager.setAcceptThirdPartyCookies(this, true)

            // Same background as the page: no white flash while the first frame is drawn.
            setBackgroundColor(bodyBg)
            overScrollMode = View.OVER_SCROLL_NEVER
            isVerticalScrollBarEnabled = false
            isHorizontalScrollBarEnabled = false
            val debuggable = (applicationInfo.flags and android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE) != 0
            WebView.setWebContentsDebuggingEnabled(debuggable)

            webViewClient = object : WebViewClient() {
                override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
                    return handleNonHttpScheme(request?.url?.toString(), view)
                }

                @Deprecated("Deprecated in Java")
                override fun shouldOverrideUrlLoading(view: WebView?, url: String?): Boolean {
                    return handleNonHttpScheme(url, view)
                }

                override fun onPageFinished(view: WebView?, url: String?) {
                    super.onPageFinished(view, url)
                    // Fallback in case the site could not reach the JS bridge in time.
                    view?.postDelayed({ hideSplash() }, 350L)
                }

                override fun onReceivedError(
                    view: WebView?,
                    request: WebResourceRequest?,
                    error: WebResourceError?
                ) {
                    super.onReceivedError(view, request, error)
                    // Never leave the user stuck on the launch overlay when offline.
                    if (request?.isForMainFrame == true) hideSplash()
                }
            }

            webChromeClient = object : WebChromeClient() {
                override fun onCreateWindow(
                    view: WebView?,
                    isDialog: Boolean,
                    isUserGesture: Boolean,
                    resultMsg: Message?
                ): Boolean {
                    return openInAppPopup(resultMsg)
                }

                // Handle file uploads (photo / attachments)
                override fun onShowFileChooser(
                    webView: WebView?,
                    filePathCallback: ValueCallback<Array<Uri>>?,
                    fileChooserParams: FileChooserParams?
                ): Boolean {
                    return startFileChooser(filePathCallback, fileChooserParams)
                }
            }

        }

        rootLayout = FrameLayout(this).apply {
            setBackgroundColor(bodyBg)
        }
        rootLayout.addView(
            webView,
            FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
        )

        // Painted immediately, removed only once the web build reports a rendered frame.
        val overlay = buildSplashOverlay()
        splashOverlay = overlay
        rootLayout.addView(overlay)

        setContentView(rootLayout)
        webView.loadUrl(targetUrl)
    }

    override fun onPause() {
        super.onPause()
        try {
            CookieManager.getInstance().flush()
        } catch (_: Exception) {
        }
    }

    override fun onStop() {
        super.onStop()
        try {
            CookieManager.getInstance().flush()
        } catch (_: Exception) {
        }
    }

    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode == 1001) {
            if (fileUploadCallback == null) return
            var results: Array<Uri>? = null
            if (resultCode == RESULT_OK && data != null) {
                val dataString = data.dataString
                if (dataString != null) {
                    results = arrayOf(Uri.parse(dataString))
                } else if (data.clipData != null) {
                    val count = data.clipData!!.itemCount
                    results = Array(count) { i -> data.clipData!!.getItemAt(i).uri }
                }
            }
            fileUploadCallback?.onReceiveValue(results)
            fileUploadCallback = null
        }
    }

    companion object {
        const val EXTRA_TARGET_URL = "igseek.target_url"
    }

    override fun onBackPressed() {
        val popup = activePopupDialog
        val popupWv = activePopupWebView
        if (popup != null && popup.isShowing) {
            if (popupWv != null && popupWv.canGoBack()) {
                popupWv.goBack()
            } else {
                popup.dismiss()
            }
            return
        }
        if (webView.canGoBack()) {
            webView.goBack()
        } else {
            super.onBackPressed()
        }
    }
}
