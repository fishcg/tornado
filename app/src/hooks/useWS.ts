import { useEffect, useRef } from "react";
import { AppState } from "react-native";
import { wsUrl } from "@/api/client";

export type WSPayload = Record<string, any>;

type Options = {
  onMessage: (payload: WSPayload) => void;
  onOpen?: () => void;
  onClose?: () => void;
};

export function useWS(sessionId: number | null, opts: Options) {
  const wsRef = useRef<WebSocket | null>(null);
  const handlersRef = useRef(opts);
  handlersRef.current = opts;

  useEffect(() => {
    if (!sessionId) return;
    let stopped = false;
    let retry = 0;
    let timer: any = null;

    const connect = async () => {
      if (stopped) return;
      if (timer) { clearTimeout(timer); timer = null; }
      try {
        const url = await wsUrl(sessionId);
        const ws = new WebSocket(url);
        wsRef.current = ws;

        ws.onopen = () => { retry = 0; handlersRef.current.onOpen?.(); };
        ws.onmessage = (e) => {
          try { handlersRef.current.onMessage(JSON.parse(e.data)); } catch {}
        };
        ws.onclose = () => {
          handlersRef.current.onClose?.();
          if (stopped) return;
          retry = Math.min(retry + 1, 6);
          timer = setTimeout(connect, 500 * 2 ** retry);
        };
        ws.onerror = () => { try { ws.close(); } catch {} };
      } catch {
        if (!stopped) timer = setTimeout(connect, 2000);
      }
    };

    const appSub = AppState.addEventListener("change", (st) => {
      if (st === "active" && !stopped) {
        const ws = wsRef.current;
        if (!ws || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) {
          retry = 0;
          connect();
        }
      }
    });

    connect();
    return () => {
      stopped = true;
      appSub.remove();
      if (timer) clearTimeout(timer);
      try { wsRef.current?.close(); } catch {}
      wsRef.current = null;
    };
  }, [sessionId]);
}
