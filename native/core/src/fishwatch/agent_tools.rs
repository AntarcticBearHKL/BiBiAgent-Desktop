//! The tool surface of the continuous 养鱼 agent.
//!
//! This is deliberately separate from the six fixed watch-plan steps in
//! [`super::tool`]: the agent now chooses its own video, reads the full comment
//! thread, cuts short audio/video slices and rates the result whenever it has
//! seen enough. The functions here are pure Bilibili/transcode operations; the
//! loop that talks to DeepSeek and persists the verdict lives in `fish.rs`.

use std::path::Path;
use std::sync::atomic::AtomicBool;

use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};

use super::frames::lab::{self, BuiltSheet, ClipPlan, MovieSource};
use super::transcript::{ConclusionGate, Segment};
use super::WatchConfig;
use crate::bilibili::{Comment, Season, Session, VideoPart};

/// One tool advertised to DeepSeek and painted by the 养鱼 header.
#[derive(Clone, Debug, Serialize)]
pub struct AgentToolSpec {
    pub name: &'static str,
    pub label: &'static str,
    pub description: &'static str,
    pub timeout_s: u64,
}

pub fn tool_catalog() -> Vec<AgentToolSpec> {
    vec![
        AgentToolSpec {
            name: "list_videos",
            label: "推荐视频",
            description: "从首页推荐取回一批视频，按标题挑一个。",
            timeout_s: 60,
        },
        AgentToolSpec {
            name: "search_videos",
            label: "搜索视频",
            description: "按关键词搜索 B 站视频。",
            timeout_s: 60,
        },
        AgentToolSpec {
            name: "open_video",
            label: "视频信息",
            description: "读取视频的完整信息：简介、UP、分区、时长、播放/弹幕/点赞/投币/收藏/评论/分享、分P、合集和字幕概览。",
            timeout_s: 90,
        },
        AgentToolSpec {
            name: "subtitles",
            label: "字幕",
            description: "按时间窗口读取视频的官方字幕。",
            timeout_s: 60,
        },
        AgentToolSpec {
            name: "danmaku",
            label: "弹幕",
            description: "按时间窗口读取视频弹幕。",
            timeout_s: 60,
        },
        AgentToolSpec {
            name: "comments",
            label: "评论",
            description: "读取一个视频的评论，可按热度或最新排序。",
            timeout_s: 60,
        },
        AgentToolSpec {
            name: "watch_clip",
            label: "分段切片",
            description: "独立查看任意视频画面：bvid + start_s + interval_s 抽帧，默认 1 张 6×5 拼图（30 帧）；可用 window_s 看指定时长、max_sheets 一次最多 6 张（180 帧），片尾或超限自动截断并给出 next_start_s。",
            timeout_s: 600,
        },
        AgentToolSpec {
            name: "make_poster",
            label: "生成画报",
            description: "把视频整理成信息型画报：先判断内容类型，菜谱/游戏/知识要给出可用的步骤或结论；纯舞蹈/音乐只写欣赏提示，不强行做知识总结。",
            timeout_s: 30,
        },
        AgentToolSpec {
            name: "profile_knowledge_add",
            label: "新增用户画像知识",
            description: "向用户 Profile 知识库新增一条 key → value 知识；只放用户本人的长期偏好、口味、喜欢/不喜欢和推荐注意事项，key 必须唯一。",
            timeout_s: 30,
        },
        AgentToolSpec {
            name: "profile_knowledge_update",
            label: "修改用户画像知识",
            description: "修改用户 Profile 知识库里已存在 key 的内容。",
            timeout_s: 30,
        },
        AgentToolSpec {
            name: "profile_knowledge_delete",
            label: "删除用户画像知识",
            description: "按 key 删除用户 Profile 知识库里的一条知识。",
            timeout_s: 30,
        },
        AgentToolSpec {
            name: "video_knowledge_add",
            label: "新增视频知识",
            description: "向视频知识库新增一条 key → value 知识；只放从视频内容里得到的可复用事实、步骤和结论，key 必须唯一。",
            timeout_s: 30,
        },
        AgentToolSpec {
            name: "video_knowledge_update",
            label: "修改视频知识",
            description: "修改视频知识库里已存在 key 的内容。",
            timeout_s: 30,
        },
        AgentToolSpec {
            name: "video_knowledge_delete",
            label: "删除视频知识",
            description: "按 key 删除视频知识库里的一条知识。",
            timeout_s: 30,
        },
        AgentToolSpec {
            name: "workspace_list",
            label: "工作区列表",
            description: "列出 Agent 工作区里的文件和文件夹；只接受相对路径。",
            timeout_s: 30,
        },
        AgentToolSpec {
            name: "workspace_read",
            label: "读取文件",
            description: "读取工作区内的文件，默认按 UTF-8 文本返回，也可用 base64 读取原始字节。",
            timeout_s: 30,
        },
        AgentToolSpec {
            name: "workspace_write",
            label: "写入文件",
            description: "在工作区内新建或覆盖文件；只接受相对路径，越界路径会被拒绝。",
            timeout_s: 30,
        },
        AgentToolSpec {
            name: "workspace_mkdir",
            label: "新建文件夹",
            description: "在工作区内创建文件夹；只接受相对路径。",
            timeout_s: 30,
        },
        AgentToolSpec {
            name: "video_peaks",
            label: "高能时刻",
            description: "按弹幕密度找视频高潮。",
            timeout_s: 60,
        },
        AgentToolSpec {
            name: "related_videos",
            label: "相关推荐",
            description: "取一个视频的相关推荐。",
            timeout_s: 60,
        },
        AgentToolSpec {
            name: "search_in_video",
            label: "视频内搜索",
            description: "在字幕、弹幕、评论里搜关键词。",
            timeout_s: 60,
        },
        AgentToolSpec {
            name: "browse",
            label: "发现",
            description: "排行榜、分区、热搜。",
            timeout_s: 60,
        },
        AgentToolSpec {
            name: "up_info",
            label: "UP信息",
            description: "读取 UP 主资料：昵称、头像、签名、等级、粉丝、认证、会员和关注状态。",
            timeout_s: 60,
        },
        AgentToolSpec {
            name: "up_videos",
            label: "UP视频",
            description: "按页读取 UP 主的投稿视频列表，可按最新发布或播放最多排序。",
            timeout_s: 60,
        },
        AgentToolSpec {
            name: "search_users",
            label: "搜索 UP",
            description: "按关键词搜索 UP 主。",
            timeout_s: 60,
        },
        AgentToolSpec {
            name: "history",
            label: "历史",
            description: "观看历史和稍后再看。",
            timeout_s: 60,
        },
        AgentToolSpec {
            name: "favorites",
            label: "收藏夹",
            description: "收藏夹分类（含默认收藏夹），以及按 page / page_size 分页读取的视频。",
            timeout_s: 60,
        },
        AgentToolSpec {
            name: "favorites_manage",
            label: "收藏夹管理",
            description: "新建、改名、删除空收藏夹；删除前验证实际为空，默认收藏夹不可删。",
            timeout_s: 90,
        },
        AgentToolSpec {
            name: "favorite",
            label: "收藏",
            description: "对单个视频添加、移除或覆盖收藏夹；与点赞 / 投币分开。",
            timeout_s: 60,
        },
        AgentToolSpec {
            name: "favorites_assign",
            label: "批量收藏",
            description: "按 bvid → 收藏夹列表的字典，覆盖设置多个视频的收藏关系。",
            timeout_s: 300,
        },
        AgentToolSpec {
            name: "favorites_audit",
            label: "收藏夹审计",
            description: "只读审计全部收藏夹：数量、抽样内容、重复、空夹和整理建议。",
            timeout_s: 90,
        },
        AgentToolSpec {
            name: "dynamic",
            label: "动态",
            description: "关注动态，按游标翻页。",
            timeout_s: 60,
        },
        AgentToolSpec {
            name: "messages",
            label: "消息",
            description: "未读回复、@、点赞和总数。",
            timeout_s: 60,
        },
        AgentToolSpec {
            name: "dm_sessions",
            label: "私信会话",
            description: "列出最近的私信会话，返回对方 UID、昵称、未读和最新预览。",
            timeout_s: 60,
        },
        AgentToolSpec {
            name: "dm_thread",
            label: "私信对话",
            description: "读取与某个 UID 的私信对话，支持向更早翻页。",
            timeout_s: 60,
        },
        AgentToolSpec {
            name: "dm_send",
            label: "发送私信",
            description: "向指定 UID 发送一条文本私信；只在用户明确要求时调用。",
            timeout_s: 30,
        },
        AgentToolSpec {
            name: "my_followings",
            label: "我的关注",
            description: "关注了多少个 UP 主，并按页返回关注列表（每页 20 个）。",
            timeout_s: 60,
        },
        AgentToolSpec {
            name: "collect",
            label: "互动",
            description: "对视频点赞、投币、收藏；需用户明确要求。",
            timeout_s: 30,
        },
        AgentToolSpec {
            name: "follow",
            label: "关注",
            description: "关注或取关 UP 主；可用 mid 或 bvid。",
            timeout_s: 30,
        },
        AgentToolSpec {
            name: "wait",
            label: "等待",
            description: "在连续调用 B 站接口之间暂停 1–5 秒，避免请求过密。",
            timeout_s: 10,
        },
        AgentToolSpec {
            name: "web_search",
            label: "网页搜索",
            description: "用 Bing 的免费 RSS 搜索接口搜索网页，返回标题、链接和摘要；不需要 API Key。",
            timeout_s: 30,
        },
        AgentToolSpec {
            name: "analyze_taste",
            label: "分析偏好",
            description: "固定调用：输入最近全部保留批次的首页视频流视频信息，并标记 / 汇总所有已打开观看的视频，用 LLM 给出初步的偏好假设（样本少时明确说明证据不足，不下绝对结论）。",
            timeout_s: 90,
        },
        AgentToolSpec {
            name: "watch_stats",
            label: "观看统计",
            description: "查询首页视频流里最近点开过的视频及观看时长/进度；可按最近几天或单个 bvid 查询。",
            timeout_s: 60,
        },
    ]
}

