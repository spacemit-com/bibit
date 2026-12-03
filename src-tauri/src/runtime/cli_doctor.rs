//! `bibit --doctor` 的结构化诊断：环境诊断报告、项目目录树、下一步推荐命令（BIT-CLI-04）。
//!
//! 数据来源是 **CLI 自己采集**，不是 Runtime 的专用事件：Runtime 目前只提供
//! `GET /runtime/status` 与 `GET /agents` 这类读接口，没有「结构化诊断报告」的 wire
//! 格式（`docs/spec-design/11-CLI.md` 的风险 #2 已记录这一点）。因此这里的每一行都能
//! 追到一个明确的本地数据源；渲染层（`cli_style`）不认识 Runtime，只认识结构。
//!
//! 这个命令**不启动 Runtime、不占控制权**：诊断要能在 GUI 正运行时跑，也要能在
//! Runtime 已经挂掉时跑——那正是最需要诊断的时候。因此它只做只读探测，不取
//! `ControllerLease`。

use crate::runtime::bianbu_http::BianbuHttpDriver;
use crate::runtime::cli_style::{
    DiagnosticReport, NextStep, ReportDetail, ReportRow, TerminalStyle, TreeEntry,
};
// `list_agents` 是 trait 方法，必须把 trait 带进作用域。
use crate::runtime::driver::RuntimeDriver;
use std::io::Write;
use std::path::Path;

/// 诊断结果「环境不健康」时的退出码。
///
/// 诊断本身跑完就算成功；退出码表达的是**被诊断的环境**是否就绪，这样
/// `bibit --doctor` 能直接进 CI 与 shell 的 `if`。
const DOCTOR_EXIT_UNHEALTHY: i32 = 1;

/// 目录树的最大深度（根为 0）。
const TREE_DEPTH: usize = 2;
/// 目录树最多列出多少个节点；超出部分丢弃并标注截断。
const TREE_MAX_ENTRIES: usize = 32;

/// Runtime 的只读探活结果。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RuntimeFacts {
    pub reachable: bool,
    /// 一行结论，例如 `已连接（bianbu-agent-runtime）` 或 `未连接：连接被拒绝`。
    pub summary: String,
    pub control_ready: bool,
    pub agent_ready: bool,
    pub backend: Option<String>,
    pub sandboxed: Option<bool>,
    pub worker_state: Option<String>,
}

impl RuntimeFacts {
    fn unreachable(reason: impl Into<String>) -> Self {
        Self {
            reachable: false,
            summary: format!("未连接（{}）", reason.into()),
            control_ready: false,
            agent_ready: false,
            backend: None,
            sandboxed: None,
            worker_state: None,
        }
    }

    /// 控制面与 Agent 面都就绪才算「可以开始对话」。
    pub fn ready(&self) -> bool {
        self.reachable && self.control_ready && self.agent_ready
    }
}

/// 默认 Agent 的模型选择。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AgentFacts {
    pub id: String,
    pub name: String,
    /// `provider/name`；`None` 表示这个 Agent 还没绑模型。
    pub model: Option<String>,
    pub available: bool,
    pub reason: String,
}

/// 一次诊断采集到的全部事实。渲染是纯函数，测试可以脱离 Runtime 构造它。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DoctorContext {
    pub platform: String,
    pub arch: String,
    pub runtime_url: String,
    pub runtime: RuntimeFacts,
    pub agent: Option<AgentFacts>,
    pub data_root: String,
    pub workspace: String,
    pub workspace_writable: bool,
    pub tree: TreeEntry,
    /// 目录树是否因为超出 `TREE_MAX_ENTRIES` 而被截断。
    pub tree_truncated: bool,
}

impl DoctorContext {
    /// 环境是否就绪：Runtime 可达且可对话。
    pub fn healthy(&self) -> bool {
        self.runtime.ready()
    }
}

