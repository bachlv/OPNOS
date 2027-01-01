import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { cn } from "@/lib/utils";

export interface SegOption<T extends string> {
  id: T;
  label: string;
  count?: number;
}

/**
 * Compact Segmented Control backed by Base UI Tabs (shadcn mira style).
 * Full keyboard arrow navigation, ARIA roles, and 28px desktop / 36px mobile height.
 */
export function SegmentedControl<T extends string>({
  options,
  value,
  onChange,
  ariaLabel,
  className = "",
}: {
  options: ReadonlyArray<SegOption<T>>;
  value: T;
  onChange: (next: T) => void;
  ariaLabel?: string;
  className?: string;
}) {
  return (
    <Tabs
      value={value}
      onValueChange={(next) => {
        if (typeof next === "string") onChange(next as T);
      }}
      className={cn("inline-flex gap-0", className)}
    >
      <TabsList
        aria-label={ariaLabel}
        className="h-[var(--o5-ctrl-h)] w-full items-center gap-0.5 rounded-[var(--o5-r-ctrl)] border border-[var(--o5-ctrl-line)] bg-pill-track p-0.5 group-data-horizontal/tabs:h-[var(--o5-ctrl-h)]"
      >
        {options.map((opt) => (
          <TabsTrigger
            key={opt.id}
            value={opt.id}
            className="h-full flex-1 rounded-[var(--o5-r-seg-thumb)] border-0 px-2.5 py-0 text-[12px] font-medium text-ink-2 shadow-none transition-all hover:text-ink data-active:bg-surface data-active:text-ink data-active:shadow-[var(--o5-shadow-seg)] dark:text-ink-2 dark:hover:text-ink dark:data-active:border-transparent dark:data-active:bg-surface dark:data-active:text-ink"
          >
            <span>{opt.label}</span>
            {opt.count !== undefined && (
              <span className="ml-1 tabular-nums text-[11px] opacity-65">
                {opt.count}
              </span>
            )}
          </TabsTrigger>
        ))}
      </TabsList>
    </Tabs>
  );
}
