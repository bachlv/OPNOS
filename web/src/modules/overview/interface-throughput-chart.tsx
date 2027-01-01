import { memo, useId, useLayoutEffect, useMemo, useRef, useState, type PointerEvent } from "react";
import { ArrowDown, ArrowUp } from "lucide-react";
import { cn } from "@/lib/utils";
import { formatBps, formatTimeShort } from "@/lib/format";
import { throughputWindow, type ThroughputPoint } from "@/components/ui/charts";

export interface InterfaceSeries {
  id: string;
  label: string;
  color: string;
  points: ThroughputPoint[];
}

const DIRECTIONS = [
  { key: "tx", sign: -1 },
  { key: "rx", sign: 1 },
] as const;

const PLOT_WIDTH = 1000;
const HALF_HEIGHT = 100;
const PLOT_HEIGHT = HALF_HEIGHT * 2;
const PLOT_INSET = 2;
const RATE_INSET = 12;
const TIME_TICKS = [0, 0.25, 0.5, 0.75, 1];
const RATE_TICKS = [1, 0.5, 0, -0.5, -1];

type Sample = { item: InterfaceSeries; point: ThroughputPoint };
type Inspection = { source: "pointer"; x: number; y: number } | { source: "keyboard"; time: number };

function plotX(offset: number) {
  return PLOT_INSET + offset * (PLOT_WIDTH - PLOT_INSET * 2);
}

function plotY(fraction: number) {
  return HALF_HEIGHT - fraction * (HALF_HEIGHT - RATE_INSET);
}

function rateLabelTop(tick: number) {
  return `${plotY(tick) / PLOT_HEIGHT * 100}%`;
}

function rateCeiling(peak: number) {
  const target = Math.max(10_000, peak * 1.02);
  const decade = 10 ** Math.floor(Math.log10(target));
  const magnitude = target / decade;
  const step = decade / (magnitude >= 4 ? 2 : magnitude >= 2 ? 5 : 10);
  return Math.ceil(target / step) * step;
}

function tickLabel(rate: number) {
  if (rate === 0) return "0";
  return formatBps(Math.abs(rate)).replace(/\.?0+(?= [KMG]bps)/, "");
}

function monotoneCurve(points: { x: number; y: number }[]) {
  const intervals = points.slice(1).map((point, index) => {
    const dx = point.x - points[index].x;
    return { dx, slope: (point.y - points[index].y) / dx };
  });
  const tangents = points.map((_, index) => {
    const before = intervals[index - 1];
    const after = intervals[index];
    if (!before) return after.slope;
    if (!after) return before.slope;
    if (before.slope * after.slope <= 0) return 0;
    // Steffen's limited tangent keeps the cubic between its neighboring samples.
    const weighted = (before.slope * after.dx + after.slope * before.dx) / (before.dx + after.dx);
    return Math.sign(weighted) * Math.min(2 * Math.abs(before.slope), 2 * Math.abs(after.slope), Math.abs(weighted));
  });
  const coordinate = (x: number, y: number) => `${x.toFixed(1)} ${y.toFixed(1)}`;
  return intervals.map(({ dx }, index) => {
    const from = points[index];
    const to = points[index + 1];
    const third = dx / 3;
    return `C${coordinate(from.x + third, from.y + third * tangents[index])} ${coordinate(to.x - third, to.y - third * tangents[index + 1])} ${coordinate(to.x, to.y)}`;
  }).join("");
}

function traceDirection(
  points: ThroughputPoint[],
  { key, sign }: (typeof DIRECTIONS)[number],
  start: number,
  end: number,
  max: number,
  maxGapMs: number,
) {
  let line = "";
  let area = "";
  let segment: { x: number; y: number }[] = [];
  let peak = 0;
  function finishSegment() {
    if (segment.length === 0) return;
    const { x, y } = segment[0];
    const firstX = x.toFixed(1);
    const firstY = y.toFixed(1);
    if (segment.length === 1) {
      // A round cap keeps an isolated reading visible.
      line += `M${firstX} ${firstY}h0.1`;
    } else {
      const curve = monotoneCurve(segment);
      line += `M${firstX} ${firstY}${curve}`;
      area += `M${firstX} ${HALF_HEIGHT}V${firstY}${curve}V${HALF_HEIGHT}Z`;
    }
    segment = [];
  }

  let previous: ThroughputPoint | undefined;
  for (const point of points) {
    if (previous && (point.ts <= previous.ts || point.ts - previous.ts > maxGapMs)) {
      finishSegment();
    }
    segment.push({
      x: plotX((point.ts - start) / (end - start)),
      y: plotY(-sign * point[key] / max),
    });
    previous = point;
    peak = Math.max(peak, point[key]);
  }
  finishSegment();

  return {
    line,
    area,
    peak,
    gradientEnd: HALF_HEIGHT + sign * Math.max(1, peak / max * (HALF_HEIGHT - RATE_INSET)),
  };
}

