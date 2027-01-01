import { TooltipHint } from "@/components/ui/tooltip";
import { memo, useLayoutEffect, useMemo, useRef, useState } from "react";
import { cn } from "@/lib/utils";
import { formatClientRateCompact, friendlyHostname, middleEllipsis } from "@/lib/format";
import type { DeviceInfo } from "@/lib/types";
import { HardwareGlyph, inferDeviceKind } from "@/components/hardware-glyph";

const TILE_WIDTH = 120;
const TILE_GAP = 8;
const ACTIVE_RATE = 128;

type SelectClient = (device: Pick<DeviceInfo, "mac">) => void;

const ClientTile = memo(function ClientTile({
  mac,
  hostname,
  vendor,
  iface_label,
  ipv4,
  online,
  direction,
  rate,
  onSelect,
}: Pick<DeviceInfo, "mac" | "hostname" | "vendor" | "iface_label"> & {
  ipv4: string | undefined;
  online: boolean;
  direction: "up" | "down" | null;
  rate: number;
  onSelect: SelectClient;
}) {
  const displayName = middleEllipsis(friendlyHostname(hostname), 15);
  const idleLabel = ipv4 ? `${iface_label} · ${ipv4.replace(/^192\.168\./, ".")}` : iface_label;

  return (
    <TooltipHint content={`${hostname ?? mac} (${iface_label} · ${ipv4 ?? mac})`}>
      <button
        type="button"
        onClick={() => onSelect({ mac })}
        className="group flex min-w-0 cursor-pointer flex-col items-center gap-1 rounded-md px-1 py-1 text-center hover:bg-hover focus-visible:outline-2 focus-visible:outline-ring"
      >
        <div className="flex size-11 max-w-full items-center justify-center rounded-[var(--o5-r-ctrl)] bg-subtle p-1.5 transition-transform group-hover:scale-105 motion-reduce:transition-none">
          <HardwareGlyph kind={inferDeviceKind({ hostname, vendor, iface_label })} size="sm" dim={!online} />
        </div>
        <span className="max-w-full text-[12px] text-ink [overflow-wrap:anywhere]">{displayName}</span>
        <span className={cn(
          "max-w-full text-[11px] tabular-nums [overflow-wrap:anywhere]",
          direction === "down" ? "text-rate-down" : direction === "up" ? "text-rate-up" : "text-ink-3",
        )}>
          {direction === null ? idleLabel : `${direction === "down" ? "↓" : "↑"} ${formatClientRateCompact(rate)}`}
        </span>
      </button>
    </TooltipHint>
  );
});

export const OverviewClientStrip = memo(function OverviewClientStrip({
  devices,
  onlineCount,
  onOpenDevices,
  onSelectDevice,
}: {
  devices: DeviceInfo[];
  onlineCount: number;
  onOpenDevices: () => void;
  onSelectDevice: SelectClient;
}) {
  const stripRef = useRef<HTMLDivElement>(null);
  const [capacity, setCapacity] = useState(0);

  useLayoutEffect(() => {
    const strip = stripRef.current;
    if (!strip) return;
    const measure = (width: number) => {
      setCapacity(width > 0 ? Math.max(1, Math.floor((width + TILE_GAP) / (TILE_WIDTH + TILE_GAP))) : 0);
    };
    measure(strip.getBoundingClientRect().width);
    const observer = new ResizeObserver(([entry]) => measure(entry.contentRect.width));
    observer.observe(strip);
    return () => observer.disconnect();
  }, []);

  const ranked = useMemo(() => {
    const eligible = onlineCount ? devices.filter((device) => device.status === "online") : devices;
    // Rank from inventory totals and activity. Only mounted tiles derive display rates.
    return eligible.map((device) => ({
      device,
      active: Number((device.rx_bps || 0) + (device.tx_bps || 0) >= ACTIVE_RATE),
      traffic: (device.total_rx_bytes || 0) + (device.total_tx_bytes || 0),
    })).sort((a, b) =>
      b.active - a.active ||
      b.traffic - a.traffic ||
      Number(Boolean(b.device.hostname)) - Number(Boolean(a.device.hostname)) ||
      (a.device.hostname ?? a.device.mac).localeCompare(b.device.hostname ?? b.device.mac),
    );
  }, [devices, onlineCount]);

  return (
    <section className="flex min-w-0 flex-col gap-2" aria-label="Active clients">
      <div className="flex flex-wrap items-center justify-between gap-x-2">
        <span className="text-[11px] font-medium text-ink-3">Active clients ({onlineCount})</span>
        <button
          type="button"
          onClick={() => onOpenDevices()}
          className="cursor-pointer text-[11px] font-medium text-blue hover:underline"
        >
          All {devices.length} clients ›
        </button>
      </div>
      <div
        ref={stripRef}
        className="grid min-w-0"
        style={{
          gap: TILE_GAP,
          gridTemplateColumns: `repeat(auto-fill, minmax(min(100%, ${TILE_WIDTH}px), 1fr))`,
        }}
      >
        {ranked.slice(0, capacity).map(({ device, active }) => {
          const online = device.status === "online";
          const rx = device.rx_bps || 0;
          const tx = device.tx_bps || 0;
          const direction = online && active ? (rx >= tx ? "down" : "up") : null;
          const rate = direction === "down" ? rx : direction === "up" ? tx : 0;
          return (
            <ClientTile
              key={device.mac}
              mac={device.mac}
              hostname={device.hostname}
              vendor={device.vendor}
              iface_label={device.iface_label}
              ipv4={device.ipv4s[0]}
              online={online}
              direction={direction}
              rate={rate}
              onSelect={onSelectDevice}
            />
          );
        })}
      </div>
      {devices.length === 0 && <div className="py-4 text-[12px] text-ink-3">Discovering active clients…</div>}
    </section>
  );
});
