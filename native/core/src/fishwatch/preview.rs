//! Cached 480P first-frame previews for AI-sidebar highlight timestamps.
//!
//! The sidebar asks for one frame per highlight. A frame already in
//! `cache/ai_frames` is returned from disk immediately; otherwise the first
//! frame at `start_s` is extracted from the 480P track with a fast input seek
//! and written to the cache for later opens. Extraction deliberately uses the
//! lowest-bandwidth 480P representation and the process-wide fastest known
//! CDN mirror, and falls back through the remaining mirrors on failure.

use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use anyhow::{anyhow, bail, Context, Result};
use base64::Engine as _;
use serde::Serialize;
use tokio::sync::Mutex as AsyncMutex;

use super::media_cache::{MediaOrigin, RangeProxy};
use super::proc;
use crate::bilibili::{PlayInfo, Session, VideoTrack};

const PREVIEW_VERSION: &str = "v1";
const PREVIEW_WIDTH: u32 = 480;
const MAX_CACHED_FRAMES: usize = 400;
const MIN_JPEG_BYTES: u64 = 256;

static PLAYURL_GATE: OnceLock<AsyncMutex<()>> = OnceLock::new();

#[derive(Clone, Debug, Serialize)]
pub struct PreviewFrame {
    pub data_url: String,
    pub cached: bool,
    /// `cache` on a hit, otherwise the source tier used for extraction (`480p`).
    pub source: String,
    pub start_s: f64,
}

pub fn frame_cache_dir() -> PathBuf {
    crate::paths::root().join("cache").join("ai_frames")
}

fn safe_bvid(bvid: &str) -> String {
    let cleaned: String = bvid
        .trim()
        .chars()
        .filter(|ch| ch.is_ascii_alphanumeric() || *ch == '-' || *ch == '_')
        .take(40)
        .collect();
    if cleaned.is_empty() {
        "video".to_string()
    } else {
        cleaned
    }
}

/// Cache path for one video/time pair. Rounded to milliseconds so the UI and
/// backend agree on the key regardless of float serialization.
pub fn frame_cache_path(bvid: &str, cid: u64, start_s: f64) -> PathBuf {
    let at_ms = ((start_s.max(0.0)) * 1000.0).round() as u64;
    frame_cache_dir().join(format!(
        "{PREVIEW_VERSION}-{}-{cid}-{at_ms}.jpg",
        safe_bvid(bvid)
    ))
}

fn read_cached(path: &Path) -> Option<Vec<u8>> {
    let bytes = std::fs::read(path).ok()?;
    if bytes.len() < MIN_JPEG_BYTES as usize || !bytes.starts_with(&[0xFF, 0xD8]) {
        let _ = std::fs::remove_file(path);
        return None;
    }
    Some(bytes)
}

fn data_url(bytes: &[u8]) -> String {
    format!(
        "data:image/jpeg;base64,{}",
        base64::engine::general_purpose::STANDARD.encode(bytes)
    )
}

fn track_short_side(track: &VideoTrack) -> u32 {
    let short = track.width.min(track.height);
    if short > 0 {
        return short;
    }
    match track.id {
        16 => 360,
        32 => 480,
        64 => 720,
        80 => 1080,
        _ => 0,
    }
}

/// Prefer the 480P track (`qn=32` or a 480-short-side stream); if it is absent,
/// take the closest available short side (360P before 720P) at the lowest
/// bandwidth so a fresh frame loads quickly.
fn pick_preview_track(info: &PlayInfo) -> Option<&VideoTrack> {
    info.video_tracks.iter().min_by_key(|track| {
        let short = track_short_side(track);
        let exact = track.id == 32 || short == 480;
        (
            u8::from(!exact),
            short.abs_diff(480),
            track.bandwidth,
        )
    })
}

