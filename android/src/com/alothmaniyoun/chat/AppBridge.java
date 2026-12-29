package com.alothmaniyoun.chat;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.graphics.Color;
import android.os.Build;
import android.webkit.JavascriptInterface;
import java.util.concurrent.atomic.AtomicInteger;

public class AppBridge {
    private static final String CHANNEL_ID = "alothmaniyoun_messages";
    private static final AtomicInteger NOTIF_ID = new AtomicInteger(100);
    private final MainActivity activity;
    private final NotificationManager notificationManager;

    public AppBridge(MainActivity activity) {
        this.activity = activity;
        this.notificationManager = (NotificationManager) activity.getSystemService(Context.NOTIFICATION_SERVICE);
        createChannel();
    }

    private void createChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && notificationManager != null) {
            NotificationChannel ch = new NotificationChannel(
                CHANNEL_ID,
                activity.getString(R.string.channel_name),
                NotificationManager.IMPORTANCE_HIGH
            );
            ch.setDescription(activity.getString(R.string.channel_desc));
            ch.enableLights(true);
            ch.setLightColor(Color.parseColor("#00A884"));
            ch.enableVibration(true);
            notificationManager.createNotificationChannel(ch);
        }
    }

    @JavascriptInterface
    public void showNotification(String title, String body, String roomId) {
        if (notificationManager == null) return;
        // Skip system banner when user is actively looking at the app
        if (activity.isAppForeground() && !"owner".equals(roomId)) {
            return;
        }
        Intent intent = new Intent(activity, MainActivity.class);
        intent.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            flags |= PendingIntent.FLAG_IMMUTABLE;
        }
        PendingIntent pi = PendingIntent.getActivity(activity, 0, intent, flags);

        Notification.Builder builder;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            builder = new Notification.Builder(activity, CHANNEL_ID);
        } else {
            builder = new Notification.Builder(activity);
            builder.setPriority(Notification.PRIORITY_HIGH);
        }

        builder.setSmallIcon(R.drawable.ic_notification)
            .setContentTitle(title != null ? title : "العثمانيون")
            .setContentText(body != null ? body : "رسالة جديدة")
            .setAutoCancel(true)
            .setContentIntent(pi)
            .setColor(Color.parseColor("#0B5D4A"));

        try {
            notificationManager.notify(NOTIF_ID.incrementAndGet(), builder.build());
        } catch (SecurityException ignored) {
            // POST_NOTIFICATIONS not granted yet on Android 13+
        }
    }

    @JavascriptInterface
    public String getAppVersion() {
        return "2.0";
    }

    @JavascriptInterface
    public boolean isAndroidApp() {
        return true;
    }
}
