import { useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { PlotTooltip } from "@/components/ui/tooltip";
import { formatBps, formatTimeShort } from "@/lib/format";

function inspectWithKeys(event: KeyboardEvent, index: number | null, count: number, select: (index: number | null) => void) {
  if (event.key === "Escape") {
    select(null);
    return;
  }
  if (count === 0 || (event.key !== "ArrowLeft" && event.key !== "ArrowRight")) return;
  event.preventDefault();
  const step = event.key === "ArrowLeft" ? -1 : 1;
  const next = index === null ? (step < 0 ? count - 1 : 0) : index + step;
  select(Math.max(0, Math.min(count - 1, next)));
}

export interface ThroughputPoint {
  ts: number;
  rx: number;
  tx: number;
}

export const RANGE_WINDOW_MS: Record<"2m" | "15m" | "1h" | "6h" | "24h", number> = {
  "2m": 2 * 60_000,
  "15m": 15 * 60_000,
  "1h": 60 * 60_000,
  "6h": 6 * 60 * 60_000,
  "24h": 24 * 60 * 60_000,
};

export const SYSTEM_RANGE_MAX_GAP_MS: Record<"2m" | "15m" | "1h" | "6h" | "24h", number> = {
  "2m": 15_000,
  "15m": 15_000,
  "1h": 30_000,
  "6h": 90_000,
  "24h": 360_000,
};

export const CLIENT_RANGE_MAX_GAP_MS: Record<"15m" | "1h" | "6h" | "24h", number> = {
  "15m": 65_000,
  "1h": 65_000,
  "6h": 320_000,
  "24h": 960_000,
};

export function throughputWindow(
  first: number | undefined,
  latest: number | undefined,
  windowMs?: number,
): [number, number] {
  const now = Date.now();
  if (first === undefined || latest === undefined) {
    return [now - (windowMs !== undefined && Number.isFinite(windowMs) && windowMs > 0 ? windowMs : 120_000), now];
  }
  if (windowMs === undefined || !Number.isFinite(windowMs) || windowMs <= 0) {
    return [Math.min(first, latest - 1_000), latest];
  }

  // During healthy live streaming or large clock skew, anchor to the last measured point.
  // After a brief disconnect, leave the right edge at the current time to show the gap.
  const grace = Math.min(15_000, Math.max(5_000, Math.round(windowMs * 0.05)));
  const lag = now - latest;
  const end = lag > grace && lag < windowMs ? now : latest;
  return [end - windowMs, end];
}

interface DualBarSlot {
  x: number;
  down: number;
  up: number;
  ts: number;
  measured: boolean;
}

/**
 * Exact Mirrored Vertical Bar Throughput Histogram — Ported from HomeLab OS DualAreaChart (MIT).
 * Dense 2px vertical bars (3px pitch):
 *   - Upload (TX): BLUE (--rate-up) growing UPWARD from center baseline
 *   - Download (RX): GREEN (--rate-down) growing DOWNWARD from center baseline
 * Sqrt scaling keeps low background activity legible alongside gigabit bursts.
 * Every bar and every x-axis tick is positioned in the exact same [windowStart, windowEnd] domain.
 */
export function DualBarChart({
  data,
  windowMs,
  maxGapMs,
  height = 244,
  includeSeconds = false,
  minScale = 10_000,
  emptyText = "Waiting for live telemetry…",
}: {
  data: ThroughputPoint[];
  windowMs?: number;
  maxGapMs?: number;
  height?: number;
  includeSeconds?: boolean;
  minScale?: number;
  emptyText?: string;
}) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const tooltipId = useId();
  const [measuredW, setMeasuredW] = useState(760);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  useLayoutEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const sync = () => {
      const w = Math.round(el.getBoundingClientRect().width);
      if (w > 48) setMeasuredW(w);
    };
    sync();
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const xAxisH = 22;
  const svgH = Math.max(72, height - xAxisH);

  const { pitch, barW, slotCount, bars, hasMeasured, midY, downPath, upPath, xLabels } = useMemo(() => {
    const pitchPx = 3;
    const widthPx = 2;
    const slots = Math.max(24, Math.floor((measuredW + 1) / pitchPx));

    const valid: ThroughputPoint[] = [];
    let isSorted = true;
    let prevTs = -Infinity;
    for (let i = 0; i < data.length; i++) {
      const p = data[i];
      if (!Number.isFinite(p.ts) || p.ts <= 0) continue;
      const rx = Number.isFinite(p.rx) && p.rx >= 0 ? p.rx : 0;
      const tx = Number.isFinite(p.tx) && p.tx >= 0 ? p.tx : 0;
      if (p.ts < prevTs) isSorted = false;
      prevTs = p.ts;
      valid.push({ ts: p.ts, rx, tx });
    }
    if (!isSorted) {
      valid.sort((a, b) => a.ts - b.ts);
    }

    const [windowStart, windowEnd] = throughputWindow(
      valid[0]?.ts,
      valid[valid.length - 1]?.ts,
      windowMs,
    );
    const hasFixedWindow = typeof windowMs === "number" && Number.isFinite(windowMs) && windowMs > 0;

    const spanMs = Math.max(1, windowEnd - windowStart);

    const built: DualBarSlot[] = Array.from({ length: slots }, (_, i) => ({
      x: i * pitchPx + 1,
      down: -1,
      up: -1,
      ts: 0,
      measured: false,
    }));

    // Map each point into its true timestamp bucket on the uniform [windowStart, windowEnd] grid.
    for (let i = 0; i < valid.length; i++) {
      const p = valid[i];
      if (p.ts < windowStart || p.ts > windowEnd) continue;
      const rawIdx = Math.floor(((p.ts - windowStart) / spanMs) * slots);
      const slotIdx = Math.max(0, Math.min(slots - 1, rawIdx));
      const slot = built[slotIdx];
      if (!slot.measured) {
        slot.down = p.rx;
        slot.up = p.tx;
        slot.ts = p.ts;
        slot.measured = true;
      } else {
        if (p.rx > slot.down) slot.down = p.rx;
        if (p.tx > slot.up) slot.up = p.tx;
        if (p.ts > slot.ts) slot.ts = p.ts;
      }
    }

    // Bridge sub-sample empty slots strictly between consecutive measured samples within one
    // rollup interval so 10s SQLite rollups and 1s/5s RAM samples blend seamlessly without
    // comb gaps, while preserving real outages, idle periods, and pre-history empty regions.
    const effectiveMaxGapMs =
      typeof maxGapMs === "number" && maxGapMs > 0
        ? maxGapMs
        : hasFixedWindow
          ? Math.max(15_000, Math.round(windowMs / 60))
          : Math.max(15_000, Math.round(spanMs / 60));

    let prevMeasured = -1;
    for (let i = 0; i < slots; i++) {
      if (!built[i].measured) continue;
      if (prevMeasured >= 0 && i - prevMeasured > 1) {
        const left = built[prevMeasured];
        const right = built[i];
        const dt = right.ts - left.ts;
        if (dt > 0 && dt <= effectiveMaxGapMs) {
          const gap = i - prevMeasured;
          for (let m = prevMeasured + 1; m < i; m++) {
            const t = (m - prevMeasured) / gap;
            built[m].down = left.down + (right.down - left.down) * t;
            built[m].up = left.up + (right.up - left.up) * t;
            built[m].ts = Math.round(windowStart + ((m + 0.5) / slots) * spanMs);
            built[m].measured = true;
          }
        }
      }
      prevMeasured = i;
    }

    let maxDown = 0;
    let maxUp = 0;
    let anyMeasured = false;
    for (let i = 0; i < slots; i++) {
      const b = built[i];
      if (!b.measured) continue;
      anyMeasured = true;
      if (b.down > maxDown) maxDown = b.down;
      if (b.up > maxUp) maxUp = b.up;
    }
    const maxAll = Math.max(minScale, maxDown, maxUp);

    const center = Math.round(svgH / 2);
    const halfH = Math.max(12, center - 8);
    const barH = (val: number) =>
      val <= 0 ? 0 : Math.max(2, Math.sqrt(Math.min(1, val / maxAll)) * halfH);

    const dPath = built
      .map((b) => {
        if (!b.measured) return "";
        const h = barH(b.down);
        return h > 0 ? `M${b.x} ${center + 2}v${h.toFixed(1)}` : "";
      })
      .join("");

    const uPath = built
      .map((b) => {
        if (!b.measured) return "";
        const h = barH(b.up);
        return h > 0 ? `M${b.x} ${center - 2}v${(-h).toFixed(1)}` : "";
      })
      .join("");

    // Derive evenly spaced X labels from the exact same [windowStart, windowEnd] domain.
    const labels: string[] = [];
    if (anyMeasured || hasFixedWindow) {
      const tickCount = measuredW < 420 ? 3 : 5;
      for (let k = 0; k < tickCount; k++) {
        if (k === tickCount - 1) {
          labels.push("Now");
        } else {
          const tickTs = Math.round(windowStart + (k / (tickCount - 1)) * spanMs);
          labels.push(formatTimeShort(tickTs, includeSeconds));
        }
      }
    }

    return {
      pitch: pitchPx,
      barW: widthPx,
      slotCount: slots,
      bars: built,
      hasMeasured: anyMeasured,
      midY: center,
      downPath: dPath,
      upPath: uPath,
      xLabels: labels,
    };
  }, [data, windowMs, maxGapMs, measuredW, svgH, includeSeconds, minScale]);

  const activeBar = hoverIdx !== null && bars[hoverIdx]?.measured ? bars[hoverIdx] : null;

  const handlePointer = (e: PointerEvent<SVGSVGElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
    setHoverIdx(Math.max(0, Math.min(slotCount - 1, Math.floor((ratio * measuredW) / pitch))));
  };

  return (
    <div
      className="relative flex w-full shrink-0 select-none flex-col overflow-hidden"
      style={{ height, minHeight: height }}
    >
      <div ref={wrapRef} className="relative w-full shrink-0" style={{ height: svgH }}>
        {!hasMeasured && (
          <span className="pointer-events-none absolute inset-0 flex items-center justify-center text-[12px] text-ink-3">
            <span className="bg-canvas px-2">{emptyText}</span>
          </span>
        )}
        <svg
          role="img"
          aria-label="Live throughput mirrored histogram: upload above baseline in blue, download below baseline in green"
          aria-description="Use the arrow keys to inspect readings."
          aria-describedby={activeBar ? tooltipId : undefined}
          tabIndex={0}
          viewBox={`0 0 ${measuredW} ${svgH}`}
          width="100%"
          height={svgH}
          style={{ height: svgH }}
          preserveAspectRatio="none"
          fill="none"
          className="block w-full cursor-crosshair touch-pan-y"
          onPointerMove={handlePointer}
          onPointerDown={(event) => {
            if (event.pointerType === "touch") event.currentTarget.focus({ preventScroll: true });
            handlePointer(event);
          }}
          onPointerLeave={(event) => { if (event.pointerType !== "touch") setHoverIdx(null); }}
          onPointerCancel={() => setHoverIdx(null)}
          onBlur={() => setHoverIdx(null)}
          onKeyDown={event => inspectWithKeys(event, hoverIdx, slotCount, setHoverIdx)}
        >
          <line
            x1={0}
            y1={Math.round(midY * 0.5)}
            x2={measuredW}
            y2={Math.round(midY * 0.5)}
            stroke="var(--o5-hairline)"
            strokeWidth={1}
            strokeDasharray="3 4"
            vectorEffect="non-scaling-stroke"
          />
          <line
            x1={0}
            y1={midY}
            x2={measuredW}
            y2={midY}
            stroke="var(--o5-border)"
            strokeWidth={1}
            vectorEffect="non-scaling-stroke"
          />
          <line
            x1={0}
            y1={Math.round(svgH - midY * 0.5)}
            x2={measuredW}
            y2={Math.round(svgH - midY * 0.5)}
            stroke="var(--o5-hairline)"
            strokeWidth={1}
            strokeDasharray="3 4"
            vectorEffect="non-scaling-stroke"
          />
          {downPath && (
            <path
              d={downPath}
              stroke="var(--rate-down)"
              strokeWidth={barW}
              strokeLinecap="butt"
              shapeRendering="crispEdges"
              vectorEffect="non-scaling-stroke"
            />
          )}
          {upPath && (
            <path
              d={upPath}
              stroke="var(--rate-up)"
              strokeWidth={barW}
              strokeLinecap="butt"
              shapeRendering="crispEdges"
              vectorEffect="non-scaling-stroke"
            />
          )}
          {activeBar && (
            <line
              x1={activeBar.x}
              y1={2}
              x2={activeBar.x}
              y2={svgH - 2}
              stroke="var(--o5-ink-3)"
              strokeWidth={1}
              strokeDasharray="2 3"
              vectorEffect="non-scaling-stroke"
            />
          )}
        </svg>

        {activeBar && (
          <PlotTooltip id={tooltipId} x={activeBar.x / measuredW * 100} y={25} className="gap-2.5 text-[11px]">
            {activeBar.ts > 0 && (
              <span className="text-ink-2">
                {formatTimeShort(activeBar.ts, true)}
              </span>
            )}
            <span className="font-medium text-rate-up">
              ↑ {formatBps(activeBar.up)}
            </span>
            <span className="font-medium text-rate-down">
              ↓ {formatBps(activeBar.down)}
            </span>
          </PlotTooltip>
        )}
      </div>

      {/* Always rendered with fixed height so switching ranges never shifts vertical layout */}
      <div
        className="tabular-nums flex shrink-0 items-end justify-between gap-1 whitespace-nowrap text-[11px] leading-none text-ink-3"
        style={{ height: xAxisH }}
      >
        {xLabels.length > 0 ? (
          xLabels.map((lbl, i) => <span key={i}>{lbl}</span>)
        ) : (
          <span aria-hidden="true">&nbsp;</span>
        )}
      </div>
    </div>
  );
}

