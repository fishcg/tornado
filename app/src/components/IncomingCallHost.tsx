import { useEffect, useState } from "react";
import IncomingCall, { IncomingCallData } from "@/components/IncomingCall";
import { useAvatars } from "@/store/avatars";

type CallEndListener = (call: IncomingCallData, answered: boolean) => void;

let _triggerCall: ((d: IncomingCallData) => void) | null = null;
const _shownCallIds = new Set<number>();
const _endListeners = new Set<CallEndListener>();

/** 全局触发来电弹窗（任意页面均可用，按 call_log_id 自动去重） */
export function showIncomingCall(d: IncomingCallData) {
  if (d.call_log_id && _shownCallIds.has(d.call_log_id)) return;
  if (d.call_log_id) _shownCallIds.add(d.call_log_id);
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
      setCurrent((prev) => prev || { ...d, char_avatar: charAvatar });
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
        if (ended) {
          _endListeners.forEach((fn) => {
            try { fn(ended, answered); } catch {}
          });
        }
      }}
    />
  );
}
