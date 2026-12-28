use serde::Serialize;
use std::{
    collections::HashMap,
    fs::{self, File},
    io::Read,
    path::{Component, Path, PathBuf},
};

const MAX_RESOLVE_PATHS: usize = 500;
const MAX_GIT_PARENT_DEPTH: usize = 16;
const HEAD_READ_LIMIT: usize = 1_024;
const GITDIR_FILE_READ_LIMIT: usize = 4_096;

#[cfg(target_os = "macos")]
const SF_DATALESS: u32 = 0x4000_0000;

const SYSTEM_PREFIXES: &[&str] = &["/System", "/Library", "/Applications", "/usr", "/private"];
const STRICT_SKIP_GIT_PROBE_PREFIXES: &[&str] = &["/System", "/Library", "/Applications", "/usr"];
const CLOUD_PLACEHOLDER_SEGMENTS: &[&str] = &["library/cloudstorage", "mobile documents"];

const BUILD_ARTIFACT_SEGMENTS: &[&str] = &[
    "node_modules",
    "target",
    ".next",
    "dist",
    "build",
    "__pycache__",
    ".venv",
    "venv",
    "Pods",
    ".gradle",
    ".nuxt",
    ".turbo",
    "vendor",
    "coverage",
];

const COMMON_SOURCE_SUBDIRS: &[&str] = &[
    "src",
    "lib",
    "app",
    "apps",
    "packages",
    "docs",
    "tests",
    "test",
    "scripts",
    "public",
    "assets",
    "components",
    "pages",
    "api",
    "web",
    "server",
    "client",
    "cmd",
    "pkg",
    "internal",
    "config",
    "styles",
    "utils",
    "hooks",
    "types",
    "bin",
];

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedProjectInfo {
    pub path: String,
    pub project_name: Option<String>,
    pub repo_root: Option<String>,
    pub git_branch: Option<String>,
    pub is_git_repo: bool,
    pub is_worktree: bool,
    pub is_build_artifact: bool,
}

#[derive(Debug, Clone)]
pub(crate) struct GitRepoMeta {
    pub project_name: Option<String>,
    pub repo_root: PathBuf,
    pub git_branch: Option<String>,
    pub is_worktree: bool,
}

#[cfg(target_os = "macos")]
fn is_dataless_file(meta: &fs::Metadata) -> bool {
    use std::os::macos::fs::MetadataExt as MacMetadataExt;
    meta.st_flags() & SF_DATALESS != 0
}

#[cfg(not(target_os = "macos"))]
fn is_dataless_file(_meta: &fs::Metadata) -> bool {
    false
}

fn is_cloud_placeholder_path(path: &Path) -> bool {
    let raw = path.to_string_lossy().to_ascii_lowercase();
    CLOUD_PLACEHOLDER_SEGMENTS
        .iter()
        .any(|segment| raw.contains(segment))
}

fn is_system_path(path: &Path) -> bool {
    SYSTEM_PREFIXES
        .iter()
        .any(|prefix| path.starts_with(Path::new(prefix)))
}

fn should_skip_git_probe(path: &Path) -> bool {
    if STRICT_SKIP_GIT_PROBE_PREFIXES
        .iter()
        .any(|prefix| path.starts_with(Path::new(prefix)))
    {
        return true;
    }
    path.starts_with(Path::new("/private"))
        && !path.starts_with(Path::new("/private/tmp"))
        && !path.starts_with(Path::new("/private/var/folders"))
}

fn read_first_line_bounded(path: &Path, max_bytes: usize) -> Option<String> {
    let meta = fs::symlink_metadata(path).ok()?;
    if !meta.is_file() || is_dataless_file(&meta) {
        return None;
    }
    let file = File::open(path).ok()?;
    let mut buf = Vec::with_capacity(max_bytes.min(256));
    file.take(max_bytes as u64).read_to_end(&mut buf).ok()?;
    let text = String::from_utf8_lossy(&buf);
    let line = text.lines().next()?.trim();
    if line.is_empty() {
        None
    } else {
        Some(line.to_string())
    }
}

