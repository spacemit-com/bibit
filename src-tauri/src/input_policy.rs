//! 当前产品只提供键盘输入；历史语音偏好和入口不得重新启用录音。

pub(crate) const VOICE_INPUT_ENABLED: bool = false;

pub(crate) fn ensure_voice_input() -> Result<(), String> {
    if VOICE_INPUT_ENABLED {
        Ok(())
    } else {
        Err("当前仅支持键盘输入".to_owned())
    }
}

/// 截图保留自己的窗口生命周期，其余入口统一使用键盘输入。
pub(crate) fn overlay_input_mode(requested: &str) -> &str {
    if requested == "screenshot" {
        "screenshot"
    } else {
        "keyboard"
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recording_cannot_be_enabled_in_keyboard_only_product() {
        assert_eq!(ensure_voice_input(), Err("当前仅支持键盘输入".to_owned()));
    }

    #[test]
    fn legacy_voice_and_unknown_window_modes_open_as_keyboard() {
        for requested in ["voice", "keyboard", "", "listening", "unknown"] {
            assert_eq!(overlay_input_mode(requested), "keyboard", "{requested}");
        }
    }

    #[test]
    fn screenshots_keep_their_existing_window_lifecycle() {
        assert_eq!(overlay_input_mode("screenshot"), "screenshot");
    }
}
