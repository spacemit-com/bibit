//! BIT-CLI-04 的 crate 外回归：结构化诊断报告、项目目录树与下一步推荐命令。
//!
//! `src/runtime/cli_style.rs` 与 `src/runtime/cli_doctor.rs` 里的用例在模块内部，
//! 改实现时可以把断言一起改绿。这里从 crate 外再钉一遍公开行为，让「含中文的边框
//! 按显示宽度对齐」「窄终端退化成缩进列表」「推荐命令保持纯文本」这三条验收标准
//! 有外部锚点——改宽度算法、去掉退化分支、给命令上色都会让其中一条失败。

use app_lib::runtime::cli_style::{
    display_width, DiagnosticReport, NextStep, ReportDetail, ReportRow, TerminalStyle, TreeEntry,
    TtyProfile,
};

fn style(width: usize, unicode: bool, color: bool) -> TerminalStyle {
    TerminalStyle::new(TtyProfile {
        terminal: true,
        color,
        truecolor: color,
        unicode,
        width,
    })
}

fn report() -> DiagnosticReport {
    DiagnosticReport::new(
        "环境诊断",
        vec![
            ReportRow::new("平台", "riscv64 / Bianbu"),
            ReportRow::with_details(
                "运行时",
                "已连接（control_ready）",
                vec![
                    ReportDetail::new("控制面", "正常"),
                    ReportDetail::new("Agent", "正常"),
                ],
            ),
            ReportRow::new("模型", "未配置"),
            ReportRow::new("工作区", "/home/bianbu/.local/share/BiBit/runtime/hermes"),
        ],
    )
}

fn tree() -> TreeEntry {
    TreeEntry::with_children(
        "hermes/",
        vec![
            TreeEntry::with_children("notes/", vec![TreeEntry::new("todo.md")]),
            TreeEntry::new("session.json"),
        ],
    )
}

#[test]
fn an_eighty_column_frame_lines_up_with_chinese_labels_and_values() {
    let rendered = style(80, true, false).report(&report());
    let lines = rendered.lines().collect::<Vec<_>>();

    assert!(lines.len() >= 6, "标题 + 正文 + 底边：\n{rendered}");
    for line in &lines {
        assert_eq!(
            display_width(line),
            80,
            "含中文的行必须和边框同宽：{line:?}"
        );
    }
    assert!(lines[0].starts_with('╭') && lines[0].ends_with('╮'), "{rendered}");
    assert!(lines[lines.len() - 1].starts_with('╰'), "{rendered}");
}

#[test]
fn details_are_indented_under_their_own_row() {
    let rendered = style(80, true, false).report(&report());
    let lines = rendered.lines().collect::<Vec<_>>();
    let top = lines.iter().position(|line| line.contains("运行时")).unwrap();
    let detail = lines.iter().position(|line| line.contains("控制面")).unwrap();

    assert_eq!(detail, top + 1, "明细紧跟所属行：\n{rendered}");
    assert!(lines[detail].starts_with("│   · 控制面"), "{:?}", lines[detail]);
}

#[test]
fn a_narrow_terminal_falls_back_to_a_readable_indented_list() {
    let rendered = style(24, true, false).report(&report());
    assert!(!rendered.contains('╭'), "窄终端不该画框：\n{rendered}");
    assert!(rendered.contains("环境诊断"), "{rendered}");
    assert!(rendered.contains("控制面"), "层级信息不能丢：\n{rendered}");
    for line in rendered.lines().skip(1) {
        assert!(display_width(line) <= 24, "{line:?}");
        assert!(line.starts_with("  "), "退化为缩进列表：{line:?}");
    }
}

#[test]
fn an_ascii_terminal_gets_no_unicode_frame_characters() {
    let rendered = style(80, false, false).report(&report());
    assert!(rendered.starts_with("+- 环境诊断"), "{rendered}");
    assert!(
        !rendered.contains('╭') && !rendered.contains('│') && !rendered.contains('·'),
        "ASCII 降级不得残留 Unicode 框线：\n{rendered}"
    );
    for line in rendered.lines() {
        assert_eq!(display_width(line), 80, "{line:?}");
    }
}

#[test]
fn the_tree_uses_branches_trunks_and_a_trailing_leaf() {
    assert_eq!(
        style(80, true, false).tree(&tree()),
        "hermes/\n├── notes/\n│   └── todo.md\n└── session.json"
    );
    assert_eq!(
        style(80, false, false).tree(&tree()),
        "hermes/\n|-- notes/\n|   `-- todo.md\n`-- session.json"
    );
}

#[test]
fn recommended_commands_are_plain_text_even_on_a_colour_capable_terminal() {
    let rendered = style(80, true, true).next_steps(&[
        NextStep::described("bibit \"帮我配置一个本地模型\"", "先完成模型配置"),
        NextStep::new("bibit --doctor"),
    ]);

    assert!(rendered.contains("推荐下一步："), "{rendered:?}");
    for line in rendered.lines().filter(|line| line.trim_start().starts_with("bibit")) {
        assert!(!line.contains('\u{1b}'), "推荐命令不得带 ANSI：{line:?}");
        assert!(
            line.trim_start().starts_with("bibit "),
            "命令本体不能被改写：{line:?}"
        );
    }
    assert!(rendered.contains("\n  bibit \"帮我配置一个本地模型\"\n"), "{rendered:?}");
}

#[test]
fn a_narrow_terminal_keeps_recommended_commands_whole() {
    // 报告可以裁，命令不能裁：用户要把它整行复制进 shell。
    let rendered = style(24, true, true).next_steps(&[NextStep::new(
        "systemctl --user status bianbu-agent-runtime",
    )]);
    let command = rendered
        .lines()
        .find(|line| line.trim_start().starts_with("systemctl"))
        .expect("命令必须存在");
    assert_eq!(command.trim(), "systemctl --user status bianbu-agent-runtime");
}

#[test]
fn a_very_narrow_terminal_truncates_instead_of_overflowing() {
    let rendered = style(20, true, false).report(&report());
    for line in rendered.lines() {
        assert!(
            display_width(line) <= 20,
            "最窄终端也不能写出界：{line:?}"
        );
    }
}
