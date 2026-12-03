import { useCallback, useEffect, useState } from "react";
import { AppState, Modal, Platform, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { useAuth } from "@/store/auth";
import {
  getAndroidBgPermissionStatus,
  openAndroidBatterySettings,
  openAndroidNotificationSettings,
  openAndroidPowerManagerSettings,
  type AndroidBgPermissionStatus,
} from "@/notify/notifee";

const STORAGE_KEY = "@tornado_android_bg_guide_v1";
const TURNS_KEY = "@tornado_android_bg_guide_turns_v1";
const GUIDE_TRIGGER_TURNS = 2;

let _openGuideFn: (() => void) | null = null;
let _maybeTriggerAfterChatFn: (() => void) | null = null;

/** 允许从设置页随时手动重新打开 Android 后台权限引导 */
export function openAndroidPermissionGuide() {
  _openGuideFn?.();
}

/** 聊天完成一轮回复后调用：满 2 轮且尚未提示过时，在自然建立陪伴感后再软弹出权限引导 */
export function notifyChatTurnCompleted() {
  _maybeTriggerAfterChatFn?.();
}

export function AndroidPermissionGuideHost() {
  const signedIn = useAuth((s) => s.signedIn);
  const [visible, setVisible] = useState(false);
  const [status, setStatus] = useState<AndroidBgPermissionStatus>({
    batteryOptimized: null,
    hasPowerManager: false,
    notificationsEnabled: null,
  });

  const refreshStatus = useCallback(async () => {
    if (Platform.OS !== "android") return;
    const st = await getAndroidBgPermissionStatus();
    setStatus(st);
  }, []);

  useEffect(() => {
    _openGuideFn = () => {
      refreshStatus();
      setVisible(true);
    };
    return () => { _openGuideFn = null; };
  }, [refreshStatus]);

  // 延迟到完成 2 轮真实对话后再引导一次（避开新用户冷启动首屏打断）
  useEffect(() => {
    if (Platform.OS !== "android" || !signedIn) {
      _maybeTriggerAfterChatFn = null;
      return;
    }
    let timer: any = null;
    let cancelled = false;
    _maybeTriggerAfterChatFn = () => {
      AsyncStorage.multiGet([STORAGE_KEY, TURNS_KEY]).then((pairs) => {
        if (cancelled) return;
        const seen = pairs[0]?.[1];
        if (seen === "1") return;
        const turns = (Number(pairs[1]?.[1] || "0") || 0) + 1;
        AsyncStorage.setItem(TURNS_KEY, String(turns)).catch(() => {});
        if (turns < GUIDE_TRIGGER_TURNS) return;
        if (timer) clearTimeout(timer);
        timer = setTimeout(async () => {
          if (cancelled) return;
          await refreshStatus();
          setVisible(true);
        }, 1200);
      }).catch(() => {});
    };
    return () => {
      cancelled = true;
      _maybeTriggerAfterChatFn = null;
      if (timer) clearTimeout(timer);
    };
  }, [signedIn, refreshStatus]);

  // 从系统设置页切回 App 时自动刷新检测状态
  useEffect(() => {
    if (!visible || Platform.OS !== "android") return;
    const sub = AppState.addEventListener("change", (st) => {
      if (st === "active") refreshStatus();
    });
    return () => sub.remove();
  }, [visible, refreshStatus]);

  const dismiss = async () => {
    setVisible(false);
    await AsyncStorage.setItem(STORAGE_KEY, "1").catch(() => {});
  };

  if (Platform.OS !== "android" || !visible) return null;

  const notifOk = status.notificationsEnabled === true;
  const batteryOk = status.batteryOptimized === false;

  return (
    <Modal visible transparent animationType="fade" statusBarTranslucent onRequestClose={dismiss}>
      <View style={s.backdrop}>
        <View style={s.card}>
          <Text style={s.title}>别错过她的消息和来电</Text>
          <Text style={s.sub}>
            开启后，就算你切到别的应用或锁屏，她想你时也能弹出消息通知、给你打电话：
          </Text>

          <ScrollView style={s.scroll} contentContainerStyle={{ gap: 12 }}>
            <View style={s.item}>
              <View style={s.itemHead}>
                <Text style={s.itemTitle}>1. 通知管理</Text>
                {notifOk ? <Text style={s.badgeOk}>已允许通知</Text> : null}
              </View>
              <Text style={s.itemDesc}>
                开启「允许通知」「锁屏通知」「悬浮通知」（Android 14+ 若有「全屏通知」开关也请一并打开）
              </Text>
              <Pressable style={s.actionBtn} onPress={openAndroidNotificationSettings}>
                <Text style={s.actionBtnText}>去设置通知权限</Text>
              </Pressable>
            </View>

            <View style={s.item}>
              <View style={s.itemHead}>
                <Text style={s.itemTitle}>2. 电池与后台自启动</Text>
                {batteryOk ? <Text style={s.badgeOk}>已设为无限制</Text> : null}
              </View>
              <Text style={s.itemDesc}>
                将电池/省电策略设为「无限制」，并允许后台自启动（防止系统强杀保活进程）
              </Text>
              <View style={s.btnRow}>
                <Pressable style={[s.actionBtn, { flex: 1 }]} onPress={openAndroidBatterySettings}>
                  <Text style={s.actionBtnText}>电池设为无限制</Text>
                </Pressable>
                {status.hasPowerManager ? (
                  <Pressable style={[s.actionBtnGhost, { flex: 1 }]} onPress={openAndroidPowerManagerSettings}>
                    <Text style={s.actionBtnGhostText}>开启后台自启动</Text>
                  </Pressable>
                ) : null}
              </View>
            </View>
          </ScrollView>

          <Pressable style={s.primaryBtn} onPress={dismiss}>
            <Text style={s.primaryBtnText}>我已设置好</Text>
          </Pressable>
          <Pressable style={s.laterBtn} onPress={dismiss}>
            <Text style={s.laterBtnText}>稍后再说</Text>
          </Pressable>
        </View>
      </View>
    </Modal>
  );
}

const s = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: "rgba(0,0,0,0.68)",
    alignItems: "center",
    justifyContent: "center",
    padding: 20,
  },
  card: {
    width: "100%",
    maxWidth: 380,
    maxHeight: "82%",
    backgroundColor: "#181825",
    borderRadius: 18,
    padding: 20,
    borderWidth: 1,
    borderColor: "rgba(126,111,208,0.32)",
  },
  title: {
    color: "#f4f4f8",
    fontSize: 18,
    fontWeight: "700",
    marginBottom: 6,
  },
  sub: {
    color: "#a7a7be",
    fontSize: 13,
    lineHeight: 19,
    marginBottom: 14,
  },
  scroll: {
    marginBottom: 16,
  },
  item: {
    backgroundColor: "#222234",
    borderRadius: 12,
    padding: 14,
    borderWidth: 1,
    borderColor: "rgba(255,255,255,0.06)",
  },
  itemHead: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    marginBottom: 6,
  },
  itemTitle: {
    color: "#ececf5",
    fontSize: 14,
    fontWeight: "600",
  },
  badgeOk: {
    color: "#34d399",
    fontSize: 11,
    fontWeight: "600",
    backgroundColor: "rgba(52,211,153,0.14)",
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 999,
  },
  itemDesc: {
    color: "#b4b4c9",
    fontSize: 12.5,
    lineHeight: 18,
    marginBottom: 10,
  },
  btnRow: {
    flexDirection: "row",
    gap: 8,
  },
  actionBtn: {
    backgroundColor: "rgba(126,111,208,0.2)",
    borderWidth: 1,
    borderColor: "rgba(126,111,208,0.5)",
    borderRadius: 9,
    paddingVertical: 8,
    paddingHorizontal: 10,
    alignItems: "center",
  },
  actionBtnText: {
    color: "#cfc6ff",
    fontSize: 13,
    fontWeight: "600",
  },
  actionBtnGhost: {
    backgroundColor: "rgba(255,255,255,0.06)",
    borderWidth: 1,
    borderColor: "rgba(255,255,255,0.14)",
    borderRadius: 9,
    paddingVertical: 8,
    paddingHorizontal: 10,
    alignItems: "center",
  },
  actionBtnGhostText: {
    color: "#d4d4e4",
    fontSize: 13,
    fontWeight: "500",
  },
  primaryBtn: {
    backgroundColor: "#7e6fd0",
    borderRadius: 11,
    paddingVertical: 12,
    alignItems: "center",
  },
  primaryBtnText: {
    color: "#fff",
    fontSize: 15,
    fontWeight: "600",
  },
  laterBtn: {
    paddingVertical: 10,
    alignItems: "center",
  },
  laterBtnText: {
    color: "#8a8aa3",
    fontSize: 13,
  },
});
