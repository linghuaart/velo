#!/usr/bin/env bash
set -euo pipefail

# Single reproducible benchmark runner for Velo 2.0.
# Respects the 16GB RAM limit by capping Cargo concurrency at -j 2.

export CARGO_BUILD_JOBS="${CARGO_BUILD_JOBS:-2}"

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT_DIR="${BENCH_OUT_DIR:-/tmp/velo-bench-results}"
mkdir -p "$OUT_DIR"

TIMESTAMP="$(date -u +%Y%m%dT%H%M%SZ)"
GIT_SHA="$(git -C "$ROOT_DIR" rev-parse --short HEAD 2>/dev/null || echo unknown)"

echo "================================================================"
echo "Velo 2.0 Benchmark Suite  |  commit=${GIT_SHA}  |  ${TIMESTAMP}"
echo "CARGO_BUILD_JOBS=${CARGO_BUILD_JOBS}"
echo "================================================================"

echo ""
echo "## 1. Rust velo-ai release benchmarks"
echo ""
VELO_OUT="$OUT_DIR/velo_ai_${GIT_SHA}_${TIMESTAMP}.txt"
cargo bench \
  --manifest-path "$ROOT_DIR/velo-ai/Cargo.toml" \
  --bench velo_ai_perf \
  -j "$CARGO_BUILD_JOBS" | tee "$VELO_OUT"

echo ""
echo "## 2. Frontend bundle, CSS & TS microbenchmarks"
echo ""
FE_OUT="$OUT_DIR/frontend_${GIT_SHA}_${TIMESTAMP}.txt"
(cd "$ROOT_DIR/cardinal" && node scripts/bench-frontend.mjs) | tee "$FE_OUT"

if [[ "${RUN_SEARCH_CACHE_BENCH:-0}" == "1" ]]; then
  echo ""
  echo "## 3. search-cache Criterion benchmark (BENCH_CORPUS_DIR=${BENCH_CORPUS_DIR:-$ROOT_DIR/velo-ai/src})"
  echo ""
  SC_OUT="$OUT_DIR/search_cache_${GIT_SHA}_${TIMESTAMP}.txt"
  BENCH_CORPUS_DIR="${BENCH_CORPUS_DIR:-$ROOT_DIR/velo-ai/src}" \
    cargo +nightly-2025-12-11 bench \
      --manifest-path "$ROOT_DIR/search-cache/Cargo.toml" \
      --bench walk_and_search \
      -j "$CARGO_BUILD_JOBS" \
      -- --quick | tee "$SC_OUT"
fi

echo ""
echo "Saved raw outputs under: $OUT_DIR"
