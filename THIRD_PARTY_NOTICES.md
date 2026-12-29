# Third-Party Notices

This project directly ports and adapts design tokens, UniFi-inspired layout primitives, the 3D N150 router chassis illustration, vector hardware device glyphs, mirrored vertical bar throughput histograms, health bars, segmented controls, and probe vendor iconography from the following open-source project:

## HomeLab OS (`imetn/homelab-os`)

- Repository: https://github.com/imetn/homelab-os
- License: MIT License
- Ported / Adapted in:
  - `web/src/styles/tokens.css` (Porcelain Light / Graphite Dark CSS variables & spacing/radius/typography tokens)
  - `web/src/styles/unifi.css` (UniFi V5 44px top bar, 50px slim icon rail, whisper borderless tables, segmented control, active client strip, translucent mobile dock, and 3D N150 chassis structural CSS)
  - `web/src/components/N150Defs.tsx` & `web/src/components/N150Chassis.tsx` (3D N150 router chassis SVG/CSS artwork, port LEDs, and animated live RJ45 cable flows)
  - `web/src/components/HardwareGlyph.tsx` (vector hardware product icons for Apple devices, NAS/servers, switches/routers, and smart-home/IoT appliances)
  - `web/src/components/ui/Charts.tsx` (mirrored vertical bar `DualBarChart` ported from `DualAreaChart`, 2px `MiniSparkline` ported from `InlineSparkline`, and 24-segment `LineHealthBar` ported from `IspHealthBar`)
  - `web/src/components/ui/Primitives.tsx` (pixel-dissolve `BrandMark`, `HalfMoonIcon`, ARIA `SegmentedControl`, and Cloudflare/Google probe SVGs)
  - `web/src/components/AppShell.tsx` & `web/src/components/OverviewView.tsx` (UniFi OS shell and 2-column Gateway Inspector + flat right main canvas layout)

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
