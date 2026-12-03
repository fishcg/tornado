import { Linking, Platform } from "react-native";
import Constants from "expo-constants";
import { api } from "@/api/client";
import type { IncomingCallData } from "@/components/IncomingCall";

// Expo Go 不含 @notifee/react-native 原生模块；仅在 Android dev client / 真机 APK 下启用
const isExpoGo = Constants.executionEnvironment === "storeClient";
const canUseNotifee = Platform.OS === "android" && !isExpoGo;

const KEEPALIVE_ID = "tornado-keepalive";
const CHANNEL_KEEPALIVE = "tornado-keepalive";
const CHANNEL_CHAT = "tornado-chat-v3";
const CHANNEL_CALL = "tornado-call-v2";

const _notifiedChatMsgIds = new Set<number>();

let _mod: any = null;
let _channelsReady = false;
let _fgsRegistered = false;
let _bgHandlerRegistered = false;
let _fgsRunning = false;
let _stopFgsResolver: (() => void) | null = null;

export type NotifeeTapEvent = {
  type: "incoming_call" | "chat";
  action: "press" | "answer" | "decline";
  sessionId: number | null;
  callLogId?: number | null;
  call?: IncomingCallData | null;
};

let _tapHandler: ((ev: NotifeeTapEvent) => void) | null = null;
let _pendingTapEvent: NotifeeTapEvent | null = null;

function loadNotifeeSync(): any | null {
  if (!canUseNotifee) return null;
  if (_mod) return _mod;
  try {
    // 使用 require 保证在应用入口同步注册 foregroundService 与 backgroundEvent
    const m = require("@notifee/react-native");
    if (!m?.default) return null;
    _mod = m;
    return _mod;
  } catch {
    return null;
  }
}

export function isNotifeeAvailable(): boolean {
  return Boolean(loadNotifeeSync());
}

function parseEventData(data: Record<string, any> | undefined, action: "press" | "answer" | "decline"): NotifeeTapEvent | null {
  if (!data || !data.type) return null;
  const sessionId = data.session_id ? Number(data.session_id) || null : null;
  const callLogId = data.call_log_id ? Number(data.call_log_id) || null : null;
  let call: IncomingCallData | null = null;
  if (typeof data.payload === "string" && data.payload) {
    try { call = JSON.parse(data.payload); } catch {}
  }
  if (data.type === "incoming_call") {
    return { type: "incoming_call", action, sessionId, callLogId, call };
  }
  if (data.type === "chat") {
    return { type: "chat", action: "press", sessionId };
  }
  return null;
}

function emitTapEvent(ev: NotifeeTapEvent | null) {
  if (!ev) return;
  if (_tapHandler) _tapHandler(ev);
  else _pendingTapEvent = ev;
}

/** 必须在应用根模块加载时调用一次（Android 要求后台事件与前台服务提前注册） */
export function registerNotifeeBootHandlers() {
  const mod = loadNotifeeSync();
  if (!mod) return;
  const notifee = mod.default;
  const { EventType } = mod;

  if (!_fgsRegistered) {
    _fgsRegistered = true;
    try {
      notifee.registerForegroundService(() => new Promise<void>((resolve) => {
        _stopFgsResolver = resolve;
      }));
    } catch {}
  }

  if (!_bgHandlerRegistered) {
    _bgHandlerRegistered = true;
    try {
      notifee.onBackgroundEvent(async ({ type, detail }: any) => {
        const notifId = detail?.notification?.id;
        const data = detail?.notification?.data;
        const actionId = detail?.pressAction?.id;

        if (type === EventType.ACTION_PRESS && actionId === "call_decline") {
          if (notifId) await notifee.cancelNotification(notifId).catch(() => {});
          const callLogId = data?.call_log_id ? Number(data.call_log_id) : 0;
          if (callLogId) {
            await api("POST", `/call-logs/${callLogId}/missed`).catch(() => {});
          }
          emitTapEvent(parseEventData(data, "decline"));
          return;
        }
        if (type === EventType.ACTION_PRESS && actionId === "call_answer") {
          if (notifId) await notifee.cancelNotification(notifId).catch(() => {});
          emitTapEvent(parseEventData(data, "answer"));
          return;
        }
        if (type === EventType.PRESS) {
          if (data?.type === "incoming_call" && notifId) {
            await notifee.cancelNotification(notifId).catch(() => {});
          }
          emitTapEvent(parseEventData(data, "press"));
        }
      });
    } catch {}
  }
}

