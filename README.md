# PNG Squeeze — Lossless Screenshot Compressor

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/torunghs/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/torunghs/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

Entry for [make.fun's "Squeeze screenshots into the smallest PNG, 27 November 2026" bounty](https://make.fun/bounty/png-squeeze-01-run-20261127) (`png-squeeze-01-run-20261127`). One program (`main.ts`, Node 22, no dependencies) reads eight 1280×720 RGBA screenshots and rewrites each as the smallest lossless PNG it can.

## How it works

1. **Decode** the stored PNG to RGBA.
2. **Analyse**: opaque? grey? at most 256 colours? one transparent key value?
3. **Try every lossless form** that holds the image exactly — palette by count / by luminance, grey / grey+alpha / RGB / RGBA, with a tRNS key when the image is opaque-or-one-transparent-value — and, for each form, every filter choice per row: fixed 0–4, minimum-sum, fewest-distinct-pairs, and brute force (each filter weighed by a real zlib run at level 4 over the 32 KiB written before the row).
4. **Screen** every candidate with zlib level 6, then write the winner with an **optimal-parse DEFLATE** (shortest-path parse over hash-chain matches, dynamic Huffman blocks, one refinement pass with dynamic costs; hash-chain depth adapts to the data's size and screened hardness) or zlib level 9, whichever is smaller.
5. **Verify**: every answer is decoded again and checked pixel-for-pixel against the input before it is written; a candidate that fails verification is discarded.

Everything is deterministic — no clock, no randomness, no network — so two runs write the same bytes. The whole set runs in ~40 seconds on one CPU, inside the 60-second wall budget.

## Local results (practice set, kit scorer)

| | score (of 1,000,000) |
|---|---|
| House baseline (fixed-paeth 1.0.0) | 420,399 |
| This entry | **728,480** |

Two further sets drawn from the kit generator with fresh seeds: 731,296 and 731,022, all 8/8 instances answered, byte-identical outputs across repeated runs.

## Run it

```sh
mkdir -p out && MAKEFUN_INPUT_DIR=<input> MAKEFUN_OUTPUT_DIR=out node main.ts
```

`main.ts` reads `/input/<id>/image.png` (or `$MAKEFUN_INPUT_DIR`) and writes `/output/<id>/image.png` (or `$MAKEFUN_OUTPUT_DIR`), creating each output directory itself.
