const { withAndroidManifest, withProjectBuildGradle } = require("@expo/config-plugins");

const NOTIFEE_MAVEN = 'maven { url "$rootDir/../node_modules/@notifee/react-native/android/libs" }';

/**
 * Expo Config Plugin for @notifee/react-native on Android 14/15+:
 * 1) Adds Notifee's local android/libs Maven repository to android/build.gradle
 * 2) Adds Foreground Service (specialUse) + Full-Screen Intent + Wake Lock permissions
 * 3) Marks MainActivity showWhenLocked + turnScreenOn so incoming calls wake the lock screen
 * 4) Declares app.notifee.core.ForegroundService with foregroundServiceType="specialUse"
 */
function withNotifeeAndroid(config) {
  // 1. Add Notifee local Maven repo to android/build.gradle
  config = withProjectBuildGradle(config, (mod) => {
    const contents = mod.modResults.contents;
    if (!contents.includes("@notifee/react-native/android/libs")) {
      mod.modResults.contents = contents.replace(
        /allprojects\s*\{\s*repositories\s*\{/,
        (match) => `${match}\n        ${NOTIFEE_MAVEN}`
      );
    }
    return mod;
  });

  // 2. Patch AndroidManifest.xml
  config = withAndroidManifest(config, (mod) => {
    const manifest = mod.modResults.manifest;
    manifest.$ = manifest.$ || {};
    if (!manifest.$["xmlns:tools"]) {
      manifest.$["xmlns:tools"] = "http://schemas.android.com/tools";
    }

    if (!manifest["uses-permission"]) {
      manifest["uses-permission"] = [];
    }
    const permissions = [
      "android.permission.FOREGROUND_SERVICE",
      "android.permission.FOREGROUND_SERVICE_SPECIAL_USE",
      "android.permission.USE_FULL_SCREEN_INTENT",
      "android.permission.POST_NOTIFICATIONS",
      "android.permission.WAKE_LOCK",
      "android.permission.VIBRATE",
      "android.permission.REQUEST_IGNORE_BATTERY_OPTIMIZATIONS",
    ];
    for (const name of permissions) {
      const exists = manifest["uses-permission"].some((p) => p.$?.["android:name"] === name);
      if (!exists) {
        manifest["uses-permission"].push({ $: { "android:name": name } });
      }
    }

    const app = manifest.application?.[0];
    if (app) {
      // Allow MainActivity to wake screen & display over lock screen for incoming calls
      const activities = app.activity || [];
      const mainActivity = activities.find(
        (a) => a.$?.["android:name"] === ".MainActivity" || a.$?.["android:name"]?.endsWith(".MainActivity")
      );
      if (mainActivity?.$) {
        mainActivity.$["android:showWhenLocked"] = "true";
        mainActivity.$["android:turnScreenOn"] = "true";
      }

      // Configure Notifee ForegroundService for Android 14/15 (specialUse avoids 6h dataSync cap)
      app.service = app.service || [];
      let fgs = app.service.find((s) => s.$?.["android:name"] === "app.notifee.core.ForegroundService");
      const subtypeProp = {
        $: {
          "android:name": "android.app.PROPERTY_SPECIAL_USE_FGS_SUBTYPE",
          "android:value": "realtime_chat_and_call_connection",
        },
      };
      if (fgs) {
        fgs.$["android:foregroundServiceType"] = "specialUse";
        fgs.$["android:exported"] = "false";
        fgs.$["tools:replace"] = "android:foregroundServiceType";
        fgs.property = fgs.property || [];
        if (!fgs.property.some((p) => p.$?.["android:name"] === subtypeProp.$["android:name"])) {
          fgs.property.push(subtypeProp);
        }
      } else {
        app.service.push({
          $: {
            "android:name": "app.notifee.core.ForegroundService",
            "android:foregroundServiceType": "specialUse",
            "android:exported": "false",
            "tools:replace": "android:foregroundServiceType",
          },
          property: [subtypeProp],
        });
      }
    }

    return mod;
  });

  return config;
}

module.exports = withNotifeeAndroid;
