import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent,
  type WheelEvent,
} from "react";
import { Check, Radio, Search, SlidersHorizontal, X } from "lucide-react";
import type { DeviceInfo, TopologyResponse } from "../../types";
import { TopologyCanvasView } from "./TopologyCanvasView";
import { TopologyControls } from "./TopologyControls";
import { TopologyNodeOverlay } from "./TopologyNodeOverlay";
import {
  buildTopologyGraph,
  computeAccessRangeCounts,
  filterTopologyClients,
  spotlightNodePath,
  type TopologyAccessRange,
  type TopologyGroupBy,
} from "./topologyGraph";

interface TopologyViewProps {
  topology: TopologyResponse | null;
  devices: DeviceInfo[];
  paused: boolean;
  onRefreshTopology: () => Promise<void>;
  onSelectDevice: (device: DeviceInfo) => void;
  onOpenApSettings: () => void;
}

export function TopologyView({
  topology,
  devices,
  paused,
  onRefreshTopology,
  onSelectDevice,
  onOpenApSettings,
}: TopologyViewProps) {
  const [query, setQuery] = useState("");
  const [groupBy, setGroupBy] = useState<TopologyGroupBy>("type");
  const [accessRange, setAccessRange] = useState<TopologyAccessRange>("all");
  const [showOnline, setShowOnline] = useState(true);
  const [showOffline, setShowOffline] = useState(false);
  const [onlyActiveTraffic, setOnlyActiveTraffic] = useState(false);
  const [orientation, setOrientation] = useState<"horizontal" | "vertical">("horizontal");
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const didInitCollapseRef = useRef(false);
  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null);
  const [mobileFiltersOpen, setMobileFiltersOpen] = useState(false);

  const viewportRef = useRef<HTMLDivElement>(null);
  const [viewportSize, setViewportSize] = useState({ w: 1000, h: 680 });
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [isDragging, setIsDragging] = useState(false);
  const dragRef = useRef<{ startX: number; startY: number; panX: number; panY: number } | null>(
    null,
  );
  const [fitVersion, setFitVersion] = useState(0);
  const fittedVersionRef = useRef(-1);

  useEffect(() => {
    void onRefreshTopology();
  }, [onRefreshTopology]);

  // Track canvas container dimensions
  useEffect(() => {
    const el = viewportRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const update = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        setViewportSize({ w: rect.width, h: rect.height });
      }
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const narrow = viewportSize.w < 680;
  const allClients = topology?.clients ?? [];
  const allAps = topology?.aps ?? [];

  const onlineTotal = useMemo(
    () => allClients.filter((c) => c.online).length,
    [allClients],
  );
  const offlineTotal = allClients.length - onlineTotal;

  const rangeCounts = useMemo(
    () =>
      computeAccessRangeCounts(allClients, allAps, {
        showOnline,
        showOffline,
        onlyActiveTraffic,
        query,
      }),
    [allClients, allAps, showOnline, showOffline, onlyActiveTraffic, query],
  );

  // If selected AP was removed, reset accessRange to "all"
  useEffect(() => {
    if (accessRange.startsWith("ap:")) {
      const id = accessRange.slice(3);
      if (!allAps.some((a) => a.id === id)) {
        setAccessRange("all");
      }
    }
  }, [accessRange, allAps]);

  const filteredClients = useMemo(
    () =>
      filterTopologyClients(allClients, {
        query,
        accessRange,
        showOnline,
        showOffline,
        onlyActiveTraffic,
      }),
    [allClients, query, accessRange, showOnline, showOffline, onlyActiveTraffic],
  );

  // When a filter or search is active, expand all matching groups so filtered devices are immediately visible.
  const isFilteredView =
    accessRange !== "all" || query.trim().length > 0 || onlyActiveTraffic;

  // On first load of a large network (> 14 online clients), collapse bulky IoT/Wired groups by default
  // so the flow tree fits at crisp ~0.85x-1.0x zoom matching HomeLab OS, while keeping Personal/Media open.
  useEffect(() => {
    if (didInitCollapseRef.current || !topology || topology.clients.length === 0) return;
    didInitCollapseRef.current = true;
    if (onlineTotal <= 14) return;
    const init: Record<string, boolean> = {};
    for (const ap of topology.aps) {
      init[`ap:${ap.id}:type-iot`] = true;
      init[`ap:${ap.id}:iot-24g`] = true;
      init[`ap:${ap.id}:iot-5g`] = true;
    }
    init["gw:type-iot"] = true;
    init["gw:type-server"] = true;
    init["gw:wired-nas"] = true;
    init["gw:wired-prxmx"] = true;
    init["gw:wired-iot"] = true;
    init["gw:wired-lan"] = true;
    setCollapsed(init);
    setFitVersion((v) => v + 1);
  }, [topology, onlineTotal]);

  const effectiveCollapsed = useMemo(
    () => (isFilteredView ? {} : collapsed),
    [isFilteredView, collapsed],
  );

  const graph = useMemo(() => {
    if (!topology) {
      return { nodes: [], edges: [], canvasW: 900, canvasH: 520 };
    }
    return buildTopologyGraph({
      topology,
      filteredClients,
      groupBy,
      accessRange,
      collapsed: effectiveCollapsed,
      orientation,
      narrow,
    });
  }, [topology, filteredClients, groupBy, accessRange, effectiveCollapsed, orientation, narrow]);

  const spot = useMemo(
    () => spotlightNodePath(graph.nodes, graph.edges, hoveredNodeId),
    [graph.nodes, graph.edges, hoveredNodeId],
  );

  const fitToViewport = useCallback(
    (targetW = graph.canvasW, targetH = graph.canvasH) => {
      const vw = viewportSize.w;
      const vh = viewportSize.h;
      if (vw <= 0 || vh <= 0 || targetW <= 0 || targetH <= 0) return;
      const pad = narrow ? 20 : 40;
      const fit = Math.min(1, (vw - pad) / targetW, (vh - pad) / targetH);
      const nextZoom = Math.max(0.28, Math.min(1, Math.floor(fit * 100) / 100));
      const panX = Math.round((vw - targetW * nextZoom) / 2);
      const panY = Math.round((vh - targetH * nextZoom) / 2);
      setZoom(nextZoom);
      setPan({ x: panX, y: panY });
    },
    [graph.canvasW, graph.canvasH, viewportSize.w, viewportSize.h, narrow],
  );

  // Fit cleanly once topology loads and whenever fitVersion is bumped (after graph dimensions settle)
  useEffect(() => {
    if (graph.nodes.length === 0 || viewportSize.w <= 0 || viewportSize.h <= 0) return;
    if (fittedVersionRef.current !== fitVersion) {
      fittedVersionRef.current = fitVersion;
      fitToViewport(graph.canvasW, graph.canvasH);
    }
  }, [graph.nodes.length, graph.canvasW, graph.canvasH, viewportSize.w, viewportSize.h, fitVersion, fitToViewport]);

  const handleOrientationChange = (next: "horizontal" | "vertical") => {
    setOrientation(next);
    setFitVersion((v) => v + 1);
  };

  const handleToggleCollapse = useCallback((key: string) => {
    setCollapsed((prev) => ({ ...prev, [key]: !prev[key] }));
  }, []);

  const handleZoomByButton = useCallback(
    (nextZoom: number) => {
      const cx = viewportSize.w / 2;
      const cy = viewportSize.h / 2;
      setPan((prev) => {
        const scale = nextZoom / zoom;
        return {
          x: Math.round(cx - (cx - prev.x) * scale),
          y: Math.round(cy - (cy - prev.y) * scale),
        };
      });
      setZoom(nextZoom);
    },
    [viewportSize.w, viewportSize.h, zoom],
  );

  // Wheel zoom centered on pointer
  const handleWheel = useCallback(
    (e: WheelEvent<HTMLDivElement>) => {
      e.preventDefault();
      const el = viewportRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const px = e.clientX - rect.left;
      const py = e.clientY - rect.top;
      const factor = e.deltaY < 0 ? 1.08 : 0.92;
      const nextZoom = Math.min(2.2, Math.max(0.25, +(zoom * factor).toFixed(3)));
      if (nextZoom === zoom) return;
      const ratio = nextZoom / zoom;
      setPan((prev) => ({
        x: px - (px - prev.x) * ratio,
        y: py - (py - prev.y) * ratio,
      }));
      setZoom(nextZoom);
    },
    [zoom],
  );

  const handlePointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    const target = e.target as HTMLElement;
    if (target.closest("button")) return;
    setIsDragging(true);
    dragRef.current = {
      startX: e.clientX,
      startY: e.clientY,
      panX: pan.x,
      panY: pan.y,
    };
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const handlePointerMove = (e: PointerEvent<HTMLDivElement>) => {
    if (!dragRef.current) return;
    const dx = e.clientX - dragRef.current.startX;
    const dy = e.clientY - dragRef.current.startY;
    setPan({
      x: dragRef.current.panX + dx,
      y: dragRef.current.panY + dy,
    });
  };

  const handlePointerUp = (e: PointerEvent<HTMLDivElement>) => {
    if (!dragRef.current) return;
    dragRef.current = null;
    setIsDragging(false);
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // ignore
    }
  };

  const handleSelectClientMac = useCallback(
    (mac: string) => {
      const existing = devices.find(
        (d) => d.mac.toLowerCase() === mac.toLowerCase(),
      );
      if (existing) {
        onSelectDevice(existing);
        return;
      }
      const topoClient = allClients.find(
        (c) => c.mac.toLowerCase() === mac.toLowerCase(),
      );
      if (!topoClient) return;
      onSelectDevice({
        mac: topoClient.mac,
        ipv4s: topoClient.ipv4s,
        ipv6s: [],
        hostname: topoClient.hostname,
        vendor: topoClient.vendor,
        iface: topoClient.iface,
        iface_label: topoClient.network,
        status: topoClient.online ? "online" : "stale",
        rx_bps: topoClient.rx_bps,
        tx_bps: topoClient.tx_bps,
        total_rx_bytes: 0,
        total_tx_bytes: 0,
        active_flows: topoClient.active_flows,
      });
    },
    [devices, allClients, onSelectDevice],
  );

  const accessRangeItems = useMemo(() => {
    const items: Array<{ id: TopologyAccessRange; label: string; count: number }> = [
      { id: "all", label: "All clients", count: rangeCounts.all },
      { id: "5g", label: "5 GHz", count: rangeCounts.fiveG },
      { id: "2.4g", label: "2.4 GHz", count: rangeCounts.twoFourG },
      { id: "iot", label: "IoT network", count: rangeCounts.iot },
      { id: "wired", label: "Wired", count: rangeCounts.wired },
    ];
    for (const ap of allAps) {
      items.push({
        id: `ap:${ap.id}`,
        label: ap.name,
        count: rangeCounts.byAp.get(ap.id) ?? 0,
      });
    }
    return items;
  }, [rangeCounts, allAps]);

  const sidebarContent = (
    <div className="flex h-full flex-col gap-5 p-4">
      {/* Search filter */}
      <div className="u5-search">
        <Search size={14} className="shrink-0 text-[var(--u5-ink-3)]" />
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Filter by name / IP"
          aria-label="Filter by name or IP"
        />
        {query && (
          <button
            type="button"
            onClick={() => setQuery("")}
            aria-label="Clear filter"
            className="text-[var(--u5-ink-3)] hover:text-[var(--u5-ink)] cursor-pointer"
          >
            <X size={13} />
          </button>
        )}
      </div>

      {/* Group by */}
      <div className="flex flex-col gap-2">
        <span className="text-[length:var(--u5-fs-xs)] font-medium text-[var(--u5-ink-3)]">
          Group by
        </span>
        <div
          role="group"
          aria-label="Group topology clients by"
          className="u5-capsule-seg w-full [&>button]:flex-1"
        >
          <button
            type="button"
            className={groupBy === "type" ? "on" : ""}
            onClick={() => setGroupBy("type")}
          >
            Device type
          </button>
          <button
            type="button"
            className={groupBy === "link" ? "on" : ""}
            onClick={() => setGroupBy("link")}
          >
            Link band
          </button>
        </div>
      </div>

      {/* Access range */}
      <div className="flex flex-col gap-1">
        <span className="mb-1 text-[length:var(--u5-fs-xs)] font-medium text-[var(--u5-ink-3)]">
          Access range
        </span>
        <div className="flex flex-col gap-0.5">
          {accessRangeItems.map((item) => {
            const active = accessRange === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => {
                  setAccessRange(item.id);
                  setFitVersion((v) => v + 1);
                }}
                className={`flex h-9 w-full items-center justify-between gap-2 rounded-[var(--u5-r-sm)] px-2.5 text-left text-[length:var(--u5-fs-sm)] transition-colors cursor-pointer ${
                  active
                    ? "bg-[var(--u5-selected)] font-medium text-[var(--u5-blue)]"
                    : "text-[var(--u5-ink)] hover:bg-[var(--u5-hover)]"
                }`}
              >
                <span className="truncate">{item.label}</span>
                <span
                  className={`u5-mono shrink-0 text-[length:var(--u5-fs-xs)] ${
                    active ? "text-[var(--u5-blue)]" : "text-[var(--u5-ink-3)]"
                  }`}
                >
                  {item.count}
                </span>
              </button>
            );
          })}
        </div>
      </div>

      {/* Device status */}
      <div className="flex flex-col gap-2">
        <span className="text-[length:var(--u5-fs-xs)] font-medium text-[var(--u5-ink-3)]">
          Device status
        </span>

        <button
          type="button"
          onClick={() => setShowOnline((v) => !v)}
          className="flex items-center justify-between gap-2 py-0.5 text-[length:var(--u5-fs-sm)] text-[var(--u5-ink)] cursor-pointer"
        >
          <span className="flex items-center gap-2.5">
            <span
              className={`grid size-4 place-items-center rounded-full border transition-colors ${
                showOnline
                  ? "border-[var(--u5-blue)] bg-[var(--u5-blue)] text-white"
                  : "border-[var(--u5-border-strong)] bg-transparent"
              }`}
            >
              {showOnline && <Check size={10} strokeWidth={3} />}
            </span>
            <span>
              Online <span className="u5-mono text-[var(--u5-ink-3)]">({onlineTotal})</span>
            </span>
          </span>
          <span className="size-2 rounded-full bg-[var(--u5-ok)]" />
        </button>

        <button
          type="button"
          onClick={() => setShowOffline((v) => !v)}
          className="flex items-center justify-between gap-2 py-0.5 text-[length:var(--u5-fs-sm)] text-[var(--u5-ink-2)] cursor-pointer"
        >
          <span className="flex items-center gap-2.5">
            <span
              className={`grid size-4 place-items-center rounded-full border transition-colors ${
                showOffline
                  ? "border-[var(--u5-blue)] bg-[var(--u5-blue)] text-white"
                  : "border-[var(--u5-border-strong)] bg-transparent"
              }`}
            >
              {showOffline && <Check size={10} strokeWidth={3} />}
            </span>
            <span>
              Offline <span className="u5-mono text-[var(--u5-ink-3)]">({offlineTotal})</span>
            </span>
          </span>
          <span className="size-2 rounded-full bg-[var(--u5-offline)]" />
        </button>

        <button
          type="button"
          onClick={() => setOnlyActiveTraffic((v) => !v)}
          className="flex items-center justify-between gap-2 py-0.5 text-[length:var(--u5-fs-sm)] text-[var(--u5-ink-2)] cursor-pointer"
        >
          <span className="flex items-center gap-2.5">
            <span
              className={`grid size-4 place-items-center rounded-full border transition-colors ${
                onlyActiveTraffic
                  ? "border-[var(--u5-blue)] bg-[var(--u5-blue)] text-white"
                  : "border-[var(--u5-border-strong)] bg-transparent"
              }`}
            >
              {onlyActiveTraffic && <Check size={10} strokeWidth={3} />}
            </span>
            <span>Active traffic only</span>
          </span>
        </button>
      </div>

      {/* Pair AP subtle hint if none configured */}
      {allAps.length === 0 && (
        <button
          type="button"
          onClick={onOpenApSettings}
          className="flex items-center gap-2 rounded-[var(--u5-r-sm)] border border-dashed border-[var(--u5-border-strong)] px-2.5 py-2 text-left text-[length:var(--u5-fs-xs)] text-[var(--u5-ink-2)] hover:border-[var(--u5-blue)] hover:text-[var(--u5-blue)] cursor-pointer transition-colors"
        >
          <Radio size={13} className="shrink-0" />
          <span>Pair OpenWrt APs in Settings to map Wi-Fi bands &amp; mesh</span>
        </button>
      )}

      {/* Particle legend pinned at bottom (exact match to reference screenshot) */}
      <div className="mt-auto flex flex-col gap-2 border-t border-[var(--u5-hairline)] pt-3.5 text-[length:var(--u5-fs-xs)] text-[var(--u5-ink-2)]">
        <div className="flex items-center gap-2">
          <span className="size-2 rounded-full bg-[var(--rate-up)]" />
          <span>Upload particles</span>
        </div>
        <div className="flex items-center gap-2">
          <span className="size-2 rounded-full bg-[var(--rate-down)]" />
          <span>Download particles</span>
        </div>
      </div>
    </div>
  );

  return (
    <div className="relative flex min-h-0 flex-1 flex-col md:flex-row md:overflow-hidden">
      {/* Desktop Left Sidebar (228px, exact HomeLab OS proportion) */}
      <aside className="u5-sticky-rail u5-pane-scroll hidden w-[228px] shrink-0 border-r border-[var(--u5-hairline)] bg-[var(--u5-surface)] md:block">
        {sidebarContent}
      </aside>

      {/* Mobile Compact Filter Header */}
      <div className="flex items-center justify-between gap-2 border-b border-[var(--u5-hairline)] bg-[var(--u5-surface)] px-3 py-2 md:hidden">
        <div className="u5-search flex-1">
          <Search size={14} className="shrink-0 text-[var(--u5-ink-3)]" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Filter by name / IP"
            aria-label="Filter topology clients"
          />
        </div>
        <button
          type="button"
          onClick={() => setMobileFiltersOpen(true)}
          className="u5-btn u5-btn-secondary shrink-0"
        >
          <SlidersHorizontal size={13} />
          <span>Filters</span>
        </button>
      </div>

      {/* Mobile Slide-Over Filter Drawer */}
      {mobileFiltersOpen && (
        <div
          className="u5-drawer-backdrop md:hidden"
          onClick={() => setMobileFiltersOpen(false)}
        >
          <div
            className="u5-drawer !w-[280px] overflow-y-auto"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-[var(--u5-hairline)] px-4 py-3">
              <span className="u5-sec-title">Topology Filters</span>
              <button
                type="button"
                onClick={() => setMobileFiltersOpen(false)}
                className="u5-btn u5-btn-ghost u5-btn-icon"
                aria-label="Close filters"
              >
                <X size={15} />
              </button>
            </div>
            <div className="flex-1 overflow-y-auto">{sidebarContent}</div>
          </div>
        </div>
      )}

      {/* Main Interactive Pan/Zoom Flow Canvas */}
      <div
        ref={viewportRef}
        onWheel={handleWheel}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        className={`relative min-h-[520px] flex-1 select-none overflow-hidden bg-[var(--u5-canvas)] touch-none ${
          isDragging ? "cursor-grabbing" : "cursor-grab"
        }`}
      >
        {!topology ? (
          <div className="flex h-full items-center justify-center text-[length:var(--u5-fs-sm)] text-[var(--u5-ink-3)]">
            Loading network topology…
          </div>
        ) : (
          <div
            style={{
              width: graph.canvasW,
              height: graph.canvasH,
              transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${zoom})`,
              transformOrigin: "0 0",
            }}
            className="relative will-change-transform"
          >
            <TopologyCanvasView
              edges={graph.edges}
              canvasW={graph.canvasW}
              canvasH={graph.canvasH}
              animating={!paused}
              orientation={orientation}
              spotEdges={spot?.edges ?? null}
            />
            <TopologyNodeOverlay
              nodes={graph.nodes}
              collapsed={effectiveCollapsed}
              narrow={narrow}
              orientation={orientation}
              zoom={zoom}
              spot={spot}
              onToggleCollapse={handleToggleCollapse}
              onHoverNode={setHoveredNodeId}
              onSelectClientMac={handleSelectClientMac}
            />
          </div>
        )}

        {/* Floating Bottom-Left Controls (Orientation, Recenter/Fit, +, -) */}
        <div className="absolute bottom-4 left-4 z-20">
          <TopologyControls
            zoom={zoom}
            orientation={orientation}
            onOrientationChange={handleOrientationChange}
            onZoomByButton={handleZoomByButton}
            onFitView={() => fitToViewport(graph.canvasW, graph.canvasH)}
          />
        </div>

        {/* Hover Path Breadcrumb Pill */}
        {spot && spot.chain.length > 1 && (
          <div className="pointer-events-none absolute bottom-4 left-1/2 z-20 hidden -translate-x-1/2 items-center gap-1.5 rounded-full border border-[var(--u5-hairline)] bg-[var(--u5-surface)]/92 px-3.5 py-1 text-[length:var(--u5-fs-xs)] font-medium text-[var(--u5-ink-2)] shadow-xs backdrop-blur-sm sm:flex">
            {spot.chain.join("  →  ")}
          </div>
        )}
      </div>
    </div>
  );
}
