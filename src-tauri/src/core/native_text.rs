//! Native (non-webview) text: tray menu items and popup window titles.
//!
//! The webview owns the resolved language and pushes it here on load and on
//! change (`set_tray_language`). Before that push the labels follow the desktop
//! session's own locale, so an English desktop never sees a Chinese tray menu
//! while the webview boots.

use std::sync::atomic::{AtomicU8, Ordering};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Labels {
    pub toggle_voice_ball: &'static str,
    pub open_main: &'static str,
    pub quit: &'static str,
    pub voice_ball_title: &'static str,
    pub voice_overlay_title: &'static str,
    pub quick_chat_title: &'static str,
}

const ZH_CN: Labels = Labels {
    toggle_voice_ball: "显示/隐藏悬浮球",
    open_main: "打开主窗口",
    quit: "退出 BiBit",
    voice_ball_title: "BiBit 悬浮球",
    voice_overlay_title: "BiBit 输入弹窗",
    quick_chat_title: "BiBit 快速对话",
};

const EN: Labels = Labels {
    toggle_voice_ball: "Show / Hide Floating Ball",
    open_main: "Open Main Window",
    quit: "Quit BiBit",
    voice_ball_title: "BiBit Floating Ball",
    voice_overlay_title: "BiBit Quick Chat",
    quick_chat_title: "BiBit Quick Chat",
};

/// 0 = 界面还没推送语言，按桌面会话判断；1 = 中文；2 = 英文。
const LANGUAGE_UNSET: u8 = 0;
const LANGUAGE_ZH_CN: u8 = 1;
const LANGUAGE_EN: u8 = 2;

static LANGUAGE: AtomicU8 = AtomicU8::new(LANGUAGE_UNSET);

/// Map a BCP-47 tag onto the labels this side can render.
pub fn labels_for(language: &str) -> Labels {
    if language.trim().to_ascii_lowercase().starts_with("zh") {
        ZH_CN
    } else {
        EN
    }
}

pub fn set_language(language: &str) {
    LANGUAGE.store(
        if labels_for(language) == EN {
            LANGUAGE_EN
        } else {
            LANGUAGE_ZH_CN
        },
        Ordering::Relaxed,
    );
}

pub fn current() -> Labels {
    match LANGUAGE.load(Ordering::Relaxed) {
        LANGUAGE_EN => EN,
        LANGUAGE_ZH_CN => ZH_CN,
        // webview 首帧之前（或推送失败）没有语言可依：桌面会话的 locale 就是最接近的答案，
        // 否则英文桌面会先看到一轮中文托盘菜单。
        _ => labels_for(&environment_language()),
    }
}

/// POSIX 的优先级：LC_ALL > LC_MESSAGES > LANG。空值按未设置处理。
fn environment_language() -> String {
    first_non_empty([
        std::env::var("LC_ALL").ok(),
        std::env::var("LC_MESSAGES").ok(),
        std::env::var("LANG").ok(),
    ])
    .unwrap_or_else(|| "en".to_owned())
}

fn first_non_empty(values: [Option<String>; 3]) -> Option<String> {
    values
        .into_iter()
        .flatten()
        .find(|value| !value.trim().is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chinese_tags_keep_chinese_labels() {
        for tag in ["zh", "zh-CN", "zh-TW", " zh_CN "] {
            assert_eq!(labels_for(tag), ZH_CN, "tag={tag} 应走中文");
        }
    }

    #[test]
    fn environment_locale_follows_posix_precedence() {
        let pick = |a: &str, b: &str, c: &str| {
            first_non_empty([Some(a.to_owned()), Some(b.to_owned()), Some(c.to_owned())])
        };
        assert_eq!(
            pick("zh_CN.UTF-8", "en_US.UTF-8", "en_US.UTF-8").as_deref(),
            Some("zh_CN.UTF-8")
        );
        assert_eq!(
            pick("", "  ", "en_US.UTF-8").as_deref(),
            Some("en_US.UTF-8")
        );
        assert_eq!(pick("", "", ""), None);
        assert_eq!(labels_for(&pick("zh_CN.UTF-8", "", "").unwrap()), ZH_CN);
        assert_eq!(labels_for(&pick("C", "", "").unwrap()), EN);
    }

    /// 英文资源里混进中文就是托盘/窗口标题的中英掺杂，这里按字符集卡住。
    #[test]
    fn each_resource_stays_in_its_own_language() {
        let has_han = |value: &str| {
            value
                .chars()
                .any(|c| ('\u{4e00}'..='\u{9fff}').contains(&c))
        };
        for label in [
            ZH_CN.toggle_voice_ball,
            ZH_CN.open_main,
            ZH_CN.quit,
            ZH_CN.voice_ball_title,
            ZH_CN.voice_overlay_title,
            ZH_CN.quick_chat_title,
        ] {
            assert!(has_han(label), "{label} 应为中文");
        }
        for label in [
            EN.toggle_voice_ball,
            EN.open_main,
            EN.quit,
            EN.voice_ball_title,
            EN.voice_overlay_title,
            EN.quick_chat_title,
        ] {
            assert!(!has_han(label), "{label} 不能带中文");
        }
    }

    #[test]
    fn every_other_language_falls_back_to_english() {
        for tag in ["en", "en-US", "", "fr-FR", "ja"] {
            assert_eq!(labels_for(tag), EN, "tag={tag} 应走英文");
        }
    }
}
