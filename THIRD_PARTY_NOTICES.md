# Third-Party Notices

This project adapts CSS design tokens, UniFi-inspired layout primitives, segmented control patterns, sparkline rendering, and vendor probe iconography from the following open-source project:

## HomeLab OS (`imetn/homelab-os`)

- Repository: https://github.com/imetn/homelab-os
- License: MIT License
- Adapted in:
  - `web/src/styles/tokens.css` (Porcelain Light / Graphite Dark CSS variables & spacing/radius/typography tokens)
  - `web/src/styles/unifi.css` (UniFi OS shell, hairline table, segmented control, search input, status halo pulse, and translucent mobile dock styling)
  - `web/src/components/ui/Primitives.tsx` (ARIA segmented control pattern and Cloudflare/Google probe SVGs)
  - `web/src/components/ui/Charts.tsx` (vertical bar `MiniSparkline` adapted from `InlineSparkline`)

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
