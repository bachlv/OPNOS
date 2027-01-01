import { TooltipHint } from "@/components/ui/tooltip";
// Layout and day ruler adapted from HomeLab OS (MIT). See THIRD_PARTY_NOTICES.md.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, CalendarDays, History, Power, RefreshCw, Search } from "@/components/ui/icons";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { cn } from "@/lib/utils";
import { friendlyHostname, formatUptimeCompact } from "@/lib/format";
import type { DeviceInfo, PresenceEvent } from "@/lib/types";
import { HardwareGlyph, inferDeviceKind } from "@/components/hardware-glyph";
import { StatusDot } from "@/components/ui/status-dot";

const desktopColumns =
  "md:grid-cols-[var(--timeline-time-width,40px)_minmax(0,1.3fr)_78px_minmax(0,1fr)_84px_minmax(0,1fr)] md:@max-[685px]/timeline:grid-cols-[var(--timeline-time-width,40px)_minmax(0,1fr)_66px_minmax(0,0.75fr)]";
const wideColumn = "hidden md:inline md:@max-[685px]/timeline:hidden";

const MAC_ADDRESS = /^(?:[0-9a-f]{2}:){5}[0-9a-f]{2}$/i;
const DATE = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
const FULL_DATE = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", year: "numeric" });
const CLOCK = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const PRECISE_CLOCK = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
const DAYS_PER_PAGE = 3;

type Entry = PresenceEvent & { id: string; at: number };
type Day = { start: number; rows: Entry[] };

interface TimelineProps {
  devices: DeviceInfo[];
  mac?: string;
  onSelectDevice: (mac?: string) => void;
  onOpenActivity: (mac: string) => void;
  onBack: () => void;
}

function deviceName(device: DeviceInfo) {
  return device.hostname?.trim()
    ? friendlyHostname(device.hostname)
    : device.ipv4s[0] || device.ipv6s[0] || device.mac;
}

function dayStart(at: number) {
  const date = new Date(at);
  return date.setHours(0, 0, 0, 0);
}

function dayLabel(start: number) {
  const now = new Date();
  const today = dayStart(now.getTime());
  const yesterday = new Date(today);
  yesterday.setDate(yesterday.getDate() - 1);
  const date = new Date(start).getFullYear() === now.getFullYear() ? DATE.format(start) : FULL_DATE.format(start);
  if (start === today) return `Today · ${date}`;
  if (start === yesterday.getTime()) return `Yesterday · ${date}`;
  return date;
}

function entryCategory(row: Entry) {
  return row.online ? "online" : "offline";
}

function groupByDay(rows: Entry[]) {
  const days = new Map<number, Day>();
  for (const row of rows) {
    const start = dayStart(row.at);
    const day = days.get(start);
    if (day) day.rows.push(row);
    else days.set(start, { start, rows: [row] });
  }
  return [...days.values()];
}

// Use local wall-clock time so ruler labels agree with the event rows across DST changes.
function dayShare(at: number) {
  const time = new Date(at);
  return (time.getHours() * 3600 + time.getMinutes() * 60 + time.getSeconds()) / 86400;
}

const tone = {
  online: "bg-ok-soft text-ok",
  offline: "bg-subtle text-ink-2",
};

