import { useCallback, useEffect, useRef, useState } from "react";
import type {
  AccessPointView,
  AccessPointsResponse,
  ActiveConnection,
  ClientTrafficLivePayload,
  CreateApPayload,
  DeviceInfo,
  DnsQueryEvent,
  HelloPayload,
  HistoryPoint,
  HistoryRange,
  HistoryResponse,
  LiveFrame,
  TestApPayload,
  TestApResult,
  TickPayload,
  TopologyResponse,
  TransportStatus,
  UpdateApPayload,
} from "./types";

const SPARKLINE_MAX = 30;

function mergeClientTraffic(
  devices: DeviceInfo[],
  frame: ClientTrafficLivePayload,
): DeviceInfo[] {
  if (devices.length === 0) return devices;
  const byMac = new Map(frame.clients.map((c) => [c.mac.toLowerCase(), c]));
  return devices.map((dev) => {
    const hit = byMac.get(dev.mac.toLowerCase());
    const nextRx = hit ? hit.rx_bps : 0;
    const nextTx = hit ? hit.tx_bps : 0;
    const prevRx = dev.history_rx ?? [];
    const prevTx = dev.history_tx ?? [];
    const history_rx =
      prevRx.length >= SPARKLINE_MAX
        ? [...prevRx.slice(prevRx.length - SPARKLINE_MAX + 1), nextRx]
        : [...prevRx, nextRx];
    const history_tx =
      prevTx.length >= SPARKLINE_MAX
        ? [...prevTx.slice(prevTx.length - SPARKLINE_MAX + 1), nextTx]
        : [...prevTx, nextTx];
    const active = hit && (hit.active_flows > 0 || hit.rx_bps > 0 || hit.tx_bps > 0);
    return {
      ...dev,
      rx_bps: nextRx,
      tx_bps: nextTx,
      total_rx_bytes: hit ? hit.total_rx_bytes : dev.total_rx_bytes,
      total_tx_bytes: hit ? hit.total_tx_bytes : dev.total_tx_bytes,
      active_flows: hit ? hit.active_flows : 0,
      history_rx,
      history_tx,
      last_seen_unix_ms: active ? frame.ts_unix_ms : dev.last_seen_unix_ms,
    };
  });
}

function mergeTopologyClientTraffic(
  topo: TopologyResponse | null,
  frame: ClientTrafficLivePayload,
): TopologyResponse | null {
  if (!topo) return topo;
  const byMac = new Map(frame.clients.map((c) => [c.mac.toLowerCase(), c]));
  const updatedClients = topo.clients.map((c) => {
    const hit = byMac.get(c.mac.toLowerCase());
    return {
      ...c,
      rx_bps: hit ? hit.rx_bps : 0,
      tx_bps: hit ? hit.tx_bps : 0,
      active_flows: hit ? hit.active_flows : 0,
    };
  });

  // Recompute AP subtree rates (direct + downstream mesh APs)
  const direct = new Map<string, { rx: number; tx: number }>();
  for (const c of updatedClients) {
    if (!c.ap_id) continue;
    const cur = direct.get(c.ap_id) ?? { rx: 0, tx: 0 };
    cur.rx += c.rx_bps;
    cur.tx += c.tx_bps;
    direct.set(c.ap_id, cur);
  }
  const apById = new Map(topo.aps.map((a) => [a.id, a]));
  const subtree = new Map<string, { rx: number; tx: number }>();
  for (const a of topo.aps) {
    const d = direct.get(a.id) ?? { rx: 0, tx: 0 };
    subtree.set(a.id, { rx: d.rx, tx: d.tx });
  }
  for (const a of topo.aps) {
    const d = direct.get(a.id);
    if (!d || (d.rx === 0 && d.tx === 0)) continue;
    let cur = a;
    let hops = 0;
    while (hops < topo.aps.length && cur.parent_id.startsWith("ap:")) {
      hops++;
      const pid = cur.parent_id.slice(3);
      const pAcc = subtree.get(pid);
      if (pAcc) {
        pAcc.rx += d.rx;
        pAcc.tx += d.tx;
      }
      const next = apById.get(pid);
      if (!next) break;
      cur = next;
    }
  }

  return {
    ...topo,
    ts_unix_ms: frame.ts_unix_ms,
    aps: topo.aps.map((a) => {
      const totals = subtree.get(a.id) ?? { rx: 0, tx: 0 };
      return { ...a, rx_bps: totals.rx, tx_bps: totals.tx };
    }),
    clients: updatedClients,
  };
}

