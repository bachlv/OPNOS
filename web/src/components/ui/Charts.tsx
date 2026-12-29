import React, { useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { formatBps, formatBpsCompact, formatTimeShort } from "../../format";

export interface ThroughputPoint {
  ts: number;
  rx: number;
  tx: number;
}

/**
 * Interactive Dual-Area SVG Throughput Chart
 * Upload: Blue (--rate-up) | Download: Green (--rate-down)
 * Zero external charting dependencies; pixel-sharp SVG with crosshair & glass tooltip.
 */
export function ThroughputChart({
  data,
  height = 220,
  includeSeconds = true,
  emptyText = "Waiting for live telemetry…",
}: {
  data: ThroughputPoint[];
  height?: number;
  includeSeconds?: boolean;
  emptyText?: string;
}) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const uid = useId().replace(/:/g, "");
  const [width, setWidth] = useState(640);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  useLayoutEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const sync = () => {
      const w = Math.round(el.getBoundingClientRect().width);
      if (w > 60) setWidth(w);
    };
    sync();
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const padLeft = 56;
  const padRight = 10;
  const padTop = 10;
  const padBottom = 24;
  const plotW = Math.max(40, width - padLeft - padRight);
  const plotH = Math.max(48, height - padTop - padBottom);

  const computed = useMemo(() => {
    if (data.length === 0) {
      return {
        yMax: 1_000_000,
        yTicks: [0, 500_000, 1_000_000],
        xTicks: [] as Array<{ x: number; label: string }>,
        rxLine: "",
        rxArea: "",
        txLine: "",
        txArea: "",
        coords: [] as Array<{ x: number; yRx: number; yTx: number; pt: ThroughputPoint }>,
      };
    }

    let rawMax = 0;
    for (const d of data) {
      if (d.rx > rawMax) rawMax = d.rx;
      if (d.tx > rawMax) rawMax = d.tx;
    }

    // Nice headroom scaling
    const yMax = rawMax <= 0 ? 100_000 : niceScaleMax(rawMax * 1.12);
    const yTicks = [0, yMax * 0.33, yMax * 0.67, yMax];

    const n = data.length;
    const xFor = (i: number) =>
      n <= 1 ? padLeft + plotW : padLeft + (i / (n - 1)) * plotW;
    const yFor = (val: number) =>
      padTop + plotH - Math.max(0, Math.min(1, val / yMax)) * plotH;

    const coords = data.map((pt, i) => ({
      x: xFor(i),
      yRx: yFor(pt.rx),
      yTx: yFor(pt.tx),
      pt,
    }));

    const buildLine = (pts: Array<{ x: number; y: number }>) => {
      if (pts.length === 0) return "";
      if (pts.length === 1) return `M${pts[0].x.toFixed(1)} ${pts[0].y.toFixed(1)}`;
      let d = `M${pts[0].x.toFixed(1)} ${pts[0].y.toFixed(1)}`;
      for (let i = 1; i < pts.length; i++) {
        d += `L${pts[i].x.toFixed(1)} ${pts[i].y.toFixed(1)}`;
      }
      return d;
    };

    const rxPts = coords.map((c) => ({ x: c.x, y: c.yRx }));
    const txPts = coords.map((c) => ({ x: c.x, y: c.yTx }));
    const rxLine = buildLine(rxPts);
    const txLine = buildLine(txPts);

    const baseY = (padTop + plotH).toFixed(1);
    const rxArea =
      rxPts.length >= 2
        ? `${rxLine}L${rxPts[rxPts.length - 1].x.toFixed(1)} ${baseY}L${rxPts[0].x.toFixed(1)} ${baseY}Z`
        : "";
    const txArea =
      txPts.length >= 2
        ? `${txLine}L${txPts[txPts.length - 1].x.toFixed(1)} ${baseY}L${txPts[0].x.toFixed(1)} ${baseY}Z`
        : "";

    // X-axis ticks (up to 5 evenly spaced labels)
    const tickCount = width < 420 ? 3 : width < 720 ? 4 : 5;
    const xTicks: Array<{ x: number; label: string }> = [];
    if (n >= 2) {
      for (let k = 0; k < tickCount; k++) {
        const idx = Math.round((k / (tickCount - 1)) * (n - 1));
        xTicks.push({
          x: coords[idx].x,
          label: formatTimeShort(coords[idx].pt.ts, includeSeconds),
        });
      }
    } else if (n === 1) {
      xTicks.push({
        x: coords[0].x,
        label: formatTimeShort(coords[0].pt.ts, includeSeconds),
      });
    }

    return { yMax, yTicks, xTicks, rxLine, rxArea, txLine, txArea, coords };
  }, [data, plotW, plotH, width, includeSeconds]);

  const handlePointer = (e: React.PointerEvent<SVGSVGElement>) => {
    if (computed.coords.length === 0) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const relX = e.clientX - rect.left - padLeft;
    const ratio = Math.max(0, Math.min(1, relX / Math.max(1, plotW)));
    const idx = Math.round(ratio * (computed.coords.length - 1));
    setHoverIdx(idx);
  };

  const active =
    hoverIdx !== null && hoverIdx >= 0 && hoverIdx < computed.coords.length
      ? computed.coords[hoverIdx]
      : null;

  return (
    <div ref={wrapRef} className="relative w-full select-none" style={{ height }}>
      {data.length === 0 ? (
        <div className="flex h-full items-center justify-center text-[length:var(--u5-fs-sm)] text-[var(--u5-ink-3)]">
          {emptyText}
        </div>
      ) : (
        <>
          <svg
            viewBox={`0 0 ${width} ${height}`}
            width={width}
            height={height}
            className="block w-full cursor-crosshair touch-pan-y"
            onPointerMove={handlePointer}
            onPointerDown={handlePointer}
            onPointerLeave={() => setHoverIdx(null)}
            onPointerCancel={() => setHoverIdx(null)}
          >
            <defs>
              <linearGradient id={`rx-grad-${uid}`} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor="var(--rate-down)" stopOpacity="0.24" />
                <stop offset="100%" stopColor="var(--rate-down)" stopOpacity="0.01" />
              </linearGradient>
              <linearGradient id={`tx-grad-${uid}`} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor="var(--rate-up)" stopOpacity="0.22" />
                <stop offset="100%" stopColor="var(--rate-up)" stopOpacity="0.01" />
              </linearGradient>
            </defs>

            {/* Horizontal grid lines & Y labels */}
            {computed.yTicks.map((tickVal, idx) => {
              const y = padTop + plotH - (tickVal / computed.yMax) * plotH;
              return (
                <g key={idx}>
                  <line
                    x1={padLeft}
                    y1={y}
                    x2={width - padRight}
                    y2={y}
                    stroke={idx === 0 ? "var(--u5-border)" : "var(--u5-hairline)"}
                    strokeDasharray={idx === 0 ? undefined : "3 4"}
                    strokeWidth={1}
                  />
                  <text
                    x={padLeft - 8}
                    y={y + 3.5}
                    textAnchor="end"
                    fill="var(--u5-ink-3)"
                    fontSize="11"
                    className="u5-mono"
                  >
                    {idx === 0 ? "0" : formatBpsCompact(tickVal)}
                  </text>
                </g>
              );
            })}

            {/* Area fills */}
            {computed.rxArea && <path d={computed.rxArea} fill={`url(#rx-grad-${uid})`} />}
            {computed.txArea && <path d={computed.txArea} fill={`url(#tx-grad-${uid})`} />}

            {/* Lines */}
            {computed.rxLine && (
              <path
                d={computed.rxLine}
                fill="none"
                stroke="var(--rate-down)"
                strokeWidth="1.85"
                strokeLinejoin="round"
                strokeLinecap="round"
              />
            )}
            {computed.txLine && (
              <path
                d={computed.txLine}
                fill="none"
                stroke="var(--rate-up)"
                strokeWidth="1.85"
                strokeLinejoin="round"
                strokeLinecap="round"
              />
            )}

            {/* X-axis labels */}
            {computed.xTicks.map((t, idx) => (
              <text
                key={idx}
                x={t.x}
                y={height - 5}
                textAnchor={
                  idx === 0
                    ? "start"
                    : idx === computed.xTicks.length - 1
                      ? "end"
                      : "middle"
                }
                fill="var(--u5-ink-3)"
                fontSize="11"
                className="u5-mono"
              >
                {t.label}
              </text>
            ))}

            {/* Hover crosshair & dots */}
            {active && (
              <g>
                <line
                  x1={active.x}
                  y1={padTop}
                  x2={active.x}
                  y2={padTop + plotH}
                  stroke="var(--u5-ink-3)"
                  strokeWidth="1"
                  strokeDasharray="2 3"
                />
                <circle
                  cx={active.x}
                  cy={active.yRx}
                  r="3.5"
                  fill="var(--rate-down)"
                  stroke="var(--u5-surface)"
                  strokeWidth="1.5"
                />
                <circle
                  cx={active.x}
                  cy={active.yTx}
                  r="3.5"
                  fill="var(--rate-up)"
                  stroke="var(--u5-surface)"
                  strokeWidth="1.5"
                />
              </g>
            )}
          </svg>

          {active && (
            <div
              className="u5-mono pointer-events-none absolute top-2 z-10 flex items-center gap-3 rounded-[var(--u5-r-sm)] border border-[var(--u5-border)] bg-[var(--u5-surface)]/95 px-2.5 py-1.5 text-[11px] shadow-sm backdrop-blur-sm"
              style={{
                left: active.x > width * 0.58 ? padLeft + 6 : undefined,
                right: active.x <= width * 0.58 ? padRight + 6 : undefined,
              }}
            >
              <span className="text-[var(--u5-ink-3)]">
                {formatTimeShort(active.pt.ts, includeSeconds)}
              </span>
              <span className="font-semibold text-[var(--rate-down)]">
                ↓ {formatBps(active.pt.rx)}
              </span>
              <span className="font-semibold text-[var(--rate-up)]">
                ↑ {formatBps(active.pt.tx)}
              </span>
            </div>
          )}
        </>
      )}
    </div>
  );
}

