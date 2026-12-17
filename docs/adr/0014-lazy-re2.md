---
status: accepted
date: 2026-12-17
---

# Use lazy RE2 in the persistent Betterleaks helper

Supersedes [MADR 0013](0013-betterleaks.md).

## Context and problem statement

The original comparison used repeated prose. On clean 1 MiB JSON logs on
Linux, p95 rose to 354 ms with Go's standard library. The target is 25 ms.
Should the helper switch engines or compile all detection patterns at startup?

## Decision drivers

Preserve exact screening results and offline operation. Limit the time other
sessions wait for a scan or helper restart. Keep memory bounded per instance.

## Considered options

- Go's standard library with lazy compilation starts fastest and uses the
  least memory. It misses latency targets for large source files, dependency
  metadata, logs and configuration.
- Lazy RE2 starts more slowly but meets the source, dependency and log targets.
- Upstream `WithPrecompile()` increases startup latency and memory for both
  engines. It does not improve warm pass counts or remove the first-use delay.

## Decision outcome

Use Betterleaks 2.0.3 with RE2 and upstream lazy compilation in the
[runtime adapter](https://github.com/nb-99/gategoblin/issues/14). Retain the
[helper contract](0013-betterleaks.md#decision-outcome) from MADR 0013 except
for the engine selection. Each plugin instance owns one helper and a bounded
sequential queue. Preserve waiting requests across replacement and retry an
interrupted scan at most once within the original caller deadline.

## Consequences

Compared with lazy stdlib, lazy RE2 adds about 11 ms to readiness p95 on
macOS and 21 ms on Linux. Warm peak memory increases by 3 to 6 MiB. Investigate
[first use](https://github.com/nb-99/gategoblin/issues/42) separately from
[dense configuration](https://github.com/nb-99/gategoblin/issues/41). Neither
investigation blocks the adapter. Measure [queue delay](0015-scan-timing.md)
before considering parallel scans.

## Confirmation

The [four-way comparison](https://github.com/nb-99/gategoblin/pull/40) for
[#36](https://github.com/nb-99/gategoblin/issues/36) checked 12 cases and
eight additional patterns on macOS ARM64 and Linux x86-64. All variants
matched the expected text. On each host RE2 met 26 of 30 warm targets and
stdlib met 14. Precompiled RE2 took 614 ms p95 to become ready on Linux,
above the 500 ms target.

Lazy RE2 still missed both 64 KiB and 1 MiB configuration targets. On Linux,
clean 1 MiB configuration took 360 ms p95 and ran at 2.82 MiB/s. Reproduce
with `nix develop .#evaluation -c just bench-engines`. Keep the original
[targets and installed-host checks](0013-betterleaks.md#confirmation).
Verify the shipped helper selects lazy RE2 and passes the same exact-output
checks. Report budget misses separately from incorrect results.
