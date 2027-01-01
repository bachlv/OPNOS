import { Badge, type badgeVariants } from "@/components/ui/badge";
import type { VariantProps } from "class-variance-authority";

/** Semantic VLAN / Interface Pill backed by shadcn Badge */
export function VlanPill({ label }: { label: string }) {
  const upper = label.toUpperCase();
  let variant: VariantProps<typeof badgeVariants>["variant"] = "subtle";
  if (upper === "WAN" || upper === "GPON" || upper.includes("PROTON") || upper === "TLSCL") {
    variant = "blue";
  } else if (upper === "LAN") {
    variant = "ok";
  } else if (upper === "NAS") {
    variant = "cyan";
  } else if (upper === "PRXMX" || upper.includes("PROX")) {
    variant = "warn";
  } else if (upper === "IOT") {
    variant = "purple";
  }

  return (
    <Badge variant={variant} className="tabular-nums">
      {label}
    </Badge>
  );
}
