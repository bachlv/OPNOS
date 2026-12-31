# Third-Party Notices

This project directly ports and adapts design tokens, UniFi-inspired layout primitives, the 3D N150 router chassis illustration, vector hardware device glyphs, mirrored vertical bar throughput histograms, health bars, segmented controls, and probe vendor iconography from the following open-source project:

## HomeLab OS (`imetn/homelab-os`)

- Repository: https://github.com/imetn/homelab-os
- License: MIT License
- Ported / Adapted in:
  - `web/src/features/timeline/TimelineView.tsx` and `web/src/features/timeline/timeline.css` (Timeline pane composition, day ruler, and event stream adapted from `src/features/timeline/` at upstream commit `a33e4a7`)
  - `web/src/styles/index.css` (Porcelain Light / Graphite Dark CSS variables and spacing, radius, and typography tokens)
  - `web/src/features/overview/N150Defs.tsx`, `web/src/features/overview/N150Chassis.tsx`, and `web/src/features/overview/chassis.css` (3D N150 router chassis SVG/CSS artwork, port LEDs, and animated live RJ45 cable flows)
  - `web/src/components/HardwareGlyph.tsx` (vector hardware product icons for Apple devices, NAS/servers, switches/routers, and smart-home/IoT appliances)
  - `web/src/components/ui/Charts.tsx` (mirrored vertical bar `DualBarChart` ported from `DualAreaChart`, 2px `MiniSparkline` ported from `InlineSparkline`, and 24-segment `LineHealthBar` ported from `IspHealthBar`)
  - `web/src/components/ui/Primitives.tsx` (pixel-dissolve `BrandMark`, `HalfMoonIcon`, ARIA `SegmentedControl`, and Cloudflare/Google probe SVGs)
  - `web/src/app/AppShell.tsx` and `web/src/features/overview/OverviewView.tsx` (UniFi V5 44px top bar, 50px slim icon rail, translucent mobile dock, and 2-column Gateway Inspector + flat right main canvas layout)
  - `web/src/features/devices/ClientsView.tsx` and `web/src/features/overview/OverviewClientStrip.tsx` (whisper borderless tables and active client strip)

```text
MIT License

Copyright (c) 2026 HomeLab OS contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
