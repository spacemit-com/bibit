//! `bibit` CLI 的终端呈现层：状态色、符号与瞬时状态行（BIT-CLI-01 / BIT-CLI-05）。
//!
//! 判定顺序按规格固定：`NO_COLOR` 已设置 → 非终端 → `TERM=dumb` → 无色。
//! 颜色永远不是唯一表达：每个状态都带符号与文字，去掉 ANSI 序列后仍然可读
//! （规格明确要求「非彩色终端提供文本降级」）。

use std::env;
use std::io::{self, IsTerminal, Write};
use std::time::Duration;

/// 规格给出的视觉基线色 `#1a1b26`。
///
/// 它是**深色终端下的默认前景色**，不是强制配色：用户终端主题优先。
/// 因此这里只作为常量保留，供需要自绘的块（诊断报告等）取用，不刷进普通输出。
pub const DARK_BASELINE: Rgb = Rgb {
    r: 0x1a,
    g: 0x1b,
    b: 0x26,
};

const GREEN: Rgb = Rgb {
    r: 0x2e,
    g: 0xa0,
    b: 0x43,
};
const YELLOW: Rgb = Rgb {
    r: 0xd2,
    g: 0x99,
    b: 0x22,
};
const RED: Rgb = Rgb {
    r: 0xd1,
    g: 0x3c,
    b: 0x3c,
};
const MUTED: Rgb = Rgb {
    r: 0x8a,
    g: 0x8f,
    b: 0x98,
};

const DEFAULT_WIDTH: usize = 80;
const MIN_WIDTH: usize = 20;
/// `TerminalStyle::progress` 的前缀「· 」的显示宽度。
const PROGRESS_PREFIX_WIDTH: usize = 2;
/// 画边框所需的**内容列**下限（`│ ` 与 ` │` 各占两列）。低于它就不再画框，
/// 退化成缩进列表——窄终端里画框只会把内容挤成一列一个字。
const MIN_BLOCK_INNER_WIDTH: usize = 24;
/// 有边框块的左右装饰宽度：`│ ` 与 ` │`。
const BLOCK_PADDING_WIDTH: usize = 4;
/// 诊断报告里「标签」与「取值」之间的固定间隔。
const ROW_GAP_WIDTH: usize = 2;
/// 无框（窄终端）诊断报告的整体缩进。
const BLOCK_INDENT: &str = "  ";
/// 目录树下一层在没有后续兄弟节点时使用的空白列宽（与 `trunk` 等宽）。
const BLANK_TRUNK: &str = "    ";
/// 推荐命令的缩进；描述再往里缩两列。
const NEXT_STEP_INDENT: &str = "  ";
const NEXT_STEP_DESCRIPTION_INDENT: &str = "    ";

/// 一次判定针对哪个输出流。
///
/// 状态行与诊断报告各自写在不同流上，终端能力必须分别判定，否则
/// `bibit --doctor | cat` 会拿 stderr 的彩色能力去装饰 stdout 的正文。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum OutputStream {
    Stdout,
    Stderr,
}

impl OutputStream {
    /// 这个流是不是真终端，以及它的列宽（拿不到时为 `None`）。
    fn probe(self) -> (bool, Option<usize>) {
        match self {
            Self::Stdout => (io::stdout().is_terminal(), terminal_width(1)),
            Self::Stderr => (io::stderr().is_terminal(), terminal_width(2)),
        }
    }
}

/// 一位 24 位色值。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Rgb {
    pub r: u8,
    pub g: u8,
    pub b: u8,
}

/// 规格定义的三态：成功 / 警告 / 失败。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Status {
    Success,
    Warning,
    Failure,
}

impl Status {
    /// 默认文案；调用方可以换成更贴切的措辞（例如中断用「已中断」）。
    pub const fn default_label(self) -> &'static str {
        match self {
            Self::Success => "已完成",
            Self::Warning => "需要注意",
            Self::Failure => "执行失败",
        }
    }

    fn color(self) -> Rgb {
        match self {
            Self::Success => GREEN,
            Self::Warning => YELLOW,
            Self::Failure => RED,
        }
    }

    fn basic_code(self) -> u8 {
        match self {
            Self::Success => 32,
            Self::Warning => 33,
            Self::Failure => 31,
        }
    }

    fn glyph(self, unicode: bool) -> &'static str {
        match (self, unicode) {
            (Self::Success, true) => "✓",
            (Self::Success, false) => "+",
            (Self::Failure, true) => "✗",
            (Self::Failure, false) => "x",
            (Self::Warning, _) => "!",
        }
    }
}

/// 终端能力。`terminal` 决定能否使用需要擦除的瞬时状态行，
/// `color` 只决定是否给状态加 ANSI 色。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct TtyProfile {
    pub terminal: bool,
    pub color: bool,
    pub truecolor: bool,
    pub unicode: bool,
    pub width: usize,
}

impl TtyProfile {
    /// 按规格的优先级从已读到的环境推导，便于逐条断言。
    pub fn resolve(environment: &TerminalEnvironment<'_>) -> Self {
        let terminal = environment.stderr_is_terminal;
        let no_color = environment
            .no_color
            .is_some_and(|value| !value.is_empty());
        let dumb = environment
            .term
            .is_some_and(|term| term.eq_ignore_ascii_case("dumb"));
        let color = terminal && !no_color && !dumb;
        Self {
            terminal,
            color,
            truecolor: color && supports_truecolor(environment),
            unicode: supports_unicode(environment.locale),
            width: environment
                .width
                .filter(|width| *width >= MIN_WIDTH)
                .unwrap_or(DEFAULT_WIDTH),
        }
    }