/**
 * 24-Segment WAN Line Health Bar — Exact HomeLab OS IspHealthBar (MIT).
 */
export interface HealthSegment {
  status: "ok" | "degraded" | "outage" | "unknown";
  tip: string;
}

export function LineHealthBar({ segments }: { segments: HealthSegment[] }) {
  const tooltipId = useId();
  const [active, setActive] = useState<number | null>(null);
  const current = active === null ? undefined : segments[active];
  return (
    <div className="relative flex h-[6px] gap-[1.5px] rounded-full"
      role="img" aria-label="WAN link health" aria-description="Use the arrow keys to inspect each period."
      aria-describedby={current ? tooltipId : undefined} tabIndex={0}
      onPointerLeave={event => { if (event.pointerType !== "touch") setActive(null); }}
      onPointerCancel={() => setActive(null)}
      onBlur={() => setActive(null)}
      onKeyDown={event => inspectWithKeys(event, active, segments.length, setActive)}>
      {segments.map((slot, idx) => {
        const color =
          slot.status === "outage"
            ? "var(--o5-bad)"
            : slot.status === "degraded"
              ? "var(--o5-warn)"
              : slot.status === "unknown"
                ? "var(--o5-border)"
                : "var(--o5-ok)";
        return (
          <div
            key={idx}
            className="flex-1 rounded-[1px] first:rounded-l-full last:rounded-r-full"
            onPointerEnter={() => setActive(idx)}
            onPointerDown={event => {
              if (event.pointerType === "touch") event.currentTarget.parentElement?.focus({ preventScroll: true });
              setActive(idx);
            }}
            style={{ background: color }}
          />
        );
      })}
      {current && active !== null && (
        <PlotTooltip id={tooltipId} x={(active + 0.5) / segments.length * 100} y={50}>{current.tip}</PlotTooltip>
      )}
    </div>
  );
}

