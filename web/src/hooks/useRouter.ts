import { useCallback, useEffect, useState } from "react";
import type { NavSection } from "../components/AppShell";

export interface AppRoute {
  section: NavSection;
  iface?: string;
  mac?: string;
  zone?: string;
}

const SECTION_PATHS: Record<NavSection, string> = {
  overview: "/",
  interfaces: "/interfaces",
  gateways: "/gateways",
  devices: "/devices",
};

const SECTION_TITLES: Record<NavSection, string> = {
  overview: "Overview — OPNsense OS",
  interfaces: "Interfaces — OPNsense OS",
  gateways: "Gateways — OPNsense OS",
  devices: "Devices — OPNsense OS",
};

function parseLocation(loc: Location): { route: AppRoute; unknownPath: boolean } {
  const rawPath = loc.pathname.replace(/\/+$/, "").toLowerCase() || "/";
  const params = new URLSearchParams(loc.search);
  const iface = params.get("iface")?.trim() || undefined;
  const mac = params.get("mac")?.trim() || undefined;
  const zone = params.get("zone")?.trim() || undefined;

  switch (rawPath) {
    case "/":
      return { route: { section: "overview", mac }, unknownPath: false };
    case "/interfaces":
      return { route: { section: "interfaces", iface }, unknownPath: false };
    case "/gateways":
      return { route: { section: "gateways" }, unknownPath: false };
    case "/devices":
      return { route: { section: "devices", mac, zone }, unknownPath: false };
    default:
      return { route: { section: "overview" }, unknownPath: true };
  }
}

export function buildRouteUrl(route: AppRoute): string {
  const basePath = SECTION_PATHS[route.section];
  const params = new URLSearchParams();

  if (route.section === "interfaces" && route.iface) {
    params.set("iface", route.iface);
  }
  if (route.section === "devices" && route.zone && route.zone !== "All") {
    params.set("zone", route.zone);
  }
  if ((route.section === "devices" || route.section === "overview") && route.mac) {
    params.set("mac", route.mac);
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
