//! Background metadata/comments worker for the player's right strip.
//!
//! The player thread never blocks on the network. This thread reuses the
//! session that resolved the media, fetches `video_view` once, then serves the
//! 信息/评论 tabs and the like/coin/favourite actions.

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{Receiver, Sender};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use anyhow::{anyhow, Result};

use crate::log;
use crate::overlay::{ImageData, MediaFrame, MediaImageData, RelatedVideoUi};

static IMAGE_ID: AtomicU64 = AtomicU64::new(1);
static THUMB_CACHE: OnceLock<Mutex<HashMap<String, MediaImageData>>> = OnceLock::new();
/// Decoded avatars/emotes shared by every player window and every comments
/// page in this process. Reopening a video or switching sort order reuses them
/// instead of hitting the CDN again.
static AVATAR_CACHE: OnceLock<Mutex<HashMap<String, ImageData>>> = OnceLock::new();
/// Comment pages and reply pages are cached briefly so sort switches, tab
/// re-opens and re-entering a video do not pay the Bilibili API round-trip
/// again. Comments change slowly; 3 minutes keeps the first page fresh enough.
const COMMENT_CACHE_TTL: Duration = Duration::from_secs(180);
const COMMENT_CACHE_MAX: usize = 64;

#[derive(Clone)]
struct CachedComments {
    at: Instant,
    comments: Vec<CommentData>,
    total: i64,
    cursor: String,
    end: bool,
}

#[derive(Clone)]
struct CachedReplies {
    at: Instant,
    replies: Vec<CommentData>,
    total: i64,
    page: i64,
    has_more: bool,
}

static COMMENTS_CACHE: OnceLock<Mutex<HashMap<(i64, bool, String), CachedComments>>> =
    OnceLock::new();
static REPLIES_CACHE: OnceLock<Mutex<HashMap<(i64, i64, i64), CachedReplies>>> = OnceLock::new();

fn comments_cache_get(key: &(i64, bool, String)) -> Option<CachedComments> {
    let cache = COMMENTS_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    let mut guard = cache.lock().ok()?;
    match guard.get(key) {
        Some(entry) if entry.at.elapsed() < COMMENT_CACHE_TTL => Some(entry.clone()),
        Some(_) => {
            guard.remove(key);
            None
        }
        None => None,
    }
}

fn comments_cache_put(key: (i64, bool, String), entry: CachedComments) {
    let cache = COMMENTS_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    if let Ok(mut guard) = cache.lock() {
        if guard.len() >= COMMENT_CACHE_MAX {
            guard.clear();
        }
        guard.insert(key, entry);
    }
}

fn replies_cache_get(key: &(i64, i64, i64)) -> Option<CachedReplies> {
    let cache = REPLIES_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    let mut guard = cache.lock().ok()?;
    match guard.get(key) {
        Some(entry) if entry.at.elapsed() < COMMENT_CACHE_TTL => Some(entry.clone()),
        Some(_) => {
            guard.remove(key);
            None
        }
        None => None,
    }
}

fn replies_cache_put(key: (i64, i64, i64), entry: CachedReplies) {
    let cache = REPLIES_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    if let Ok(mut guard) = cache.lock() {
        if guard.len() >= COMMENT_CACHE_MAX * 2 {
            guard.clear();
        }
        guard.insert(key, entry);
    }
}

fn avatar_cache_get(url: &str) -> Option<ImageData> {
    AVATAR_CACHE
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .ok()
        .and_then(|guard| guard.get(url).cloned())
}

fn avatar_cache_put(url: String, image: ImageData) {
    let cache = AVATAR_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    if let Ok(mut guard) = cache.lock() {
        if guard.len() >= 512 {
            guard.clear();
        }
        guard.insert(url, image);
    }
}

#[derive(Clone, Default)]
pub struct PageData {
    pub cid: u64,
    pub title: String,
    pub duration: u64,
}

#[derive(Clone, Default)]
pub struct OwnerData {
    pub mid: i64,
    pub name: String,
    pub face: Option<ImageData>,
    /// Joint-submission role label, e.g. `UP主` / `参演` / `策划`.
    pub role: String,
}

#[derive(Clone, Default)]
pub struct InfoData {
    pub aid: i64,
    pub owner: String,
    pub owner_mid: i64,
    pub owner_face: Option<ImageData>,
    /// Every collaborator on a joint submission, primary owner first. Empty
    /// for local/direct sources; the primary fields above remain the fallback.
    pub owners: Vec<OwnerData>,
    pub title: String,
    pub views: u64,
    pub pubdate: i64,
    pub likes: u64,
    pub coins: u64,
    pub favorites: u64,
    pub description: String,
    pub pages: Vec<PageData>,
    pub current_page: usize,
    pub cover: Option<ImageData>,
}

/// One favourite folder row in the player's picker. `member` is the video's
/// membership; `count` is the folder's own item count.
#[derive(Clone, Default)]
pub struct FavFolderData {
    pub id: i64,
    pub name: String,
    pub count: u32,
    pub member: bool,
}

#[derive(Clone, Default)]
pub struct CommentData {
    pub rpid: i64,
    pub mid: i64,
    pub user: String,
    pub message: String,
    pub likes: u64,
    pub ctime: i64,
    pub location: String,
    pub pinned: bool,
    pub liked: bool,
    pub hated: bool,
    pub level: i64,
    pub sex: String,
    pub official_type: i64,
    pub official_desc: String,
    pub vip_status: i64,
    pub vip_type: i64,
    pub up_liked: bool,
    pub up_replied: bool,
    pub is_up: bool,
    pub sub_reply_entry_text: String,
    pub fan_medal_name: String,
    pub fan_medal_level: i64,
    pub reply_count: i64,
    pub avatar_url: String,
    pub replies: Vec<CommentData>,
    /// Emote token (`"[笑哭]"`) and its image URL.
    pub emotes: Vec<(String, String)>,
    /// Image/GIF attachments in API order.
    pub pictures: Vec<CommentPictureData>,
}

#[derive(Clone, Default)]
pub struct CommentPictureData {
    pub url: String,
    pub width: u32,
    pub height: u32,
    pub animated: bool,
}

