import { TooltipHint } from "@/components/ui/tooltip";
import { useMemo, useState } from "react";
import { ChevronRight, Search, X } from "@/components/ui/icons";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import {
  formatClientRateCompact,
  formatLeaseExpiry,
  formatTrafficBytes,
  friendlyHostname,
} from "@/lib/format";
import type { DeviceInfo } from "@/lib/types";
import { HardwareGlyph, inferDeviceKind } from "@/components/hardware-glyph";
import { InlineSparkline } from "@/components/ui/charts";
import { SegmentedControl, type SegOption } from "@/components/ui/segmented-control";
import { VlanPill } from "@/components/ui/vlan-pill";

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
      className={cn(
        "group cursor-pointer border-b border-hairline/75 text-[12px] transition-colors last:border-b-0",
        isSelected ? "bg-selected" : "hover:bg-hover",
      )}
    >
      {/* 1. Client */}
      <td className={cn("p-2.5 align-middle", isSelected ? "rounded-l-md" : "group-hover:rounded-l-md")}>
        <div className="flex min-w-0 items-center gap-2.5">
          <HardwareGlyph kind={inferDeviceKind(dev)} size="sm" dim={!isOnline} />
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5 font-medium text-ink">
              <Button
                type="button"
                variant="ghost"
                onClick={(event) => {
                  event.stopPropagation();
                  onSelect();
                }}
                className={cn("inline-block h-auto min-w-0 truncate rounded border-0 p-0 text-left hover:bg-transparent dark:hover:bg-transparent", !isOnline && "text-ink-3")}
              >
                {displayName}
              </Button>
              <TooltipHint content={isOnline ? "Online" : "Offline / Stale"} passive>
                <span
                  className={cn(
                    "inline-block size-1.5 shrink-0 rounded-full",
                    isOnline ? "bg-ok" : "bg-border-strong",
                  )}
                />
              </TooltipHint>
            </div>
            {subtitle && (
              <TooltipHint content={subtitle} passive>
                <div
                  className="truncate text-[11px] text-ink-3 tabular-nums"
                >
                  {subtitle}
                </div>
              </TooltipHint>
            )}
          </div>
        </div>
      </td>

      {/* 2. IP Address */}
      <td className="p-2.5 align-middle">
        <div className="truncate font-mono font-medium text-blue tabular-nums">
          {primaryIpv4 ?? (dev.ipv6s[0] || "—")}
        </div>
        <div className="truncate text-[11px] text-ink-3">{ipTag}</div>
      </td>

      {/* 3. Zone / Interface */}
      <td className="p-2.5 align-middle">
        <div className="flex items-center gap-1.5">
          <VlanPill label={dev.iface_label} />
          <span className="truncate font-mono text-[11px] text-ink-3 tabular-nums">
            {dev.iface}
          </span>
        </div>
        <div className="mt-0.5 truncate text-[11px] text-ink-3 tabular-nums">
          {formatLeaseExpiry(dev.lease_expiry_unix)}
        </div>
      </td>

      {/* 4. Flows */}
      <td className="p-2.5 align-middle whitespace-nowrap tabular-nums">
        {dev.active_flows > 0 ? (
          <span className="font-medium text-ink-2">{dev.active_flows}</span>
        ) : (
          <span className="text-ink-3">—</span>
        )}
      </td>

      {/* 5. Live Rate */}
      <td className="p-2.5 align-middle text-[12px] tabular-nums">
        {isOnline ? (
          <div className="flex items-center gap-2">
            <InlineSparkline
              values={dev.history_rx ?? []}
              upValues={dev.history_tx ?? []}
              width={68}
              height={26}
            />
            <div className="flex w-[62px] shrink-0 flex-col leading-[1.35] whitespace-nowrap">
              <span className="text-rate-up">
                ↑ {formatClientRateCompact(dev.tx_bps)}
              </span>
              <span className="text-rate-down">
                ↓ {formatClientRateCompact(dev.rx_bps)}
              </span>
            </div>
          </div>
        ) : (
          <span className="text-ink-3">-</span>
        )}
      </td>

      {/* 6. Total Traffic 24h */}
      <td className={cn("p-2.5 align-middle", isSelected ? "rounded-r-md" : "group-hover:rounded-r-md")}>
        {has24h ? (
          <div className="flex flex-col items-end text-[12px] leading-[1.35] whitespace-nowrap tabular-nums">
            <span className="text-ink-2">
              <span className="mr-1 text-rate-up">↑</span>
              {formatTrafficBytes(dev.total_tx_bytes)}
            </span>
            <span className="font-medium text-ink">
              <span className="mr-1 font-normal text-rate-down">↓</span>
              {formatTrafficBytes(dev.total_rx_bytes)}
            </span>
          </div>
        ) : (
          <div className="text-right text-[12px] text-ink-3 tabular-nums">—</div>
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
      className="flex min-h-[58px] w-full cursor-pointer items-center gap-3 px-4 py-2.5 text-left active:bg-hover"
    >
      <div
        className={cn(
          "flex size-9 shrink-0 items-center justify-center rounded-[var(--o5-r-ctrl)] bg-subtle",
          !isOnline && "opacity-55",
        )}
      >
        <HardwareGlyph kind={inferDeviceKind(dev)} size="sm" dim={!isOnline} />
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5 text-[14px] font-medium text-ink">
          <span className={cn("truncate", !isOnline && "text-ink-3")}>
            {displayName}
          </span>
        </div>
        <div className="mt-0.5 truncate text-[12px] text-ink-3 tabular-nums">
          {sub}
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        {isOnline && liveSum >= 128 ? (
          <div className="flex flex-col items-end text-[11px] leading-[1.3] tabular-nums">
            <span className="text-rate-up">
              ↑ {formatClientRateCompact(dev.tx_bps)}
            </span>
            <span className="text-rate-down">
              ↓ {formatClientRateCompact(dev.rx_bps)}
            </span>
          </div>
        ) : total24h > 0 ? (
          <span className="text-[12px] text-ink-2 tabular-nums">
            {formatTrafficBytes(total24h)}
          </span>
        ) : (
          <span className="text-[12px] text-ink-3 tabular-nums">
            {isOnline ? "Idle" : "Offline"}
          </span>
        )}
        <ChevronRight size={15} className="text-ink-3" />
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
          <div className="relative flex min-w-0 flex-1 items-center">
            <Search size={14} className="pointer-events-none absolute left-2.5 text-ink-3" />
            <Input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search hostname, IP, MAC, vendor..."
              aria-label="Search clients"
              className="h-[var(--o5-ctrl-h)] rounded-[var(--o5-r-ctrl)] border-[var(--o5-ctrl-line)] bg-pill-track pr-7 pl-8 text-[12px] focus-visible:bg-surface dark:bg-pill-track"
            />
            {query && (
              <button
                type="button"
                onClick={() => setQuery("")}
                aria-label="Clear search"
                className="absolute right-2 cursor-pointer text-ink-3 hover:text-ink"
              >
                <X size={13} />
              </button>
            )}
          </div>
          <button
            type="button"
            onClick={cycleSort}
            className="shrink-0 cursor-pointer rounded-[var(--o5-r-ctrl)] bg-subtle px-2.5 py-2 text-[11px] font-medium whitespace-nowrap text-blue tabular-nums"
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
                className={cn(
                  "inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-md px-2.5 py-1.5 text-[11px] font-medium whitespace-nowrap transition",
                  active
                    ? "bg-selected text-blue"
                    : "bg-surface text-ink-2",
                )}
              >
                <span>{opt.label}</span>
                {opt.count !== undefined && (
                  <span className="text-[10px] tabular-nums opacity-70">{opt.count}</span>
                )}
              </button>
            );
          })}
        </div>

        <div className="flex items-center justify-between px-1 text-[11px] text-ink-2 tabular-nums">
          <span>
            Total Up{" "}
            <strong className="font-medium text-rate-up">
              {formatClientRateCompact(totalUpBytesPerSec)}
            </strong>
          </span>
          <span>
            Total Down{" "}
            <strong className="font-medium text-rate-down">
              {formatClientRateCompact(totalDownBytesPerSec)}
            </strong>
          </span>
        </div>
      </div>

      {/* Desktop Toolbar Row */}
      <div className="hidden flex-wrap items-center justify-between gap-3 md:flex">
        <div className="flex flex-wrap items-center gap-2">
          <SegmentedControl
            ariaLabel="Filter clients"
            value={activeScope}
            onChange={handleScopeChange}
            options={scopeOptions}
          />

          <div className="relative flex w-[240px] items-center">
            <Search size={13.5} className="pointer-events-none absolute left-2.5 text-ink-3" />
            <Input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search hostname, IP, MAC, vendor..."
              aria-label="Search clients"
              className="h-[var(--o5-ctrl-h)] rounded-[var(--o5-r-ctrl)] border-[var(--o5-ctrl-line)] bg-pill-track pr-7 pl-8 text-[12px] focus-visible:bg-surface dark:bg-pill-track"
            />
            {query && (
              <button
                type="button"
                onClick={() => setQuery("")}
                aria-label="Clear search"
                className="absolute right-2 cursor-pointer text-ink-3 hover:text-ink"
              >
                <X size={13} />
              </button>
            )}
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-4 text-[12px] whitespace-nowrap text-ink-2 tabular-nums">
          <span className="inline-flex items-center gap-1">
            <span>Total Up</span>
            <strong className="inline-block w-[58px] text-right font-medium text-rate-up">
              {formatClientRateCompact(totalUpBytesPerSec)}
            </strong>
          </span>
          <span className="inline-flex items-center gap-1">
            <span>Total Down</span>
            <strong className="inline-block w-[58px] text-right font-medium text-rate-down">
              {formatClientRateCompact(totalDownBytesPerSec)}
            </strong>
          </span>
          <button
            type="button"
            onClick={cycleSort}
            className="inline-block w-[110px] cursor-pointer text-right font-medium text-blue hover:underline"
          >
            {sortLabel}
          </button>
        </div>
      </div>

      {/* Desktop Whisper Borderless Table */}
      <div className="hidden overflow-x-auto md:block">
        <table className="w-full table-fixed border-collapse tabular-nums">
          <colgroup>
            <col style={{ width: "30%" }} />
            <col style={{ width: "15%" }} />
            <col style={{ width: "14%" }} />
            <col style={{ width: "7%" }} />
            <col style={{ width: "20%" }} />
            <col style={{ width: "14%" }} />
          </colgroup>
          <thead>
            <tr className="border-b border-hairline text-left text-[11px] font-medium text-ink-3">
              <th className="py-[7px] pr-2.5 pl-2.5 font-medium whitespace-nowrap">Client</th>
              <th className="px-2.5 py-[7px] font-medium whitespace-nowrap">IP Address</th>
              <th className="px-2.5 py-[7px] font-medium whitespace-nowrap">Zone / Interface</th>
              <th className="px-2.5 py-[7px] font-medium whitespace-nowrap">Flows</th>
              <th className="px-2.5 py-[7px] font-medium whitespace-nowrap">Live Rate</th>
              <th className="py-[7px] pr-2.5 pl-2.5 text-right font-medium whitespace-nowrap">
                Total Traffic (24h)
              </th>
            </tr>
          </thead>
          <tbody>
            {filtered.length === 0 ? (
              <tr>
                <td colSpan={6} className="py-12 text-center text-[12px] text-ink-3">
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
          <Card className="rounded-[var(--o5-r-panel)] border border-hairline bg-surface px-4 py-12 text-center text-[13px] text-ink-3 ring-0">
            No matching clients found.
          </Card>
        ) : (
          <div className="flex flex-col gap-4">
            {onlineRows.length > 0 && (
              <section className="flex flex-col gap-2">
                <h2 className="px-1 text-[12px] font-medium text-ink-3">
                  Online ({onlineRows.length})
                </h2>
                <Card className="gap-0 divide-y divide-hairline rounded-[var(--o5-r-panel)] border border-hairline bg-surface py-0 ring-0">
                  {onlineRows.map((dev) => (
                    <ClientMobileRow
                      key={dev.mac}
                      device={dev}
                      onSelect={() => onSelectDevice(dev)}
                    />
                  ))}
                </Card>
              </section>
            )}
            {offlineRows.length > 0 && (
              <section className="flex flex-col gap-2">
                <h2 className="px-1 text-[12px] font-medium text-ink-3">
                  Offline ({offlineRows.length})
                </h2>
                <Card className="gap-0 divide-y divide-hairline rounded-[var(--o5-r-panel)] border border-hairline bg-surface py-0 ring-0">
                  {offlineRows.map((dev) => (
                    <ClientMobileRow
                      key={dev.mac}
                      device={dev}
                      onSelect={() => onSelectDevice(dev)}
                    />
                  ))}
                </Card>
              </section>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