    /// 读取当前进程的终端状态（stderr，因为状态行写在 stderr 上）。
    pub fn detect() -> Self {
        Self::detect_on(OutputStream::Stderr)
    }

    /// 按**指定的输出流**判定终端能力与宽度。
    ///
    /// 需要两个流各自的判定是因为它们可以不一致：`bibit --doctor | cat` 里
    /// stdout 是管道（不能上色、宽度不可知），stderr 仍然是真终端。
    /// 拿 stderr 的能力去装饰 stdout 会在管道里漏出 ANSI 序列（违反 CLI-01）。
    ///
    /// 宽度口径：`resolve` 只在**宽度未知**时回退 80（它对「已知但偏小」的列宽
    /// 另有一条历史夹紧规则，见该函数的用例）；这里一旦真从内核拿到实测列宽，就以
    /// 实测值为准——真终端再窄也是真的，回退 80 会在 15 列的终端里画出撑爆屏幕的框。
    pub fn detect_on(stream: OutputStream) -> Self {
        let no_color = env::var("NO_COLOR").ok();
        let term = env::var("TERM").ok();
        let color_term = env::var("COLORTERM").ok();
        let locale = locale_variable();
        let (is_terminal, width) = stream.probe();
        let mut profile = Self::resolve(&TerminalEnvironment {
            stderr_is_terminal: is_terminal,
            no_color: no_color.as_deref(),
            term: term.as_deref(),
            color_term: color_term.as_deref(),
            locale: locale.as_deref(),
            width,
        });
        // 用实测值覆盖 `resolve` 的宽度判定：窄终端因此正常退化到无框列表。
        if let Some(measured) = width.filter(|columns| *columns > 0) {
            profile.width = measured;
        }
        profile
    }

    /// 无颜色、无瞬时行的降级配置（管道、测试用）。
    pub fn plain() -> Self {
        Self {
            terminal: false,
            color: false,
            truecolor: false,
            unicode: true,
            width: DEFAULT_WIDTH,
        }
    }
}

/// 一次判定所需的全部外部输入；抽出来是为了让规格里的降级顺序可以被逐个断言。
#[derive(Clone, Copy, Debug)]
pub struct TerminalEnvironment<'a> {
    pub stderr_is_terminal: bool,
    pub no_color: Option<&'a str>,
    pub term: Option<&'a str>,
    pub color_term: Option<&'a str>,
    pub locale: Option<&'a str>,
    pub width: Option<usize>,
}

fn supports_truecolor(environment: &TerminalEnvironment<'_>) -> bool {
    let color_term = environment.color_term.unwrap_or_default().to_ascii_lowercase();
    if color_term.contains("truecolor") || color_term.contains("24bit") {
        return true;
    }
    let term = environment.term.unwrap_or_default().to_ascii_lowercase();
    term.contains("truecolor") || term.contains("direct")
}

/// `C` / `POSIX` 之外的 locale 一律按可用 Unicode 处理；
/// 未设置时不作悲观假设（否则中文提示会退化成一堆问号）。
fn supports_unicode(locale: Option<&str>) -> bool {
    match locale {
        None => true,
        Some(locale) => {
            let locale = locale.trim();
            locale.is_empty() || !(locale.eq_ignore_ascii_case("C") || locale.eq_ignore_ascii_case("POSIX"))
        }
    }
}

fn locale_variable() -> Option<String> {
    for name in ["LC_ALL", "LC_CTYPE", "LANG"] {
        if let Ok(value) = env::var(name) {
            if !value.is_empty() {
                return Some(value);
            }
        }
    }
    None
}

/// 按文件描述符读取终端列宽（1 = stdout，2 = stderr）。
#[cfg(unix)]
fn terminal_width(fd: libc::c_int) -> Option<usize> {
    let mut size = libc::winsize {
        ws_row: 0,
        ws_col: 0,
        ws_xpixel: 0,
        ws_ypixel: 0,
    };
    // SAFETY: TIOCGWINSZ 只会把当前窗口尺寸写进我们提供的结构体；
    // fd 由本进程持有，调用失败时返回 -1，不涉及其它内存。
    let result = unsafe { libc::ioctl(fd, libc::TIOCGWINSZ, &mut size) };
    (result == 0 && size.ws_col > 0).then_some(size.ws_col as usize)
}

#[cfg(not(unix))]
fn terminal_width(_fd: i32) -> Option<usize> {
    None
}

/// 把状态渲染成一行文本；颜色只在 `color` 为真时出现。
#[derive(Clone, Copy, Debug)]
pub struct TerminalStyle {
    profile: TtyProfile,
}

impl TerminalStyle {
    pub fn new(profile: TtyProfile) -> Self {
        Self { profile }
    }

    pub fn profile(self) -> TtyProfile {
        self.profile
    }

    fn paint(self, color: Rgb, basic_code: u8, text: &str) -> String {
        if !self.profile.color {
            return text.to_owned();
        }
        if self.profile.truecolor {
            format!(
                "\u{1b}[38;2;{};{};{}m{text}\u{1b}[0m",
                color.r, color.g, color.b
            )
        } else {
            format!("\u{1b}[{basic_code}m{text}\u{1b}[0m")
        }
    }

