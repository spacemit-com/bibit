//! BIT-CLI-01 / BIT-CLI-05 的 crate 外回归：终端能力判定、三态编码与状态行擦除。
//!
//! `src/runtime/cli_style.rs` 里的用例在模块内部，改实现时可以把断言一起改绿。这里从
//! crate 外再钉一遍公开行为，让「降级顺序」和「三态可读性」这两条规格有外部锚点。

use app_lib::runtime::cli_style::{
    display_width, truncate_to_width, Status, StatusLine, TerminalEnvironment, TerminalStyle,
    TtyProfile,
};

fn environment<'a>(
    terminal: bool,
    no_color: Option<&'a str>,
    term: Option<&'a str>,
) -> TerminalEnvironment<'a> {
    TerminalEnvironment {
        stderr_is_terminal: terminal,
        no_color,
        term,
        color_term: None,
        locale: Some("C.UTF-8"),
        width: None,
    }
}

#[test]
fn no_color_beats_a_colour_capable_terminal() {
    let profile = TtyProfile::resolve(&environment(true, Some("1"), Some("xterm-256color")));
    assert!(profile.terminal);
    assert!(!profile.color, "NO_COLOR 已设置时不得上色");
    assert!(!profile.truecolor);
}

#[test]
fn a_pipe_or_a_dumb_terminal_loses_colour_and_the_status_line() {
    let piped = TtyProfile::resolve(&environment(false, None, Some("xterm-256color")));
    assert!(!piped.terminal && !piped.color);

    let dumb = TtyProfile::resolve(&environment(true, None, Some("dumb")));
    assert!(dumb.terminal, "仍是终端，状态行还画得出来");
    assert!(!dumb.color, "dumb 终端不上色");
}

#[test]
fn truecolor_needs_the_terminal_to_say_so() {
    let profile = TtyProfile::resolve(&environment(true, None, Some("xterm-256color")));
    assert!(profile.color && !profile.truecolor, "没声明就退到 16 色");

    let mut colourful = environment(true, None, Some("xterm-256color"));
    colourful.color_term = Some("24bit");
    assert!(TtyProfile::resolve(&colourful).truecolor);
}

#[test]
fn the_three_states_stay_readable_without_colour() {
    let plain = TerminalStyle::new(TtyProfile::resolve(&environment(
        true,
        Some("1"),
        Some("xterm-256color"),
    )));
    let painted = plain.state(Status::Success, "已完成");
    assert_eq!(painted, "✓ 已完成");
    assert!(!painted.contains('\u{1b}'), "无颜色时不得出现 ANSI");

    let mut colourful = environment(true, None, Some("xterm-256color"));
    colourful.color_term = Some("truecolor");
    let style = TerminalStyle::new(TtyProfile::resolve(&colourful));
    assert!(style
        .state(Status::Success, "已完成")
        .contains("38;2;46;160;67"));
    assert!(style
        .state(Status::Warning, "需要注意")
        .contains("38;2;210;153;34"));
    assert!(style
        .state(Status::Failure, "执行失败")
        .contains("38;2;209;60;60"));
}

#[test]
fn the_status_line_is_erased_before_it_is_replaced_and_when_cleared() {
    let style = TerminalStyle::new(TtyProfile::resolve(&environment(
        true,
        Some("1"),
        Some("xterm-256color"),
    )));
    let mut line = StatusLine::new(style);
    let mut sink = Vec::new();

    line.show("正在思考", &mut sink).unwrap();
    assert!(line.is_visible());
    assert!(String::from_utf8_lossy(&sink).contains("正在思考"));

    sink.clear();
    line.show("正在执行 第 1 步：sleep（0 秒）", &mut sink)
        .unwrap();
    let repaint = String::from_utf8(sink).unwrap();
    let erase = format!("\r{}\r", " ".repeat(display_width("· 正在思考")));
    assert!(
        repaint.starts_with(&erase),
        "重画前必须先擦掉上一行，实际 {repaint:?}"
    );

    let mut sink = Vec::new();
    line.clear(&mut sink).unwrap();
    assert!(!line.is_visible());
    assert!(String::from_utf8(sink).unwrap().starts_with('\r'));
}

#[test]
fn a_passive_sink_gets_no_status_line_at_all() {
    let style = TerminalStyle::new(TtyProfile::resolve(&environment(false, None, None)));
    let mut line = StatusLine::new(style);
    let mut sink = Vec::new();
    line.show("正在思考", &mut sink).unwrap();
    assert!(!line.is_visible());
    assert!(sink.is_empty(), "非终端下不画瞬时状态行");
}

#[test]
fn wide_characters_count_as_two_columns_when_truncating() {
    assert_eq!(display_width("第 1 步"), 7);
    let truncated = truncate_to_width("正在思考中", 6, "…");
    assert!(display_width(&truncated) <= 6, "截断后不得超过预算");
    assert!(truncated.ends_with('…'));
}
