//! The Agent's single writable folder.
//!
//! The Agent may read and write anything below one user-selected workspace
//! root. Every tool path is relative; `..`, drive paths, UNC paths, alternate
//! data streams and symlink/junction escapes are rejected before any file is
//! touched. The root itself is the only absolute path the user chooses.

use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};

use anyhow::{bail, Context, Result};
use base64::Engine as _;
use serde_json::{json, Value};

use crate::settings::Settings;

pub const DEFAULT_FOLDER: &str = "BiiBiiAgent Workspace";
const MAX_REL_CHARS: usize = 512;
const MAX_LIST_ENTRIES: usize = 500;
const MAX_READ_BYTES: usize = 256 * 1024;
const MAX_WRITE_BYTES: usize = 8 * 1024 * 1024;

pub struct Workspace {
    root: PathBuf,
}

impl Workspace {
    pub fn from_settings(settings: &Settings) -> Result<Self> {
        let root = configured_root(settings);
        fs::create_dir_all(&root)
            .with_context(|| format!("创建工作区失败：{}", root.display()))?;
        let root = root
            .canonicalize()
            .with_context(|| format!("打开工作区失败：{}", root.display()))?;
        if !root.is_dir() {
            bail!("工作区不是文件夹：{}", root.display());
        }
        // Never let the Agent reach the app's own settings, accounts, token or
        // database. Choosing a parent of the data folder is just as dangerous.
        if let Ok(app_home) = crate::paths::root().canonicalize() {
            if root == app_home || root.starts_with(&app_home) || app_home.starts_with(&root) {
                bail!(
                    "工作区不能是哔哔姬数据目录、它的子目录或父目录：{}",
                    root.display()
                );
            }
        }
        Ok(Self { root })
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    /// Resolve a tool path inside the workspace. The returned path may not
    /// exist yet, but every existing component is checked for symlinks and
    /// junctions that leave the root.
    pub fn resolve(&self, relative: &str) -> Result<PathBuf> {
        let rel = relative_path(relative)?;
        let candidate = if rel.as_os_str().is_empty() {
            self.root.clone()
        } else {
            self.root.join(&rel)
        };
        self.ensure_inside(&candidate)?;
        Ok(candidate)
    }

    pub fn list(&self, relative: &str, recursive: bool, limit: usize) -> Result<Value> {
        let dir = self.resolve(relative)?;
        if !dir.is_dir() {
            bail!("不是文件夹：{}", display_relative(&self.root, &dir));
        }
        let limit = limit.clamp(1, MAX_LIST_ENTRIES);
        let mut entries = Vec::new();
        let mut truncated = false;
        walk(
            &self.root,
            &dir,
            recursive,
            0,
            limit,
            &mut entries,
            &mut truncated,
        )?;
        Ok(json!({
            "path": display_relative(&self.root, &dir),
            "recursive": recursive,
            "count": entries.len(),
            "truncated": truncated,
            "entries": entries,
        }))
    }

    pub fn read(&self, relative: &str, encoding: &str, max_bytes: usize) -> Result<Value> {
        let path = self.resolve(relative)?;
        let meta = fs::metadata(&path)
            .with_context(|| format!("读取失败：{}", display_relative(&self.root, &path)))?;
        if !meta.is_file() {
            bail!("不是文件：{}", display_relative(&self.root, &path));
        }
        let limit = max_bytes.clamp(1, MAX_READ_BYTES);
        if meta.len() > limit as u64 {
            bail!(
                "文件太大：{} 字节（上限 {} 字节，可调大 max_bytes 到 {}）",
                meta.len(),
                limit,
                MAX_READ_BYTES
            );
        }
        let mut bytes = Vec::with_capacity(meta.len() as usize);
        File::open(&path)
            .with_context(|| format!("读取失败：{}", display_relative(&self.root, &path)))?
            .take(limit as u64 + 1)
            .read_to_end(&mut bytes)?;
        if bytes.len() > limit {
            bail!("文件读取超过上限 {} 字节", limit);
        }
        let byte_len = bytes.len();
        let (encoding, content) = if encoding.eq_ignore_ascii_case("base64") {
            (
                "base64",
                base64::engine::general_purpose::STANDARD.encode(&bytes),
            )
        } else {
            (
                "text",
                String::from_utf8(bytes)
                    .context("文件不是 UTF-8 文本；需要原始字节时把 encoding 设为 base64")?,
            )
        };
        Ok(json!({
            "path": display_relative(&self.root, &path),
            "bytes": byte_len,
            "encoding": encoding,
            "content": content,
        }))
    }

    pub fn write(
        &self,
        relative: &str,
        content: &str,
        encoding: &str,
        append: bool,
    ) -> Result<Value> {
        let path = self.resolve(relative)?;
        if path == self.root {
            bail!("不能写入工作区根目录本身");
        }
        let bytes = if encoding.eq_ignore_ascii_case("base64") {
            base64::engine::general_purpose::STANDARD
                .decode(content.as_bytes())
                .context("content 不是合法的 base64")?
        } else {
            content.as_bytes().to_vec()
        };
        if bytes.len() > MAX_WRITE_BYTES {
            bail!(
                "写入内容太大：{} 字节（上限 {} 字节）",
                bytes.len(),
                MAX_WRITE_BYTES
            );
        }
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)
                .with_context(|| format!("创建目录失败：{}", display_relative(&self.root, parent)))?;
        }
        let mut options = OpenOptions::new();
        options.write(true).create(true);
        if append {
            options.append(true);
        } else {
            options.truncate(true);
        }
        let mut file = options
            .open(&path)
            .with_context(|| format!("写入失败：{}", display_relative(&self.root, &path)))?;
        file.write_all(&bytes)?;
        Ok(json!({
            "path": display_relative(&self.root, &path),
            "bytes": bytes.len(),
            "append": append,
            "encoding": if encoding.eq_ignore_ascii_case("base64") { "base64" } else { "text" },
        }))
    }

    pub fn mkdir(&self, relative: &str) -> Result<Value> {
        let path = self.resolve(relative)?;
        if path == self.root {
            return Ok(json!({ "path": "", "created": false }));
        }
        fs::create_dir_all(&path)
            .with_context(|| format!("创建文件夹失败：{}", display_relative(&self.root, &path)))?;
        Ok(json!({
            "path": display_relative(&self.root, &path),
            "created": true,
        }))
    }

    fn ensure_inside(&self, candidate: &Path) -> Result<()> {
        let rel = candidate
            .strip_prefix(&self.root)
            .context("路径超出工作区")?;
        let mut current = self.root.clone();
        for component in rel.components() {
            let Component::Normal(part) = component else {
                bail!("只接受工作区内的相对路径");
            };
            current.push(part);
            match fs::symlink_metadata(&current) {
                Ok(meta) => {
                    if meta.file_type().is_symlink() {
                        bail!("工作区不允许通过符号链接访问：{}", display_relative(&self.root, &current));
                    }
                    // Junctions are not always reported as symlinks, so resolve
                    // every existing component (file or directory) and compare
                    // the real location. A dangling reparse point fails this
                    // canonicalize and is rejected instead of being followed.
                    let real = current
                        .canonicalize()
                        .with_context(|| format!("解析路径失败：{}", current.display()))?;
                    if !real.starts_with(&self.root) {
                        bail!("路径超出工作区：{}", display_relative(&self.root, &current));
                    }
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => break,
                Err(error) => {
                    return Err(error)
                        .with_context(|| format!("检查路径失败：{}", current.display()));
                }
            }
        }
        // A dangling symlink is reported as missing by `exists`, but opening it
        // for write can follow its target. Canonicalize the nearest existing
        // ancestor and reject anything that resolves outside the root.
        let mut probe = candidate.to_path_buf();
        while !probe.exists() {
            let Some(parent) = probe.parent() else {
                break;
            };
            if parent == probe {
                break;
            }
            probe = parent.to_path_buf();
        }
        if probe.exists() {
            let real = probe
                .canonicalize()
                .with_context(|| format!("解析路径失败：{}", probe.display()))?;
            if !real.starts_with(&self.root) {
                bail!("路径超出工作区：{}", display_relative(&self.root, &probe));
            }
        }
        Ok(())
    }
}

