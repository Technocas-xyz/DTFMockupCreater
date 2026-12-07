# Printer ICC profiles

Put printer / ink / film ICC profiles (`.icc` or `.icm`) in this folder. They are
mounted read-only into the print-ready service at `/app/profiles`, and appear in
the Print Ready page's "Printer profile" list without rebuilding the container.

A selected profile is used for a soft-proof only. The page reports how much of
the artwork falls outside the printer's gamut. The exported file stays sRGB,
and your RIP applies the printer profile when it prints.
