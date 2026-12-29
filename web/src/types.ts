export interface HelloPayload {
  agent_version: string;
  hostname: string;
  os_version: string;
  cpu_model: string;
  cpu_cores: number;
  total_mem_bytes: number;
  boot_time_unix: number;
}

export interface SystemSnapshot {
  cpu_total_pct: number;
  cpu_user_pct: number;
  cpu_nice_pct: number;
  cpu_sys_pct: number;
  cpu_intr_pct: number;
  cpu_idle_pct: number;
  load_1m: number;
  load_5m: number;
  load_15m: number;
  mem_total_bytes: number;
  mem_used_bytes: number;
  mem_active_bytes: number;
  mem_wired_bytes: number;
  mem_inactive_bytes: number;
  mem_free_bytes: number;
  uptime_secs: number;
  wan_ipv4?: string;
  wan_ipv6_prefix?: string;
}

export interface InterfaceRate {
  iface: string;
  label: string;
  rx_bps: number;
  tx_bps: number;
  rx_pps: number;
  tx_pps: number;
  rx_bytes_total: number;
  tx_bytes_total: number;
  rx_packets_total: number;
  tx_packets_total: number;
  rx_errors: number;
  tx_errors: number;
  rx_drops: number;
  tx_drops: number;
  link_up: boolean;
}

export type GatewaySource = "dpinger" | "tcp_probe";
export type GatewayHealth = "up" | "degraded" | "down";

export interface GatewayStatus {
  name: string;
  source: GatewaySource;
  target?: string;
  rtt_ms: number;
  stddev_ms: number;
  loss_pct: number;
  status: GatewayHealth;
}

export interface TickPayload {
  ts_unix_ms: number;
  system: SystemSnapshot;
  interfaces: InterfaceRate[];
  gateways: GatewayStatus[];
}

export type DeviceStatus = "online" | "stale";

export interface DeviceInfo {
  mac: string;
  ipv4s: string[];
  ipv6s: string[];
  hostname?: string;
  vendor?: string;
  iface: string;
  iface_label: string;
  lease_expiry_unix?: number;
  status: DeviceStatus;
}

export interface DevicesPayload {
  ts_unix_ms: number;
  devices: DeviceInfo[];
}

export interface InterfaceHistoryPoint {
  iface: string;
  label: string;
  rx_bps: number;
  tx_bps: number;
}

export interface GatewayHistoryPoint {
  name: string;
  rtt_ms: number;
  loss_pct: number;
}

export interface HistoryPoint {
  ts_unix_ms: number;
  cpu_total_pct: number;
  cpu_user_pct: number;
  cpu_sys_pct: number;
  cpu_intr_pct: number;
  mem_used_bytes: number;
  load_1m: number;
  interfaces: InterfaceHistoryPoint[];
  gateways: GatewayHistoryPoint[];
}

export interface HistoryResponse {
  range: string;
  resolution_secs: number;
  points: HistoryPoint[];
}

export type HistoryRange = "2m" | "15m" | "1h" | "6h" | "24h";

export type LiveFrame =
  | {
      type: "snapshot";
      agent_connected: boolean;
      hello: HelloPayload | null;
      latest_tick: TickPayload | null;
      devices: DeviceInfo[];
      devices_ts_unix_ms: number | null;
      history: HistoryPoint[];
    }
  | ({ type: "tick" } & TickPayload)
  | ({ type: "devices" } & DevicesPayload)
  | {
      type: "agent_status";
      connected: boolean;
      hello: HelloPayload | null;
    };