fn configured_root(settings: &Settings) -> PathBuf {
    let configured = settings.workspace_dir.trim();
    if !configured.is_empty() {
        let path = PathBuf::from(configured);
        if path.is_absolute() {
            return path;
        }
    }
    if let Ok(value) = std::env::var("BIIBIIAGENT_WORKSPACE") {
        let path = PathBuf::from(value.trim());
        if path.is_absolute() {
            return path;
        }
    }
    let home = std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from);
    home.map(|home| home.join("Documents").join(DEFAULT_FOLDER))
        .unwrap_or_else(|| crate::paths::root().join("workspace"))
}

fn relative_path(relative: &str) -> Result<PathBuf> {
    let text = relative.trim();
    if text.is_empty() {
        return Ok(PathBuf::new());
    }
    if text.chars().count() > MAX_REL_CHARS {
        bail!("路径太长");
    }
    if text.contains('\0') {
        bail!("路径包含非法字符");
    }
    let path = Path::new(text);
    if path.is_absolute() {
        bail!("只接受工作区内的相对路径，不能使用绝对路径");
    }
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            Component::Normal(part) => {
                let value = part.to_string_lossy();
                if value.contains(':') {
                    bail!("路径不能包含盘符或数据流标记");
                }
                out.push(part);
            }
            Component::CurDir => {}
            _ => bail!("只接受工作区内的相对路径，不能使用 ..、盘符或网络路径"),
        }
    }
    Ok(out)
}