/// 采集一次诊断所需的事实。**不启动 Runtime、不改 Runtime 状态**：所有 Runtime 侧的
/// 事实都来自只读读接口，本地只做一次「建探针文件再删掉」的工作目录可写性判定。
///
/// `data_root` 是 BiBit 的数据目录（`~/.local/share/BiBit/data` 或 `JAN_DATA_FOLDER`），
/// `workspace` 是 Runtime 的工作目录（`data_root/runtime/hermes`，目录树就扫它）。
pub async fn collect(
    runtime_url: &str,
    data_root: &Path,
    workspace: &Path,
) -> DoctorContext {
    let runtime = probe_runtime(runtime_url).await;
    let agent = probe_agent(runtime_url, runtime.agent_ready).await;
    let tree = build_tree(workspace);
    DoctorContext {
        platform: platform_name(),
        arch: std::env::consts::ARCH.to_owned(),
        runtime_url: runtime_url.to_owned(),
        runtime,
        agent,
        data_root: data_root.display().to_string(),
        workspace: workspace.display().to_string(),
        workspace_writable: workspace_is_writable(workspace),
        tree: tree.0,
        tree_truncated: tree.1,
    }
}

/// 读 `/etc/os-release` 的 `PRETTY_NAME`；拿不到就退回 arch 之外的通用名。
fn platform_name() -> String {
    let Ok(content) = std::fs::read_to_string("/etc/os-release") else {
        return std::env::consts::OS.to_owned();
    };
    for line in content.lines() {
        let Some(value) = line.strip_prefix("PRETTY_NAME=") else {
            continue;
        };
        let value = value.trim().trim_matches('"');
        if !value.is_empty() {
            return value.to_owned();
        }
    }
    std::env::consts::OS.to_owned()
}

/// 只读探活 Runtime：连不上就把错误文本原样带进报告，而不是吞掉。
async fn probe_runtime(runtime_url: &str) -> RuntimeFacts {
    let driver = match BianbuHttpDriver::new(runtime_url) {
        Ok(driver) => driver,
        Err(error) => return RuntimeFacts::unreachable(error.message),
    };
    match driver.probe_status().await {
        Ok(status) => RuntimeFacts {
            reachable: true,
            summary: format!("已连接（{}）", status.status.to_lowercase()),
            control_ready: status.control_ready,
            agent_ready: status.agent_ready,
            backend: status.backend,
            sandboxed: Some(status.sandboxed),
            worker_state: (!status.worker_state.is_empty()).then_some(status.worker_state),
        },
        Err(error) => RuntimeFacts::unreachable(error.message),
    }
}

/// 选一个「代表当前环境」的 Agent：优先内置助手，否则第一个可用项，最后退回首个条目。
///
/// 只在 Runtime 可达时才有意义；连不上时不报 Agent，避免把「连不上」说成「没配模型」。
async fn probe_agent(runtime_url: &str, agent_ready: bool) -> Option<AgentFacts> {
    if !agent_ready {
        return None;
    }
    let driver = BianbuHttpDriver::new(runtime_url).ok()?;
    let agents = driver.list_agents().await.ok()?;
    let agent = agents
        .iter()
        .find(|agent| agent.origin == "system" && agent.available)
        .or_else(|| agents.iter().find(|agent| agent.available))
        .or_else(|| agents.first())?;
    Some(AgentFacts {
        id: agent.id.clone(),
        name: display_agent_name(agent),
        model: agent_model_label(agent.model.as_ref()),
        available: agent.available,
        reason: agent.unavailable_reason.clone(),
    })
}

fn display_agent_name(agent: &crate::runtime::RuntimeAgent) -> String {
    if agent.zh_name.trim().is_empty() {
        agent.name.trim().to_owned()
    } else {
        agent.zh_name.trim().to_owned()
    }
}

