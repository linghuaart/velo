use std::hint::black_box;
use std::time::Instant;

use image::{DynamicImage, Rgb, RgbImage};
use serde::Serialize;
use tempfile::tempdir;
use velo_ai::{
    AiBrowseRequest, AiBrowseSort, AiClusterRequest, AiSearchRequest, AiVisualMapRequest,
    DominantColor, EMBEDDING_DIM, FileModality, FileUpsert, HybridSearcher, IndexStore,
    SegmentInput, browse_assets, build_fts_query, cluster_similar_files, compute_visual_map,
    extract_dominant_colors_from_image, library_insights, rgb_to_lab,
};

#[derive(Serialize)]
struct BenchMetric {
    name: String,
    dataset: String,
    iterations: usize,
    median_ms: f64,
    p95_ms: f64,
    min_ms: f64,
    max_ms: f64,
    items_checked: usize,
}

/// Deterministic xorshift64 PRNG so every benchmark run uses identical data.
struct Rng(u64);

impl Rng {
    fn new(seed: u64) -> Self {
        Self(seed)
    }

    fn next_u64(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        self.0 = x;
        x
    }

    fn next_f32_signed(&mut self) -> f32 {
        // [-1.0, 1.0]
        let u = (self.next_u64() >> 40) as f32 / ((1u32 << 24) as f32);
        u * 2.0 - 1.0
    }

    fn next_usize(&mut self, upper: usize) -> usize {
        (self.next_u64() as usize) % upper
    }
}

fn normalized_vec(rng: &mut Rng, basis: &[Vec<f32>], cluster_idx: usize, noise: f32) -> Vec<f32> {
    let base = &basis[cluster_idx % basis.len()];
    let mut v = Vec::with_capacity(EMBEDDING_DIM);
    let mut norm_sq = 0.0f32;
    for &b in base {
        let x = b + rng.next_f32_signed() * noise;
        norm_sq += x * x;
        v.push(x);
    }
    let inv = if norm_sq > 1e-12 {
        norm_sq.sqrt().recip()
    } else {
        1.0
    };
    for x in &mut v {
        *x *= inv;
    }
    v
}

fn build_basis(seed: u64, k: usize) -> Vec<Vec<f32>> {
    let mut rng = Rng::new(seed);
    (0..k)
        .map(|_| {
            let mut v = Vec::with_capacity(EMBEDDING_DIM);
            let mut norm_sq = 0.0f32;
            for _ in 0..EMBEDDING_DIM {
                let x = rng.next_f32_signed();
                norm_sq += x * x;
                v.push(x);
            }
            let inv = norm_sq.sqrt().recip();
            for x in &mut v {
                *x *= inv;
            }
            v
        })
        .collect()
}

const PALETTE_SWATCHES: &[(u8, u8, u8, &str)] = &[
    (0x1A, 0x7F, 0x8E, "#1A7F8E"),
    (0xD4, 0xA4, 0x38, "#D4A438"),
    (0xC4, 0x37, 0x2B, "#C4372B"),
    (0x1F, 0x7A, 0x52, "#1F7A52"),
    (0x1E, 0x2F, 0x54, "#1E2F54"),
    (0xE5, 0x88, 0x80, "#E58880"),
    (0x7B, 0x4F, 0xA3, "#7B4FA3"),
    (0x9B, 0xA0, 0xA6, "#9BA0A6"),
    (0xF2, 0xF1, 0xEC, "#F2F1EC"),
    (0x1A, 0x1A, 0x1D, "#1A1A1D"),
];

const FOLDERS: &[&str] = &[
    "/Users/bench/Photos/Enamel",
    "/Users/bench/Photos/Studio",
    "/Users/bench/Photos/Archive",
    "/Users/bench/Docs/Specs",
    "/Users/bench/Docs/Contracts",
    "/Users/bench/Code/velo",
    "/Users/bench/Videos/Product",
    "/Users/bench/WebClips/Design",
];

const TAG_POOL: &[&str] = &[
    "enamel",
    "brooch",
    "draft",
    "approved",
    "peacock",
    "gold",
    "catalog",
    "hero",
];

const SAMPLE_EXCERPTS: &[&str] = &[
    "孔雀蓝珐琅胸针设计稿，采用鎏金包边与手工烧制工艺，适合秋季画册主图。",
    "Velo 2.0 architecture benchmark note covering local SQLite FTS5 indexing and fp16 cosine search.",
    "Quarterly product launch checklist with pricing tiers, studio lighting setup, and packaging specs.",
    "朱砂红与墨绿撞色样片，保留细腻金属纹理，用于官网首页瀑布流展示。",
    "Customer contract renewal draft including confidentiality clauses and delivery milestones.",
    "async fn search_vectors(query: &[f32], matrix: &[f16]) -> Vec<(usize, f32)> { Vec::new() }",
];