function DayScale({ day, activeId, onJump }: {
  day: Day;
  activeId: string | null;
  onJump: (id: string, smooth?: boolean) => void;
}) {
  const [drag, setDrag] = useState<number | null>(null);
  const hours = Array.from({ length: 24 }, () => new Map<ReturnType<typeof entryCategory>, Entry[]>());
  for (const row of day.rows) {
    const hour = hours[new Date(row.at).getHours()];
    const category = entryCategory(row);
    const group = hour.get(category);
    if (group) group.push(row);
    else hour.set(category, [row]);
  }
  const now = Date.now();
  const max = day.start === dayStart(now) ? dayShare(now) : 1;
  const active = day.rows.find((row) => row.id === activeId) ?? day.rows[0];
  const share = drag ?? dayShare(active.at);
  const seconds = Math.min(86399, Math.round(share * 86400));
  const pad = (n: number) => String(n).padStart(2, "0");

  function scrub(y: number, ruler: HTMLDivElement) {
    const box = ruler.getBoundingClientRect();
    const share = Math.min(max, Math.max(0, 1 - (y - box.top) / box.height));
    setDrag(share);
    const best = day.rows.reduce((nearest, row) =>
      Math.abs(dayShare(row.at) - share) < Math.abs(dayShare(nearest.at) - share) ? row : nearest,
    );
    onJump(best.id, false);
  }

  return (
    <div className="flex min-h-0 flex-1 py-3" role="group" aria-label={`${dayLabel(day.start)} time scale`}>
      <div
        className="relative flex min-w-0 flex-1 cursor-ns-resize touch-none flex-col select-none"
        onPointerDown={(event) => {
          if (event.button !== 0 || (event.target as HTMLElement).closest("button")) return;
          event.currentTarget.setPointerCapture(event.pointerId);
          scrub(event.clientY, event.currentTarget);
        }}
        onPointerMove={(event) => {
          if (event.currentTarget.hasPointerCapture(event.pointerId)) scrub(event.clientY, event.currentTarget);
        }}
        onLostPointerCapture={() => setDrag(null)}
      >
        <span className="pointer-events-none absolute bottom-0 left-[70px] w-1.5 rounded-[3px] bg-blue-soft" style={{ height: `${max * 100}%` }} />
        {[...hours].reverse().map((groups, index) => {
          const hour = 23 - index;
          return (
            <div key={hour} className="flex min-h-0 flex-1">
              <span aria-hidden="true" className={cn("w-[46px] translate-y-1/2 self-end text-right text-[10px] leading-none text-ink-3 tabular-nums", hour / 24 > max && "opacity-50")}>{pad(hour)}:00</span>
              <span aria-hidden="true" className="ml-1.5 w-3.5 [background:linear-gradient(var(--o5-ink-3),var(--o5-ink-3))_left_bottom/14px_1px_no-repeat,repeating-linear-gradient(to_top,var(--border)_0_1px,transparent_1px_calc(100%/6))_right/7px_100%_no-repeat] opacity-70" />
              <div className="flex min-w-0 items-center gap-1 pl-3 lg:pl-4">
                {[...groups].map(([kind, rows]) => {
                  const label = kind === "online" ? "Online" : "Offline";
                  const name = `${pad(hour)}:00 ${label}, ${rows.length}`;
                  return (
                    <TooltipHint key={kind} content={name}>
                      <Button size="icon-xs" variant="ghost" aria-label={name}
                        className={cn("h-5 w-auto min-w-5 gap-0.5 px-1", tone[kind])}
                        onClick={() => onJump(rows[0].id)}>
                        <Power />
                        {rows.length > 1 && <span className="hidden text-[10px] tabular-nums lg:inline">{rows.length}</span>}
                      </Button>
                    </TooltipHint>
                  );
                })}
              </div>
            </div>
          );
        })}
        {day.rows.map((row) => (
          <span key={row.id} aria-hidden="true" className="pointer-events-none absolute bottom-0 left-[70px] -mb-[3px] size-1.5 rounded-[3px] bg-blue data-[kind=online]:bg-ok data-[kind=offline]:bg-ink-3" data-kind={entryCategory(row)}
            style={{ bottom: `${dayShare(row.at) * 100}%` }} />
        ))}
        <div className="pointer-events-none absolute inset-x-0 -mb-px h-0.5 bg-blue" style={{ bottom: `${share * 100}%` }}>
          <span className="absolute top-1/2 left-1 -translate-y-1/2 rounded-[5px] bg-blue px-[5px] py-[3px] text-[10px] leading-none font-semibold text-primary-foreground tabular-nums">{pad(Math.floor(seconds / 3600))}:{pad(Math.floor(seconds / 60) % 60)}:{pad(seconds % 60)}</span>
        </div>
      </div>
    </div>
  );
}

