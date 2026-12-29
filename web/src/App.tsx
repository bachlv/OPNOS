import { useEffect, useState } from "react";
import { DevicesSection } from "./components/DevicesSection";
import { GatewaysSection } from "./components/GatewaysSection";
import { Header } from "./components/Header";
import { InterfacesSection } from "./components/InterfacesSection";
import { SystemStrip } from "./components/SystemStrip";
import { useTelemetry } from "./hooks/useTelemetry";

export function App() {
  const [dark, setDark] = useState<boolean>(() => {
    const saved = window.localStorage.getItem("opnsense-os-theme");
    return saved ? saved === "dark" : true;
  });

  const [selectedIface, setSelectedIface] = useState<string>("pppoe0");
  const telemetry = useTelemetry();

  useEffect(() => {
    const root = document.documentElement;
    if (dark) {
      root.classList.add("dark");
    } else {
      root.classList.remove("dark");
    }
    window.localStorage.setItem("opnsense-os-theme", dark ? "dark" : "light");
  }, [dark]);

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900 transition-colors dark:bg-[#090d16] dark:text-slate-100">
      <Header
        hello={telemetry.hello}
        system={telemetry.latestTick?.system ?? null}
        wsConnected={telemetry.wsConnected}
        agentConnected={telemetry.agentConnected}
        dark={dark}
        onToggleTheme={() => setDark((d) => !d)}
      />

      <main className="mx-auto max-w-7xl space-y-6 px-4 py-6 sm:px-6">
        <SystemStrip
          system={telemetry.latestTick?.system ?? null}
          hello={telemetry.hello}
        />

        <InterfacesSection
          interfaces={telemetry.latestTick?.interfaces ?? []}
          history={telemetry.history}
          selectedIface={selectedIface}
          onSelectIface={setSelectedIface}
          range={telemetry.range}
          onChangeRange={telemetry.setRange}
          historyLoading={telemetry.historyLoading}
          dark={dark}
        />

        <GatewaysSection gateways={telemetry.latestTick?.gateways ?? []} />

        <DevicesSection devices={telemetry.devices} />
      </main>
    </div>
  );
}

export default App;