function closestSample(samples: number[], target: number) {
  let low = 0;
  let high = samples.length - 1;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (samples[mid] < target) low = mid + 1;
    else high = mid;
  }
  if (low > 0 && target - samples[low - 1] <= Math.abs(samples[low] - target)) return low - 1;
  return low;
}

function ThroughputTooltip({
  samples,
  time,
  anchorX,
  anchorY,
  sampleX,
}: {
  samples: Sample[];
  time: number;
  anchorX: number;
  anchorY: number;
  sampleX: number;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 0, height: 0, plotWidth: 0, plotHeight: 0, clipTop: 0, clipBottom: 0 });
  useLayoutEffect(() => {
    const tooltip = ref.current;
    const plot = tooltip?.parentElement;
    if (!tooltip || !plot) return;
    const scrollPane = plot.closest("[data-scroll-pane]");
    const measure = () => {
      const plotTop = plot.getBoundingClientRect().top;
      const pane = scrollPane?.getBoundingClientRect();
      setSize({
        width: tooltip.offsetWidth,
        height: tooltip.offsetHeight,
        plotWidth: plot.clientWidth,
        plotHeight: plot.clientHeight,
        clipTop: Math.max(0, pane?.top ?? 0) - plotTop,
        clipBottom: Math.min(window.innerHeight, pane?.bottom ?? window.innerHeight) - plotTop,
      });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(tooltip);
    observer.observe(plot);
    window.addEventListener("scroll", measure, true);
    return () => {
      observer.disconnect();
      window.removeEventListener("scroll", measure, true);
    };
  }, []);

  const gap = 12;
  const inset = 4;
  const { width, height, plotWidth, plotHeight, clipTop, clipBottom } = size;
  const x = anchorX * plotWidth;
  const y = anchorY * plotHeight;
  const right = Math.max(x, sampleX * plotWidth) + gap;
  const left = Math.min(x, sampleX * plotWidth) - gap - width;
  const maxLeft = Math.max(inset, plotWidth - width - inset);
  const side = right <= maxLeft ? right : left >= inset ? left : null;
  const above = y - height - gap;
  const below = y + gap;
  const minTop = Math.max(inset, clipTop + inset);
  const maxTop = Math.max(minTop, Math.min(plotHeight, clipBottom) - height - inset);
  // At narrow widths, stack vertically and borrow space from the scroll pane if needed.
  const top = side !== null ? Math.max(minTop, Math.min(maxTop, y - height / 2))
    : above >= minTop ? above
    : below <= maxTop ? below
    : above >= clipTop + inset ? above
    : Math.max(clipTop + inset, Math.min(clipBottom - height - inset, below));
  const positionX = side ?? Math.max(inset, Math.min(maxLeft, x - width / 2));
  const date = new Date(time);

  return (
    <div
      ref={ref}
      className="pointer-events-none absolute top-0 left-0 z-10 w-max max-w-[calc(100%-0.5rem)] rounded-md border border-hairline bg-popover p-2 text-[11px] text-popover-foreground shadow-md sm:px-3"
      style={{ transform: `translate(${positionX}px, ${top}px)` }}
    >
      <time dateTime={date.toISOString()} className="mb-1.5 block text-muted-foreground">
        {date.toLocaleDateString([], { month: "short", day: "numeric" })} · {formatTimeShort(time, true)}
      </time>
      <div className="grid grid-cols-[minmax(0,1fr)_auto_auto] items-baseline gap-x-2 gap-y-0.5 sm:gap-x-3">
        <span />
        <span className="text-right text-muted-foreground">Upload</span>
        <span className="text-right text-muted-foreground">Download</span>
        {samples.map(({ item, point }, i) => (
          <div key={`${item.id}-${i}`} className="contents">
            <span className="flex min-w-0 items-center gap-1.5 font-medium">
              <span className="size-2 shrink-0 rounded-full" style={{ backgroundColor: item.color }} aria-hidden="true" />
              <span className="truncate">{item.label}</span>
            </span>
            <span className="text-right whitespace-nowrap">{formatBps(point.tx)}</span>
            <span className="text-right whitespace-nowrap">{formatBps(point.rx)}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

export const InterfaceThroughputChart = memo(function InterfaceThroughputChart({
  series,
  timestamps,
  windowMs,
  maxGapMs,
  includeSeconds,
}: {
  series: InterfaceSeries[];
  timestamps: number[];
  windowMs: number;
  maxGapMs: number;
  includeSeconds: boolean;
}) {
  const chartId = useId();
  const [inspection, setInspection] = useState<Inspection | null>(null);
  const [start, end] = useMemo(
    () => throughputWindow(timestamps[0], timestamps[timestamps.length - 1], windowMs),
    [timestamps, windowMs],
  );
  const plot = useMemo(() => {
    let peak = 0;
    const samples = new Map<number, Sample[]>();
    const visible = series.map((item) => {
      const points = item.points.filter(({ ts }) => ts >= start && ts <= end);
      for (const point of points) {
        peak = Math.max(peak, point.rx, point.tx);
        const rows = samples.get(point.ts);
        if (rows) rows.push({ item, point });
        else samples.set(point.ts, [{ item, point }]);
      }
      return { ...item, points };
    });
    const max = rateCeiling(peak);
    const traces = visible.flatMap(({ id, color, points }, index) =>
      points.length ? DIRECTIONS.map((direction) => ({
        ...traceDirection(points, direction, start, end, max, maxGapMs),
        id,
        color,
        direction: direction.key,
        gradientId: `${chartId}-${index}-${direction.key}`,
      })) : [],
    );
    return { max, traces, samples, times: [...samples.keys()].sort((a, b) => a - b) };
  }, [series, start, end, maxGapMs, chartId]);

  if (plot.traces.length === 0) {
    return (
      <div className="grid min-h-60 place-items-center rounded-lg border border-hairline text-xs text-muted-foreground">
        Waiting for throughput telemetry…
      </div>
    );
  }

  const cursor = inspection === null ? null : inspection.source === "pointer" ? inspection.x
    : Math.max(0, Math.min(1, (inspection.time - start) / (end - start)));
  const cursorTime = cursor === null ? null : start + cursor * (end - start);
  const sampleIndex = cursorTime === null ? null : closestSample(plot.times, cursorTime);
  const sampleTime = sampleIndex === null ? null : plot.times[sampleIndex];
  const hoverPoints = sampleTime !== null && cursorTime !== null && Math.abs(sampleTime - cursorTime) <= maxGapMs / 2
    ? plot.samples.get(sampleTime)
    : undefined;
  const cursorX = hoverPoints && sampleTime !== null ? plotX((sampleTime - start) / (end - start))
    : cursor === null ? null : plotX(cursor);
  const showDate = windowMs >= 86_400_000;
  const formatDate = (ts: number) => new Date(ts).toLocaleDateString([], { month: "short", day: "numeric" });

  function inspectPointer(event: PointerEvent<SVGSVGElement>) {
    const rect = event.currentTarget.getBoundingClientRect();
    const x = (event.clientX - rect.left) / rect.width * PLOT_WIDTH;
    setInspection({
      source: "pointer",
      x: Math.max(0, Math.min(1, (x - PLOT_INSET) / (PLOT_WIDTH - PLOT_INSET * 2))),
      y: Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height)),
    });
  }

  return (
    <div className="py-1 tabular-nums">
      <div className="@container relative rounded-sm">
        <svg
          role="img"
          aria-label="Interface throughput, upload above zero and download below zero on the same scale"
          aria-description={`Each half uses a scale from zero to ${formatBps(plot.max)}. Use the arrow keys to inspect readings.`}
          tabIndex={0}
          viewBox={`0 0 ${PLOT_WIDTH} ${PLOT_HEIGHT}`}
          preserveAspectRatio="none"
          className="block h-40 w-full cursor-crosshair touch-pan-y rounded-sm focus-visible:outline-2 focus-visible:outline-offset-3 focus-visible:outline-ring sm:h-48"
          fill="none"
          onPointerMove={inspectPointer}
          onPointerDown={(event) => {
            if (event.pointerType !== "touch") return;
            event.currentTarget.focus({ preventScroll: true });
            inspectPointer(event);
          }}
          onPointerLeave={(event) => {
            if (event.pointerType !== "touch" && inspection?.source === "pointer") setInspection(null);
          }}
          onPointerCancel={() => setInspection(null)}
          onBlur={() => setInspection(null)}
          onKeyDown={(event) => {
            if (event.key === "Escape") setInspection(null);
            if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
            event.preventDefault();
            const step = event.key === "ArrowLeft" ? -1 : 1;
            const next = sampleIndex === null ? (step < 0 ? plot.times.length - 1 : 0) : sampleIndex + step;
            const ts = plot.times[Math.max(0, Math.min(next, plot.times.length - 1))];
            setInspection({ source: "keyboard", time: ts });
          }}
        >
          <defs>
            {plot.traces.map(({ gradientId, color, gradientEnd }) => (
              <linearGradient key={gradientId} id={gradientId} gradientUnits="userSpaceOnUse"
                x1={0} x2={0} y1={HALF_HEIGHT} y2={gradientEnd}>
                <stop offset="0%" stopColor={color} stopOpacity={0} />
                <stop offset="60%" stopColor={color} stopOpacity={0.07} />
                <stop offset="100%" stopColor={color} stopOpacity={0.21} />
              </linearGradient>
            ))}
          </defs>
          {RATE_TICKS.filter((tick) => tick !== 0).map((tick) => (
            <line key={tick} x1={plotX(0)} x2={plotX(1)} y1={plotY(tick)} y2={plotY(tick)}
              stroke="var(--u5-hairline)" vectorEffect="non-scaling-stroke" />
          ))}
          {TIME_TICKS.map((offset) => (
            <line key={offset} x1={plotX(offset)} x2={plotX(offset)} y1={plotY(1)} y2={plotY(-1)}
              stroke="var(--u5-hairline)" strokeDasharray={offset % 1 === 0 ? undefined : "2 4"} vectorEffect="non-scaling-stroke" />
          ))}
          {plot.traces.map(({ gradientId, area }) => (
            <path key={gradientId} d={area} fill={`url(#${gradientId})`} />
          ))}
          <line x1={plotX(0)} x2={plotX(1)} y1={HALF_HEIGHT} y2={HALF_HEIGHT}
            stroke="var(--u5-border-strong)" strokeWidth={1.25} vectorEffect="non-scaling-stroke" />
          {plot.traces.map(({ gradientId, id, direction, color, line, peak }) => (
            <path key={gradientId} data-interface={id} data-direction={direction} stroke={color} d={line}
              opacity={peak === 0 ? 0 : 1} strokeWidth={1.65} strokeLinecap="round" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
          ))}
          {cursorX !== null && (
            <line x1={cursorX} x2={cursorX} y1={plotY(1)} y2={plotY(-1)}
              stroke="var(--muted-foreground)" strokeOpacity={0.68} strokeDasharray="3 4" vectorEffect="non-scaling-stroke" />
          )}
        </svg>
        <div className="pointer-events-none absolute inset-0 text-[10px] text-muted-foreground sm:text-[11px]" aria-hidden="true">
          {RATE_TICKS.map((tick) => (
            <span
              key={tick}
              className={cn(
                "absolute left-1.5 -translate-y-1/2 rounded-sm bg-canvas/95 px-1 leading-4 whitespace-nowrap",
                tick === 0 && "font-semibold text-foreground",
              )}
              style={{ top: rateLabelTop(tick) }}
            >
              {tickLabel(tick * plot.max)}
            </span>
          ))}
          <span className="absolute right-1.5 flex -translate-y-1/2 items-center gap-1 rounded-sm bg-canvas/95 px-1 text-[11px] leading-4 font-medium"
            style={{ top: rateLabelTop(1) }}>
            <ArrowUp className="size-3" />
            Upload
          </span>
          <span className="absolute right-1.5 flex -translate-y-1/2 items-center gap-1 rounded-sm bg-canvas/95 px-1 text-[11px] leading-4 font-medium"
            style={{ top: rateLabelTop(-1) }}>
            <ArrowDown className="size-3" />
            Download
          </span>
        </div>
        {cursorX !== null && hoverPoints?.flatMap(({ item, point }, i) => DIRECTIONS.map(({ key, sign }) => (
          <span
            key={`${i}-${key}`}
            aria-hidden="true"
            className="pointer-events-none absolute size-1.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-current ring-1 ring-canvas"
            style={{
              left: `${cursorX / PLOT_WIDTH * 100}%`,
              top: `${plotY(-sign * point[key] / plot.max) / PLOT_HEIGHT * 100}%`,
              color: item.color,
            }}
          />
        )))}
        {cursor !== null && cursorX !== null && sampleTime !== null && hoverPoints && (
          <ThroughputTooltip
            samples={hoverPoints}
            time={sampleTime}
            anchorX={plotX(cursor) / PLOT_WIDTH}
            anchorY={inspection?.source === "pointer" ? inspection.y : 0.5}
            sampleX={cursorX / PLOT_WIDTH}
          />
        )}
      </div>
      <div className="@container relative mt-1 h-4 text-[10px] text-muted-foreground sm:text-[11px]" style={showDate ? { height: "2rem" } : undefined}>
        {TIME_TICKS.map((offset) => {
          const ts = start + (end - start) * offset;
          return (
            <time
              key={offset}
              dateTime={new Date(ts).toISOString()}
              className={cn(
                "absolute leading-4 whitespace-nowrap",
                offset === 0 ? "left-0" : offset === 1 ? "right-0 text-right" : "-translate-x-1/2 text-center",
                offset % 0.5 !== 0 && "hidden @min-[420px]:block",
              )}
              style={offset % 1 !== 0 ? { left: `${plotX(offset) / PLOT_WIDTH * 100}%` } : undefined}
            >
              {formatTimeShort(ts, includeSeconds)}
              {showDate && offset % 1 === 0 && <span className="block">{formatDate(ts)}</span>}
            </time>
          );
        })}
      </div>
    </div>
  );
});
