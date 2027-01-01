import { ArrowDown, ArrowRight, LocateFixed, Minus, Plus } from "@/components/ui/icons";
import { Button } from "@/components/ui/button";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";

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
  const buttonCls =
    "size-8 rounded-none border-0 text-ink-2 hover:bg-hover hover:text-ink disabled:opacity-35";
  const cardCls =
    "flex flex-col overflow-hidden rounded-md border border-border bg-surface shadow-xs";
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
      <div className={`divide-y divide-border ${cardCls}`}>
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="icon-lg"
                className={buttonCls}
                onClick={() => onOrientationChange(vertical ? "horizontal" : "vertical")}
                aria-label={switchLabel}
              />
            }
          >
            {vertical ? <ArrowRight size={15} /> : <ArrowDown size={15} />}
          </TooltipTrigger>
          <TooltipContent side="right">{switchLabel}</TooltipContent>
        </Tooltip>

        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="icon-lg"
                className={buttonCls}
                onClick={onFitView}
                aria-label="Fit and recenter topology"
              />
            }
          >
            <LocateFixed size={15} />
          </TooltipTrigger>
          <TooltipContent side="right">Fit and recenter</TooltipContent>
        </Tooltip>
      </div>

      <div className={`divide-y divide-border ${cardCls}`}>
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="icon-lg"
                className={buttonCls}
                aria-label="Zoom in"
                disabled={zoom >= 2.2}
                onClick={() => onZoomByButton(Math.min(2.2, +(zoom + 0.12).toFixed(2)))}
              />
            }
          >
            <Plus size={15} />
          </TooltipTrigger>
          <TooltipContent side="right">Zoom in</TooltipContent>
        </Tooltip>

        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="icon-lg"
                className={buttonCls}
                aria-label="Zoom out"
                disabled={zoom <= 0.25}
                onClick={() => onZoomByButton(Math.max(0.25, +(zoom - 0.12).toFixed(2)))}
              />
            }
          >
            <Minus size={15} />
          </TooltipTrigger>
          <TooltipContent side="right">Zoom out</TooltipContent>
        </Tooltip>
      </div>
    </div>
  );
}