fn ordered_urls(session: &Session, track: &VideoTrack) -> Vec<String> {
    let mut urls = track.urls.clone();
    if urls.is_empty() {
        urls.push(track.url.clone());
    }
    let mut urls: Vec<String> = urls
        .into_iter()
        .map(|url| url.trim().to_string())
        .filter(|url| !url.is_empty())
        .collect();
    urls.dedup();
    let Some(primary) = urls.first().cloned() else {
        return urls;
    };
    let backups: Vec<String> = urls.iter().skip(1).cloned().collect();
    if let Some(choice) = session.cached_choice(&primary, &backups) {
        if !choice.url.is_empty() {
            let mut reordered = vec![choice.url.clone()];
            for url in urls {
                if url != choice.url {
                    reordered.push(url);
                }
            }
            urls = reordered;
        }
    }
    urls
}

fn input_header_args(headers: &str) -> Vec<String> {
    let mut user_agent = None;
    let mut rest = String::new();
    for line in headers.lines() {
        let line = line.trim_end_matches('\r');
        if line.trim().is_empty() {
            continue;
        }
        if let Some(value) = line.strip_prefix("User-Agent:") {
            if !value.trim().is_empty() {
                user_agent = Some(value.trim().to_string());
            }
            continue;
        }
        rest.push_str(line);
        rest.push_str("\r\n");
    }
    let mut args = Vec::new();
    if let Some(user_agent) = user_agent {
        args.push("-user_agent".to_string());
        args.push(user_agent);
    }
    if !rest.is_empty() {
        args.push("-headers".to_string());
        args.push(rest);
    }
    args
}

fn extract_frame(
    ffmpeg: &str,
    url: &str,
    headers: &str,
    at_s: f64,
    output: &Path,
) -> Result<()> {
    if let Some(dir) = output.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let mut command = proc::command(ffmpeg);
    command.args(["-y", "-hide_banner", "-loglevel", "error"]);
    command.args(["-rw_timeout", "12000000"]);
    command.args(["-ss", &format!("{:.3}", at_s.max(0.0))]);
    command.args(input_header_args(headers));
    command.args(["-i", url]);
    command.args([
        "-frames:v",
        "1",
        "-vf",
        &format!("scale={PREVIEW_WIDTH}:-2"),
        "-q:v",
        "5",
        "-an",
    ]);
    command.arg(output);
    let result = command.output().context("启动 ffmpeg 抽帧失败")?;
    if !result.status.success() {
        let stderr = String::from_utf8_lossy(&result.stderr);
        let detail = stderr
            .lines()
            .filter(|line| !line.trim().is_empty())
            .last()
            .unwrap_or("抽帧失败");
        bail!("{detail}");
    }
    Ok(())
}

fn temp_path(final_path: &Path, stamp: u128) -> PathBuf {
    let name = final_path
        .file_name()
        .map(|name| name.to_string_lossy().to_string())
        .unwrap_or_else(|| "frame.jpg".to_string());
    final_path.with_file_name(format!(".{name}.{}-{stamp}.tmp.jpg", std::process::id()))
}

fn prune_cache(dir: &Path) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let mut files: Vec<(SystemTime, PathBuf)> = entries
        .flatten()
        .filter_map(|entry| {
            let path = entry.path();
            if path.extension().and_then(|ext| ext.to_str()) != Some("jpg") {
                return None;
            }
            let modified = entry
                .metadata()
                .ok()?
                .modified()
                .unwrap_or(SystemTime::UNIX_EPOCH);
            Some((modified, path))
        })
        .collect();
    if files.len() <= MAX_CACHED_FRAMES {
        return;
    }
    files.sort_by(|left, right| right.0.cmp(&left.0));
    for (_, path) in files.into_iter().skip(MAX_CACHED_FRAMES) {
        let _ = std::fs::remove_file(path);
    }
}