/// Agent 的模型选择。Runtime 的 wire 结构是 `{"provider": ..., "name": ...}`；
/// 也接受历史字符串形态，避免老版本把「已配模型」误读成「未配置」。
fn agent_model_label(model: Option<&serde_json::Value>) -> Option<String> {
    let model = model?;
    if let Some(text) = model.as_str() {
        let text = text.trim();
        return (!text.is_empty()).then(|| text.to_owned());
    }
    let provider = model.get("provider").and_then(|value| value.as_str());
    let name = model.get("name").and_then(|value| value.as_str());
    match (provider, name) {
        (Some(provider), Some(name)) => Some(format!("{provider}/{name}")),
        (None, Some(name)) => Some(name.to_owned()),
        _ => None,
    }
}

/// 工作目录是否可写。用「在目录里建一个探测文件再删掉」判定——`readonly` 挂载、
/// root 属主、ACL 拒写都靠这一条暴露，而不是靠权限位猜。
fn workspace_is_writable(workspace: &Path) -> bool {
    let probe = workspace.join(format!(".bibit-doctor-write-probe-{}", uuid::Uuid::new_v4()));
    // 独占创建，避免覆盖或误删用户已有的同名文件。
    match std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&probe)
    {
        Ok(file) => {
            drop(file);
            std::fs::remove_file(&probe).is_ok()
        }
        Err(_) => false,
    }
}

/// 扫出工作目录的浅层树（深度 `TREE_DEPTH`、最多 `TREE_MAX_ENTRIES` 个条目）。
///
/// 隐藏项跳过：它们多数是 Runtime 自己写的状态文件，对「这里放的是什么项目」没有帮助。
fn build_tree(root: &Path) -> (TreeEntry, bool) {
    let mut budget = TreeBudget::new(TREE_MAX_ENTRIES);
    let root_entry = TreeEntry::with_children(
        format!("{}/", root.display()),
        read_children(root, TREE_DEPTH, &mut budget),
    );
    // 「用完预算」不等于「有内容被丢掉」：目录里恰好 `TREE_MAX_ENTRIES` 个条目时会
    // 正好归零，却一个都没截断。只有真的因预算而提前 `break` 才算截断。
    (root_entry, budget.exhausted)
}

/// 目录树的条目预算。把「归零」与「因此丢弃了条目」分开记，避免恰好用尽时报假截断。
struct TreeBudget {
    remaining: usize,
    exhausted: bool,
}

impl TreeBudget {
    fn new(limit: usize) -> Self {
        Self {
            remaining: limit,
            exhausted: false,
        }
    }

    /// 还能不能再放一个条目。
    fn take(&mut self) -> bool {
        if self.remaining == 0 {
            false
        } else {
            self.remaining -= 1;
            true
        }
    }
}

fn read_children(directory: &Path, depth: usize, budget: &mut TreeBudget) -> Vec<TreeEntry> {
    if depth == 0 {
        return Vec::new();
    }
    if budget.remaining == 0 {
        // 预算刚好在上一个条目上用完：这里若还有可见条目，那就是被丢掉的，如实标注。
        if has_visible_entry(directory) {
            budget.exhausted = true;
        }
        return Vec::new();
    }
    let Ok(entries) = std::fs::read_dir(directory) else {
        return Vec::new();
    };
    let mut names = entries
        .filter_map(|entry| entry.ok())
        .filter_map(|entry| {
            let name = entry.file_name().to_string_lossy().into_owned();
            (!name.starts_with('.')).then_some(name)
        })
        .collect::<Vec<_>>();
    names.sort();

    let mut children = Vec::new();
    for name in names {
        if !budget.take() {
            // 这一层还有条目没进树，且原因就是预算用尽——如实标注截断。
            budget.exhausted = true;
            break;
        }
        let path = directory.join(&name);
        let is_directory = path.is_dir();
        let label = if is_directory {
            format!("{name}/")
        } else {
            name
        };
        let grandchildren = if is_directory {
            read_children(&path, depth - 1, budget)
        } else {
            Vec::new()
        };
        children.push(TreeEntry::with_children(label, grandchildren));
    }
    children
}

