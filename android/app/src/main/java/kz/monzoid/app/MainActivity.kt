package kz.monzoid.app

import android.annotation.SuppressLint
import android.app.AlertDialog
import android.content.ActivityNotFoundException
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Color
import android.net.Uri
import android.os.Bundle
import android.text.InputType
import android.view.Gravity
import android.view.View
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.webkit.JsResult
import android.webkit.RenderProcessGoneDetail
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.addCallback
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.graphics.ColorUtils
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import java.io.ByteArrayInputStream
import org.json.JSONObject

/**
 * Веб-версия Monzoid на весь экран. Весь интерфейс приходит с сервера, поэтому обновляется без переустановки.
 * Здесь только то, чего страница не умеет: возврат из Telegram, кнопка «Назад», выбор файла, экран без связи.
 */
class MainActivity : ComponentActivity() {
    private lateinit var root: FrameLayout
    private lateinit var web: WebView
    private lateinit var offline: View
    private var files: ValueCallback<Array<Uri>>? = null
    private var failed = false

    private val pickFiles = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        files?.onReceiveValue(picked(result.data))
        files = null
    }

    private val prefs by lazy { getSharedPreferences("monzoid", MODE_PRIVATE) }

    /** Адрес сервера: вшит при сборке, меняется на экране «Сервер не отвечает», если сервер переехал. */
    private var server: String
        get() = prefs.getString("server", null) ?: BuildConfig.SERVER_URL
        set(value) = prefs.edit().putString("server", value).apply()

    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        root = FrameLayout(this)
        root.setBackgroundColor(getColor(R.color.background))
        // Отступы под полосы системы и клавиатуру даёт приложение, странице они уже не достаются
        ViewCompat.setOnApplyWindowInsetsListener(root) { view, insets ->
            val bars = insets.getInsets(
                WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout() or WindowInsetsCompat.Type.ime(),
            )
            view.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            WindowInsetsCompat.CONSUMED
        }
        setContentView(root)
        offline = offlineScreen()
        createWeb()
        root.addView(offline, FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT))

        onBackPressedDispatcher.addCallback(this) {
            if (offline.visibility == View.VISIBLE) {
                moveTaskToBack(true)
            } else {
                web.evaluateJavascript("!!(window.monzoidBack && window.monzoidBack())") { handled ->
                    if (handled != "true") moveTaskToBack(true)
                }
            }
        }

        if (server.isEmpty()) askServer() else open(intent)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        if (loginCode(intent) != null) open(intent)
    }

    override fun onDestroy() {
        web.destroy()
        super.onDestroy()
    }

    private fun loginCode(intent: Intent?): String? {
        val uri = intent?.data?.takeIf { intent.action == Intent.ACTION_VIEW && it.scheme == "monzoid" && it.host == "login" }
        return uri?.getQueryParameter("code")?.takeIf { Regex("\\d{6}").matches(it) }
    }

    /** Код уходит странице после #: если она уже открыта, WebView меняет только адрес, без перезагрузки. */
    private fun open(intent: Intent?) {
        val code = loginCode(intent)
        failed = false
        web.loadUrl(if (code == null) "$server/" else "$server/#code=$code")
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun createWeb() {
        web = WebView(this).apply {
            setBackgroundColor(Color.TRANSPARENT)
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.allowFileAccess = false
            settings.allowContentAccess = false
            // Новые окна не заводим: внешние ссылки уходят в другие приложения через shouldOverrideUrlLoading
            settings.setSupportMultipleWindows(false)
            settings.javaScriptCanOpenWindowsAutomatically = true
            webViewClient = Client()
            webChromeClient = Chrome()
        }
        root.addView(web, 0, FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT))
        bridge()
    }

    /** Страница сообщает цвет фона для полос системы. Мост виден только страницам нашего сервера. */
    private fun bridge() {
        if (server.isEmpty() || !WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) return
        WebViewCompat.addWebMessageListener(web, "MonzoidAndroid", setOf(server)) { _, message, _, _, _ ->
            val color = runCatching { cssColor(JSONObject(message.data ?: "").getString("background")) }.getOrNull()
            if (color != null) paint(color)
        }
    }

    private fun cssColor(css: String): Int? {
        val rgb = Regex("rgb\\((\\d+), (\\d+), (\\d+)\\)").matchEntire(css) ?: return null
        val (r, g, b) = rgb.destructured
        return Color.rgb(r.toInt(), g.toInt(), b.toInt())
    }

    private fun paint(color: Int) {
        root.setBackgroundColor(color)
        val light = ColorUtils.calculateLuminance(color) > 0.5
        WindowCompat.getInsetsController(window, root).apply {
            isAppearanceLightStatusBars = light
            isAppearanceLightNavigationBars = light
        }
    }

    private fun isOurs(url: Uri): Boolean {
        val home = Uri.parse(server)
        return url.scheme == home.scheme && url.authority == home.authority
    }

    private fun openOutside(url: Uri) {
        if (url.scheme !in setOf("https", "http", "tg", "mailto", "tel")) return
        // Ссылка на бота со «Стартом» сразу в Telegram, минуя страницу t.me и выбор браузера
        val bot = url.pathSegments.singleOrNull()
        val start = if (url.host == "t.me") url.getQueryParameter("start") else null
        if (bot != null && start != null) {
            val direct = Uri.Builder().scheme("tg").authority("resolve")
                .appendQueryParameter("domain", bot).appendQueryParameter("start", start).build()
            if (view(direct)) return
        }
        if (!view(url)) Toast.makeText(this, "Не нашлось приложения для этой ссылки", Toast.LENGTH_LONG).show()
    }

    private fun view(url: Uri): Boolean = try {
        startActivity(Intent(Intent.ACTION_VIEW, url).addCategory(Intent.CATEGORY_BROWSABLE))
        true
    } catch (_: ActivityNotFoundException) {
        false
    }

    private fun picked(data: Intent?): Array<Uri>? {
        val clip = data?.clipData
        if (clip != null) return Array(clip.itemCount) { clip.getItemAt(it).uri }
        return data?.data?.let { arrayOf(it) }
    }

    private inner class Client : WebViewClient() {
        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            if (isOurs(request.url)) return false
            openOutside(request.url)
            return true
        }

        // Скрипт Telegram нужен только внутри Telegram. Здесь он пустой: запуск не ждёт telegram.org
        override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? =
            if (request.url.host == "telegram.org") {
                WebResourceResponse("text/javascript", "utf-8", ByteArrayInputStream(ByteArray(0)))
            } else {
                null
            }

        override fun onPageStarted(view: WebView, url: String, favicon: Bitmap?) {
            failed = false
        }

        override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
            if (request.isForMainFrame) fail()
        }

        override fun onReceivedHttpError(view: WebView, request: WebResourceRequest, response: WebResourceResponse) {
            if (request.isForMainFrame) fail()
        }

        override fun onPageFinished(view: WebView, url: String) {
            if (!failed) offline.visibility = View.GONE
        }

        // Систему прижало по памяти и она закрыла страницу: открываем заново, а не падаем
        override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
            root.removeView(web)
            web.destroy()
            createWeb()
            open(null)
            return true
        }
    }

    private fun fail() {
        failed = true
        offline.visibility = View.VISIBLE
    }

    private inner class Chrome : WebChromeClient() {
        override fun onShowFileChooser(view: WebView, callback: ValueCallback<Array<Uri>>, params: FileChooserParams): Boolean {
            files?.onReceiveValue(null)
            files = callback
            val pick = params.createIntent()
            if (params.mode == FileChooserParams.MODE_OPEN_MULTIPLE) pick.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
            try {
                pickFiles.launch(pick)
            } catch (_: ActivityNotFoundException) {
                files = null
                return false
            }
            return true
        }

        override fun onJsConfirm(view: WebView, url: String, message: String, result: JsResult): Boolean {
            AlertDialog.Builder(this@MainActivity)
                .setMessage(message)
                .setPositiveButton("Да") { _, _ -> result.confirm() }
                .setNegativeButton("Отмена") { _, _ -> result.cancel() }
                .setOnCancelListener { result.cancel() }
                .show()
            return true
        }
    }

    private fun offlineScreen(): View {
        val pad = (24 * resources.displayMetrics.density).toInt()
        return LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setPadding(pad, pad, pad, pad)
            setBackgroundColor(getColor(R.color.background))
            isClickable = true
            visibility = View.GONE
            addView(TextView(context).apply {
                text = "Сервер не отвечает. Проверь интернет и попробуй ещё раз."
                textSize = 17f
                gravity = Gravity.CENTER
                setTextColor(getColor(R.color.text))
                setPadding(0, 0, 0, pad)
            })
            addView(Button(context).apply {
                text = "Повторить"
                setOnClickListener { open(intent) }
            })
            addView(Button(context).apply {
                text = "Сменить адрес сервера"
                setOnClickListener { askServer() }
            })
        }
    }

    private fun askServer() {
        val pad = (20 * resources.displayMetrics.density).toInt()
        val input = EditText(this).apply {
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI
            setText(server.ifEmpty { "https://" })
        }
        val box = FrameLayout(this).apply {
            setPadding(pad, 0, pad, 0)
            addView(input)
        }
        fail()
        AlertDialog.Builder(this)
            .setTitle("Адрес сервера")
            .setMessage("Меняй, только если сервер Monzoid переехал. Войти нужно будет заново.")
            .setView(box)
            .setPositiveButton("Сохранить") { _, _ ->
                val url = Uri.parse(input.text.toString().trim())
                if (url.scheme != "https" || url.host.isNullOrEmpty()) {
                    Toast.makeText(this, "Нужен адрес вида https://…", Toast.LENGTH_LONG).show()
                } else {
                    server = "https://${url.authority}"
                    // Мост привязан к адресу, поэтому страница создаётся заново
                    root.removeView(web)
                    web.destroy()
                    createWeb()
                    open(null)
                }
            }
            .setNegativeButton("Отмена", null)
            .show()
    }
}