export async function setupNotifeeChannels() {
  const mod = loadNotifeeSync();
  if (!mod || _channelsReady) return;
  _channelsReady = true;
  const notifee = mod.default;
  const { AndroidImportance, AndroidVisibility } = mod;
  try {
    await notifee.createChannel({
      id: CHANNEL_KEEPALIVE,
      name: "后台保活",
      importance: AndroidImportance.MIN,
      vibration: false,
      lights: false,
    });
    await notifee.createChannel({
      id: CHANNEL_CHAT,
      name: "聊天消息",
      importance: AndroidImportance.HIGH,
      sound: "default",
      vibration: true,
      vibrationPattern: [150, 200],
      lights: true,
      visibility: AndroidVisibility.PUBLIC,
    });
    await notifee.createChannel({
      id: CHANNEL_CALL,
      name: "语音来电",
      importance: AndroidImportance.HIGH,
      sound: "default",
      vibration: true,
      vibrationPattern: [300, 500, 300, 500],
      visibility: AndroidVisibility.PUBLIC,
      bypassDnd: true,
    });
  } catch {}
}

export async function requestNotifeePermission() {
  const mod = loadNotifeeSync();
  if (!mod) return;
  try {
    await mod.default.requestPermission();
  } catch {}
}

/** 启动 Android 前台常驻服务，保活 WebSocket，使后台/锁屏也能实时收到消息与来电 */
export async function startKeepAliveService() {
  const mod = loadNotifeeSync();
  if (!mod || _fgsRunning) return;
  registerNotifeeBootHandlers();
  await setupNotifeeChannels();
  const notifee = mod.default;
  const { AndroidForegroundServiceType, AndroidImportance } = mod;
  try {
    await notifee.displayNotification({
      id: KEEPALIVE_ID,
      title: "Tornado 陪伴中",
      body: "保持后台连接以接收消息与来电",
      android: {
        channelId: CHANNEL_KEEPALIVE,
        asForegroundService: true,
        ongoing: true,
        autoCancel: false,
        importance: AndroidImportance.MIN,
        color: "#7e6fd0",
        foregroundServiceTypes: AndroidForegroundServiceType?.FOREGROUND_SERVICE_TYPE_SPECIAL_USE
          ? [AndroidForegroundServiceType.FOREGROUND_SERVICE_TYPE_SPECIAL_USE]
          : undefined,
        pressAction: { id: "default" },
      },
    });
    _fgsRunning = true;
  } catch (e) {
    console.warn("[notifee] 启动后台保活失败:", e);
  }
}

export async function stopKeepAliveService() {
  const mod = loadNotifeeSync();
  if (!mod || !_fgsRunning) return;
  _fgsRunning = false;
  try {
    _stopFgsResolver?.();
    _stopFgsResolver = null;
    await mod.default.stopForegroundService();
    await mod.default.cancelNotification(KEEPALIVE_ID);
  } catch {}
}

/** 后台/锁屏高优消息横幅通知（顶部悬浮弹窗 + 声音 + 震动，按 msgId 去重） */
export async function displayChatNotifee(d: { charName?: string; text?: string; sessionId?: number | null; msgId?: number | null }) {
  const mod = loadNotifeeSync();
  if (!mod) return false;
  if (d.msgId && _notifiedChatMsgIds.has(d.msgId)) return true;
  if (d.msgId) {
    _notifiedChatMsgIds.add(d.msgId);
    if (_notifiedChatMsgIds.size > 200) {
      const first = _notifiedChatMsgIds.values().next().value;
      if (first != null) _notifiedChatMsgIds.delete(first);
    }
  }
  await setupNotifeeChannels();
  const notifee = mod.default;
  const { AndroidCategory, AndroidImportance, AndroidVisibility } = mod;
  const cleanBody = (d.text || "")
    .replace(/[（(][^）)]{0,80}[）)]/g, "")
    .replace(/\s{2,}/g, " ")
    .trim()
    .slice(0, 100);
  const notifId = d.msgId ? `chat-${d.msgId}` : `chat-${Date.now()}`;
  try {
    await notifee.displayNotification({
      id: notifId,
      title: d.charName || "新消息",
      body: cleanBody || "发来了一条新消息",
      data: {
        type: "chat",
        session_id: d.sessionId ? String(d.sessionId) : "",
        msg_id: d.msgId ? String(d.msgId) : "",
      },
      android: {
        channelId: CHANNEL_CHAT,
        category: AndroidCategory?.MESSAGE,
        importance: AndroidImportance.HIGH,
        visibility: AndroidVisibility.PUBLIC,
        autoCancel: true,
        onlyAlertOnce: false,
        showTimestamp: true,
        timestamp: Date.now(),
        sound: "default",
        vibrationPattern: [150, 200],
        color: "#7e6fd0",
        pressAction: { id: "default", launchActivity: "default" },
      },
    });
    return true;
  } catch {
    return false;
  }
}

