//! Shared HTTP Range block cache + loopback proxy for agent media reads.
//!
//! Mobile `watch_clip` caches 512 KB remote byte ranges in memory and on disk
//! so repeated clips and sidebar preview frames reuse downloaded blocks instead
//! of re-fetching from the CDN. The desktop engine decodes with ffmpeg, so the
//! equivalent is a tiny loopback HTTP server: ffmpeg reads `http://127.0.0.1`
//! ranges and the proxy fulfils them from the shared cache, fetching only
//! missing blocks from the signed CDN URL.
//!
//! Order of preference in callers: cached range proxy -> direct remote URL ->
//! full movie download. If the CDN answers `Range` with HTTP 200, starting the
//! proxy fails quickly and callers fall back without reading the whole body.

use std::collections::{HashMap, VecDeque};
use std::io::{BufRead, BufReader, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use anyhow::{anyhow, bail, Context, Result};

use crate::bilibili::MediaRangeFetcher;
use crate::fish::runtime;

pub const MEDIA_RANGE_BLOCK: u64 = 512 * 1024;
const MEDIA_RANGE_MEM_BLOCKS: usize = 24;
const MEDIA_RANGE_DISK_MAX_FILES: usize = 140;
const MEDIA_RANGE_DISK_KEEP_FILES: usize = 100;
const RANGE_PRUNE_INTERVAL: Duration = Duration::from_secs(60);

/// One video track to expose through the range cache. `quality` keeps streams
/// of different resolutions in separate block folders because their byte
/// layouts differ even for the same `bvid`/`cid`.
#[derive(Clone, Debug)]
pub struct MediaOrigin {
    pub bvid: String,
    pub cid: u64,
    pub quality: String,
    pub url: String,
    pub referer: String,
}

impl MediaOrigin {
    pub fn new(bvid: &str, cid: u64, quality: impl Into<String>, url: &str, referer: &str) -> Self {
        Self {
            bvid: bvid.trim().to_string(),
            cid,
            quality: quality.into(),
            url: url.trim().to_string(),
            referer: referer.to_string(),
        }
    }

    pub fn cache_key(&self) -> String {
        format!("{}-{}-{}", safe_bvid(&self.bvid), self.cid, self.quality)
    }

    pub fn cache_dir(&self) -> PathBuf {
        crate::paths::root()
            .join("cache")
            .join("agent_media_range")
            .join(self.cache_key())
    }
}

fn safe_bvid(bvid: &str) -> String {
    let cleaned: String = bvid
        .trim()
        .chars()
        .map(|ch| if ch.is_ascii_alphanumeric() { ch } else { '_' })
        .take(40)
        .collect();
    if cleaned.is_empty() {
        "video".to_string()
    } else {
        cleaned
    }
}

#[derive(Default)]
struct MemoryBlocks {
    map: HashMap<(String, u64), Vec<u8>>,
    order: VecDeque<(String, u64)>,
}

impl MemoryBlocks {
    fn get(&mut self, key: &(String, u64)) -> Option<Vec<u8>> {
        let value = self.map.get(key)?.clone();
        if let Some(position) = self.order.iter().position(|item| item == key) {
            self.order.remove(position);
        }
        self.order.push_back(key.clone());
        Some(value)
    }

    fn put(&mut self, key: (String, u64), bytes: Vec<u8>) {
        self.map.insert(key.clone(), bytes);
        if let Some(position) = self.order.iter().position(|item| item == &key) {
            self.order.remove(position);
        }
        self.order.push_back(key);
        while self.map.len() > MEDIA_RANGE_MEM_BLOCKS {
            let Some(oldest) = self.order.pop_front() else {
                break;
            };
            self.map.remove(&oldest);
        }
    }
}

fn memory_blocks() -> &'static Mutex<MemoryBlocks> {
    static BLOCKS: OnceLock<Mutex<MemoryBlocks>> = OnceLock::new();
    BLOCKS.get_or_init(|| Mutex::new(MemoryBlocks::default()))
}