function mergeTopologyTick(
  topo: TopologyResponse | null,
  tick: TickPayload,
): TopologyResponse | null {
  if (!topo) return topo;
  const wan =
    tick.interfaces.find(
      (i) => i.label.toUpperCase() === "WAN" || i.iface === "pppoe0",
    ) ?? tick.interfaces[0];
  if (!wan) return topo;
  return {
    ...topo,
    gateway: {
      ...topo.gateway,
      wan_online: wan.link_up,
      wan_rx_bps: wan.rx_bps,
      wan_tx_bps: wan.tx_bps,
    },
  };
}

export interface TelemetryState {
  wsConnected: boolean;
  agentConnected: boolean;
  paused: boolean;
  togglePaused: () => void;
  hello: HelloPayload | null;
  latestTick: TickPayload | null;
  transport: TransportStatus | null;
  aps: AccessPointView[];
  topology: TopologyResponse | null;
  adoptAgent: (pubkey: string, hostname?: string) => Promise<boolean>;
  dismissPendingAgent: (pubkey: string) => Promise<boolean>;
  revokeAgent: (pubkey: string) => Promise<{ ok: boolean; error?: string }>;
  refreshTransport: () => Promise<void>;
  refreshAps: () => Promise<void>;
  refreshTopology: () => Promise<void>;
  createAp: (payload: CreateApPayload) => Promise<{ ok: boolean; ap?: AccessPointView; error?: string }>;
  updateAp: (id: string, payload: UpdateApPayload) => Promise<{ ok: boolean; ap?: AccessPointView; error?: string }>;
  deleteAp: (id: string) => Promise<{ ok: boolean; error?: string }>;
  testAp: (payload: TestApPayload) => Promise<TestApResult>;
  devices: DeviceInfo[];
  devicesTsMs: number | null;
  /** Always-live 2m rolling buffer updated on every WebSocket tick */
  liveHistory: HistoryPoint[];
  /** Selected range history for the Interfaces detailed chart */
  history: HistoryPoint[];
  range: HistoryRange;
  historyLoading: boolean;
  setRange: (range: HistoryRange) => void;
  subscribeClientFlows: (cb: (flows: ActiveConnection[]) => void) => () => void;
  subscribeDnsEvents: (cb: (events: DnsQueryEvent[]) => void) => () => void;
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

function appendLivePoint(prev: HistoryPoint[], pt: HistoryPoint): HistoryPoint[] {
  const cutoff = pt.ts_unix_ms - 125_000;
  const trimmed = prev.filter((p) => p.ts_unix_ms >= cutoff);
  if (trimmed.length > 0 && trimmed[trimmed.length - 1].ts_unix_ms === pt.ts_unix_ms) {
    return [...trimmed.slice(0, -1), pt];
  }
  return [...trimmed, pt];
}

export function useTelemetry(onConnectionLost: (signal: AbortSignal) => void): TelemetryState {
  const [wsConnected, setWsConnected] = useState(false);
  const [agentConnected, setAgentConnected] = useState(false);
  const [paused, setPaused] = useState(false);
  const [hello, setHello] = useState<HelloPayload | null>(null);
  const [latestTick, setLatestTick] = useState<TickPayload | null>(null);
  const [transport, setTransport] = useState<TransportStatus | null>(null);
  const [aps, setAps] = useState<AccessPointView[]>([]);
  const [topology, setTopology] = useState<TopologyResponse | null>(null);
  const [devices, setDevices] = useState<DeviceInfo[]>([]);
  const [devicesTsMs, setDevicesTsMs] = useState<number | null>(null);
  const [liveHistory, setLiveHistory] = useState<HistoryPoint[]>([]);
  const [rangeCache, setRangeCache] = useState<Partial<Record<HistoryRange, HistoryPoint[]>>>({});
  const [displayedHistory, setDisplayedHistory] = useState<HistoryPoint[]>([]);
  const [range, setRangeState] = useState<HistoryRange>("2m");
  const [historyLoading, setHistoryLoading] = useState(false);

  const rangeRef = useRef<HistoryRange>(range);
  rangeRef.current = range;

  const rangeCacheRef = useRef<Partial<Record<HistoryRange, HistoryPoint[]>>>(rangeCache);
  rangeCacheRef.current = rangeCache;

  const pausedRef = useRef<boolean>(paused);
  pausedRef.current = paused;

  // Keep latest buffered values while paused so unpausing snaps straight to live state
  const bufferedTickRef = useRef<TickPayload | null>(null);
  const bufferedLiveHistoryRef = useRef<HistoryPoint[] | null>(null);
  const bufferedDevicesRef = useRef<{ devices: DeviceInfo[]; ts: number } | null>(null);
  const bufferedTopologyRef = useRef<TopologyResponse | null>(null);

  // Live subscriber registries for ClientLivePanel (avoids re-rendering unrelated views)
  const flowListenersRef = useRef<Set<(flows: ActiveConnection[]) => void>>(new Set());
  const dnsListenersRef = useRef<Set<(events: DnsQueryEvent[]) => void>>(new Set());

  const subscribeClientFlows = useCallback(
    (cb: (flows: ActiveConnection[]) => void) => {
      flowListenersRef.current.add(cb);
      return () => {
        flowListenersRef.current.delete(cb);
      };
    },
    [],
  );

  const subscribeDnsEvents = useCallback(
    (cb: (events: DnsQueryEvent[]) => void) => {
      dnsListenersRef.current.add(cb);
      return () => {
        dnsListenersRef.current.delete(cb);
      };
    },
    [],
  );

  const adoptAgent = useCallback(async (pubkey: string, hostname?: string) => {
    try {
      const res = await fetch("/api/agents/adopt", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pubkey, hostname }),
      });
      if (!res.ok) return false;
      const updated: TransportStatus = await res.json();
      setTransport(updated);
      return true;
    } catch {
      return false;
    }
  }, []);

  const dismissPendingAgent = useCallback(async (pubkey: string) => {
    try {
      const res = await fetch("/api/agents/dismiss-pending", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pubkey }),
      });
      if (!res.ok) return false;
      const updated: TransportStatus = await res.json();
      setTransport(updated);
      return true;
    } catch {
      return false;
    }
  }, []);

  const revokeAgent = useCallback(async (pubkey: string) => {
    try {
      const res = await fetch("/api/agents/revoke", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pubkey }),
      });
      if (!res.ok) {
        let message = `Revoke failed (${res.status})`;
        try {
          const errBody = await res.json();
          if (typeof errBody?.error === "string" && errBody.error.trim()) {
            message = errBody.error;
          }
        } catch {
          // ignore non-json error body
        }
        return { ok: false, error: message };
      }
      const updated: TransportStatus = await res.json();
      setTransport(updated);
      return { ok: true };
    } catch {
      return { ok: false, error: "Network error while revoking agent" };
    }
  }, []);

  const refreshTransport = useCallback(async () => {
    try {
      const res = await fetch("/api/transport");
      if (!res.ok) return;
      const updated: TransportStatus = await res.json();
      setTransport(updated);
    } catch {
      // ignore transient network failure
    }
  }, []);

  const refreshAps = useCallback(async () => {
    try {
      const res = await fetch("/api/aps");
      if (!res.ok) return;
      const data: AccessPointsResponse = await res.json();
      setAps(data.aps ?? []);
    } catch {
      // ignore transient network failure
    }
  }, []);

  const refreshTopology = useCallback(async () => {
    try {
      const res = await fetch("/api/topology");
      if (!res.ok) return;
      const data: TopologyResponse = await res.json();
      bufferedTopologyRef.current = data;
      if (!pausedRef.current) {
        setTopology(data);
      }
    } catch {
      // ignore transient network failure
    }
  }, []);

  const createAp = useCallback(
    async (payload: CreateApPayload) => {
      try {
        const res = await fetch("/api/aps", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        if (!res.ok) {
          let message = `Failed to save AP (${res.status})`;
          try {
            const errBody = await res.json();
            if (typeof errBody?.error === "string" && errBody.error.trim()) {
              message = errBody.error;
            }
          } catch {
            // ignore
          }
          return { ok: false, error: message };
        }
        const ap: AccessPointView = await res.json();
        await refreshAps();
        return { ok: true, ap };
      } catch {
        return { ok: false, error: "Network error while creating access point" };
      }
    },
    [refreshAps],
  );

  const updateAp = useCallback(
    async (id: string, payload: UpdateApPayload) => {
      try {
        const res = await fetch(`/api/aps/${encodeURIComponent(id)}`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        if (!res.ok) {
          let message = `Failed to update AP (${res.status})`;
          try {
            const errBody = await res.json();
            if (typeof errBody?.error === "string" && errBody.error.trim()) {
              message = errBody.error;
            }
          } catch {
            // ignore
          }
          return { ok: false, error: message };
        }
        const ap: AccessPointView = await res.json();
        await refreshAps();
        return { ok: true, ap };
      } catch {
        return { ok: false, error: "Network error while updating access point" };
      }
    },
    [refreshAps],
  );

  const deleteAp = useCallback(
    async (id: string) => {
      try {
        const res = await fetch(`/api/aps/${encodeURIComponent(id)}`, {
          method: "DELETE",
        });
        if (!res.ok) {
          let message = `Failed to remove AP (${res.status})`;
          try {
            const errBody = await res.json();
            if (typeof errBody?.error === "string" && errBody.error.trim()) {
              message = errBody.error;
            }
          } catch {
            // ignore
          }
          return { ok: false, error: message };
        }
        await refreshAps();
        return { ok: true };
      } catch {
        return { ok: false, error: "Network error while removing access point" };
      }
    },
    [refreshAps],
  );

  const testAp = useCallback(async (payload: TestApPayload): Promise<TestApResult> => {
    try {
      const res = await fetch("/api/aps/test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        let message = `Connection test failed (${res.status})`;
        try {
          const errBody = await res.json();
          if (typeof errBody?.error === "string" && errBody.error.trim()) {
            message = errBody.error;
          }
        } catch {
          // ignore
        }
        return { ok: false, radios: [], client_count: 0, error: message };
      }
      return (await res.json()) as TestApResult;
    } catch {
      return {
        ok: false,
        radios: [],
        client_count: 0,
        error: "Network error while testing ubus connection",
      };
    }
  }, []);

  const fetchHistory = useCallback(async (targetRange: HistoryRange) => {
    setHistoryLoading(true);
    try {
      const res = await fetch(`/api/history?range=${targetRange}`);
      if (!res.ok) return;
      const data: HistoryResponse = await res.json();
      if (targetRange === "2m") {
        bufferedLiveHistoryRef.current = data.points;
        if (rangeRef.current === targetRange) {
          setLiveHistory(data.points);
        }
      } else {
        setRangeCache((prev) => ({ ...prev, [targetRange]: data.points }));
        if (rangeRef.current === targetRange) {
          setDisplayedHistory(data.points);
        }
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
      if (next !== "2m") {
        // Stale-while-revalidate: keep cached range or previous visible points until fetch resolves
        const hit = rangeCacheRef.current[next];
        if (hit) {
          setDisplayedHistory(hit);
        } else if (displayedHistory.length === 0 && bufferedLiveHistoryRef.current?.length) {
          setDisplayedHistory(bufferedLiveHistoryRef.current);
        }
        void fetchHistory(next);
      } else {
        setHistoryLoading(false);
      }
    },
    [fetchHistory, displayedHistory.length],
  );

  const togglePaused = useCallback(() => {
    setPaused((prev) => {
      const next = !prev;
      pausedRef.current = next;
      if (!next) {
        if (bufferedTickRef.current) {
          setLatestTick(bufferedTickRef.current);
        }
        if (bufferedLiveHistoryRef.current) {
          setLiveHistory(bufferedLiveHistoryRef.current);
        }
        if (bufferedDevicesRef.current) {
          setDevices(bufferedDevicesRef.current.devices);
          setDevicesTsMs(bufferedDevicesRef.current.ts);
        }
        if (bufferedTopologyRef.current) {
          setTopology(bufferedTopologyRef.current);
        }
        if (rangeRef.current !== "2m") {
          void fetchHistory(rangeRef.current);
        }
      }
      return next;
    });
  }, [fetchHistory]);

  // Refresh long-range charts periodically when not on 2m live stream
  useEffect(() => {
    if (range === "2m") return;
    const periodMs = range === "15m" ? 5000 : range === "1h" ? 10000 : 30000;
    const id = window.setInterval(() => {
      if (!pausedRef.current) {
        void fetchHistory(range);
      }
    }, periodMs);
    return () => window.clearInterval(id);
  }, [range, fetchHistory]);

  // Persistent /ws/live connection with automatic reconnect
  useEffect(() => {
    const controller = new AbortController();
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
              if (frame.transport !== undefined) {
                setTransport(frame.transport ?? null);
              }
              if (frame.aps !== undefined) {
                setAps(frame.aps);
              }
              if (frame.topology !== undefined && frame.topology !== null) {
                bufferedTopologyRef.current = frame.topology;
              }
              bufferedTickRef.current = frame.latest_tick;
              bufferedLiveHistoryRef.current = frame.history;
              if (frame.devices_ts_unix_ms !== null) {
                bufferedDevicesRef.current = {
                  devices: frame.devices,
                  ts: frame.devices_ts_unix_ms,
                };
              }
              if (!pausedRef.current) {
                setLatestTick(frame.latest_tick);
                setDevices(frame.devices);
                setDevicesTsMs(frame.devices_ts_unix_ms);
                setLiveHistory(frame.history);
                if (bufferedTopologyRef.current) {
                  setTopology(bufferedTopologyRef.current);
                }
              }
              if (rangeRef.current !== "2m") {
                void fetchHistory(rangeRef.current);
              }
              break;
            case "tick": {
              setAgentConnected(true);
              const pt = tickToHistoryPoint(frame);
              bufferedTickRef.current = frame;
              bufferedLiveHistoryRef.current = appendLivePoint(
                bufferedLiveHistoryRef.current ?? [],
                pt,
              );
              if (bufferedTopologyRef.current) {
                bufferedTopologyRef.current = mergeTopologyTick(
                  bufferedTopologyRef.current,
                  frame,
                );
              }
              if (!pausedRef.current) {
                setLatestTick(frame);
                setLiveHistory(bufferedLiveHistoryRef.current);
                if (bufferedTopologyRef.current) {
                  setTopology(bufferedTopologyRef.current);
                }
              }
              break;
            }
            case "devices":
              bufferedDevicesRef.current = {
                devices: frame.devices,
                ts: frame.ts_unix_ms,
              };
              if (!pausedRef.current) {
                setDevices(frame.devices);
                setDevicesTsMs(frame.ts_unix_ms);
              }
              break;
            case "client_traffic": {
              const base = bufferedDevicesRef.current?.devices;
              if (base && base.length > 0) {
                const updated = mergeClientTraffic(base, frame);
                bufferedDevicesRef.current = {
                  devices: updated,
                  ts: bufferedDevicesRef.current?.ts ?? frame.ts_unix_ms,
                };
                if (!pausedRef.current) {
                  setDevices(updated);
                }
              } else if (!pausedRef.current) {
                setDevices((prev) => mergeClientTraffic(prev, frame));
              }
              if (bufferedTopologyRef.current) {
                bufferedTopologyRef.current = mergeTopologyClientTraffic(
                  bufferedTopologyRef.current,
                  frame,
                );
                if (!pausedRef.current) {
                  setTopology(bufferedTopologyRef.current);
                }
              }
              break;
            }
            case "client_flows":
              if (!pausedRef.current) {
                for (const cb of flowListenersRef.current) {
                  cb(frame.flows);
                }
              }
              break;
            case "dns_events":
              for (const cb of dnsListenersRef.current) {
                cb(frame.events);
              }
              break;
            case "agent_status":
              setAgentConnected(frame.connected);
              if (frame.hello) setHello(frame.hello);
              break;
            case "transport_status":
              setTransport({
                protocol: frame.protocol,
                encrypted: frame.encrypted,
                server_pubkey: frame.server_pubkey,
                server_fingerprint: frame.server_fingerprint,
                active_agent_pubkey: frame.active_agent_pubkey,
                active_agent_fingerprint: frame.active_agent_fingerprint,
                adopted_agents: frame.adopted_agents,
                pending_agents: frame.pending_agents,
              });
              break;
            case "aps":
              setAps(frame.aps);
              break;
            case "topology":
              bufferedTopologyRef.current = {
                ts_unix_ms: frame.ts_unix_ms,
                gateway: frame.gateway,
                aps: frame.aps,
                clients: frame.clients,
              };
              if (!pausedRef.current) {
                setTopology(bufferedTopologyRef.current);
              }
              break;
          }
        } catch {
          // ignore malformed frame
        }
      };

      ws.onclose = () => {
        if (!closed) {
          setWsConnected(false);
          onConnectionLost(controller.signal);
          retryTimer = window.setTimeout(connect, backoffMs);
          backoffMs = Math.min(backoffMs * 2, 15_000);
        }
      };

      ws.onerror = () => {
        ws?.close();
      };
    };

    // Let React discard replayed effects before opening a socket.
    queueMicrotask(connect);

    return () => {
      closed = true;
      controller.abort();
      if (retryTimer !== null) window.clearTimeout(retryTimer);
      ws?.close();
    };
  }, [fetchHistory, onConnectionLost]);

  const resolvedHistory =
    range === "2m" ? liveHistory : (rangeCache[range] ?? displayedHistory);

  return {
    wsConnected,
    agentConnected,
    paused,
    togglePaused,
    hello,
    latestTick,
    transport,
    aps,
    topology,
    adoptAgent,
    dismissPendingAgent,
    revokeAgent,
    refreshTransport,
    refreshAps,
    refreshTopology,
    createAp,
    updateAp,
    deleteAp,
    testAp,
    devices,
    devicesTsMs,
    liveHistory,
    history: resolvedHistory,
    range,
    historyLoading,
    setRange,
    subscribeClientFlows,
    subscribeDnsEvents,
  };
}
