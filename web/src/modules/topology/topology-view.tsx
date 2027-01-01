import { paneScrollbar } from "@/lib/scroll-styles";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent,
  type WheelEvent,
} from "react";
import { Radio, Search, SlidersHorizontal, X } from "@/components/ui/icons";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Skeleton } from "@/components/ui/skeleton";
import { Input } from "@/components/ui/input";
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { cn } from "@/lib/utils";
import type { DeviceInfo, TopologyResponse } from "@/lib/types";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { TopologyCanvasView } from "./topology-canvas-view";
import { TopologyControls } from "./topology-controls";
import { TopologyNodeOverlay } from "./topology-node-overlay";
import {
  buildTopologyGraph,
  computeAccessRangeCounts,
  filterTopologyClients,
  spotlightNodePath,
  type TopologyAccessRange,
  type TopologyGroupBy,
} from "./topology-graph";

interface TopologyViewProps {
  topology: TopologyResponse | null;
  devices: DeviceInfo[];
  paused: boolean;
  onRefreshTopology: () => Promise<void>;
  onSelectDevice: (device: DeviceInfo) => void;
  onOpenApSettings: () => void;
}

const GROUP_OPTIONS: ReadonlyArray<{ id: TopologyGroupBy; label: string }> = [
  { id: "type", label: "Device type" },
  { id: "link", label: "Link band" },
];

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

  const isFilteredView =
    accessRange !== "all" || query.trim().length > 0 || onlyActiveTraffic;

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
      <div className="relative flex items-center">
        <Search size={14} className="pointer-events-none absolute left-2.5 text-ink-3" />
        <Input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Filter by name / IP"
          aria-label="Filter by name or IP"
          className="h-[var(--o5-ctrl-h)] rounded-[var(--o5-r-ctrl)] border-[var(--o5-ctrl-line)] bg-pill-track pr-7 pl-8 text-[12px] focus-visible:bg-surface dark:bg-pill-track"
        />
        {query && (
          <button
            type="button"
            onClick={() => setQuery("")}
            aria-label="Clear filter"
            className="absolute right-2 cursor-pointer text-ink-3 hover:text-ink"
          >
            <X size={13} />
          </button>
        )}
      </div>

      {/* Group by (Base UI Tabs) */}
      <div className="flex flex-col gap-2">
        <span className="text-[11px] font-medium text-ink-3">Group by</span>
        <SegmentedControl
          ariaLabel="Group topology clients by"
          value={groupBy}
          onChange={setGroupBy}
          options={GROUP_OPTIONS}
          className="w-full"
        />
      </div>

      {/* Access range */}
      <div className="flex flex-col gap-1">
        <span className="mb-1 text-[11px] font-medium text-ink-3">Access range</span>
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
                className={cn(
                  "flex h-9 w-full cursor-pointer items-center justify-between gap-2 rounded-md px-2.5 text-left text-[12px] transition-colors",
                  active
                    ? "bg-selected font-medium text-blue"
                    : "text-ink hover:bg-hover",
                )}
              >
                <span className="truncate">{item.label}</span>
                <span
                  className={cn(
                    "shrink-0 text-[11px] tabular-nums",
                    active ? "text-blue" : "text-ink-3",
                  )}
                >
                  {item.count}
                </span>
              </button>
            );
          })}
        </div>
      </div>

      {/* Device status (Base UI Checkboxes) */}
      <div className="flex flex-col gap-2.5">
        <span className="text-[11px] font-medium text-ink-3">Device status</span>

        <label className="flex cursor-pointer items-center justify-between gap-2 text-[12px] text-ink">
          <span className="flex items-center gap-2.5">
            <Checkbox
              checked={showOnline}
              onCheckedChange={(checked) => setShowOnline(Boolean(checked))}
              className="rounded-full"
            />
            <span>
              Online <span className="text-ink-3 tabular-nums">({onlineTotal})</span>
            </span>
          </span>
          <span className="size-2 rounded-full bg-ok" />
        </label>

        <label className="flex cursor-pointer items-center justify-between gap-2 text-[12px] text-ink-2">
          <span className="flex items-center gap-2.5">
            <Checkbox
              checked={showOffline}
              onCheckedChange={(checked) => setShowOffline(Boolean(checked))}
              className="rounded-full"
            />
            <span>
              Offline <span className="text-ink-3 tabular-nums">({offlineTotal})</span>
            </span>
          </span>
          <span className="size-2 rounded-full bg-offline" />
        </label>

        <label className="flex cursor-pointer items-center justify-between gap-2 text-[12px] text-ink-2">
          <span className="flex items-center gap-2.5">
            <Checkbox
              checked={onlyActiveTraffic}
              onCheckedChange={(checked) => setOnlyActiveTraffic(Boolean(checked))}
              className="rounded-full"
            />
            <span>Active traffic only</span>
          </span>
        </label>
      </div>

      {/* Pair AP subtle hint if none configured */}
      {allAps.length === 0 && (
        <button
          type="button"
          onClick={onOpenApSettings}
          className="flex cursor-pointer items-center gap-2 rounded-md border border-dashed border-border-strong px-2.5 py-2 text-left text-[11px] text-ink-2 transition-colors hover:border-blue hover:text-blue"
        >
          <Radio size={13} className="shrink-0" />
          <span>Pair OpenWrt APs in Settings to map Wi-Fi bands &amp; mesh</span>
        </button>
      )}

      {/* Particle legend */}
      <div className="mt-auto flex flex-col gap-2 border-t border-hairline pt-3.5 text-[11px] text-ink-2">
        <div className="flex items-center gap-2">
          <span className="size-2 rounded-full bg-rate-up" />
          <span className="text-rate-up">Upload particles</span>
        </div>
        <div className="flex items-center gap-2">
          <span className="size-2 rounded-full bg-rate-down" />
          <span className="text-rate-down">Download particles</span>
        </div>
      </div>
    </div>
  );

  return (
    <div className="relative flex min-h-0 flex-1 flex-col md:flex-row md:overflow-hidden">
      {/* Desktop Left Sidebar (228px) */}
      <aside data-scroll-pane className={`${paneScrollbar} h-full min-h-0 overflow-y-auto overscroll-y-contain hidden w-[228px] shrink-0 border-r border-hairline bg-surface md:block`}>
        {sidebarContent}
      </aside>

      {/* Mobile Compact Filter Header */}
      <div className="flex items-center justify-between gap-2 border-b border-hairline bg-surface px-3 py-2 md:hidden">
        <div className="relative flex flex-1 items-center">
          <Search size={14} className="pointer-events-none absolute left-2.5 text-ink-3" />
          <Input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Filter by name / IP"
            aria-label="Filter topology clients"
            className="h-[var(--o5-ctrl-h)] rounded-[var(--o5-r-ctrl)] border-[var(--o5-ctrl-line)] bg-pill-track pl-8 text-[12px] dark:bg-pill-track"
          />
        </div>
        <Button
          type="button"
          variant="outline"
          onClick={() => setMobileFiltersOpen(true)}
          className="h-[var(--o5-ctrl-h)] shrink-0 border-border bg-surface text-ink"
        >
          <SlidersHorizontal className="size-3.5" />
          <span>Filters</span>
        </Button>
      </div>

      {/* Mobile Filter Sheet (Base UI Sheet) */}
      <Sheet open={mobileFiltersOpen} onOpenChange={setMobileFiltersOpen}>
        <SheetContent
          side="right"
          className="w-[290px] bg-canvas p-0 text-ink sm:max-w-[290px]"
        >
          <SheetHeader className="border-b border-hairline px-4 py-3">
            <SheetTitle className="text-[13px] font-semibold">
              Topology Filters
            </SheetTitle>
          </SheetHeader>
          <div className="flex-1 overflow-y-auto">{sidebarContent}</div>
        </SheetContent>
      </Sheet>

      {/* Main Interactive Pan/Zoom Flow Canvas */}
      <div
        ref={viewportRef}
        onWheel={handleWheel}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        className={cn(
          "relative min-h-[520px] flex-1 touch-none overflow-hidden bg-canvas select-none",
          isDragging ? "cursor-grabbing" : "cursor-grab",
        )}
      >
        {!topology ? (
          <div role="status" className="flex h-full flex-col items-center justify-center gap-3 text-[12px] text-ink-3">
            <Skeleton aria-hidden="true" className="h-10 w-36" />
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

        {/* Floating Bottom-Left Controls */}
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
          <div className="pointer-events-none absolute bottom-4 left-1/2 z-20 hidden -translate-x-1/2 items-center gap-1.5 rounded-full border border-hairline bg-surface/92 px-3.5 py-1 text-[11px] font-medium text-ink-2 shadow-xs backdrop-blur-sm sm:flex">
            {spot.chain.join("  →  ")}
          </div>
        )}
      </div>
    </div>
  );
}