#[derive(Clone, Default)]
pub struct CommentsData {
    pub comments: Vec<CommentData>,
    pub total: i64,
    pub cursor: String,
    pub end: bool,
    pub reset: bool,
    pub hot: bool,
}

#[derive(Clone, Default)]
pub struct CommentRepliesData {
    pub root_rpid: i64,
    pub replies: Vec<CommentData>,
    pub total: i64,
    pub page: i64,
    pub has_more: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CommentReactKind {
    Like,
    Hate,
}

pub enum DetailRequest {
    Info,
    Related,
    Comments {
        hot: bool,
        reset: bool,
        cursor: String,
    },
    CommentReplies {
        root_rpid: i64,
        page: i64,
    },
    CommentReact {
        rpid: i64,
        kind: CommentReactKind,
        active: bool,
    },
    CommentReport {
        rpid: i64,
    },
    CommentDelete {
        rpid: i64,
    },
    Like,
    Coin,
    FavFolders,
    FavToggle {
        folder_id: i64,
        on: bool,
    },
    FavCreate {
        title: String,
    },
    Share {
        title: String,
    },
}

pub enum DetailEvent {
    Info(Result<InfoData, String>),
    Related(Result<Vec<RelatedVideoUi>, String>),
    /// Thumbnails for already-delivered related rows, arriving after the list.
    RelatedCovers(Vec<(String, ImageData)>),
    Comments(Result<CommentsData, String>),
    CommentReplies(Result<CommentRepliesData, String>),
    CommentReaction {
        rpid: i64,
        kind: CommentReactKind,
        active: bool,
        ok: bool,
        message: String,
    },
    CommentReported {
        ok: bool,
        message: String,
    },
    CommentDeleted {
        rpid: i64,
        ok: bool,
        message: String,
    },
    Avatars(Vec<(String, ImageData)>),
    Pictures(Vec<(String, MediaImageData)>),
    PicturesFailed(Vec<String>),
    Toast {
        text: String,
        error: bool,
    },
    States {
        liked: bool,
        /// Number of coins the active account has given this video (0-2).
        coins: i64,
        favorited: bool,
    },
    FavFolders(Result<Vec<FavFolderData>, String>),
    FavToggled {
        folder_id: i64,
        on: bool,
        favorited: bool,
        ok: bool,
    },
    FavCreated(Result<FavFolderData, String>),
    ShareText(String),
}

fn runtime() -> Option<&'static tokio::runtime::Runtime> {
    biibiagent::bilibili::shared_runtime()
}

fn image(id: u64, (rgba, width, height): (Vec<u8>, u32, u32)) -> ImageData {
    ImageData {
        id,
        width,
        height,
        rgba: Arc::new(rgba),
    }
}

/// The sidebar draws a 132×76 preview; request the same 480px CDN rendition
/// the home cards use instead of pulling the full-resolution archive cover.
fn related_thumb_url(url: &str) -> String {
    let url = url.trim();
    if url.is_empty()
        || !url.contains("hdslb.com/bfs/")
        || url.contains('@')
        || url.to_ascii_lowercase().ends_with(".gif")
    {
        return url.to_string();
    }
    let (base, query) = match url.split_once('?') {
        Some((base, query)) => (base, query),
        None => (url, ""),
    };
    if query.is_empty() {
        format!("{base}@480w_270h_1c.webp")
    } else {
        format!("{base}@480w_270h_1c.webp?{query}")
    }
}

/// Spawn the worker. The returned request channel and event receiver are wired
/// into the engine; dropping the sender ends the thread.
pub fn spawn(
    session: Arc<biibiagent::bilibili::Session>,
    bvid: String,
    cid: u64,
) -> (Sender<DetailRequest>, Receiver<DetailEvent>) {
    let (request_tx, request_rx) = std::sync::mpsc::channel();
    let (event_tx, event_rx) = std::sync::mpsc::channel();
    let _ = std::thread::Builder::new()
        .name("player-detail".into())
        .spawn(move || run(session, bvid, cid, request_rx, event_tx));
    (request_tx, event_rx)
}

