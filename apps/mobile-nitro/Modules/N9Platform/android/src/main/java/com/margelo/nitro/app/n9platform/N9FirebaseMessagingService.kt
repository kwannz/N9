package com.margelo.nitro.app.n9platform

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage
import org.json.JSONObject

class N9FirebaseMessagingService : FirebaseMessagingService() {
  override fun onNewToken(token: String) {
    super.onNewToken(token)
    HybridN9Platform.handlePushToken(token)
  }

  override fun onMessageReceived(message: RemoteMessage) {
    super.onMessageReceived(message)
    if (message.data["n9_kind"] == "agent_activity") {
      N9AgentNotifications.receive(this, message.data)
      return
    }
    val bodyJson = extractBodyJson(message.data)
    val deepLink = bodyJson?.optString("deepLink")?.takeIf { it.isNotEmpty() }
      ?: message.data["deepLink"]?.takeIf { it.isNotEmpty() }

    if (HybridN9Platform.isDeepLinkForegroundSuppressed(deepLink)) {
      return
    }

    val title = message.notification?.title
      ?: message.data["title"]
      ?: "N9"
    val text = message.notification?.body
      ?: message.data["message"]
      ?: message.data["subtitle"]
      ?: ""

    showNotification(title, text, bodyJson?.toString())
  }

  private fun extractBodyJson(data: Map<String, String>): JSONObject? {
    data["body"]?.takeIf { it.isNotBlank() }?.let { raw ->
      runCatching { return JSONObject(raw) }
    }
    val environmentId = data["environmentId"]
    val threadId = data["threadId"]
    val deepLink = data["deepLink"]
    if (environmentId == null && threadId == null && deepLink == null) return null
    return JSONObject().apply {
      if (!environmentId.isNullOrEmpty()) put("environmentId", environmentId)
      if (!threadId.isNullOrEmpty()) put("threadId", threadId)
      if (!deepLink.isNullOrEmpty()) put("deepLink", deepLink)
    }
  }

  private fun showNotification(title: String, text: String, bodyJson: String?) {
    ensureChannel()
    val launchIntent = packageManager.getLaunchIntentForPackage(packageName)?.apply {
      flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
      if (!bodyJson.isNullOrEmpty()) {
        putExtra(HybridN9Platform.EXTRA_NOTIFICATION_BODY, bodyJson)
      }
    }
    val pendingIntent = launchIntent?.let {
      PendingIntent.getActivity(
        this,
        (bodyJson?.hashCode() ?: System.currentTimeMillis().toInt()),
        it,
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
      )
    }
    val builder = NotificationCompat.Builder(this, CHANNEL_ID)
      .setSmallIcon(applicationInfo.icon)
      .setContentTitle(title)
      .setContentText(text)
      .setStyle(NotificationCompat.BigTextStyle().bigText(text))
      .setPriority(NotificationCompat.PRIORITY_HIGH)
      .setAutoCancel(true)
    if (pendingIntent != null) builder.setContentIntent(pendingIntent)

    runCatching {
      NotificationManagerCompat.from(this).notify(
        (bodyJson?.hashCode() ?: System.currentTimeMillis().toInt()),
        builder.build(),
      )
    }
  }

  private fun ensureChannel() {
    val manager = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
    if (manager.getNotificationChannel(CHANNEL_ID) != null) return
    val channel = NotificationChannel(
      CHANNEL_ID,
      "Agent updates",
      NotificationManager.IMPORTANCE_HIGH,
    ).apply {
      description = "Notifications when coding agents need input, approval, or finish a task."
    }
    manager.createNotificationChannel(channel)
  }

  companion object {
    const val CHANNEL_ID = "n9_agent_updates"
  }
}
