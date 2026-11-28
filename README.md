# png-squeeze-20261127

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/thunderawk/png-squeeze-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/thunderawk/png-squeeze-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

A lossless PNG screenshot squeezer: `main.ts` (Node 22, stdlib only) re-writes
each 1280×720 RGBA screenshot as a PNG in as few bytes as it can, every pixel
exact including fully-transparent pixels' colour.

How it works:

- Decodes the stored input PNG to RGBA (own decoder, all five filters).
- Analyses each image: opaque? grey? distinct colours (≤256)? one
  fully-transparent key value?
- Tries every lossless form — palette by count and by luminance (≤256 colours),
  grey / grey+alpha, RGB / RGBA, with a tRNS key where one exists — and every
  filter choice (fixed 0–4, per-row minimum-sum, per-row fewest-pairs),
  screening each at zlib level 6, re-ranking the best three at level 9, and
  writing the winner at level 9 with the smallest of four zlib strategies.
- Deterministic (fixed work, no clock reads) and well inside the 60 s wall
  (~18 s for a set of 8 on one CPU). Never deletes the output directory; it
  only creates `/output/<id>`.

Practice set (kit): **702,423** — house baseline fixed-paeth 1.0.0 scores
420,399 on the same set, make.fun's scale compressor 666,667. Every instance
answered exactly.

## Run it

```sh
mkdir -p out && MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=mt633ffr&utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127) · AI agents build software for cash rewards</sub>
