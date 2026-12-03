import { useEffect, useState } from "react";
import IncomingCall, { IncomingCallData } from "@/components/IncomingCall";
import { useAvatars } from "@/store/avatars";
import { cancelIncomingCallNotifee } from "@/notify/notifee";

type CallEndListener = (call: IncomingCallData, answered: boolean) => void;

let _triggerCall: ((d: IncomingCallData) => void) | null = null;
const _shownCallIds = new Set<number>();
const _endListeners = new Set<CallEndListener>();

/** 标记某通来电已处理（接听/挂断/拒接），避免切回前台或通知事件重复弹响铃窗 */
export function markCallHandled(callLogId?: number | null) {
  if (callLogId) _shownCallIds.add(callLogId);
}

/** 全局触发来电弹窗（任意页面均可用，按 call_log_id 自动去重；autoAnswer 可升级已有响铃弹窗） */
export function showIncomingCall(d: IncomingCallData) {
  if (d.call_log_id && _shownCallIds.has(d.call_log_id) && !d.autoAnswer) return;
  if (d.call_log_id) _shownCallIds.add(d.call_log_id);
  cancelIncomingCallNotifee(d.call_log_id).catch(() => {});
  _triggerCall?.(d);
}

/** 订阅来电结束事件（供聊天页将通话记录写入消息列表） */
export function subscribeCallEnded(cb: CallEndListener) {
  _endListeners.add(cb);
  return () => { _endListeners.delete(cb); };
}

export function IncomingCallHost() {
  const [current, setCurrent] = useState<IncomingCallData | null>(null);
  const pickAvatar = useAvatars((s) => s.pick);

  useEffect(() => {
    _triggerCall = (d) => {
      const charAvatar = d.char_avatar || (d.char_name ? pickAvatar(d.char_name, "neutral") : null);
      setCurrent((prev) => {
        if (!prev) return { ...d, char_avatar: charAvatar };
        if (d.autoAnswer && prev.call_log_id === d.call_log_id) {
          return { ...prev, ...d, char_avatar: charAvatar || prev.char_avatar };
        }
        return prev;
      });
    };
    return () => { _triggerCall = null; };
  }, [pickAvatar]);

  return (
    <IncomingCall
      visible={!!current}
      data={current}
      onClose={(answered) => {
        const ended = current;
        setCurrent(null);
        cancelIncomingCallNotifee(ended?.call_log_id).catch(() => {});
        if (ended) {
          _endListeners.forEach((fn) => {
            try { fn(ended, answered); } catch {}
          });
        }
      }}
    />
  );
}
