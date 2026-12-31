export interface TopoEdgeGeometry {
  id: string;
  from: string;
  to: string;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  rxMbps?: number;
  txMbps?: number;
  isWirelessMesh?: boolean;
}

/** Evenly spaced points along a link so particles keep one speed and one density. */
export interface TubePath {
  length: number;
  count: number;
  x: Float32Array;
  y: Float32Array;
  nx: Float32Array;
  ny: Float32Array;
}

export interface TubeEdge {
  edge: TopoEdgeGeometry;
  path: TubePath;
}

/** Total rate (Mbps) below which a link counts as idle. */
export const ACTIVE_RATE_EPS = 0.00008;
export const TUBE_MAX_WIDTH = 22;
const TUBE_MIN_WIDTH = 6;
const STEP = 3;
const BEND = 0.56;
const PARTICLES_PER_PX2 = 0.105;
export const MAX_PARTICLES = 9000;

export function cubicBezierWithNormal(
  t: number,
  x0: number,
  y0: number,
  cx1: number,
  cy1: number,
  cx2: number,
  cy2: number,
  x3: number,
  y3: number,
): [number, number, number, number] {
  const u = 1 - t;
  const tt = t * t;
  const uu = u * u;
  const uuu = uu * u;
  const ttt = tt * t;
  const x = uuu * x0 + 3 * uu * t * cx1 + 3 * u * tt * cx2 + ttt * x3;
  const y = uuu * y0 + 3 * uu * t * cy1 + 3 * u * tt * cy2 + ttt * y3;
  const dx = 3 * uu * (cx1 - x0) + 6 * u * t * (cx2 - cx1) + 3 * tt * (x3 - cx2);
  const dy = 3 * uu * (cy1 - y0) + 6 * u * t * (cy2 - cy1) + 3 * tt * (y3 - cy2);
  const len = Math.hypot(dx, dy) || 1;
  return [x, y, -dy / len, dx / len];
}

function samplePath(points: Array<[number, number]>): TubePath {
  const dist = [0];
  for (let i = 1; i < points.length; i++) {
    dist.push(
      dist[i - 1] +
        Math.hypot(points[i][0] - points[i - 1][0], points[i][1] - points[i - 1][1]),
    );
  }
  const length = dist[dist.length - 1];
  const count = Math.max(2, Math.ceil(length / STEP) + 1);
  const x = new Float32Array(count);
  const y = new Float32Array(count);
  const nx = new Float32Array(count);
  const ny = new Float32Array(count);
  let seg = 1;
  for (let i = 0; i < count; i++) {
    const d = (i / (count - 1)) * length;
    while (seg < points.length - 1 && dist[seg] < d) seg++;
    const [ax, ay] = points[seg - 1];
    const [bx, by] = points[seg];
    const span = dist[seg] - dist[seg - 1] || 1;
    const k = Math.min(1, Math.max(0, (d - dist[seg - 1]) / span));
    x[i] = ax + (bx - ax) * k;
    y[i] = ay + (by - ay) * k;
    nx[i] = -(by - ay) / span;
    ny[i] = (bx - ax) / span;
  }
  return { length, count, x, y, nx, ny };
}

/**
 * One tube per link. A link that feeds others runs on behind its device to the
 * point where they fork so the flow never breaks at a device.
 */
export function buildTubes(
  edges: TopoEdgeGeometry[],
  isVertical: boolean,
  reach = 0,
): TubeEdge[] {
  const fork = new Map<string, TopoEdgeGeometry>();
  for (const e of edges) if (!fork.has(e.from)) fork.set(e.from, e);
  return edges.map((edge) => {
    const { x1, y1, x2, y2 } = edge;
    const dx = (x2 - x1) * BEND;
    const dy = (y2 - y1) * BEND;
    const points: Array<[number, number]> = [];
    const steps = Math.max(12, Math.ceil(Math.hypot(x2 - x1, y2 - y1) / 5));
    for (let i = 0; i <= steps; i++) {
      const [px, py] = isVertical
        ? cubicBezierWithNormal(i / steps, x1, y1, x1, y1 + dy, x2, y2 - dy, x2, y2)
        : cubicBezierWithNormal(i / steps, x1, y1, x1 + dx, y1, x2 - dx, y2, x2, y2);
      points.push([px, py]);
    }
    const next = fork.get(edge.to);
    if (next) points.push([next.x1, next.y1]);
    else if (reach > 0) points.push(isVertical ? [x2, y2 + reach] : [x2 + reach, y2]);
    return { edge, path: samplePath(points) };
  });
}

/** Logarithmic intensity from 0 at a trickle to 1 near 30 Mbps+. */
export function flowIntensity(rateMbps: number): number {
  if (rateMbps <= ACTIVE_RATE_EPS) return 0;
  return Math.min(1, Math.max(0, Math.log10(rateMbps * 10000 + 1)) / 5.5);
}

export function tubeWidth(rateMbps: number): number {
  return rateMbps <= ACTIVE_RATE_EPS
    ? 0
    : TUBE_MIN_WIDTH + (TUBE_MAX_WIDTH - TUBE_MIN_WIDTH) * flowIntensity(rateMbps);
}

/** Particles that fill each tube at its widest, scaled down when the tree is large. */
export function particleCounts(tubes: TubeEdge[]): number[] {
  const want = tubes.map(({ path }) => path.length * TUBE_MAX_WIDTH * PARTICLES_PER_PX2);
  const total = want.reduce((a, b) => a + b, 0);
  const scale = total > MAX_PARTICLES ? MAX_PARTICLES / total : 1;
  return want.map((n) => Math.floor(n * scale));
}

/** Share of particles moving up; keeps both active directions visible. */
export function uploadShare(rxMbps = 0, txMbps = 0): number {
  const total = rxMbps + txMbps;
  if (total <= 0) return 0;
  if (rxMbps <= 0) return 1;
  if (txMbps <= 0) return 0;
  return Math.min(0.85, Math.max(0.15, txMbps / total));
}
