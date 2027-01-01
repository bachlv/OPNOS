import { cn } from "@/lib/utils";

/** Crisp semantic status dot with optional subtle pulse halo */
export function StatusDot({
  tone,
  pulse = false,
  size = "sm",
}: {
  tone: "ok" | "warn" | "bad" | "offline" | "blue";
  pulse?: boolean;
  size?: "xs" | "sm" | "md";
}) {
  const colorCls =
    tone === "ok"
      ? "bg-ok"
      : tone === "warn"
        ? "bg-warn"
        : tone === "bad"
          ? "bg-bad"
          : tone === "blue"
            ? "bg-blue"
            : "bg-offline";

  const dim = size === "xs" ? "h-1.5 w-1.5" : size === "md" ? "h-2.5 w-2.5" : "h-2 w-2";

  return (
    <span className={cn("relative inline-flex shrink-0 items-center justify-center", dim)}>
      {pulse && (
        <span
          aria-hidden="true"
          className={cn("absolute inset-0 animate-status-halo rounded-full motion-reduce:animate-none", colorCls)}
        />
      )}
      <span className={cn("relative inline-block rounded-full", dim, colorCls)} />
    </span>
  );
}