/// 目录里有没有会被列出的条目（非隐藏）。只在预算已用尽时才调用。
fn has_visible_entry(directory: &Path) -> bool {
    let Ok(entries) = std::fs::read_dir(directory) else {
        return false;
    };
    entries.filter_map(|entry| entry.ok()).any(|entry| {
        !entry
            .file_name()
            .to_string_lossy()
            .starts_with('.')
    })
}

/// 把已采集到的事实渲染成三段终端原生组件。纯函数，便于脱离 Runtime 断言。
pub fn render(context: &DoctorContext, style: TerminalStyle) -> String {
    let mut sections = vec![style.report(&diagnostic_report(context))];
    let tree = style.tree(&context.tree);
    if !tree.is_empty() {
        sections.push(format!("{}\n{tree}", style.muted("工作目录：")));
    }
    if context.tree_truncated {
        sections.push(style.notice(true, "目录树已截断，未展示全部文件"));
    }
    let steps = next_steps(context);
    if !steps.is_empty() {
        sections.push(style.next_steps(&steps));
    }
    sections.join("\n\n")
}

fn diagnostic_report(context: &DoctorContext) -> DiagnosticReport {
    let runtime = &context.runtime;
    let mut runtime_details = vec![
        ReportDetail::new("控制面", readiness(runtime.control_ready)),
        ReportDetail::new("Agent", readiness(runtime.agent_ready)),
    ];
    if let Some(worker) = runtime.worker_state.as_deref() {
        runtime_details.push(ReportDetail::new("Worker", worker));
    }
    if let Some(sandboxed) = runtime.sandboxed {
        runtime_details.push(ReportDetail::new(
            "沙箱",
            if sandboxed { "已启用" } else { "未启用" },
        ));
    }
    if let Some(backend) = runtime.backend.as_deref() {
        runtime_details.push(ReportDetail::new("后端", backend));
    }

    let mut rows = vec![
        ReportRow::new("平台", format!("{} / {}", context.arch, context.platform)),
        ReportRow::with_details("运行时", runtime.summary.clone(), runtime_details),
    ];
    if !runtime.reachable {
        rows.push(ReportRow::new("地址", context.runtime_url.clone()));
    }
    rows.push(ReportRow::new("模型", model_summary(context)));
    rows.push(ReportRow::with_details(
        "工作区",
        context.workspace.clone(),
        vec![
            ReportDetail::new(
                "数据目录",
                format!("{}（{}）", context.data_root, writable_label(context.workspace_writable)),
            ),
            ReportDetail::new("目录树", tree_summary(context)),
        ],
    ));
    DiagnosticReport::new("环境诊断", rows)
}

fn readiness(ready: bool) -> &'static str {
    if ready {
        "正常"
    } else {
        "未就绪"
    }
}

fn writable_label(writable: bool) -> &'static str {
    if writable {
        "可写"
    } else {
        "不可写"
    }
}

fn tree_summary(context: &DoctorContext) -> String {
    let count = count_entries(&context.tree);
    if context.tree_truncated {
        format!("{count} 项（已截断）")
    } else {
        format!("{count} 项")
    }
}

fn count_entries(entry: &TreeEntry) -> usize {
    entry.children.len() + entry.children.iter().map(count_entries).sum::<usize>()
}

