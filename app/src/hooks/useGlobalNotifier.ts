import { useEffect, useRef } from "react";
import { AppState, AppStateStatus } from "react-native";
import { useGlobalSearchParams, useSegments } from "expo-router";
import { useAuth } from "@/store/auth";
import { api, wsUrl } from "@/api/client";
import { showIncomingCallNotification, showChatNotification, registerPushToken } from "@/notify";
import { startKeepAliveService, stopKeepAliveService } from "@/notify/notifee";
import { showAchievement } from "@/components/AchievementHost";
import { showMilestone } from "@/components/MilestoneHost";
import { showIncomingCall } from "@/components/IncomingCallHost";
import type { IncomingCallData } from "@/components/IncomingCall";

/** 拉取最近 90 秒内未接听/未超时的来电（用于从后台/锁屏回到前台或点击来电通知时立刻响铃） */
export async function checkPendingIncomingCall() {
  try {
    const res = await api<{ call: IncomingCallData | null }>("GET", "/calls/pending");
    if (res?.call?.call_log_id) {
      showIncomingCall(res.call);
    }
  } catch {}
}

// 全局 WS：用 sessionId=0 表示「全用户级监听」，在 App 任何位置都能收到来电 / 新消息
// 前台任意页面直接弹全局来电界面；后台/锁屏弹高优通知，并在切回前台时自动拉取未接来电
export function useGlobalNotifier() {
  const signedIn = useAuth((s) => s.signedIn);
  const segments = useSegments();
  const params = useGlobalSearchParams<{ sessionId?: string }>();

  const wsRef = useRef<WebSocket | null>(null);
  const appStateRef = useRef<AppStateStatus>(AppState.currentState);
  const inChatRef = useRef<{ active: boolean; sid: number | null }>({ active: false, sid: null });
  const reconnectFnRef = useRef<(() => void) | null>(null);

  // 跟踪当前是否在聊天页 + 在哪个会话（用 searchParams 取真实 sessionId，避免 segments 返回 "[sessionId]"）
  useEffect(() => {
    const inChat = segments[0] === "chat";
    const rawSid = Array.isArray(params.sessionId) ? params.sessionId[0] : params.sessionId;
    const sidFromRoute = inChat ? (Number(rawSid || 0) || null) : null;
    inChatRef.current = { active: inChat, sid: sidFromRoute };
  }, [segments, params.sessionId]);

  // 登录后注册远程推送 token、启动 Android 后台保活服务，并检查一次是否有待接来电
  useEffect(() => {
    if (!signedIn) {
      stopKeepAliveService();
      return;
    }
    registerPushToken();
    startKeepAliveService();
    checkPendingIncomingCall();
  }, [signedIn]);

  // 跟踪前后台：从后台/锁屏回到前台时立刻检查未接来电并确保全局 WS 在线
  useEffect(() => {
    const sub = AppState.addEventListener("change", (st) => {
      const prev = appStateRef.current;
      appStateRef.current = st;
      if (signedIn && prev !== "active" && st === "active") {
        // 用户刚从系统权限设置回来时，若保活服务或 push token 尚未就绪则补启
        startKeepAliveService();
        registerPushToken();
        checkPendingIncomingCall();
        const ws = wsRef.current;
        if (!ws || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) {
          reconnectFnRef.current?.();
        }
      }
    });
    return () => sub.remove();
  }, [signedIn]);

  useEffect(() => {
    if (!signedIn) return;
    let stopped = false;
    let retry = 0;
    let timer: any = null;

    const connect = async () => {
      if (stopped) return;
      if (timer) { clearTimeout(timer); timer = null; }
      try {
        const url = await wsUrl(0);
        const ws = new WebSocket(url);
        wsRef.current = ws;

        ws.onopen = () => { retry = 0; };
        ws.onmessage = (e) => {
          let p: any;
          try { p = JSON.parse(e.data); } catch { return; }

          const inForeground = appStateRef.current === "active";
          const onSameChat = inChatRef.current.active && inChatRef.current.sid === p.session_id;

          if (p.incoming_call) {
            const callPayload: IncomingCallData = {
              call_log_id: p.call_log_id,
              msg_id: p.msg_id,
              session_id: p.session_id,
              char_name: p.char_name,
              script: p.script,
              audio_url: p.audio_url,
              tts_lang: p.tts_lang,
            };
            if (inForeground) {
              // 前台无论在首页、角色页还是聊天页，直接弹全局来电响铃界面
              showIncomingCall(callPayload);
            } else {
              // 后台/锁屏：Notifee 发全屏来电通知（锁屏亮屏弹全屏电话页，亮屏顶部弹接听/挂断条）
              showIncomingCallNotification({
                charName: p.char_name,
                script: p.script,
                sessionId: p.session_id,
                call: callPayload,
              });
            }
          }
          // 后台完成的角色回复（用户发完消息切走了）
          if (p.chat_reply && p.content) {
            if (!inForeground || !onSameChat) {
              showChatNotification({
                charName: p.char_name,
                text: p.content,
                sessionId: p.session_id,
                msgId: p.msg_id,
              });
            }
          }
          // 主动消息（角色主动发的新回复）
          if (p.proactive && p.text) {
            if (!inForeground || !onSameChat) {
              showChatNotification({
                charName: p.char_name,
                text: p.text,
                sessionId: p.session_id,
                msgId: p.msg_id,
              });
            }
          }
          // 成就解锁：无论在哪都弹（前台直接全屏 modal）
          if (p.achievement_unlock) {
            showAchievement({
              achievement: p.achievement,
              selfie_url: p.selfie_url,
              inner_voice: p.inner_voice,
              ua_id: p.ua_id,
            });
          }
          // 关系里程碑解锁：弹漫画 / 视频 modal
          if (p.relation_milestone) {
            showMilestone({
              milestone_id: p.milestone_id,
              stage: p.stage,
              stage_name: p.stage_name,
              affection: p.affection,
              comic_url_1: p.comic_url_1,
              comic_url_2: p.comic_url_2,
              video_url: p.video_url,
            });
          }
        };
        ws.onclose = () => {
          if (stopped) return;
          retry = Math.min(retry + 1, 6);
          timer = setTimeout(connect, 500 * 2 ** retry);
        };
        ws.onerror = () => { try { ws.close(); } catch {} };
      } catch {
        if (!stopped) timer = setTimeout(connect, 2000);
      }
    };

    reconnectFnRef.current = connect;
    connect();
    return () => {
      stopped = true;
      reconnectFnRef.current = null;
      if (timer) clearTimeout(timer);
      try { wsRef.current?.close(); } catch {}
      wsRef.current = null;
    };
  }, [signedIn]);
}
