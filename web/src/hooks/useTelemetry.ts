import { useCallback, useEffect, useRef, useState } from "react";
import type {
  DeviceInfo,
  HelloPayload,
  HistoryPoint,
  HistoryRange,
  HistoryResponse,
  LiveFrame,
  TickPayload,
} from "../types";

export interface TelemetryState {
  wsConnected: boolean;
  agentConnected: boolean;
  hello: HelloPayload | null;
  latestTick: TickPayload | null;
  devices: DeviceInfo[];
  devicesTsMs: number | null;
  history: HistoryPoint[];
  range: HistoryRange;
  historyLoading: boolean;
  setRange: (range: HistoryRange) => void;
}

function tickToHistoryPoint(tick: TickPayload): HistoryPoint {
  return {
    ts_unix_ms: tick.ts_unix_ms,
    cpu_total_pct: tick.system.cpu_total_pct,
    cpu_user_pct: tick.system.cpu_user_pct,
    cpu_sys_pct: tick.system.cpu_sys_pct,
    cpu_intr_pct: tick.system.cpu_intr_pct,
    mem_used_bytes: tick.system.mem_used_bytes,
    load_1m: tick.system.load_1m,
    interfaces: tick.interfaces.map((i) => ({
      iface: i.iface,
      label: i.label,
      rx_bps: i.rx_bps,
      tx_bps: i.tx_bps,
    })),
    gateways: tick.gateways.map((g) => ({
      name: g.name,
      rtt_ms: g.rtt_ms,
      loss_pct: g.loss_pct,
    })),
  };
}

export function useTelemetry(): TelemetryState {
  const [wsConnected, setWsConnected] = useState(false);
  const [agentConnected, setAgentConnected] = useState(false);
  const [hello, setHello] = useState<HelloPayload | null>(null);
  const [latestTick, setLatestTick] = useState<TickPayload | null>(null);
  const [devices, setDevices] = useState<DeviceInfo[]>([]);
  const [devicesTsMs, setDevicesTsMs] = useState<number | null>(null);
  const [history, setHistory] = useState<HistoryPoint[]>([]);
  const [range, setRangeState] = useState<HistoryRange>("2m");
  const [historyLoading, setHistoryLoading] = useState(false);

  const rangeRef = useRef<HistoryRange>(range);
  rangeRef.current = range;

  const fetchHistory = useCallback(async (targetRange: HistoryRange) => {
    setHistoryLoading(true);
    try {
      const res = await fetch(`/api/history?range=${targetRange}`);
      if (!res.ok) return;
      const data: HistoryResponse = await res.json();
      if (rangeRef.current === targetRange) {
        setHistory(data.points);
      }
    } catch {
      // transient network failure
    } finally {
      if (rangeRef.current === targetRange) {
        setHistoryLoading(false);
      }
    }
  }, []);

  const setRange = useCallback(
    (next: HistoryRange) => {
      setRangeState(next);
      rangeRef.current = next;
      void fetchHistory(next);
    },
    [fetchHistory]
  );

  // Refresh long-range charts periodically when not on 2m live stream
  useEffect(() => {
    if (range === "2m") return;
    const periodMs = range === "15m" ? 5000 : range === "1h" ? 10000 : 30000;
    const id = window.setInterval(() => {
      void fetchHistory(range);
    }, periodMs);
    return () => window.clearInterval(id);
  }, [range, fetchHistory]);

  // Persistent /ws/live connection with automatic reconnect
  useEffect(() => {
    let closed = false;
    let ws: WebSocket | null = null;
    let retryTimer: number | null = null;
    let backoffMs = 1000;

    const connect = () => {
      if (closed) return;
      const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
      const url = `${proto}//${window.location.host}/ws/live`;
      ws = new WebSocket(url);

      ws.onopen = () => {
        backoffMs = 1000;
        setWsConnected(true);
      };

      ws.onmessage = (event) => {
        try {
          const frame: LiveFrame = JSON.parse(event.data);
          switch (frame.type) {
            case "snapshot":
              setAgentConnected(frame.agent_connected);
              setHello(frame.hello);
              setLatestTick(frame.latest_tick);
              setDevices(frame.devices);
              setDevicesTsMs(frame.devices_ts_unix_ms);
              if (rangeRef.current === "2m") {
                setHistory(frame.history);
              } else {
                void fetchHistory(rangeRef.current);
              }
              break;
            case "tick": {
              setAgentConnected(true);
              setLatestTick(frame);
              if (rangeRef.current === "2m") {
                const pt = tickToHistoryPoint(frame);
                setHistory((prev) => {
                  const cutoff = frame.ts_unix_ms - 120_000;
                  const trimmed = prev.filter((p) => p.ts_unix_ms >= cutoff);
                  return [...trimmed, pt];
                });
              }
              break;
            }
            case "devices":
              setDevices(frame.devices);
              setDevicesTsMs(frame.ts_unix_ms);
              break;
            case "agent_status":
              setAgentConnected(frame.connected);
              if (frame.hello) setHello(frame.hello);
              break;
          }
        } catch {
          // ignore malformed frame
        }
      };

      ws.onclose = () => {
        setWsConnected(false);
        if (!closed) {
          retryTimer = window.setTimeout(connect, backoffMs);
          backoffMs = Math.min(backoffMs * 2, 15_000);
        }
      };

      ws.onerror = () => {
        ws?.close();
      };
    };

    connect();

    return () => {
      closed = true;
      if (retryTimer !== null) window.clearTimeout(retryTimer);
      ws?.close();
    };
  }, [fetchHistory]);

  return {
    wsConnected,
    agentConnected,
    hello,
    latestTick,
    devices,
    devicesTsMs,
    history,
    range,
    historyLoading,
    setRange,
  };
}