    /// 三态状态行，例如 `✓ 已完成`。
    pub fn state(self, status: Status, label: &str) -> String {
        let text = format!("{} {label}", status.glyph(self.profile.unicode));
        self.paint(status.color(), status.basic_code(), &text)
    }

    /// 默认文案的三态状态行。
    pub fn status(self, status: Status) -> String {
        self.state(status, status.default_label())
    }

    /// `DiagnosticNotice` 的两级：警告带「需要注意」，信息级保持轻量。
    pub fn notice(self, warning: bool, message: &str) -> String {
        if warning {
            let status = Status::Warning;
            let text = format!("{} {}：{message}", status.glyph(self.profile.unicode), status.default_label());
            self.paint(status.color(), status.basic_code(), &text)
        } else {
            self.progress(message)
        }
    }

    /// 失败状态：颜色之外还必须带上原因，不能只靠颜色区分。
    pub fn failure(self, code: &str, message: &str) -> String {
        let status = Status::Failure;
        let text = format!(
            "{} {} [{code}]：{message}",
            status.glyph(self.profile.unicode),
            status.default_label()
        );
        self.paint(status.color(), status.basic_code(), &text)
    }

    /// 进行中的提示行（无状态语义）。
    pub fn progress(self, text: &str) -> String {
        let text = format!("· {text}");
        self.paint(MUTED, 2, &text)
    }

    /// 弱化文本（次要说明、提示、层级符号）：只在彩色终端上色，其余情况原样返回。
    pub fn muted(self, text: &str) -> String {
        // 与 `progress` 同一个弱化色与基本码（暗色 = 2），避免同一个"次要信息"
        // 在 16 色终端里和真彩终端里长得不一样。
        self.paint(MUTED, 2, text)
    }
}

/// 终端上的一行瞬时状态：写之前先擦掉上一行，正文到来时再擦掉。
///
/// 擦除用「回车 + 等宽空格 + 回车」而不是 `ESC[K`，这样 `NO_COLOR`
/// 终端同样能得到干净的状态行；行宽按显示宽度截断，避免自动换行后 `\r` 擦不干净。
#[derive(Clone, Debug)]
pub struct StatusLine {
    style: TerminalStyle,
    painted_width: usize,
}

impl StatusLine {
    pub fn new(style: TerminalStyle) -> Self {
        Self {
            style,
            painted_width: 0,
        }
    }

    pub fn is_visible(&self) -> bool {
        self.painted_width > 0
    }

    /// 展示（或替换）状态行；非终端下不写任何东西。
    ///
    /// 入参是**未上色**的文案：截断按可见宽度做，上色在截断之后，
    /// 否则 ANSI 序列本身也会被算进宽度，甚至被截断在半个转义序列上。
    pub fn show(&mut self, text: &str, sink: &mut impl Write) -> io::Result<()> {
        if !self.style.profile().terminal {
            return Ok(());
        }
        let width = self.style.profile().width;
        let ellipsis = if self.style.profile().unicode { "…" } else { "..." };
        // 「· 」前缀占两列，再留一列余量避免自动换行后 `\r` 擦不干净。
        let text = truncate_to_width(text, width.saturating_sub(PROGRESS_PREFIX_WIDTH + 1), ellipsis);
        let line = self.style.progress(&text);
        self.erase(sink)?;
        sink.write_all(line.as_bytes())?;
        sink.flush()?;
        self.painted_width = PROGRESS_PREFIX_WIDTH + display_width(&text);
        Ok(())
    }

    /// 擦掉状态行；正文写入或运行结束前调用。
    pub fn clear(&mut self, sink: &mut impl Write) -> io::Result<()> {
        self.erase(sink)?;
        sink.flush()
    }

    fn erase(&mut self, sink: &mut impl Write) -> io::Result<()> {
        if self.painted_width == 0 {
            return Ok(());
        }
        sink.write_all(b"\r")?;
        sink.write_all(" ".repeat(self.painted_width).as_bytes())?;
        sink.write_all(b"\r")?;
        self.painted_width = 0;
        Ok(())
    }
}

/// 显示宽度：中文与全角符号占两列，否则边框和状态行都会错位。
pub fn display_width(text: &str) -> usize {
    text.chars().map(char_width).sum()
}

/// 单个字符的显示宽度。只覆盖常见宽度区间，不做完整的 East Asian Width 表。
pub fn char_width(character: char) -> usize {
    match character as u32 {
        // 组合用附加符号不占位。
        0x0300..=0x036f => 0,
        code_point if is_wide(code_point) => 2,
        _ => 1,
    }
}

fn is_wide(code_point: u32) -> bool {
    matches!(code_point,
        0x1100..=0x115f
        | 0x2e80..=0xa4cf
        | 0xa960..=0xa97f
        | 0xac00..=0xd7a3
        | 0xf900..=0xfaff
        | 0xfe10..=0xfe19
        | 0xfe30..=0xfe6f
        | 0xff00..=0xff60
        | 0xffe0..=0xffe6
        | 0x1f300..=0x1f64f
        | 0x1f900..=0x1f9ff
        | 0x20000..=0x3fffd
    )
}

