import { friendlyHostname } from "@/lib/format";
import type {
  TopologyApNode,
  TopologyClientNode,
  TopologyResponse,
} from "@/lib/types";
import { inferDeviceKind, type DeviceGlyphKind } from "@/components/hardware-glyph";
import type { TopoEdgeGeometry } from "./flow-tube";

export type TopologyGroupBy = "type" | "link";
export type TopologyAccessRange =
  | "all"
  | "5g"
  | "2.4g"
  | "iot"
  | "wired"
  | `ap:${string}`;

export interface TopoNode {
  id: string;
  x: number;
  y: number;
  title: string;
  subtitle?: string;
  badge?: string;
  badgeColor?: string;
  badgeIcon?: "personal" | "media" | "iot" | "server" | "wired" | "wifi";
  kind: "isp" | "gateway" | "ap" | "mesh" | "group" | "client";
  deviceGlyph?: DeviceGlyphKind;
  rxMbps: number;
  txMbps: number;
  online: boolean;
  clientMac?: string;
  rssiDbm?: number;
  collapsibleKey?: string;
  collapsedCount?: number;
}

export type TopoEdge = TopoEdgeGeometry;

export interface SpotPath {
  nodes: Set<string>;
  edges: Set<string>;
  chain: string[];
}

interface BucketModel {
  key: string;
  label: string;
  color: string;
  icon: NonNullable<TopoNode["badgeIcon"]>;
  clients: TopologyClientNode[];
  rxMbps: number;
  txMbps: number;
}

interface ApTreeBranch {
  ap: TopologyApNode;
  directClients: TopologyClientNode[];
  buckets: BucketModel[];
  children: ApTreeBranch[];
  rxMbps: number;
  txMbps: number;
  totalClientCount: number;
}

export function bytesPerSecToMbps(bytesPerSec: number | undefined): number {
  if (typeof bytesPerSec !== "number" || !Number.isFinite(bytesPerSec) || bytesPerSec <= 0) {
    return 0;
  }
  return (bytesPerSec * 8) / 1_000_000;
}

export function bitsPerSecToMbps(bitsPerSec: number | undefined): number {
  if (typeof bitsPerSec !== "number" || !Number.isFinite(bitsPerSec) || bitsPerSec <= 0) {
    return 0;
  }
  return bitsPerSec / 1_000_000;
}

export function formatMbpsLabel(mbps: number | undefined, compact = false): string {
  const val = typeof mbps === "number" && Number.isFinite(mbps) && mbps > 0 ? mbps : 0;
  if (val <= 0) return compact ? "0b" : " 0 bps";
  if (val >= 1000) {
    const g = val / 1000;
    return compact ? `${g.toFixed(1)}G` : ` ${g.toFixed(2)} Gbps`;
  }
  if (val >= 100) {
    return compact ? `${Math.round(val)}M` : ` ${val.toFixed(0)} Mbps`;
  }
  if (val >= 10) {
    return compact ? `${val.toFixed(1)}M` : ` ${val.toFixed(1)} Mbps`;
  }
  if (val >= 1) {
    return compact ? `${val.toFixed(1)}M` : ` ${val.toFixed(2)} Mbps`;
  }
  const kbps = val * 1000;
  if (kbps >= 1) {
    return compact ? `${Math.round(kbps)}K` : ` ${Math.round(kbps)} Kbps`;
  }
  const bps = Math.round(kbps * 1000);
  return compact ? `${bps}b` : ` ${bps} bps`;
}

export function formatClientLinkSubtitle(c: TopologyClientNode): string {
  if (c.band === "wired" || !c.ap_id) {
    return c.network && c.network.toUpperCase() !== "LAN"
      ? `Wired · ${c.network}`
      : "Wired";
  }
  const bandTag =
    c.band === "5g"
      ? "5G"
      : c.band === "2.4g"
        ? "2.4G"
        : c.band === "6g"
          ? "6G"
          : "Wi-Fi";
  if (c.ssid) {
    return `${c.ssid} (${bandTag})`;
  }
  return `${bandTag} Wi-Fi`;
}