fn run(
    session: Arc<biibiagent::bilibili::Session>,
    bvid: String,
    cid: u64,
    requests: Receiver<DetailRequest>,
    events: Sender<DetailEvent>,
) {
    let mut info: Option<InfoData> = None;
    let mut liked = false;
    let mut coins = 0i64;
    let mut favorited = false;
    let mut folders: Vec<FavFolderData> = Vec::new();
    while let Ok(request) = requests.recv() {
        match request {
            DetailRequest::Info => match load_info(&session, &bvid, cid) {
                Ok(data) => {
                    if let Ok(state) =
                        runtime()
                            .ok_or_else(|| anyhow!("no runtime"))
                            .map(|runtime| {
                                runtime.block_on(async {
                                    let (liked, coins, favorited) = tokio::join!(
                                        session.like_state(&bvid),
                                        session.coin_state(&bvid),
                                        session.fav_state(data.aid),
                                    );
                                    (
                                        liked.unwrap_or(0) > 0,
                                        coins.unwrap_or(0),
                                        favorited
                                            .map(|(fav, _)| fav)
                                            .unwrap_or(false),
                                    )
                                })
                            })
                    {
                        let _ = events.send(DetailEvent::States {
                            liked: state.0,
                            coins: state.1,
                            favorited: state.2,
                        });
                        liked = state.0;
                        coins = state.1;
                        favorited = state.2;
                    }
                    info = Some(data.clone());
                    let _ = events.send(DetailEvent::Info(Ok(data.clone())));
                    // Warm the default hot comments page and its avatars in the
                    // background after the video opens, so opening the comment
                    // tab later is instant instead of waiting on the API + CDN.
                    let prefetch_session = Arc::clone(&session);
                    let aid = data.aid;
                    let owner_mid = data.owner_mid;
                    let _ = std::thread::Builder::new()
                        .name("player-comments-prefetch".into())
                        .spawn(move || prefetch_comments(prefetch_session, aid, owner_mid));
                }
                Err(error) => {
                    let _ = events.send(DetailEvent::Info(Err(format!("{error:#}"))));
                }
            },
            DetailRequest::Related => match load_related(&session, &bvid) {
                Ok((items, covers)) => {
                    let _ = events.send(DetailEvent::Related(Ok(items)));
                    // Thumbnail downloads run on their own thread so a slow
                    // CDN cannot delay Comments / CommentReplies behind them.
                    if !covers.is_empty() {
                        let session = Arc::clone(&session);
                        let events = events.clone();
                        let _ = std::thread::Builder::new()
                            .name("player-related-covers".into())
                            .spawn(move || load_related_covers(session, covers, events));
                    }
                }
                Err(error) => {
                    let _ = events.send(DetailEvent::Related(Err(format!("{error:#}"))));
                }
            },
            DetailRequest::Comments { hot, reset, cursor } => {
                let Some(data) = info.as_ref() else {
                    let _ = events.send(DetailEvent::Comments(Err("视频信息尚未加载".into())));
                    continue;
                };
                let aid = data.aid;
                let owner_mid = data.owner_mid;
                let key = (aid, hot, cursor.clone());
                if let Some(cached) = comments_cache_get(&key) {
                    log::line(&format!(
                        "comments cache hit aid={aid} hot={} cursor={} n={}",
                        u8::from(hot),
                        if cursor.is_empty() {
                            "-"
                        } else {
                            cursor.as_str()
                        },
                        cached.comments.len()
                    ));
                    let urls = collect_avatar_urls(&cached.comments);
                    let picture_urls = collect_picture_urls(&cached.comments);
                    let _ = events.send(DetailEvent::Comments(Ok(CommentsData {
                        comments: cached.comments,
                        total: cached.total,
                        cursor: cached.cursor,
                        end: cached.end,
                        reset,
                        hot,
                    })));
                    spawn_avatars(Arc::clone(&session), urls, events.clone());
                    spawn_pictures(Arc::clone(&session), picture_urls, events.clone());
                    continue;
                }
                match load_comments(&session, aid, hot, &cursor, reset, owner_mid) {
                    Ok((comments, total, next, end)) => {
                        comments_cache_put(
                            key,
                            CachedComments {
                                at: Instant::now(),
                                comments: comments.clone(),
                                total,
                                cursor: next.clone(),
                                end,
                            },
                        );
                        let urls = collect_avatar_urls(&comments);
                        let picture_urls = collect_picture_urls(&comments);
                        let _ = events.send(DetailEvent::Comments(Ok(CommentsData {
                            comments,
                            total,
                            cursor: next,
                            end,
                            reset,
                            hot,
                        })));
                        spawn_avatars(Arc::clone(&session), urls, events.clone());
                        spawn_pictures(Arc::clone(&session), picture_urls, events.clone());
                    }
                    Err(error) => {
                        let _ = events.send(DetailEvent::Comments(Err(format!("{error:#}"))));
                    }
                }
            }
            DetailRequest::CommentReplies { root_rpid, page } => {
                let Some(data) = info.as_ref() else {
                    let _ =
                        events.send(DetailEvent::CommentReplies(Err("视频信息尚未加载".into())));
                    continue;
                };
                let aid = data.aid;
                let owner_mid = data.owner_mid;
                let key = (aid, root_rpid, page);
                if let Some(cached) = replies_cache_get(&key) {
                    log::line(&format!(
                        "replies cache hit aid={aid} root={root_rpid} page={} n={}",
                        cached.page,
                        cached.replies.len()
                    ));
                    let urls = collect_avatar_urls(&cached.replies);
                    let picture_urls = collect_picture_urls(&cached.replies);
                    let _ = events.send(DetailEvent::CommentReplies(Ok(CommentRepliesData {
                        root_rpid,
                        replies: cached.replies,
                        total: cached.total,
                        page: cached.page,
                        has_more: cached.has_more,
                    })));
                    spawn_avatars(Arc::clone(&session), urls, events.clone());
                    spawn_pictures(Arc::clone(&session), picture_urls, events.clone());
                    continue;
                }
                match load_comment_replies(&session, aid, root_rpid, page, owner_mid) {
                    Ok((replies, total, page, has_more)) => {
                        replies_cache_put(
                            key,
                            CachedReplies {
                                at: Instant::now(),
                                replies: replies.clone(),
                                total,
                                page,
                                has_more,
                            },
                        );
                        let urls = collect_avatar_urls(&replies);
                        let picture_urls = collect_picture_urls(&replies);
                        let _ = events.send(DetailEvent::CommentReplies(Ok(CommentRepliesData {
                            root_rpid,
                            replies,
                            total,
                            page,
                            has_more,
                        })));
                        spawn_avatars(Arc::clone(&session), urls, events.clone());
                        spawn_pictures(Arc::clone(&session), picture_urls, events.clone());
                    }
                    Err(error) => {
                        let _ = events.send(DetailEvent::CommentReplies(Err(format!("{error:#}"))));
                    }
                }
            }
            DetailRequest::CommentReact {
                rpid,
                kind,
                active,
            } => {
                let Some(data) = info.as_ref() else {
                    continue;
                };
                let result = match runtime() {
                    Some(runtime) => runtime.block_on(async {
                        match kind {
                            CommentReactKind::Like => {
                                session.comment_like(data.aid, rpid, active).await
                            }
                            CommentReactKind::Hate => {
                                session.comment_hate(data.aid, rpid, active).await
                            }
                        }
                    }),
                    None => Err(anyhow!("网络运行时不可用")),
                };
                let (ok, message) = match result {
                    Ok(result) if result.is_ok() => (true, String::new()),
                    Ok(result) => (
                        false,
                        format!(
                            "{}失败 code={}：{}",
                            if kind == CommentReactKind::Like {
                                "点赞"
                            } else {
                                "点踩"
                            },
                            result.code,
                            result.message
                        ),
                    ),
                    Err(error) => (
                        false,
                        format!(
                            "{}失败：{error:#}",
                            if kind == CommentReactKind::Like {
                                "点赞"
                            } else {
                                "点踩"
                            }
                        ),
                    ),
                };
                let _ = events.send(DetailEvent::CommentReaction {
                    rpid,
                    kind,
                    active,
                    ok,
                    message,
                });
            }
            DetailRequest::CommentReport { rpid } => {
                let Some(data) = info.as_ref() else {
                    continue;
                };
                let result = match runtime() {
                    Some(runtime) => runtime
                        .block_on(session.comment_report(data.aid, rpid, 0))
                        .map_err(|error| format!("{error:#}")),
                    None => Err("网络运行时不可用".to_string()),
                };
                let (ok, message) = match result {
                    Ok(value) if value.is_ok() => (true, "举报已提交".to_string()),
                    Ok(value) => (
                        false,
                        format!("举报失败 code={}：{}", value.code, value.message),
                    ),
                    Err(error) => (false, format!("举报失败：{error}")),
                };
                let _ = events.send(DetailEvent::CommentReported { ok, message });
            }
            DetailRequest::CommentDelete { rpid } => {
                let Some(data) = info.as_ref() else {
                    continue;
                };
                let result = match runtime() {
                    Some(runtime) => runtime
                        .block_on(session.comment_delete(data.aid, rpid))
                        .map_err(|error| format!("{error:#}")),
                    None => Err("网络运行时不可用".to_string()),
                };
                let (ok, message) = match result {
                    Ok(value) if value.is_ok() => (true, "评论已删除".to_string()),
                    Ok(value) => (
                        false,
                        format!("删除失败 code={}：{}", value.code, value.message),
                    ),
                    Err(error) => (false, format!("删除失败：{error}")),
                };
                let _ = events.send(DetailEvent::CommentDeleted { rpid, ok, message });
            }
            DetailRequest::Like => {
                let result = runtime()
                    .ok_or_else(|| anyhow!("no runtime"))
                    .and_then(|runtime| {
                        runtime.block_on(async {
                            let next = !liked;
                            session.like(&bvid, next).await?;
                            Ok(next)
                        })
                    });
                match result {
                    Ok(next) => {
                        liked = next;
                        let _ = events.send(DetailEvent::States {
                            liked,
                            coins,
                            favorited,
                        });
                        let _ = events.send(DetailEvent::Toast {
                            text: if next { "已点赞" } else { "已取消点赞" }.into(),
                            error: false,
                        });
                    }
                    Err(error) => {
                        let _ = events.send(DetailEvent::Toast {
                            text: format!("点赞失败：{error}"),
                            error: true,
                        });
                    }
                }
            }
            DetailRequest::Coin => {
                let result = runtime()
                    .ok_or_else(|| anyhow!("no runtime"))
                    .and_then(|runtime| runtime.block_on(session.add_coin(&bvid, 1, false)));
                match result {
                    Ok(()) => {
                        coins = (coins + 1).min(2);
                        let _ = events.send(DetailEvent::States {
                            liked,
                            coins,
                            favorited,
                        });
                        let _ = events.send(DetailEvent::Toast {
                            text: "已投币".into(),
                            error: false,
                        });
                    }
                    Err(error) => {
                        let _ = events.send(DetailEvent::Toast {
                            text: format!("投币失败：{error}"),
                            error: true,
                        });
                    }
                }
            }
            DetailRequest::FavFolders => {
                let Some(data) = info.as_ref() else {
                    let _ = events.send(DetailEvent::FavFolders(Err("视频信息尚未加载".into())));
                    continue;
                };
                let result = runtime()
                    .ok_or_else(|| anyhow!("no runtime"))
                    .and_then(|runtime| {
                        runtime.block_on(session.fav_folders_all(data.aid))
                    })
                    .map(|list| {
                        list.into_iter()
                            .map(|folder| FavFolderData {
                                id: folder.id,
                                name: folder.name,
                                count: folder.count,
                                member: folder.member == Some(true),
                            })
                            .collect::<Vec<_>>()
                    });
                if let Ok(list) = &result {
                    folders = list.clone();
                    favorited = folders.iter().any(|folder| folder.member);
                    let _ = events.send(DetailEvent::States {
                        liked,
                        coins,
                        favorited,
                    });
                }
                let _ = events.send(DetailEvent::FavFolders(
                    result.map_err(|error| format!("{error:#}")),
                ));
            }
            DetailRequest::FavToggle { folder_id, on } => {
                let Some(data) = info.as_ref() else {
                    let _ = events.send(DetailEvent::FavToggled {
                        folder_id,
                        on,
                        favorited,
                        ok: false,
                    });
                    continue;
                };
                let result = runtime()
                    .ok_or_else(|| anyhow!("no runtime"))
                    .and_then(|runtime| {
                        runtime.block_on(async {
                            if on {
                                session.fav_deal(data.aid, &[folder_id], &[]).await
                            } else {
                                session.fav_deal(data.aid, &[], &[folder_id]).await
                            }
                        })
                    });
                match result {
                    Ok(()) => {
                        if let Some(folder) = folders.iter_mut().find(|row| row.id == folder_id) {
                            folder.member = on;
                            folder.count = if on {
                                folder.count.saturating_add(1)
                            } else {
                                folder.count.saturating_sub(1)
                            };
                        }
                        favorited = folders.iter().any(|folder| folder.member);
                        let _ = events.send(DetailEvent::FavToggled {
                            folder_id,
                            on,
                            favorited,
                            ok: true,
                        });
                        let _ = events.send(DetailEvent::States {
                            liked,
                            coins,
                            favorited,
                        });
                    }
                    Err(error) => {
                        let _ = events.send(DetailEvent::FavToggled {
                            folder_id,
                            on,
                            favorited,
                            ok: false,
                        });
                        let _ = events.send(DetailEvent::Toast {
                            text: format!("收藏失败：{error:#}"),
                            error: true,
                        });
                    }
                }
            }
            DetailRequest::FavCreate { title } => {
                let Some(data) = info.as_ref() else {
                    let _ = events.send(DetailEvent::FavCreated(Err("视频信息尚未加载".into())));
                    continue;
                };
                let result = runtime()
                    .ok_or_else(|| anyhow!("no runtime"))
                    .and_then(|runtime| {
                        runtime.block_on(async {
                            let id = session.fav_create(&title, 0).await?;
                            session.fav_deal(data.aid, &[id], &[]).await?;
                            Ok(id)
                        })
                    });
                match result {
                    Ok(id) => {
                        let created = FavFolderData {
                            id,
                            name: title.trim().to_string(),
                            count: 1,
                            member: true,
                        };
                        folders.push(created.clone());
                        favorited = true;
                        let _ = events.send(DetailEvent::FavCreated(Ok(created)));
                        let _ = events.send(DetailEvent::States {
                            liked,
                            coins,
                            favorited,
                        });
                    }
                    Err(error) => {
                        let _ = events.send(DetailEvent::FavCreated(Err(format!("{error:#}"))));
                    }
                }
            }
            DetailRequest::Share { title } => {
                let fallback = share_fallback(&title, &bvid, info.as_ref().map(|data| data.aid));
                let Some(data) = info.as_ref() else {
                    let _ = events.send(DetailEvent::ShareText(fallback));
                    continue;
                };
                let text = runtime()
                    .ok_or_else(|| anyhow!("no runtime"))
                    .and_then(|runtime| {
                        runtime.block_on(session.share_content(data.aid, title.trim()))
                    })
                    .map(|content| {
                        let content = content.trim().to_string();
                        if content.is_empty() {
                            fallback.clone()
                        } else {
                            content
                        }
                    })
                    .unwrap_or_else(|error| {
                        log::line(&format!("share content fallback reason={error:#}"));
                        fallback
                    });
                let _ = events.send(DetailEvent::ShareText(text));
            }
        }
    }
    log::line("detail worker stopped");
}

