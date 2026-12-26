//! Two local JSON knowledge bases behind the `知识库` tab:
//!
//! - `profile-knowledge.json`: user profile knowledge (long-term preferences,
//!   taste, likes / dislikes and recommendation notes).
//! - `video-knowledge.json`: reusable facts, steps and conclusions learned from
//!   video content.
//!
//! Both files are deliberately plain JSON and share the same envelope:
//!
//! ```json
//! {
//!   "version": 1,
//!   "updated_at": 1790000000,
//!   "items": {
//!     "key": { "value": "...", "updated_at": 1790000000 }
//!   }
//! }
//! ```
//!
//! Each item is identified by its key, unique inside its own scope. Values are
//! arbitrary JSON so the page can format nested objects/arrays instead of
//! showing raw JSON. The old single `knowledge.json` file is migrated once into
//! the two files above (see [`migrate_legacy_at`]).

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;

const LEGACY_FILE_NAME: &str = "knowledge.json";
const PROFILE_FILE_NAME: &str = "profile-knowledge.json";
const VIDEO_FILE_NAME: &str = "video-knowledge.json";
const MAX_KEY_CHARS: usize = 120;
const MAX_VALUE_BYTES: usize = 256 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum KnowledgeScope {
    Profile,
    Video,
}

impl KnowledgeScope {
    pub fn parse(value: &str) -> Option<Self> {
        match value.trim().to_ascii_lowercase().as_str() {
            "profile" | "user" | "user_profile" | "user-profile" => Some(Self::Profile),
            "video" | "videos" => Some(Self::Video),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Profile => "profile",
            Self::Video => "video",
        }
    }

    /// Full display name used by the knowledge page and RPC errors.
    pub fn label(self) -> &'static str {
        match self {
            Self::Profile => "用户 Profile 知识库",
            Self::Video => "视频知识库",
        }
    }

    /// Short item name used in tool summaries.
    pub fn item_label(self) -> &'static str {
        match self {
            Self::Profile => "用户画像知识",
            Self::Video => "视频知识",
        }
    }

    fn file_name(self) -> &'static str {
        match self {
            Self::Profile => PROFILE_FILE_NAME,
            Self::Video => VIDEO_FILE_NAME,
        }
    }
}