function classifyDeviceTypeBucket(c: TopologyClientNode): {
  key: string;
  label: string;
  color: string;
  icon: NonNullable<TopoNode["badgeIcon"]>;
} {
  switch (c.device_type) {
    case "personal":
      return { key: "type-personal", label: "Personal", color: "var(--u5-blue)", icon: "personal" };
    case "media":
      return { key: "type-media", label: "Media & audio", color: "var(--u5-blue)", icon: "media" };
    case "server":
      return { key: "type-server", label: "Servers & NAS", color: "var(--u5-purple)", icon: "server" };
    case "network":
      return { key: "type-network", label: "Network", color: "var(--u5-cyan)", icon: "wired" };
    default:
      return { key: "type-iot", label: "Smart Home IoT", color: "var(--u5-warn)", icon: "iot" };
  }
}

function classifyLinkBandBucket(c: TopologyClientNode): {
  key: string;
  label: string;
  color: string;
  icon: NonNullable<TopoNode["badgeIcon"]>;
} {
  const netUp = (c.network || "LAN").toUpperCase();
  if (c.band === "wired" || !c.ap_id) {
    if (netUp === "NAS") {
      return { key: "wired-nas", label: "NAS (Wired)", color: "var(--u5-purple)", icon: "server" };
    }
    if (netUp === "PRXMX") {
      return { key: "wired-prxmx", label: "PRXMX (Wired)", color: "var(--u5-cyan)", icon: "server" };
    }
    if (netUp === "IOT") {
      return { key: "wired-iot", label: "IoT (Wired)", color: "var(--u5-warn)", icon: "iot" };
    }
    return { key: "wired-lan", label: "Wired (LAN)", color: "var(--u5-blue)", icon: "wired" };
  }
  if (netUp === "IOT") {
    return {
      key: c.band === "5g" ? "iot-5g" : "iot-24g",
      label: c.ssid ? `${c.ssid} (IoT)` : "IoT Wi-Fi",
      color: "var(--u5-warn)",
      icon: "iot",
    };
  }
  if (c.band === "5g") {
    return {
      key: "band-5g",
      label: c.ssid ? `${c.ssid} (5G)` : "5 GHz Wi-Fi",
      color: "var(--u5-blue)",
      icon: "wifi",
    };
  }
  if (c.band === "6g") {
    return {
      key: "band-6g",
      label: c.ssid ? `${c.ssid} (6G)` : "6 GHz Wi-Fi",
      color: "var(--u5-purple)",
      icon: "wifi",
    };
  }
  return {
    key: "band-24g",
    label: c.ssid ? `${c.ssid} (2.4G)` : "2.4 GHz Wi-Fi",
    color: "var(--u5-ok)",
    icon: "wifi",
  };
}

function buildBuckets(
  clients: TopologyClientNode[],
  groupBy: TopologyGroupBy,
  keyPrefix: string,
): BucketModel[] {
  const map = new Map<string, BucketModel>();
  for (const c of clients) {
    const cls =
      groupBy === "type" ? classifyDeviceTypeBucket(c) : classifyLinkBandBucket(c);
    const fullKey = `${keyPrefix}:${cls.key}`;
    let bucket = map.get(fullKey);
    if (!bucket) {
      bucket = {
        key: fullKey,
        label: cls.label,
        color: cls.color,
        icon: cls.icon,
        clients: [],
        rxMbps: 0,
        txMbps: 0,
      };
      map.set(fullKey, bucket);
    }
    bucket.clients.push(c);
    bucket.rxMbps += bytesPerSecToMbps(c.rx_bps);
    bucket.txMbps += bytesPerSecToMbps(c.tx_bps);
  }

  const order =
    groupBy === "type"
      ? ["type-personal", "type-media", "type-server", "type-network", "type-iot"]
      : ["band-5g", "band-6g", "band-24g", "iot-5g", "iot-24g", "wired-lan", "wired-nas", "wired-prxmx", "wired-iot"];

  return order
    .map((k) => map.get(`${keyPrefix}:${k}`))
    .filter((b): b is BucketModel => Boolean(b && b.clients.length > 0));
}