/**
 * Crisp 2px Mirrored Vertical Bar Mini Sparkline — Ported from HomeLab OS InlineSparkline (MIT).
 */
export function MiniSparkline({
  values,
  upValues,
  color = "var(--rate-down)",
  upColor = "var(--rate-up)",
  width = 80,
  height = 22,
}: {
  values: number[];
  upValues?: number[];
  color?: string;
  upColor?: string;
  width?: number;
  height?: number;
}) {
  const safe = values.map((v) => (Number.isFinite(v) && v >= 0 ? v : 0));
  const hasUp = upValues !== undefined;
  const safeUp = hasUp ? upValues.map((v) => (Number.isFinite(v) && v >= 0 ? v : 0)) : [];
  const max = Math.max(0.01, ...safe, ...safeUp);
  const pitch = 3;
  const slots = Math.max(6, Math.floor((width + 1) / pitch));
  const seriesLen = Math.max(safe.length, safeUp.length);

  const pickVal = (arr: number[], slotIdx: number): number | null => {
    if (arr.length === 0) return null;
    if (arr.length >= slots) {
      const start = Math.floor((slotIdx / slots) * arr.length);
      const end = Math.max(start + 1, Math.floor(((slotIdx + 1) / slots) * arr.length));
      let best = 0;
      for (let k = start; k < Math.min(arr.length, end); k++) {
        if (arr[k] > best) best = arr[k];
      }
      return best;
    }
    const idx = slotIdx - (slots - seriesLen);
    return idx < 0 || idx >= arr.length ? null : arr[idx];
  };

  const mid = Math.round(height / 2);

  const downD = Array.from({ length: slots }, (_, i) => {
    const v = pickVal(safe, i);
    if (v === null) return "";
    const x = i * pitch + 1;
    if (hasUp) {
      const h = v > 0 ? Math.max(1.5, Math.sqrt(v / max) * (mid - 2)) : 0;
      return h > 0 ? `M${x} ${mid + 1}v${h.toFixed(1)}` : "";
    }
    const h = v > 0 ? Math.max(2, (v / max) * (height - 4)) : 1;
    return `M${x} ${height - 1}v${(-h).toFixed(1)}`;
  }).join("");

  const upD = hasUp
    ? Array.from({ length: slots }, (_, i) => {
        const v = pickVal(safeUp, i);
        if (v === null) return "";
        const h = v > 0 ? Math.max(1.5, Math.sqrt(v / max) * (mid - 2)) : 0;
        return h > 0 ? `M${i * pitch + 1} ${mid - 1}v${(-h).toFixed(1)}` : "";
      }).join("")
    : "";

  const peakDown = safe.length > 0 ? Math.max(...safe) : 0;
  const peakUp = safeUp.length > 0 ? Math.max(...safeUp) : 0;

  return (
    <svg
      role={hasUp ? "img" : undefined}
      aria-label={hasUp ? "Live rate sparkline: upload above baseline in blue, download below baseline in green" : undefined}
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      fill="none"
      className="shrink-0"
    >
      <line
        x1={0}
        y1={hasUp ? mid : height - 0.5}
        x2={width}
        y2={hasUp ? mid : height - 0.5}
        stroke="var(--o5-hairline)"
        strokeWidth={1}
      />
      {downD && (
        <path
          d={downD}
          stroke={color}
          strokeWidth={2}
          strokeLinecap="butt"
          shapeRendering="crispEdges"
          opacity={peakDown > 0 ? 0.92 : 0.35}
        />
      )}
      {upD && (
        <path
          d={upD}
          stroke={upColor}
          strokeWidth={2}
          strokeLinecap="butt"
          shapeRendering="crispEdges"
          opacity={peakUp > 0 ? 0.9 : 0.35}
        />
      )}
    </svg>
  );
}

