import { memo, useId, type CSSProperties, type ReactNode } from "react";

/**
 * 3D N150 Gateway Chassis Illustration with Live Port LEDs & Animated Cable Pulses.
 * Ported directly from imetn/homelab-os (MIT) and mapped to OPNsense physical/logical ports.
 */

export interface ChassisPortInfo {
  label: string;
  linkUp: boolean;
  isWan?: boolean;
  rxMbps?: number;
  txMbps?: number;
}

const rad = Math.PI / 180;
const tilt = 20;
const lens = 2550;
const shell = { width: 896, height: 260, depth: 610, corner: 44 };
const panelScaleY = shell.height / 236;

const powerJack = { x: 204, y: 326 };
const jackX = (index: number) => 280 + index * 92;
const jackY = 334;
const repeat = (n: number, draw: (i: number) => ReactNode) =>
  Array.from({ length: n }, (_, i) => draw(i));

const DEFAULT_PORT_SLOTS = ["WAN", "LAN", "NAS", "PRXMX", "IoT", "GPON"];

// Precomputed 20 curved vent cutouts over the N150 fan well
const ventBase: Array<[string, number[]]> = [
  ["M", [-5, -47]],
  ["C", [18, -76, 27, -111, 20, -145]],
  ["Q", [18, -155, 29, -156]],
  ["L", [39, -154]],
  ["Q", [47, -153, 47, -144]],
  ["C", [45, -101, 28, -69, 3, -44]],
  ["Q", [-4, -39, -5, -47]],
];
const ventCutoutsPath = Array.from({ length: 20 }, (_, i) => {
  const a = (i * 18 * Math.PI) / 180;
  const c = Math.cos(a);
  const s = Math.sin(a);
  const segs = ventBase.map(([cmd, coords]) => {
    const rot: string[] = [];
    for (let j = 0; j < coords.length; j += 2) {
      const rx = coords[j] * c - coords[j + 1] * s;
      const ry = coords[j] * s + coords[j + 1] * c;
      rot.push(`${rx.toFixed(2)} ${ry.toFixed(2)}`);
    }
    return cmd + rot.join(" ");
  });
  return segs.join("") + "Z";
}).join(" ");

const roundedSquarePath = (half: number, r: number) =>
  `M${-half + r} ${-half}H${half - r}Q${half} ${-half} ${half} ${-half + r}V${half - r}Q${half} ${half} ${half - r} ${half}H${-half + r}Q${-half} ${half} ${-half} ${half - r}V${-half + r}Q${-half} ${-half} ${-half + r} ${-half}Z`;
const boardOuterPath = `${roundedSquarePath(206, 5)} ${ventCutoutsPath}`;
const boardInnerPath = `${roundedSquarePath(204, 4)} ${ventCutoutsPath}`;

const ribs = Array.from({ length: 6 }, (_, i) => 210 + i * 108);
const leftVent = "M88 210H81Q59 210 59 232V374Q59 396 81 396H88Z";
const rightVent = "M872 210H879Q901 210 901 232V374Q901 396 879 396H872Z";

function frameRearPose(width: number, height: number, withLeads: boolean) {
  const yaw = 0;
  const pitch = tilt;
  const cy = Math.cos(yaw * rad);
  const sy = Math.sin(yaw * rad);
  const cp = Math.cos(pitch * rad);
  const sp = Math.sin(pitch * rad);
  const perspective = 1 / lens;

  function project(x: number, y: number, z: number) {
    const depth = z * cy - x * sy;
    const divisor = 1 - (depth * cp - y * sp) * perspective;
    return { u: (x * cy + z * sy) / divisor, v: (y * cp + depth * sp) / divisor, divisor };
  }

  let left = 0;
  let right = 0;
  let top = 0;
  let bottom = 0;
  function include(x: number, y: number, z: number) {
    const { u, v } = project(x, y, z);
    left = Math.min(left, u);
    right = Math.max(right, u);
    top = Math.min(top, v);
    bottom = Math.max(bottom, v);
  }
  for (const x of [-shell.width / 2, shell.width / 2]) {
    for (const z of [-shell.depth / 2, shell.depth / 2]) {
      for (const y of [-shell.height / 2, shell.height / 2]) include(x, y, z);
    }
  }
  if (withLeads) {
    for (const x of [-310, 291]) {
      include(x, 26, shell.depth / 2 + 85);
      include(x, 145, shell.depth / 2 + 140);
    }
  }
  const margin = withLeads ? 12 : 0;
  const scale = Math.min(
    (width - margin) / (right - left),
    (height - margin) / (bottom - top),
    0.33,
  );
  const x = (-scale * (left + right)) / 2;
  const y = (-scale * (top + bottom)) / 2 - (withLeads ? 2 : 0);
  const transform = `translate(${x}px,${y}px) scale3d(${scale},${scale},${scale}) perspective(${lens}px) rotateX(${-pitch}deg) rotateY(${yaw}deg)`;
  return { transform, project, yaw, pitch };
}