export interface TopologyFilterOptions {
  query: string;
  accessRange: TopologyAccessRange;
  showOnline: boolean;
  showOffline: boolean;
  onlyActiveTraffic: boolean;
}

export function filterTopologyClients(
  clients: TopologyClientNode[],
  opts: TopologyFilterOptions,
): TopologyClientNode[] {
  const q = opts.query.trim().toLowerCase();
  return clients.filter((c) => {
    if (c.online && !opts.showOnline) return false;
    if (!c.online && !opts.showOffline) return false;
    if (opts.onlyActiveTraffic) {
      const totalMbps = bytesPerSecToMbps(c.rx_bps) + bytesPerSecToMbps(c.tx_bps);
      if (totalMbps < 0.01) return false;
    }

    if (opts.accessRange === "5g" && c.band !== "5g") return false;
    if (opts.accessRange === "2.4g" && c.band !== "2.4g") return false;
    if (opts.accessRange === "iot" && c.network.toUpperCase() !== "IOT") return false;
    if (opts.accessRange === "wired" && (c.band !== "wired" || Boolean(c.ap_id))) return false;
    if (opts.accessRange.startsWith("ap:")) {
      const targetAp = opts.accessRange.slice(3);
      if (c.ap_id !== targetAp) return false;
    }

    if (q) {
      const host = (c.hostname || "").toLowerCase();
      const vendor = (c.vendor || "").toLowerCase();
      const ssid = (c.ssid || "").toLowerCase();
      const apName = (c.ap_name || "").toLowerCase();
      const net = (c.network || "").toLowerCase();
      const ips = c.ipv4s.join(" ").toLowerCase();
      return (
        host.includes(q) ||
        c.mac.toLowerCase().includes(q) ||
        ips.includes(q) ||
        vendor.includes(q) ||
        ssid.includes(q) ||
        apName.includes(q) ||
        net.includes(q)
      );
    }
    return true;
  });
}

export function computeAccessRangeCounts(
  clients: TopologyClientNode[],
  aps: TopologyApNode[],
  opts: { showOnline: boolean; showOffline: boolean; onlyActiveTraffic: boolean; query: string },
) {
  // Base-filtered clients ignoring accessRange so sidebar counts reflect status + search filter
  const base = filterTopologyClients(clients, { ...opts, accessRange: "all" });
  const byAp = new Map<string, number>();
  for (const ap of aps) byAp.set(ap.id, 0);

  let fiveG = 0;
  let twoFourG = 0;
  let iot = 0;
  let wired = 0;
  for (const c of base) {
    if (c.band === "5g") fiveG++;
    if (c.band === "2.4g") twoFourG++;
    if (c.network.toUpperCase() === "IOT") iot++;
    if (c.band === "wired" && !c.ap_id) wired++;
    if (c.ap_id && byAp.has(c.ap_id)) {
      byAp.set(c.ap_id, (byAp.get(c.ap_id) ?? 0) + 1);
    }
  }

  return {
    all: base.length,
    fiveG,
    twoFourG,
    iot,
    wired,
    byAp,
  };
}

function centerOf(anchors: number[]): number {
  const middle = Math.round((Math.min(...anchors) + Math.max(...anchors)) / 2);
  return anchors.find((p) => Math.abs(p - middle) <= 16) ?? middle;
}

