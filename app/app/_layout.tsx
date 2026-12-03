import { Stack, useRouter, useSegments } from "expo-router";
import { useEffect } from "react";
import { ActivityIndicator, Platform, StatusBar as RNStatusBar, View } from "react-native";
import { StatusBar } from "expo-status-bar";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { KeyboardProvider } from "react-native-keyboard-controller";
import { useAuth } from "@/store/auth";
import { useAvatars } from "@/store/avatars";
import { useUi } from "@/store/ui";
import { hydrateImageCache } from "@/cache/imageCache";
import { setupNotifications, ensureNotificationPermission, addNotificationResponseListener } from "@/notify";
import { registerNotifeeBootHandlers, subscribeNotifeeEvents } from "@/notify/notifee";
import { useGlobalNotifier, checkPendingIncomingCall } from "@/hooks/useGlobalNotifier";
import { UiHost } from "@/components/Ui";
import { AchievementHost } from "@/components/AchievementHost";
import { MilestoneHost } from "@/components/MilestoneHost";
import { IncomingCallHost, showIncomingCall, markCallHandled } from "@/components/IncomingCallHost";
import { AndroidPermissionGuideHost } from "@/components/AndroidPermissionGuideHost";
import { UpdateGate } from "@/components/UpdateGate";
import { AnnouncementHost } from "@/components/AnnouncementHost";

// 模块顶层同步注册 Notifee 前台服务与后台通知事件（Android 强制要求）
registerNotifeeBootHandlers();

export default function RootLayout() {
  const { ready, signedIn, hydrate } = useAuth();
  const hydrateUi = useUi((s) => s.hydrate);
  const hydrateAvatars = useAvatars((s) => s.hydrate);
  const segments = useSegments();
  const router = useRouter();

  // 立即把状态栏设成 translucent + 浅色，避免首次启动时未生效
  useEffect(() => {
    if (Platform.OS === "android") {
      RNStatusBar.setTranslucent(true);
      RNStatusBar.setBackgroundColor("transparent");
    }
    RNStatusBar.setBarStyle("light-content", true);
  }, []);

  useEffect(() => {
    hydrateImageCache().finally(() => { hydrateAvatars(); });
    hydrate();
    hydrateUi();
  }, [hydrate, hydrateUi, hydrateAvatars]);

  // 初始化通知 + 申请权限 + 监听点通知与 Notifee 全屏来电/接听按钮（Expo Go 下静默降级）
  useEffect(() => {
    setupNotifications();
    ensureNotificationPermission();
    let sub: { remove: () => void } | null = null;
    addNotificationResponseListener(({ type, sessionId }) => {
      if (sessionId) {
        router.navigate(type === "chat" ? `/chat/${sessionId}?autoplay=1` : `/chat/${sessionId}`);
      }
      if (type === "incoming_call") {
        setTimeout(() => { checkPendingIncomingCall(); }, 300);
      }
    }).then((s) => { sub = s; });

    const unsubNotifee = subscribeNotifeeEvents((ev) => {
      if (!ev) return;
      if (ev.action === "decline") {
        markCallHandled(ev.callLogId);
        return;
      }
      if (ev.sessionId) {
        router.navigate(ev.type === "chat" ? `/chat/${ev.sessionId}?autoplay=1` : `/chat/${ev.sessionId}`);
      }
      if (ev.type === "incoming_call") {
        if (ev.call) {
          showIncomingCall({ ...ev.call, autoAnswer: ev.action === "answer" });
        } else {
          setTimeout(() => { checkPendingIncomingCall(); }, 250);
        }
      }
    });

    return () => {
      sub?.remove();
      unsubNotifee();
    };
  }, [router]);

  // 全局 WS：在 App 任何位置都能收来电 / 主动消息，决定是否弹本地通知
  useGlobalNotifier();

  useEffect(() => {
    if (!ready) return;
    const inAuth = segments[0] === "auth";
    if (!signedIn && !inAuth) router.replace("/auth/login");
    else if (signedIn && inAuth) router.replace("/");
  }, [ready, signedIn, segments, router]);

  if (!ready) {
    return (
      <View style={{ flex: 1, alignItems: "center", justifyContent: "center", backgroundColor: "#0f0f17" }}>
        <ActivityIndicator color="#7e6fd0" />
      </View>
    );
  }

  return (
    <GestureHandlerRootView style={{ flex: 1, backgroundColor: "#0f0f17" }}>
      <KeyboardProvider>
      <SafeAreaProvider style={{ backgroundColor: "#0f0f17" }}>
      <StatusBar style="light" translucent backgroundColor="transparent" />
      <Stack screenOptions={{ headerShown: false, contentStyle: { backgroundColor: "#0f0f17" } }}>
        <Stack.Screen name="(tabs)" />
        <Stack.Screen name="auth/login" />
        <Stack.Screen name="auth/register" />
        <Stack.Screen name="chat/[sessionId]" />
        <Stack.Screen name="character/new" />
        <Stack.Screen name="character/edit/[id]" />
        <Stack.Screen name="character/voice" />
        <Stack.Screen name="character/affection" />
        <Stack.Screen name="character/gallery" />
        <Stack.Screen name="character/favorites" />
        <Stack.Screen name="character/milestones/index" />
        <Stack.Screen name="character/milestones/[id]" />
        <Stack.Screen name="character/calls/index" />
        <Stack.Screen name="achievements/index" />
        <Stack.Screen name="achievements/[id]" />
        <Stack.Screen name="announcements/index" />
        <Stack.Screen name="points/history" />
      </Stack>
      <UiHost />
      <AchievementHost />
      <MilestoneHost />
      <IncomingCallHost />
      <AndroidPermissionGuideHost />
      <UpdateGate />
      <AnnouncementHost />
    </SafeAreaProvider>
      </KeyboardProvider>
    </GestureHandlerRootView>
  );
}