pub(crate) fn parse_git_head(head_content: &str) -> Option<String> {
    let trimmed = head_content.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Some(branch) = trimmed.strip_prefix("ref: refs/heads/") {
        let branch = branch.trim();
        return if branch.is_empty() {
            None
        } else {
            Some(branch.to_string())
        };
    }
    if let Some(rest) = trimmed.strip_prefix("ref:") {
        let rest = rest.trim();
        if rest.is_empty() {
            return None;
        }
        return rest
            .rsplit('/')
            .next()
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string());
    }
    let is_hex = (trimmed.len() == 40 || trimmed.len() == 64)
        && trimmed.bytes().all(|b| b.is_ascii_hexdigit());
    if is_hex {
        Some(trimmed[..7].to_string())
    } else {
        None
    }
}

fn is_submodule_gitdir(gitdir: &Path) -> bool {
    let normalized = gitdir.to_string_lossy().replace('\\', "/");
    normalized.contains("/.git/modules/") || normalized.ends_with("/.git/modules")
}

fn inspect_dot_git(dir: &Path) -> Option<GitRepoMeta> {
    if is_cloud_placeholder_path(dir) {
        return None;
    }
    let dot_git = dir.join(".git");
    let meta = fs::symlink_metadata(&dot_git).ok()?;
    let project_name = dir
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .filter(|s| !s.is_empty());

    if meta.is_dir() {
        let git_branch = read_first_line_bounded(&dot_git.join("HEAD"), HEAD_READ_LIMIT)
            .as_deref()
            .and_then(parse_git_head);
        return Some(GitRepoMeta {
            project_name,
            repo_root: dir.to_path_buf(),
            git_branch,
            is_worktree: false,
        });
    }

    if meta.is_file() {
        let line = read_first_line_bounded(&dot_git, GITDIR_FILE_READ_LIMIT)?;
        let raw_target = line.strip_prefix("gitdir:")?.trim();
        if raw_target.is_empty() {
            return None;
        }
        let target_path = Path::new(raw_target);
        let gitdir = if target_path.is_absolute() {
            target_path.to_path_buf()
        } else {
            dir.join(target_path)
        };
        if is_cloud_placeholder_path(&gitdir) {
            return None;
        }
        let git_branch = read_first_line_bounded(&gitdir.join("HEAD"), HEAD_READ_LIMIT)
            .as_deref()
            .and_then(parse_git_head);
        let is_worktree = !is_submodule_gitdir(&gitdir);
        return Some(GitRepoMeta {
            project_name,
            repo_root: dir.to_path_buf(),
            git_branch,
            is_worktree,
        });
    }

    None
}

fn find_git_repo(
    start_dir: &Path,
    home: Option<&Path>,
    dot_git_cache: &mut HashMap<PathBuf, Option<GitRepoMeta>>,
) -> Option<GitRepoMeta> {
    if should_skip_git_probe(start_dir) || is_cloud_placeholder_path(start_dir) {
        return None;
    }

    let mut current = start_dir;
    for _ in 0..=MAX_GIT_PARENT_DEPTH {
        if current.parent().is_none() {
            break;
        }
        if let Some(h) = home
            && current == h
        {
            break;
        }
        if should_skip_git_probe(current) || is_cloud_placeholder_path(current) {
            break;
        }

        if let Some(cached) = dot_git_cache.get(current) {
            if let Some(meta) = cached {
                return Some(meta.clone());
            }
        } else {
            let probed = inspect_dot_git(current);
            let found = probed.clone();
            dot_git_cache.insert(current.to_path_buf(), probed);
            if found.is_some() {
                return found;
            }
        }

        match current.parent() {
            Some(parent) => current = parent,
            None => break,
        }
    }

    None
}