function buildApTree(
  aps: TopologyApNode[],
  filteredClients: TopologyClientNode[],
  groupBy: TopologyGroupBy,
  accessRange: TopologyAccessRange,
): { rootAps: ApTreeBranch[]; wiredDirect: TopologyClientNode[] } {
  const apIds = new Set(aps.map((a) => a.id));
  const clientsByAp = new Map<string, TopologyClientNode[]>();
  const wiredDirect: TopologyClientNode[] = [];

  for (const c of filteredClients) {
    if (c.ap_id && apIds.has(c.ap_id)) {
      const list = clientsByAp.get(c.ap_id) ?? [];
      list.push(c);
      clientsByAp.set(c.ap_id, list);
    } else {
      wiredDirect.push(c);
    }
  }

  const childrenMap = new Map<string, TopologyApNode[]>();
  const roots: TopologyApNode[] = [];
  for (const ap of aps) {
    if (ap.parent_id.startsWith("ap:")) {
      const pid = ap.parent_id.slice(3);
      if (apIds.has(pid) && pid !== ap.id) {
        const list = childrenMap.get(pid) ?? [];
        list.push(ap);
        childrenMap.set(pid, list);
        continue;
      }
    }
    roots.push(ap);
  }

  const visited = new Set<string>();
  const buildBranch = (ap: TopologyApNode): ApTreeBranch | null => {
    if (visited.has(ap.id)) return null;
    visited.add(ap.id);
    const directClients = clientsByAp.get(ap.id) ?? [];
    const buckets = buildBuckets(directClients, groupBy, `ap:${ap.id}`);
    const childBranches = (childrenMap.get(ap.id) ?? [])
      .map(buildBranch)
      .filter((b): b is ApTreeBranch => b !== null);

    const directRx = directClients.reduce((sum, c) => sum + bytesPerSecToMbps(c.rx_bps), 0);
    const directTx = directClients.reduce((sum, c) => sum + bytesPerSecToMbps(c.tx_bps), 0);
    const childRx = childBranches.reduce((sum, b) => sum + b.rxMbps, 0);
    const childTx = childBranches.reduce((sum, b) => sum + b.txMbps, 0);
    const totalClientCount =
      directClients.length + childBranches.reduce((sum, b) => sum + b.totalClientCount, 0);

    // When filtering to a specific subset (5G, 2.4G, Wired, or specific AP), hide AP branches with zero matching descendants
    const isFiltered = accessRange !== "all";
    if (isFiltered && totalClientCount === 0) {
      return null;
    }

    return {
      ap,
      directClients,
      buckets,
      children: childBranches,
      rxMbps: directRx + childRx,
      txMbps: directTx + childTx,
      totalClientCount,
    };
  };

  const rootAps = roots
    .map(buildBranch)
    .filter((b): b is ApTreeBranch => b !== null);

  return { rootAps, wiredDirect };
}

function maxApTreeDepth(branches: ApTreeBranch[]): number {
  if (branches.length === 0) return 0;
  let max = 1;
  for (const b of branches) {
    max = Math.max(max, 1 + maxApTreeDepth(b.children));
  }
  return max;
}

export interface BuildTopologyGraphInput {
  topology: TopologyResponse;
  filteredClients: TopologyClientNode[];
  groupBy: TopologyGroupBy;
  accessRange: TopologyAccessRange;
  collapsed: Record<string, boolean>;
  orientation: "horizontal" | "vertical";
  narrow: boolean;
}

