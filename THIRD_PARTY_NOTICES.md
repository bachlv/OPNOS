# Third-Party Notices

This project directly ports and adapts design tokens, UniFi-inspired layout primitives, the 3D N150 router chassis illustration, vector hardware device glyphs, mirrored vertical bar throughput histograms, health bars, segmented controls, and probe vendor iconography from the following open-source project:

## HomeLab OS (`imetn/homelab-os`)

- Repository: https://github.com/imetn/homelab-os
- License: MIT License
- Ported / Adapted in:
  - `web/src/modules/timeline/timeline-view.tsx` (Timeline pane composition, day ruler, and event stream adapted from `src/features/timeline/` at upstream commit `a33e4a7`)
  - `web/src/styles/tailwind.css` (Porcelain Light / Graphite Dark CSS variables and spacing, radius, and typography tokens)
  - `web/src/modules/overview/n150-defs.tsx` and `web/src/modules/overview/n150-chassis.tsx` (3D N150 router chassis SVG/CSS artwork, port LEDs, and animated live RJ45 cable flows)
  - `web/src/components/hardware-glyph.tsx` (vector hardware product icons for Apple devices, NAS/servers, switches/routers, and smart-home/IoT appliances)
  - `web/src/components/ui/charts.tsx` (mirrored vertical bar `DualBarChart` ported from `DualAreaChart`, 2px `MiniSparkline` ported from `InlineSparkline`, and 24-segment `LineHealthBar` ported from `IspHealthBar`)
  - `web/src/components/ui/brand-mark.tsx`, `web/src/components/ui/half-moon-icon.tsx`, `web/src/components/ui/segmented-control.tsx`, and `web/src/components/ui/gateway-vendor-icon.tsx` (pixel-dissolve brand mark, half-moon icon, segmented control, and Cloudflare/Google probe SVGs)
  - `web/src/app/app-shell.tsx` and `web/src/modules/overview/overview-view.tsx` (UniFi V5 44px top bar, 50px slim icon rail, translucent mobile dock, and 2-column Gateway Inspector + flat right main canvas layout)
  - `web/src/modules/devices/clients-view.tsx` and `web/src/modules/overview/overview-client-strip.tsx` (whisper borderless tables and active client strip)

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

## Hugeicons

The interface uses the Hugeicons React renderer and Free Stroke Rounded icons.

- Repository: https://github.com/hugeicons/hugeicons
- Packages: `@hugeicons/react` and `@hugeicons/core-free-icons`

```text
MIT License

Copyright (c) 2025 Hugeicons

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
