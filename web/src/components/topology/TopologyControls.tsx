import { ArrowDown, ArrowRight, LocateFixed, Minus, Plus } from "lucide-react";

export function TopologyControls({
  zoom,
  orientation,
  onOrientationChange,
  onZoomByButton,
  onFitView,
}: {
  zoom: number;
  orientation: "horizontal" | "vertical";
  onOrientationChange: (next: "horizontal" | "vertical") => void;
  onZoomByButton: (next: number) => void;
  onFitView: () => void;
}) {
  const button =
    "grid size-8 place-items-center text-[var(--u5-ink-2)] hover:bg-[var(--u5-hover)] hover:text-[var(--u5-ink)] disabled:opacity-35 cursor-pointer transition-colors";
  const card =
    "overflow-hidden rounded-[var(--u5-r-sm)] border border-[var(--u5-border)] bg-[var(--u5-surface)] shadow-xs";
  const vertical = orientation === "vertical";
  const switchLabel = vertical
    ? "Switch to horizontal tree"
    : "Switch to vertical tree";

  return (
    <div
      role="group"
      aria-label="Topology canvas controls"
      className="flex flex-col gap-2"
    >
      <div className={`divide-y divide-[var(--u5-border)] ${card}`}>
        <button
          type="button"
          className={button}
          onClick={() => onOrientationChange(vertical ? "horizontal" : "vertical")}
          aria-label={switchLabel}
          title={switchLabel}
        >
          {vertical ? <ArrowRight size={15} /> : <ArrowDown size={15} />}
        </button>
        <button
          type="button"
          className={button}
          onClick={onFitView}
          aria-label="Fit and recenter topology"
          title="Fit and recenter"
        >
          <LocateFixed size={15} />
        </button>
      </div>
      <div className={`divide-y divide-[var(--u5-border)] ${card}`}>
        <button
          type="button"
          className={button}
          aria-label="Zoom in"
          title="Zoom in"
          disabled={zoom >= 2.2}
          onClick={() => onZoomByButton(Math.min(2.2, +(zoom + 0.12).toFixed(2)))}
        >
          <Plus size={15} />
        </button>
        <button
          type="button"
          className={button}
          aria-label="Zoom out"
          title="Zoom out"
          disabled={zoom <= 0.25}
          onClick={() => onZoomByButton(Math.max(0.25, +(zoom - 0.12).toFixed(2)))}
        >
          <Minus size={15} />
        </button>
      </div>
    </div>
  );
}
