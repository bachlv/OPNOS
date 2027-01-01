import { useCallback, useEffect, useState } from "react";
import type { NavSection } from "./app-shell";
import type { ClientDetailTab, SettingsTab } from "@/lib/types";

export interface AppRoute {
  section: NavSection;
  iface?: string;
  mac?: string;
  zone?: string;
  tab?: ClientDetailTab;
  settingsTab?: SettingsTab;
}

const SECTION_PATHS: Record<NavSection, string> = {
  overview: "/",
  topology: "/topology",
  interfaces: "/interfaces",
  gateways: "/gateways",
  clients: "/clients",
  timeline: "/timeline",
  settings: "/settings",
};

const SECTION_TITLES: Record<NavSection, string> = {
  overview: "Overview — OPNOS",
  topology: "Topology — OPNOS",
  interfaces: "Interfaces — OPNOS",
  gateways: "Gateways — OPNOS",
  clients: "Clients — OPNOS",
  timeline: "Timeline — OPNOS",
  settings: "Settings — OPNOS",
};

function parseSettingsTab(raw?: string): { tab: SettingsTab; canonicalize: boolean } {
  switch (raw) {
    case "paired-devices":
      return { tab: "paired-devices", canonicalize: false };
    case "access-points":
      return { tab: "access-points", canonicalize: false };
    case "authentication":
      return { tab: "authentication", canonicalize: false };
    case "general":
      return { tab: "general", canonicalize: false };
    default:
      return { tab: "paired-devices", canonicalize: true };
  }
}

function parseLocation(loc: Location): {
  route: AppRoute;
  unknownPath: boolean;
  canonicalize: boolean;
} {
  const rawPath = loc.pathname.replace(/\/+$/, "").toLowerCase() || "/";
  const params = new URLSearchParams(loc.search);
  const iface = params.get("iface")?.trim() || undefined;
  const mac = params.get("mac")?.trim() || undefined;
  const zone = params.get("zone")?.trim() || undefined;
  const rawTab = params.get("tab")?.trim().toLowerCase();
  const isLiveAlias = rawTab === "live";
  const tab: ClientDetailTab | undefined =
    rawTab === "activity" || isLiveAlias ? "activity" : undefined;

  switch (rawPath) {
    case "/":
      return { route: { section: "overview", mac }, unknownPath: false, canonicalize: false };
    case "/topology":
      return { route: { section: "topology" }, unknownPath: false, canonicalize: false };
    case "/interfaces":
      return { route: { section: "interfaces", iface }, unknownPath: false, canonicalize: false };
    case "/gateways":
      return { route: { section: "gateways" }, unknownPath: false, canonicalize: false };
    case "/clients":
      return {
        route: { section: "clients", mac, zone, tab: mac ? tab : undefined },
        unknownPath: false,
        canonicalize: Boolean(mac && isLiveAlias),
      };
    case "/devices":
      return { route: { section: "clients", mac, zone, tab: mac ? tab : undefined }, unknownPath: false, canonicalize: true };
    case "/timeline":
      return { route: { section: "timeline", mac }, unknownPath: false, canonicalize: false };
    case "/settings": {
      const parsed = parseSettingsTab(rawTab);
      return {
        route: { section: "settings", settingsTab: parsed.tab },
        unknownPath: false,
        canonicalize: parsed.canonicalize,
      };
    }
    default:
      return { route: { section: "overview" }, unknownPath: true, canonicalize: false };
  }
}

export function buildRouteUrl(route: AppRoute): string {
  const basePath = SECTION_PATHS[route.section];
  const params = new URLSearchParams();

  if (route.section === "interfaces" && route.iface) {
    params.set("iface", route.iface);
  }
  if (route.section === "clients" && route.zone && route.zone !== "All") {
    params.set("zone", route.zone);
  }
  if ((route.section === "clients" || route.section === "overview" || route.section === "timeline") && route.mac) {
    params.set("mac", route.mac);
  }
  if (route.section === "clients" && route.mac && route.tab === "activity") {
    params.set("tab", "activity");
  }
  if (route.section === "settings") {
    params.set("tab", route.settingsTab ?? "paired-devices");
  }

  const query = params.toString();
  return query ? `${basePath}?${query}` : basePath;
}

export function useRouter() {
  const [route, setRoute] = useState<AppRoute>(() => {
    const parsed = parseLocation(window.location);
    if (parsed.unknownPath) {
      try {
        window.history.replaceState(null, "", "/");
      } catch {
        // ignore history errors in restricted contexts
      }
    } else if (parsed.canonicalize) {
      try {
        window.history.replaceState(null, "", buildRouteUrl(parsed.route));
      } catch {
        // ignore history errors in restricted contexts
      }
    }
    return parsed.route;
  });

  // Sync document.title whenever the active section changes
  useEffect(() => {
    document.title = SECTION_TITLES[route.section];
  }, [route.section]);

  // Listen to browser Back / Forward navigation
  useEffect(() => {
    const onPopState = () => {
      const parsed = parseLocation(window.location);
      if (parsed.unknownPath) {
        try {
          window.history.replaceState(null, "", "/");
        } catch {
          // ignore
        }
      } else if (parsed.canonicalize) {
        try {
          window.history.replaceState(null, "", buildRouteUrl(parsed.route));
        } catch {
          // ignore
        }
      }
      setRoute(parsed.route);
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  const navigate = useCallback((next: AppRoute, options?: { replace?: boolean }) => {
    const url = buildRouteUrl(next);
    const currentUrl = `${window.location.pathname}${window.location.search}`;
    if (url !== currentUrl) {
      try {
        if (options?.replace) {
          window.history.replaceState(null, "", url);
        } else {
          window.history.pushState(null, "", url);
        }
      } catch {
        // ignore
      }
    }
    setRoute(next);
  }, []);

  return { route, navigate };
}