/// Official share text needs the aid, but the player can open local or direct
/// sources without one. Mirror the mobile fallback: a bracketed title and the
/// long video link, whichever of the two exists.
fn share_fallback(title: &str, bvid: &str, aid: Option<i64>) -> String {
    let clean_title = title.trim();
    let bvid = bvid.trim();
    let id = if !bvid.is_empty() {
        bvid.to_string()
    } else {
        aid.filter(|aid| *aid > 0)
            .map(|aid| format!("av{aid}"))
            .unwrap_or_default()
    };
    let link = if id.is_empty() {
        String::new()
    } else {
        format!("https://www.bilibili.com/video/{id}")
    };
    if clean_title.is_empty() {
        link
    } else if link.is_empty() {
        format!("《{clean_title}》")
    } else {
        format!("《{clean_title}》 {link}")
    }
}

fn load_info(session: &biibiagent::bilibili::Session, bvid: &str, cid: u64) -> Result<InfoData> {
    let runtime = runtime().ok_or_else(|| anyhow!("no runtime"))?;
    let detail = runtime
        .block_on(session.video_view(bvid))
        .map_err(|error| anyhow!("video_view: {error:#}"))?;
    let cover = runtime
        .block_on(session.fetch_thumb(&detail.pic))
        .ok()
        .map(|data| {
            let id = IMAGE_ID.fetch_add(1, Ordering::Relaxed);
            image(id, data)
        });
    // Joint submissions list every collaborator in `staff`. Build one ordered
    // owner list (primary first), merge repeated staff rows, then fetch all
    // avatars concurrently so the info tab does not pay one round trip each.
    let mut owner_specs: Vec<(i64, String, String, String)> = Vec::new();
    let primary_role = detail
        .staff
        .iter()
        .find(|member| member.mid == detail.owner_mid)
        .map(|member| member.title.clone())
        .unwrap_or_default();
    if detail.owner_mid > 0 || !detail.owner_name.trim().is_empty() {
        owner_specs.push((
            detail.owner_mid,
            detail.owner_name.clone(),
            detail.owner_face.clone(),
            primary_role,
        ));
    }
    for member in &detail.staff {
        if member.mid <= 0 || member.name.trim().is_empty() {
            continue;
        }
        if let Some(existing) = owner_specs.iter_mut().find(|spec| spec.0 == member.mid) {
            if existing.1.trim().is_empty() {
                existing.1 = member.name.clone();
            }
            if existing.2.trim().is_empty() {
                existing.2 = member.face.clone();
            }
            if existing.3.trim().is_empty() {
                existing.3 = member.title.clone();
            }
        } else {
            owner_specs.push((
                member.mid,
                member.name.clone(),
                member.face.clone(),
                member.title.clone(),
            ));
        }
    }
    let face_urls: Vec<String> = owner_specs
        .iter()
        .map(|spec| spec.2.clone())
        .collect();
    let fetched_faces = runtime.block_on(async {
        futures::future::join_all(face_urls.iter().map(|url| async {
            let url = url.trim();
            if url.is_empty() {
                None
            } else {
                session.fetch_thumb(url).await.ok()
            }
        }))
        .await
    });
    let owners: Vec<OwnerData> = owner_specs
        .into_iter()
        .zip(fetched_faces)
        .map(|((mid, name, _, role), face)| OwnerData {
            mid,
            name,
            face: face.map(|data| {
                let id = IMAGE_ID.fetch_add(1, Ordering::Relaxed);
                image(id, data)
            }),
            role,
        })
        .collect();
    let owner_face = owners.first().and_then(|owner| owner.face.clone());
    let pages: Vec<PageData> = detail
        .pages
        .iter()
        .map(|page| PageData {
            cid: page.cid as u64,
            title: page.title.clone(),
            duration: page.duration,
        })
        .collect();
    let current_page = pages.iter().position(|page| page.cid == cid).unwrap_or(0);
    log::line(&format!(
        "detail info bvid={bvid} aid={} owner={:?} owners={} pages={} cover={}",
        detail.aid,
        detail.owner_name,
        owners.len(),
        pages.len(),
        u8::from(cover.is_some())
    ));
    Ok(InfoData {
        aid: detail.aid,
        owner: detail.owner_name,
        owner_mid: detail.owner_mid,
        owner_face,
        owners,
        title: detail.title,
        views: detail.stat_view,
        pubdate: detail.pubdate,
        likes: detail.stat_like,
        coins: detail.stat_coin,
        favorites: detail.stat_favorite,
        description: detail.description,
        pages,
        current_page,
        cover,
    })
}

