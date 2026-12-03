//! BIT-CLI-01/03 的 crate 外回归：回答正文与推理正文的流向。
//!
//! `src/runtime/cli.rs` 里的用例在模块内部，改实现时可以把断言一起改绿。这里从 crate 外
//! 再钉一遍公开行为：`bibit "..." | cat` 的 stdout 只能是回答，推理（ReasoningDelta）
//! 不得混进去。

use app_lib::runtime::cli::CliRenderer;
use app_lib::runtime::cli_style::{TerminalStyle, TtyProfile};
use app_lib::runtime::RuntimeEvent;

fn renderer() -> CliRenderer {
    CliRenderer::new(TerminalStyle::new(TtyProfile::plain()))
}

#[test]
fn reasoning_deltas_stay_out_of_the_answer_stream() {
    let mut renderer = renderer();
    let mut output = Vec::new();
    let mut error = Vec::new();

    renderer
        .render(
            &RuntimeEvent::ReasoningDelta {
                message_id: "assistant-1".into(),
                delta: "The user asks: 介绍一下你自己".into(),
            },
            &mut output,
            &mut error,
        )
        .unwrap();
    renderer
        .render(
            &RuntimeEvent::TextDelta {
                message_id: "assistant-1".into(),
                delta: "我是 Bibit。".into(),
            },
            &mut output,
            &mut error,
        )
        .unwrap();

    let stdout = String::from_utf8(output).unwrap();
    assert_eq!(stdout, "我是 Bibit。", "stdout 只能有回答正文");
    assert!(
        !stdout.contains("The user asks"),
        "推理不得进入 stdout：{stdout}"
    );
}

#[test]
fn the_answer_stream_is_plain_text_without_terminal_sequences() {
    let mut renderer = renderer();
    let mut output = Vec::new();
    let mut error = Vec::new();

    renderer
        .render(
            &RuntimeEvent::TextDelta {
                message_id: "assistant-1".into(),
                delta: "答案".into(),
            },
            &mut output,
            &mut error,
        )
        .unwrap();
    renderer
        .render(
            &RuntimeEvent::RunCompleted {
                stop_reason: Some("end_turn".into()),
            },
            &mut output,
            &mut error,
        )
        .unwrap();

    let stdout = String::from_utf8(output).unwrap();
    assert_eq!(stdout, "答案\n");
    assert!(!stdout.contains('\u{1b}'), "无终端能力时 stdout 不得有 ANSI");
}
