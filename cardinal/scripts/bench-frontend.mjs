import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import zlib from 'node:zlib';
import { build as esbuild } from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FE_ROOT = path.resolve(__dirname, '..');
const SRC_ROOT = path.join(FE_ROOT, 'src');
const DIST_ROOT = path.join(FE_ROOT, 'dist');

function walkFiles(dir, ext) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkFiles(full, ext));
    } else if (entry.name.endsWith(ext)) {
      out.push(full);
    }
  }
  return out;
}

function countCssRulesAndSelectors(cssText) {
  // Strip comments first so commented-out braces/commas don't skew counts
  const stripped = cssText.replace(/\/\*[\s\S]*?\*\//g, '');
  let rules = 0;
  let selectors = 0;
  let depth = 0;
  let buf = '';
  for (let i = 0; i < stripped.length; i++) {
    const ch = stripped[i];
    if (ch === '{') {
      const header = buf.trim();
      if (header && !header.startsWith('@')) {
        rules += 1;
        // Count comma-separated selectors outside brackets/parens
        let paren = 0;
        let bracket = 0;
        let count = 1;
        for (let j = 0; j < header.length; j++) {
          const c = header[j];
          if (c === '(') paren++;
          else if (c === ')') paren = Math.max(0, paren - 1);
          else if (c === '[') bracket++;
          else if (c === ']') bracket = Math.max(0, bracket - 1);
          else if (c === ',' && paren === 0 && bracket === 0) count++;
        }
        selectors += count;
      }
      buf = '';
      depth++;
    } else if (ch === '}') {
      buf = '';
      depth = Math.max(0, depth - 1);
    } else if (ch === ';' && depth > 0) {
      buf = '';
    } else {
      buf += ch;
    }
  }
  return { rules, selectors };
}

function percentile(samples, p) {
  const sorted = [...samples].sort((a, b) => a - b);
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.round((sorted.length - 1) * p));
  return sorted[idx];
}

function measure(name, dataset, iterations, fn) {
  // Warmup
  for (let i = 0; i < Math.min(3, iterations); i++) fn();
  const samples = [];
  let last = 0;
  for (let i = 0; i < iterations; i++) {
    const t0 = performance.now();
    last = fn();
    samples.push(performance.now() - t0);
  }
  return {
    name,
    dataset,
    iterations,
    median_ms: Number(percentile(samples, 0.5).toFixed(4)),
    p95_ms: Number(percentile(samples, 0.95).toFixed(4)),
    checksum: last,
  };
}

