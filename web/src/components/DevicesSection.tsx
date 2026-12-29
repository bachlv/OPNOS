import { useMemo, useState } from "react";
import { Laptop, Search } from "lucide-react";
import { formatLeaseExpiry } from "../format";
import type { DeviceInfo } from "../types";

const BASE_FILTERS = ["All", "LAN", "IoT", "NAS", "PRXMX"];

interface DevicesSectionProps {
  devices: DeviceInfo[];
}

export function DevicesSection({ devices }: DevicesSectionProps) {
  const [query, setQuery] = useState("");
  const [selectedFilter, setSelectedFilter] = useState("All");

  const filterPills = useMemo(() => {
    const extras = new Set<string>();
    for (const d of devices) {
      if (d.iface_label && !BASE_FILTERS.includes(d.iface_label)) {
        extras.add(d.iface_label);
      }
    }
    return [...BASE_FILTERS, ...Array.from(extras).sort()];
  }, [devices]);

  const countsByLabel = useMemo(() => {
    const map: Record<string, number> = { All: devices.length };
    for (const d of devices) {
      map[d.iface_label] = (map[d.iface_label] ?? 0) + 1;
    }
    return map;
  }, [devices]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return devices.filter((d) => {
      if (selectedFilter !== "All" && d.iface_label !== selectedFilter) {
        return false;
      }
      if (!q) return true;
      return (
        (d.hostname?.toLowerCase().includes(q) ?? false) ||
        (d.vendor?.toLowerCase().includes(q) ?? false) ||
        d.mac.toLowerCase().includes(q) ||
        d.iface_label.toLowerCase().includes(q) ||
        d.ipv4s.some((ip) => ip.toLowerCase().includes(q)) ||
        d.ipv6s.some((ip) => ip.toLowerCase().includes(q))
      );
    });
  }, [devices, query, selectedFilter]);

  const onlineCount = useMemo(
    () => devices.filter((d) => d.status === "online").length,
    [devices]
  );

  return (
    <section className="rounded-2xl border border-slate-200/80 bg-white shadow-sm dark:border-slate-800/80 dark:bg-slate-900/70">
      <div className="flex flex-col gap-3 border-b border-slate-200/80 p-4 sm:flex-row sm:items-center sm:justify-between dark:border-slate-800/80">
        <div className="flex items-center gap-2">
          <Laptop className="h-4 w-4 text-violet-500" />
          <h2 className="text-sm font-semibold uppercase tracking-wider text-slate-600 dark:text-slate-300">
            Active Devices
          </h2>
          <span className="rounded-full bg-emerald-500/10 px-2 py-0.5 text-xs font-medium text-emerald-700 tabular-nums dark:text-emerald-300">
            {onlineCount} online
          </span>
          <span className="text-xs text-slate-400 tabular-nums">/ {devices.length} total</span>
        </div>

        <div className="relative w-full sm:w-72">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search host, IP, MAC, vendor…"
            className="w-full rounded-xl border border-slate-200 bg-slate-50 py-1.5 pl-9 pr-3 text-sm text-slate-900 placeholder:text-slate-400 focus:border-emerald-500 focus:outline-none dark:border-slate-700/80 dark:bg-slate-800/70 dark:text-white dark:placeholder:text-slate-500"
          />
        </div>
      </div>

      {/* Interface Filter Pills */}
      <div className="flex flex-wrap items-center gap-1.5 border-b border-slate-100 px-4 py-2.5 dark:border-slate-800/60">
        {filterPills.map((label) => {
          const count = countsByLabel[label] ?? 0;
          const active = selectedFilter === label;
          return (
            <button
              key={label}
              type="button"
              onClick={() => setSelectedFilter(label)}
              className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-medium transition ${
                active
                  ? "bg-slate-900 text-white dark:bg-emerald-500 dark:text-slate-950"
                  : "bg-slate-100 text-slate-600 hover:bg-slate-200/80 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700"
              }`}
            >
              <span>{label}</span>
              <span
                className={`text-[10px] tabular-nums ${
                  active ? "opacity-80" : "text-slate-400 dark:text-slate-500"
                }`}
              >
                {count}
              </span>
            </button>
          );
        })}
      </div>

      {/* Table */}
      <div className="overflow-x-auto">
        <table className="w-full text-left text-sm">
          <thead>
            <tr className="border-b border-slate-100 text-xs font-medium uppercase tracking-wider text-slate-400 dark:border-slate-800/80 dark:text-slate-500">
              <th className="px-4 py-3">Device</th>
              <th className="px-4 py-3">Interface</th>
              <th className="px-4 py-3">IP Addresses</th>
              <th className="px-4 py-3">MAC</th>
              <th className="px-4 py-3">Lease Expiry</th>
              <th className="px-4 py-3 text-right">Status</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100 dark:divide-slate-800/60">
            {filtered.length === 0 ? (
              <tr>
                <td colSpan={6} className="px-4 py-8 text-center text-sm text-slate-400">
                  No matching devices found.
                </td>
              </tr>
            ) : (
              filtered.map((dev) => (
                <tr
                  key={dev.mac}
                  className="transition hover:bg-slate-50/80 dark:hover:bg-slate-800/40"
                >
                  <td className="px-4 py-3">
                    <div className="font-medium text-slate-900 dark:text-white">
                      {dev.hostname ?? "Unknown host"}
                    </div>
                    {dev.vendor && (
                      <div className="text-xs text-slate-400 dark:text-slate-500">
                        {dev.vendor}
                      </div>
                    )}
                  </td>
                  <td className="px-4 py-3">
                    <span className="inline-flex items-center rounded-md bg-slate-100 px-2 py-0.5 text-xs font-medium text-slate-700 dark:bg-slate-800 dark:text-slate-300">
                      {dev.iface_label}
                    </span>
                  </td>
                  <td className="px-4 py-3 font-mono text-xs tabular-nums">
                    <div className="space-y-0.5">
                      {dev.ipv4s.map((ip) => (
                        <div key={ip} className="text-slate-800 dark:text-slate-200">
                          {ip}
                        </div>
                      ))}
                      {dev.ipv6s.slice(0, 2).map((ip) => (
                        <div key={ip} className="text-[11px] text-slate-400 dark:text-slate-500">
                          {ip}
                        </div>
                      ))}
                    </div>
                  </td>
                  <td className="px-4 py-3 font-mono text-xs text-slate-500 tabular-nums dark:text-slate-400">
                    {dev.mac}
                  </td>
                  <td className="px-4 py-3 text-xs text-slate-500 tabular-nums dark:text-slate-400">
                    {formatLeaseExpiry(dev.lease_expiry_unix)}
                  </td>
                  <td className="px-4 py-3 text-right">
                    <span
                      className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-medium ${
                        dev.status === "online"
                          ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                          : "bg-slate-200/70 text-slate-500 dark:bg-slate-800 dark:text-slate-400"
                      }`}
                    >
                      <span
                        className={`h-1.5 w-1.5 rounded-full ${
                          dev.status === "online" ? "bg-emerald-500" : "bg-slate-400"
                        }`}
                      />
                      {dev.status === "online" ? "Online" : "Stale"}
                    </span>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </section>
  );
}
