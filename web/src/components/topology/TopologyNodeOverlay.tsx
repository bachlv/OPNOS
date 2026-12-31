import React from "react";
import {
  Cable,
  Globe,
  Home,
  Laptop,
  Minus,
  Plus,
  Server,
  Tv,
  Wifi,
} from "lucide-react";
import { HardwareGlyph } from "../HardwareGlyph";
import { formatMbpsLabel, type SpotPath, type TopoNode } from "./topologyGraph";

function WanGlobeGlyph({ online }: { online: boolean }) {
  return (
    <div
      className={`flex h-10 w-10 items-center justify-center rounded-full border shadow-xs ${
        online
          ? "border-[var(--u5-border-strong)] bg-[var(--u5-surface)] text-[var(--u5-ink)]"
          : "border-[var(--u5-bad)]/40 bg-[var(--u5-bad-soft)] text-[var(--u5-bad)]"
      }`}
    >
      <Globe size={20} strokeWidth={1.7} />
    </div>
  );
}

function OpnsenseGatewayGlyph() {
  return (
    <svg
      viewBox="0 0 76 46"
      className="h-11 w-[74px] drop-shadow-[0_4px_10px_rgba(0,0,0,0.32)]"
      aria-hidden="true"
    >
      <defs>
        <linearGradient id="topoGwTop" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stopColor="#353942" />
          <stop offset="100%" stopColor="#1b1e24" />
        </linearGradient>
        <linearGradient id="topoGwFront" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#20232a" />
          <stop offset="100%" stopColor="#111318" />
        </linearGradient>
      </defs>
      {/* Top finned heatsink lid */}
      <path d="M12 6 H64 L72 19 H4 Z" fill="url(#topoGwTop)" stroke="#4b5160" strokeWidth="0.9" />
      {[18, 25, 32, 39, 46, 53, 60].map((x) => (
        <line
          key={x}
          x1={x}
          y1="8"
          x2={x + (x - 38) * 0.14}
          y2="17"
          stroke="#0f1116"
          strokeWidth="1.8"
          strokeLinecap="round"
        />
      ))}
      {/* Front aluminum bezel */}
      <rect x="4" y="19" width="68" height="20" rx="3" fill="url(#topoGwFront)" stroke="#3e4452" strokeWidth="0.9" />
      {/* 4x RJ45 ports */}
      {[12, 23, 34, 45].map((x, idx) => (
        <g key={x}>
          <rect x={x} y="24" width="8.5" height="9" rx="1.2" fill="#090b0f" stroke="#475569" strokeWidth="0.7" />
          <circle cx={x + 2} cy="25.8" r="0.9" fill={idx === 0 ? "#3b8bff" : "#22c55e"} />
          <circle cx={x + 6.5} cy="25.8" r="0.9" fill="#f59e0b" opacity="0.75" />
        </g>
      ))}
      {/* Status LEDs */}
      <circle cx="60" cy="28.5" r="1.5" fill="#22c55e" />
      <circle cx="65" cy="28.5" r="1.5" fill="#3b8bff" />
    </svg>
  );
}

function AccessPointTowerGlyph({ isMesh, online }: { isMesh: boolean; online: boolean }) {
  return (
    <svg
      viewBox="0 0 44 48"
      className={`h-11 w-10 drop-shadow-[0_4px_8px_rgba(0,0,0,0.28)] ${online ? "" : "opacity-50 grayscale"}`}
      aria-hidden="true"
    >
      <defs>
        <linearGradient id="topoApBody" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stopColor="#3c424f" />
          <stop offset="55%" stopColor="#232730" />
          <stop offset="100%" stopColor="#14171e" />
        </linearGradient>
      </defs>
      {/* Sleek cylinder/tower router body */}
      <rect
        x="11"
        y="7"
        width="22"
        height="34"
        rx="4.5"
        fill="url(#topoApBody)"
        stroke="#525a6a"
        strokeWidth="0.9"
      />
      {/* Top chamfer highlight */}
      <ellipse cx="22" cy="9.5" rx="9" ry="2.2" fill="#4b5364" opacity="0.55" />
      {/* Subtle vertical front vent groove */}
      <line x1="22" y1="15" x2="22" y2="33" stroke="#0f1116" strokeWidth="1.2" opacity="0.65" />
      {/* LED ring / indicator */}
      <circle
        cx="22"
        cy="36.5"
        r="1.7"
        fill={!online ? "#ef4444" : isMesh ? "#22d3ee" : "#22c55e"}
      />
    </svg>
  );
}