/** Canonical alias matching HomeLab OS InlineSparkline */
export const InlineSparkline = MiniSparkline;

/** Interactive RTT Trend Sparkline for Gateways View */
export function LatencySparkline({
  values,
  timestamps,
  tone = "ok",
  height = 54,
}: {
  values: number[];
  timestamps?: number[];
  tone?: "ok" | "warn" | "bad";
  height?: number;
}) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const uid = useId().replace(/:/g, "");
  const [width, setWidth] = useState(260);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  useLayoutEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const sync = () => {
      const w = Math.round(el.getBoundingClientRect().width);
      if (w > 40) setWidth(w);
    };
    sync();
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const strokeColor =
    tone === "bad" ? "var(--o5-bad)" : tone === "warn" ? "var(--o5-warn)" : "var(--o5-blue)";

  const { line, area, pts } = useMemo(() => {
    if (values.length === 0) {
      return { line: "", area: "", pts: [] as Array<{ x: number; y: number; v: number }> };
    }
    const padX = 2;
    const padY = 6;
    const plotW = Math.max(20, width - padX * 2);
    const plotH = Math.max(20, height - padY * 2);
    const min = Math.min(...values);
    const max = Math.max(...values);
    const span = Math.max(max - min, Math.max(max * 0.25, 1));
    const yMin = Math.max(0, min - span * 0.15);
    const yMax = max + span * 0.15;

    const mapped = values.map((v, i) => ({
      x: values.length <= 1 ? padX + plotW : padX + (i / (values.length - 1)) * plotW,
      y: padY + plotH - ((v - yMin) / Math.max(0.01, yMax - yMin)) * plotH,
      v,
    }));

    const l = mapped
      .map((p, i) => `${i === 0 ? "M" : "L"}${p.x.toFixed(1)} ${p.y.toFixed(1)}`)
      .join("");
    const a =
      mapped.length >= 2
        ? `${l}L${mapped[mapped.length - 1].x.toFixed(1)} ${(height - 1).toFixed(1)}L${mapped[0].x.toFixed(1)} ${(height - 1).toFixed(1)}Z`
        : "";
    return { line: l, area: a, pts: mapped };
  }, [values, width, height]);

  const active = hoverIdx !== null && pts[hoverIdx] ? pts[hoverIdx] : null;
  const activeTs = hoverIdx !== null && timestamps ? timestamps[hoverIdx] : undefined;
  const tooltipId = `lat-${uid}-reading`;
  const inspect = (event: PointerEvent<SVGSVGElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (event.clientX - rect.left) / Math.max(1, rect.width)));
    setHoverIdx(Math.round(ratio * (pts.length - 1)));
  };

  return (
    <div ref={wrapRef} className="relative w-full select-none" style={{ height }}>
      {pts.length < 2 ? (
        <div className="flex h-full items-center justify-center rounded-sm bg-subtle/50 text-[11px] text-ink-3">
          Collecting RTT samples…
        </div>
      ) : (
        <>
          <svg
            role="img"
            aria-label="Gateway round-trip latency"
            aria-description="Use the arrow keys to inspect readings."
            aria-describedby={active ? tooltipId : undefined}
            tabIndex={0}
            viewBox={`0 0 ${width} ${height}`}
            width={width}
            height={height}
            className="block w-full cursor-crosshair touch-pan-y"
            onPointerMove={inspect}
            onPointerDown={event => {
              if (event.pointerType === "touch") event.currentTarget.focus({ preventScroll: true });
              inspect(event);
            }}
            onPointerLeave={event => { if (event.pointerType !== "touch") setHoverIdx(null); }}
            onPointerCancel={() => setHoverIdx(null)}
            onBlur={() => setHoverIdx(null)}
            onKeyDown={event => inspectWithKeys(event, hoverIdx, pts.length, setHoverIdx)}
          >
            <defs>
              <linearGradient id={`lat-${uid}`} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor={strokeColor} stopOpacity="0.22" />
                <stop offset="100%" stopColor={strokeColor} stopOpacity="0.01" />
              </linearGradient>
            </defs>
            <line
              x1={0}
              y1={height - 1}
              x2={width}
              y2={height - 1}
              stroke="var(--o5-hairline)"
              strokeWidth={1}
            />
            {area && <path d={area} fill={`url(#lat-${uid})`} />}
            {line && (
              <path
                d={line}
                fill="none"
                stroke={strokeColor}
                strokeWidth="1.65"
                strokeLinejoin="round"
                strokeLinecap="round"
              />
            )}
            {active && (
              <>
                <line
                  x1={active.x}
                  y1={2}
                  x2={active.x}
                  y2={height - 2}
                  stroke="var(--o5-ink-3)"
                  strokeDasharray="2 2"
                  strokeWidth={1}
                />
                <circle
                  cx={active.x}
                  cy={active.y}
                  r="3"
                  fill={strokeColor}
                  stroke="var(--o5-surface)"
                  strokeWidth="1.5"
                />
              </>
            )}
          </svg>
          {active && (
            <PlotTooltip id={tooltipId} x={active.x / width * 100} y={active.y / height * 100} className="text-[10px]">
              {activeTs ? `${formatTimeShort(activeTs, true)} · ` : ""}
              {active.v.toFixed(1)} ms
            </PlotTooltip>
          )}
        </>
      )}
    </div>
  );
}