fn memory_get(key: &(String, u64)) -> Option<Vec<u8>> {
    memory_blocks()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .get(key)
}

fn memory_put(key: (String, u64), bytes: Vec<u8>) {
    memory_blocks()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .put(key, bytes);
}

fn block_lock(dir_key: &str, block: u64) -> Arc<Mutex<()>> {
    static LOCKS: OnceLock<Mutex<HashMap<(String, u64), Arc<Mutex<()>>>>> = OnceLock::new();
    let mut map = LOCKS
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    map.entry((dir_key.to_string(), block))
        .or_insert_with(|| Arc::new(Mutex::new(())))
        .clone()
}

fn stamp() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or(0)
}

fn write_atomic(target: &Path, data: &[u8]) -> Result<()> {
    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let name = target
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or("block");
    let tmp = target.with_file_name(format!(".{name}.{}-{}.tmp", std::process::id(), stamp()));
    std::fs::write(&tmp, data).with_context(|| format!("写入缓存临时文件失败：{}", tmp.display()))?;
    if std::fs::rename(&tmp, target).is_err() {
        let _ = std::fs::remove_file(target);
        if let Err(error) = std::fs::rename(&tmp, target) {
            let _ = std::fs::remove_file(&tmp);
            return Err(error).with_context(|| format!("写入缓存文件失败：{}", target.display()));
        }
    }
    Ok(())
}

fn read_size_file(dir: &Path) -> Option<u64> {
    let text = std::fs::read_to_string(dir.join("size.txt")).ok()?;
    text.trim().parse::<u64>().ok().filter(|value| *value > 0)
}

fn ensure_size(fetcher: &MediaRangeFetcher, origin: &MediaOrigin, dir: &Path) -> Result<u64> {
    if let Some(size) = read_size_file(dir) {
        return Ok(size);
    }
    let dir_key = origin.cache_key();
    let lock = block_lock(&dir_key, 0);
    let _guard = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some(size) = read_size_file(dir) {
        return Ok(size);
    }
    let response = runtime()
        .block_on(fetcher.fetch(0, MEDIA_RANGE_BLOCK - 1))
        .context("探测视频流长度失败")?;
    if response.status == 200 {
        let size = response
            .total
            .map(|value| format!("，{value} 字节"))
            .unwrap_or_default();
        bail!("视频流不支持 Range（HTTP 200{size}）");
    }
    if response.status != 206 {
        bail!("读取视频流 Range 失败：HTTP {}", response.status);
    }
    let total = response
        .total
        .ok_or_else(|| anyhow!("视频流缺少总长度"))?;
    let expected = total.min(MEDIA_RANGE_BLOCK) as usize;
    if response.bytes.len() != expected {
        bail!(
            "视频流首段长度不符：期望 {expected}，实际 {}",
            response.bytes.len()
        );
    }
    std::fs::create_dir_all(dir)?;
    write_atomic(&dir.join("size.txt"), total.to_string().as_bytes())?;
    write_atomic(&dir.join("b0.bin"), &response.bytes)?;
    memory_put((dir_key, 0), response.bytes);
    prune_if_needed();
    Ok(total)
}