function GroupPillNode({
  badge,
  badgeColor,
  badgeIcon,
  count,
  narrow,
}: {
  badge?: string;
  badgeColor?: string;
  badgeIcon?: TopoNode["badgeIcon"];
  count?: number;
  narrow: boolean;
}) {
  const col = badgeColor || "var(--u5-blue)";
  const renderIcon = () => {
    switch (badgeIcon) {
      case "personal":
        return <Laptop size={12} strokeWidth={2.2} />;
      case "media":
        return <Tv size={12} strokeWidth={2.2} />;
      case "iot":
        return <Home size={12} strokeWidth={2.2} />;
      case "server":
        return <Server size={12} strokeWidth={2.2} />;
      case "wired":
        return <Cable size={12} strokeWidth={2.2} />;
      default:
        return <Wifi size={12} strokeWidth={2.3} />;
    }
  };

  return (
    <div
      className={`flex h-10 ${narrow ? "w-[126px]" : "w-[168px]"} items-center justify-between gap-1.5 rounded-[var(--u5-r-panel)] border bg-[var(--u5-surface)] px-2.5 shadow-xs transition-colors`}
      style={{ borderColor: `color-mix(in srgb, ${col} 30%, var(--u5-border))` }}
    >
      <div className="flex min-w-0 items-center gap-1.5">
        <span
          className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-white"
          style={{ backgroundColor: col }}
        >
          {renderIcon()}
        </span>
        <span className="truncate whitespace-nowrap text-[length:var(--u5-fs-xs)] font-semibold text-[var(--u5-ink)]">
          {badge}
        </span>
      </div>
      {typeof count === "number" && (
        <span className="u5-mono shrink-0 rounded-full bg-[var(--u5-subtle)] px-1.5 py-0.5 text-[length:var(--u5-fs-xs)] font-semibold text-[var(--u5-ink-2)]">
          {count}
        </span>
      )}
    </div>
  );
}