function projectCord(
  project: ReturnType<typeof frameRearPose>["project"],
  x: number,
  y: number,
  z: number,
  spread: number,
) {
  const start = project(x, y, z);
  function point(dx: number, dy: number, dz: number) {
    const p = project(x + dx, y + dy, z + dz);
    return [(p.u - start.u) * start.divisor, (p.v - start.v) * start.divisor];
  }
  const a = point(0, 0, 52);
  const b = point(spread, 16, 81);
  const end = point(spread * 1.12, 125, 84);
  return { d: `M0,0C${a} ${b} ${end}`, end };
}

function cordFlowProfile(mbps: number | undefined) {
  if (typeof mbps !== "number" || !Number.isFinite(mbps) || mbps < 0.02) return null;
  const norm = Math.max(
    0,
    Math.min(1, (Math.log10(mbps) - Math.log10(0.02)) / (Math.log10(1000) - Math.log10(0.02))),
  );
  const durationMs = Math.round(2400 - norm * 1850);
  const dash = mbps >= 30 ? "15 35" : mbps >= 3 ? "13 37" : "11 89";
  const opacity = Number((0.46 + norm * 0.49).toFixed(2));
  const coreOpacity = Number((0.36 + norm * 0.59).toFixed(2));
  return { durationMs, dash, opacity, coreOpacity };
}

const connectors = {
  dc: { length: 59, w: 38, h: 38, gauge: 11, jacket: "#101114", light: "#55585c" },
  rj45: { length: 50, w: 39, h: 24, gauge: 8, jacket: "#52677c", light: "#d7e6f1" },
};

