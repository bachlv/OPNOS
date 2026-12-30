import { useMemo, useState } from "react";
import { ChevronRight, Search, X } from "lucide-react";
import {
  formatClientRateCompact,
  formatLeaseExpiry,
  formatTrafficBytes,
  friendlyHostname,
} from "../format";
import type { DeviceInfo } from "../types";
import { HardwareGlyph, inferDeviceKind } from "./HardwareGlyph";
import { InlineSparkline } from "./ui/Charts";
import { SegmentedControl, VlanPill, type SegOption } from "./ui/Primitives";

const PREFERRED_ZONE_ORDER = ["LAN", "IoT", "NAS", "PRXMX", "GPON"];

type SortMode = "traffic" | "rate" | "name";
type ScopeId = "all" | "online" | "offline" | `zone:${string}`;

interface ClientsViewProps {
  devices: DeviceInfo[];
  selectedMac: string | null;
  zoneFilter?: string;
  onChangeZoneFilter?: (zone: string) => void;
  onSelectDevice: (device: DeviceInfo) => void;
}

function buildDesktopSubtitle(dev: DeviceInfo, displayName: string): string {
  const norm = (v?: string | null) => (v ?? "").trim().toLowerCase();
  const dNorm = norm(displayName);
  const parts: string[] = [];

  const vendorRaw = (dev.vendor ?? "").trim();
  const vendorNorm = norm(vendorRaw);
  if (vendorRaw && vendorNorm !== dNorm && !dNorm.includes(vendorNorm)) {
    parts.push(vendorRaw);
  }

  if (dev.mac && norm(dev.mac) !== dNorm) {
    parts.push(dev.mac);
  }

  return parts.join(" · ");
}

function ClientTableRow({
  device: dev,
  isSelected,
  onSelect,
}: {
  device: DeviceInfo;
  isSelected: boolean;
  onSelect: () => void;
}) {
  const isOnline = dev.status === "online";
  const displayName = dev.hostname
    ? friendlyHostname(dev.hostname)
    : dev.ipv4s[0] ?? dev.mac;
  const subtitle = buildDesktopSubtitle(dev, displayName);
  const primaryIpv4 = dev.ipv4s[0];
  const hasGlobalV6 = dev.ipv6s.some((ip) => !ip.toLowerCase().startsWith("fe80:"));
  const ipTag = [
    dev.lease_expiry_unix ? "DHCP" : "Static",
    dev.ipv6s.length > 0 ? (hasGlobalV6 ? "IPv6" : "IPv6 LL") : null,
  ]
    .filter(Boolean)
    .join(" · ");
  const has24h = dev.total_rx_bytes > 0 || dev.total_tx_bytes > 0;

  return (
    <tr
      onClick={onSelect}
      className={`clickable ${isSelected ? "selected" : ""}`}
    >
      {/* 1. Client (30%) */}
      <td>
        <div className="flex min-w-0 items-center gap-2.5">
          <HardwareGlyph kind={inferDeviceKind(dev)} size="sm" dim={!isOnline} />
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5 font-medium text-[var(--u5-ink)]">
              <span className={`truncate ${isOnline ? "" : "text-[var(--u5-ink-3)]"}`}>
                {displayName}
              </span>
              <span
                className={`inline-block h-1.5 w-1.5 shrink-0 rounded-full ${
                  isOnline ? "bg-[var(--u5-ok)]" : "bg-[var(--u5-border-strong)]"
                }`}
                title={isOnline ? "Online" : "Offline / Stale"}
              />
            </div>
            {subtitle && (
              <div
                className="u5-mono truncate text-[length:var(--u5-fs-xs)] text-[var(--u5-ink-3)]"
                title={subtitle}
              >
                {subtitle}
              </div>
            )}
          </div>
        </div>
      </td>

      {/* 2. IP Address (15%) */}
      <td>
        <div className="u5-mono truncate font-medium text-[var(--u5-blue)]">
          {primaryIpv4 ?? (dev.ipv6s[0] || "—")}
        </div>
        <div className="truncate text-[length:var(--u5-fs-xs)] text-[var(--u5-ink-3)]">
          {ipTag}
        </div>
      </td>

      {/* 3. Zone / Interface (14%) */}
      <td>
        <div className="flex items-center gap-1.5">
          <VlanPill label={dev.iface_label} />
          <span className="u5-mono truncate text-[length:var(--u5-fs-xs)] text-[var(--u5-ink-3)]">
            {dev.iface}
          </span>
        </div>
        <div className="u5-mono mt-0.5 truncate text-[length:var(--u5-fs-xs)] text-[var(--u5-ink-3)]">
          {formatLeaseExpiry(dev.lease_expiry_unix)}
        </div>
      </td>

      {/* 4. Flows (7%) */}
      <td className="u5-mono whitespace-nowrap">
        {dev.active_flows > 0 ? (
          <span className="font-medium text-[var(--u5-ink-2)]">{dev.active_flows}</span>
        ) : (
          <span className="text-[var(--u5-ink-3)]">—</span>
        )}
      </td>

      {/* 5. Live Rate (20%) */}
      <td className="u5-mono text-[length:var(--u5-fs-sm)]">
        {isOnline ? (
          <div className="flex items-center gap-2">
            <InlineSparkline
              values={dev.history_rx ?? []}
              upValues={dev.history_tx ?? []}
              width={68}
              height={26}
            />
            <div className="flex w-[62px] shrink-0 flex-col leading-[1.35] whitespace-nowrap">
              <span className="text-[var(--rate-up)]">
                ↑ {formatClientRateCompact(dev.tx_bps)}
              </span>
              <span className="text-[var(--rate-down)]">
                ↓ {formatClientRateCompact(dev.rx_bps)}
              </span>
            </div>
          </div>
        ) : (
          <span className="text-[var(--u5-ink-3)]">-</span>
        )}
      </td>

      {/* 6. Total Traffic 24h (14%, right-aligned) */}
      <td>
        {has24h ? (
          <div className="u5-mono flex flex-col items-end whitespace-nowrap text-[length:var(--u5-fs-sm)] leading-[1.35]">
            <span className="text-[var(--u5-ink-2)]">
              <span className="mr-1 text-[var(--rate-up)]">↑</span>
              {formatTrafficBytes(dev.total_tx_bytes)}
            </span>
            <span className="font-medium text-[var(--u5-ink)]">
              <span className="mr-1 font-normal text-[var(--rate-down)]">↓</span>
              {formatTrafficBytes(dev.total_rx_bytes)}
            </span>
          </div>
        ) : (
          <div className="u5-mono text-right text-[length:var(--u5-fs-sm)] text-[var(--u5-ink-3)]">
            —
          </div>
        )}
      </td>
    </tr>
  );
}