export function TopologyNodeOverlay({
  nodes,
  collapsed,
  narrow,
  orientation,
  zoom,
  spot,
  onToggleCollapse,
  onHoverNode,
  onSelectClientMac,
}: {
  nodes: TopoNode[];
  collapsed: Record<string, boolean>;
  narrow: boolean;
  orientation: "horizontal" | "vertical";
  zoom: number;
  spot: SpotPath | null;
  onToggleCollapse: (key: string) => void;
  onHoverNode: (nodeId: string | null) => void;
  onSelectClientMac: (mac: string) => void;
}) {
  return (
    <>
      {nodes.map((node) => {
        const isGroup = node.kind === "group";
        const isClient = node.kind === "client" && Boolean(node.clientMac);
        const clickable = isClient || Boolean(node.collapsibleKey);
        const isIdle = node.rxMbps + node.txMbps <= 0.00008;
        const isCollapsed = node.collapsibleKey
          ? Boolean(collapsed[node.collapsibleKey])
          : false;

        const junctionOffsetX =
          node.kind === "gateway" ? 50 : isGroup ? (narrow ? 63 : 84) : 34;
        const jLeft =
          orientation === "horizontal" ? node.x + junctionOffsetX : node.x;
        const jTop =
          orientation === "horizontal"
            ? node.y - 14
            : isGroup
              ? node.y + 42
              : node.y + 64;

        return (
          <React.Fragment key={node.id}>
            <div
              style={{ left: node.x, top: node.y }}
              data-spot={spot ? (spot.nodes.has(node.id) ? "on" : "off") : undefined}
              className="observe-spot-node absolute -translate-x-1/2 -translate-y-1/2"
              onMouseEnter={() => onHoverNode(node.id)}
              onMouseLeave={() => onHoverNode(null)}
            >
              <button
                type="button"
                disabled={!clickable}
                onClick={() => {
                  if (isClient && node.clientMac) {
                    onSelectClientMac(node.clientMac);
                  } else if (node.collapsibleKey) {
                    onToggleCollapse(node.collapsibleKey);
                  }
                }}
                className={`group flex flex-col items-center text-center transition-transform ${
                  clickable ? "cursor-pointer hover:scale-[1.04]" : "cursor-default"
                }`}
              >
                {node.kind === "isp" && <WanGlobeGlyph online={node.online} />}
                {node.kind === "gateway" && <OpnsenseGatewayGlyph />}
                {(node.kind === "ap" || node.kind === "mesh") && (
                  <AccessPointTowerGlyph
                    isMesh={node.kind === "mesh"}
                    online={node.online}
                  />
                )}
                {isGroup && (
                  <GroupPillNode
                    badge={node.badge}
                    badgeColor={node.badgeColor}
                    badgeIcon={node.badgeIcon}
                    count={node.collapsedCount}
                    narrow={narrow}
                  />
                )}
                {node.kind === "client" && (
                  <HardwareGlyph
                    kind={node.deviceGlyph ?? "iot"}
                    size="md"
                    dim={!node.online}
                  />
                )}

                {!isGroup && (
                  <span className="mt-1 max-w-[132px] md:max-w-[152px] truncate whitespace-nowrap text-[length:var(--u5-fs-sm)] font-semibold text-[var(--u5-ink)] group-hover:text-[var(--u5-blue)]">
                    {node.title}
                  </span>
                )}

                {!isGroup && node.subtitle && (
                  <span className="max-w-[132px] md:max-w-[152px] truncate whitespace-nowrap text-[length:var(--u5-fs-xs)] font-medium text-[var(--u5-ink-3)]">
                    {node.subtitle}
                  </span>
                )}

                {node.kind !== "isp" && (
                  <div className="u5-mono mt-0.5 flex items-center gap-1.5 whitespace-nowrap text-[length:var(--u5-fs-xs)]">
                    <span
                      className={
                        isIdle ? "text-[var(--u5-ink-3)]/60" : "text-[var(--rate-up)]"
                      }
                    >
                      ↑{formatMbpsLabel(node.txMbps, narrow)}
                    </span>
                    <span
                      className={
                        isIdle ? "text-[var(--u5-ink-3)]/60" : "text-[var(--rate-down)]"
                      }
                    >
                      ↓{formatMbpsLabel(node.rxMbps, narrow)}
                    </span>
                  </div>
                )}
              </button>
            </div>

            {node.collapsibleKey && (node.collapsedCount ?? 0) > 0 && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onToggleCollapse(node.collapsibleKey!);
                }}
                title={
                  isCollapsed
                    ? `Expand ${node.title} (${node.collapsedCount})`
                    : `Collapse ${node.title}`
                }
                style={{
                  left: jLeft,
                  top: jTop,
                  transform: `translate(-50%, -50%) scale(${Math.min(1.18, 1 / Math.max(0.45, zoom))})`,
                }}
                className="absolute z-10 grid size-7 place-items-center rounded-full cursor-pointer opacity-80 hover:opacity-100 transition-opacity"
              >
                <span className="grid size-[16px] place-items-center rounded-full bg-[var(--u5-blue)] text-white shadow-xs">
                  {isCollapsed ? (
                    <Plus size={10} strokeWidth={2.6} />
                  ) : (
                    <Minus size={10} strokeWidth={2.6} />
                  )}
                </span>
              </button>
            )}
          </React.Fragment>
        );
      })}
    </>
  );
}