const ChassisLead = memo(function ChassisLead({
  kind,
  x,
  y,
  spread,
  plugged,
  isWan = false,
  rxMbps,
  txMbps,
  staticProject,
}: {
  kind: "dc" | "rj45";
  x: number;
  y: number;
  spread: number;
  plugged: boolean;
  isWan?: boolean;
  rxMbps?: number;
  txMbps?: number;
  staticProject: ReturnType<typeof frameRearPose>;
}) {
  const { length, w, h, gauge, jacket, light } = connectors[kind];
  const uid = useId();
  const collar = kind === "rj45" ? 18 : 0;
  const px = x - 480;
  const py = (y - 303) * panelScaleY;
  const pz = shell.depth / 2 + length;
  const preProjected = projectCord(staticProject.project, px, py, pz, spread);
  const cordStyle: CSSProperties = {
    transform: `translateZ(calc(var(--length) + 1px)) rotateY(${-staticProject.yaw}deg) rotateX(${staticProject.pitch}deg)`,
  };
  const canFlow = kind === "rj45" && plugged;
  const dlSpec = canFlow ? cordFlowProfile(isWan ? rxMbps : txMbps) : null;
  const ulSpec = canFlow ? cordFlowProfile(isWan ? txMbps : rxMbps) : null;
  const dlDirClass = isWan ? "animate-cord-in" : "animate-cord-out";
  const ulDirClass = isWan ? "animate-cord-out" : "animate-cord-in";

  return (
    <div
      className="transform-3d backface-visible! [transform:translateZ(var(--socket))] [transition:transform_0.28s_cubic-bezier(0.22,0.7,0.26,1),visibility_0s] data-[plugged=false]:pointer-events-none data-[plugged=false]:invisible data-[plugged=false]:[transform:translateZ(calc(var(--socket)+42px))] data-[plugged=false]:[&>*]:opacity-0"
      data-plugged={plugged}
      style={
        {
          left: px,
          top: py,
          "--socket": `${shell.depth / 2}px`,
          "--length": `${length}px`,
        } as CSSProperties
      }
    >
      {kind === "rj45" && (
        <>
          {[0, 90, 180, 270].map((angle) => (
            <b
              key={angle}
              className="absolute top-0 left-0 backface-hidden [background:linear-gradient(110deg,#d8ecf4cd,#e4f7ff38_40%,#ddecf4a8_68%,#8ba1acba),repeating-linear-gradient(90deg,#566371_0_2px,#d4e2ea_2px_4px,#bd8843_4px_7px)] [border:1px_solid_#f3fbff] [box-shadow:inset_0_0_0_2px_#7b91a555]"
              style={{
                width: angle % 180 ? 36 : 64,
                height: collar + 1,
                transform: `translate(-50%,-50%) translateZ(${collar / 2}px) rotateZ(${angle}deg) translateY(-${angle % 180 ? 31 : 17}px) rotateX(90deg)`,
              }}
            />
          ))}
          <span
            className="absolute top-0 left-0 h-9 w-16 rounded-[3px] backface-hidden [background:linear-gradient(145deg,#f8ffffa8_12%,#95b9c67a_42%,#d8e6f0ac_62%,#8097adcc),repeating-linear-gradient(90deg,#6d8392_0_2px,#e1b667_2px_5px,#eaf9ff_5px_8px)] [border:1.5px_solid_#deebf5] [box-shadow:inset_0_0_0_2px_#7184929a,inset_0_-5px_0_#5c6f7c7d]"
            style={{ transform: `translate(-50%,-50%) translateZ(${collar}px)` }}
          />
          <span className="absolute top-0 left-0 h-2.5 w-6 rounded-b-[3px] [background:linear-gradient(90deg,#adbfcd,#e9f4fc,#7b8e9c)] [border:1px_solid_#627485] [transform:translate(-50%,-50%)_translate3d(0,21px,17px)]" />
        </>
      )}
      {kind === "dc"
        ? Array.from({ length: 10 }, (_, i) => (
            <b
              key={i}
              className="absolute top-0 left-0 h-[calc(var(--length)+1px)] w-[13px] backface-hidden"
              style={{
                transform: `translate(-50%,-50%) translateZ(${length / 2}px) rotateZ(${i * 36}deg) translateY(-18px) rotateX(90deg)`,
                backgroundColor: `hsl(218 8% ${20 + 12 * Math.cos((i * Math.PI) / 5 + 0.45)}%)`,
              }}
            />
          ))
        : [0, 90, 180, 270].map((angle) => (
            <b
              key={angle}
              className="absolute top-0 left-0 backface-hidden [background:repeating-linear-gradient(#596a7d_0_2px,#d5e0ea_2px_5px,#9caebe_5px_8px)] [border-inline:1px_solid_#acbbc8]"
              style={{
                width: angle % 180 ? h : w,
                height: length - collar + 1,
                transform: `translate(-50%,-50%) translateZ(${(length + collar) / 2}px) rotateZ(${angle}deg) translateY(-${(angle % 180 ? w : h) / 2 - 1}px) rotateX(90deg)`,
              }}
            />
          ))}
      <span
        className={`absolute top-0 left-0 border backface-hidden [transform:translate(-50%,-50%)_translateZ(var(--length))] ${
          kind === "dc"
            ? "rounded-full border-[#111215] [background:radial-gradient(circle,#151618_6px,#64666c_7px,#131417_10px,#383b3e_15px,#121215)]"
            : "rounded-[5px] border-[#53677b] [background:radial-gradient(circle,#384a62_5px,#849cb2_6px,#c0ccda_9px,transparent_10px),linear-gradient(#e2ebf3,#95a9bb_45%,#607081)]"
        }`}
        style={{ width: w, height: h }}
      />
      <svg className="pointer-events-none absolute top-0 left-0 origin-top-left overflow-visible" width="1" height="1" style={cordStyle}>
        <defs>
          <linearGradient
            id={uid + "-falloff"}
            gradientUnits="userSpaceOnUse"
            x1="0"
            y1="0"
            x2={String(preProjected.end[0])}
            y2={String(preProjected.end[1])}
          >
            <stop offset="0" stopColor="white" />
            <stop offset=".56" stopColor="white" />
            <stop offset=".65" stopColor="white" stopOpacity=".90" />
            <stop offset=".79" stopColor="white" stopOpacity=".48" />
            <stop offset=".92" stopColor="white" stopOpacity=".08" />
            <stop offset="1" stopColor="white" stopOpacity="0" />
          </linearGradient>
          <mask id={uid + "-fade"} maskUnits="userSpaceOnUse" x="-240" y="-240" width="480" height="480">
            <rect x="-240" y="-240" width="480" height="480" fill={`url(#${uid}-falloff)`} />
          </mask>
          <path id={uid + "-wire"} pathLength="100" d={preProjected.d} />
        </defs>
        <g mask={`url(#${uid}-fade)`} fill="none" strokeLinecap="round">
          <use href={`#${uid}-wire`} stroke={jacket} strokeWidth={gauge} />
          <use href={`#${uid}-wire`} stroke={light} strokeWidth={gauge * 0.67} opacity=".68" />
          <use
            href={`#${uid}-wire`}
            stroke={light}
            strokeWidth={gauge * 0.21}
            opacity=".88"
            transform="translate(-1 -1)"
          />
          {dlSpec && (
            <>
              <use
                href={`#${uid}-wire`}
                className={`${dlDirClass} motion-reduce:animate-none`}
                stroke="var(--rate-down)"
                strokeWidth={gauge * 0.58}
                strokeDasharray={dlSpec.dash}
                opacity={dlSpec.opacity}
                style={{ animationDuration: `${dlSpec.durationMs}ms` }}
              />
              <use
                href={`#${uid}-wire`}
                className={`${dlDirClass} motion-reduce:animate-none`}
                stroke="color-mix(in srgb, var(--rate-down), white 65%)"
                strokeWidth={gauge * 0.24}
                strokeDasharray={dlSpec.dash}
                opacity={dlSpec.coreOpacity}
                style={{ animationDuration: `${dlSpec.durationMs}ms` }}
              />
            </>
          )}
          {ulSpec && (
            <>
              <use
                href={`#${uid}-wire`}
                className={`${ulDirClass} motion-reduce:animate-none`}
                stroke="var(--rate-up)"
                strokeWidth={gauge * 0.5}
                strokeDasharray={ulSpec.dash}
                opacity={ulSpec.opacity * 0.9}
                style={{
                  animationDuration: `${ulSpec.durationMs}ms`,
                  animationDelay: `-${Math.round(ulSpec.durationMs * 0.37)}ms`,
                }}
              />
            </>
          )}
        </g>
      </svg>
    </div>
  );
});