export function buildTopologyGraph(input: BuildTopologyGraphInput): {
  nodes: TopoNode[];
  edges: TopoEdge[];
  canvasW: number;
  canvasH: number;
} {
  const { topology, filteredClients, groupBy, accessRange, collapsed, orientation, narrow } = input;
  const isVert = orientation === "vertical";

  const { rootAps, wiredDirect } = buildApTree(
    topology.aps,
    filteredClients,
    groupBy,
    accessRange,
  );

  // Wired / Gateway-direct buckets (graceful degradation when no APs configured, or wired LAN/NAS/PRXMX branch)
  const wiredBuckets = buildBuckets(wiredDirect, groupBy, "gw");

  const apDepthLevels = collapsed.gateway ? 0 : maxApTreeDepth(rootAps);

  const pitch = isVert ? 136 : narrow ? 84 : 88;
  const bucketGap = isVert ? 36 : narrow ? 14 : 20;
  const apGap = isVert ? 48 : narrow ? 20 : 28;
  const startCursor = isVert ? 80 : 54;

  let cursor = startCursor;
  const rootAnchors: number[] = [];

  interface BucketPlacement {
    bucket: BucketModel;
    center: number;
    leafPositions: number[];
    visibleClients: TopologyClientNode[];
  }

  interface ApPlacement {
    branch: ApTreeBranch;
    depthIndex: number; // 0 = direct under gateway, 1 = mesh child, etc.
    parentId: string;
    center: number;
    bucketPlacements: BucketPlacement[];
    childPlacements: ApPlacement[];
  }

  const wiredPlacements: BucketPlacement[] = [];
  const apPlacements: ApPlacement[] = [];

  const placeBucket = (bucket: BucketModel): BucketPlacement => {
    const visible = collapsed[bucket.key] ? [] : bucket.clients;
    const blockSpan = (Math.max(1, visible.length) - 1) * pitch;
    const center = cursor + blockSpan / 2;
    const leafPositions = visible.map((_, i) => cursor + i * pitch);
    cursor += blockSpan + pitch + bucketGap;
    return { bucket, center, leafPositions, visibleClients: visible };
  };

  const placeApBranch = (
    branch: ApTreeBranch,
    parentId: string,
    depthIndex: number,
  ): ApPlacement => {
    const start = cursor;
    const childAnchors: number[] = [];
    const bucketPlacements: BucketPlacement[] = [];
    const childPlacements: ApPlacement[] = [];

    if (!collapsed[branch.ap.id]) {
      for (const b of branch.buckets) {
        const bp = placeBucket(b);
        bucketPlacements.push(bp);
        childAnchors.push(bp.center);
      }
      for (const child of branch.children) {
        const cp = placeApBranch(child, branch.ap.id, depthIndex + 1);
        childPlacements.push(cp);
        childAnchors.push(cp.center);
      }
    }

    if (childAnchors.length === 0) {
      cursor += pitch + bucketGap;
    }
    const center = childAnchors.length > 0 ? centerOf(childAnchors) : start;
    cursor += Math.max(0, apGap - bucketGap);

    return {
      branch,
      depthIndex,
      parentId,
      center,
      bucketPlacements,
      childPlacements,
    };
  };

  if (!collapsed.gateway) {
    // Place paired APs first (matching screenshot where APs lead the main tree), then Wired/VLAN branches below
    for (const apBranch of rootAps) {
      const p = placeApBranch(apBranch, "gateway", 0);
      apPlacements.push(p);
      rootAnchors.push(p.center);
    }
    for (const wb of wiredBuckets) {
      const bp = placeBucket(wb);
      wiredPlacements.push(bp);
      rootAnchors.push(bp.center);
    }
  }

  // Compute depth coordinates along the main axis
  const ispDepth = isVert ? 60 : 96;
  const gwDepth = isVert ? 204 : 300;
  const apStep = isVert ? 168 : 228;
  const firstApDepth = gwDepth + (isVert ? 172 : 244);
  const groupDepth =
    apDepthLevels > 0
      ? firstApDepth + apDepthLevels * apStep
      : gwDepth + (isVert ? 182 : 275);
  const leafDepth = groupDepth + (isVert ? 180 : 278);

  const spreadTotal = Math.max(isVert ? 780 : 460, Math.round(cursor + 56));
  const rootSpread =
    collapsed.gateway || rootAnchors.length === 0
      ? spreadTotal / 2
      : centerOf(rootAnchors);

  const pt = (depth: number, spread: number) =>
    isVert ? { x: spread, y: depth } : { x: depth, y: spread };

  const outNodes: TopoNode[] = [];
  const outEdges: TopoEdge[] = [];

  const pushEdge = (
    id: string,
    from: TopoNode,
    to: TopoNode,
    fromOff: number,
    toOff: number,
    rxMbps: number,
    txMbps: number,
    isWirelessMesh = false,
  ) => {
    outEdges.push({
      id,
      from: from.id,
      to: to.id,
      x1: isVert ? from.x : from.x + fromOff,
      y1: isVert ? from.y + fromOff : from.y - 14,
      x2: isVert ? to.x : to.x - toOff,
      y2: isVert ? to.y - toOff : to.y - 14,
      rxMbps,
      txMbps,
      isWirelessMesh,
    });
  };

  const wanRxMbps = bitsPerSecToMbps(topology.gateway.wan_rx_bps);
  const wanTxMbps = bitsPerSecToMbps(topology.gateway.wan_tx_bps);

  const ispNode: TopoNode = {
    id: "isp",
    ...pt(ispDepth, rootSpread),
    title: "Internet (WAN)",
    kind: "isp",
    rxMbps: wanRxMbps,
    txMbps: wanTxMbps,
    online: topology.gateway.wan_online,
  };

  const gwTitle =
    friendlyHostname(topology.gateway.hostname) !== "Unknown host"
      ? friendlyHostname(topology.gateway.hostname)
      : "OPNsense";
  const gwNode: TopoNode = {
    id: "gateway",
    ...pt(gwDepth, rootSpread),
    title: gwTitle,
    kind: "gateway",
    rxMbps: wanRxMbps,
    txMbps: wanTxMbps,
    online: true,
    collapsibleKey: "gateway",
    collapsedCount: filteredClients.length,
  };

  outNodes.push(ispNode, gwNode);
  pushEdge(
    "e-isp-gw",
    ispNode,
    gwNode,
    isVert ? 34 : 30,
    isVert ? 34 : 46,
    wanRxMbps,
    wanTxMbps,
  );

  const gwOut = isVert ? 54 : 52;
  const apIn = isVert ? 36 : 28;
  const apOut = isVert ? 54 : 34;
  const grpIn = isVert ? 26 : 84;
  const grpOut = isVert ? 38 : 84;
  const leafIn = isVert ? 34 : 34;

  const emitBucketAndLeaves = (
    parentNode: TopoNode,
    parentOut: number,
    bp: BucketPlacement,
    online: boolean,
  ) => {
    const grpPos = pt(groupDepth, bp.center);
    const grpNode: TopoNode = {
      id: `grp-${bp.bucket.key}`,
      ...grpPos,
      title: bp.bucket.label,
      badge: bp.bucket.label,
      badgeColor: bp.bucket.color,
      badgeIcon: bp.bucket.icon,
      kind: "group",
      rxMbps: bp.bucket.rxMbps,
      txMbps: bp.bucket.txMbps,
      online,
      collapsibleKey: bp.bucket.key,
      collapsedCount: bp.bucket.clients.length,
    };
    outNodes.push(grpNode);
    pushEdge(
      `e-${parentNode.id}-${grpNode.id}`,
      parentNode,
      grpNode,
      parentOut,
      grpIn,
      bp.bucket.rxMbps,
      bp.bucket.txMbps,
    );

    bp.visibleClients.forEach((client, idx) => {
      const cPos = pt(leafDepth, bp.leafPositions[idx]);
      const cRx = bytesPerSecToMbps(client.rx_bps);
      const cTx = bytesPerSecToMbps(client.tx_bps);
      const leafNode: TopoNode = {
        id: `client-${client.mac}`,
        ...cPos,
        title:
          client.hostname && friendlyHostname(client.hostname) !== "Unknown host"
            ? friendlyHostname(client.hostname)
            : client.ipv4s[0] || client.mac,
        subtitle: formatClientLinkSubtitle(client),
        kind: "client",
        deviceGlyph: inferDeviceKind({
          hostname: client.hostname,
          vendor: client.vendor,
          iface_label: client.network,
        }),
        rxMbps: cRx,
        txMbps: cTx,
        online: client.online,
        clientMac: client.mac,
        rssiDbm: client.rssi_dbm,
      };
      outNodes.push(leafNode);
      pushEdge(
        `e-${grpNode.id}-${leafNode.id}`,
        grpNode,
        leafNode,
        grpOut,
        leafIn,
        cRx,
        cTx,
      );
    });
  };

  const emitApRecursive = (parentNode: TopoNode, parentOut: number, apP: ApPlacement) => {
    const depth = firstApDepth + apP.depthIndex * apStep;
    const apPos = pt(depth, apP.center);
    const subtitleParts: string[] = [];
    if (apP.branch.ap.location) subtitleParts.push(apP.branch.ap.location);
    if (apP.branch.ap.is_mesh_backhaul) {
      subtitleParts.push(
        apP.branch.ap.mesh_rssi_dbm != null
          ? `Mesh ${apP.branch.ap.mesh_rssi_dbm} dBm`
          : "Mesh",
      );
    }

    const apNode: TopoNode = {
      id: apP.branch.ap.id,
      ...apPos,
      title: apP.branch.ap.name,
      subtitle: subtitleParts.join(" · ") || undefined,
      kind: apP.branch.ap.is_mesh_backhaul ? "mesh" : "ap",
      rxMbps: apP.branch.rxMbps,
      txMbps: apP.branch.txMbps,
      online: apP.branch.ap.online,
      collapsibleKey: apP.branch.ap.id,
      collapsedCount: apP.branch.totalClientCount,
    };
    outNodes.push(apNode);
    pushEdge(
      `e-${parentNode.id}-${apNode.id}`,
      parentNode,
      apNode,
      parentOut,
      apIn,
      apP.branch.rxMbps,
      apP.branch.txMbps,
      apP.branch.ap.is_mesh_backhaul,
    );

    for (const bp of apP.bucketPlacements) {
      emitBucketAndLeaves(apNode, apOut, bp, apP.branch.ap.online);
    }
    for (const childP of apP.childPlacements) {
      emitApRecursive(apNode, apOut, childP);
    }
  };

  if (!collapsed.gateway) {
    for (const apP of apPlacements) {
      emitApRecursive(gwNode, gwOut, apP);
    }
    for (const bp of wiredPlacements) {
      emitBucketAndLeaves(gwNode, gwOut, bp, true);
    }
  }

  const maxDepthCoord = outNodes.reduce(
    (m, n) => Math.max(m, isVert ? n.y : n.x),
    isVert ? gwNode.y : gwNode.x,
  );

  const canvasW = isVert ? spreadTotal : Math.max(760, Math.round(maxDepthCoord + 150));
  const canvasH = isVert ? Math.max(520, Math.round(maxDepthCoord + 120)) : spreadTotal;

  return { nodes: outNodes, edges: outEdges, canvasW, canvasH };
}