async function runTsMicrobenches() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'velo-fe-bench-'));
  try {
    const bundlePath = path.join(tmpDir, 'utils.mjs');
    const entryCode = `
      export { detectActiveFilters, applyCategoryFilter, getSyntaxSuggestions } from ${JSON.stringify(path.join(SRC_ROOT, 'utils/veloQueryFilters.ts'))};
      export { computeFrecencyScoreMap } from ${JSON.stringify(path.join(SRC_ROOT, 'utils/frecency.ts'))};
      export { splitPath } from ${JSON.stringify(path.join(SRC_ROOT, 'utils/path.ts'))};
    `;
    await esbuild({
      stdin: { contents: entryCode, resolveDir: FE_ROOT, loader: 'ts' },
      bundle: true,
      format: 'esm',
      platform: 'node',
      outfile: bundlePath,
      logLevel: 'silent',
    });

    // Stub minimal localStorage for frecency import safety
    globalThis.localStorage = {
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {},
    };
    const mod = await import(pathToFileURL(bundlePath).href);

    const sampleQueries = [
      'ext:png;jpg;jpeg;webp;gif;heic;svg;tiff;bmp;ico size:>10MB dm:pastweek peacock',
      'folder: /Users/jason/Photos enamel',
      'doc: report.pdf',
      'size:>100MB dm:pastmonth archive',
      'video: demo.mp4',
    ];

    const suggestQueries = ['ex', 'si', 'dm:', 'fo', 'ki'];

    const nowBase = Date.now();
    const records = Array.from({ length: 200 }, (_, i) => ({
      path: `/Users/bench/Photos/Enamel/item_${String(i).padStart(4, '0')}.jpg`,
      count: (i % 15) + 1,
      lastOpenedAt: nowBase - i * 3600_000,
    }));

    const paths = Array.from(
      { length: 200 },
      (_, i) => `/Users/bench/Desktop/Code/project_${i % 10}/src/components/Item_${i}.tsx`,
    );

    const benches = [];
    benches.push(
      measure('ts_veloQueryFilters_detect_10k', '5 queries x 2000', 10, () => {
        let hits = 0;
        for (let r = 0; r < 2000; r++) {
          for (const q of sampleQueries) {
            const f = mod.detectActiveFilters(q);
            if (f.category !== 'all') hits++;
          }
        }
        return hits;
      }),
    );

    benches.push(
      measure('ts_veloQueryFilters_apply_10k', '5 queries x 2000', 10, () => {
        let len = 0;
        for (let r = 0; r < 2000; r++) {
          for (const q of sampleQueries) {
            len += mod.applyCategoryFilter(q, 'image').length;
          }
        }
        return len;
      }),
    );

    benches.push(
      measure('ts_veloQueryFilters_suggest_5k', '5 queries x 1000', 10, () => {
        let count = 0;
        for (let r = 0; r < 1000; r++) {
          for (const q of suggestQueries) {
            count += mod.getSyntaxSuggestions(q, q.length).length;
          }
        }
        return count;
      }),
    );

    benches.push(
      measure('ts_frecency_score_map_1k', '200 records x 1000', 10, () => {
        let total = 0;
        for (let r = 0; r < 1000; r++) {
          total += Object.keys(mod.computeFrecencyScoreMap(records, nowBase)).length;
        }
        return total;
      }),
    );

    benches.push(
      measure('ts_splitPath_20k', '200 paths x 100', 10, () => {
        let len = 0;
        for (let r = 0; r < 100; r++) {
          for (const p of paths) {
            len += mod.splitPath(p).name.length;
          }
        }
        return len;
      }),
    );

    return benches;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function main() {
  // 1. Cold Vite build timing
  const tBuild0 = performance.now();
  execFileSync('npm', ['run', 'build'], {
    cwd: FE_ROOT,
    stdio: 'pipe',
    env: { ...process.env, NODE_ENV: 'production' },
  });
  const buildMs = performance.now() - tBuild0;

  // 2. Measure dist/ JS & CSS sizes (raw + gzip)
  const jsFiles = walkFiles(DIST_ROOT, '.js');
  const cssFiles = walkFiles(DIST_ROOT, '.css');

  let jsRaw = 0;
  let jsGzip = 0;
  let largestJs = { file: '', bytes: 0 };
  for (const f of jsFiles) {
    const buf = fs.readFileSync(f);
    jsRaw += buf.length;
    jsGzip += zlib.gzipSync(buf, { level: 9 }).length;
    if (buf.length > largestJs.bytes) {
      largestJs = { file: path.basename(f), bytes: buf.length };
    }
  }

  let cssRaw = 0;
  let cssGzip = 0;
  let distCssRules = 0;
  let distCssSelectors = 0;
  for (const f of cssFiles) {
    const buf = fs.readFileSync(f);
    cssRaw += buf.length;
    cssGzip += zlib.gzipSync(buf, { level: 9 }).length;
    const stats = countCssRulesAndSelectors(buf.toString('utf8'));
    distCssRules += stats.rules;
    distCssSelectors += stats.selectors;
  }

  // 3. Measure source CSS rules & selectors
  const srcCssFiles = walkFiles(SRC_ROOT, '.css');
  let srcCssLines = 0;
  let srcCssRules = 0;
  let srcCssSelectors = 0;
  for (const f of srcCssFiles) {
    const text = fs.readFileSync(f, 'utf8');
    srcCssLines += text ? text.replace(/\r?\n$/, '').split(/\r?\n/).length : 0;
    const stats = countCssRulesAndSelectors(text);
    srcCssRules += stats.rules;
    srcCssSelectors += stats.selectors;
  }

  // 4. Pure TS hot-path microbenchmarks
  const tsBenches = await runTsMicrobenches();

  const report = {
    vite_build_ms: Number(buildMs.toFixed(1)),
    dist: {
      js_files: jsFiles.length,
      js_raw_bytes: jsRaw,
      js_gzip_bytes: jsGzip,
      largest_js_file: largestJs.file,
      largest_js_bytes: largestJs.bytes,
      css_files: cssFiles.length,
      css_raw_bytes: cssRaw,
      css_gzip_bytes: cssGzip,
      css_rules: distCssRules,
      css_selectors: distCssSelectors,
    },
    src_css: {
      files: srcCssFiles.length,
      lines: srcCssLines,
      rules: srcCssRules,
      selectors: srcCssSelectors,
    },
    ts_benches: tsBenches,
  };

  console.log('| Frontend Metric | Value |');
  console.log('|---|---:|');
  console.log(`| Cold Vite build | ${report.vite_build_ms.toFixed(1)} ms |`);
  console.log(
    `| dist JS (${report.dist.js_files} files) | ${(jsRaw / 1024).toFixed(2)} KiB raw / ${(jsGzip / 1024).toFixed(2)} KiB gzip |`,
  );
  console.log(
    `| dist CSS (${report.dist.css_files} files) | ${(cssRaw / 1024).toFixed(2)} KiB raw / ${(cssGzip / 1024).toFixed(2)} KiB gzip |`,
  );
  console.log(
    `| dist CSS rules / selectors | ${distCssRules} rules / ${distCssSelectors} selectors |`,
  );
  console.log(
    `| src CSS (${srcCssFiles.length} files) | ${srcCssLines} lines / ${srcCssRules} rules / ${srcCssSelectors} selectors |`,
  );
  console.log(
    `| Largest JS chunk | \`${largestJs.file}\` (${(largestJs.bytes / 1024).toFixed(2)} KiB) |`,
  );
  console.log('');
  console.log('| TS Microbenchmark | Dataset | Iters | Median (ms) | P95 (ms) |');
  console.log('|---|---|---:|---:|---:|');
  for (const b of tsBenches) {
    console.log(
      `| \`${b.name}\` | ${b.dataset} | ${b.iterations} | ${b.median_ms.toFixed(4)} | ${b.p95_ms.toFixed(4)} |`,
    );
  }
  console.log('---JSON-BEGIN---');
  console.log(JSON.stringify(report, null, 2));
  console.log('---JSON-END---');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