fn make_colors(rng: &mut Rng) -> Vec<DominantColor> {
    let i1 = rng.next_usize(PALETTE_SWATCHES.len());
    let i2 = (i1 + 1 + rng.next_usize(PALETTE_SWATCHES.len() - 1)) % PALETTE_SWATCHES.len();
    let (r1, g1, b1, h1) = PALETTE_SWATCHES[i1];
    let (r2, g2, b2, h2) = PALETTE_SWATCHES[i2];
    let (l1, a1, bb1) = rgb_to_lab(r1, g1, b1);
    let (l2, a2, bb2) = rgb_to_lab(r2, g2, b2);
    vec![
        DominantColor {
            hex: h1.to_string(),
            l: l1,
            a: a1,
            b: bb1,
            ratio: 0.62,
        },
        DominantColor {
            hex: h2.to_string(),
            l: l2,
            a: a2,
            b: bb2,
            ratio: 0.24,
        },
    ]
}

struct SyntheticDoc {
    file: FileUpsert,
    segments: Vec<SegmentInput>,
    tags: Vec<String>,
    note: Option<String>,
    starred: bool,
}

fn generate_dataset(
    seed: u64,
    doc_count: usize,
    extra_segments: usize,
    image_only: bool,
    basis: &[Vec<f32>],
) -> Vec<SyntheticDoc> {
    let mut rng = Rng::new(seed);
    let modalities = [
        FileModality::Image,
        FileModality::Image,
        FileModality::Image,
        FileModality::Document,
        FileModality::Pdf,
        FileModality::Code,
        FileModality::Video,
        FileModality::WebClip,
    ];
    let mut docs = Vec::with_capacity(doc_count);
    for i in 0..doc_count {
        let modality = if image_only {
            FileModality::Image
        } else {
            modalities[i % modalities.len()]
        };
        let folder = if image_only {
            FOLDERS[i % 3]
        } else {
            FOLDERS[i % FOLDERS.len()]
        };
        let ext = match modality {
            FileModality::Image => "jpg",
            FileModality::Document => "docx",
            FileModality::Pdf => "pdf",
            FileModality::Code => "rs",
            FileModality::Video => "mp4",
            FileModality::WebClip => "webloc",
            FileModality::Audio => "m4a",
        };
        let filename = format!("asset_{i:05}.{ext}");
        let path = format!("{folder}/{filename}");
        let cluster_idx = i % basis.len();
        let vec = normalized_vec(&mut rng, basis, cluster_idx, 0.025);
        let excerpt = SAMPLE_EXCERPTS[i % SAMPLE_EXCERPTS.len()].to_string();
        let ocr = if modality == FileModality::Image && i % 3 == 0 {
            Some(format!("OCR 珐琅 编号 {i:04} peacock gold"))
        } else {
            None
        };
        let mut segs = vec![SegmentInput {
            segment_kind: if modality == FileModality::Image {
                "image".to_string()
            } else {
                "chunk".to_string()
            },
            modality,
            loc: Some(0.0),
            loc_end: Some(1.0),
            excerpt: Some(excerpt.clone()),
            body_text: Some(excerpt),
            ocr_text: ocr,
            vec: Some(vec),
        }];

        if i < extra_segments {
            let chunk_vec = normalized_vec(&mut rng, basis, cluster_idx, 0.032);
            segs.push(SegmentInput {
                segment_kind: "chunk".to_string(),
                modality,
                loc: Some(1.0),
                loc_end: Some(2.0),
                excerpt: Some(format!("Secondary segment for {filename} benchmark chunk")),
                body_text: Some(format!(
                    "Secondary segment {i} for {filename} with enamel brooch benchmark metadata"
                )),
                ocr_text: None,
                vec: Some(chunk_vec),
            });
        }

        let tags = if i % 2 == 0 {
            vec![
                TAG_POOL[i % TAG_POOL.len()].to_string(),
                TAG_POOL[(i + 3) % TAG_POOL.len()].to_string(),
            ]
        } else {
            Vec::new()
        };
        let note = if i % 5 == 0 {
            Some(format!("Curated note for item {i}"))
        } else {
            None
        };
        let starred = i % 7 == 0;

        docs.push(SyntheticDoc {
            file: FileUpsert {
                path,
                filename,
                folder_root: folder.to_string(),
                modality,
                mtime: 1_700_000_000 + (i as i64) * 37,
                size: 120_000 + (i as u64) * 1_024,
                content_hash: Some(format!("{i:064x}")),
                dominant_colors: make_colors(&mut rng),
                width: if modality == FileModality::Image || modality == FileModality::Video {
                    Some(1920)
                } else {
                    None
                },
                height: if modality == FileModality::Image || modality == FileModality::Video {
                    Some(1080)
                } else {
                    None
                },
            },
            segments: segs,
            tags,
            note,
            starred,
        });
    }
    docs
}