/// 按显示宽度截断，保证结果不超过 `max` 列。
pub fn truncate_to_width(text: &str, max: usize, ellipsis: &str) -> String {
    if display_width(text) <= max {
        return text.to_owned();
    }
    // 预算连省略号都放不下时，宁可只放省略号的一部分（甚至什么都不放），
    // 也不能超出 `max`：调用方拿返回值去擦行，越界会在终端里留下残影。
    if max == 0 {
        return String::new();
    }
    let ellipsis_width = display_width(ellipsis);
    if ellipsis_width >= max {
        let mut clipped = String::new();
        let mut used = 0;
        for character in ellipsis.chars() {
            let width = char_width(character);
            if used + width > max {
                break;
            }
            clipped.push(character);
            used += width;
        }
        return clipped;
    }
    let budget = max.saturating_sub(ellipsis_width);
    let mut truncated = String::new();
    let mut used = 0;
    for character in text.chars() {
        let width = char_width(character);
        if used + width > budget {
            break;
        }
        truncated.push(character);
        used += width;
    }
    truncated.push_str(ellipsis);
    truncated
}

/// 框线与树形分支的字符集。
///
/// `C` / `POSIX` locale 下退化成 ASCII：Unicode 框线在只认 ASCII 的终端上会变成乱码，
/// 而结构化输出的目的是「可读」，不是「好看」。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct BlockGlyphs {
    top_left: &'static str,
    top_right: &'static str,
    bottom_left: &'static str,
    bottom_right: &'static str,
    horizontal: &'static str,
    vertical: &'static str,
    bullet: &'static str,
    branch: &'static str,
    last_branch: &'static str,
    trunk: &'static str,
}

impl BlockGlyphs {
    const fn resolve(unicode: bool) -> Self {
        if unicode {
            Self {
                top_left: "╭",
                top_right: "╮",
                bottom_left: "╰",
                bottom_right: "╯",
                horizontal: "─",
                vertical: "│",
                bullet: "·",
                branch: "├── ",
                last_branch: "└── ",
                trunk: "│   ",
            }
        } else {
            Self {
                top_left: "+",
                top_right: "+",
                bottom_left: "+",
                bottom_right: "+",
                horizontal: "-",
                vertical: "|",
                bullet: "*",
                branch: "|-- ",
                last_branch: "`-- ",
                trunk: "|   ",
            }
        }
    }

    /// 明细行的左列前缀：两列缩进 + 项目符号 + 一个分隔空格，显示宽度恒为 4。
    fn detail_prefix(self) -> String {
        format!("  {} ", self.bullet)
    }
}

/// 诊断报告的明细行（缩进在所属行下方）。`label` 是明细名称，`value` 是取值。
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ReportDetail {
    pub label: String,
    pub value: String,
}

impl ReportDetail {
    pub fn new(label: impl Into<String>, value: impl Into<String>) -> Self {
        Self {
            label: label.into(),
            value: value.into(),
        }
    }
}

/// 诊断报告的一行：左列标签、右列取值，外加缩进在下方的一组明细。
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ReportRow {
    pub label: String,
    pub value: String,
    pub details: Vec<ReportDetail>,
}

impl ReportRow {
    pub fn new(label: impl Into<String>, value: impl Into<String>) -> Self {
        Self {
            label: label.into(),
            value: value.into(),
            details: Vec::new(),
        }
    }

    pub fn with_details(
        label: impl Into<String>,
        value: impl Into<String>,
        details: Vec<ReportDetail>,
    ) -> Self {
        Self {
            label: label.into(),
            value: value.into(),
            details,
        }
    }
}

/// 结构化诊断报告：标题 + 边框分组 + 缩进层级。
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct DiagnosticReport {
    pub title: String,
    pub rows: Vec<ReportRow>,
}

impl DiagnosticReport {
    pub fn new(title: impl Into<String>, rows: Vec<ReportRow>) -> Self {
        Self {
            title: title.into(),
            rows,
        }
    }
}

/// 项目目录树的一个节点。`name` 按原样显示：目录是否带 `/` 由调用方决定，
/// 渲染器不猜文件系统类型。
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct TreeEntry {
    pub name: String,
    pub children: Vec<TreeEntry>,
}

impl TreeEntry {
    pub fn new(name: impl Into<String>) -> Self {
        Self {
            name: name.into(),
            children: Vec::new(),
        }
    }

    pub fn with_children(name: impl Into<String>, children: Vec<TreeEntry>) -> Self {
        Self {
            name: name.into(),
            children,
        }
    }
}

/// 下一步推荐命令。`command` 永远保持纯文本：它是给用户复制粘贴的，不该带 ANSI 序列。
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct NextStep {
    pub command: String,
    pub description: Option<String>,
}

impl NextStep {
    pub fn new(command: impl Into<String>) -> Self {
        Self {
            command: command.into(),
            description: None,
        }
    }

    pub fn described(command: impl Into<String>, description: impl Into<String>) -> Self {
        Self {
            command: command.into(),
            description: Some(description.into()),
        }
    }
}

/// 工具步骤的进行中状态：步数、名称与已用秒数。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ToolProgress {
    index: usize,
    name: String,
    elapsed_seconds: u64,
    painted_seconds: Option<u64>,
}

impl ToolProgress {
    pub fn new(index: usize, name: impl Into<String>) -> Self {
        Self {
            index,
            name: name.into(),
            elapsed_seconds: 0,
            painted_seconds: None,
        }
    }

    pub fn index(&self) -> usize {
        self.index
    }