function ClientMobileRow({
  device: dev,
  onSelect,
}: {
  device: DeviceInfo;
  onSelect: () => void;
}) {
  const isOnline = dev.status === "online";
  const displayName = dev.hostname
    ? friendlyHostname(dev.hostname)
    : dev.ipv4s[0] ?? dev.mac;
  const sub = [dev.iface_label, dev.ipv4s[0] ?? dev.mac].filter(Boolean).join(" · ");
  const liveSum = (dev.rx_bps || 0) + (dev.tx_bps || 0);
  const total24h = (dev.total_rx_bytes || 0) + (dev.total_tx_bytes || 0);

  return (
    <button
      type="button"
      onClick={onSelect}
      className="flex min-h-[58px] w-full items-center gap-3 px-4 py-2.5 text-left active:bg-[var(--u5-hover)]"
    >
      <div
        className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-[var(--u5-r-ctrl)] bg-[var(--u5-subtle)] ${
          isOnline ? "" : "opacity-55"
        }`}
      >
        <HardwareGlyph kind={inferDeviceKind(dev)} size="sm" dim={!isOnline} />
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5 text-[length:var(--u5-fs-md)] font-medium text-[var(--u5-ink)]">
          <span className={`truncate ${isOnline ? "" : "text-[var(--u5-ink-3)]"}`}>
            {displayName}
          </span>
        </div>
        <div className="u5-mono mt-0.5 truncate text-[length:var(--u5-fs-sm)] text-[var(--u5-ink-3)]">
          {sub}
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        {isOnline && liveSum >= 128 ? (
          <div className="u5-mono flex flex-col items-end text-[length:var(--u5-fs-xs)] leading-[1.3]">
            <span className="text-[var(--rate-up)]">
              ↑ {formatClientRateCompact(dev.tx_bps)}
            </span>
            <span className="text-[var(--rate-down)]">
              ↓ {formatClientRateCompact(dev.rx_bps)}
            </span>
          </div>
        ) : total24h > 0 ? (
          <span className="u5-mono text-[length:var(--u5-fs-sm)] text-[var(--u5-ink-2)]">
            {formatTrafficBytes(total24h)}
          </span>
        ) : (
          <span className="u5-mono text-[length:var(--u5-fs-sm)] text-[var(--u5-ink-3)]">
            {isOnline ? "Idle" : "Offline"}
          </span>
        )}
        <ChevronRight size={15} className="text-[var(--u5-ink-3)]" />
      </div>
    </button>
  );
}

export function ClientsView({
  devices,
  selectedMac,
  zoneFilter,
  onChangeZoneFilter,
  onSelectDevice,
}: ClientsViewProps) {
  const [query, setQuery] = useState("");
  const [sortBy, setSortBy] = useState<SortMode>("traffic");
  const [localScope, setLocalScope] = useState<ScopeId>("all");

  // Synchronize URL ?zone=... with segmented scope control
  const activeScope: ScopeId =
    zoneFilter && zoneFilter !== "All" ? `zone:${zoneFilter}` : localScope;

  const handleScopeChange = (next: ScopeId) => {
    if (next.startsWith("zone:")) {
      const z = next.slice(5);
      setLocalScope(next);
      onChangeZoneFilter?.(z);
    } else {
      setLocalScope(next);
      if (zoneFilter && zoneFilter !== "All") {
        onChangeZoneFilter?.("All");
      }
    }
  };

  const { zoneList, counts, totalUpBytesPerSec, totalDownBytesPerSec } = useMemo(() => {
    const byZone: Record<string, number> = {};
    let online = 0;
    let offline = 0;
    let sumUp = 0;
    let sumDown = 0;

    for (const d of devices) {
      if (d.status === "online") {
        online += 1;
        sumUp += Number.isFinite(d.tx_bps) && d.tx_bps > 0 ? d.tx_bps : 0;
        sumDown += Number.isFinite(d.rx_bps) && d.rx_bps > 0 ? d.rx_bps : 0;
      } else {
        offline += 1;
      }
      if (d.iface_label) {
        byZone[d.iface_label] = (byZone[d.iface_label] ?? 0) + 1;
      }
    }

    const orderedZones: string[] = [];
    for (const z of PREFERRED_ZONE_ORDER) {
      if (byZone[z] && byZone[z] > 0) orderedZones.push(z);
    }
    for (const z of Object.keys(byZone).sort()) {
      if (!orderedZones.includes(z)) orderedZones.push(z);
    }
    if (zoneFilter && zoneFilter !== "All" && !orderedZones.includes(zoneFilter)) {
      orderedZones.push(zoneFilter);
    }

    return {
      zoneList: orderedZones,
      counts: { all: devices.length, online, offline, byZone },
      totalUpBytesPerSec: sumUp,
      totalDownBytesPerSec: sumDown,
    };
  }, [devices, zoneFilter]);

  const scopeOptions = useMemo<SegOption<ScopeId>[]>(() => {
    const opts: SegOption<ScopeId>[] = [
      { id: "all", label: "All", count: counts.all },
      { id: "online", label: "Online", count: counts.online },
    ];
    for (const z of zoneList) {
      opts.push({ id: `zone:${z}`, label: z, count: counts.byZone[z] ?? 0 });
    }
    opts.push({ id: "offline", label: "Offline", count: counts.offline });
    return opts;
  }, [zoneList, counts]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return devices
      .filter((d) => {
        if (activeScope === "online" && d.status !== "online") return false;
        if (activeScope === "offline" && d.status === "online") return false;
        if (activeScope.startsWith("zone:")) {
          const target = activeScope.slice(5).toLowerCase();
          if (d.iface_label.toLowerCase() !== target) return false;
        }
        if (!q) return true;
        return (
          (d.hostname?.toLowerCase().includes(q) ?? false) ||
          (d.vendor?.toLowerCase().includes(q) ?? false) ||
          d.mac.toLowerCase().includes(q) ||
          d.iface_label.toLowerCase().includes(q) ||
          d.iface.toLowerCase().includes(q) ||
          d.ipv4s.some((ip) => ip.toLowerCase().includes(q)) ||
          d.ipv6s.some((ip) => ip.toLowerCase().includes(q))
        );
      })
      .sort((a, b) => {
        if (a.status !== b.status) return a.status === "online" ? -1 : 1;
        if (sortBy === "rate") {
          const scoreA = (a.rx_bps || 0) + (a.tx_bps || 0);
          const scoreB = (b.rx_bps || 0) + (b.tx_bps || 0);
          if (scoreB !== scoreA) return scoreB - scoreA;
        } else if (sortBy === "traffic") {
          const trafficA = (a.total_rx_bytes || 0) + (a.total_tx_bytes || 0);
          const trafficB = (b.total_rx_bytes || 0) + (b.total_tx_bytes || 0);
          if (trafficB !== trafficA) return trafficB - trafficA;
        }
        const nameA = a.hostname ? friendlyHostname(a.hostname) : a.ipv4s[0] ?? a.mac;
        const nameB = b.hostname ? friendlyHostname(b.hostname) : b.ipv4s[0] ?? b.mac;
        return nameA.localeCompare(nameB);
      });
  }, [devices, activeScope, query, sortBy]);

  const onlineRows = useMemo(
    () => filtered.filter((d) => d.status === "online"),
    [filtered],
  );
  const offlineRows = useMemo(
    () => filtered.filter((d) => d.status !== "online"),
    [filtered],
  );

  const cycleSort = () =>
    setSortBy((s) => (s === "traffic" ? "rate" : s === "rate" ? "name" : "traffic"));

  const sortLabel =
    sortBy === "traffic"
      ? "By Traffic ▾"
      : sortBy === "rate"
        ? "By Live Rate ▾"
        : "By Name ▾";

  return (
    <div className="flex flex-col gap-4 lg:gap-5">
      {/* Mobile Controls */}
      <div className="flex flex-col gap-2.5 md:hidden">
        <div className="flex items-center gap-2">
          <div className="u5-search min-w-0 flex-1">
            <Search size={14} className="shrink-0" />
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search hostname, IP, MAC, vendor..."
              aria-label="Search clients"
            />
            {query && (
              <button
                type="button"
                onClick={() => setQuery("")}
                aria-label="Clear search"
                className="text-[var(--u5-ink-3)] hover:text-[var(--u5-ink)] cursor-pointer"
              >
                <X size={13} />
              </button>
            )}
          </div>
          <button
            type="button"
            onClick={cycleSort}
            className="u5-mono shrink-0 whitespace-nowrap rounded-[var(--u5-r-ctrl)] bg-[var(--u5-subtle)] px-2.5 py-2 text-[length:var(--u5-fs-xs)] font-medium text-[var(--u5-blue)] cursor-pointer"
          >
            {sortLabel}
          </button>
        </div>

        <div className="-mx-1 flex items-center gap-1.5 overflow-x-auto px-1 pb-0.5">
          {scopeOptions.map((opt) => {
            const active = opt.id === activeScope;
            return (
              <button
                key={opt.id}
                type="button"
                onClick={() => handleScopeChange(opt.id)}
                className={`inline-flex shrink-0 items-center gap-1 rounded-[var(--u5-r-sm)] px-2.5 py-1.5 text-[length:var(--u5-fs-xs)] font-medium whitespace-nowrap transition cursor-pointer ${
                  active
                    ? "bg-[var(--u5-selected)] text-[var(--u5-blue)]"
                    : "bg-[var(--u5-surface)] text-[var(--u5-ink-2)]"
                }`}
              >
                <span>{opt.label}</span>
                {opt.count !== undefined && (
                  <span className="u5-mono text-[10px] opacity-70">{opt.count}</span>
                )}
              </button>
            );
          })}
        </div>

        <div className="u5-mono flex items-center justify-between px-1 text-[length:var(--u5-fs-xs)] text-[var(--u5-ink-2)]">
          <span>
            Total Up{" "}
            <strong className="font-medium text-[var(--rate-up)]">
              {formatClientRateCompact(totalUpBytesPerSec)}
            </strong>
          </span>
          <span>
            Total Down{" "}
            <strong className="font-medium text-[var(--rate-down)]">
              {formatClientRateCompact(totalDownBytesPerSec)}
            </strong>
          </span>
        </div>
      </div>

      {/* Desktop Toolbar Row (Exact HomeLab OS ClientListView layout) */}
      <div className="hidden flex-wrap items-center justify-between gap-3 md:flex">
        <div className="flex flex-wrap items-center gap-2">
          <SegmentedControl
            ariaLabel="Filter clients"
            value={activeScope}
            onChange={handleScopeChange}
            options={scopeOptions}
          />

          <div className="u5-search w-[240px]">
            <Search size={13.5} className="shrink-0" />
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search hostname, IP, MAC, vendor..."
              aria-label="Search clients"
            />
            {query && (
              <button
                type="button"
                onClick={() => setQuery("")}
                aria-label="Clear search"
                className="text-[var(--u5-ink-3)] hover:text-[var(--u5-ink)] cursor-pointer"
              >
                <X size={13} />
              </button>
            )}
          </div>
        </div>

        {/* Fixed-width tabular-nums right summary -> ZERO layout shift */}
        <div className="u5-mono flex shrink-0 items-center gap-4 whitespace-nowrap text-[length:var(--u5-fs-sm)] text-[var(--u5-ink-2)]">
          <span className="inline-flex items-center gap-1">
            <span>Total Up</span>
            <strong className="inline-block w-[58px] text-right font-medium text-[var(--rate-up)]">
              {formatClientRateCompact(totalUpBytesPerSec)}
            </strong>
          </span>
          <span className="inline-flex items-center gap-1">
            <span>Total Down</span>
            <strong className="inline-block w-[58px] text-right font-medium text-[var(--rate-down)]">
              {formatClientRateCompact(totalDownBytesPerSec)}
            </strong>
          </span>
          <button
            type="button"
            onClick={cycleSort}
            className="inline-block w-[110px] text-right font-medium text-[var(--u5-blue)] hover:underline cursor-pointer"
          >
            {sortLabel}
          </button>
        </div>
      </div>

      {/* Desktop Whisper Borderless UniFi Table */}
      <div className="hidden overflow-x-auto md:block">
        <table className="u5-tbl w-full table-fixed">
          <colgroup>
            <col style={{ width: "30%" }} />
            <col style={{ width: "15%" }} />
            <col style={{ width: "14%" }} />
            <col style={{ width: "7%" }} />
            <col style={{ width: "20%" }} />
            <col style={{ width: "14%" }} />
          </colgroup>
          <thead>
            <tr>
              <th>Client</th>
              <th>IP Address</th>
              <th>Zone / Interface</th>
              <th>Flows</th>
              <th>Live Rate</th>
              <th className="text-right">Total Traffic (24h)</th>
            </tr>
          </thead>
          <tbody>
            {filtered.length === 0 ? (
              <tr>
                <td colSpan={6} className="py-12 text-center text-[var(--u5-ink-3)]">
                  No matching clients found.
                </td>
              </tr>
            ) : (
              filtered.map((dev) => (
                <ClientTableRow
                  key={dev.mac}
                  device={dev}
                  isSelected={
                    selectedMac !== null &&
                    selectedMac.toLowerCase() === dev.mac.toLowerCase()
                  }
                  onSelect={() => onSelectDevice(dev)}
                />
              ))
            )}
          </tbody>
        </table>
      </div>

      {/* Mobile Grouped Online / Offline Cards */}
      <div className="md:hidden">
        {filtered.length === 0 ? (
          <section className="u5-m-card px-4 py-12 text-center text-[length:var(--u5-fs-base)] text-[var(--u5-ink-3)]">
            No matching clients found.
          </section>
        ) : (
          <div className="flex flex-col gap-4">
            {onlineRows.length > 0 && (
              <section className="flex flex-col gap-2">
                <h2 className="px-1 text-[length:var(--u5-fs-sm)] font-medium text-[var(--u5-ink-3)]">
                  Online ({onlineRows.length})
                </h2>
                <div className="u5-m-card divide-y divide-[var(--u5-hairline)]">
                  {onlineRows.map((dev) => (
                    <ClientMobileRow
                      key={dev.mac}
                      device={dev}
                      onSelect={() => onSelectDevice(dev)}
                    />
                  ))}
                </div>
              </section>
            )}
            {offlineRows.length > 0 && (
              <section className="flex flex-col gap-2">
                <h2 className="px-1 text-[length:var(--u5-fs-sm)] font-medium text-[var(--u5-ink-3)]">
                  Offline ({offlineRows.length})
                </h2>
                <div className="u5-m-card divide-y divide-[var(--u5-hairline)]">
                  {offlineRows.map((dev) => (
                    <ClientMobileRow
                      key={dev.mac}
                      device={dev}
                      onSelect={() => onSelectDevice(dev)}
                    />
                  ))}
                </div>
              </section>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