/** 清除当前会话已展示的聊天通知，避免进入聊天页后通知栏还残留 */
export async function cancelChatNotifications(sessionId?: number | null) {
  const mod = loadNotifeeSync();
  if (!mod) return;
  const notifee = mod.default;
  try {
    const displayed = await notifee.getDisplayedNotifications();
    for (const item of displayed || []) {
      const data = item?.notification?.data;
      if (data?.type !== "chat") continue;
      if (!sessionId || Number(data.session_id) === Number(sessionId)) {
        if (item.id) await notifee.cancelNotification(item.id).catch(() => {});
      }
    }
  } catch {}
}

/** 后台/锁屏全屏来电通知：锁屏直接亮屏拉起电话页，亮屏时顶部悬浮来电条带「挂断 / 接听」 */
export async function displayIncomingCallNotifee(call: IncomingCallData) {
  const mod = loadNotifeeSync();
  if (!mod) return false;
  await setupNotifeeChannels();
  const notifee = mod.default;
  const { AndroidCategory, AndroidImportance, AndroidVisibility } = mod;
  const preview = (call.script || "")
    .replace(/[（(][^）)]{0,80}[）)]/g, "")
    .replace(/\s{2,}/g, " ")
    .trim()
    .slice(0, 60);
  const notifId = `call-${call.call_log_id || "active"}`;
  try {
    await notifee.displayNotification({
      id: notifId,
      title: `${call.char_name || "对方"} 来电`,
      body: preview || "语音来电，点击接听",
      data: {
        type: "incoming_call",
        session_id: call.session_id ? String(call.session_id) : "",
        call_log_id: call.call_log_id ? String(call.call_log_id) : "",
        payload: JSON.stringify(call),
      },
      android: {
        channelId: CHANNEL_CALL,
        importance: AndroidImportance.HIGH,
        category: AndroidCategory.CALL,
        visibility: AndroidVisibility.PUBLIC,
        ongoing: true,
        autoCancel: false,
        loopSound: true,
        sound: "default",
        vibrationPattern: [300, 500, 300, 500],
        timeoutAfter: 55000,
        color: "#7e6fd0",
        fullScreenAction: { id: "default", launchActivity: "default" },
        pressAction: { id: "default", launchActivity: "default" },
        actions: [
          { title: "挂断", pressAction: { id: "call_decline" } },
          { title: "接听", pressAction: { id: "call_answer", launchActivity: "default" } },
        ],
      },
    });
    return true;
  } catch (e) {
    console.warn("[notifee] 来电通知失败:", e);
    return false;
  }
}

export async function cancelIncomingCallNotifee(callLogId?: number | null) {
  const mod = loadNotifeeSync();
  if (!mod) return;
  const notifee = mod.default;
  try {
    if (callLogId) await notifee.cancelNotification(`call-${callLogId}`);
    await notifee.cancelNotification("call-active");
  } catch {}
}