    /// 返回需要重画的文案；秒数没变时返回 `None`（避免刷屏）。
    pub fn label(&self) -> String {
        format!(
            "正在执行 第 {} 步：{}（{} 秒）",
            self.index, self.name, self.elapsed_seconds
        )
    }

    /// 更新已用时间；只有整秒变化时才要求重画。
    pub fn advance(&mut self, elapsed: Duration) -> Option<String> {
        self.elapsed_seconds = elapsed.as_secs();
        if self.painted_seconds == Some(self.elapsed_seconds) {
            return None;
        }
        self.painted_seconds = Some(self.elapsed_seconds);
        Some(self.label())
    }
}

/// 按显示宽度`right`补齐的取值列：左列补到统一列宽后再接右列。
///
/// 左列本身超宽时整行一起截断——宁可切标签，也不能让右边框被顶开。
fn fit_row(left: &str, right: &str, content_width: usize, ellipsis: &str) -> String {
    if right.is_empty() {
        return fit_to_width(left, content_width, ellipsis);
    }
    let left_width = display_width(left);
    // 左列与间隔都放得下时，右列才有独立预算；否则整行一起截断。
    if left_width + ROW_GAP_WIDTH < content_width {
        let budget = content_width - left_width - ROW_GAP_WIDTH;
        let value = fit_to_width(right, budget, ellipsis);
        format!("{left}{}{value}", " ".repeat(ROW_GAP_WIDTH))
    } else {
        fit_to_width(
            &format!("{left}{}{right}", " ".repeat(ROW_GAP_WIDTH)),
            content_width,
            ellipsis,
        )
    }
}

/// 按显示宽度补齐到 `width` 列；已经超宽的输入按原样返回。
fn pad_to_width(text: &str, width: usize) -> String {
    let used = display_width(text);
    format!("{text}{}", " ".repeat(width.saturating_sub(used)))
}

/// 截断到 `max` 列；预算连省略号都放不下时返回空串，避免「截断后反而更宽」。
fn fit_to_width(text: &str, max: usize, ellipsis: &str) -> String {
    if display_width(text) <= max {
        return text.to_owned();
    }
    if max <= display_width(ellipsis) {
        return String::new();
    }
    truncate_to_width(text, max, ellipsis)
}

impl TerminalStyle {
    fn glyphs(self) -> BlockGlyphs {
        BlockGlyphs::resolve(self.profile().unicode)
    }