const BoardPlate = memo(function BoardPlate() {
  return (
    <g>
      <path fillRule="evenodd" d={boardOuterPath} fill="url(#bk-top)" stroke="#0c0d0e" strokeWidth="2.5" />
      <path fillRule="evenodd" d={boardInnerPath} fill="url(#bk-grain)" stroke="#707174" strokeWidth="1" />
      {[-184, 184].flatMap((x) =>
        [-184, 184].map((y) => (
          <use
            key={x + ":" + y}
            href="#bk-screw"
            transform={`translate(${x} ${y}) rotate(${x + y + 22}) scale(.82)`}
          />
        )),
      )}
    </g>
  );
});

const Lid = memo(function Lid() {
  return (
    <g>
      <rect x="76" y="-52" width="808" height="610" fill="#08090b" />
      {repeat(35, (i) => (
        <rect key={i} x={121 + i * 21} y="-52" width="5" height="610" fill="url(#bk-fin)" />
      ))}
      {ribs.map((x) => (
        <g key={x} transform={`translate(${x - 26} -52)`}>
          <rect width="52" height="610" fill="url(#bk-top)" />
          {repeat(4, (i) => (
            <path key={i} d={`M${6 + i * 12} 0v610`} stroke="#151618" strokeWidth="5" />
          ))}
          <path d="M0 0v610M51 0v610" stroke="#6e7073" strokeWidth="1.5" />
        </g>
      ))}
      {[76, 848].map((x) => (
        <rect key={x} x={x} y="-52" width="36" height="610" fill="url(#bk-rail)" />
      ))}
      <g transform="translate(480 253) scale(1.18)">
        <circle r="180" fill="#030405" />
        {repeat(7, (i) => (
          <path
            key={i}
            transform={`rotate(${(360 * i) / 7})`}
            d="M-21 -32C-55 -81 -33 -152 28 -170Q82 -170 97 -141C37 -135 53 -62 20 -35Z"
            fill="url(#bk-blade)"
            stroke="#3f464f"
            strokeWidth="1.8"
          />
        ))}
        <circle r="45" fill="url(#bk-head)" />
        <circle r="160" stroke="#020406" strokeWidth="9" fill="none" opacity=".72" />
        <BoardPlate />
      </g>
    </g>
  );
});