/// 模型一行：三个来源合起来说清「能不能开始对话」。
fn model_summary(context: &DoctorContext) -> String {
    let Some(agent) = context.agent.as_ref() else {
        // 区分「Runtime 连不上」与「连上了但没列出 Agent」：后者若仍写「Runtime 未就绪」，
        // 会和同一份报告里「运行时 已连接」自相矛盾。
        return if !context.runtime.reachable {
            "未知（Runtime 未就绪）".to_owned()
        } else if context.runtime.agent_ready {
            // 可达、Agent 面就绪，却一个 Agent 都没列出来。
            "未知（Runtime 未列出 Agent）".to_owned()
        } else {
            // 可达但 Agent 面未就绪；同报告已写「Agent 未就绪」，这里不再说「未列出」。
            "未知（Agent 未就绪）".to_owned()
        };
    };
    let name = format!("{}（{}）", agent.name, agent.id);
    match (agent.model.as_deref(), agent.available) {
        (Some(model), true) => format!("{model} · {name}"),
        (Some(model), false) => format!("{model} · {name}（不可用：{}）", agent_reason(agent)),
        (None, _) => format!("未配置 · {name}"),
    }
}

fn agent_reason(agent: &AgentFacts) -> &str {
    if agent.reason.trim().is_empty() {
        "原因未知"
    } else {
        agent.reason.trim()
    }
}

/// 下一步推荐命令。命令是纯文本，用户可以直接复制执行。
fn next_steps(context: &DoctorContext) -> Vec<NextStep> {
    if !context.runtime.reachable {
        return vec![
            NextStep::described(
                "systemctl --user status bianbu-agent-runtime",
                "Runtime 没连上：先看服务状态，再确认 BIBIT_BIANBU_RUNTIME_URL",
            ),
            NextStep::new("bibit --doctor"),
            NextStep::described(
                "bibit \"你好\"",
                "Runtime 恢复后再跑一次，端到端确认可以对话",
            ),
        ];
    }

    match context.agent.as_ref() {
        Some(agent) if agent.model.is_none() => vec![
            NextStep::described(
                "bibit \"帮我配置一个本地模型\"",
                "当前没有可用模型，先让助手引导完成配置",
            ),
            NextStep::new("bibit --doctor"),
        ],
        Some(agent) if !agent.available => vec![
            NextStep::new("bibit --agent <AGENT_ID>"),
            NextStep::described(
                format!("原因：{}", agent_reason(agent)),
                "换一个可用 Agent，或在 GUI 里补上它缺的东西",
            ),
        ],
        Some(_) if !context.workspace_writable => vec![NextStep::described(
            format!("chmod u+w {}", context.workspace),
            "工作目录不可写，Runtime 无法在里面落文件",
        )],
        Some(_) => vec![NextStep::described(
            "bibit \"你好\"",
            "环境就绪：直接开始一个会话",
        )],
        None => vec![
            NextStep::described(
                "bianbu-agent-runtime --version",
                "Runtime 可达但没列出 Agent",
            ),
            NextStep::new("bibit --doctor"),
        ],
    }
}

/// 渲染并写出诊断报告，返回进程退出码：不健康为 1，其余为 0。
///
/// 退出码描述的是**被诊断的环境**，不是这次诊断本身——这样
/// `bibit --doctor` 能直接写进 CI 与 shell 的 `if`。报告本身始终写 stdout。
pub fn run(
    context: &DoctorContext,
    output: &mut impl Write,
    style: TerminalStyle,
) -> i32 {
    let rendered = render(context, style);
    if writeln!(output, "{rendered}").is_err() {
        return DOCTOR_EXIT_UNHEALTHY;
    }
    if context.healthy() {
        EXIT_OK
    } else {
        DOCTOR_EXIT_UNHEALTHY
    }
}