fn load_related(
    session: &biibiagent::bilibili::Session,
    bvid: &str,
) -> Result<(Vec<RelatedVideoUi>, Vec<(String, String)>)> {
    let runtime = runtime().ok_or_else(|| anyhow!("no runtime"))?;
    let mut items = runtime
        .block_on(session.related(bvid))
        .map_err(|error| anyhow!("related: {error:#}"))?;
    items.truncate(24);
    let mut covers = Vec::with_capacity(items.len());
    let related = items
        .into_iter()
        .map(|item| {
            let url = related_thumb_url(&item.pic);
            if !url.is_empty() {
                covers.push((item.bvid.clone(), url));
            }
            RelatedVideoUi {
                bvid: item.bvid,
                cid: item.cid,
                title: item.title,
                owner: item.owner,
                views: item.view,
                pub_ts: item.pub_ts,
                duration: item.duration,
                cover: None,
            }
        })
        .collect::<Vec<_>>();
    log::line(&format!(
        "detail related bvid={bvid} n={} covers={}",
        related.len(),
        covers.len()
    ));
    Ok((related, covers))
}

fn load_related_covers(
    session: Arc<biibiagent::bilibili::Session>,
    jobs: Vec<(String, String)>,
    events: Sender<DetailEvent>,
) {
    let Some(runtime) = runtime() else {
        return;
    };
    let started = Instant::now();
    let total = jobs.len();
    let loaded = runtime.block_on(async {
        futures::future::join_all(jobs.into_iter().map(|(bvid, url)| {
            let session = Arc::clone(&session);
            async move {
                match session.fetch_thumb(&url).await {
                    Ok(data) => {
                        let id = IMAGE_ID.fetch_add(1, Ordering::Relaxed);
                        Some((bvid, image(id, data)))
                    }
                    Err(_) => None,
                }
            }
        }))
        .await
    });
    let covers: Vec<(String, ImageData)> = loaded.into_iter().flatten().collect();
    let n = covers.len();
    if !covers.is_empty() {
        let _ = events.send(DetailEvent::RelatedCovers(covers));
    }
    log::line(&format!(
        "detail related covers loaded n={n} total={total} ms={}",
        started.elapsed().as_millis()
    ));
}