fn block_bytes(
    fetcher: &MediaRangeFetcher,
    dir_key: &str,
    dir: &Path,
    total: u64,
    block_index: u64,
) -> Result<Vec<u8>> {
    let start = block_index.saturating_mul(MEDIA_RANGE_BLOCK);
    if start >= total {
        return Ok(Vec::new());
    }
    let expected = (total - start).min(MEDIA_RANGE_BLOCK) as usize;
    let key = (dir_key.to_string(), block_index);
    if let Some(bytes) = memory_get(&key) {
        if bytes.len() == expected {
            return Ok(bytes);
        }
    }
    let block_path = dir.join(format!("b{block_index}.bin"));
    if let Ok(meta) = std::fs::metadata(&block_path) {
        if meta.len() == expected as u64 {
            if let Ok(bytes) = std::fs::read(&block_path) {
                if bytes.len() == expected {
                    memory_put(key, bytes.clone());
                    return Ok(bytes);
                }
            }
        }
    }
    let lock = block_lock(dir_key, block_index);
    let _guard = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some(bytes) = memory_get(&key) {
        if bytes.len() == expected {
            return Ok(bytes);
        }
    }
    if let Ok(bytes) = std::fs::read(&block_path) {
        if bytes.len() == expected {
            memory_put(key, bytes.clone());
            return Ok(bytes);
        }
    }
    let end = (start + MEDIA_RANGE_BLOCK - 1).min(total - 1);
    let response = runtime()
        .block_on(fetcher.fetch(start, end))
        .with_context(|| format!("读取视频分块 {block_index} 失败"))?;
    if response.status != 206 {
        bail!("视频流分块 {block_index} 返回 HTTP {}", response.status);
    }
    if response.bytes.len() != expected {
        bail!(
            "视频流分块 {block_index} 长度不符：期望 {expected}，实际 {}",
            response.bytes.len()
        );
    }
    let _ = write_atomic(&block_path, &response.bytes);
    memory_put(key, response.bytes.clone());
    prune_if_needed();
    Ok(response.bytes)
}

fn collect_block_files(dir: &Path, out: &mut Vec<(SystemTime, PathBuf)>) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            collect_block_files(&path, out);
        } else if path
            .extension()
            .and_then(|extension| extension.to_str())
            == Some("bin")
        {
            let modified = entry
                .metadata()
                .ok()
                .and_then(|meta| meta.modified().ok())
                .unwrap_or(SystemTime::UNIX_EPOCH);
            out.push((modified, path));
        }
    }
}

fn prune_if_needed() {
    static LAST_PRUNE: OnceLock<Mutex<Option<Instant>>> = OnceLock::new();
    {
        let mut last = LAST_PRUNE
            .get_or_init(|| Mutex::new(None))
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let now = Instant::now();
        if let Some(previous) = *last {
            if now.duration_since(previous) < RANGE_PRUNE_INTERVAL {
                return;
            }
        }
        *last = Some(now);
    }
    let root = crate::paths::root().join("cache").join("agent_media_range");
    let mut files = Vec::new();
    collect_block_files(&root, &mut files);
    if files.len() <= MEDIA_RANGE_DISK_MAX_FILES {
        return;
    }
    files.sort_by(|left, right| left.0.cmp(&right.0));
    let remove = files.len().saturating_sub(MEDIA_RANGE_DISK_KEEP_FILES);
    for (_, path) in files.into_iter().take(remove) {
        let _ = std::fs::remove_file(path);
    }
}

struct ProxyState {
    fetcher: MediaRangeFetcher,
    dir_key: String,
    dir: PathBuf,
    total: u64,
}

/// A loopback HTTP server backed by the shared range-block cache. The caller
/// passes [`RangeProxy::url`] to ffmpeg and keeps the guard alive until the
/// ffmpeg process exits.
pub struct RangeProxy {
    addr: SocketAddr,
    shutdown: Arc<AtomicBool>,
    join: Option<std::thread::JoinHandle<()>>,
}