function EventRow({ row, device, open, active, toggle, onOpenActivity, onSelectDevice, target }: {
  row: Entry; device?: DeviceInfo; open: boolean; active: boolean; toggle: () => void;
  onOpenActivity: TimelineProps["onOpenActivity"]; onSelectDevice: TimelineProps["onSelectDevice"]; target: string;
}) {
  const category = entryCategory(row);
  const subject = row.hostname ? friendlyHostname(row.hostname) : device ? deviceName(device) : row.mac;
  const duration = row.online_duration_ms == null ? undefined : formatUptimeCompact(row.online_duration_ms / 1000);
  const metadata = [row.network, row.ip, duration && `Online for ${duration}`].filter(Boolean).join(" · ");
  return (
    <li data-row={row.id} className={
      "relative [--timeline-time-width:37px] [--timeline-column-gap:10px] [--timeline-row-inset:0px] [--timeline-glyph-width:28px] [--timeline-subject-gap:10px] max-md:not-last:before:pointer-events-none max-md:not-last:before:absolute max-md:not-last:before:top-[42px] max-md:not-last:before:-bottom-[9px] max-md:not-last:before:left-[60px] max-md:not-last:before:w-px max-md:not-last:before:bg-border max-md:not-last:before:content-[''] md:border-b md:border-hairline md:[--timeline-time-width:40px] md:[--timeline-column-gap:12px] md:[--timeline-row-inset:8px] md:@max-[685px]/timeline:[--timeline-column-gap:8px]"
    }>
      <button type="button" className={cn(
        "grid min-h-[52px] w-full grid-cols-[var(--timeline-time-width)_minmax(0,1fr)_auto] items-center gap-(--timeline-column-gap) text-left text-[13px] hover:bg-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring md:min-h-[42px] md:px-(--timeline-row-inset) md:text-ink-2 md:data-active:bg-selected",
        desktopColumns,
      )} aria-expanded={open} data-active={active || undefined} onClick={toggle}>
        <time dateTime={new Date(row.at).toISOString()} className="text-xs text-ink-3 tabular-nums">{CLOCK.format(row.at)}</time>
        <span className="flex min-w-0 items-center gap-(--timeline-subject-gap)">
          <span className="relative w-(--timeline-glyph-width) flex h-7 shrink-0 items-center justify-center">
            {device ? <HardwareGlyph kind={inferDeviceKind(device)} size="sm" /> : <Power className={cn("size-7 rounded-full p-1.5", tone[category])} />}
            {device && <Power className={cn("absolute -right-1 -bottom-[3px] size-4 rounded-full p-0.5 shadow-[0_0_0_2px_var(--o5-surface)]", tone[category])} />}
          </span>
          <span className="min-w-0">
            <span className="block truncate font-medium text-ink">{subject}</span>
            <span className="block truncate text-xs text-ink-3 md:hidden">{row.network || row.ip || row.mac}</span>
          </span>
        </span>
        <Badge variant={row.online ? "ok" : "offline"}>{row.online ? "Online" : "Offline"}</Badge>
        <TooltipHint content={row.network ?? undefined} passive><span className="hidden md:inline truncate">{row.network}</span></TooltipHint>
        <span className={cn(wideColumn, "truncate")}>{duration}</span>
        <TooltipHint content={row.ip ?? undefined} passive><span className={cn(wideColumn, "truncate")}>{row.ip}</span></TooltipHint>
      </button>
      {open && (
        <div className="flex ps-[calc(var(--timeline-row-inset)+var(--timeline-time-width)+var(--timeline-column-gap)+var(--timeline-glyph-width)+var(--timeline-subject-gap))] pe-[max(8px,var(--timeline-row-inset))] flex-col items-start gap-2 pt-1 pb-3 text-xs text-ink-2">
          <div className="flex min-w-0 flex-col gap-1 [overflow-wrap:anywhere]">
            <p><time className="tabular-nums">{PRECISE_CLOCK.format(row.at)}</time> · {row.mac}</p>
            {metadata && <p>{metadata}</p>}
          </div>
          {(device || !target) && (
            <div className="flex flex-wrap gap-x-3 gap-y-2">
              {device && <Button variant="outline" className="min-h-8" onClick={() => onOpenActivity(device.mac)}>Client activity</Button>}
              {!target && <Button variant="outline" className="min-h-8" onClick={() => onSelectDevice(row.mac)}>Only this device</Button>}
            </div>
          )}
        </div>
      )}
    </li>
  );
}