fn fallback_project_name(path: &Path, home: Option<&Path>) -> Option<String> {
    if is_system_path(path) {
        return None;
    }
    let home = home?;

    let nested_workspace = home.join("Desktop/Code");
    if let Ok(rel) = path.strip_prefix(&nested_workspace) {
        let parts: Vec<&str> = rel
            .components()
            .filter_map(|c| match c {
                Component::Normal(os) => os.to_str(),
                _ => None,
            })
            .collect();
        if parts.is_empty() {
            return None;
        }
        if parts.len() >= 2 {
            let c0 = parts[0];
            let c1 = parts[1];
            let c1_looks_like_source = COMMON_SOURCE_SUBDIRS.contains(&c1);
            let c1_is_project_dir = !c1_looks_like_source
                && (parts.len() >= 3 || nested_workspace.join(c0).join(c1).is_dir());
            if c1_is_project_dir {
                return Some(c1.to_string());
            }
            return Some(c0.to_string());
        }
        let c0 = parts[0];
        if nested_workspace.join(c0).is_dir() {
            return Some(c0.to_string());
        }
        return None;
    }

    const FLAT_WORKSPACES: &[&str] = &[
        "Code",
        "Projects",
        "Developer",
        "Repos",
        "workspace",
        "Workspaces",
    ];
    for rel_ws in FLAT_WORKSPACES {
        let ws = home.join(rel_ws);
        if let Ok(rel) = path.strip_prefix(&ws) {
            let parts: Vec<&str> = rel
                .components()
                .filter_map(|c| match c {
                    Component::Normal(os) => os.to_str(),
                    _ => None,
                })
                .collect();
            if parts.len() >= 2 {
                return Some(parts[0].to_string());
            }
            if let Some(first) = parts.first()
                && ws.join(first).is_dir()
            {
                return Some((*first).to_string());
            }
            return None;
        }
    }

    None
}

pub(crate) fn is_build_artifact(path: &Path, repo_root: Option<&Path>, is_dir: bool) -> bool {
    let relative = match repo_root {
        Some(root) => path.strip_prefix(root).unwrap_or(path),
        None => path,
    };
    let check_path = if is_dir {
        relative
    } else {
        match relative.parent() {
            Some(parent) => parent,
            None => return false,
        }
    };
    check_path.components().any(|component| match component {
        Component::Normal(name) => name
            .to_str()
            .is_some_and(|s| BUILD_ARTIFACT_SEGMENTS.contains(&s)),
        _ => false,
    })
}

fn resolve_single_project(
    raw_path: &str,
    home: Option<&Path>,
    dot_git_cache: &mut HashMap<PathBuf, Option<GitRepoMeta>>,
) -> ResolvedProjectInfo {
    let path = Path::new(raw_path);
    let is_dir = fs::symlink_metadata(path)
        .map(|m| m.is_dir())
        .unwrap_or(false);
    let start_dir = if is_dir { path } else { path.parent().unwrap_or(path) };

    if let Some(git) = find_git_repo(start_dir, home, dot_git_cache) {
        let is_artifact = is_build_artifact(path, Some(&git.repo_root), is_dir);
        return ResolvedProjectInfo {
            path: raw_path.to_string(),
            project_name: git.project_name,
            repo_root: Some(git.repo_root.to_string_lossy().into_owned()),
            git_branch: git.git_branch,
            is_git_repo: true,
            is_worktree: git.is_worktree,
            is_build_artifact: is_artifact,
        };
    }

    let project_name = fallback_project_name(path, home);
    let is_artifact = is_build_artifact(path, None, is_dir);
    ResolvedProjectInfo {
        path: raw_path.to_string(),
        project_name,
        repo_root: None,
        git_branch: None,
        is_git_repo: false,
        is_worktree: false,
        is_build_artifact: is_artifact,
    }
}

pub(crate) fn resolve_git_projects_sync(
    paths: &[String],
    home: Option<&Path>,
) -> Vec<ResolvedProjectInfo> {
    let mut dot_git_cache: HashMap<PathBuf, Option<GitRepoMeta>> = HashMap::new();
    paths
        .iter()
        .take(MAX_RESOLVE_PATHS)
        .map(|p| resolve_single_project(p, home, &mut dot_git_cache))
        .collect()
}