impl RangeProxy {
    pub fn start(fetcher: MediaRangeFetcher, origin: MediaOrigin) -> Result<Self> {
        let dir = origin.cache_dir();
        std::fs::create_dir_all(&dir)
            .with_context(|| format!("创建视频分块缓存目录失败：{}", dir.display()))?;
        let total = ensure_size(&fetcher, &origin, &dir)?;
        let state = Arc::new(ProxyState {
            fetcher,
            dir_key: origin.cache_key(),
            dir,
            total,
        });
        let listener = TcpListener::bind("127.0.0.1:0").context("启动视频 Range 代理失败")?;
        listener.set_nonblocking(true)?;
        let addr = listener.local_addr()?;
        let shutdown = Arc::new(AtomicBool::new(false));
        let stop = shutdown.clone();
        let join = std::thread::Builder::new()
            .name("bibi-range-proxy".to_string())
            .spawn(move || {
                while !stop.load(Ordering::Relaxed) {
                    match listener.accept() {
                        Ok((stream, _)) => {
                            let state = state.clone();
                            let _ = std::thread::Builder::new()
                                .name("bibi-range-io".to_string())
                                .spawn(move || {
                                    // ffmpeg closes connections as soon as it has
                                    // read enough frames, so a write error here is
                                    // expected; real block-fetch errors are logged
                                    // in serve_connection.
                                    let _ = serve_connection(stream, &state);
                                });
                        }
                        Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                            std::thread::sleep(Duration::from_millis(8));
                        }
                        Err(_) => std::thread::sleep(Duration::from_millis(25)),
                    }
                }
            })
            .context("启动视频 Range 代理线程失败")?;
        Ok(Self {
            addr,
            shutdown,
            join: Some(join),
        })
    }

    pub fn url(&self) -> String {
        format!("http://{}/media", self.addr)
    }
}

impl Drop for RangeProxy {
    fn drop(&mut self) {
        self.shutdown.store(true, Ordering::Relaxed);
        let _ = TcpStream::connect(self.addr);
        if let Some(join) = self.join.take() {
            let _ = join.join();
        }
    }
}