/** 订阅前台通知点击与动作按钮，并消费启动时/后台暂存的点击事件 */
export function subscribeNotifeeEvents(cb: (ev: NotifeeTapEvent) => void): () => void {
  _tapHandler = cb;
  if (_pendingTapEvent) {
    const ev = _pendingTapEvent;
    _pendingTapEvent = null;
    cb(ev);
  }
  const mod = loadNotifeeSync();
  if (!mod) {
    return () => { if (_tapHandler === cb) _tapHandler = null; };
  }
  const notifee = mod.default;
  const { EventType } = mod;

  // 检查冷启动 / 锁屏 fullScreenAction 拉起时的初始通知
  notifee.getInitialNotification?.().then((initial: any) => {
    if (!initial?.notification?.data) return;
    const actionId = initial.pressAction?.id;
    const action = actionId === "call_answer" ? "answer" : actionId === "call_decline" ? "decline" : "press";
    if (initial.notification.id && initial.notification.data.type === "incoming_call") {
      notifee.cancelNotification(initial.notification.id).catch(() => {});
    }
    const ev = parseEventData(initial.notification.data, action);
    if (!ev) return;
    if (ev.action === "decline" && ev.callLogId) {
      api("POST", `/call-logs/${ev.callLogId}/missed`).catch(() => {});
    }
    cb(ev);
  }).catch(() => {});

  const unsub = notifee.onForegroundEvent(({ type, detail }: any) => {
    const notifId = detail?.notification?.id;
    const data = detail?.notification?.data;
    const actionId = detail?.pressAction?.id;

    if (type === EventType.ACTION_PRESS && actionId === "call_decline") {
      if (notifId) notifee.cancelNotification(notifId).catch(() => {});
      const callLogId = data?.call_log_id ? Number(data.call_log_id) : 0;
      if (callLogId) api("POST", `/call-logs/${callLogId}/missed`).catch(() => {});
      const ev = parseEventData(data, "decline");
      if (ev) cb(ev);
      return;
    }
    if (type === EventType.ACTION_PRESS && actionId === "call_answer") {
      if (notifId) notifee.cancelNotification(notifId).catch(() => {});
      const ev = parseEventData(data, "answer");
      if (ev) cb(ev);
      return;
    }
    if (type === EventType.PRESS) {
      if (data?.type === "incoming_call" && notifId) {
        notifee.cancelNotification(notifId).catch(() => {});
      }
      const ev = parseEventData(data, "press");
      if (ev) cb(ev);
    }
  });

  return () => {
    if (_tapHandler === cb) _tapHandler = null;
    try { unsub?.(); } catch {}
  };
}

export type AndroidBgPermissionStatus = {
  batteryOptimized: boolean | null;
  hasPowerManager: boolean;
  notificationsEnabled: boolean | null;
};

/** 查询 Android 电池优化、厂商自启动页可用性及通知总开关状态 */
export async function getAndroidBgPermissionStatus(): Promise<AndroidBgPermissionStatus> {
  const mod = loadNotifeeSync();
  if (!mod) return { batteryOptimized: null, hasPowerManager: false, notificationsEnabled: null };
  const notifee = mod.default;
  const { AuthorizationStatus } = mod;
  let batteryOptimized: boolean | null = null;
  let hasPowerManager = false;
  let notificationsEnabled: boolean | null = null;
  try {
    batteryOptimized = await notifee.isBatteryOptimizationEnabled();
  } catch {}
  try {
    const pm = await notifee.getPowerManagerInfo();
    hasPowerManager = Boolean(pm?.activity);
  } catch {}
  try {
    const ns = await notifee.getNotificationSettings();
    if (typeof ns?.authorizationStatus === "number") {
      notificationsEnabled = ns.authorizationStatus >= (AuthorizationStatus?.AUTHORIZED ?? 1);
    }
  } catch {}
  return { batteryOptimized, hasPowerManager, notificationsEnabled };
}

/** 跳转本应用系统「通知管理」页 */
export async function openAndroidNotificationSettings() {
  const mod = loadNotifeeSync();
  try {
    if (mod?.default?.openNotificationSettings) {
      await mod.default.openNotificationSettings();
      return;
    }
  } catch {}
  Linking.openSettings().catch(() => {});
}

/** 跳转本应用系统「电池优化 / 省电策略」页 */
export async function openAndroidBatterySettings() {
  const mod = loadNotifeeSync();
  try {
    if (mod?.default?.openBatteryOptimizationSettings) {
      await mod.default.openBatteryOptimizationSettings();
      return;
    }
  } catch {}
  Linking.openSettings().catch(() => {});
}

/** 跳转国产厂商（小米/华为/OPPO/vivo/荣耀等）「后台自启动 / 后台管理」页 */
export async function openAndroidPowerManagerSettings() {
  const mod = loadNotifeeSync();
  try {
    if (mod?.default?.openPowerManagerSettings) {
      const pm = await mod.default.getPowerManagerInfo?.();
      if (pm?.activity) {
        await mod.default.openPowerManagerSettings();
        return;
      }
    }
  } catch {}
  Linking.openSettings().catch(() => {});
}