#[tauri::command]
pub async fn resolve_git_projects(paths: Vec<String>) -> Vec<ResolvedProjectInfo> {
    tauri::async_runtime::spawn_blocking(move || {
        let home = std::env::var_os("HOME").map(PathBuf::from);
        resolve_git_projects_sync(&paths, home.as_deref())
    })
    .await
    .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    struct TempDirGuard(PathBuf);

    impl TempDirGuard {
        fn new(label: &str) -> Self {
            let unique = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let dir = std::env::temp_dir().join(format!(
                "velo-project-intel-{label}-{}-{unique}",
                std::process::id()
            ));
            fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
    }

    impl Drop for TempDirGuard {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn parses_git_head_branches_and_detached_sha() {
        assert_eq!(
            parse_git_head("ref: refs/heads/main\n"),
            Some("main".to_string())
        );
        assert_eq!(
            parse_git_head("ref: refs/heads/feat/v1.3-timeline\n"),
            Some("feat/v1.3-timeline".to_string())
        );
        assert_eq!(
            parse_git_head("0123456789abcdef0123456789abcdef01234567\n"),
            Some("0123456".to_string())
        );
        assert_eq!(parse_git_head("ref: refs/tags/v1.2.0\n"), Some("v1.2.0".to_string()));
        assert_eq!(parse_git_head("   \n"), None);
    }

    #[test]
    fn resolves_normal_git_repo_and_caches_ancestors() {
        let temp = TempDirGuard::new("normal-repo");
        let repo = temp.0.join("velo");
        let nested_a = repo.join("src/commands");
        let nested_b = repo.join("src/utils");
        fs::create_dir_all(repo.join(".git")).unwrap();
        fs::write(repo.join(".git/HEAD"), "ref: refs/heads/feat/intel\n").unwrap();
        fs::create_dir_all(&nested_a).unwrap();
        fs::create_dir_all(&nested_b).unwrap();
        let file_a = nested_a.join("mod.rs");
        let file_b = nested_b.join("helpers.rs");
        fs::write(&file_a, "fn a() {}\n").unwrap();
        fs::write(&file_b, "fn b() {}\n").unwrap();

        let paths = vec![
            file_a.to_string_lossy().into_owned(),
            file_b.to_string_lossy().into_owned(),
            repo.to_string_lossy().into_owned(),
        ];
        let resolved = resolve_git_projects_sync(&paths, None);
        assert_eq!(resolved.len(), 3);
        for item in &resolved {
            assert!(item.is_git_repo);
            assert!(!item.is_worktree);
            assert_eq!(item.project_name.as_deref(), Some("velo"));
            assert_eq!(
                item.repo_root.as_deref(),
                Some(repo.to_string_lossy().as_ref())
            );
            assert_eq!(item.git_branch.as_deref(), Some("feat/intel"));
            assert!(!item.is_build_artifact);
        }
    }

    #[test]
    fn resolves_git_worktree_relative_and_absolute_gitdir() {
        let temp = TempDirGuard::new("worktree");
        let main_gitdir = temp.0.join("main/.git/worktrees/wt-abs");
        fs::create_dir_all(&main_gitdir).unwrap();
        fs::write(main_gitdir.join("HEAD"), "ref: refs/heads/wt/abs-branch\n").unwrap();

        let wt_abs = temp.0.join("wt-abs");
        let wt_abs_src = wt_abs.join("src");
        fs::create_dir_all(&wt_abs_src).unwrap();
        fs::write(
            wt_abs.join(".git"),
            format!("gitdir: {}\n", main_gitdir.to_string_lossy()),
        )
        .unwrap();
        let wt_abs_file = wt_abs_src.join("lib.rs");
        fs::write(&wt_abs_file, "").unwrap();

        let wt_rel = temp.0.join("wt-rel");
        let rel_gitdir = wt_rel.join(".gitdirs/wt-rel");
        fs::create_dir_all(&rel_gitdir).unwrap();
        fs::write(
            rel_gitdir.join("HEAD"),
            "abcdef0123456789abcdef0123456789abcdef01\n",
        )
        .unwrap();
        fs::write(wt_rel.join(".git"), "gitdir: .gitdirs/wt-rel\n").unwrap();
        let wt_rel_file = wt_rel.join("index.ts");
        fs::write(&wt_rel_file, "").unwrap();

        let resolved = resolve_git_projects_sync(
            &[
                wt_abs_file.to_string_lossy().into_owned(),
                wt_rel_file.to_string_lossy().into_owned(),
            ],
            None,
        );
        assert_eq!(resolved.len(), 2);

        assert!(resolved[0].is_git_repo);
        assert!(resolved[0].is_worktree);
        assert_eq!(resolved[0].project_name.as_deref(), Some("wt-abs"));
        assert_eq!(resolved[0].git_branch.as_deref(), Some("wt/abs-branch"));

        assert!(resolved[1].is_git_repo);
        assert!(resolved[1].is_worktree);
        assert_eq!(resolved[1].project_name.as_deref(), Some("wt-rel"));
        assert_eq!(resolved[1].git_branch.as_deref(), Some("abcdef0"));
    }

    #[test]
    fn fallback_handles_workspace_and_rejects_system_paths() {
        let temp = TempDirGuard::new("fallback");
        let fake_home = temp.0.join("home");
        let nested_repo = fake_home.join("Desktop/Code/应用开发/demo-app/src");
        let flat_repo = fake_home.join("Projects/my-tool/src");
        fs::create_dir_all(&nested_repo).unwrap();
        fs::create_dir_all(&flat_repo).unwrap();
        let nested_file = nested_repo.join("main.rs");
        let flat_file = flat_repo.join("app.py");
        fs::write(&nested_file, "").unwrap();
        fs::write(&flat_file, "").unwrap();

        let resolved = resolve_git_projects_sync(
            &[
                nested_file.to_string_lossy().into_owned(),
                flat_file.to_string_lossy().into_owned(),
                "/System/Library/CoreServices/Finder.app".to_string(),
                "/Applications/Safari.app".to_string(),
                "/private/etc/hosts".to_string(),
            ],
            Some(&fake_home),
        );

        assert!(!resolved[0].is_git_repo);
        assert_eq!(resolved[0].project_name.as_deref(), Some("demo-app"));
        assert!(!resolved[1].is_git_repo);
        assert_eq!(resolved[1].project_name.as_deref(), Some("my-tool"));
        assert_eq!(resolved[2].project_name, None);
        assert_eq!(resolved[3].project_name, None);
        assert_eq!(resolved[4].project_name, None);
    }

    #[test]
    fn build_artifact_matches_only_directory_segments() {
        let repo = Path::new("/Users/dev/build/my-repo");
        assert!(!is_build_artifact(
            Path::new("/Users/dev/build/my-repo/src/my_target_notes.md"),
            Some(repo),
            false
        ));
        assert!(!is_build_artifact(
            Path::new("/Users/dev/build/my-repo/docs/dist"),
            Some(repo),
            false
        ));
        assert!(is_build_artifact(
            Path::new("/Users/dev/build/my-repo/target/debug/app"),
            Some(repo),
            false
        ));
        assert!(is_build_artifact(
            Path::new("/Users/dev/build/my-repo/web/node_modules/react/index.js"),
            Some(repo),
            false
        ));
        assert!(is_build_artifact(
            Path::new("/Users/dev/build/my-repo/.next"),
            Some(repo),
            true
        ));
        assert!(is_build_artifact(
            Path::new("/Users/dev/my-repo/.venv/bin/python"),
            None,
            false
        ));
    }

    #[test]
    fn caps_resolve_git_projects_at_500_paths() {
        let paths: Vec<String> = (0..520)
            .map(|i| format!("/System/Library/fake-{i}.txt"))
            .collect();
        let resolved = resolve_git_projects_sync(&paths, None);
        assert_eq!(resolved.len(), MAX_RESOLVE_PATHS);
    }

    #[test]
    fn distinguishes_git_submodule_from_worktree_and_skips_cloud_paths() {
        let temp = TempDirGuard::new("submodule");
        let sub_gitdir = temp.0.join("parent/.git/modules/sub");
        fs::create_dir_all(&sub_gitdir).unwrap();
        fs::write(sub_gitdir.join("HEAD"), "ref: refs/heads/release\n").unwrap();

        let sub_repo = temp.0.join("parent/sub");
        fs::create_dir_all(sub_repo.join("src")).unwrap();
        fs::write(
            sub_repo.join(".git"),
            format!("gitdir: {}\n", sub_gitdir.to_string_lossy()),
        )
        .unwrap();
        let sub_file = sub_repo.join("src/lib.rs");
        fs::write(&sub_file, "").unwrap();

        let cloud_repo = temp.0.join("Library/CloudStorage/iCloud/proj");
        fs::create_dir_all(cloud_repo.join(".git")).unwrap();
        fs::write(cloud_repo.join(".git/HEAD"), "ref: refs/heads/main\n").unwrap();
        let cloud_file = cloud_repo.join("notes.md");
        fs::write(&cloud_file, "").unwrap();

        let resolved = resolve_git_projects_sync(
            &[
                sub_file.to_string_lossy().into_owned(),
                cloud_file.to_string_lossy().into_owned(),
            ],
            None,
        );
        assert!(resolved[0].is_git_repo);
        assert!(!resolved[0].is_worktree);
        assert_eq!(resolved[0].git_branch.as_deref(), Some("release"));

        assert!(!resolved[1].is_git_repo);
        assert_eq!(resolved[1].repo_root, None);
    }
}