fn load_comments(
    session: &biibiagent::bilibili::Session,
    aid: i64,
    hot: bool,
    cursor: &str,
    _reset: bool,
    up_mid: i64,
) -> Result<(Vec<CommentData>, i64, String, bool)> {
    let runtime = runtime().ok_or_else(|| anyhow!("no runtime"))?;
    let page = runtime
        .block_on(session.comments(aid, hot, cursor))
        .map_err(|error| anyhow!("comments: {error:#}"))?;
    let mut comments = Vec::new();
    if let Some(top) = page.top {
        // Some payloads return a pinned shell without a member/message. An
        // empty row is worse than dropping the pin; a picture-only pin still
        // has something to show.
        if !top.user.uname.trim().is_empty()
            && (!top.message.trim().is_empty()
                || !top.emote.is_empty()
                || !top.pictures.is_empty())
        {
            comments.push(comment_from(top, true, up_mid));
        }
    }
    comments.extend(
        page.comments
            .into_iter()
            .map(|comment| comment_from(comment, false, up_mid)),
    );
    let located = comments
        .iter()
        .filter(|comment| !comment.location.trim().is_empty())
        .count();
    log::line(&format!(
        "detail comments aid={aid} hot={} n={} located={located} total={} end={}",
        u8::from(hot),
        comments.len(),
        page.total,
        u8::from(page.is_end)
    ));
    Ok((comments, page.total, page.cursor, page.is_end))
}

fn load_comment_replies(
    session: &biibiagent::bilibili::Session,
    aid: i64,
    root_rpid: i64,
    page: i64,
    up_mid: i64,
) -> Result<(Vec<CommentData>, i64, i64, bool)> {
    let runtime = runtime().ok_or_else(|| anyhow!("no runtime"))?;
    let page_data = runtime
        .block_on(session.comment_replies(aid, root_rpid, page))
        .map_err(|error| anyhow!("comment replies: {error:#}"))?;
    let replies: Vec<CommentData> = page_data
        .replies
        .into_iter()
        .map(|reply| comment_from(reply, false, up_mid))
        .collect();
    log::line(&format!(
        "detail comment replies root={root_rpid} page={} n={} total={} more={}",
        page_data.page,
        replies.len(),
        page_data.total,
        u8::from(page_data.has_more)
    ));
    Ok((replies, page_data.total, page_data.page, page_data.has_more))
}

fn comment_from(comment: biibiagent::bilibili::Comment, pinned: bool, up_mid: i64) -> CommentData {
    let avatar = https_media_url(&comment.user.avatar);
    let emotes: Vec<(String, String)> = comment
        .emote
        .into_iter()
        .filter(|(_, emote)| !emote.url.is_empty())
        .map(|(token, emote)| (token, https_media_url(&emote.url)))
        .collect();
    let pictures: Vec<CommentPictureData> = comment
        .pictures
        .into_iter()
        .filter(|picture| !picture.img_src.is_empty())
        .map(|picture| {
            let url = https_media_url(&picture.img_src);
            let lower = url.to_ascii_lowercase();
            CommentPictureData {
                animated: lower.contains(".gif"),
                url,
                width: picture.img_width.max(0) as u32,
                height: picture.img_height.max(0) as u32,
            }
        })
        .collect();
    CommentData {
        rpid: comment.rpid,
        mid: comment.user.mid,
        user: comment.user.uname,
        message: comment.message.replace('\n', " "),
        likes: comment.like,
        ctime: comment.ctime,
        location: comment.location,
        pinned,
        liked: comment.liked,
        hated: comment.hated,
        level: comment.level,
        sex: comment.sex,
        official_type: comment.official_type,
        official_desc: comment.official_desc,
        vip_status: comment.vip_status,
        vip_type: comment.vip_type,
        up_liked: comment.up_liked,
        up_replied: comment.up_replied,
        is_up: up_mid > 0 && comment.user.mid == up_mid,
        sub_reply_entry_text: comment.sub_reply_entry_text,
        fan_medal_name: comment.fan_medal_name,
        fan_medal_level: comment.fan_medal_level,
        reply_count: comment.rcount,
        avatar_url: avatar,
        replies: comment
            .replies
            .into_iter()
            .map(|reply| comment_from(reply, false, up_mid))
            .collect(),
        emotes,
        pictures,
    }
}