fn serve_connection(mut stream: TcpStream, state: &ProxyState) -> Result<()> {
    // On Windows an accepted socket can inherit the listener's non-blocking
    // flag; blocking mode plus timeouts keeps BufReader/write_all predictable.
    stream.set_nonblocking(false)?;
    let _ = stream.set_read_timeout(Some(Duration::from_secs(30)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(30)));
    let mut reader = BufReader::new(stream.try_clone()?);
    let mut request_line = String::new();
    if reader.read_line(&mut request_line)? == 0 {
        return Ok(());
    }
    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or("").to_ascii_uppercase();
    let _target = parts.next().unwrap_or("/");
    let mut range_header: Option<String> = None;
    loop {
        let mut line = String::new();
        if reader.read_line(&mut line)? == 0 {
            break;
        }
        let trimmed = line.trim_end_matches(['\r', '\n']);
        if trimmed.is_empty() {
            break;
        }
        if let Some((name, value)) = trimmed.split_once(':') {
            if name.trim().eq_ignore_ascii_case("range") {
                range_header = Some(value.trim().to_string());
            }
        }
    }
    drop(reader);
    if method != "GET" && method != "HEAD" {
        stream.write_all(
            b"HTTP/1.1 405 Method Not Allowed\r\nContent-Length: 18\r\nConnection: close\r\n\r\nMethod Not Allowed",
        )?;
        return Ok(());
    }
    let total = state.total;
    let (start, end, partial) = match range_header.as_deref() {
        Some(value) => match parse_byte_range(value, total) {
            Some((start, end)) => (start, end, true),
            None => {
                let head = format!(
                    "HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */{total}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                );
                stream.write_all(head.as_bytes())?;
                return Ok(());
            }
        },
        None => (0, total.saturating_sub(1), false),
    };
    let length = end.saturating_sub(start).saturating_add(1);
    let headers = if partial {
        format!(
            "HTTP/1.1 206 Partial Content\r\nContent-Type: video/mp4\r\nAccept-Ranges: bytes\r\nContent-Range: bytes {start}-{end}/{total}\r\nContent-Length: {length}\r\nConnection: close\r\n\r\n"
        )
    } else {
        format!(
            "HTTP/1.1 200 OK\r\nContent-Type: video/mp4\r\nAccept-Ranges: bytes\r\nContent-Length: {length}\r\nConnection: close\r\n\r\n"
        )
    };
    stream.write_all(headers.as_bytes())?;
    if method == "HEAD" {
        return Ok(());
    }
    let mut position = start;
    while position <= end {
        let block_index = position / MEDIA_RANGE_BLOCK;
        let block_start = block_index.saturating_mul(MEDIA_RANGE_BLOCK);
        let block = match block_bytes(
            &state.fetcher,
            &state.dir_key,
            &state.dir,
            total,
            block_index,
        ) {
            Ok(block) => block,
            Err(error) => {
                crate::debug_log(&format!(
                    "media range proxy block failed key={} block={} err={error:#}",
                    state.dir_key, block_index
                ));
                return Err(error);
            }
        };
        let offset = (position - block_start) as usize;
        if offset >= block.len() {
            break;
        }
        let available = block.len() - offset;
        let take = available.min((end - position + 1) as usize);
        stream.write_all(&block[offset..offset + take])?;
        position += take as u64;
    }
    let _ = stream.flush();
    Ok(())
}

/// Parse one HTTP `Range` header value into inclusive byte offsets clamped to
/// `total`. Returns `None` for malformed or unsatisfiable ranges.
fn parse_byte_range(value: &str, total: u64) -> Option<(u64, u64)> {
    if total == 0 {
        return None;
    }
    let spec = value.trim().strip_prefix("bytes=")?;
    let first = spec.split(',').next()?.trim();
    let (start_text, end_text) = first.split_once('-')?;
    if start_text.trim().is_empty() {
        let suffix = end_text.trim().parse::<u64>().ok()?;
        if suffix == 0 {
            return None;
        }
        let start = total.saturating_sub(suffix);
        return Some((start, total - 1));
    }
    let start = start_text.trim().parse::<u64>().ok()?;
    if start >= total {
        return None;
    }
    let end = if end_text.trim().is_empty() {
        total - 1
    } else {
        end_text.trim().parse::<u64>().ok()?.min(total - 1)
    };
    if end < start {
        return None;
    }
    Some((start, end))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read;
    use std::sync::atomic::AtomicUsize;

    #[test]
    fn byte_ranges_clamp_to_total_and_reject_bad_bounds() {
        assert_eq!(parse_byte_range("bytes=0-", 100), Some((0, 99)));
        assert_eq!(parse_byte_range("bytes=10-19", 100), Some((10, 19)));
        assert_eq!(parse_byte_range("bytes=90-999", 100), Some((90, 99)));
        assert_eq!(parse_byte_range("bytes=-20", 100), Some((80, 99)));
        assert_eq!(parse_byte_range("bytes=-500", 100), Some((0, 99)));
        assert_eq!(parse_byte_range("bytes=100-", 100), None);
        assert_eq!(parse_byte_range("bytes=20-10", 100), None);
        assert_eq!(parse_byte_range("bytes=-0", 100), None);
        assert_eq!(parse_byte_range("items=0-1", 100), None);
    }

    #[test]
    fn cache_keys_keep_tracks_separate_and_paths_safe() {
        let a = MediaOrigin::new("BV1/../abc", 42, "q64", "https://cdn/a", "https://www.bilibili.com/video/BV1");
        let b = MediaOrigin::new("BV1/../abc", 42, "q32", "https://cdn/b", "https://www.bilibili.com/video/BV1");
        assert_eq!(a.cache_key(), "BV1____abc-42-q64");
        assert_ne!(a.cache_key(), b.cache_key());
        assert!(a.cache_dir().ends_with(Path::new("agent_media_range").join("BV1____abc-42-q64")));
    }

    fn cleanup_cache_dir(dir: &Path) {
        let _ = std::fs::remove_dir_all(dir);
        let mut parent = dir.parent();
        while let Some(path) = parent {
            if std::fs::remove_dir(path).is_err() {
                break;
            }
            parent = path.parent();
        }
    }

    fn spawn_range_origin(data: Vec<u8>, hits: Arc<AtomicUsize>) -> (String, Arc<AtomicBool>, std::thread::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind origin");
        let addr = listener.local_addr().expect("origin addr");
        let stop = Arc::new(AtomicBool::new(false));
        let stop_thread = stop.clone();
        let join = std::thread::spawn(move || {
            for stream in listener.incoming() {
                if stop_thread.load(Ordering::Relaxed) {
                    break;
                }
                let Ok(mut stream) = stream else {
                    continue;
                };
                let mut reader = BufReader::new(stream.try_clone().expect("clone"));
                let mut request_line = String::new();
                if reader.read_line(&mut request_line).unwrap_or(0) == 0 {
                    continue;
                }
                let method = request_line.split_whitespace().next().unwrap_or("GET").to_string();
                let mut range_header = None;
                loop {
                    let mut line = String::new();
                    if reader.read_line(&mut line).unwrap_or(0) == 0 {
                        break;
                    }
                    let trimmed = line.trim_end_matches(['\r', '\n']);
                    if trimmed.is_empty() {
                        break;
                    }
                    if let Some((name, value)) = trimmed.split_once(':') {
                        if name.trim().eq_ignore_ascii_case("range") {
                            range_header = Some(value.trim().to_string());
                        }
                    }
                }
                hits.fetch_add(1, Ordering::Relaxed);
                let total = data.len() as u64;
                let (start, end, partial) = match range_header.as_deref().and_then(|value| parse_byte_range(value, total)) {
                    Some((start, end)) if range_header.is_some() => (start, end, true),
                    _ => (0, total - 1, false),
                };
                let body = &data[start as usize..=end as usize];
                let headers = if partial {
                    format!(
                        "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes {start}-{end}/{total}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        body.len()
                    )
                } else {
                    format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        body.len()
                    )
                };
                let _ = stream.write_all(headers.as_bytes());
                if method != "HEAD" {
                    let _ = stream.write_all(body);
                }
                let _ = stream.flush();
            }
        });
        (format!("http://{addr}/video"), stop, join)
    }

    fn proxy_range(url: &str, range: &str) -> (String, Vec<u8>) {
        let addr = url
            .trim_start_matches("http://")
            .split('/')
            .next()
            .expect("host");
        let mut stream = TcpStream::connect(addr).expect("connect proxy");
        let request = format!(
            "GET /media HTTP/1.1\r\nHost: {addr}\r\nRange: {range}\r\nConnection: close\r\n\r\n"
        );
        stream.write_all(request.as_bytes()).expect("write");
        let mut response = Vec::new();
        stream.read_to_end(&mut response).expect("read");
        let split = response
            .windows(4)
            .position(|window| window == b"\r\n\r\n")
            .expect("header end");
        let head = String::from_utf8_lossy(&response[..split]).to_string();
        let body = response[split + 4..].to_vec();
        (head, body)
    }

    #[test]
    fn range_proxy_serves_bytes_and_reuses_cached_blocks() {
        let data: Vec<u8> = (0..1_200_000usize)
            .map(|index| ((index * 31) % 251) as u8)
            .collect();
        let hits = Arc::new(AtomicUsize::new(0));
        let (origin_url, stop, join) = spawn_range_origin(data.clone(), hits.clone());
        let origin = MediaOrigin::new("test_proxy_bv", 42, "q64", &origin_url, "https://www.bilibili.com/video/test");
        let cache_dir = origin.cache_dir();
        let _ = std::fs::remove_dir_all(&cache_dir);
        let fetcher = MediaRangeFetcher::for_test(&origin_url, "https://www.bilibili.com/video/test")
            .expect("fetcher");
        let proxy = RangeProxy::start(fetcher, origin).expect("proxy start");
        // Size probe fetched block 0 through Range 0-524287.
        assert_eq!(hits.load(Ordering::Relaxed), 1);

        let (head, body) = proxy_range(&proxy.url(), "bytes=500000-1200000");
        assert!(head.starts_with("HTTP/1.1 206"), "status: {head}");
        assert!(head.contains("Content-Range: bytes 500000-1199999/1200000"));
        assert_eq!(body.as_slice(), &data[500000..]);
        // Block 0 was cached during the probe; blocks 1 and 2 are fetched once.
        assert_eq!(hits.load(Ordering::Relaxed), 3);

        let (head_again, body_again) = proxy_range(&proxy.url(), "bytes=500000-1200000");
        assert!(head_again.starts_with("HTTP/1.1 206"));
        assert_eq!(body_again, body);
        assert_eq!(hits.load(Ordering::Relaxed), 3, "second read must reuse cached blocks");

        let (head_prefix, body_prefix) = proxy_range(&proxy.url(), "bytes=0-699999");
        assert!(head_prefix.starts_with("HTTP/1.1 206"));
        assert_eq!(body_prefix.as_slice(), &data[..=699_999]);
        assert_eq!(hits.load(Ordering::Relaxed), 3, "cached prefix must not hit the CDN");

        drop(proxy);
        stop.store(true, Ordering::Relaxed);
        let _ = TcpStream::connect(origin_url.trim_start_matches("http://").split('/').next().unwrap());
        let _ = join.join();
        cleanup_cache_dir(&cache_dir);
    }

    #[test]
    fn range_proxy_feeds_ffmpeg_with_seek_and_frame_limit() {
        let dir = std::env::temp_dir().join(format!(
            "biibiagent-proxy-ffmpeg-test-{}-{}",
            std::process::id(),
            stamp()
        ));
        std::fs::create_dir_all(&dir).expect("temp dir");
        let movie = dir.join("movie.mp4");
        let status = std::process::Command::new("ffmpeg")
            .args(["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=10", "-t", "8", "-c:v", "libx264", "-pix_fmt", "yuv420p"])
            .arg(&movie)
            .status()
            .expect("run ffmpeg generate");
        assert!(status.success(), "generate sample movie");
        let data = std::fs::read(&movie).expect("read movie");
        let hits = Arc::new(AtomicUsize::new(0));
        let (origin_url, stop, join) = spawn_range_origin(data, hits.clone());
        let origin = MediaOrigin::new("test_ffmpeg_bv", 7, "q64", &origin_url, "https://www.bilibili.com/video/test");
        let cache_dir = origin.cache_dir();
        let _ = std::fs::remove_dir_all(&cache_dir);
        let fetcher = MediaRangeFetcher::for_test(&origin_url, "https://www.bilibili.com/video/test")
            .expect("fetcher");
        let proxy = RangeProxy::start(fetcher, origin).expect("proxy start");
        let pattern = dir.join("frame-%02d.jpg");
        let output = std::process::Command::new("ffmpeg")
            .args(["-v", "error", "-y", "-ss", "2", "-i", &proxy.url(), "-t", "4", "-vf", "fps=1,scale=316:178", "-frames:v", "4"])
            .arg(&pattern)
            .output()
            .expect("run ffmpeg clip");
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(
            output.status.success(),
            "ffmpeg clip failed: {stderr}"
        );
        let frames = (1..=4)
            .filter(|index| dir.join(format!("frame-{index:02}.jpg")).is_file())
            .count();
        assert_eq!(frames, 4, "ffmpeg should extract four frames; stderr={stderr}");
        eprintln!("proxy ffmpeg origin hits={}", hits.load(Ordering::Relaxed));
        drop(proxy);
        stop.store(true, Ordering::Relaxed);
        let _ = TcpStream::connect(origin_url.trim_start_matches("http://").split('/').next().unwrap());
        let _ = join.join();
        let _ = std::fs::remove_dir_all(&dir);
        cleanup_cache_dir(&cache_dir);
    }

    #[test]
    fn memory_lru_keeps_only_the_newest_blocks() {
        let mut blocks = MemoryBlocks::default();
        for index in 0..(MEDIA_RANGE_MEM_BLOCKS as u64 + 5) {
            blocks.put(("demo".to_string(), index), vec![index as u8]);
        }
        assert_eq!(blocks.map.len(), MEDIA_RANGE_MEM_BLOCKS);
        assert!(blocks.get(&("demo".to_string(), 0)).is_none());
        assert_eq!(
            blocks.get(&("demo".to_string(), MEDIA_RANGE_MEM_BLOCKS as u64 + 4)),
            Some(vec![(MEDIA_RANGE_MEM_BLOCKS + 4) as u8])
        );
    }
}