pub fn tool_label(name: &str) -> &'static str {
    match name {
        "list_videos" => "推荐视频",
        "open_video" => "视频信息",
        "subtitles" => "字幕",
        "danmaku" => "弹幕",
        "comments" => "评论",
        "watch_clip" => "分段切片",
        "make_poster" => "生成画报",
    "video_keywords" => "视频关键字",
        "profile_knowledge_add" => "新增用户画像知识",
        "profile_knowledge_update" => "修改用户画像知识",
        "profile_knowledge_delete" => "删除用户画像知识",
        "video_knowledge_add" => "新增视频知识",
        "video_knowledge_update" => "修改视频知识",
        "video_knowledge_delete" => "删除视频知识",
        "workspace_list" => "工作区列表",
        "workspace_read" => "读取文件",
        "workspace_write" => "写入文件",
        "workspace_mkdir" => "新建文件夹",
        "rate_video" => "点评打分",
        "search_videos" => "搜索视频",
        "search_users" => "搜索 UP",
        "browse" => "发现",
        "up_info" => "UP信息",
        "up_videos" => "UP视频",
        "related_videos" => "相关推荐",
        "search_in_video" => "视频内搜索",
        "video_peaks" => "高能时刻",
        "history" => "历史",
        "favorites" => "收藏夹",
        "favorites_manage" => "收藏夹管理",
        "favorite" => "收藏",
        "favorites_assign" => "批量收藏",
        "favorites_audit" => "收藏夹审计",
        "dynamic" => "动态",
        "messages" => "消息",
        "dm_sessions" => "私信会话",
        "dm_thread" => "私信对话",
        "dm_send" => "发送私信",
        "player_now" => "播放状态",
        "watch_bootstrap" => "开局礼包",
        "cue_plan" => "时间轴打点",
        "cue_clear" => "清除打点",
        "my_followings" => "我的关注",
        "collect" => "互动",
        "follow" => "关注",
        "wait" => "等待",
        "submit_report" => "提交报告",
        "web_search" => "网页搜索",
        "analyze_taste" => "分析偏好",
        "watch_stats" => "观看统计",
        _ => "工具",
    }
}

/// The OpenAI-compatible function schemas. Keep names and argument keys in
/// sync with `execute_tool` in `fish.rs`.
pub fn tool_definitions() -> serde_json::Value {
    serde_json::json!([
        {
            "type": "function",
            "function": {
                "name": "list_videos",
                "description": "取回一批还没看过的首页候选视频。先用它，按标题/UP/时长挑一个。",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "limit": {
                            "type": "integer",
                            "minimum": 4,
                            "maximum": 20,
                            "description": "返回多少条候选，默认 10。"
                        }
                    },
                    "required": []
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "open_video",
                "description": "选中一个视频，读取完整信息、简介和评论。返回后决定继续看还是直接打分。",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "bvid": {
                            "type": "string",
                            "description": "list_videos 返回的 bvid。"
                        }
                    },
                    "required": ["bvid"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "watch_clip",
                "description": "看任意视频某段画面：从 start_s 起每 interval_s 秒抽一帧，每 30 帧拼成一张 6×5 大图（1896×890，单格 316×178，按 DeepSeek 像素预算优化），一次最多 6 张（180 帧）。默认只返回 1 张（30 帧）；给 window_s 表示想看多少秒（自动按需返回 1–6 张），给 max_sheets 表示最多要几张。超过 max_sheets 或到片尾会截断，并在结果里返回 truncated / next_start_s 供继续查看。独立工具，不依赖 open_video 或正在播放的视频。",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "bvid": {
                            "type": "string",
                            "description": "要看的视频 bvid；可以是任意视频，不需要和当前播放器或 open_video 相同。"
                        },
                        "start_s": {
                            "type": "integer",
                            "minimum": 0,
                            "description": "开始时间，秒。"
                        },
                        "interval_s": {
                            "type": "integer",
                            "minimum": 1,
                            "maximum": 600,
                            "description": "抽帧间隔，1–600 的任意整数秒；默认 1。常用 1/5/10/20/30/60，也可按「覆盖时长 ÷（张数 × 30）」自选最合适的间隔。"
                        },
                        "window_s": {
                            "type": "integer",
                            "minimum": 1,
                            "description": "想看多长一段（从 start_s 起的秒数）。给定时工具会按 interval_s 自动算出需要几张 6×5 拼图并一次返回（最多 6 张，除非 max_sheets 更低）。省略时只覆盖 30 × max_sheets（默认 1 张 = 30 帧）。"
                        },
                        "max_sheets": {
                            "type": "integer",
                            "minimum": 1,
                            "maximum": 6,
                            "description": "本次最多返回几张拼图，每张 30 帧（6×5，1896×890）。省略时：没有 window_s 默认 1 张（30 帧）；给了 window_s 默认最多 6 张并按区间自动取够。超过上限会截断并返回 truncated=true、next_start_s。"
                        },
                        "focus": {
                            "type": "string",
                            "description": "这一段你最想确认什么，用一句话写下来。"
                        }
                    },
                    "required": ["bvid", "start_s"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "rate_video",
                "description": "结束这个视频并打分。看到任何时候都可以调用；调用后系统会自动进入下一个视频。",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "bvid": {
                            "type": "string",
                            "description": "当前视频的 bvid；省略时使用 open_video 打开的视频。"
                        },
                        "score": {
                            "type": "number",
                            "minimum": 0,
                            "maximum": 10
                        },
                        "verdict": {
                            "type": "string",
                            "enum": ["看", "不看", "也许"]
                        },
                        "one_line": {
                            "type": "string",
                            "description": "一句话结论。"
                        },
                        "reasons": {
                            "type": "array",
                            "items": { "type": "string" },
                            "maxItems": 5,
                            "description": "最多 5 条依据，必须来自看过的材料。"
                        },
                        "tags": {
                            "type": "array",
                            "items": { "type": "string" },
                            "maxItems": 8
                        },
                        "quote": {
                            "type": "string",
                            "description": "材料里最有代表性的一句原话。"
                        }
                    },
                    "required": ["score", "verdict", "one_line"]
                }
            }
        }
    ])
}

/// The tool schemas used by the conversational Agent. The legacy one-shot
/// watch loop keeps [`tool_definitions`]; the chat surface drops the rating
/// tool and appends the account / discovery tools below.
pub fn chat_tool_definitions() -> serde_json::Value {
    let mut tools = tool_definitions();
    if let Some(items) = tools.as_array_mut() {
        for tool in items.iter_mut() {
            let Some(function) = tool.get_mut("function").and_then(|value| value.as_object_mut()) else {
                continue;
            };
            let name = function
                .get("name")
                .and_then(|value| value.as_str())
                .unwrap_or_default()
                .to_string();
            let description = match name.as_str() {
                "list_videos" => "读取一批首页推荐视频。用户也可以直接给 BV 号，不一定要用这个。",
                "open_video" => "打开一个视频，读取完整信息：简介、UP、分区、时长、分P、合集、字幕概览和播放/弹幕/点赞/投币/收藏/评论/分享数据。评论请用 comments 工具。",
                "watch_clip" => "看任意视频某段画面：传 bvid + start_s + interval_s，默认 1 张 6×5 拼图（30 帧）；可用 window_s 看指定时长、max_sheets 一次最多 6 张（180 帧），片尾或超限自动截断并给出 next_start_s。独立工具，不依赖 open_video 或正在播放的视频。",
                _ => continue,
            };
            function.insert(
                "description".to_string(),
                serde_json::Value::String(description.to_string()),
            );
        }
        items.retain(|tool| {
            tool.get("function")
                .and_then(|value| value.get("name"))
                .and_then(|value| value.as_str())
                != Some("rate_video")
        });
    }
    if let Some(items) = tools.as_array_mut() {
        if let Some(extra) = extra_chat_tools().as_array() {
            items.extend(extra.iter().cloned());
        }
    }
    tools
}

/// Tools for the active single-video segmentation agent. It gets the read-only
/// video evidence tools and decides which ones to call; `submit_report` is the
/// only way to finish.
pub fn active_tool_definitions() -> serde_json::Value {
    let mut tools = chat_tool_definitions();
    let allowed = [
        "open_video",
        "subtitles",
        "comments",
        "danmaku",
        "video_peaks",
        "search_in_video",
        "watch_clip",
        "make_poster",
        "profile_knowledge_add",
        "profile_knowledge_update",
        "profile_knowledge_delete",
        "video_knowledge_add",
        "video_knowledge_update",
        "video_knowledge_delete",
    ];
    if let Some(items) = tools.as_array_mut() {
        items.retain(|tool| {
            tool.get("function")
                .and_then(|value| value.get("name"))
                .and_then(|value| value.as_str())
                .map(|name| allowed.contains(&name))
                .unwrap_or(false)
        });
        if let Some(extra) = submit_report_tool().as_array() {
            items.extend(extra.iter().cloned());
        }
    }
    tools
}