/** Finds the path from a hovered/selected node back to Internet (WAN) for highlighting. */
export function spotlightNodePath(
  nodes: TopoNode[],
  edges: TopoEdge[],
  targetNodeId: string | null,
): SpotPath | null {
  if (!targetNodeId) return null;
  const target = nodes.find((n) => n.id === targetNodeId);
  const root = nodes.find((n) => n.kind === "isp") ?? nodes.find((n) => n.kind === "gateway");
  if (!target || !root) return null;

  const links = new Map<string, Array<{ to: string; edge: string }>>();
  for (const e of edges) {
    (links.get(e.from) ?? links.set(e.from, []).get(e.from)!).push({ to: e.to, edge: e.id });
    (links.get(e.to) ?? links.set(e.to, []).get(e.to)!).push({ to: e.from, edge: e.id });
  }

  const came = new Map<string, { from: string; edge: string }>();
  const queue = [target.id];
  const seen = new Set(queue);
  while (queue.length > 0) {
    const cur = queue.shift()!;
    if (cur === root.id) break;
    for (const l of links.get(cur) ?? []) {
      if (seen.has(l.to)) continue;
      seen.add(l.to);
      came.set(l.to, { from: cur, edge: l.edge });
      queue.push(l.to);
    }
  }
  if (target.id !== root.id && !came.has(root.id)) return null;

  const byId = new Map(nodes.map((n) => [n.id, n]));
  const path: SpotPath = { nodes: new Set([root.id]), edges: new Set(), chain: [] };
  for (let cur = root.id; ; ) {
    const title = byId.get(cur)?.title;
    if (title) path.chain.push(title);
    const step = came.get(cur);
    if (!step) break;
    path.edges.add(step.edge);
    path.nodes.add(step.from);
    cur = step.from;
  }
  return path;
}