/// Unique avatar URLs for a page, top-level authors first, so the visible
/// comments get faces before the nested previews.
fn collect_avatar_urls(comments: &[CommentData]) -> Vec<String> {
    fn push(comment: &CommentData, seen: &mut HashSet<String>, out: &mut Vec<String>) {
        if !comment.avatar_url.is_empty() && seen.insert(comment.avatar_url.clone()) {
            out.push(comment.avatar_url.clone());
        }
        for (_, url) in &comment.emotes {
            if !url.is_empty() && seen.insert(url.clone()) {
                out.push(url.clone());
            }
        }
        for reply in &comment.replies {
            push(reply, seen, out);
        }
    }
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for comment in comments {
        push(comment, &mut seen, &mut out);
    }
    out
}

/// Unique comment image/GIF URLs for one page. Pictures decode on their own
/// thread because animated GIFs are much heavier than avatars.
fn collect_picture_urls(comments: &[CommentData]) -> Vec<String> {
    fn push(comment: &CommentData, seen: &mut HashSet<String>, out: &mut Vec<String>) {
        for picture in &comment.pictures {
            if !picture.url.is_empty() && seen.insert(picture.url.clone()) {
                out.push(picture.url.clone());
            }
        }
        for reply in &comment.replies {
            push(reply, seen, out);
        }
    }
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for comment in comments {
        push(comment, &mut seen, &mut out);
    }
    out.sort_by_key(|url| u8::from(!url.to_ascii_lowercase().contains(".gif")));
    out
}

/// Avatar/emote/image URLs are served over HTTPS; older comment members still
/// carry `http://` and fail from the native HTTP client.
fn https_media_url(url: &str) -> String {
    if let Some(rest) = url.strip_prefix("http://") {
        format!("https://{rest}")
    } else if let Some(rest) = url.strip_prefix("//") {
        format!("https://{rest}")
    } else {
        url.to_string()
    }
}

/// Avatar/emote downloads run in parallel (12 connections) and reuse the
/// process-wide avatar cache. The old sequential loop paid one CDN round-trip
/// per image: 35 avatars took ~17 s before the final gray circles filled in.
fn spawn_avatars(
    session: Arc<biibiagent::bilibili::Session>,
    urls: Vec<String>,
    events: Sender<DetailEvent>,
) {
    if urls.is_empty() {
        return;
    }
    let urls: Vec<String> = urls.into_iter().take(96).collect();
    let mut cached = Vec::new();
    let mut missing = Vec::new();
    for url in urls {
        if let Some(image) = avatar_cache_get(&url) {
            cached.push((url, image));
        } else {
            missing.push(url);
        }
    }
    if !cached.is_empty() {
        log::line(&format!("detail avatars cached n={}", cached.len()));
        let _ = events.send(DetailEvent::Avatars(cached));
    }
    if missing.is_empty() {
        return;
    }
    let _ = std::thread::Builder::new()
        .name("player-avatars".into())
        .spawn(move || load_avatars(session, missing, events));
}

fn load_avatars(
    session: Arc<biibiagent::bilibili::Session>,
    urls: Vec<String>,
    events: Sender<DetailEvent>,
) {
    if urls.is_empty() {
        return;
    }
    log::line(&format!("detail avatars request n={}", urls.len()));
    let total = urls.len();
    let (loaded, failures) = fetch_avatar_pool(&session, urls, Some(&events));
    log::line(&format!(
        "detail avatars loaded n={loaded} total={total} failed={failures}"
    ));
}

/// Fetch avatar/emote images concurrently and populate `AVATAR_CACHE`.
/// `events` is `None` for prefetch threads, which only warm the cache.
fn fetch_avatar_pool(
    session: &Arc<biibiagent::bilibili::Session>,
    urls: Vec<String>,
    events: Option<&Sender<DetailEvent>>,
) -> (usize, usize) {
    let Some(runtime) = runtime() else {
        return (0, urls.len());
    };
    let queued = urls.len();
    if queued == 0 {
        return (0, 0);
    }
    let queue = Arc::new(Mutex::new(VecDeque::from(urls)));
    let workers = queued.min(12).max(1);
    let mut handles = Vec::with_capacity(workers);
    for _ in 0..workers {
        let session = Arc::clone(session);
        let queue = Arc::clone(&queue);
        let events = events.cloned();
        handles.push(std::thread::spawn(move || {
            let mut loaded = 0usize;
            let mut failed = 0usize;
            let mut batch: Vec<(String, ImageData)> = Vec::new();
            loop {
                let next = queue.lock().ok().and_then(|mut queue| queue.pop_front());
                let Some(url) = next else {
                    break;
                };
                match runtime.block_on(session.fetch_avatar(&url)) {
                    Ok(data) => {
                        let id = IMAGE_ID.fetch_add(1, Ordering::Relaxed);
                        let image = image(id, data);
                        avatar_cache_put(url.clone(), image.clone());
                        batch.push((url, image));
                        loaded += 1;
                        if batch.len() >= 4 {
                            if let Some(events) = &events {
                                let _ = events.send(DetailEvent::Avatars(std::mem::take(
                                    &mut batch,
                                )));
                            } else {
                                batch.clear();
                            }
                        }
                    }
                    Err(error) => {
                        failed += 1;
                        if failed <= 3 {
                            log::line(&format!("detail avatar failed url={url} err={error:#}"));
                        }
                    }
                }
            }
            if !batch.is_empty() {
                if let Some(events) = &events {
                    let _ = events.send(DetailEvent::Avatars(batch));
                }
            }
            (loaded, failed)
        }));
    }
    let mut loaded = 0usize;
    let mut failed = 0usize;
    for handle in handles {
        if let Ok((worker_loaded, worker_failed)) = handle.join() {
            loaded += worker_loaded;
            failed += worker_failed;
        }
    }
    (loaded, failed)
}