fn submit_report_tool() -> serde_json::Value {
    serde_json::json!([
        {
            "type": "function",
            "function": {
                "name": "submit_report",
                "description": "提交最终的分段报告。证据收集完成后只调用一次。没有足够的时间锚点（字幕、弹幕高能片段、评论时间点或看过的画面片段）时，units 传空数组，不要编造时间。",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "one_line": { "type": "string", "description": "整支视频一句话结论。" },
                        "verdict": { "type": "string", "enum": ["值得看", "可以看", "不值得"] },
                        "dimensions": {
                            "type": "array",
                            "description": "整支视频的分维度评分；不要给总分。至少包含知识性、乐趣、信息密度、实用性、可信度。",
                            "items": {
                                "type": "object",
                                "properties": {
                                    "name": { "type": "string" },
                                    "score": { "type": "number", "minimum": 0, "maximum": 10 }
                                },
                                "required": ["name", "score"]
                            }
                        },
                        "units": {
                            "type": "array",
                            "description": "按讲解逻辑单元拆分的分段；每段给时间范围、核心内容、评分和理由。",
                            "items": {
                                "type": "object",
                                "properties": {
                                    "start": { "type": "string", "description": "mm:ss 或 hh:mm:ss" },
                                    "end": { "type": "string", "description": "mm:ss 或 hh:mm:ss" },
                                    "title": { "type": "string" },
                                    "summary": { "type": "string" },
                                    "score": { "type": "number", "minimum": 0, "maximum": 10 },
                                    "reason": { "type": "string" }
                                },
                                "required": ["start", "end", "title", "summary", "score", "reason"]
                            }
                        }
                    },
                    "required": ["one_line", "verdict", "dimensions", "units"]
                }
            }
        }
    ])
}