fn populate_store(store: &IndexStore, docs: &[SyntheticDoc]) {
    for d in docs {
        store
            .upsert_file_with_segments(&d.file, &d.segments)
            .expect("upsert failed");
        if !d.tags.is_empty() || d.note.is_some() || d.starred {
            store
                .set_file_annotation(&d.file.path, d.tags.clone(), d.note.clone(), d.starred)
                .expect("annotation failed");
        }
    }
}

fn percentile_ms(samples: &mut [f64], p: f64) -> f64 {
    samples.sort_by(|a, b| a.total_cmp(b));
    let n = samples.len();
    if n == 0 {
        return 0.0;
    }
    let idx = (((n - 1) as f64) * p).round() as usize;
    samples[idx.min(n - 1)]
}

fn measure<F>(name: &str, dataset: &str, warmup: usize, iterations: usize, mut f: F) -> BenchMetric
where
    F: FnMut() -> usize,
{
    for _ in 0..warmup {
        black_box(f());
    }
    let mut samples = Vec::with_capacity(iterations);
    let mut last_count = 0usize;
    for _ in 0..iterations {
        let t0 = Instant::now();
        last_count = black_box(f());
        samples.push(t0.elapsed().as_secs_f64() * 1000.0);
    }
    let median_ms = percentile_ms(&mut samples, 0.50);
    let p95_ms = percentile_ms(&mut samples, 0.95);
    let min_ms = *samples.first().unwrap_or(&0.0);
    let max_ms = *samples.last().unwrap_or(&0.0);
    BenchMetric {
        name: name.to_string(),
        dataset: dataset.to_string(),
        iterations,
        median_ms,
        p95_ms,
        min_ms,
        max_ms,
        items_checked: last_count,
    }
}