function niceScaleMax(val: number): number {
  if (val <= 0) return 1000;
  const exp = Math.floor(Math.log10(val));
  const base = Math.pow(10, exp);
  const norm = val / base;
  if (norm <= 1.2) return 1.2 * base;
  if (norm <= 2) return 2 * base;
  if (norm <= 2.5) return 2.5 * base;
  if (norm <= 5) return 5 * base;
  return 10 * base;
}

/**
 * Crisp 2px Vertical Bar Sparkline
 * Adapted from HomeLab OS InlineSparkline (MIT)
 * Supports bidirectional (RX down / TX up) or unidirectional (RTT latency) mode.
 */
export function MiniSparkline({
  values,
  upValues,
  color = "var(--rate-down)",
  upColor = "var(--rate-up)",
  width = 88,
  height = 26,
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
  const slots = Math.max(8, Math.floor((width + 1) / pitch));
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

  return (
    <svg
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      fill="none"
      aria-hidden="true"
      className="shrink-0"
    >
      <line
        x1={0}
        y1={hasUp ? mid : height - 0.5}
        x2={width}
        y2={hasUp ? mid : height - 0.5}
        stroke="var(--u5-hairline)"
        strokeWidth={1}
      />
      {downD && (
        <path
          d={downD}
          stroke={color}
          strokeWidth={2}
          strokeLinecap="butt"
          shapeRendering="crispEdges"
          opacity={0.9}
        />
      )}
      {upD && (
        <path
          d={upD}
          stroke={upColor}
          strokeWidth={2}
          strokeLinecap="butt"
          shapeRendering="crispEdges"
          opacity={0.9}
        />
      )}
    </svg>
  );
}

/** Interactive RTT Trend Line Sparkline for Gateway Cards */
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
    tone === "bad" ? "var(--u5-bad)" : tone === "warn" ? "var(--u5-warn)" : "var(--u5-blue)";

  const { line, area, pts } = useMemo(() => {
    if (values.length === 0) return { line: "", area: "", pts: [] as Array<{ x: number; y: number; v: number }> };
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

  return (
    <div ref={wrapRef} className="relative w-full select-none" style={{ height }}>
      {pts.length < 2 ? (
        <div className="flex h-full items-center justify-center rounded-[var(--u5-r-xs)] bg-[var(--u5-subtle)]/60 text-[11px] text-[var(--u5-ink-3)]">
          Collecting RTT samples…
        </div>
      ) : (
        <>
          <svg
            viewBox={`0 0 ${width} ${height}`}
            width={width}
            height={height}
            className="block w-full cursor-crosshair"
            onPointerMove={(e) => {
              const rect = e.currentTarget.getBoundingClientRect();
              const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
              setHoverIdx(Math.round(ratio * (pts.length - 1)));
            }}
            onPointerLeave={() => setHoverIdx(null)}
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
              stroke="var(--u5-hairline)"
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
                  stroke="var(--u5-ink-3)"
                  strokeDasharray="2 2"
                  strokeWidth={1}
                />
                <circle
                  cx={active.x}
                  cy={active.y}
                  r="3"
                  fill={strokeColor}
                  stroke="var(--u5-surface)"
                  strokeWidth="1.5"
                />
              </>
            )}
          </svg>
          {active && (
            <div
              className="u5-mono pointer-events-none absolute top-1 rounded-[5px] border border-[var(--u5-border)] bg-[var(--u5-surface)]/95 px-1.5 py-0.5 text-[10px] font-medium text-[var(--u5-ink)] shadow-xs"
              style={{
                left: active.x > width * 0.55 ? 4 : undefined,
                right: active.x <= width * 0.55 ? 4 : undefined,
              }}
            >
              {activeTs ? `${formatTimeShort(activeTs, true)} · ` : ""}
              {active.v.toFixed(1)} ms
            </div>
          )}
        </>
      )}
    </div>
  );
}