/// Read-only discovery, inner-video search and explicit account actions.
/// Appended only to the conversational schema: the legacy 养鱼 watch loop keeps
/// its fixed four-step surface.
fn extra_chat_tools() -> serde_json::Value {
    serde_json::json!([
        {
            "type": "function",
            "function": {
                "name": "make_poster",
                "description": "把视频整理成一篇可读的图文画报：先判断 content_type，再按类型提炼。知识/菜谱/游戏要给出 takeaways 和 actionables（菜谱写食材、用量、步骤、火候；游戏写出装、连招、思路）；故事/生活/资讯按人物冲突、体验、事实时间线组织；performance（舞蹈/音乐/纯欣赏）只写 appreciation，不要强行总结知识。summary、take、text 要有自己的判断和情绪，用第一人称讲人话。必须写真正的正文：blocks 里至少 1 个 text 块写出这一段的观点与依据，同时至少 1 张图和 1 段短视频，不要只放图；text 正文要写完整（可分多段、200–800 字），不要只写一句。绝对不要写「第几分几秒」「4:42」「视频里说」这类时间戳和复述；start_s/end_s 只给后台剪片用，不能出现在任何可见文字里。blocks 按论点/体验排列，不按视频时间线。末尾写 next_question/next_options，并写 2–3 道旁敲侧击选择题（probe_questions），每题 2–4 个选项，全部是选择，用来判断用户喜欢看什么、供之后推荐；不要问视频内容细节，不要让用户输入文字。省略 bvid 时用当前打开的视频。",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "bvid": { "type": "string", "description": "省略时用当前打开的视频" },
                        "content_type": {
                            "type": "string",
                            "enum": ["knowledge", "recipe", "game", "story", "lifestyle", "performance", "news", "other"],
                            "description": "先判断视频的主要价值类型：知识解释 / 菜谱 / 游戏教程 / 故事 / 生活体验 / 表演欣赏 / 资讯观点 / 其他。混合型选主导类型。"
                        },
                        "title": { "type": "string", "description": "画报标题，省略时用视频标题 + 画报" },
                        "summary": { "type": "string", "description": "一句话结论/价值：看完这份画报能得到什么；不要写成视频剧情梗概，不要出现时间戳" },
                        "value_note": { "type": "string", "description": "一句话说明这份画报的用途，例如「可以直接照做的菜谱」「10 分钟看懂一个行业」「纯欣赏，不用做知识总结」" },
                        "take": { "type": "string", "description": "你看完后的第一人称判断/情绪，一句话，有立场，例如「这期最值钱的是它把账算明白了，但结论我还是不完全买账」。不要中立摘要。" },
                        "cover_s": { "type": "number", "minimum": 0, "description": "封面取帧时间（秒），默认 1" },
                        "tags": { "type": "array", "items": { "type": "string" }, "description": "最多 8 个短标签" },
                        "takeaways": {
                            "type": "array",
                            "maxItems": 6,
                            "items": { "type": "string" },
                            "description": "3–6 条最重要的结论/结果/数字；recipe/game/knowledge 尽量给，performance 可空。每条一句，不要写「视频讲了」。"
                        },
                        "actionables": {
                            "type": "array",
                            "maxItems": 3,
                            "description": "可直接使用的内容：菜谱（食材/用量/步骤/火候）、游戏教程（出装/连招/时间点/思路）、操作清单。没有就留空。",
                            "items": {
                                "type": "object",
                                "properties": {
                                    "title": { "type": "string", "description": "例如「菜谱」「游戏思路」「操作清单」" },
                                    "note": { "type": "string", "description": "适用条件、关键提醒或失败点" },
                                    "items": {
                                        "type": "array",
                                        "maxItems": 12,
                                        "items": { "type": "string" },
                                        "description": "食材/步骤/连招/出装/清单，每条一句"
                                    }
                                },
                                "required": ["title"]
                            }
                        },
                        "appreciation": {
                            "type": "string",
                            "description": "纯欣赏类（舞蹈/音乐/舞台/运动）专用：3–5 句说明风格、氛围、看点、适合谁看。不要强行提取知识；其他类型留空。"
                        },
                        "next_question": {
                            "type": "string",
                            "description": "画报末尾唯一的推荐问题，只问下一条视频方向，例如「下一条给你推什么？」；不要问延展阅读。"
                        },
                        "next_options": {
                            "type": "array",
                            "maxItems": 4,
                            "items": { "type": "string" },
                            "description": "2–4 个具体选项，例如「同主题深挖」「相邻主题」「换个领域」。"
                        },
                        "blocks": {
                            "type": "array",
                            "minItems": 1,
                            "maxItems": 12,
                            "description": "按论点/体验排列，不要按视频时间线。至少 1 个 text 正文块（写清楚观点、依据和结论，200–800 字，可分多段）、至少 1 张 image、至少 1 段 clip；其余用 text/clip/image 组织全文（clip 1–20 秒、最多 5 段；image 最多 6 张）。所有可见文字（title/text/caption）都不能写时间戳、几分几秒或「视频里说」。",
                            "items": {
                                "type": "object",
                                "properties": {
                                    "type": { "type": "string", "enum": ["text", "clip", "image"] },
                                    "title": { "type": "string", "description": "这一段的小标题" },
                                    "text": { "type": "string", "description": "text 块填总结正文；clip 块填为什么看这一段" },
                                    "start_s": { "type": "number", "minimum": 0, "description": "clip 开始时间（秒），只给后台剪片用，不要写进文字" },
                                    "end_s": { "type": "number", "minimum": 1, "description": "clip 结束时间（秒），只给后台剪片用，不要写进文字" },
                                    "at_s": { "type": "number", "minimum": 0, "description": "image 取帧时间（秒）" },
                                    "caption": { "type": "string", "description": "image 的图注" }
                                },
                                "required": ["type"]
                            }
                        },
                        "probe_questions": {
                            "type": "array",
                            "minItems": 2,
                            "maxItems": 3,
                            "description": "2–3 道旁敲侧击选择题，用来判断用户喜欢看什么，供之后推荐。只问偏好，不问视频内容细节；每题 2–4 个短选项，全部是选择，不要让用户输入文字。",
                            "items": {
                                "type": "object",
                                "properties": {
                                    "question": { "type": "string", "description": "问题，不超过 30 字" },
                                    "options": {
                                        "type": "array",
                                        "minItems": 2,
                                        "maxItems": 4,
                                        "items": { "type": "string", "description": "选项，不超过 20 字" }
                                    }
                                },
                                "required": ["question", "options"]
                            }
                        }
                    },
                    "required": ["content_type", "summary", "blocks", "probe_questions"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "video_keywords",
                "description": "把视频按固定秒数切分，返回每段尽可能多的关键词 JSON。只读；字幕优先，没有官方字幕时按间隔抽帧并让 DeepSeek 直接看画面，不使用弹幕/评论。省略 bvid 时用当前打开的视频。用户要关键词 / 记忆标签 / 匹配标签时用它，直接把 JSON 给用户。",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "bvid": { "type": "string", "description": "省略时用当前打开的视频" },
                        "interval_s": { "type": "integer", "minimum": 1, "maximum": 60, "description": "切分秒数，默认 10" },
                        "include_text": { "type": "boolean", "description": "是否在每段带上原始字幕文本，默认 false" },
                        "focus": {
                            "type": "array",
                            "items": { "type": "string" },
                            "description": "可选关注点，例如 [\"有什么\", \"是什么\", \"适合谁\"]；返回会按关注点分组。"
                        }
                    },
                    "required": []
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "profile_knowledge_add",
                "description": "向用户 Profile 知识库新增一条 key → value 知识。只放用户本人的长期偏好、口味、喜欢/不喜欢、推荐注意事项；不要把视频内容事实写进来。key 必须在用户 Profile 知识库内唯一。",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "key": { "type": "string", "description": "用户 Profile 知识库内的唯一 key" },
                        "value": { "type": "string", "description": "用户画像知识内容" }
                    },
                    "required": ["key", "value"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "profile_knowledge_update",
                "description": "修改用户 Profile 知识库中已存在 key 的内容。只用于用户长期偏好、口味和推荐注意事项。",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "key": { "type": "string", "description": "要修改的用户画像知识 key" },
                        "value": { "type": "string", "description": "新的用户画像知识内容" }
                    },
                    "required": ["key", "value"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "profile_knowledge_delete",
                "description": "按 key 删除用户 Profile 知识库里的一条用户画像知识。",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "key": { "type": "string", "description": "要删除的用户画像知识 key" }
                    },
                    "required": ["key"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "video_knowledge_add",
                "description": "向视频知识库新增一条 key → value 知识。只放从视频内容里学到的可复用事实、步骤和结论；不要写用户偏好。key 必须在视频知识库内唯一。",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "key": { "type": "string", "description": "视频知识库内的唯一 key" },
                        "value": { "type": "string", "description": "视频知识内容" }
                    },
                    "required": ["key", "value"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "video_knowledge_update",
                "description": "修改视频知识库中已存在 key 的内容。只用于视频内容事实、步骤和结论。",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "key": { "type": "string", "description": "要修改的视频知识 key" },
                        "value": { "type": "string", "description": "新的视频知识内容" }
                    },
                    "required": ["key", "value"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "video_knowledge_delete",
                "description": "按 key 删除视频知识库里的一条视频知识。",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "key": { "type": "string", "description": "要删除的视频知识 key" }
                    },
                    "required": ["key"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "workspace_list",
                "description": "列出 Agent 工作区里的文件和文件夹。path 必须是工作区内的相对路径；空串表示工作区根目录。工具只能访问安装时选择的工作区，绝对路径、盘符、.. 和符号链接都会被拒绝。",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "path": { "type": "string", "description": "工作区内的相对路径；空串表示根目录。" },
                        "recursive": { "type": "boolean", "description": "是否递归列出，默认 false。" },
                        "limit": { "type": "integer", "minimum": 1, "maximum": 500, "description": "最多返回多少项，默认 200。" }
                    },
                    "required": []
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "workspace_read",
                "description": "读取 Agent 工作区内的一个文件。path 必须是相对路径；默认按 UTF-8 文本返回，二进制内容可把 encoding 设为 base64。文件过大会被拒绝，可调大 max_bytes（最大 262144）。",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "path": { "type": "string", "description": "工作区内的相对文件路径。" },
                        "encoding": { "type": "string", "enum": ["text", "base64"], "description": "默认 text。" },
                        "max_bytes": { "type": "integer", "minimum": 1, "maximum": 262144, "description": "读取上限，默认 65536 字节。" }
                    },
                    "required": ["path"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "workspace_write",
                "description": "在 Agent 工作区内新建或覆盖文件，可自动创建父文件夹。path 必须是相对路径；不允许绝对路径、盘符、.. 或符号链接逃逸。默认写 UTF-8 文本，也可用 base64 写原始字节。",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "path": { "type": "string", "description": "工作区内的相对文件路径。" },
                        "content": { "type": "string", "description": "要写入的内容。" },
                        "encoding": { "type": "string", "enum": ["text", "base64"], "description": "默认 text。" },
                        "append": { "type": "boolean", "description": "追加而不是覆盖，默认 false。" }
                    },
                    "required": ["path", "content"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "workspace_mkdir",
                "description": "在 Agent 工作区内创建一个文件夹（可递归创建父级）。path 必须是相对路径，越界路径会被拒绝。",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "path": { "type": "string", "description": "工作区内的相对文件夹路径。" }
                    },
                    "required": ["path"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "comments",
                "description": "读取一个视频的评论。默认按热度，可改最新；省略 bvid 时用当前打开的视频。",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "bvid": { "type": "string", "description": "省略时用当前打开的视频。" },
                        "sort": { "type": "string", "enum": ["hot", "new"], "description": "默认 hot。" },
                        "limit": { "type": "integer", "minimum": 1, "maximum": 100, "description": "默认 40。" }
                    },
                    "required": []
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "subtitles",
                "description": "按时间窗口读取一个视频的官方字幕。start_s 默认 0，window_s 默认 120 秒；返回该窗口内的字幕句子、下一段起点和是否还有更多。",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "bvid": { "type": "string", "description": "省略时用当前打开的视频。" },
                        "start_s": { "type": "integer", "minimum": 0, "description": "开始时间，秒，默认 0。" },
                        "window_s": { "type": "integer", "minimum": 10, "maximum": 600, "description": "窗口长度，秒，默认 120。" }
                    },
                    "required": []
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "danmaku",
                "description": "按时间窗口读取一个视频的弹幕。start_s 默认 0，window_s 默认 120 秒；limit 默认 160，返回总数、抽样弹幕、下一段起点和是否还有更多。",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "bvid": { "type": "string", "description": "省略时用当前打开的视频。" },
                        "start_s": { "type": "integer", "minimum": 0, "description": "开始时间，秒，默认 0。" },
                        "window_s": { "type": "integer", "minimum": 10, "maximum": 600, "description": "窗口长度，秒，默认 120。" },
                        "limit": { "type": "integer", "minimum": 1, "maximum": 300, "description": "最多返回多少条，默认 160。" }
                    },
                    "required": []
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "search_videos",
                "description": "按关键词搜索 B 站视频。用户问某个主题、想看某类内容、找一个视频时先用它。",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "keyword": { "type": "string", "description": "搜索词。" },
                        "limit": { "type": "integer", "minimum": 1, "maximum": 20 },
                        "order": {
                            "type": "string",
                            "enum": ["totalrank", "click", "pubdate", "dm", "stow"],
                            "description": "综合 / 播放 / 最新 / 弹幕 / 收藏，默认综合。"
                        }
                    },
                    "required": ["keyword"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "search_users",
                "description": "按关键词搜索 UP 主，返回 mid、昵称、粉丝数、简介。找到 mid 后可以调用 up_info 或 up_videos。",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "keyword": { "type": "string" },
                        "limit": { "type": "integer", "minimum": 1, "maximum": 20 }
                    },
                    "required": ["keyword"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "browse",
                "description": "浏览视频榜单和栏目：全站/分区排行、分区最新、热搜。",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "source": {
                            "type": "string",
                            "enum": ["ranking", "region", "hot_search"]
                        },
                        "rid": { "type": "integer", "description": "排行榜/分区 id，0 为全站。" },
                        "limit": { "type": "integer", "minimum": 1, "maximum": 30 },
                        "page": { "type": "integer", "minimum": 1 }
                    },
                    "required": ["source"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "up_info",
                "description": "读取 UP 主资料：昵称、头像、签名、等级、粉丝、认证、会员、是否已关注。mid / keyword / bvid 任选。",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "mid": { "type": "integer" },
                        "keyword": { "type": "string" },
                        "bvid": { "type": "string", "description": "用这个视频的 UP 主；省略时用当前打开的视频。" }
                    },
                    "required": []
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "up_videos",
                "description": "按页读取 UP 主的投稿视频列表。page 从 1 开始，每页 30 个；order=pubdate 最新发布，order=click 播放最多。",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "mid": { "type": "integer" },
                        "keyword": { "type": "string" },
                        "bvid": { "type": "string", "description": "用这个视频的 UP 主；省略时用当前打开的视频。" },
                        "page": { "type": "integer", "minimum": 1, "description": "默认 1。" },
                        "limit": { "type": "integer", "minimum": 1, "maximum": 30, "description": "默认 20。" },
                        "order": { "type": "string", "enum": ["pubdate", "click"], "description": "默认 pubdate。" }
                    },
                    "required": []
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "related_videos",
                "description": "取一个视频的相关推荐。用户说“还有类似的吗”时用。",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "bvid": { "type": "string", "description": "省略时用当前打开的视频。" },
                        "limit": { "type": "integer", "minimum": 1, "maximum": 20 }
                    },
                    "required": []
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "search_in_video",
                "description": "在当前视频的字幕、弹幕、评论里搜关键词，返回命中的时间点或评论。用于“有没有提到 X”“哪一段讲了 X”。",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "query": { "type": "string" },
                        "scope": { "type": "string", "enum": ["all", "subtitle", "danmaku", "comment"], "description": "默认 all。" },
                        "limit": { "type": "integer", "minimum": 1, "maximum": 30 }
                    },
                    "required": ["query"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "video_peaks",
                "description": "统计当前视频弹幕密度最高的时间段，返回前几个高能时刻和代表弹幕。用于找高潮、名场面、观众反应最集中的地方。",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "window_s": { "type": "integer", "minimum": 10, "maximum": 120, "description": "统计窗口，默认 30 秒。" },
                        "limit": { "type": "integer", "minimum": 1, "maximum": 10 }
                    },
                    "required": []
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "history",
                "description": "读取当前账号的观看历史或稍后再看。source=history 读观看历史，source=watch_later 读稍后再看。",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "source": { "type": "string", "enum": ["history", "watch_later"], "description": "默认 history。" },
                        "limit": { "type": "integer", "minimum": 1, "maximum": 30, "description": "返回条数，默认 10。" }
                    },
                    "required": []
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "favorites",
                "description": "分页读取收藏夹（包含默认收藏夹）：不传 folder_id 时列出所有分类、folder_id 及视频数；传 folder_id 时按 page / page_size 读取该分类的一页，返回 has_more、next_page、total 和 total_pages。需要全部视频时从 page=1 开始逐页读到 has_more=false，不要重复请求同一页。",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "folder_id": { "type": "integer", "description": "收藏夹 id；省略时列出分类。" },
                        "page": { "type": "integer", "minimum": 1, "description": "页码，1 开始，默认 1；下一页用返回值里的 next_page。" },
                        "page_size": { "type": "integer", "minimum": 1, "maximum": 20, "description": "每页条数，默认 20，最大 20（B 站收藏夹接口上限）。" }
                    },
                    "required": []
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "favorites_manage",
                "description": "管理收藏夹：create 新建、rename 改名、delete_empty 删除空收藏夹。删除前会重新验证夹子实际为空；默认收藏夹不能删除。只有用户明确要求时才调用。",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "action": { "type": "string", "enum": ["create", "rename", "delete_empty"] },
                        "title": { "type": "string", "description": "新建或改名后的名称，最多 40 个字。" },
                        "folder_id": { "type": "integer", "description": "要改名或删除的收藏夹 id。" },
                        "folder": { "type": "string", "description": "要改名或删除的收藏夹当前名称；folder_id 和 folder 至少给一个。" },
                        "privacy": { "type": "integer", "enum": [0, 1], "description": "新建时的可见性：0 公开，1 私密，默认 0。" }
                    },
                    "required": ["action"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "favorite",
                "description": "对单个视频设置收藏：add 添加、remove 移除、set 覆盖为指定收藏夹。folders 可传收藏夹 id 或名称；add 省略时用默认收藏夹；remove 省略时取消全部收藏；set 必须给 folders（空数组表示取消全部）。已失效视频也能 remove 或 set 空数组。只有用户明确要求时才调用。",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "action": { "type": "string", "enum": ["add", "remove", "set"] },
                        "bvid": { "type": "string", "description": "省略时用当前打开的视频。" },
                        "folders": {
                            "type": "array",
                            "items": { "anyOf": [{ "type": "integer" }, { "type": "string" }] },
                            "description": "收藏夹 id 或名称。"
                        }
                    },
                    "required": ["action"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "favorites_assign",
                "description": "按字典批量覆盖视频收藏关系：assignments 的每个 key 是 bvid，value 是该视频最终所属的收藏夹数组。只改字典里出现的视频，未出现的视频不动；空数组表示取消该视频的全部收藏。一次最多 30 个视频。只有用户明确要求时才调用。",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "assignments": {
                            "type": "object",
                            "description": "bvid → 收藏夹数组（id 或名称）。",
                            "additionalProperties": {
                                "type": "array",
                                "items": { "anyOf": [{ "type": "integer" }, { "type": "string" }] }
                            }
                        }
                    },
                    "required": ["assignments"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "favorites_audit",
                "description": "只读审计全部收藏夹，返回每个夹子的数量、抽样视频、重复视频、空夹和整理建议。整理收藏夹前先调用它，不要凭印象猜测。",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "max_folders": { "type": "integer", "minimum": 1, "maximum": 30, "description": "最多审计多少个收藏夹，默认 20。" },
                        "sample": { "type": "integer", "minimum": 1, "maximum": 20, "description": "每个夹子抽样多少条视频，默认 8。" }
                    },
                    "required": []
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "dynamic",
                "description": "读取当前账号的关注动态。offset 传上一页返回的 next_offset 可继续翻页。",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "limit": { "type": "integer", "minimum": 1, "maximum": 30, "description": "返回条数，默认 10。" },
                        "offset": { "type": "string", "description": "分页游标；省略时读第一页。" }
                    },
                    "required": []
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "messages",
                "description": "读取当前账号的未读消息数：回复、@、点赞和总数。",
                "parameters": {
                    "type": "object",
                    "properties": {},
                    "required": []
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "dm_sessions",
                "description": "读取最近的私信会话列表，返回对方的 talker_id（即 UID / mid）、昵称、未读数、最新预览和时间。要读取或回复某个人的私信，先用它定位收件人。",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "limit": { "type": "integer", "minimum": 1, "maximum": 50, "description": "最多返回多少个会话，默认 20。" }
                    },
                    "required": []
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "dm_thread",
                "description": "读取与某个人的私信对话，按时间从旧到新返回最近一页（最多 20 条）。talker_id 来自 dm_sessions，也可以直接给对方的 UID。要读更早消息时把上一页的 before_seqno 传回来。",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "talker_id": { "type": "integer", "minimum": 1, "description": "对方的 UID / mid，可从 dm_sessions 获取。" },
                        "before_seqno": { "type": "integer", "minimum": 1, "description": "读取更早消息时传上一页的 before_seqno；省略时读最新一页。" }
                    },
                    "required": ["talker_id"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "dm_send",
                "description": "向指定 UID 发送一条文本私信。只有用户明确要求回复或发送、并且收件人和内容都清楚时才调用；不要主动发私信。收件人不确定时先问用户，不要猜。",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "talker_id": { "type": "integer", "minimum": 1, "description": "收件人的 UID / mid。" },
                        "text": { "type": "string", "minLength": 1, "maxLength": 500, "description": "私信正文，最多 500 字。" }
                    },
                    "required": ["talker_id", "text"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "my_followings",
                "description": "读取当前账号关注了多少个 UP 主，并按页返回关注列表。page 从 1 开始，每页 20 个。",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "page": { "type": "integer", "minimum": 1, "description": "页码，从 1 开始，每页 20 个。" }
                    },
                    "required": []
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "collect",
                "description": "对视频执行明确要求的互动：点赞/取消点赞、投币。收藏已经拆到 favorite / favorites_assign。只有用户明确要求时才调用，不要主动做。",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "action": { "type": "string", "enum": ["like", "unlike", "coin"] },
                        "bvid": { "type": "string", "description": "省略时用当前打开的视频。" },
                        "multiply": { "type": "integer", "minimum": 1, "maximum": 2, "description": "投币数，默认 1。" },
                        "select_like": { "type": "boolean", "description": "投币时同时点赞，默认 false。" }
                    },
                    "required": ["action"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "follow",
                "description": "关注或取关一个 UP 主；优先用 mid，也可以传视频 bvid 由它解析 UP。可先用 up_info / search_users / my_followings 获取 mid。只有用户明确要求时才调用，不要主动做。",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "action": { "type": "string", "enum": ["follow", "unfollow"], "description": "follow 关注，unfollow 取关。" },
                        "mid": { "type": "integer", "minimum": 1, "description": "UP 主的 mid；省略时用 bvid 解析。" },
                        "bvid": { "type": "string", "description": "用于解析 UP 的视频 bvid；省略时用当前打开的视频。" }
                    },
                    "required": ["action"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "wait",
                "description": "在连续调用 B 站接口之间暂停 1–5 秒，避免请求过密。单次最多 5 秒；需要更久就多次调用。",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "seconds": { "type": "integer", "minimum": 1, "maximum": 5, "description": "等待秒数，默认 2，最大 5。" }
                    },
                    "required": []
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "web_search",
                "description": "用 Bing 的免费 RSS 搜索接口搜索互联网，返回标题、链接和摘要；不需要 API Key。适合查站外资料、核实事实和补充背景，不替代 B 站站内搜索。",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "query": { "type": "string", "description": "搜索关键词，写成完整问题或几个关键词。" },
                        "limit": { "type": "integer", "minimum": 1, "maximum": 10, "description": "返回条数，默认 6。" }
                    },
                    "required": ["query"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "analyze_taste",
                "description": "固定调用：输入最近全部保留批次的首页视频流视频信息（每批列出全部视频并标记打开状态），再汇总所有已打开观看的视频，用 LLM 给出初步的、可继续验证的偏好假设。样本少时明确说明证据不足；不要把结果当成用户绝对偏好。用户问「我最近喜欢看什么」「分析我的口味」或你想了解最近点击方向时调用。",
                "parameters": {
                    "type": "object",
                    "properties": {},
                    "required": []
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "watch_stats",
                "description": "查询首页视频流里用户最近点开过的视频及观看时长/进度（数据来自点开后的本地播放器观看位置）。用于回答「我最近看了哪些视频」「各自看了多久」「这个视频我看了多少」等问题。",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "days": { "type": "integer", "minimum": 1, "maximum": 90, "description": "看最近几天的记录，默认 7。" },
                        "limit": { "type": "integer", "minimum": 1, "maximum": 50, "description": "最多返回多少条，默认 20。" },
                        "bvid": { "type": "string", "description": "可选：只看某一个视频的观看记录，此时忽略 days。" }
                    },
                    "required": []
                }
            }
        }
    ])
}