fn main() {
    let basis = build_basis(0x5EED_CAFE_1234_5678, 24);
    let mut metrics = Vec::new();

    // Precompute deterministic query vectors
    let mut q_rng = Rng::new(0xA1B2_C3D4_E5F6_0718);
    let query_vec = normalized_vec(&mut q_rng, &basis, 0, 0.015);

    // 1. store_batch_upsert_500_docs (on-disk SQLite, real WAL + fsync semantics)
    let docs_500 = generate_dataset(0x1111_2222_3333_4444, 500, 0, true, &basis);
    let m_upsert = measure("store_batch_upsert_500_docs", "500 images (on-disk)", 0, 3, || {
        let dir = tempdir().expect("tempdir");
        let db = dir.path().join("bench_500.sqlite");
        let store = IndexStore::open(&db).expect("open db");
        populate_store(&store, &docs_500);
        docs_500.len()
    });
    metrics.push(m_upsert);

    // Prepare 500-image store matching user's ~426-photo library
    let dir_500 = tempdir().expect("tempdir 500");
    let store_500 = std::sync::Arc::new(
        IndexStore::open(dir_500.path().join("lib_500.sqlite")).expect("open 500"),
    );
    populate_store(&store_500, &docs_500);
    let searcher_500 = HybridSearcher::new(store_500.clone());
    searcher_500.load_vectors().expect("load 500 vecs");

    // Prepare 2,000 docs / 3,000 chunks store with 768-dim embeddings
    let docs_2000 = generate_dataset(0x9999_8888_7777_6666, 2_000, 1_000, false, &basis);
    let dir_2000 = tempdir().expect("tempdir 2000");
    let store_2000 = std::sync::Arc::new(
        IndexStore::open(dir_2000.path().join("lib_2000.sqlite")).expect("open 2000"),
    );
    populate_store(&store_2000, &docs_2000);
    let stats_2000 = store_2000.stats().expect("stats 2000");
    assert_eq!(stats_2000.indexed_files, 2_000);
    assert_eq!(stats_2000.vector_count, 3_000);

    // 2a. vector_search_top20_3000_chunks (cold: fresh searcher, includes load_vectors)
    let search_req = AiSearchRequest {
        query: "孔雀蓝 珐琅".to_string(),
        limit: 20,
        ..Default::default()
    };
    metrics.push(measure(
        "vector_search_top20_3000_chunks_cold",
        "2000 docs / 3000 vecs",
        1,
        5,
        || {
            let s = HybridSearcher::new(store_2000.clone());
            let resp = s.search(&search_req, Some(&query_vec)).expect("cold search");
            resp.hits.len()
        },
    ));

    // 2b. vector_search_top20_3000_chunks (warm: preloaded matrix)
    let searcher_2000 = HybridSearcher::new(store_2000.clone());
    searcher_2000.load_vectors().expect("load 3000 vecs");
    metrics.push(measure(
        "vector_search_top20_3000_chunks_warm",
        "2000 docs / 3000 vecs",
        3,
        20,
        || {
            let resp = searcher_2000
                .search(&search_req, Some(&query_vec))
                .expect("warm search");
            resp.hits.len()
        },
    ));

    // 2c. vector_search_top20_500_docs (warm: 500-image library)
    let search_req_500 = AiSearchRequest {
        query: "孔雀蓝 珐琅".to_string(),
        limit: 20,
        ..Default::default()
    };
    metrics.push(measure(
        "vector_search_top20_500_docs_warm",
        "500 images / 500 vecs",
        3,
        20,
        || {
            let resp = searcher_500
                .search(&search_req_500, Some(&query_vec))
                .expect("warm 500 search");
            resp.hits.len()
        },
    ));

    // 3. find_similar_top20_3000_chunks
    let sim_req = AiSearchRequest {
        similar_to_path: Some(docs_2000[0].file.path.clone()),
        limit: 20,
        ..Default::default()
    };
    metrics.push(measure(
        "find_similar_top20_3000_chunks",
        "2000 docs / 3000 vecs",
        3,
        20,
        || {
            let resp = searcher_2000.search(&sim_req, None).expect("find_similar");
            resp.hits.len()
        },
    ));

    // 4a. browse_assets_filtered_2000_docs
    let browse_req_filtered = AiBrowseRequest {
        modalities: vec![FileModality::Image],
        color_hex: Some("#1A7F8E".to_string()),
        color_tolerance: Some(32.0),
        tag: Some("enamel".to_string()),
        sort: AiBrowseSort::Recent,
        offset: 0,
        limit: 60,
        ..Default::default()
    };
    metrics.push(measure(
        "browse_assets_filtered_2000_docs",
        "2000 docs",
        3,
        20,
        || {
            let resp = browse_assets(&store_2000, &browse_req_filtered).expect("browse 2000");
            resp.total
        },
    ));

    // 4b. browse_assets_recent_500_docs
    let browse_req_500 = AiBrowseRequest {
        sort: AiBrowseSort::Recent,
        offset: 0,
        limit: 60,
        ..Default::default()
    };
    metrics.push(measure(
        "browse_assets_recent_500_docs",
        "500 images",
        3,
        20,
        || {
            let resp = browse_assets(&store_500, &browse_req_500).expect("browse 500");
            resp.total
        },
    ));

    // 5a. library_insights_2000_docs
    metrics.push(measure(
        "library_insights_2000_docs",
        "2000 docs",
        2,
        10,
        || {
            let resp = library_insights(&store_2000).expect("insights 2000");
            resp.indexed_files
        },
    ));

    // 5b. library_insights_500_docs
    metrics.push(measure(
        "library_insights_500_docs",
        "500 images",
        2,
        10,
        || {
            let resp = library_insights(&store_500).expect("insights 500");
            resp.indexed_files
        },
    ));

    // Prepare 600-image store for clustering & visual map
    let docs_600 = generate_dataset(0x4242_5353_6464_7575, 600, 0, true, &basis);
    let dir_600 = tempdir().expect("tempdir 600");
    let store_600 = std::sync::Arc::new(
        IndexStore::open(dir_600.path().join("lib_600.sqlite")).expect("open 600"),
    );
    populate_store(&store_600, &docs_600);

    // 6. similar_clusters_600_images
    let cluster_req = AiClusterRequest {
        threshold: Some(0.82),
        min_size: Some(2),
        max_clusters: Some(40),
        ..Default::default()
    };
    metrics.push(measure(
        "similar_clusters_600_images",
        "600 images / 600 vecs",
        1,
        5,
        || {
            let resp = cluster_similar_files(&store_600, &cluster_req).expect("clusters");
            resp.total_evaluated_files
        },
    ));

    // 7. visual_map_600_images
    let map_req = AiVisualMapRequest {
        limit: Some(600),
        focus_path: Some(docs_600[0].file.path.clone()),
        neighbor_k: Some(8),
        ..Default::default()
    };
    metrics.push(measure(
        "visual_map_600_images",
        "600 images / 600 vecs",
        1,
        5,
        || {
            let resp = compute_visual_map(&store_600, &map_req).expect("visual_map");
            resp.points.len()
        },
    ));

    // 8. vector_search_color_filtered_3000
    let color_search_req = AiSearchRequest {
        query: "孔雀蓝 珐琅".to_string(),
        color_hex: Some("#1A7F8E".to_string()),
        color_tolerance: Some(32.0),
        limit: 20,
        ..Default::default()
    };
    metrics.push(measure(
        "vector_search_color_filtered_3000",
        "2000 docs / 3000 vecs",
        3,
        20,
        || {
            let resp = searcher_2000
                .search(&color_search_req, Some(&query_vec))
                .expect("color search");
            resp.hits.len()
        },
    ));

    // 9. visual_map_focus_600_images (cycling through 5 focus_path clicks)
    let focus_paths: Vec<String> = (0..5).map(|k| docs_600[k * 100].file.path.clone()).collect();
    let mut focus_iter = 0usize;
    metrics.push(measure(
        "visual_map_focus_600_images",
        "600 images / 5 focus cycles",
        1,
        10,
        || {
            let fp = focus_paths[focus_iter % focus_paths.len()].clone();
            focus_iter += 1;
            let req = AiVisualMapRequest {
                limit: Some(600),
                focus_path: Some(fp),
                neighbor_k: Some(8),
                ..Default::default()
            };
            let resp = compute_visual_map(&store_600, &req).expect("visual_map focus");
            resp.edges.len()
        },
    ));

    // 10. fts_search_annotated_2000_docs (hits file_annotations_fts branch)
    let ann_fts_query = build_fts_query("Curated note").expect("fts query");
    metrics.push(measure(
        "fts_search_annotated_2000_docs",
        "2000 docs (annotated)",
        3,
        20,
        || {
            let hits = store_2000
                .fts_search(&ann_fts_query, 100)
                .expect("fts_search annotated");
            hits.len()
        },
    ));

    // 11. color_extract_20_images_256px (deterministic synthetic 256x256 RGB images)
    let test_images: Vec<DynamicImage> = (0..20)
        .map(|i| {
            let (r0, g0, b0, _) = PALETTE_SWATCHES[i % PALETTE_SWATCHES.len()];
            let (r1, g1, b1, _) = PALETTE_SWATCHES[(i + 3) % PALETTE_SWATCHES.len()];
            let img = RgbImage::from_fn(256, 256, |x, y| {
                let in_subject = (64..192).contains(&x) && (64..192).contains(&y);
                if in_subject {
                    let wave = ((x.wrapping_add(y).wrapping_add(i as u32 * 7)) % 24) as u8;
                    Rgb([
                        r0.saturating_add(wave),
                        g0.saturating_sub(wave / 2),
                        b0.saturating_add(wave / 3),
                    ])
                } else {
                    Rgb([r1, g1, b1])
                }
            });
            DynamicImage::ImageRgb8(img)
        })
        .collect();
    metrics.push(measure(
        "color_extract_20_images_256px",
        "20 x 256x256 RGB",
        1,
        5,
        || {
            let mut swatches = 0usize;
            for img in &test_images {
                swatches += extract_dominant_colors_from_image(img).len();
            }
            swatches
        },
    ));

    // Print Markdown table
    println!("| Benchmark | Dataset | Iters | Median (ms) | P95 (ms) | Min (ms) | Max (ms) | Items |");
    println!("|---|---|---:|---:|---:|---:|---:|---:|");
    for m in &metrics {
        println!(
            "| `{}` | {} | {} | {:.3} | {:.3} | {:.3} | {:.3} | {} |",
            m.name, m.dataset, m.iterations, m.median_ms, m.p95_ms, m.min_ms, m.max_ms, m.items_checked
        );
    }

    // Print machine-readable JSON
    println!("---JSON-BEGIN---");
    println!(
        "{}",
        serde_json::to_string_pretty(&metrics).expect("serialize metrics")
    );
    println!("---JSON-END---");
}