    fn ellipsis(self) -> &'static str {
        if self.profile().unicode {
            "…"
        } else {
            "..."
        }
    }

    /// 结构化诊断报告：宽终端画边框分组，窄终端退化为无框的缩进列表。
    ///
    /// 对齐规则是**所有行共用一个取值列**：顶层行的左列是标签本身，明细行是
    /// 「两列缩进 + 符号 + 空格 + 明细名」。因此明细既体现了层级，取值又和顶层各行对齐。
    /// 列宽按**显示宽度**（East Asian Wide 记两列）计算，中文标签不会把右边框顶歪。
    pub fn report(self, report: &DiagnosticReport) -> String {
        let width = self.profile().width;
        let glyphs = self.glyphs();
        let ellipsis = self.ellipsis();
        let content_width = width.saturating_sub(BLOCK_PADDING_WIDTH);

        // 展开成「左列文本 + 取值」的行序列，明细带两列缩进。
        let detail_prefix = glyphs.detail_prefix();
        let rows = report
            .rows
            .iter()
            .flat_map(|row| {
                let mut lines = vec![(row.label.clone(), row.value.clone())];
                lines.extend(row.details.iter().map(|detail| {
                    (
                        format!("{detail_prefix}{}", detail.label),
                        detail.value.clone(),
                    )
                }));
                lines
            })
            .collect::<Vec<_>>();

        let label_column = rows
            .iter()
            .map(|(label, _)| display_width(label))
            .max()
            .unwrap_or(0);
        let body = rows
            .iter()
            .map(|(label, value)| {
                let left = pad_to_width(label, label_column);
                fit_row(&left, value, content_width, ellipsis)
            })
            .collect::<Vec<_>>();

        // 窄终端里画框会把内容挤成一列一个字，直接退化成缩进列表。
        if content_width < MIN_BLOCK_INNER_WIDTH {
            return self.indented_report(report, &body, ellipsis);
        }

        let mut lines = Vec::with_capacity(body.len() + 2);
        let title = fit_to_width(&report.title, width.saturating_sub(6), ellipsis);
        let dashes = width.saturating_sub(display_width(&title) + 5);
        lines.push(format!(
            "{}{} {title} {}{}",
            self.muted(glyphs.top_left),
            self.muted(glyphs.horizontal),
            self.muted(&glyphs.horizontal.repeat(dashes)),
            self.muted(glyphs.top_right)
        ));
        let vertical = self.muted(glyphs.vertical);
        for line in &body {
            lines.push(format!(
                "{vertical} {} {vertical}",
                pad_to_width(line, content_width)
            ));
        }
        lines.push(format!(
            "{}{}{}",
            self.muted(glyphs.bottom_left),
            self.muted(&glyphs.horizontal.repeat(width.saturating_sub(2))),
            self.muted(glyphs.bottom_right)
        ));
        lines.join("\n")
    }

    /// 窄终端下的诊断报告：无框线，仍保留标题与层级缩进。
    fn indented_report(
        self,
        report: &DiagnosticReport,
        body: &[String],
        ellipsis: &str,
    ) -> String {
        let width = self.profile().width;
        let mut lines = Vec::with_capacity(body.len() + 1);
        if !report.title.is_empty() {
            lines.push(fit_to_width(&report.title, width, ellipsis));
        }
        lines.extend(
            body.iter()
                .map(|line| fit_to_width(&format!("{BLOCK_INDENT}{line}"), width, ellipsis)),
        );
        lines.join("\n")
    }

    /// 项目目录树：Unicode 用 `├── / └── / │  `，ASCII 终端退化为 `|-- / `-- / |  `。
    pub fn tree(self, root: &TreeEntry) -> String {
        let mut lines = vec![fit_to_width(&root.name, self.profile().width, self.ellipsis())];
        self.push_children(root, "", &mut lines);
        lines.join("\n")
    }

    fn push_children(self, parent: &TreeEntry, prefix: &str, lines: &mut Vec<String>) {
        let glyphs = self.glyphs();
        let last = parent.children.len().saturating_sub(1);
        for (index, child) in parent.children.iter().enumerate() {
            let connector = if index == last {
                glyphs.last_branch
            } else {
                glyphs.branch
            };
            let line = format!("{prefix}{connector}{}", child.name);
            lines.push(fit_to_width(&line, self.profile().width, self.ellipsis()));
            let child_prefix = if index == last {
                format!("{prefix}{BLANK_TRUNK}")
            } else {
                format!("{prefix}{}", glyphs.trunk)
            };
            self.push_children(child, &child_prefix, lines);
        }
    }

    /// 下一步推荐命令：命令本体保持纯文本，标题与描述按终端能力弱化。
    ///
    /// 命令外面不加引号或修饰——用户要能直接选中复制到 shell 里执行。
    pub fn next_steps(self, steps: &[NextStep]) -> String {
        if steps.is_empty() {
            return String::new();
        }
        let width = self.profile().width;
        let ellipsis = self.ellipsis();
        let mut lines = vec![self.muted("推荐下一步：")];
        for step in steps {
            // 命令本体**不截断**：窄终端里截出来的是一条跑不通的残句，而这里的
            // 全部价值就是「选中、复制、执行」。放不下时让终端自己折行，
            // 复制仍然拿到完整命令；只有描述才按宽度裁剪。
            lines.push(format!("{NEXT_STEP_INDENT}{}", step.command));
            if let Some(description) = step.description.as_deref() {
                if !description.trim().is_empty() {
                    lines.push(self.muted(&fit_to_width(
                        &format!("{NEXT_STEP_DESCRIPTION_INDENT}{description}"),
                        width,
                        ellipsis,
                    )));
                }
            }
        }
        lines.join("\n")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
    fn no_color_wins_over_a_terminal() {
        let profile = TtyProfile::resolve(&environment(true, Some("1"), Some("xterm-256color")));
        assert!(profile.terminal);
        assert!(!profile.color);
    }

    #[test]
    fn an_empty_no_color_does_not_disable_colour() {
        let profile = TtyProfile::resolve(&environment(true, Some(""), Some("xterm-256color")));
        assert!(profile.color);
    }

    #[test]
    fn a_pipe_and_a_dumb_terminal_lose_colour() {
        assert!(!TtyProfile::resolve(&environment(false, None, Some("xterm-256color"))).color);
        assert!(!TtyProfile::resolve(&environment(true, None, Some("dumb"))).color);
    }

    #[test]
    fn a_narrow_report_falls_back_to_the_default_width() {
        let mut narrow = environment(true, None, Some("xterm"));
        narrow.width = Some(8);
        assert_eq!(TtyProfile::resolve(&narrow).width, DEFAULT_WIDTH);

        narrow.width = Some(120);
        assert_eq!(TtyProfile::resolve(&narrow).width, 120);
    }

    #[test]
    fn truecolor_is_only_claimed_when_the_terminal_advertises_it() {
        let mut plain = environment(true, None, Some("xterm-256color"));
        plain.color_term = Some("truecolor");
        assert!(TtyProfile::resolve(&plain).truecolor);

        let mut basic = environment(true, None, Some("xterm-256color"));
        basic.color_term = Some("");
        assert!(basic.stderr_is_terminal);
        assert!(!TtyProfile::resolve(&basic).truecolor);
    }

    #[test]
    fn a_c_locale_falls_back_to_ascii_glyphs() {
        let mut locale = environment(true, None, Some("xterm"));
        locale.locale = Some("C");
        assert!(!TtyProfile::resolve(&locale).unicode);

        locale.locale = Some("zh_CN.UTF-8");
        assert!(TtyProfile::resolve(&locale).unicode);
    }

    #[test]
    fn states_keep_their_text_when_colour_is_dropped() {
        let style = TerminalStyle::new(TtyProfile::plain());

        assert_eq!(style.status(Status::Success), "✓ 已完成");
        assert_eq!(style.status(Status::Warning), "! 需要注意");
        assert_eq!(style.status(Status::Failure), "✗ 执行失败");
        assert_eq!(style.state(Status::Failure, "已中断"), "✗ 已中断");
        assert_eq!(style.notice(true, "未配置模型"), "! 需要注意：未配置模型");
        assert_eq!(style.notice(false, "已连接"), "· 已连接");
    }

    #[test]
    fn colours_distinguish_the_three_states_without_changing_the_text() {
        let style = TerminalStyle::new(TtyProfile {
            terminal: true,
            color: true,
            truecolor: true,
            unicode: true,
            width: 80,
        });

        let success = style.status(Status::Success);
        let warning = style.status(Status::Warning);
        let failure = style.status(Status::Failure);

        assert_eq!(success, "\u{1b}[38;2;46;160;67m✓ 已完成\u{1b}[0m");
        assert_eq!(warning, "\u{1b}[38;2;210;153;34m! 需要注意\u{1b}[0m");
        assert_eq!(failure, "\u{1b}[38;2;209;60;60m✗ 执行失败\u{1b}[0m");
        assert_ne!(success, warning);
        assert_ne!(warning, failure);
    }

    #[test]
    fn a_terminal_without_truecolor_uses_basic_codes() {
        let style = TerminalStyle::new(TtyProfile {
            terminal: true,
            color: true,
            truecolor: false,
            unicode: true,
            width: 80,
        });

        assert_eq!(style.status(Status::Failure), "\u{1b}[31m✗ 执行失败\u{1b}[0m");
    }

    #[test]
    fn a_status_line_is_erased_before_the_next_one_and_when_cleared() {
        let style = TerminalStyle::new(TtyProfile {
            terminal: true,
            color: false,
            truecolor: false,
            unicode: true,
            width: 40,
        });
        let mut line = StatusLine::new(style);
        let mut sink = Vec::new();
        let first = "· 正在思考";
        let second = "· 正在执行 第 1 步";
        let erase = |painted: &str| format!("\r{}\r", " ".repeat(display_width(painted)));

        line.show("正在思考", &mut sink).unwrap();
        assert_eq!(String::from_utf8(sink.clone()).unwrap(), first);

        line.show("正在执行 第 1 步", &mut sink).unwrap();
        assert_eq!(
            String::from_utf8(sink.clone()).unwrap(),
            format!("{first}{}{second}", erase(first))
        );

        sink.clear();
        line.clear(&mut sink).unwrap();
        assert_eq!(String::from_utf8(sink).unwrap(), erase(second));
        assert!(!line.is_visible());
    }

    #[test]
    fn a_status_line_is_silent_off_terminal_and_truncates_on_it() {
        let mut sink = Vec::new();
        StatusLine::new(TerminalStyle::new(TtyProfile::plain()))
            .show("正在思考", &mut sink)
            .unwrap();
        assert!(sink.is_empty());

        let style = TerminalStyle::new(TtyProfile {
            terminal: true,
            color: false,
            truecolor: false,
            unicode: true,
            width: 20,
        });
        let mut line = StatusLine::new(style);
        line.show("正在执行 第 1 步：一个非常长的工具名称", &mut sink)
            .unwrap();
        let painted = String::from_utf8(sink.clone()).unwrap();
        assert!(painted.ends_with('…'), "{painted}");
        assert!(display_width(&painted) <= 19, "{painted}");
    }

    #[test]
    fn a_coloured_status_line_is_truncated_by_visible_width() {
        let style = TerminalStyle::new(TtyProfile {
            terminal: true,
            color: true,
            truecolor: true,
            unicode: true,
            width: 20,
        });
        let mut line = StatusLine::new(style);
        let mut sink = Vec::new();

        line.show("正在执行 第 1 步：一个非常长的工具名称", &mut sink)
            .unwrap();

        let painted = String::from_utf8(sink).unwrap();
        assert!(
            painted.starts_with("\u{1b}[38;2;138;143;152m· "),
            "{painted:?}"
        );
        assert!(painted.ends_with("\u{1b}[0m"), "{painted:?}");
        let visible = strip_ansi(&painted);
        assert!(visible.ends_with('…'), "{visible:?}");
        assert!(display_width(&visible) <= 19, "{visible:?}");
    }

    fn strip_ansi(text: &str) -> String {
        let mut stripped = String::new();
        let mut in_escape = false;
        for character in text.chars() {
            if in_escape {
                in_escape = character != 'm';
                continue;
            }
            if character == '\u{1b}' {
                in_escape = true;
                continue;
            }
            stripped.push(character);
        }
        stripped
    }

    fn report_style(width: usize) -> TerminalStyle {
        TerminalStyle::new(TtyProfile {
            terminal: true,
            color: false,
            truecolor: false,
            unicode: true,
            width,
        })
    }

    fn sample_report() -> DiagnosticReport {
        DiagnosticReport::new(
            "环境诊断",
            vec![
                ReportRow::new("平台", "riscv64 / Bianbu"),
                ReportRow::with_details(
                    "运行时",
                    "已连接",
                    vec![
                        ReportDetail::new("控制面", "正常"),
                        ReportDetail::new("Agent", "正常"),
                    ],
                ),
                ReportRow::new("模型", "未配置"),
            ],
        )
    }

    #[test]
    fn a_report_frame_lines_up_on_a_terminal_with_wide_characters() {
        let width = 80;
        let report = report_style(width).report(&sample_report());
        let lines = report.lines().collect::<Vec<_>>();

        assert!(lines[0].starts_with('╭') && lines[0].ends_with('╮'), "{report}");
        assert!(lines[0].contains("环境诊断"), "{report}");
        let last = lines[lines.len() - 1];
        assert!(last.starts_with('╰') && last.ends_with('╯'), "{report}");

        for line in &lines {
            assert_eq!(
                display_width(line),
                width,
                "含中文的一行必须与边框同宽：{line:?}"
            );
        }
        assert!(
            lines.iter().all(|line| line.starts_with('│') || line.starts_with('╭') || line.starts_with('╰')),
            "每行都要有左边框：\n{report}"
        );
    }

    #[test]
    fn report_details_indent_two_columns_under_their_row() {
        let report = report_style(80).report(&sample_report());
        let detail = report
            .lines()
            .find(|line| line.contains("控制面"))
            .expect("明细行必须出现");
        // 「│ 」两列边框 + 两列缩进 + 「· 」
        assert!(detail.starts_with("│   · 控制面"), "{detail:?}");
    }

    #[test]
    fn a_narrow_report_drops_the_frame_instead_of_squeezing_it() {
        let report = report_style(24).report(&sample_report());
        assert!(!report.contains('╭'), "{report}");
        assert!(report.contains("环境诊断"), "{report}");
        assert!(report.contains("控制面"), "窄终端仍要能读出层级：\n{report}");
        let lines = report.lines().collect::<Vec<_>>();
        assert_eq!(lines[0], "环境诊断", "标题不带缩进：{report}");
        for line in &lines[1..] {
            assert!(display_width(line) <= 24, "{line:?}");
            assert!(line.starts_with("  "), "正文退化成缩进列表：{line:?}");
        }
    }

    #[test]
    fn an_ascii_terminal_uses_ascii_frame_glyphs() {
        let style = TerminalStyle::new(TtyProfile {
            terminal: true,
            color: false,
            truecolor: false,
            unicode: false,
            width: 80,
        });
        let report = style.report(&sample_report());
        assert!(report.starts_with("+- 环境诊断"), "{report}");
        assert!(report.contains("|   * 控制面"), "{report}");
        assert!(!report.contains('╭') && !report.contains('│'), "{report}");
    }

    #[test]
    fn a_tree_connects_children_with_branches_and_a_trunk() {
        let tree = TreeEntry::with_children(
            "hermes/",
            vec![
                TreeEntry::with_children("notes/", vec![TreeEntry::new("todo.md")]),
                TreeEntry::new("session.json"),
            ],
        );
        let rendered = report_style(80).tree(&tree);
        assert_eq!(
            rendered,
            "hermes/\n├── notes/\n│   └── todo.md\n└── session.json"
        );
    }

    #[test]
    fn recommended_commands_stay_plain_text_for_copying() {
        let colourful = TerminalStyle::new(TtyProfile {
            terminal: true,
            color: true,
            truecolor: true,
            unicode: true,
            width: 80,
        });
        let rendered = colourful.next_steps(&[
            NextStep::described("bibit \"你好\"", "环境就绪"),
            NextStep::new("bibit --doctor"),
        ]);

        assert!(rendered.contains("推荐下一步："), "{rendered:?}");
        assert!(
            rendered.contains("\n  bibit \"你好\"\n"),
            "命令本体必须能被原样选中：{rendered:?}"
        );
        let command_lines = rendered
            .lines()
            .filter(|line| line.trim_start().starts_with("bibit"));
        assert!(command_lines.clone().count() >= 2, "{rendered:?}");
        for line in command_lines {
            assert!(!line.contains('\u{1b}'), "推荐命令不得带 ANSI：{line:?}");
        }
    }

    #[test]
    fn a_narrow_terminal_still_prints_the_whole_command() {
        // 命令是要被选中复制执行的，截断只会得到一条跑不通的残句。
        let rendered = report_style(24).next_steps(&[NextStep::new(
            "systemctl --user status bianbu-agent-runtime",
        )]);
        assert!(
            rendered.contains("systemctl --user status bianbu-agent-runtime"),
            "命令本体不得被宽度裁掉：{rendered:?}"
        );
    }

    #[test]
    fn truncation_never_exceeds_the_budget_even_when_the_ellipsis_does_not_fit() {
        // 极窄终端下 max 可能小于省略号宽度，甚至为 0——返回值仍不得超过 max 列，
        // 否则调用方按返回值擦行会在终端里留下残影。
        assert_eq!(truncate_to_width("正在思考中", 0, "…"), "");
        assert_eq!(display_width(&truncate_to_width("正在思考中", 1, "…")), 1);
        assert_eq!(display_width(&truncate_to_width("正在思考中", 2, "...")), 2);
    }

    #[test]
    fn no_recommendations_render_as_nothing_at_all() {
        assert_eq!(report_style(80).next_steps(&[]), "");
    }

    #[test]
    fn wide_characters_count_as_two_columns() {
        assert_eq!(display_width("中文abc"), 7);
        assert_eq!(truncate_to_width("中文abc", 5, "…"), "中文…");
        assert_eq!(truncate_to_width("abc", 5, "…"), "abc");
    }

    #[test]
    fn tool_progress_only_repaints_when_the_second_changes() {
        let mut progress = ToolProgress::new(2, "read_file");

        assert_eq!(
            progress.advance(Duration::from_millis(200)).as_deref(),
            Some("正在执行 第 2 步：read_file（0 秒）")
        );
        assert_eq!(progress.advance(Duration::from_millis(900)), None);
        assert_eq!(
            progress.advance(Duration::from_millis(2400)).as_deref(),
            Some("正在执行 第 2 步：read_file（2 秒）")
        );
    }
}