#[derive(Clone, Debug, Serialize)]
pub struct KnowledgeItem {
    pub key: String,
    pub value: Value,
    pub updated_at: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct KnowledgeEntry {
    #[serde(default)]
    value: Value,
    #[serde(default)]
    updated_at: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct KnowledgeFile {
    #[serde(default = "default_version")]
    version: u32,
    #[serde(default)]
    updated_at: i64,
    #[serde(default)]
    items: BTreeMap<String, KnowledgeEntry>,
}

fn default_version() -> u32 {
    1
}

impl Default for KnowledgeFile {
    fn default() -> Self {
        Self {
            version: default_version(),
            updated_at: 0,
            items: BTreeMap::new(),
        }
    }
}

fn lock() -> Result<MutexGuard<'static, ()>> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
        .lock()
        .map_err(|_| anyhow::anyhow!("知识库锁失败"))
}

pub fn path(scope: KnowledgeScope) -> PathBuf {
    crate::paths::root().join(scope.file_name())
}

fn legacy_path() -> PathBuf {
    crate::paths::root().join(LEGACY_FILE_NAME)
}

/// Move the old mixed `knowledge.json` into the two scoped files. Safe to call
/// on every operation: it is a no-op once the legacy file is gone.
pub fn migrate_legacy() -> Result<()> {
    let _guard = lock()?;
    migrate_legacy_at(
        &legacy_path(),
        &path(KnowledgeScope::Profile),
        &path(KnowledgeScope::Video),
    )
}

pub fn list(scope: KnowledgeScope) -> Result<Vec<KnowledgeItem>> {
    let _guard = lock()?;
    ensure_migrated_locked()?;
    let file = load(&path(scope))?;
    Ok(file
        .items
        .into_iter()
        .map(|(key, entry)| KnowledgeItem {
            key,
            value: entry.value,
            updated_at: entry.updated_at,
        })
        .collect())
}

pub fn add(scope: KnowledgeScope, key: &str, value: Value) -> Result<KnowledgeItem> {
    let key = clean_key(scope, key)?;
    validate_value(scope, &value)?;
    let _guard = lock()?;
    ensure_migrated_locked()?;
    let file_path = path(scope);
    let mut file = load(&file_path)?;
    if file.items.contains_key(&key) {
        bail!("{} key 已存在：{key}", scope.label());
    }
    let now = now_secs();
    file.items.insert(
        key.clone(),
        KnowledgeEntry {
            value: value.clone(),
            updated_at: now,
        },
    );
    file.updated_at = now;
    save(&file_path, &file)?;
    Ok(KnowledgeItem {
        key,
        value,
        updated_at: now,
    })
}

pub fn upsert(scope: KnowledgeScope, key: &str, value: Value) -> Result<KnowledgeItem> {
    let key = clean_key(scope, key)?;
    validate_value(scope, &value)?;
    let _guard = lock()?;
    ensure_migrated_locked()?;
    let file_path = path(scope);
    let mut file = load(&file_path)?;
    let now = now_secs();
    file.items.insert(
        key.clone(),
        KnowledgeEntry {
            value: value.clone(),
            updated_at: now,
        },
    );
    file.updated_at = now;
    save(&file_path, &file)?;
    Ok(KnowledgeItem {
        key,
        value,
        updated_at: now,
    })
}

pub fn update(scope: KnowledgeScope, key: &str, value: Value) -> Result<KnowledgeItem> {
    let key = clean_key(scope, key)?;
    validate_value(scope, &value)?;
    let _guard = lock()?;
    ensure_migrated_locked()?;
    let file_path = path(scope);
    let mut file = load(&file_path)?;
    if !file.items.contains_key(&key) {
        bail!("{} key 不存在：{key}", scope.label());
    }
    let now = now_secs();
    file.items.insert(
        key.clone(),
        KnowledgeEntry {
            value: value.clone(),
            updated_at: now,
        },
    );
    file.updated_at = now;
    save(&file_path, &file)?;
    Ok(KnowledgeItem {
        key,
        value,
        updated_at: now,
    })
}

/// Drop every key in `scope` that starts with `prefix`. Poster knowledge is
/// keyed by `<scope> · <poster-id> · <index>`; replacing an evaluation must
/// remove the old fact set from both knowledge bases before inserting the new
/// one.
pub fn remove_prefix(scope: KnowledgeScope, prefix: &str) -> Result<usize> {
    let prefix = prefix.trim();
    if prefix.is_empty() {
        return Ok(0);
    }
    let _guard = lock()?;
    ensure_migrated_locked()?;
    let file_path = path(scope);
    let mut file = load(&file_path)?;
    let before = file.items.len();
    file.items.retain(|key, _| !key.starts_with(prefix));
    let removed = before.saturating_sub(file.items.len());
    if removed > 0 {
        file.updated_at = now_secs();
        save(&file_path, &file)?;
    }
    Ok(removed)
}

pub fn delete(scope: KnowledgeScope, key: &str) -> Result<()> {
    let key = clean_key(scope, key)?;
    let _guard = lock()?;
    ensure_migrated_locked()?;
    let file_path = path(scope);
    let mut file = load(&file_path)?;
    if file.items.remove(&key).is_none() {
        bail!("{} key 不存在：{key}", scope.label());
    }
    file.updated_at = now_secs();
    save(&file_path, &file)?;
    Ok(())
}

fn ensure_migrated_locked() -> Result<()> {
    migrate_legacy_at(
        &legacy_path(),
        &path(KnowledgeScope::Profile),
        &path(KnowledgeScope::Video),
    )
}

fn migrate_legacy_at(legacy: &Path, profile_path: &Path, video_path: &Path) -> Result<()> {
    if !legacy.exists() {
        return Ok(());
    }
    let legacy_file = load(legacy)?;
    let mut profile = load(profile_path)?;
    let mut video = load(video_path)?;
    let mut profile_changed = false;
    let mut video_changed = false;
    let now = now_secs();
    for (key, entry) in legacy_file.items {
        // 0.9.124 stored raw feedback reports in the old file. Those rows are
        // not knowledge and are intentionally dropped during migration.
        if key.starts_with("画报反馈 · ") {
            continue;
        }
        let target = classify_legacy_item(&key, &entry.value);
        let (file, changed) = match target {
            KnowledgeScope::Profile => (&mut profile, &mut profile_changed),
            KnowledgeScope::Video => (&mut video, &mut video_changed),
        };
        if !file.items.contains_key(&key) {
            file.updated_at = file.updated_at.max(entry.updated_at.max(now));
            file.items.insert(key, entry);
            *changed = true;
        }
    }
    if profile_changed {
        save(profile_path, &profile)?;
    }
    if video_changed {
        save(video_path, &video)?;
    }
    std::fs::remove_file(legacy)
        .with_context(|| format!("删除旧知识库失败：{}", legacy.display()))?;
    Ok(())
}

fn classify_legacy_item(key: &str, value: &Value) -> KnowledgeScope {
    if let Some(scope) = value
        .get("scope")
        .and_then(Value::as_str)
        .and_then(KnowledgeScope::parse)
    {
        return scope;
    }
    if key.starts_with("用户画像")
        || key.starts_with("用户偏好")
        || key.starts_with("用户知识")
    {
        return KnowledgeScope::Profile;
    }
    if key.starts_with("视频知识") {
        return KnowledgeScope::Video;
    }
    if value.get("type").and_then(Value::as_str) == Some("fact") {
        let title = value
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let fact = value
            .get("fact")
            .and_then(Value::as_str)
            .unwrap_or_default();
        if looks_like_profile_text(title, fact) {
            return KnowledgeScope::Profile;
        }
    }
    KnowledgeScope::Video
}

/// Whether a standalone fact reads like a user-preference statement. Used
/// both for migrating old mixed fact rows and as a fallback when an extraction
/// response still uses the old `facts` array shape.
pub(crate) fn looks_like_profile_text(title: &str, fact: &str) -> bool {
    let title = title.trim();
    let fact = fact.trim();
    const TITLE_PREFIXES: &[&str] = &[
        "用户画像",
        "用户偏好",
        "用户口味",
        "用户喜欢",
        "用户不喜欢",
        "用户讨厌",
        "用户偏爱",
        "用户倾向",
        "用户更",
    ];
    const FACT_PREFIXES: &[&str] = &[
        "用户喜欢",
        "用户不喜欢",
        "用户偏好",
        "用户偏爱",
        "用户倾向",
        "用户口味",
        "用户讨厌",
        "用户反感",
        "用户更喜欢",
        "用户更看重",
        "用户对",
        "用户希望",
        "用户想要",
        "用户愿意",
        "用户不爱",
        "用户优先",
    ];
    if TITLE_PREFIXES.iter().any(|prefix| title.starts_with(prefix)) {
        return true;
    }
    if FACT_PREFIXES.iter().any(|prefix| fact.starts_with(prefix)) {
        return true;
    }
    let joined = format!("{title} {fact}");
    ["用户画像", "用户偏好", "用户口味", "用户喜欢", "用户不喜欢", "用户讨厌", "用户反感"]
        .iter()
        .any(|needle| joined.contains(needle))
        || (joined.contains("用户")
            && ["偏爱", "更喜欢", "更看重", "倾向"]
                .iter()
                .any(|needle| joined.contains(needle)))
}

fn load(path: &Path) -> Result<KnowledgeFile> {
    if !path.exists() {
        return Ok(KnowledgeFile::default());
    }
    let text = std::fs::read_to_string(path)
        .with_context(|| format!("读取知识库失败：{}", path.display()))?;
    let text = text.strip_prefix('\u{feff}').unwrap_or(&text);
    if text.trim().is_empty() {
        return Ok(KnowledgeFile::default());
    }
    serde_json::from_str(text)
        .with_context(|| format!("知识库 JSON 格式错误：{}", path.display()))
}

fn save(path: &Path, file: &KnowledgeFile) -> Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)
            .with_context(|| format!("创建知识库目录失败：{}", dir.display()))?;
    }
    let text = serde_json::to_string_pretty(file)?;
    std::fs::write(path, text)
        .with_context(|| format!("写入知识库失败：{}", path.display()))
}