export function TimelineView({ devices, mac, onSelectDevice, onOpenActivity, onBack }: TimelineProps) {
  const target = mac?.toLowerCase() ?? "";
  const valid = !target || MAC_ADDRESS.test(target);
  const [date, setDate] = useState("");
  const [query, setQuery] = useState("");
  const [openId, setOpenId] = useState<string | null>(null);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [limit, setLimit] = useState(DAYS_PER_PAGE);
  const [request, setRequest] = useState(0);
  const [snapshot, setSnapshot] = useState<{ target: string; request: number; events: PresenceEvent[] | null; truncated?: boolean }>();
  const pane = useRef<HTMLDivElement>(null);
  const mobile = useRef<HTMLDivElement>(null);
  const end = useRef<HTMLDivElement>(null);
  const scrollSpace = useRef<HTMLDivElement>(null);
  const ready = snapshot?.target === target && snapshot.request === request;
  const events = ready ? snapshot.events : null;

  useEffect(() => {
    if (!valid) return;
    const controller = new AbortController();
    let timer: number | undefined;
    const endpoint = target ? `/api/timeline/presence?mac=${encodeURIComponent(target)}` : "/api/timeline/presence";
    async function load() {
      try {
        const response = await fetch(endpoint, { signal: controller.signal, cache: "no-store" });
        if (!response.ok) throw new Error("Presence request failed");
        const data: { events: PresenceEvent[]; truncated: boolean } = await response.json();
        if (!Array.isArray(data?.events)) throw new Error("Invalid presence response");
        if (!controller.signal.aborted) setSnapshot({ target, request, events: data.events, truncated: data.truncated });
      } catch {
        if (!controller.signal.aborted) setSnapshot({ target, request, events: null });
      } finally {
        if (!controller.signal.aborted) {
          timer = window.setTimeout(load, 10_000);
        }
      }
    }
    void load();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [request, target, valid]);

  const names = useMemo(() => new Map(devices.map((device) => [device.mac.toLowerCase(), device])), [devices]);
  const known = names.get(target);
  const entries = useMemo(() => (events ?? []).map((event) => ({
    ...event, at: event.ts_unix_ms, id: `${event.ts_unix_ms}-${event.mac}`,
  })), [events]);
  const deviceList = useMemo(() => {
    const list = new Map(devices.map((device) => [device.mac.toLowerCase(), {
      mac: device.mac.toLowerCase(), name: deviceName(device), device, ip: [...device.ipv4s, ...device.ipv6s].join(" "),
    }]));
    const historical = new Map<string, { mac: string; name: string; device?: DeviceInfo; ip: string }>(list);
    for (const row of entries) {
      if (!historical.has(row.mac)) historical.set(row.mac, { mac: row.mac, name: row.hostname || row.mac, ip: row.ip || "" });
    }
    return [...historical.values()].sort((a, b) =>
      Number(b.device?.status === "online") - Number(a.device?.status === "online") || a.name.localeCompare(b.name),
    );
  }, [devices, entries]);
  const search = query.trim().toLowerCase();
  const matchingDevices = deviceList.filter((device) => [device.name, device.mac, device.ip]
    .some((value) => value.toLowerCase().includes(search)));
  const allDays = useMemo(() => groupByDay(entries), [entries]);
  const selectedDate = allDays.some((day) => String(day.start) === date) ? date : "";
  const days = selectedDate ? allDays.filter((day) => String(day.start) === selectedDate) : allDays;
  const shown = days.slice(0, limit);
  const hasOlder = days.length > limit;
  const activeDay = shown.find((day) => day.rows.some((row) => row.id === activeId)) ?? shown[0];

  const syncActive = useCallback(() => {
    const el = pane.current;
    if (!el || !el.clientHeight) return;
    const top = el.getBoundingClientRect().top + 41;
    const row = [...el.querySelectorAll<HTMLElement>("[data-row]")].find((item) => item.getBoundingClientRect().bottom > top);
    setActiveId(row?.dataset.row ?? null);
  }, []);
  useEffect(() => {
    setLimit(DAYS_PER_PAGE);
    setOpenId(null);
    setActiveId(null);
    if (scrollSpace.current) scrollSpace.current.style.height = "";
    pane.current?.scrollTo({ top: 0 });
    mobile.current?.closest("main")?.scrollTo({ top: 0 });
  }, [target, selectedDate]);
  useEffect(syncActive, [entries, selectedDate, limit, syncActive]);
  useEffect(() => {
    if (!hasOlder || !end.current) return;
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) setLimit((n) => n + DAYS_PER_PAGE);
    });
    observer.observe(end.current);
    return () => observer.disconnect();
  }, [hasOlder, target, selectedDate]);

  function jump(id: string, smooth = true) {
    const el = pane.current;
    const row = el?.querySelector<HTMLElement>(`[data-row="${CSS.escape(id)}"]`);
    if (!el || !row) return;
    const top = el.scrollTop + row.getBoundingClientRect().top - el.getBoundingClientRect().top - 40;
    const missing = top - (el.scrollHeight - el.clientHeight);
    if (missing > 0 && scrollSpace.current) {
      scrollSpace.current.style.height = `${scrollSpace.current.offsetHeight + Math.ceil(missing)}px`;
    }
    setActiveId(id);
    el.scrollTo({
      top,
      behavior: smooth ? "smooth" : "instant",
    });
  }

  const viewTitle = (
    <div className="flex items-center gap-2 rounded-md bg-selected px-3 py-2 text-xs font-medium text-blue">
      <History className="size-4" aria-hidden="true" />
      Devices on/off
      <span className="ml-auto tabular-nums">{entries.length}</span>
    </div>
  );
  const dateFilter = (
    <Select value={selectedDate} onValueChange={(value) => setDate(value ?? "")}>
      <SelectTrigger aria-label="Filter by date" className="w-full">
        <SelectValue>{selectedDate ? dayLabel(Number(selectedDate)) : "All dates"}</SelectValue>
      </SelectTrigger>
      <SelectContent alignItemWithTrigger={false}>
        <SelectGroup>
          <SelectItem value="">All dates</SelectItem>
          {allDays.map((day) => <SelectItem key={day.start} value={String(day.start)}>{dayLabel(day.start)}</SelectItem>)}
        </SelectGroup>
      </SelectContent>
    </Select>
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-m-bg md:flex-row md:overflow-hidden md:bg-canvas">
      <aside className="hidden w-[184px] shrink-0 flex-col gap-4 border-r border-hairline bg-surface p-4 md:flex lg:w-56">
        {viewTitle}
        {dateFilter}
        <div className="flex min-h-0 flex-1 flex-col gap-2 border-t border-hairline pt-4">
          <div className="relative">
            <Search aria-hidden="true" className="pointer-events-none absolute top-2 left-2 size-3.5 text-ink-3" />
            <Input type="search" aria-label="Filter devices" placeholder="Filter devices" value={query}
              onChange={(event) => setQuery(event.target.value)} className="pl-7" />
          </div>
          <div role="group" aria-label="Devices" className="flex flex-col gap-0.5 overflow-y-auto">
            <Button variant="ghost" aria-pressed={!target} onClick={() => onSelectDevice()}
              className={cn("h-9 justify-start px-3", !target && "bg-selected text-blue")}>All devices</Button>
            {matchingDevices.map((device) => {
              const selected = device.mac === target;
              return (
                <Button key={device.mac} variant="ghost" aria-pressed={selected}
                  onClick={() => onSelectDevice(selected ? undefined : device.mac)}
                  className={cn("h-9 min-w-0 justify-start px-3", selected && "bg-selected text-blue")}>
                  <span className="flex size-7 items-center justify-center [&_svg]:size-7!">
                    {device.device ? <HardwareGlyph kind={inferDeviceKind(device.device)} size="sm" dim={device.device.status !== "online"} /> : <History className="size-4" />}
                  </span>
                  <TooltipHint content={device.name} passive><span className="truncate">{device.name}</span></TooltipHint>
                  {device.device && <StatusDot tone={device.device.status === "online" ? "ok" : "offline"} size="xs" />}
                </Button>
              );
            })}
          </div>
        </div>
      </aside>

      {activeDay && (
        <aside className="hidden w-[150px] shrink-0 flex-col border-r border-hairline bg-surface pb-3 md:flex lg:w-52">
          <Select value={String(activeDay.start)} onValueChange={(value) => {
            const day = shown.find((item) => String(item.start) === value);
            if (day) jump(day.rows[0].id);
          }}>
            <SelectTrigger aria-label="Jump to date" className="w-full rounded-none border-0 bg-transparent px-3 data-[size=default]:h-10">
              <CalendarDays aria-hidden="true" />
              <SelectValue><span className="truncate">{dayLabel(activeDay.start)}</span></SelectValue>
            </SelectTrigger>
            <SelectContent alignItemWithTrigger={false}>
              <SelectGroup>{shown.map((day) => <SelectItem key={day.start} value={String(day.start)}>{dayLabel(day.start)}</SelectItem>)}</SelectGroup>
            </SelectContent>
          </Select>
          <DayScale key={activeDay.start} day={activeDay} activeId={activeId} onJump={jump} />
        </aside>
      )}

      <div ref={pane} onScroll={syncActive} className="@container/timeline min-w-0 flex-1 px-4 md:overflow-y-auto lg:px-5">
        <div ref={mobile} className="flex flex-col gap-4 pt-3 md:hidden">
          <div className="grid grid-cols-[auto_1fr_auto] items-center">
            <Button variant="secondary" size="icon-lg" aria-label="Back to console" onClick={onBack}><ArrowLeft /></Button>
            <h1 className="text-center text-sm font-semibold">Timeline</h1>
            <Button variant="ghost" size="icon-lg" aria-label="Refresh timeline" disabled={!ready || !valid} onClick={() => setRequest((n) => n + 1)}><RefreshCw /></Button>
          </div>
          {viewTitle}
          <Select value={target} onValueChange={(value) => onSelectDevice(value || undefined)}>
            <SelectTrigger aria-label="Devices" className="w-full data-[size=default]:h-9">
              <SelectValue>{known ? deviceName(known) : target || "All devices"}</SelectValue>
            </SelectTrigger>
            <SelectContent alignItemWithTrigger={false}>
              <SelectGroup>
                <SelectItem value="">All devices</SelectItem>
                {target && !known && <SelectItem value={target}>{valid ? target : "Invalid device address"}</SelectItem>}
                {deviceList.map((device) => (
                  <SelectItem key={device.mac} value={device.mac}>{device.name}</SelectItem>
                ))}
              </SelectGroup>
            </SelectContent>
          </Select>
          {dateFilter}
        </div>
        <div className="hidden md:block"><h1 className="sr-only">Timeline</h1></div>
        {target && valid && (
          <div className="flex flex-wrap items-center gap-2 pt-3 text-sm font-semibold text-ink">
            {known && <HardwareGlyph kind={inferDeviceKind(known)} size="sm" />}
            <span className="truncate">{known ? deviceName(known) : target}</span>
            {known && <Button variant="link" onClick={() => onOpenActivity(known.mac)}>Client activity</Button>}
            <Button variant="link" onClick={() => onSelectDevice()}>All devices</Button>
          </div>
        )}
        {shown.map((day) => (
          <section key={day.start} aria-label={dayLabel(day.start)}>
            <div className={cn(
              "mt-3 flex h-10 items-center px-1 text-[13px] md:sticky md:top-0 md:z-[2] md:mt-0 md:grid md:gap-x-3 md:border-b md:border-border md:bg-canvas md:px-2 md:text-[12px] md:text-ink-3 md:@max-[685px]/timeline:gap-2",
              desktopColumns,
            )}>
              <h2 className="truncate font-semibold text-ink md:col-span-2">{dayLabel(day.start)} <span className="ml-1 font-normal text-ink-3">{day.rows.length} entries</span></h2>
              <span className="hidden md:inline">Status</span>
              <span className="hidden md:inline">Network</span>
              <span className={wideColumn}>Online for</span>
              <span className={wideColumn}>IP</span>
            </div>
            <Card className="gap-0 px-3 py-1 md:rounded-none md:bg-transparent md:p-0 md:ring-0">
              <ol>{day.rows.map((row) => <EventRow key={row.id} row={row} device={row.mac ? names.get(row.mac) : undefined}
                active={row.id === (activeId ?? shown[0]?.rows[0].id)} open={row.id === openId}
                toggle={() => setOpenId(row.id === openId ? null : row.id)}
                target={target} onSelectDevice={onSelectDevice} onOpenActivity={onOpenActivity} />)}</ol>
            </Card>
          </section>
        ))}
        <footer className="flex flex-col items-center gap-2 py-6 text-center text-xs text-ink-3">
          {!valid && <p role="alert">Invalid device address. Choose a device to view its timeline.</p>}
          {valid && !ready && <p role="status">Loading device transitions…</p>}
          {valid && ready && !events && <p role="alert" className="text-bad">Device transitions could not be loaded.</p>}
          {valid && ready && events && shown.length === 0 && <p>No recorded device transitions for this selection.</p>}
          {hasOlder && <Button variant="outline" onClick={() => setLimit((n) => n + DAYS_PER_PAGE)}>Load older dates</Button>}
          {valid && ready && <Button variant="outline" className={events ? "hidden md:inline-flex" : undefined} onClick={() => setRequest((n) => n + 1)}>
            <RefreshCw data-icon="inline-start" />{events ? "Refresh timeline" : "Retry"}
          </Button>}
          {valid && ready && <p>Local time · Up to seven days of network presence detected by the router.
            {snapshot.truncated && " Showing the newest 5,000 events."}</p>}
        </footer>
        <div ref={end} className="h-px" aria-hidden="true" />
        <div ref={scrollSpace} className="hidden md:block" aria-hidden="true" />
      </div>
    </div>
  );
}