/// Warm the default hot comments page and its visible avatars right after a
/// video opens. Opening the comment tab later then returns from memory.
fn prefetch_comments(session: Arc<biibiagent::bilibili::Session>, aid: i64, owner_mid: i64) {
    let key = (aid, true, String::new());
    if comments_cache_get(&key).is_some() {
        return;
    }
    let started = Instant::now();
    match load_comments(&session, aid, true, "", true, owner_mid) {
        Ok((comments, total, next, end)) => {
            let n = comments.len();
            let urls: Vec<String> = collect_avatar_urls(&comments)
                .into_iter()
                .take(20)
                .filter(|url| avatar_cache_get(url).is_none())
                .collect();
            comments_cache_put(
                key,
                CachedComments {
                    at: Instant::now(),
                    comments,
                    total,
                    cursor: next,
                    end,
                },
            );
            log::line(&format!(
                "comments prefetch ready aid={aid} n={n} total={total} ms={}",
                started.elapsed().as_millis()
            ));
            if !urls.is_empty() {
                let (loaded, failed) = fetch_avatar_pool(&session, urls, None);
                log::line(&format!(
                    "comments prefetch avatars loaded={loaded} failed={failed}"
                ));
            }
        }
        Err(error) => log::line(&format!("comments prefetch failed aid={aid} err={error:#}")),
    }
}

/// Comment pictures are downloaded and decoded (including GIF frames) on a
/// separate thread so animated images never hold up the comment list.
fn spawn_pictures(
    session: Arc<biibiagent::bilibili::Session>,
    urls: Vec<String>,
    events: Sender<DetailEvent>,
) {
    if urls.is_empty() {
        return;
    }
    let _ = std::thread::Builder::new()
        .name("player-comment-pictures".into())
        .spawn(move || load_pictures(session, urls, &events));
}

fn load_pictures(
    session: Arc<biibiagent::bilibili::Session>,
    urls: Vec<String>,
    events: &Sender<DetailEvent>,
) {
    if urls.is_empty() {
        return;
    }
    let Some(runtime) = runtime() else {
        return;
    };
    let started = std::time::Instant::now();
    let total = urls.len();
    let cache = THUMB_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    let mut pending = VecDeque::new();
    let mut cached = Vec::new();
    if let Ok(cache) = cache.lock() {
        for url in urls {
            if let Some(image) = cache.get(&url) {
                cached.push((url.clone(), image.clone()));
            } else {
                pending.push_back(url);
            }
        }
    } else {
        pending.extend(urls);
    }
    if !cached.is_empty() {
        log::line(&format!(
            "detail comment pictures cached n={} total={total}",
            cached.len()
        ));
        let _ = events.send(DetailEvent::Pictures(cached));
    }
    let remaining = pending.len();
    let queue = Arc::new(Mutex::new(pending));
    if remaining == 0 {
        log::line(&format!(
            "detail comment pictures loaded all-cached total={total} ms={}",
            started.elapsed().as_millis()
        ));
        return;
    }
    let failed = Arc::new(Mutex::new(Vec::new()));
    let workers = remaining.min(32).max(1);
    let mut handles = Vec::with_capacity(workers);
    for _ in 0..workers {
        let session = session.clone();
        let queue = queue.clone();
        let failed = failed.clone();
        let events = events.clone();
        handles.push(std::thread::spawn(move || {
            loop {
                let next = queue.lock().ok().and_then(|mut queue| queue.pop_front());
                let Some(url) = next else { break };
                let started = std::time::Instant::now();
                match runtime.block_on(session.fetch_comment_thumb(&url)) {
                    Ok((rgba, width, height)) => {
                        if started.elapsed().as_millis() > 400 {
                            log::line(&format!(
                                "detail comment picture slow url={url} ms={}",
                                started.elapsed().as_millis()
                            ));
                        }
                        if width == 0 || height == 0 || rgba.is_empty() {
                            if let Ok(mut failed) = failed.lock() {
                                failed.push(url);
                            }
                            continue;
                        }
                        let id = IMAGE_ID.fetch_add(1, Ordering::Relaxed);
                        let image = MediaImageData {
                            id,
                            width,
                            height,
                            frames: Arc::new(vec![MediaFrame {
                                rgba: Arc::new(rgba),
                                delay_ms: 0,
                            }]),
                        };
                        if let Ok(mut cache) = THUMB_CACHE
                            .get_or_init(|| Mutex::new(HashMap::new()))
                            .lock()
                        {
                            if cache.len() > 512 {
                                cache.clear();
                            }
                            cache.insert(url.clone(), image.clone());
                        }
                        let _ = events.send(DetailEvent::Pictures(vec![(url, image)]));
                    }
                    Err(error) => {
                        log::line(&format!(
                            "detail comment picture failed url={url} err={error:#}"
                        ));
                        if let Ok(mut failed) = failed.lock() {
                            failed.push(url);
                        }
                    }
                }
            }
        }));
    }
    for handle in handles {
        let _ = handle.join();
    }
    let failed = failed.lock().map(|list| list.clone()).unwrap_or_default();
    let ok = total.saturating_sub(failed.len());
    log::line(&format!(
        "detail comment pictures loaded ok={ok} total={total} failed={} ms={}",
        failed.len(),
        started.elapsed().as_millis()
    ));
    if !failed.is_empty() {
        let _ = events.send(DetailEvent::PicturesFailed(failed));
    }
}

#[cfg(test)]
mod tests {
    use super::share_fallback;

    #[test]
    fn share_fallback_puts_title_before_the_long_link() {
        assert_eq!(
            share_fallback("  标题  ", "BV1xx411c7mD", Some(7)),
            "《标题》 https://www.bilibili.com/video/BV1xx411c7mD"
        );
    }

    #[test]
    fn share_fallback_degrades_to_aid_then_title_then_link() {
        assert_eq!(
            share_fallback("标题", "", Some(7)),
            "《标题》 https://www.bilibili.com/video/av7"
        );
        assert_eq!(share_fallback("标题", "", None), "《标题》");
        assert_eq!(
            share_fallback("", "BV1xx411c7mD", None),
            "https://www.bilibili.com/video/BV1xx411c7mD"
        );
    }
}
