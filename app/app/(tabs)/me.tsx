import { useFocusEffect, useRouter } from "expo-router";
import { useCallback, useRef, useState } from "react";
import { ActivityIndicator, Platform, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import Constants from "expo-constants";
import * as ImagePicker from "expo-image-picker";
import * as FileSystem from "expo-file-system/legacy";
import { baseUrl, clientHeaders, loadToken, appVersion } from "@/api/client";
import { api } from "@/api/client";
import { useAuth } from "@/store/auth";
import { useAnnouncements } from "@/store/announcements";
import { usePoints } from "@/store/points";
import { CachedImage } from "@/components/CachedImage";
import { clearImageCache, formatBytes, getImageCacheStats } from "@/cache/imageCache";
import { confirm, toast, actionSheet, hapticLight } from "@/components/Ui";
import { openAndroidPermissionGuide } from "@/components/AndroidPermissionGuideHost";

export default function Me() {
  const router = useRouter();
  const { username, avatarUrl, logout, setAvatarUrl } = useAuth();
  const unreadCount = useAnnouncements((s) => s.unreadCount);
  const loadUnreadCount = useAnnouncements((s) => s.loadUnreadCount);
  const { balance, enabled, checkedToday, streak, todayReward, loadCheckinStatus, checkin } = usePoints();
  const [checkingIn, setCheckingIn] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [cacheStats, setCacheStats] = useState<{ count: number; bytes: number }>({ count: 0, bytes: 0 });
  const refreshCacheStats = useCallback(() => {
    getImageCacheStats().then(setCacheStats).catch(() => {});
  }, []);
  useFocusEffect(useCallback(() => {
    loadUnreadCount();
    loadCheckinStatus();
    refreshCacheStats();
  }, [loadUnreadCount, loadCheckinStatus, refreshCacheStats]));
  const busyRef = useRef(false);

  const onClearImageCache = async () => {
    if (cacheStats.count === 0) {
      toast("当前暂无本地图片缓存");
      return;
    }
    const ok = await confirm({
      title: "清理图片缓存",
      message: `将清理本地已缓存的 ${cacheStats.count} 张图片（${formatBytes(cacheStats.bytes)}），下次查看时会重新从服务器加载。`,
      confirmText: "清理",
      destructive: true,
    });
    if (!ok) return;
    await clearImageCache();
    setCacheStats({ count: 0, bytes: 0 });
    hapticLight();
    toast("图片缓存已清理");
  };

  const onCheckin = async () => {
    if (checkingIn || checkedToday) return;
    setCheckingIn(true);
    try {
      const r = await checkin();
      if (r.ok) {
        hapticLight();
        toast(`签到成功，+${r.points} 小鱼干`);
      } else {
        toast(r.error || "签到失败", "err");
      }
    } finally {
      setCheckingIn(false);
    }
  };

  const onLogout = async () => {
    await logout();
    router.replace("/auth/login");
  };

  const pickAndUpload = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    try {
      const r = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ["images"], allowsEditing: true, aspect: [1, 1], quality: 0.85,
      });
      if (r.canceled || !r.assets?.[0]) return;
      const asset = r.assets[0];
      setUploading(true);
      const base64 = await FileSystem.readAsStringAsync(asset.uri, { encoding: "base64" } as any);
      const ct = asset.mimeType || (asset.uri.endsWith(".png") ? "image/png" : "image/jpeg");
      const binary = atob(base64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      const token = await loadToken();
      const res = await fetch(`${baseUrl}/user/avatar`, {
        method: "POST",
        headers: {
          "Content-Type": ct,
          ...clientHeaders(),
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: bytes,
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || "上传失败");
      setAvatarUrl(data.avatar_url);
      toast("头像已更新");
    } catch (e: any) {
      toast(e.message || "上传失败", "err");
    } finally {
      setUploading(false);
      busyRef.current = false;
    }
  };

  const removeAvatar = async () => {
    const ok = await confirm({ title: "移除头像", message: "确定移除当前头像？", destructive: true, confirmText: "移除" });
    if (!ok) return;
    try {
      await api("DELETE", "/user/avatar");
      hapticLight();
      setAvatarUrl(null);
      toast("已移除");
    } catch (e: any) {
      toast(e.message || "操作失败", "err");
    }
  };

  const onAvatarPress = () => {
    if (uploading) return;
    if (avatarUrl) {
      actionSheet("头像", [
        { label: "更换头像", onPress: pickAndUpload },
        { label: "移除头像", destructive: true, onPress: removeAvatar },
      ]);
    } else {
      pickAndUpload();
    }
  };

  const initial = (username || "我")[0];

  return (
    <ScrollView style={s.container} contentContainerStyle={s.content}>
      <View style={s.header}>
        <Text style={s.title}>我的</Text>
      </View>

      <View style={s.profile}>
        <Pressable style={s.avatarWrap} onPress={onAvatarPress} disabled={uploading}>
          <View style={s.avatar}>
            {avatarUrl
              ? <CachedImage source={{ uri: avatarUrl }} style={s.avatarImg} />
              : <Text style={s.avatarText}>{initial}</Text>}
          </View>
          {uploading ? (
            <View style={s.avatarMask}><ActivityIndicator color="#fff" /></View>
          ) : (
            <View style={s.editBadge}><Text style={s.editBadgeText}>编辑</Text></View>
          )}
        </Pressable>
        <Text style={s.username}>{username || "—"}</Text>
        <Text style={s.hint}>点击头像更换</Text>
      </View>

      {enabled ? (
        <View style={s.pointsCard}>
          <View style={s.pointsTop}>
            <View>
              <Text style={s.pointsLabel}>🐟 小鱼干余额</Text>
              <Text style={s.pointsBalance}>{balance}</Text>
            </View>
            <Pressable
              style={[s.checkinBtn, checkedToday && s.checkinBtnDone]}
              onPress={onCheckin}
              disabled={checkedToday || checkingIn}
            >
              {checkingIn
                ? <ActivityIndicator color="#fff" size="small" />
                : <Text style={s.checkinBtnText}>{checkedToday ? "今日已签" : `签到 +${todayReward}`}</Text>}
            </Pressable>
          </View>
          <View style={s.pointsBottom}>
            <Text style={s.streakText}>已连续签到 {streak} 天</Text>
            <Pressable onPress={() => router.push("/points/history")}>
              <Text style={s.recordLink}>签到记录 ›</Text>
            </Pressable>
          </View>
        </View>
      ) : null}

      <Pressable style={s.entry} onPress={() => router.push("/announcements")}>
        <Text style={s.entryLabel}>系统通知</Text>
        <View style={s.entryRight}>
          {unreadCount > 0 ? (
            <View style={s.badge}><Text style={s.badgeText}>{unreadCount > 99 ? "99+" : unreadCount}</Text></View>
          ) : null}
          <Text style={s.entryArrow}>›</Text>
        </View>
      </Pressable>

      {Platform.OS === "android" ? (
        <Pressable style={s.entry} onPress={openAndroidPermissionGuide}>
          <Text style={s.entryLabel}>后台消息与来电权限</Text>
          <View style={s.entryRight}>
            <Text style={s.entryArrow}>›</Text>
          </View>
        </Pressable>
      ) : null}

      <Pressable style={s.entry} onPress={onClearImageCache}>
        <Text style={s.entryLabel}>本地图片缓存</Text>
        <View style={s.entryRight}>
          <Text style={s.entrySub}>
            {cacheStats.count > 0 ? `${formatBytes(cacheStats.bytes)} · ${cacheStats.count} 张` : "0 B"}
          </Text>
          <Text style={s.entryArrow}>›</Text>
        </View>
      </Pressable>

      <Pressable style={s.btn} onPress={onLogout}>
        <Text style={s.btnText}>退出登录</Text>
      </Pressable>

      <View style={s.aboutCard}>
        <Text style={s.aboutTitle}>应用信息</Text>
        <Text style={s.aboutRow}>版本 {appVersion}{" "}
          <Text style={s.aboutTag}>{Constants.expoConfig?.name || "Tornado"}</Text>
          {"  "}·{"  "}
          <Text style={s.aboutTag}>{Platform.OS} {String(Platform.Version ?? "")}</Text>
        </Text>
      </View>
    </ScrollView>
  );
}

const s = StyleSheet.create({
  container: { flex: 1, backgroundColor: "#0f0f17" },
  content: { padding: 16, paddingTop: 56, paddingBottom: 40 },
  header: { marginBottom: 24 },
  title: { color: "#fff", fontSize: 22, fontWeight: "700" },

  profile: { alignItems: "center", backgroundColor: "#1c1c2a", borderRadius: 12, paddingVertical: 28, marginBottom: 16 },
  avatarWrap: { width: 96, height: 96, marginBottom: 14 },
  avatar: {
    width: 96, height: 96, borderRadius: 48, overflow: "hidden",
    backgroundColor: "rgba(126,111,208,0.18)", alignItems: "center", justifyContent: "center",
  },
  avatarImg: { width: "100%", height: "100%" },
  avatarText: { color: "#fff", fontSize: 36, fontWeight: "600" },
  avatarMask: {
    ...StyleSheet.absoluteFillObject, borderRadius: 48,
    backgroundColor: "rgba(0,0,0,0.5)", alignItems: "center", justifyContent: "center",
  },
  editBadge: {
    position: "absolute", right: -2, bottom: -2,
    backgroundColor: "#7e6fd0", borderRadius: 12, paddingHorizontal: 10, paddingVertical: 3,
    borderWidth: 2, borderColor: "#1c1c2a",
  },
  editBadgeText: { color: "#fff", fontSize: 11, fontWeight: "600" },
  username: { color: "#fff", fontSize: 18, fontWeight: "600" },
  hint: { color: "#888", fontSize: 12, marginTop: 4 },

  pointsCard: { backgroundColor: "#1c1c2a", borderRadius: 12, padding: 18, marginBottom: 16 },
  pointsTop: { flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
  pointsLabel: { color: "#888", fontSize: 13 },
  pointsBalance: { color: "#7e6fd0", fontSize: 30, fontWeight: "700", marginTop: 4 },
  checkinBtn: { backgroundColor: "#7e6fd0", paddingHorizontal: 18, paddingVertical: 10, borderRadius: 10, minWidth: 96, alignItems: "center" },
  checkinBtnDone: { backgroundColor: "#2a2a3a" },
  checkinBtnText: { color: "#fff", fontWeight: "600", fontSize: 14 },
  pointsBottom: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", marginTop: 14 },
  streakText: { color: "#bbb", fontSize: 13 },
  recordLink: { color: "#7e6fd0", fontSize: 13 },

  btn: { backgroundColor: "#7e6fd0", padding: 14, borderRadius: 10, alignItems: "center", marginTop: 24 },
  btnText: { color: "#fff", fontWeight: "600" },

  entry: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", backgroundColor: "#1c1c2a", borderRadius: 10, paddingHorizontal: 16, paddingVertical: 16, marginBottom: 10 },
  entryLabel: { color: "#fff", fontSize: 15 },
  entrySub: { color: "#888", fontSize: 13 },
  entryRight: { flexDirection: "row", alignItems: "center", gap: 8 },
  entryArrow: { color: "#666", fontSize: 20, lineHeight: 20 },
  badge: { backgroundColor: "#ef4444", borderRadius: 10, minWidth: 20, height: 20, paddingHorizontal: 6, alignItems: "center", justifyContent: "center" },
  badgeText: { color: "#fff", fontSize: 11, fontWeight: "700" },

  aboutCard: { backgroundColor: "#1c1c2a", borderRadius: 10, padding: 14, marginTop: 20 },
  aboutTitle: { color: "#888", fontSize: 12, marginBottom: 6 },
  aboutRow: { color: "#bbb", fontSize: 13 },
  aboutTag: { color: "#eee" },
});