const EXIT_OK: i32 = 0;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::runtime::cli_style::{TtyProfile, display_width};

    fn style(width: usize) -> TerminalStyle {
        TerminalStyle::new(TtyProfile {
            terminal: true,
            color: false,
            truecolor: false,
            unicode: true,
            width,
        })
    }

    fn reachable_runtime() -> RuntimeFacts {
        RuntimeFacts {
            reachable: true,
            summary: "已连接（control_ready）".into(),
            control_ready: true,
            agent_ready: true,
            backend: Some("llamacpp".into()),
            sandboxed: Some(true),
            worker_state: Some("running".into()),
        }
    }

    fn context(runtime: RuntimeFacts, agent: Option<AgentFacts>) -> DoctorContext {
        DoctorContext {
            platform: "Bianbu 2.0".into(),
            arch: "riscv64".into(),
            runtime_url: "http://127.0.0.1:9899/api/v1".into(),
            runtime,
            agent,
            data_root: "/home/bianbu/.local/share/BiBit".into(),
            workspace: "/home/bianbu/.local/share/BiBit/runtime/hermes".into(),
            workspace_writable: true,
            tree: TreeEntry::with_children(
                "hermes/",
                vec![
                    TreeEntry::with_children("notes/", vec![TreeEntry::new("todo.md")]),
                    TreeEntry::new("session.json"),
                ],
            ),
            tree_truncated: false,
        }
    }

    fn agent_without_model() -> AgentFacts {
        AgentFacts {
            id: "com.bianbu.runtime".into(),
            name: "内置助手".into(),
            model: None,
            available: false,
            reason: "agent_model_required".into(),
        }
    }

    #[test]
    fn readiness_needs_both_the_control_plane_and_an_agent() {
        let mut facts = reachable_runtime();
        assert!(facts.ready());

        facts.agent_ready = false;
        assert!(!facts.ready(), "Agent 面未就绪就不算可对话");

        facts.agent_ready = true;
        facts.reachable = false;
        assert!(!facts.ready(), "连不上更不算就绪");
    }

    #[test]
    fn an_unreachable_runtime_reports_the_reason_instead_of_a_bare_failure() {
        let facts = RuntimeFacts::unreachable("连接被拒绝");
        assert!(!facts.reachable);
        assert!(facts.summary.contains("连接被拒绝"), "{}", facts.summary);
        assert!(facts.backend.is_none());
    }

    fn ready_agent() -> AgentFacts {
        AgentFacts {
            id: "com.bianbu.runtime".into(),
            name: "内置助手".into(),
            model: Some("llamacpp/Qwen3-4B".into()),
            available: true,
            reason: String::new(),
        }
    }

    /// 报告段就是第一个 `\n\n` 之前的那一块；目录树里的主干字符同样是 `│`，
    /// 不能混进来一起量宽度。
    fn framed_section(report: &str) -> Vec<&str> {
        report
            .split("\n\n")
            .next()
            .unwrap_or_default()
            .lines()
            .collect()
    }

    #[test]
    fn the_report_shows_the_platform_runtime_model_and_workspace() {
        let report = render(&context(reachable_runtime(), Some(ready_agent())), style(80));
        for expected in [
            "环境诊断",
            "riscv64 / Bianbu 2.0",
            "已连接（control_ready）",
            "控制面",
            "后端",
            "沙箱",
            "llamacpp",
            "工作区",
            "数据目录",
            "目录树",
        ] {
            assert!(report.contains(expected), "缺 {expected}：\n{report}");
        }
        assert!(report.contains("推荐下一步"), "{report}");
        assert!(report.contains("bibit \"你好\""), "{report}");
        assert!(
            !report.contains("帮我配置一个本地模型"),
            "模型已配好时不该再催配置：\n{report}"
        );
    }

    #[test]
    fn an_unconfigured_model_suggests_configuring_one() {
        let context = context(reachable_runtime(), Some(agent_without_model()));
        let report = render(&context, style(80));
        assert!(report.contains("未配置"), "{report}");
        assert!(report.contains("帮我配置一个本地模型"), "{report}");
    }

    #[test]
    fn an_unreachable_runtime_points_at_the_service_not_at_the_model() {
        let context = context(RuntimeFacts::unreachable("连接被拒绝"), None);
        let report = render(&context, style(80));
        assert!(report.contains("未连接"), "{report}");
        assert!(report.contains("地址"), "连不上时要报出探测的地址：\n{report}");
        assert!(report.contains("systemctl --user status bianbu-agent-runtime"), "{report}");
        assert!(!report.contains("帮我配置一个本地模型"), "别把连不上说成没配模型");
    }

    #[test]
    fn the_tree_is_rendered_below_the_report_with_its_branches() {
        let report = render(&context(reachable_runtime(), Some(ready_agent())), style(80));
        assert!(report.contains("工作目录："), "{report}");
        assert!(report.contains("├── notes/"), "{report}");
        assert!(report.contains("└── session.json"), "{report}");
        assert!(report.contains("todo.md"), "{report}");
    }

    #[test]
    fn a_narrow_terminal_drops_the_frame_but_keeps_the_content() {
        let report = render(&context(reachable_runtime(), None), style(24));
        assert!(!report.contains('╭'), "窄终端不该画框：\n{report}");
        assert!(report.contains("环境诊断"), "{report}");
        // 推荐命令会被有意保留整行（用户要复制执行），不算越界；其余各行都要装得下。
        let sections = report.split("\n\n").collect::<Vec<_>>();
        assert_eq!(sections.len(), 3, "报告应是三段：\n{report}");
        for section in &sections[..2] {
            for line in section.lines() {
                assert!(
                    display_width(line) <= 24,
                    "窄终端每行都要装得下：{line:?}"
                );
            }
        }
        assert!(
            sections[2].contains("bianbu-agent-runtime --version"),
            "命令本体要保持完整：\n{report}"
        );
    }

    #[test]
    fn a_wide_terminal_frames_every_line_to_the_same_width() {
        let report = render(&context(reachable_runtime(), Some(ready_agent())), style(80));
        let framed = framed_section(&report)
            .into_iter()
            .filter(|line| line.starts_with('╭') || line.starts_with('╰') || line.starts_with('│'))
            .collect::<Vec<_>>();
        assert!(framed.len() >= 4, "{report}");
        for line in framed {
            assert_eq!(display_width(line), 80, "{line:?}");
        }
    }

    #[test]
    fn the_exit_code_describes_the_environment_not_the_report() {
        let mut sink = Vec::new();
        let healthy = context(reachable_runtime(), Some(AgentFacts {
            id: "a".into(),
            name: "助手".into(),
            model: Some("llamacpp/qwen".into()),
            available: true,
            reason: String::new(),
        }));
        assert_eq!(run(&healthy, &mut sink, style(80)), EXIT_OK);

        let mut sink = Vec::new();
        let unhealthy = context(RuntimeFacts::unreachable("连接被拒绝"), None);
        assert_eq!(run(&unhealthy, &mut sink, style(80)), DOCTOR_EXIT_UNHEALTHY);
        assert!(String::from_utf8_lossy(&sink).contains("未连接"));
    }

    #[test]
    fn the_model_label_reads_the_provider_and_name_pair() {
        let model = serde_json::json!({"provider": "llamacpp", "name": "Qwen3-4B"});
        assert_eq!(
            agent_model_label(Some(&model)).as_deref(),
            Some("llamacpp/Qwen3-4B")
        );
        assert_eq!(agent_model_label(Some(&serde_json::json!("ggml"))).as_deref(), Some("ggml"));
        assert_eq!(agent_model_label(Some(&serde_json::json!({}))), None);
        assert_eq!(agent_model_label(None), None);
    }

    #[test]
    fn the_model_row_does_not_claim_the_runtime_is_down_when_it_is_reachable() {
        // 可达但没有 Agent：同报告里「运行时 已连接」已经写了，模型行不能反过来说「未就绪」。
        let reachable = context(reachable_runtime(), None);
        assert!(model_summary(&reachable).contains("未列出 Agent"));
        assert!(!model_summary(&reachable).contains("Runtime 未就绪"));

        // 可达但 Agent 面未就绪：措辞要落在 Agent 上，不能含糊成「未列出」。
        let mut agent_not_ready = reachable_runtime();
        agent_not_ready.agent_ready = false;
        let agent_down = context(agent_not_ready, None);
        assert!(model_summary(&agent_down).contains("Agent 未就绪"));
        assert!(!model_summary(&agent_down).contains("未列出 Agent"));

        // 连不上时才是「Runtime 未就绪」。
        let down = context(RuntimeFacts::unreachable("连接被拒绝"), None);
        assert!(model_summary(&down).contains("Runtime 未就绪"));
    }

    #[test]
    fn the_directory_tree_stops_at_the_entry_budget() {
        let root = tempfile::tempdir().unwrap();
        for index in 0..TREE_MAX_ENTRIES + 8 {
            std::fs::write(root.path().join(format!("file-{index:02}.txt")), b"").unwrap();
        }
        let (tree, truncated) = build_tree(root.path());
        assert!(truncated, "超出预算必须标注截断");
        assert_eq!(tree.children.len(), TREE_MAX_ENTRIES);
    }

    #[test]
    fn a_tree_that_exactly_fills_the_budget_is_not_reported_as_truncated() {
        let root = tempfile::tempdir().unwrap();
        for index in 0..TREE_MAX_ENTRIES {
            std::fs::write(root.path().join(format!("file-{index:02}.txt")), b"").unwrap();
        }
        let (tree, truncated) = build_tree(root.path());
        assert!(
            !truncated,
            "恰好 {TREE_MAX_ENTRIES} 项、一个没丢，不该报「已截断」"
        );
        assert_eq!(tree.children.len(), TREE_MAX_ENTRIES);
    }

    #[test]
    fn the_directory_tree_skips_hidden_entries_and_marks_directories() {
        let root = tempfile::tempdir().unwrap();
        std::fs::create_dir(root.path().join("notes")).unwrap();
        std::fs::write(root.path().join("notes").join("todo.md"), b"").unwrap();
        std::fs::write(root.path().join(".secret"), b"").unwrap();

        let (tree, truncated) = build_tree(root.path());
        assert!(!truncated);
        assert_eq!(tree.children.len(), 1, "隐藏项不该出现在树里");
        assert_eq!(tree.children[0].name, "notes/");
        assert_eq!(tree.children[0].children[0].name, "todo.md");
    }

    #[test]
    fn the_write_probe_reports_truthfully_for_a_read_only_directory() {
        let root = tempfile::tempdir().unwrap();
        assert!(workspace_is_writable(root.path()));
        assert!(
            std::fs::read_dir(root.path()).unwrap().next().is_none(),
            "探测文件必须被删掉，不能在用户目录里留垃圾"
        );
        assert!(!workspace_is_writable(&root.path().join("does-not-exist")));
    }

    #[test]
    fn the_write_probe_preserves_existing_user_files() {
        let root = tempfile::tempdir().unwrap();
        let existing = root.path().join(".bibit-doctor-write-probe");
        std::fs::write(&existing, b"keep user data").unwrap();
        assert!(workspace_is_writable(root.path()));
        assert_eq!(std::fs::read(&existing).unwrap(), b"keep user data");
        assert_eq!(std::fs::read_dir(root.path()).unwrap().count(), 1);
    }

    #[test]
    fn a_truncated_directory_tree_warns_with_colour_and_text_fallback() {
        let mut facts = context(reachable_runtime(), None);
        assert!(!render(&facts, style(80)).contains("需要注意"));
        facts.tree_truncated = true;
        let coloured = TerminalStyle::new(TtyProfile {
            terminal: true,
            color: true,
            truecolor: false,
            unicode: true,
            width: 80,
        });
        let coloured = render(&facts, coloured);
        assert!(coloured.contains("\x1b[33m"));
        assert!(coloured.contains("需要注意：目录树已截断，未展示全部文件"));
        let plain = render(&facts, style(80));
        assert!(plain.contains("需要注意：目录树已截断，未展示全部文件"));
        assert!(!plain.contains('\x1b'));
    }
}
