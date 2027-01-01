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
  /** Client download rate in bytes/sec */
  rx_bps: number;
  /** Client upload rate in bytes/sec */
  tx_bps: number;
  /** Rolling 24h cumulative download bytes */
  total_rx_bytes: number;
  /** Rolling 24h cumulative upload bytes */
  total_tx_bytes: number;
  /** Active PF states attributed to this client */
  active_flows: number;
  /** Recent ~30 live RX bytes/sec samples for inline table sparkline */
  history_rx?: number[];
  /** Recent ~30 live TX bytes/sec samples for inline table sparkline */
  history_tx?: number[];
  /** First seen Unix ms */
  first_seen_unix_ms?: number;
  /** Last seen online/active Unix ms */
  last_seen_unix_ms?: number;
}

export interface DevicesPayload {
  ts_unix_ms: number;
  devices: DeviceInfo[];
}

export interface ClientTrafficLiveEntry {
  mac: string;
  rx_bps: number;
  tx_bps: number;
  total_rx_bytes: number;
  total_tx_bytes: number;
  active_flows: number;
}

export interface ClientTrafficLivePayload {
  ts_unix_ms: number;
  clients: ClientTrafficLiveEntry[];
}

export type ClientHistoryRange = "15m" | "1h" | "6h" | "24h";

export interface ClientHistoryPoint {
  ts: number;
  rx_bps: number;
  tx_bps: number;
}

export interface ClientHistoryResponse {
  mac: string;
  range: ClientHistoryRange;
  total_rx_bytes: number;
  total_tx_bytes: number;
  points: ClientHistoryPoint[];
}

export type ClientDetailTab = "overview" | "activity";

export type SettingsTab = "paired-devices" | "access-points" | "authentication" | "general";

export type ThemePreference = "light" | "dark" | "system";

export type ConnectionAction = "vpn" | "direct" | "local" | string;

export interface ActiveConnection {
  id: string;
  client_mac: string;
  client_ip: string;
  remote_ip: string;
  remote_port: number;
  destination: string;
  protocol: string;
  egress: string;
  action: ConnectionAction;
  state: string;
  rate_bps: number;
  rx_bps: number;
  tx_bps: number;
  total_bytes: number;
  age_secs: number;
  last_active_unix_ms?: number;
}

export type DnsResult = "forwarded" | "cached" | "local" | "blocked" | string;

export interface DnsQueryEvent {
  seq: number;
  ts_unix: number;
  client_mac?: string;
  client_ip: string;
  query_type: string;
  domain: string;
  result: DnsResult;
  answer?: string;
  blocklist?: string;
  rcode: number;
  resolve_ms: number;
}

export interface ClientFlowsResponse {
  mac: string;
  flows: ActiveConnection[];
}

export interface ClientDnsResponse {
  mac: string;
  events: DnsQueryEvent[];
}

