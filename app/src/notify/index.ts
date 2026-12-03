import { Platform } from "react-native";
import Constants from "expo-constants";
import { api } from "@/api/client";
import type { IncomingCallData } from "@/components/IncomingCall";
import {
  setupNotifeeChannels,
  requestNotifeePermission,
  displayChatNotifee,
  displayIncomingCallNotifee,
  cancelChatNotifications,
} from "@/notify/notifee";

export { cancelChatNotifications };

// Expo Go (SDK 53+) 不再支持 expo-notifications，要走 dev client / 真机 build。
// 这里做成 lazy load + 静默降级：如果不可用，所有 API 都变 no-op。
const isExpoGo = Constants.executionEnvironment === "storeClient";
const notificationsSupported = !isExpoGo;

let Notifications: any = null;
let configured = false;
let permissionRequested = false;

async function lazyLoad() {
  if (!notificationsSupported) return null;
  if (Notifications) return Notifications;
  try {
    Notifications = await import("expo-notifications");
    return Notifications;
  } catch {
    return null;
  }
}

export async function setupNotifications() {
  if (configured) return;
  configured = true;
  await setupNotifeeChannels();
  const N = await lazyLoad();
  if (!N) return;

  // 允许通知横幅与铃声正常弹出（聊天页内本身不会发重通知，非当前页/后台必须可见可响）
  N.setNotificationHandler({
    handleNotification: async () => ({
      shouldShowBanner: true,
      shouldShowList: true,
      shouldPlaySound: true,
      shouldSetBadge: true,
      shouldShowAlert: true,
    }),
  });

  if (Platform.OS === "android") {
    try {
      await N.setNotificationChannelAsync("incoming-call", {
        name: "来电",
        importance: N.AndroidImportance.MAX,
        sound: "default",
        vibrationPattern: [0, 500, 200, 500],
        lightColor: "#7e6fd0",
      });
      await N.setNotificationChannelAsync("chat", {
        name: "聊天消息",
        importance: N.AndroidImportance.HIGH,
        sound: "default",
      });
    } catch {}
  }
}

export async function ensureNotificationPermission() {
  if (permissionRequested) return;
  permissionRequested = true;
  await requestNotifeePermission();
  const N = await lazyLoad();
  if (!N) return;
  try {
    const cur = await N.getPermissionsAsync();
    if (cur.status !== "granted") {
      await N.requestPermissionsAsync({
        ios: { allowAlert: true, allowBadge: true, allowSound: true },
      });
    }
  } catch {}
}

/** 注册 Expo Push Token 到后端（供切后台/锁屏时的远程来电与消息推送） */
export async function registerPushToken() {
  const N = await lazyLoad();
  if (!N) return;
  try {
    const cur = await N.getPermissionsAsync();
    let status = cur.status;
    if (status !== "granted") {
      const req = await N.requestPermissionsAsync({
        ios: { allowAlert: true, allowBadge: true, allowSound: true },
      });
      status = req.status;
    }
    if (status !== "granted") return;
    const projectId =
      (Constants.expoConfig as any)?.extra?.eas?.projectId ||
      (Constants as any)?.easConfig?.projectId;
    if (!projectId) return;
    const tokenRes = await N.getExpoPushTokenAsync({ projectId });
    const token = tokenRes?.data;
    if (token) {
      await api("POST", "/push-token", { token, platform: Platform.OS }).catch(() => {});
    }
  } catch {}
}

export type NotificationTapData = {
  type?: string;
  sessionId: number | null;
  callLogId?: number | null;
};

export async function addNotificationResponseListener(
  cb: (data: NotificationTapData) => void
): Promise<{ remove: () => void } | null> {
  const N = await lazyLoad();
  if (!N) return null;
  try {
    return N.addNotificationResponseReceivedListener((resp: any) => {
      const data = resp.notification.request.content.data || {};
      cb({
        type: data.type,
        sessionId: data.session_id ? Number(data.session_id) : null,
        callLogId: data.call_log_id ? Number(data.call_log_id) : null,
      });
    });
  } catch {
    return null;
  }
}

type CallNotifData = {
  charName?: string;
  script?: string;
  sessionId?: number | null;
  call?: IncomingCallData;
};

export async function showIncomingCallNotification(d: CallNotifData) {
  // Android 优先走 Notifee 全屏来电通知（锁屏亮屏弹电话页 + 悬浮接听/挂断按钮 + 持续响铃）
  const callObj: IncomingCallData = d.call || {
    char_name: d.charName,
    script: d.script,
    session_id: d.sessionId ?? undefined,
  };
  if (await displayIncomingCallNotifee(callObj)) return;

  const N = await lazyLoad();
  if (!N) return;
  try {
    await N.scheduleNotificationAsync({
      content: {
        title: `${d.charName || "对方"} 来电`,
        body: d.script ? d.script.slice(0, 80) : "点开接听",
        sound: "default",
        priority: N.AndroidNotificationPriority?.MAX,
        data: { type: "incoming_call", session_id: d.sessionId ?? null, call_log_id: callObj.call_log_id ?? null },
      },
      trigger: Platform.OS === "android" ? { channelId: "incoming-call" } : null,
    });
  } catch {}
}

type ChatNotifData = {
  charName?: string;
  text?: string;
  sessionId?: number | null;
  msgId?: number | null;
};

const _fallbackNotifiedMsgIds = new Set<number>();

export async function showChatNotification(d: ChatNotifData) {
  // Android 优先走 Notifee HIGH 通道横幅提醒（覆盖在其它应用顶部弹出，内置 msgId 去重）
  if (await displayChatNotifee(d)) return;

  if (d.msgId && _fallbackNotifiedMsgIds.has(d.msgId)) return;
  if (d.msgId) {
    _fallbackNotifiedMsgIds.add(d.msgId);
    if (_fallbackNotifiedMsgIds.size > 200) {
      const first = _fallbackNotifiedMsgIds.values().next().value;
      if (first != null) _fallbackNotifiedMsgIds.delete(first);
    }
  }
  const N = await lazyLoad();
  if (!N) return;
  try {
    await N.scheduleNotificationAsync({
      content: {
        title: d.charName || "新消息",
        body: d.text ? d.text.slice(0, 100) : "",
        sound: "default",
        data: { type: "chat", session_id: d.sessionId ?? null, msg_id: d.msgId ?? null },
      },
      trigger: Platform.OS === "android" ? { channelId: "chat" } : null,
    });
  } catch {}
}