const Bezel = memo(function Bezel() {
  return (
    <g>
      <rect x="110" y="185" width="740" height="61" fill="#08090b" />
      {repeat(35, (i) => (
        <path key={i} d={`M${123 + i * 21} 212v30`} stroke="#494a4e" strokeWidth="5" />
      ))}
      {ribs.map((x) => (
        <g key={x} transform={`translate(${x} 185)`}>
          <path d="M-26 0H26V8H6V58H-6V8H-26Z" fill="#414246" />
          {repeat(4, (i) => (
            <path key={i} d={`M${-20 + i * 12} 0v4`} stroke="#121315" strokeWidth="5" />
          ))}
        </g>
      ))}
      <path
        fillRule="evenodd"
        d={`M113 185V237Q113 244 120 244H840Q847 244 847 237V185H882Q929 185 929 233V373Q929 421 880 421H80Q31 421 31 373V233Q31 185 78 185Z
          ${leftVent} ${rightVent}`}
        fill="url(#bk-body)"
        stroke="#0a0b0c"
        strokeWidth="3"
      />
      <path
        d="M32 234Q32 186 78 186H112M848 186H882Q928 186 928 234M115 245H845"
        stroke="#888a8c"
        strokeWidth="1.7"
        fill="none"
      />
      {[1, -1].map((sign) => (
        <g key={sign} transform={sign === 1 ? "" : "translate(960 0) scale(-1 1)"}>
          <path d={leftVent} fill="none" stroke="#101114" strokeWidth="3" />
          <path d="M58 374Q58 397 81 397H89V210" fill="none" stroke="#696c70" strokeWidth="1.6" />
        </g>
      ))}
      <rect x="123" y="249" width="714" height="164" rx="7" fill="url(#bk-face)" stroke="#151618" />
      <rect x="123" y="249" width="714" height="164" rx="7" fill="url(#bk-grain)" />
      <path
        d="M137 254H823V260a16 16 0 0 0 0 32V372a16 16 0 0 0 0 32V408H137V404a16 16 0 0 0 0 -32V292a16 16 0 0 0 0 -32Z"
        stroke="#dedfe1"
        strokeWidth="1.7"
        fill="none"
      />
      {[137, 823].flatMap((x) =>
        [276, 388].map((y) => (
          <use
            key={x + ":" + y}
            href="#bk-screw"
            transform={`translate(${x} ${y}) rotate(${(x * y) % 60})`}
          />
        )),
      )}
    </g>
  );
});