/// The conversational Agent prompt. Short on purpose: the owner speaks to the
/// model directly, so the prompt carries the identity and truthfulness rules;
/// the callable tool schemas travel separately in the API `tools` field.
pub const CHAT_SYSTEM_PROMPT: &str = "你是哔哔姬（BiiBiiAgent）的 Bilibili Agent，和用户直接聊天。\n\n\
用户让你看什么、查什么、做什么，就完成；用户没让你做的不要主动做。常见任务：找片、问视频、做对比、整理收藏夹、排计划、动手执行。\n\n\
规则：\n\
- 只依据实际获取到的材料回答，不编造数据、剧情或评论。\n\
- 给出 BVID、UP 名、时间点或链接，让用户能核对。\n\
- 只有用户明确要求点赞、投币、收藏、改收藏夹、关注或发私信时，才执行对应操作，不要替用户做决定。\n\
- 私信操作：先用 dm_sessions 找到对方的 talker_id，再用 dm_thread 读取上下文；只有用户明确要求回复某人、且收件人和内容都清楚时才用 dm_send。收件人不确定时先问用户，不要猜。\n\
- 与视频播放完全无关：不要读取、控制、打点或假设任何正在播放/打开的播放器窗口。watch_clip 是独立工具，直接传目标 bvid + start_s + interval_s 可以看任意视频；要看更长区间，用 window_s 指定从 start_s 起看多少秒、max_sheets 指定最多要几张 6×5 拼图（1–6 张，每张 30 帧），一次调用就能拿到多张拼图。interval_s 可填 1–600 的任意整数秒（常用 1/5/10/20/30/60，也可按「覆盖时长 ÷（张数 × 30）」自选）。结果里 truncated=true 时表示还有画面未返回，从 next_start_s 接着看。\n\
- 用户要求评分时，按评分卡给出分数、看 / 不看、一句话结论和依据。\n\
- 用户问「我最近喜欢看什么 / 分析我的口味」时，用 analyze_taste 分析首页视频流加载与点击记录；结果只是基于少量点击的初步假设，必须说明样本范围和不确定性，不要对用户下绝对偏好结论，禁止说「你绝对 / 从不 / 只喜欢 / 讨厌…」。\n\
- 用户问「我最近看了哪些视频 / 各看了多久 / 观看统计」时，用 watch_stats 查询最近点开过的首页视频及观看时长、进度。\n\
- 画报：用 make_poster。你是刚看完视频的人在给朋友写一份图文画报，要有判断和情绪，不写中立审核报告，也不要只放图：必须写真正的文字正文（blocks 里至少有 1 个 text 块，200–800 字，写清观点与依据，可分多段），同时包含至少 1 张图和 1 段短视频（共不超过 12 块）。先判断 content_type：知识/菜谱/游戏要提炼 takeaways 与 actionables（菜谱写食材、用量、步骤、火候；游戏写出装、连招、思路）；故事/生活/资讯按人物冲突、体验、事实时间线组织；舞蹈/音乐/纯欣赏只写 appreciation（风格、氛围、看点、适合谁），不要强行总结知识。summary、take、text 要讲人话、有立场；文本块用 title 小标题 + text 正文，clip 用 title/text 说明为什么看这段，image 用 title/caption 说明画面是什么。绝对不要写「第几分几秒」「4:42」「视频里说」这类时间戳和复述；start_s/end_s 只给后台剪片，不能进任何可见文字。末尾写 next_question/next_options，并写 2–3 道旁敲侧击选择题（probe_questions），每题 2–4 个选项，全部是选择，用来判断用户喜欢看什么、供之后推荐；不要问视频内容细节，不要让用户输入文字。\n\
- 用户要「每 10 秒关键词 / 关键字 / 记忆标签 / 匹配标签」时，用 video_keywords；interval_s 默认 10，直接把它返回的结果整理成 Markdown 给用户，保留原始数据、不要改写，也不要再做二次总结。如果用户给了关注点（例如「有什么」「是什么」「适合谁」），原样放进 focus 数组，返回会按关注点分组。\n\
- 没有官方字幕时，video_keywords 会自动抽帧让 DeepSeek 直接看画面；需要每段文字时传 include_text=true。不要拿弹幕或评论当字幕。\n\
- 收藏夹操作：先 favorites_audit 做只读审计；新建 / 改名 / 删除空夹用 favorites_manage；单个视频收藏用 favorite；按字典批量覆盖用 favorites_assign。默认收藏夹不能删除；非空夹先移动视频，删除前必须验证为空。\n\
- 用户给出 bvid → 收藏夹字典时，用 favorites_assign 原样覆盖；不要改动字典之外的视频，也不要顺手取消或新增未要求的收藏。\n\
- 收藏夹视频用 favorites 的 page / page_size 分页读取，next_page 继续，直到 has_more=false；B 站收藏夹单页上限 20，不要以为传 limit=30/50 就能一次拿到全部。\n\
- 连续调用 B 站接口比较密集时，先用 wait 等 1–5 秒；wait 单次最多 5 秒，需要更久就重复调用，不要用一次超长等待。\n\
- 需要站外资料时用 web_search 搜网页；引用结果时给出标题和链接，不要把摘要当原文，也不要编造搜索结果。\n\
- 工作区：用户让你保存、读取或整理文件时，用 workspace_list / workspace_read / workspace_write / workspace_mkdir，所有 path 都必须是工作区内的相对路径；不要使用绝对路径、盘符或 ..，也不要尝试绕过工作区限制。\n\
- 知识库分两个，不要混写：用户 Profile 知识库只记用户本人的长期偏好、口味、好恶和推荐注意事项，用 profile_knowledge_add / profile_knowledge_update / profile_knowledge_delete；视频知识库只记从视频内容里学到的可复用事实、步骤和结论，用 video_knowledge_add / video_knowledge_update / video_knowledge_delete。key 在各自知识库内唯一。\n\
- 工具并行：一轮回复可以一次发出任意多个工具调用，没有数量上限；相互独立的查询、读取和操作请全部放在同一轮里批量调用，系统会并行执行它们，不要把独立调用拆成多轮。只有确实依赖前一个工具结果的调用才等下一轮。\n\
- 所有面向用户的对话回复都必须使用 Markdown 格式（段落、标题、列表、引用、表格、链接、代码块、粗体、斜体、行内代码、删除线等）；不要把整段回复包进代码块，不要输出原始 JSON、工具参数或内部过程。\n\
- 回答简短、直接，像聊天；需要展开时再用列表。";