/// Return a cached preview frame or extract one from the 480P track.
pub async fn sidebar_frame(
    session: &Session,
    ffmpeg: &str,
    bvid: &str,
    cid: u64,
    start_s: f64,
) -> Result<PreviewFrame> {
    let bvid = bvid.trim();
    if bvid.is_empty() || cid == 0 {
        bail!("缺少视频信息");
    }
    let start_s = if start_s.is_finite() {
        start_s.max(0.0)
    } else {
        0.0
    };
    let final_path = frame_cache_path(bvid, cid, start_s);
    if let Some(bytes) = read_cached(&final_path) {
        return Ok(PreviewFrame {
            data_url: data_url(&bytes),
            cached: true,
            source: "cache".to_string(),
            start_s,
        });
    }

    // Only one initial playurl request per process at a time; after the first
    // finishes, Session's five-minute playurl cache feeds the other frames.
    let (urls, headers, source, track_id, referer) = {
        let gate = PLAYURL_GATE.get_or_init(|| AsyncMutex::new(()));
        let _guard = gate.lock().await;
        let info = session.playurl(bvid, cid).await?;
        let track = pick_preview_track(&info)
            .ok_or_else(|| anyhow!("没有可用的视频流，无法生成预览图"))?;
        let urls = ordered_urls(session, track);
        if urls.is_empty() {
            bail!("没有可用的视频 CDN，无法生成预览图");
        }
        let referer = format!("https://www.bilibili.com/video/{bvid}");
        let headers = session.ffmpeg_headers(&referer);
        let short = track_short_side(track);
        let source = if track.id == 32 || short == 480 {
            "480p".to_string()
        } else if short > 0 {
            format!("{short}p")
        } else {
            "video".to_string()
        };
        (urls, headers, source, track.id, referer)
    };

    if let Some(dir) = final_path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or(0);
    let tmp = temp_path(&final_path, stamp);
    let mut last_error: Option<anyhow::Error> = None;
    let mut extracted = false;
    // Shared range-block cache first: repeated previews and watch_clip calls
    // reuse downloaded 512 KB blocks instead of asking the CDN again.
    if let Ok(fetcher) = session.media_range_fetcher(&urls[0], &referer) {
        let origin = MediaOrigin::new(bvid, cid, format!("q{track_id}"), &urls[0], &referer);
        // `sidebar_frame` runs inside the engine's async runtime, while the
        // proxy probes/caches with blocking HTTP reads; start it on a worker
        // thread so no runtime is nested.
        let started_proxy = tokio::task::spawn_blocking(move || RangeProxy::start(fetcher, origin)).await;
        match started_proxy {
            Ok(Ok(proxy)) => {
                let started = Instant::now();
                match extract_frame(ffmpeg, &proxy.url(), "", start_s, &tmp) {
                    Ok(()) => {
                        crate::debug_log(&format!(
                            "ai sidebar frame via range bvid={bvid} cid={cid} start_s={start_s:.3} ms={}",
                            started.elapsed().as_millis()
                        ));
                        extracted = true;
                    }
                    Err(error) => {
                        crate::debug_log(&format!(
                            "ai sidebar frame range failed bvid={bvid}: {error:#}"
                        ));
                        let _ = std::fs::remove_file(&tmp);
                        last_error = Some(error);
                    }
                }
                drop(proxy);
            }
            Ok(Err(error)) => {
                crate::debug_log(&format!(
                    "ai sidebar frame range cache unavailable bvid={bvid}: {error:#}"
                ));
            }
            Err(error) => {
                crate::debug_log(&format!(
                    "ai sidebar frame range proxy task failed bvid={bvid}: {error:#}"
                ));
            }
        }
    }
    if !extracted {
        for url in urls {
            match extract_frame(ffmpeg, &url, &headers, start_s, &tmp) {
                Ok(()) => {
                    extracted = true;
                    break;
                }
                Err(error) => {
                    let _ = std::fs::remove_file(&tmp);
                    last_error = Some(error);
                }
            }
        }
    }
    if !extracted {
        return Err(last_error.unwrap_or_else(|| anyhow!("抽帧失败")));
    }
    let bytes = std::fs::read(&tmp).with_context(|| "读取预览帧失败")?;
    if (bytes.len() as u64) < MIN_JPEG_BYTES || !bytes.starts_with(&[0xFF, 0xD8]) {
        let _ = std::fs::remove_file(&tmp);
        bail!("抽取的预览帧无效");
    }
    // Publish atomically; if another request already wrote this frame, keep
    // one complete JPEG and discard the duplicate temp file.
    if let Err(error) = std::fs::rename(&tmp, &final_path) {
        if final_path.is_file() {
            let _ = std::fs::remove_file(&tmp);
        } else {
            let _ = std::fs::copy(&tmp, &final_path);
            let _ = std::fs::remove_file(&tmp);
            if !final_path.is_file() {
                bail!("写入预览帧失败：{error}");
            }
        }
    }
    if let Some(dir) = final_path.parent() {
        prune_cache(dir);
    }
    Ok(PreviewFrame {
        data_url: data_url(&bytes),
        cached: false,
        source,
        start_s,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bilibili::{AudioTrack, PlayInfo};

    fn track(id: i64, width: u32, height: u32, bandwidth: u64) -> VideoTrack {
        VideoTrack {
            id,
            codecid: 7,
            codecs: String::new(),
            width,
            height,
            bandwidth,
            frame_rate: 30.0,
            url: format!("https://example.test/{id}-{bandwidth}.m4s"),
            urls: vec![format!("https://example.test/{id}-{bandwidth}.m4s")],
        }
    }

    fn info(tracks: Vec<VideoTrack>) -> PlayInfo {
        PlayInfo {
            video_tracks: tracks,
            qualities: Vec::new(),
            default_qn: 80,
            audio_tracks: Vec::<AudioTrack>::new(),
            duration: 120,
        }
    }

    #[test]
    fn preview_track_prefers_480p_then_lowest_bandwidth() {
        let info = info(vec![
            track(80, 1920, 1080, 3000),
            track(64, 1280, 720, 1800),
            track(32, 854, 480, 900),
            track(32, 854, 480, 650),
            track(16, 640, 360, 300),
        ]);
        let picked = pick_preview_track(&info).expect("track");
        assert_eq!(picked.id, 32);
        assert_eq!(picked.bandwidth, 650);
    }

    #[test]
    fn preview_track_falls_back_to_closest_short_side() {
        let no_480 = info(vec![track(80, 1920, 1080, 3000), track(16, 640, 360, 300)]);
        assert_eq!(pick_preview_track(&no_480).map(|t| t.id), Some(16));
        let only_720 = info(vec![track(80, 1920, 1080, 3000), track(64, 1280, 720, 1800)]);
        assert_eq!(pick_preview_track(&only_720).map(|t| t.id), Some(64));
    }

    #[test]
    fn frame_cache_path_is_stable_and_scoped() {
        let one = frame_cache_path("BV1abc", 42, 10.5);
        let two = frame_cache_path("BV1abc", 42, 10.5001);
        assert_eq!(one, two);
        assert_ne!(one, frame_cache_path("BV1abc", 43, 10.5));
        let name = one.file_name().and_then(|value| value.to_str()).unwrap_or("");
        assert!(name.starts_with("v1-BV1abc-42-10500.jpg"));
        assert!(!name.contains(".."));
    }

    #[test]
    fn cached_jpeg_round_trips_and_rejects_invalid_files() {
        let dir = std::env::temp_dir().join(format!(
            "biibiagent-preview-test-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).expect("temp dir");
        let valid = dir.join("valid.jpg");
        let mut bytes = vec![0xFF, 0xD8, 0xFF, 0xE0];
        bytes.extend(std::iter::repeat_n(0xAB, MIN_JPEG_BYTES as usize + 8));
        std::fs::write(&valid, &bytes).expect("write valid");
        assert_eq!(read_cached(&valid).as_deref(), Some(bytes.as_slice()));

        let broken = dir.join("broken.jpg");
        std::fs::write(&broken, b"not a jpeg").expect("write broken");
        assert!(read_cached(&broken).is_none());
        assert!(!broken.exists(), "invalid cache files are discarded");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