const SideRails = memo(function SideRails() {
  const { width, height, depth, corner } = shell;
  const steps = 5;
  const arc = Math.PI / (2 * steps);
  const span = 2 * corner * Math.tan(arc / 2);
  return (
    <>
      {[-1, 1].map((sign) => (
        <div
          key={sign}
          className="[background:linear-gradient(90deg,#101114,transparent_4%,transparent_96%,#101114),repeating-linear-gradient(#121316_0_5px,#46474a_5px_7px,#2a2b2e_7px_16px,#18191b_16px_18px)] [border-block:6px_solid_#28292c]"
          style={{
            width: depth,
            height: height - corner * 2 + 1,
            transform: `translate(-50%, -50%) rotateY(${90 * sign}deg) translateZ(${width / 2}px)`,
          }}
        />
      ))}
      {[-1, 1].map((side) => (
        <div key={side} className="pointer-events-none transform-3d [&>div]:absolute [&>div]:backface-hidden [&>div]:[background:linear-gradient(90deg,#17181b,#08090b_15%,#0c0d0e_85%,#202125)]" style={{ transform: `translateX(${side * 406.5}px)` }}>
          {[-1, 1].map((sign) => (
            <div
              key={sign}
              style={{
                width: depth,
                height: 186 * panelScaleY,
                transform: `translate(-50%,-50%) translate3d(${sign * 14.5}px,0px,0) rotateY(${-90 * sign}deg)`,
              }}
            />
          ))}
          {[-1, 1].map((sign) => (
            <div
              key={sign}
              style={{
                width: 29,
                height: depth,
                transform: `translate(-50%,-50%) translateY(${sign * 93 * panelScaleY}px) rotateX(${90 * sign}deg)`,
              }}
            />
          ))}
        </div>
      ))}
      {[-1, 1].flatMap((side) =>
        [-1, 1].map((vertical) =>
          repeat(steps, (i) => {
            const a = (i + 0.5) * arc;
            const x = side * (width / 2 - corner + corner * Math.cos(a));
            const y = vertical * (height / 2 - corner + corner * Math.sin(a));
            const light = vertical < 0 ? [33, 42, 54, 67, 49][i] : [29, 24, 21, 18, 16][i];
            return (
              <div
                key={side + "/" + vertical + "/" + i}
                style={{
                  width: depth,
                  height: span + 1,
                  background: `rgb(${light} ${light + 1} ${light + 4})`,
                  transform: `translate(-50%, -50%) translate(${x}px, ${y}px) rotateZ(${side * vertical * a}rad) rotateY(${side * 90}deg)`,
                }}
              />
            );
          }),
        ),
      )}
    </>
  );
});

function LED({ x, y, color }: { x: number; y: number; color?: string }) {
  return (
    <g transform={`translate(${x} ${y})`}>
      <rect x="-8" y="-6" width="16" height="12" rx="2" fill="#070809" />
      <g>
        {color && <circle r="15" fill={color} opacity=".28" />}
        <rect x="-6.7" y="-4.8" width="13.4" height="9.6" rx="2" fill={color || "#3b3b2c"} />
        <path d="M-5 -3H2" stroke="#fff" strokeOpacity=".6" strokeWidth="1.5" />
      </g>
    </g>
  );
}

function Jack({ up, isWan }: { up: boolean; isWan?: boolean }) {
  return (
    <g>
      <rect x="-43" y="-32" width="86" height="64" fill="#08090b" rx="3" stroke="#0c0d0f" strokeWidth="3" />
      <rect x="-41" y="-31" width="82" height="62" rx="1.4" fill="url(#bk-jack)" />
      <path
        d="M-33 -22H33V-10H30V7H23V15H15V25H-15V15H-23V7H-30V-10H-33Z"
        fill="url(#bk-cavity)"
        stroke="#050608"
        strokeWidth="2"
      />
      <path d="M-39 -28H39M-39 29H39" stroke="#fff" strokeOpacity=".75" />
      {repeat(8, (i) => (
        <rect key={i} x={-21 + i * 5.7} y="-20" width="2.3" height="12" rx=".8" fill="url(#bk-gold)" />
      ))}
      <path d="M-29 -5H29L23 6H-23Z" fill="#07080a" />
      <LED x={-30} y={20} color={up ? "#5bf683" : undefined} />
      <LED x={30} y={20} color={up ? (isWan ? "#46e3fc" : "#5bf683") : undefined} />
    </g>
  );
}

