package com.n9tools.nitrotrial

import android.content.Intent
import android.os.Bundle
import android.view.KeyEvent
import androidx.core.view.WindowCompat
import com.margelo.nitro.app.n9clerk.HybridN9Clerk
import com.margelo.nitro.app.n9platform.HybridN9Platform
import com.margelo.nitro.app.n9uikit.HybridN9UIKit
import com.margelo.nitro.navigation.AndroidNavigationChrome
import com.margelo.nitroui.runtime.NitroActivity
import org.json.JSONObject

class MainActivity : NitroActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    // Preload libghostty-vt.so before NitroUIRuntime loads so Android's linker satisfies its SONAME.
    System.loadLibrary("ghostty-vt")
    HybridN9Platform.startStartupPrefetch(applicationContext)
    val launchedFromHistory = isLaunchedFromHistory(intent)
    if (savedInstanceState != null || launchedFromHistory) {
      clearNavigationIntent()
    }
    super.onCreate(savedInstanceState)
    WindowCompat.setDecorFitsSystemWindows(window, false)
    AndroidNavigationChrome.applyWindowChrome(this)
    if (savedInstanceState == null && !launchedFromHistory) {
      forwardIntent(intent)
    }
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    setIntent(intent)
    if (isLaunchedFromHistory(intent)) {
      clearNavigationIntent()
      return
    }
    forwardIntent(intent)
  }

  override fun dispatchKeyEvent(event: KeyEvent): Boolean {
    if (HybridN9UIKit.handleHardwareKeyEvent(event)) return true
    return super.dispatchKeyEvent(event)
  }

  private fun isLaunchedFromHistory(intent: Intent?): Boolean =
    intent != null && (intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0

  private fun clearNavigationIntent() {
    setIntent(Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER))
  }

  private fun forwardIntent(intent: Intent?) {
    if (intent == null) return
    if (intent.action == Intent.ACTION_SEND || intent.action == Intent.ACTION_SEND_MULTIPLE) {
      if (HybridN9Platform.handleIncomingShareIntent(this, intent)) {
        clearNavigationIntent()
      }
      return
    }
    val shortcutHref = intent.getStringExtra(HybridN9Platform.EXTRA_SHORTCUT_HREF)
    if (!shortcutHref.isNullOrBlank()) {
      HybridN9Platform.handleAppShortcut(shortcutHref)
      clearNavigationIntent()
      return
    }
    var consumed = false
    val url = intent.dataString
    if (url != null) {
      if (
        NITRO_SCHEMES.any { url.startsWith("$it://") } &&
        HybridN9Clerk.handleOAuthCallback(url)
      ) {
        clearNavigationIntent()
        return
      }
      if (
        APP_LINK_SCHEMES.any { url.startsWith("$it://") } ||
        url.startsWith("https://n9.berserkapi.com")
      ) {
        HybridN9Platform.handleOpenURL(url)
        consumed = true
      }
    }
    extractNotificationBody(intent)?.let { bodyJson ->
      HybridN9Platform.handleNotificationResponse(bodyJson)
      consumed = true
    }
    if (consumed) {
      clearNavigationIntent()
    }
  }

  private fun extractNotificationBody(intent: Intent): String? {
    val explicit = intent.getStringExtra(HybridN9Platform.EXTRA_NOTIFICATION_BODY)
    if (!explicit.isNullOrBlank()) return explicit
    val extras = intent.extras ?: return null
    val rawBody = extras.getString("body")
    if (!rawBody.isNullOrBlank()) return rawBody
    val envId = extras.getString("environmentId")
    val threadId = extras.getString("threadId")
    val deepLink = extras.getString("deepLink")
    if (envId.isNullOrBlank() && threadId.isNullOrBlank() && deepLink.isNullOrBlank()) return null
    return JSONObject().apply {
      if (!envId.isNullOrBlank()) put("environmentId", envId)
      if (!threadId.isNullOrBlank()) put("threadId", threadId)
      if (!deepLink.isNullOrBlank()) put("deepLink", deepLink)
    }.toString()
  }
}

/** This app's own schemes. */
private val NITRO_SCHEMES = listOf("n9nitro", "n9nitro-dev")

/** Schemes routed into the app, including the RN app's (`n9*`, `n9code*`). */
private val APP_LINK_SCHEMES =
  NITRO_SCHEMES + listOf("n9", "n9-dev", "n9-preview", "n9code", "n9code-dev", "n9code-preview")