fn walk(
    root: &Path,
    dir: &Path,
    recursive: bool,
    depth: usize,
    limit: usize,
    entries: &mut Vec<Value>,
    truncated: &mut bool,
) -> Result<()> {
    if entries.len() >= limit {
        *truncated = true;
        return Ok(());
    }
    let mut children = fs::read_dir(dir)
        .with_context(|| format!("读取文件夹失败：{}", display_relative(root, dir)))?
        .collect::<std::io::Result<Vec<_>>>()?;
    children.sort_by_key(|entry| {
        let is_dir = entry
            .file_type()
            .map(|kind| kind.is_dir())
            .unwrap_or(false);
        (!is_dir, entry.file_name())
    });
    for entry in children {
        if entries.len() >= limit {
            *truncated = true;
            return Ok(());
        }
        let path = entry.path();
        let meta = fs::symlink_metadata(&path)
            .with_context(|| format!("读取文件信息失败：{}", path.display()))?;
        let symlink = meta.file_type().is_symlink();
        let kind = if symlink {
            "symlink"
        } else if meta.is_dir() {
            "dir"
        } else if meta.is_file() {
            "file"
        } else {
            "other"
        };
        entries.push(json!({
            "path": display_relative(root, &path),
            "kind": kind,
            "size": if meta.is_file() { meta.len() } else { 0 },
            "modified_s": meta.modified().ok()
                .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|time| time.as_secs()),
        }));
        if recursive && meta.is_dir() && !symlink && depth < 8 {
            walk(root, &path, true, depth + 1, limit, entries, truncated)?;
        }
    }
    Ok(())
}

fn display_relative(root: &Path, path: &Path) -> String {
    path.strip_prefix(root)
        .map(|path| path.to_string_lossy().replace('\\', "/"))
        .unwrap_or_else(|_| path.to_string_lossy().replace('\\', "/"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_workspace() -> (PathBuf, Workspace) {
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("biibiagent-workspace-test-{stamp}"));
        fs::create_dir_all(&root).unwrap();
        let settings = Settings {
            workspace_dir: root.display().to_string(),
            ..Settings::default()
        };
        let workspace = Workspace::from_settings(&settings).unwrap();
        (root, workspace)
    }

    #[test]
    fn rejects_paths_that_can_escape_the_root() {
        let (root, workspace) = temp_workspace();
        assert!(workspace.resolve("../outside").is_err());
        assert!(workspace.resolve("notes/../../outside").is_err());
        assert!(workspace.resolve("C:\\Windows").is_err());
        assert!(workspace.resolve("\\\\server\\share").is_err());
        assert!(workspace.resolve("file.txt:stream").is_err());
        assert!(workspace.resolve("notes/today.txt").is_ok());
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn rejects_the_app_data_directory_and_its_parent() {
        let app_root = crate::paths::root().canonicalize().unwrap();
        let child = Settings {
            workspace_dir: app_root.display().to_string(),
            ..Settings::default()
        };
        assert!(Workspace::from_settings(&child).is_err());
        if let Some(parent) = app_root.parent() {
            let parent = Settings {
                workspace_dir: parent.display().to_string(),
                ..Settings::default()
            };
            assert!(Workspace::from_settings(&parent).is_err());
        }
    }

    #[test]
    fn reads_lists_and_writes_inside_the_workspace() {
        let (root, workspace) = temp_workspace();
        workspace.write("notes/a.txt", "hello", "text", false).unwrap();
        workspace.write("notes/a.txt", " world", "text", true).unwrap();
        let read = workspace.read("notes/a.txt", "text", 1024).unwrap();
        assert_eq!(read["content"], "hello world");
        let list = workspace.list("", true, 50).unwrap();
        assert_eq!(list["count"], 2, "{list}");
        let entries = list["entries"].as_array().unwrap();
        assert_eq!(entries[0]["kind"], "dir");
        assert_eq!(entries[0]["path"], "notes");
        assert_eq!(entries[1]["path"], "notes/a.txt");
        workspace.mkdir("empty/sub").unwrap();
        assert!(workspace.resolve("empty/sub").unwrap().is_dir());
        let _ = fs::remove_dir_all(root);
    }
}