fn clean_key(scope: KnowledgeScope, key: &str) -> Result<String> {
    let key = key.trim();
    if key.is_empty() {
        bail!("{} key 不能为空", scope.label());
    }
    if key.chars().count() > MAX_KEY_CHARS {
        bail!(
            "{} key 太长（最多 {MAX_KEY_CHARS} 个字符）",
            scope.label()
        );
    }
    Ok(key.to_string())
}

fn validate_value(scope: KnowledgeScope, value: &Value) -> Result<()> {
    let size = serde_json::to_vec(value)
        .map(|bytes| bytes.len())
        .unwrap_or(usize::MAX);
    if size > MAX_VALUE_BYTES {
        bail!(
            "{}内容太大（最多 {} KB）",
            scope.label(),
            MAX_VALUE_BYTES / 1024
        );
    }
    Ok(())
}

fn now_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs() as i64)
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn scope_parse_separates_profile_and_video() {
        assert_eq!(KnowledgeScope::parse("profile"), Some(KnowledgeScope::Profile));
        assert_eq!(KnowledgeScope::parse("user"), Some(KnowledgeScope::Profile));
        assert_eq!(KnowledgeScope::parse("video"), Some(KnowledgeScope::Video));
        assert_eq!(KnowledgeScope::parse("other"), None);
        assert_ne!(
            KnowledgeScope::Profile.file_name(),
            KnowledgeScope::Video.file_name()
        );
    }

    #[test]
    fn legacy_items_are_classified_into_the_right_scope() {
        let profile = json!({
            "type": "fact",
            "title": "用户偏好信息量大的科技解读",
            "fact": "用户喜欢有信息量、讲得清楚的科技资讯解读，并给出 5/5 评分。"
        });
        let video = json!({
            "type": "fact",
            "title": "实时操控 AI 的权限风险未讨论",
            "fact": "该画报指出，代理可能替用户登录、转账或发邮件。"
        });
        assert_eq!(
            classify_legacy_item("画报知识 · p · 01", &profile),
            KnowledgeScope::Profile
        );
        assert_eq!(
            classify_legacy_item("画报知识 · p · 06", &video),
            KnowledgeScope::Video
        );
        assert_eq!(
            classify_legacy_item("用户画像 · 自定义", &json!("喜欢看长视频")),
            KnowledgeScope::Profile
        );
        assert_eq!(
            classify_legacy_item("视频知识 · p · 01", &json!("...")),
            KnowledgeScope::Video
        );
        assert_eq!(
            classify_legacy_item(
                "anything",
                &json!({ "scope": "profile", "fact": "手工指定" })
            ),
            KnowledgeScope::Profile
        );
    }

    #[test]
    fn legacy_file_migrates_to_two_separate_files() {
        let dir = std::env::temp_dir().join(format!(
            "biibiagent-knowledge-migrate-{}-{}",
            std::process::id(),
            now_secs()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("temp dir");
        let legacy = dir.join(LEGACY_FILE_NAME);
        let profile_path = dir.join(PROFILE_FILE_NAME);
        let video_path = dir.join(VIDEO_FILE_NAME);
        let legacy_file = KnowledgeFile {
            version: 1,
            updated_at: 10,
            items: BTreeMap::from([
                (
                    "画报反馈 · BV1".to_string(),
                    KnowledgeEntry {
                        value: json!({"verdict": "like"}),
                        updated_at: 10,
                    },
                ),
                (
                    "画报知识 · p · 01".to_string(),
                    KnowledgeEntry {
                        value: json!({
                            "type": "fact",
                            "title": "用户偏好信息量大的科技解读",
                            "fact": "用户喜欢有信息量、讲得清楚的科技资讯解读。"
                        }),
                        updated_at: 11,
                    },
                ),
                (
                    "画报知识 · p · 02".to_string(),
                    KnowledgeEntry {
                        value: json!({
                            "type": "fact",
                            "title": "Skydive 的核心卖点是实时",
                            "fact": "Skydive 是一款能实时操控电脑的 AI 代理。"
                        }),
                        updated_at: 12,
                    },
                ),
            ]),
        };
        save(&legacy, &legacy_file).expect("legacy save");
        migrate_legacy_at(&legacy, &profile_path, &video_path).expect("migrate");
        assert!(!legacy.exists());
        let profile = load(&profile_path).expect("profile load");
        let video = load(&video_path).expect("video load");
        assert_eq!(profile.items.len(), 1);
        assert!(profile.items.contains_key("画报知识 · p · 01"));
        assert_eq!(video.items.len(), 1);
        assert!(video.items.contains_key("画报知识 · p · 02"));
        assert!(!video.items.contains_key("画报反馈 · BV1"));
        // A second call is a harmless no-op.
        migrate_legacy_at(&legacy, &profile_path, &video_path).expect("second migrate");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