export interface AllFlowsResponse {
  flows: ActiveConnection[];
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

export interface AdoptedAgentInfo {
  pubkey: string;
  fingerprint: string;
  hostname?: string;
  agent_version?: string;
  source: "adopted" | "env" | string;
  adopted_at_ms: number;
  last_seen_ms?: number;
  connected: boolean;
}

export interface PendingAgentInfo {
  pubkey: string;
  fingerprint: string;
  hostname?: string;
  agent_version?: string;
  remote_addr?: string;
  first_seen_ms: number;
  last_seen_ms: number;
}

export interface TransportStatus {
  protocol: string;
  encrypted: boolean;
  server_pubkey: string;
  server_fingerprint: string;
  active_agent_pubkey?: string;
  active_agent_fingerprint?: string;
  adopted_agents?: AdoptedAgentInfo[];
  pending_agents?: PendingAgentInfo[];
}

export interface ApRadioInfo {
  ifname: string;
  radio: string;
  band: "2.4g" | "5g" | "6g" | "mesh" | string;
  mode: "ap" | "mesh" | "sta" | string;
  ssid?: string;
  mesh_id?: string;
  bssid?: string;
  network?: string;
  channel?: number;
  frequency_mhz?: number;
  up: boolean;
  client_count: number;
}

export interface AccessPointView {
  id: string;
  name: string;
  location: string;
  url: string;
  username: string;
  uplink_mode: string;
  enabled: boolean;
  created_at: number;
  updated_at: number;
  online: boolean;
  hostname?: string;
  model?: string;
  firmware?: string;
  uptime_secs?: number;
  radios: ApRadioInfo[];
  client_count: number;
  effective_uplink: string;
  detected_uplink?: string;
  last_poll_ts?: number;
  last_error?: string;
}

export interface AccessPointsResponse {
  aps: AccessPointView[];
}

export interface CreateApPayload {
  name: string;
  location: string;
  url: string;
  username: string;
  password: string;
  uplink_mode: string;
  enabled: boolean;
}

export interface UpdateApPayload {
  name: string;
  location: string;
  url: string;
  username: string;
  password?: string;
  uplink_mode: string;
  enabled: boolean;
}

export interface TestApPayload {
  ap_id?: string;
  url: string;
  username: string;
  password?: string;
}

export interface TestApResult {
  ok: boolean;
  hostname?: string;
  model?: string;
  firmware?: string;
  uptime_secs?: number;
  radios: ApRadioInfo[];
  client_count: number;
  error?: string;
}

export interface TopologyGateway {
  hostname: string;
  model: string;
  wan_online: boolean;
  wan_rx_bps: number;
  wan_tx_bps: number;
}

export interface TopologyApNode {
  id: string;
  name: string;
  location: string;
  url: string;
  online: boolean;
  model?: string;
  firmware?: string;
  uplink_mode: string;
  parent_id: string;
  is_mesh_backhaul: boolean;
  mesh_rssi_dbm?: number;
  radios: ApRadioInfo[];
  client_count: number;
  rx_bps: number;
  tx_bps: number;
}

export interface TopologyClientNode {
  mac: string;
  ipv4s: string[];
  hostname?: string;
  vendor?: string;
  iface: string;
  network: string;
  online: boolean;
  rx_bps: number;
  tx_bps: number;
  active_flows: number;
  ap_id?: string;
  ap_name?: string;
  band: "5g" | "2.4g" | "6g" | "wired" | string;
  ssid?: string;
  rssi_dbm?: number;
  phy_rate_mbps?: number;
  device_type: "personal" | "media" | "iot" | "server" | "network" | string;
}

export interface TopologyResponse {
  ts_unix_ms: number;
  gateway: TopologyGateway;
  aps: TopologyApNode[];
  clients: TopologyClientNode[];
}

export type LiveFrame =
  | {
      type: "snapshot";
      agent_connected: boolean;
      hello: HelloPayload | null;
      latest_tick: TickPayload | null;
      devices: DeviceInfo[];
      devices_ts_unix_ms: number | null;
      history: HistoryPoint[];
      transport?: TransportStatus | null;
      aps?: AccessPointView[];
      topology?: TopologyResponse | null;
    }
  | ({ type: "tick" } & TickPayload)
  | ({ type: "devices" } & DevicesPayload)
  | ({ type: "client_traffic" } & ClientTrafficLivePayload)
  | { type: "client_flows"; flows: ActiveConnection[] }
  | { type: "dns_events"; events: DnsQueryEvent[] }
  | {
      type: "agent_status";
      connected: boolean;
      hello: HelloPayload | null;
    }
  | ({ type: "transport_status" } & TransportStatus)
  | { type: "aps"; aps: AccessPointView[] }
  | ({ type: "topology" } & TopologyResponse);


export interface PresenceEvent {
  ts_unix_ms: number;
  mac: string;
  online: boolean;
  hostname: string | null;
  network: string | null;
  ip: string | null;
  online_duration_ms: number | null;
}