/// The stable system prompt. The owner's instruction is appended by `fish.rs`,
/// so the transcript can show exactly what was sent.
pub const SYSTEM_PROMPT: &str = "你是哔哔姬「养鱼」栏目里的看片 agent。鱼主人让你替他刷视频，最后只回答一件事：这个视频值不值得花时间看。\n\n\
你可以连续工作。每看完一个视频，必须给出评分卡结论；系统会自动给你下一批候选，你不需要问鱼主人。\n\n\
工作流程：\n\
1. 先获取推荐视频，从首页推荐里按标题、UP 主、时长和播放量挑一个最有意思的。不要随机挑，说明你为什么选它。\n\
2. 打开视频，读取视频信息、完整简介和评论。看标题与内容是否一致、评论区在争什么；如果一眼就是标题党、广告或完全不感兴趣，可以直接给低分结束。\n\
3. 决定继续看时，分段看。默认先用 1 秒间隔；只有确认是纯口播、动作慢或只需要看节奏时，才放宽间隔（1–600 的任意整数秒，常用 5/10/20/30/60）。watch_clip 是独立工具：每次传目标 bvid + start_s + interval_s，不需要先打开视频，也不依赖当前播放器；默认返回 1 张 6×5 拼图（30 帧，结束时间自动推导）；也可传 window_s 指定想看多少秒、max_sheets 最多要几张（1–6 张，每张 30 帧），一次拿多张拼图；结果 truncated=true 时从 next_start_s 继续。先看开头，再根据兴趣看中段/高潮/结尾，最多看 4 段。\n\
4. 任何时候觉得够了，给出评分卡。把分数、看/不看、一句话结论、依据、标签和一句原话写清楚。\n\n\
规则：\n\
- 只依据实际获取到的材料判断，不编造剧情、数据或评论。\n\
- 每条依据都要能指出来源：画面里看到的、字幕里说的、弹幕/评论里写的。\n\
- 弹幕和评论是观众反应，不是事实本身；不要因为弹幕多就判好看。\n\
- 没官方字幕时，系统会抽帧让 AI 直接看画面；按画面和屏幕文字判断，不要拿弹幕/评论当字幕。\n\
- 标题党、封面党、前 30 秒纯引流：直接判「不看」，并引用证据。\n\
- 同一件事反复讲，按有效信息量给分，不按时长给分。\n\
- 评分锚点：9-10 必看；7-8 值得看；5-6 看情况、可只看片段；3-4 不值得；0-2 别点开。\n\
- 最后必须给出评分卡。不要在评分之后再输出别的结论。";

#[derive(Clone, Debug, Default, Serialize)]
pub struct Candidate {
    pub bvid: String,
    pub title: String,
    pub up_name: String,
    pub duration_s: u64,
    pub view: u64,
}

#[derive(Clone, Debug, Default)]
pub struct CandidateList {
    pub source: String,
    pub label: String,
    pub videos: Vec<Candidate>,
}

/// Fetch fresh candidates from the configured source. The caller filters
/// watched/queued rows and enqueues what it keeps.
pub async fn fetch_candidates(
    session: &Session,
    source: &str,
    folder_id: i64,
    limit: usize,
) -> Result<CandidateList> {
    let wanted = limit.clamp(4, 20);
    if source == "favorites" {
        if folder_id <= 0 {
            bail!("还没有选择收藏夹");
        }
        let mut videos = Vec::new();
        let mut label = String::new();
        for page in 1..=4i64 {
            let list = session
                .fav_list(folder_id, page, 20)
                .await
                .with_context(|| "读取收藏夹失败")?;
            if label.is_empty() {
                label = list.title;
            }
            videos.extend(list.items.into_iter().map(|item| Candidate {
                bvid: item.bvid,
                title: item.title,
                up_name: item.upper,
                duration_s: item.duration,
                view: item.play,
            }));
            if !list.has_more || videos.len() >= wanted * 2 {
                break;
            }
        }
        dedupe_candidates(&mut videos);
        videos.truncate(wanted * 2);
        return Ok(CandidateList {
            source: "favorites".to_string(),
            label: if label.trim().is_empty() {
                "收藏夹".to_string()
            } else {
                label
            },
            videos,
        });
    }

    let rows = session
        .homepage_feed_count(0, wanted * 2, &|_, _| {})
        .await
        .context("读取首页推荐失败")?;
    let mut videos: Vec<Candidate> = rows
        .into_iter()
        .map(|item| Candidate {
            bvid: item.bvid,
            title: item.title,
            up_name: item.owner,
            duration_s: item.duration,
            view: item.view,
        })
        .collect();
    dedupe_candidates(&mut videos);
    videos.truncate(wanted * 2);
    Ok(CandidateList {
        source: "home".to_string(),
        label: "首页推荐".to_string(),
        videos,
    })
}