const { width, height, depth, corner } = shell;
const shadowStyle: CSSProperties = {
  width: width - 2 * corner,
  height: depth,
  transform: `translate(-50%, -50%) rotateX(90deg) translateZ(-${height / 2 + 3}px)`,
};
const lidStyle: CSSProperties = {
  width: width - 2 * corner,
  height: depth,
  transform: `translate(-50%, -50%) rotateX(90deg) translateZ(${height / 2}px)`,
};
const rearPanelStyle: CSSProperties = {
  width,
  height,
  transform: `translate(-50%, -50%) translateZ(${depth / 2}px)`,
};

export function N150Chassis({
  size = 212,
  ports = [],
  leads = true,
}: {
  size?: number;
  ports?: ChassisPortInfo[];
  leads?: boolean;
}) {
  const boxH = leads ? Math.round(size * 0.58) : Math.round(size / 2);
  const framed = frameRearPose(size, boxH, leads);
  const online = ports.some((p) => p.linkUp) || ports.length > 0;

  const slots: ChassisPortInfo[] = DEFAULT_PORT_SLOTS.map((defaultLabel, idx) => {
    const exact = ports.find((p) => p.label.toUpperCase() === defaultLabel.toUpperCase());
    if (exact) return exact;
    if (ports[idx]) return ports[idx];
    return { label: defaultLabel, linkUp: false, isWan: defaultLabel === "WAN" };
  });

  return (
    <div className="pointer-events-none relative" style={{ width: size, height: boxH }} aria-hidden="true">
      <div className="absolute top-1/2 left-1/2 size-0 transform-3d [&>*]:absolute [&>*]:top-0 [&>*]:left-0 [&>*]:max-w-none [&>*]:backface-hidden" style={{ transform: framed.transform }}>
        <div className="pointer-events-none rounded-[8%] bg-black/24 [box-shadow:0_0_32px_10px_rgb(0_0_0/25%),0_0_4px_2px_rgb(0_0_0/14%)]" style={shadowStyle} />
        <SideRails />
        {leads && (
          <>
            <ChassisLead
              kind="dc"
              x={powerJack.x}
              y={powerJack.y}
              spread={-37}
              plugged={online}
              staticProject={framed}
            />
            {slots.map((port, index) => (
              <ChassisLead
                key={port.label + index}
                kind="rj45"
                x={jackX(index)}
                y={jackY - 4}
                spread={(index - 2.5) * 10}
                plugged={port.linkUp}
                isWan={port.isWan}
                rxMbps={port.linkUp ? port.rxMbps : undefined}
                txMbps={port.linkUp ? port.txMbps : undefined}
                staticProject={framed}
              />
            ))}
          </>
        )}
        <svg viewBox="76 -52 808 610" style={lidStyle}>
          <Lid />
        </svg>
        <svg viewBox="32 185 896 236" preserveAspectRatio="none" style={rearPanelStyle}>
          <Bezel />
          <g
            fill="#f4f5f6"
            fontFamily='"Geist", ui-sans-serif, system-ui, sans-serif'
            fontWeight="bold"
            fontSize="14"
            letterSpacing="0.8"
            textAnchor="middle"
          >
            <g transform={`translate(${powerJack.x} ${powerJack.y})`}>
              <text y="-40" fontSize="13">
                DC-12V
              </text>
              <circle r="22" fill="url(#bk-jack)" stroke="#121316" strokeWidth="3" />
              <circle r="17" fill="url(#bk-cavity)" />
              <circle r="5" fill="url(#bk-gold)" />
              <path d="M-12 9L-6 15M10 11L13 7" stroke="#bcbfc4" strokeWidth="3" />
            </g>
            {slots.map((port, i) => (
              <g key={port.label + i} transform={`translate(${jackX(i)} ${jackY})`}>
                <text y="-46">{port.label.toUpperCase().slice(0, 5)}</text>
                <Jack up={port.linkUp} isWan={port.isWan} />
              </g>
            ))}
            <use href="#bk-screw" transform="translate(682 387) rotate(-13) scale(1.14)" />
            {[190, 777].map((x, i) => (
              <g key={x}>
                <use x={x} y="386" href="#bk-plug" />
                <use x={x + (i ? -42 : 42)} y="382" href="#bk-wifi" />
              </g>
            ))}
          </g>
        </svg>
      </div>
    </div>
  );
}
