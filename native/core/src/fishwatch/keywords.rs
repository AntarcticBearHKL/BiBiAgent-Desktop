//! Fixed-window keyword extraction for video memory / matching.
//!
//! The transcript is cut into fixed windows (10 s by default). A model call
//! turns a batch of windows into a JSON array; the merge step guarantees one
//! entry per window even when the model omits or merges a row.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;

use super::Segment;

pub const DEFAULT_INTERVAL_S: u64 = 10;
pub const MAX_INTERVAL_S: u64 = 60;
pub const MAX_WINDOWS: usize = 5_000;
pub const BATCH_WINDOWS: usize = 30;
const MAX_KEYWORDS: usize = 50;
const MAX_KEYWORD_CHARS: usize = 40;

#[derive(Clone, Debug)]
pub struct KeywordWindow {
    pub start_s: u64,
    pub end_s: u64,
    pub text: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct KeywordSegment {
    pub start_s: u64,
    pub end_s: u64,
    pub keywords: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub keywords_by_focus: Option<BTreeMap<String, Vec<String>>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
}

/// Cut the transcript into `interval_s` windows. A cue is included in every
/// window it overlaps; a window with no speech stays in the result with an
/// empty keyword list so the JSON keeps its fixed cadence.
pub fn build_windows(
    cues: &[Segment],
    duration_s: u64,
    interval_s: u64,
) -> Vec<KeywordWindow> {
    let interval = interval_s.clamp(1, MAX_INTERVAL_S);
    let cue_end = cues
        .iter()
        .map(|cue| cue.end_s.max(0.0).ceil() as u64)
        .max()
        .unwrap_or(0);
    let total = duration_s.max(cue_end);
    if total == 0 {
        return Vec::new();
    }
    let count = ((total + interval - 1) / interval) as usize;
    let count = count.min(MAX_WINDOWS);
    let mut windows = Vec::with_capacity(count);
    for index in 0..count {
        let start = index as u64 * interval;
        let end = (start + interval).min(total);
        let text = cues
            .iter()
            .filter(|cue| cue.end_s > start as f64 && cue.start_s < end as f64)
            .map(|cue| cue.text.trim())
            .filter(|text| !text.is_empty())
            .collect::<Vec<_>>()
            .join(" ");
        windows.push(KeywordWindow {
            start_s: start,
            end_s: end,
            text,
        });
    }
    windows
}

/// Prompt for one batch. `interval_s` is only used in the explanation; the
/// concrete window bounds are already in the user message. When `focus` is
/// non-empty the model also fills `keywords_by_focus`, keyed by the exact
/// focus strings the caller supplied.
pub fn keyword_prompt(
    title: &str,
    interval_s: u64,
    windows: &[KeywordWindow],
    focus: &[String],
) -> (String, String) {
    let focus_rules = if focus.is_empty() {
        String::new()
    } else {
        format!(
            "\n用户关注点：{}\n\
             每个窗口除了 keywords，还要给 keywords_by_focus：键必须与上面的关注点原文完全一致，\
             值只放该关注点相关的关键词；没有就给空数组。keywords 是所有关注点关键词的并集。\n",
            focus.join("、")
        )
    };
    let schema = if focus.is_empty() {
        format!(
            "{{\"segments\": [{{\"start_s\": 0, \"end_s\": {interval_s}, \"keywords\": [\"关键词1\", \"关键词2\"]}}]}}"
        )
    } else {
        let keys = focus
            .iter()
            .map(|name| format!("{}: [\"关键词\"]", json_string(name)))
            .collect::<Vec<_>>()
            .join(", ");
        format!(
            "{{\"segments\": [{{\"start_s\": 0, \"end_s\": {interval_s}, \"keywords\": [\"关键词1\", \"关键词2\"], \"keywords_by_focus\": {{{keys}}}}}]}}"
        )
    };
    let system = format!(
        "你是视频关键词提取器。给定视频标题和按 {interval_s} 秒切分的字幕窗口，为每个窗口提取尽可能多的中文关键词。\n\
         规则：\n\
         - 关键词要具体：人物、地点、组织、产品、作品、事件、概念、动作、数字、专有名词。\n\
         - 不要「视频」「内容」「这个」「然后」「但是」等泛词；不要重复；不要解释。\n\
         - 每个窗口尽量给 12–25 个；可以给出同义、上位/下位、人物/地点/动作/主题，但不要编造字幕里没有的具体事实。\n\
         - 中英文专有名词原样保留。没有内容的窗口给空数组。\n\
         {focus_rules}\
         - 只输出 JSON 对象，不要 Markdown、不要代码块。格式：\n\
         {schema}\n\
         - 窗口数量、顺序、start_s/end_s 必须与输入一致。"
    );
    let mut user = format!("视频标题：{}\n窗口：\n", title.trim());
    for window in windows {
        user.push_str(&format!(
            "[{}–{}] {}\n",
            window.start_s,
            window.end_s,
            clip_text(&window.text, 600)
        ));
    }
    (system, user)
}

fn json_string(text: &str) -> String {
    serde_json::to_string(text).unwrap_or_else(|_| "\"\"".to_string())
}

/// Parse the model answer and return exactly one segment per input window.
/// Order is the primary key (the prompt asks for the same order); timestamps
/// are a fallback when the model returns a different row count.
pub fn parse_response(
    content: &str,
    windows: &[KeywordWindow],
    include_text: bool,
    focus: &[String],
) -> anyhow::Result<Vec<KeywordSegment>> {
    let value = parse_json(content)
        .ok_or_else(|| anyhow::anyhow!("模型没有返回可解析的 JSON"))?;
    let items = value
        .get("segments")
        .and_then(Value::as_array)
        .or_else(|| value.as_array())
        .ok_or_else(|| anyhow::anyhow!("模型返回的 JSON 不是数组"))?;

    let focus_template = (!focus.is_empty()).then(|| {
        focus
            .iter()
            .map(|name| (name.clone(), Vec::new()))
            .collect::<BTreeMap<_, _>>()
    });
    let mut segments: Vec<KeywordSegment> = windows
        .iter()
        .map(|window| KeywordSegment {
            start_s: window.start_s,
            end_s: window.end_s,
            keywords: Vec::new(),
            keywords_by_focus: focus_template.clone(),
            text: include_text.then(|| window.text.clone()),
        })
        .collect();

    let by_order = items.len() == windows.len();
    for (index, item) in items.iter().enumerate() {
        let target = if by_order {
            index
        } else {
            let start = item.get("start_s").and_then(Value::as_u64);
            match start.and_then(|start| {
                windows
                    .iter()
                    .position(|window| window.start_s == start)
            }) {
                Some(position) => position,
                None => continue,
            }
        };
        if target >= segments.len() {
            continue;
        }
        if let Some(map) = item.get("keywords_by_focus").and_then(Value::as_object) {
            if let Some(target_map) = segments[target].keywords_by_focus.as_mut() {
                for name in focus {
                    if let Some(value) = map.get(name) {
                        target_map.insert(name.clone(), clean_keywords(value));
                    }
                }
            }
        }
        let mut keywords = item
            .get("keywords")
            .map(clean_keywords)
            .unwrap_or_default();
        if !focus.is_empty() {
            if let Some(map) = segments[target].keywords_by_focus.as_ref() {
                for list in map.values() {
                    for keyword in list {
                        if !keywords.iter().any(|existing| existing == keyword) {
                            keywords.push(keyword.clone());
                        }
                    }
                }
            }
            if focus.len() == 1 {
                if let Some(map) = segments[target].keywords_by_focus.as_mut() {
                    let empty = map
                        .get(&focus[0])
                        .map(|list| list.is_empty())
                        .unwrap_or(false);
                    if empty {
                        map.insert(focus[0].clone(), keywords.clone());
                    }
                }
            }
        }
        if !keywords.is_empty() {
            segments[target].keywords = keywords;
        }
    }
    Ok(segments)
}

fn parse_json(content: &str) -> Option<Value> {
    let text = content.trim();
    let text = text
        .strip_prefix("```json")
        .or_else(|| text.strip_prefix("```"))
        .unwrap_or(text)
        .trim();
    let text = text.strip_suffix("```").unwrap_or(text).trim();
    let start = text.find('[').or_else(|| text.find('{'))?;
    let end = text.rfind(']').or_else(|| text.rfind('}'))?;
    if end <= start {
        return None;
    }
    serde_json::from_str(&text[start..=end]).ok()
}

fn clean_keywords(value: &Value) -> Vec<String> {
    let mut out = Vec::new();
    match value {
        Value::Array(items) => {
            for item in items {
                if let Some(text) = item.as_str() {
                    push_keyword(&mut out, text);
                }
                if out.len() >= MAX_KEYWORDS {
                    break;
                }
            }
        }
        Value::String(text) => {
            for part in text.split(&['、', '，', ',', ';', '；'][..]) {
                push_keyword(&mut out, part);
                if out.len() >= MAX_KEYWORDS {
                    break;
                }
            }
        }
        _ => {}
    }
    out
}

fn push_keyword(out: &mut Vec<String>, raw: &str) {
    if out.len() >= MAX_KEYWORDS {
        return;
    }
    let text = raw
        .trim()
        .trim_start_matches(&['#', '＃', '-', '*', '·'][..])
        .trim();
    if text.is_empty() || text.chars().count() > MAX_KEYWORD_CHARS {
        return;
    }
    if !text.chars().any(|ch| ch.is_alphanumeric()) {
        return;
    }
    if !out.iter().any(|existing| existing == text) {
        out.push(text.to_string());
    }
}

fn clip_text(text: &str, max: usize) -> String {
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