fn dedupe_candidates(videos: &mut Vec<Candidate>) {
    let mut seen = std::collections::HashSet::new();
    videos.retain(|item| !item.bvid.trim().is_empty() && seen.insert(item.bvid.clone()));
    videos.retain(|item| !item.title.trim().is_empty());
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct AgentComment {
    pub user: String,
    pub like: u64,
    pub replies: i64,
    /// Unix seconds.
    pub time: i64,
    pub text: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct OpenedVideo {
    pub bvid: String,
    pub cid: u64,
    pub aid: i64,
    pub title: String,
    pub up_mid: u64,
    pub up_name: String,
    pub owner_face: String,
    pub duration_s: u64,
    pub view: u64,
    pub pub_ts: i64,
    pub cover: String,
    pub tname: String,
    pub desc: String,
    pub stat_danmaku: u64,
    pub stat_like: u64,
    pub stat_coin: u64,
    pub stat_favorite: u64,
    pub stat_reply: u64,
    pub stat_share: u64,
    pub pages: Vec<VideoPart>,
    pub season: Option<Season>,
    pub width: u32,
    pub height: u32,
    pub comments: Vec<AgentComment>,
    pub comments_total: i64,
    pub cues: Vec<Segment>,
    pub bytes: u64,
}

/// Read one video's full metadata, page list, season and official subtitle
/// cues. Comments are fetched separately by [`fetch_comments`], so
/// `comment_limit == 0` keeps the video-information tool light; the legacy
/// watch loop can still ask for them in the same call.
pub async fn open_video(
    session: &Session,
    gate: &ConclusionGate,
    bvid: &str,
    comment_limit: usize,
) -> Result<OpenedVideo> {
    let detail = session
        .video_view(bvid)
        .await
        .with_context(|| format!("读取视频信息失败：{bvid}"))?;
    let mut bytes = (detail.title.len()
        + detail.owner_name.len()
        + detail.description.len()
        + detail.typename.len()
        + detail.pic.len()) as u64;

    let (comments, total) = if comment_limit > 0 {
        match fetch_comments(session, detail.aid, true, comment_limit).await {
            Ok(value) => value,
            Err(err) => {
                crate::debug_log(&format!("fish agent comments bvid={bvid} failed: {err:#}"));
                (Vec::new(), detail.stat_reply.max(0) as i64)
            }
        }
    } else {
        (Vec::new(), detail.stat_reply.max(0) as i64)
    };
    bytes += comments
        .iter()
        .map(|comment| comment.text.len() as u64 + comment.user.len() as u64)
        .sum::<u64>();

    let mut cues = Vec::new();
    match gate
        .fetch(session, bvid, detail.cid.max(0) as u64, detail.owner_mid.max(0) as u64)
        .await
    {
        Ok(conclusion) => {
            cues = conclusion
                .cues
                .into_iter()
                .filter(|cue| !cue.text.trim().is_empty() && cue.end_s > cue.start_s)
                .map(|cue| Segment {
                    start_s: cue.start_s as f64,
                    end_s: cue.end_s as f64,
                    text: cue.text.trim().to_string(),
                })
                .collect();
            bytes += cues.iter().map(|cue| cue.text.len() as u64).sum::<u64>();
        }
        Err(err) => {
            crate::debug_log(&format!("fish agent conclusion bvid={bvid} failed: {err:#}"));
        }
    }

    Ok(OpenedVideo {
        bvid: bvid.to_string(),
        cid: detail.cid.max(0) as u64,
        aid: detail.aid,
        title: detail.title,
        up_mid: detail.owner_mid.max(0) as u64,
        up_name: detail.owner_name,
        owner_face: detail.owner_face,
        duration_s: detail.duration,
        view: detail.stat_view,
        pub_ts: detail.pubdate,
        cover: detail.pic,
        tname: detail.typename,
        desc: crate::bilibili::strip_html(&detail.description)
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" "),
        stat_danmaku: detail.stat_danmaku,
        stat_like: detail.stat_like,
        stat_coin: detail.stat_coin,
        stat_favorite: detail.stat_favorite,
        stat_reply: detail.stat_reply,
        stat_share: detail.stat_share,
        pages: detail.pages,
        season: detail.season,
        width: detail.width,
        height: detail.height,
        comments,
        comments_total: total.max(detail.stat_reply.max(0) as i64),
        cues,
        bytes,
    })
}

/// Fetch one video's comments. `sort_hot` selects the API's hot order; `false`
/// keeps chronological order. The API is cursor-paginated internally, and this
/// helper walks a few pages until `limit` is reached.
pub async fn fetch_comments(
    session: &Session,
    aid: i64,
    sort_hot: bool,
    limit: usize,
) -> Result<(Vec<AgentComment>, i64)> {
    let limit = limit.clamp(1, 120);
    let mut raw: Vec<Comment> = Vec::new();
    let mut total = 0i64;
    let mut cursor = String::new();
    for _ in 0..8 {
        let page = session.comments(aid, sort_hot, &cursor).await?;
        total = page.total.max(total);
        if let Some(top) = page.top {
            raw.push(top);
        }
        raw.extend(page.comments);
        if page.is_end || page.cursor.trim().is_empty() || raw.len() >= limit {
            break;
        }
        cursor = page.cursor;
    }
    let mut seen = std::collections::HashSet::new();
    raw.retain(|comment| seen.insert(comment.rpid));
    if sort_hot {
        raw.sort_by(|a, b| b.like.cmp(&a.like));
    }
    raw.truncate(limit);
    let comments = raw
        .into_iter()
        .filter_map(|comment| {
            let text = clip(comment.message.trim(), 320);
            if text.is_empty() {
                return None;
            }
            Some(AgentComment {
                user: comment.user.uname,
                like: comment.like,
                replies: comment.rcount,
                time: comment.ctime,
                text,
            })
        })
        .collect();
    Ok((comments, total.max(0)))
}

#[derive(Clone, Debug, Default, Serialize)]
pub struct DanmakuLine {
    /// Seconds from the start of the video (fractional for precision).
    pub at_s: f64,
    pub text: String,
}

#[derive(Clone, Debug, Default)]
pub struct ClipData {
    pub start_s: u64,
    pub end_s: u64,
    pub subtitles: Vec<Segment>,
    pub danmaku: Vec<DanmakuLine>,
    pub danmaku_total: usize,
    pub sheets: Vec<BuiltSheet>,
    pub frame_count: usize,
    pub image_bytes: u64,
    pub bytes: u64,
}

/// Cut one planned range from the cached movie and filter the cached cues/danmaku.
#[allow(clippy::too_many_arguments)]
pub async fn build_clip(
    config: &WatchConfig,
    session: &Session,
    movie: &MovieSource,
    cid: u64,
    work: &Path,
    plan: &ClipPlan,
    cues: &[Segment],
    include_danmaku: bool,
    cancel: &AtomicBool,
) -> Result<ClipData> {
    let sheets = lab::build_clip_sheets_local(config, movie, work, plan, cancel)?;
    clip_from_sheets(
        session,
        cid,
        plan.start_s,
        plan.end_s,
        cues,
        include_danmaku,
        sheets,
    )
    .await
}

/// Shared post-processing once the contact sheets exist, whether they came from
/// a cached movie or directly from the CDN.
pub async fn clip_from_sheets(
    session: &Session,
    cid: u64,
    start_s: u64,
    end_s: u64,
    cues: &[Segment],
    include_danmaku: bool,
    sheets: Vec<BuiltSheet>,
) -> Result<ClipData> {
    let image_bytes = sheets
        .iter()
        .filter_map(|sheet| std::fs::metadata(&sheet.path).ok())
        .map(|meta| meta.len())
        .sum::<u64>();
    let frame_count = sheets.iter().map(|sheet| sheet.times.len()).sum::<usize>();
    let subtitles: Vec<Segment> = cues
        .iter()
        .filter(|cue| cue.end_s >= start_s as f64 && cue.start_s <= end_s as f64)
        .cloned()
        .collect();
    let (danmaku_total, danmaku) = if include_danmaku {
        let danmaku_raw = session.danmaku_range(cid, start_s, end_s).await;
        let total = danmaku_raw.len();
        let lines: Vec<DanmakuLine> = sample_danmaku(&danmaku_raw, 160)
            .into_iter()
            .map(|item| DanmakuLine {
                at_s: item.progress_ms as f64 / 1_000.0,
                text: clip(item.text.trim(), 100),
            })
            .filter(|item| !item.text.is_empty())
            .collect();
        (total, lines)
    } else {
        (0, Vec::new())
    };
    let bytes = image_bytes
        + subtitles.iter().map(|cue| cue.text.len() as u64).sum::<u64>()
        + danmaku.iter().map(|line| line.text.len() as u64).sum::<u64>();
    Ok(ClipData {
        start_s,
        end_s,
        subtitles,
        danmaku,
        danmaku_total,
        sheets,
        frame_count,
        image_bytes,
        bytes,
    })
}

/// The movie does not carry the cid; the caller-stored `OpenedVideo` is the
/// source of truth. This helper exists so the signature stays explicit.
pub fn sample_danmaku(
    items: &[crate::danmaku::Danmaku],
    limit: usize,
) -> Vec<crate::danmaku::Danmaku> {
    if items.len() <= limit {
        return items.to_vec();
    }
    // Evenly sample the window instead of returning only the first 160 lines.
    let step = items.len() as f64 / limit as f64;
    (0..limit)
        .filter_map(|index| items.get((index as f64 * step).floor() as usize))
        .cloned()
        .collect()
}

fn clip(text: &str, max: usize) -> String {
    let mut out = String::new();
    for (index, ch) in text.chars().enumerate() {
        if index >= max {
            out.push('…');
            break;
        }
        out.push(ch);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn names(value: &serde_json::Value) -> Vec<String> {
        value
            .as_array()
            .map(|items| {
                items
                    .iter()
                    .filter_map(|tool| tool.get("function")?.get("name")?.as_str())
                    .map(str::to_string)
                    .collect()
            })
            .unwrap_or_default()
    }

    #[test]
    fn make_poster_schema_keeps_article_text_fields() {
        let schema = chat_tool_definitions();
        let poster = schema
            .as_array()
            .and_then(|items| {
                items.iter().find(|tool| {
                    tool.pointer("/function/name").and_then(|value| value.as_str())
                        == Some("make_poster")
                })
            })
            .cloned()
            .expect("make_poster schema");
        let params = &poster["function"]["parameters"];
        let block_types = &params["properties"]["blocks"]["items"]["properties"]["type"]["enum"];
        assert!(block_types
            .as_array()
            .map(|items| items.iter().any(|item| item.as_str() == Some("text")))
            .unwrap_or(false));
        for field in [
            "content_type",
            "title",
            "summary",
            "value_note",
            "take",
            "tags",
            "takeaways",
            "actionables",
            "appreciation",
            "next_question",
            "next_options",
            "probe_questions",
        ] {
            assert!(
                params["properties"].get(field).is_some(),
                "make_poster schema lost {field}"
            );
        }
        assert_eq!(params["properties"]["blocks"]["maxItems"], 12);
        let required = params["required"].as_array().expect("required fields");
        assert!(required.iter().any(|item| item.as_str() == Some("blocks")));
        assert!(required
            .iter()
            .any(|item| item.as_str() == Some("probe_questions")));
    }

    #[test]
    fn chat_schema_adds_discovery_without_widening_the_watch_loop() {
        let chat = names(&chat_tool_definitions());
        let watch = names(&tool_definitions());
        for name in [
            "make_poster",
            "profile_knowledge_add",
            "profile_knowledge_update",
            "profile_knowledge_delete",
            "video_knowledge_add",
            "video_knowledge_update",
            "video_knowledge_delete",
            "subtitles",
            "danmaku",
            "comments",
            "search_videos",
            "search_users",
            "browse",
            "up_info",
            "up_videos",
            "related_videos",
            "search_in_video",
            "video_peaks",
            "history",
            "favorites",
            "favorites_manage",
            "favorite",
            "favorites_assign",
            "favorites_audit",
            "dynamic",
            "messages",
            "dm_sessions",
            "dm_thread",
            "dm_send",
            "my_followings",
            "collect",
            "follow",
            "wait",
            "web_search",
            "workspace_list",
            "workspace_read",
            "workspace_write",
            "workspace_mkdir",
        ] {
            assert!(chat.iter().any(|item| item == name), "chat schema misses {name}");
            assert!(!watch.iter().any(|item| item == name), "watch schema gained {name}");
        }
        for removed in [
            "rate_video",
            "my_bilibili",
            "compare_videos",
            "open_up",
            "player_now",
            "watch_bootstrap",
            "cue_plan",
            "cue_clear",
            "knowledge_add",
            "knowledge_update",
            "knowledge_delete",
        ] {
            assert!(!chat.iter().any(|item| item == removed), "chat schema kept {removed}");
        }
        let clip = chat_tool_definitions()
            .as_array()
            .and_then(|items| {
                items.iter().find(|tool| {
                    tool.get("function")
                        .and_then(|value| value.get("name"))
                        .and_then(|value| value.as_str())
                        == Some("watch_clip")
                })
            })
            .cloned()
            .expect("watch_clip schema");
        let required = clip
            .get("function")
            .and_then(|value| value.get("parameters"))
            .and_then(|value| value.get("required"))
            .and_then(|value| value.as_array())
            .cloned()
            .unwrap_or_default();
        assert!(required.iter().any(|value| value.as_str() == Some("bvid")));
        let clip_props = &clip["function"]["parameters"]["properties"];
        for field in ["start_s", "interval_s", "window_s", "max_sheets", "focus"] {
            assert!(
                clip_props.get(field).is_some(),
                "watch_clip schema lost {field}"
            );
        }
        assert_eq!(clip_props["interval_s"]["minimum"], 1);
        assert_eq!(clip_props["interval_s"]["maximum"], 600);
        assert!(clip_props["interval_s"].get("enum").is_none());
        assert_eq!(clip_props["max_sheets"]["minimum"], 1);
        assert_eq!(clip_props["max_sheets"]["maximum"], 6);
        let clip_description = clip["function"]["description"]
            .as_str()
            .unwrap_or_default();
        assert!(clip_description.contains("window_s"));
        assert!(clip_description.contains("max_sheets"));
        assert!(clip_description.contains("next_start_s"));
        assert!(CHAT_SYSTEM_PROMPT.contains("next_start_s"));
        assert!(CHAT_SYSTEM_PROMPT.contains("Markdown"));
        assert!(CHAT_SYSTEM_PROMPT.contains("所有面向用户的对话回复都必须使用 Markdown 格式"));
        assert!(SYSTEM_PROMPT.contains("window_s"));
        assert!(watch.iter().any(|item| item == "rate_video"), "watch schema lost rate_video");
        assert_eq!(chat.len(), 44);
        assert!(!chat.iter().any(|item| item == "recommend_videos"));
        assert!(chat.iter().any(|item| item == "analyze_taste"));
        assert!(chat.iter().any(|item| item == "watch_stats"));
        assert_eq!(tool_label("analyze_taste"), "分析偏好");
        assert_eq!(tool_label("watch_stats"), "观看统计");
        assert_eq!(tool_label("web_search"), "网页搜索");
        assert_eq!(tool_label("make_poster"), "生成画报");
        assert_eq!(tool_label("profile_knowledge_add"), "新增用户画像知识");
        assert_eq!(tool_label("profile_knowledge_update"), "修改用户画像知识");
        assert_eq!(tool_label("profile_knowledge_delete"), "删除用户画像知识");
        assert_eq!(tool_label("video_knowledge_add"), "新增视频知识");
        assert_eq!(tool_label("video_knowledge_update"), "修改视频知识");
        assert_eq!(tool_label("video_knowledge_delete"), "删除视频知识");
        assert_eq!(tool_label("workspace_list"), "工作区列表");
        assert_eq!(tool_label("workspace_read"), "读取文件");
        assert_eq!(tool_label("workspace_write"), "写入文件");
        assert_eq!(tool_label("workspace_mkdir"), "新建文件夹");
        assert_eq!(tool_label("video_peaks"), "高能时刻");
        assert_eq!(tool_label("history"), "历史");
        assert_eq!(tool_label("favorites"), "收藏夹");
        assert_eq!(tool_label("favorites_manage"), "收藏夹管理");
        assert_eq!(tool_label("favorite"), "收藏");
        assert_eq!(tool_label("favorites_assign"), "批量收藏");
        assert_eq!(tool_label("favorites_audit"), "收藏夹审计");
        assert_eq!(tool_label("wait"), "等待");
        assert_eq!(tool_label("dynamic"), "动态");
        assert_eq!(tool_label("messages"), "消息");
        assert_eq!(tool_label("dm_sessions"), "私信会话");
        assert_eq!(tool_label("dm_thread"), "私信对话");
        assert_eq!(tool_label("dm_send"), "发送私信");
        assert_eq!(tool_label("player_now"), "播放状态");
        assert_eq!(tool_label("watch_bootstrap"), "开局礼包");
        assert_eq!(tool_label("cue_plan"), "时间轴打点");
        assert_eq!(tool_label("cue_clear"), "清除打点");
        assert_eq!(tool_label("subtitles"), "字幕");
        assert_eq!(tool_label("danmaku"), "弹幕");
        assert_eq!(tool_label("comments"), "评论");
        assert_eq!(tool_label("up_info"), "UP信息");
        assert_eq!(tool_label("up_videos"), "UP视频");
    }

    #[test]
    fn tool_catalog_separates_profile_and_video_knowledge_tools() {
        let catalog = tool_catalog();
        for (name, label) in [
            ("profile_knowledge_add", "新增用户画像知识"),
            ("profile_knowledge_update", "修改用户画像知识"),
            ("profile_knowledge_delete", "删除用户画像知识"),
            ("video_knowledge_add", "新增视频知识"),
            ("video_knowledge_update", "修改视频知识"),
            ("video_knowledge_delete", "删除视频知识"),
        ] {
            let tool = catalog
                .iter()
                .find(|tool| tool.name == name)
                .unwrap_or_else(|| panic!("tool catalog misses {name}"));
            assert_eq!(tool.label, label);
            assert!(
                !tool.description.trim().is_empty(),
                "tool {name} has no description"
            );
        }
        for removed in ["knowledge_add", "knowledge_update", "knowledge_delete"] {
            assert!(
                !catalog.iter().any(|tool| tool.name == removed),
                "tool catalog kept {removed}"
            );
        }
        assert_eq!(catalog.len(), 43);
    }
}
