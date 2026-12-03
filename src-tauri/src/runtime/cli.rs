use crate::runtime::{
    cli_style::{Status, StatusLine, TerminalStyle, ToolProgress, TtyProfile},
    gateway::{MinimalRuntimeGateway, RuntimeEventSink},
    PermissionDecision, PermissionDenyReason, PermissionRequest, PermissionResolveRequest,
    PermissionResolveStatus, RunCancelRequest, RunStartRequest, RuntimeError, RuntimeEvent,
    RuntimeEventEnvelope, RuntimeStatus, SessionCreateRequest,
};
use clap::{Parser, ValueEnum};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::{self, BufRead, IsTerminal, Read, Write};
#[cfg(unix)]
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{Emitter, Manager, State, WebviewWindow};
use tokio::sync::mpsc;

const EXIT_SUCCESS: i32 = 0;
const EXIT_RUNTIME_ERROR: i32 = 1;
const EXIT_INTERRUPTED: i32 = 130;
pub const CLI_HANDOFF_ENV: &str = "BIBIT_CLI_HANDOFF";

#[derive(Debug, Parser)]
#[command(name = "bibit", about = "BiBit Agent Runtime 命令行入口")]
struct CliArgs {
    /// 保留旧 CLI 参数；Agent Runtime 始终使用流式事件。
    #[arg(long, value_enum, default_value_t = CliMode::Streaming)]
    mode: CliMode,
    #[arg(value_name = "PROMPT")]
    prompt: Vec<String>,
    /// 新会话绑定的 Agent；省略时按可用性自动选择。
    #[arg(long, value_name = "AGENT_ID")]
    agent: Option<String>,
    /// 恢复显式 Runtime 目标下的现有 Session。
    #[arg(long, requires_all = ["target_id", "runtime_epoch"])]
    session_id: Option<String>,
    /// Session 所属的 Runtime 目标身份。
    #[arg(long, requires_all = ["session_id", "runtime_epoch"])]
    target_id: Option<String>,
    /// 捕获 Session 时的 Runtime epoch。
    #[arg(long, requires_all = ["session_id", "target_id"])]
    runtime_epoch: Option<String>,
    /// GUI 交接文件；由 Bibit 创建并在 CLI 读取后删除。
    #[arg(long, hide = true, conflicts_with_all = ["session_id", "target_id", "runtime_epoch"])]
    handoff: Option<PathBuf>,
    /// 打印环境诊断报告、项目目录树与下一步推荐命令，然后退出。
    ///
    /// 只读探活：不启动 Runtime、不占用控制权，因此在 GUI 正在运行、或 Runtime
    /// 已经挂掉时同样可用——后者正是最需要诊断的场景。
    #[arg(
        long,
        conflicts_with_all = [
            "handoff",
            "session_id",
            "target_id",
            "runtime_epoch",
            "prompt",
            "agent",
            // 诊断不建会话、不选流式/定稿模式；要它只为不静默吞掉用户显式给的参数。
            "mode"
        ]
    )]
    doctor: bool,
}

#[derive(Clone, Copy, Debug, ValueEnum)]
enum CliMode {
    Fixed,
    Streaming,
}

#[derive(Clone)]
pub struct CliRuntimeEventSink {
    events: mpsc::UnboundedSender<RuntimeEventEnvelope>,
}

impl CliRuntimeEventSink {
    pub fn new(events: mpsc::UnboundedSender<RuntimeEventEnvelope>) -> Self {
        Self { events }
    }
}

impl RuntimeEventSink for CliRuntimeEventSink {
    fn emit(&self, event: &RuntimeEventEnvelope) -> Result<(), RuntimeError> {
        self.events.send(event.clone()).map_err(|_| {
            RuntimeError::new(
                crate::runtime::RuntimeErrorCode::InternalError,
                "CLI event stream closed",
            )
        })
    }
}

fn runtime_data_root() -> PathBuf {
    let data_dir = dirs::data_dir().unwrap_or_else(|| {
        PathBuf::from(
            std::env::var("HOME")
                .or_else(|_| std::env::var("USERPROFILE"))
                .unwrap_or_default(),
        )
    });
    let config_path = data_dir.join("BiBit").join("settings.json");
    runtime_data_root_from_paths(
        std::env::var("JAN_DATA_FOLDER").ok(),
        &config_path,
        &data_dir,
    )
}

fn runtime_data_root_from_paths(
    env_override: Option<String>,
    config_path: &Path,
    data_dir: &Path,
) -> PathBuf {
    if let Some(folder) = env_override.filter(|folder| !folder.is_empty()) {
        return PathBuf::from(folder);
    }
    if let Ok(content) = std::fs::read_to_string(config_path) {
        if let Ok(config) = serde_json::from_str::<CliConfiguration>(&content) {
            if !config.data_folder.is_empty() {
                return PathBuf::from(config.data_folder);
            }
        }
    }
    data_dir.join("BiBit").join("data")
}

fn prompt_from_piped_input(input: &str) -> Option<String> {
    let prompt = input.trim();
    (!prompt.is_empty()).then(|| prompt.to_owned())
}

#[derive(Debug, PartialEq, Eq)]
enum InteractiveInput {
    Eof,
    Exit,
    Empty,
    Prompt(String),
}

fn read_interactive_input(reader: &mut impl BufRead) -> io::Result<InteractiveInput> {
    let mut input = String::new();
    match reader.read_line(&mut input)? {
        0 => Ok(InteractiveInput::Eof),
        _ if input.trim() == "/exit" => Ok(InteractiveInput::Exit),
        _ if input.trim().is_empty() => Ok(InteractiveInput::Empty),
        _ => Ok(InteractiveInput::Prompt(input.trim().to_owned())),
    }
}

#[derive(Debug, Deserialize)]
struct CliConfiguration {
    data_folder: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct CliHandoff {
    target_id: String,
    runtime_epoch: String,
    session_id: String,
    draft: String,
}

fn parse_args<I, S>(args: I, output: &mut impl Write) -> Result<CliArgs, i32>
where
    I: IntoIterator<Item = S>,
    S: Into<std::ffi::OsString> + Clone,
{
    CliArgs::try_parse_from(args).map_err(|parse_error| {
        let exit_code = parse_error.exit_code();
        let _ = write!(output, "{parse_error}");
        let _ = output.flush();
        exit_code
    })
}

fn read_handoff(path: &Path) -> Result<CliHandoff, String> {
    let bytes = std::fs::read(path).map_err(|error| format!("无法读取 CLI 交接信息: {error}"))?;
    let _ = std::fs::remove_file(path);
    serde_json::from_slice(&bytes).map_err(|error| format!("CLI 交接信息无效: {error}"))
}

fn explicit_handoff(
    args: &CliArgs,
    inherited_path: Option<PathBuf>,
) -> Result<Option<CliHandoff>, String> {
    if let Some(path) = args.handoff.as_deref().or(inherited_path.as_deref()) {
        return read_handoff(path).map(Some);
    }
    match (
        args.target_id.as_deref(),
        args.runtime_epoch.as_deref(),
        args.session_id.as_deref(),
    ) {
        (Some(target_id), Some(runtime_epoch), Some(session_id)) => Ok(Some(CliHandoff {
            target_id: target_id.to_owned(),
            runtime_epoch: runtime_epoch.to_owned(),
            session_id: session_id.to_owned(),
            draft: String::new(),
        })),
        (None, None, None) => Ok(None),
        _ => Err("恢复 Session 必须同时提供 target-id、runtime-epoch 和 session-id".into()),
    }
}

fn validate_handoff(
    handoff: &CliHandoff,
    target_id: &str,
    runtime_epoch: Option<&str>,
    sessions: &[crate::runtime::RuntimeSession],
) -> Result<(), String> {
    if handoff.target_id != target_id {
        return Err("Runtime 目标不匹配，拒绝恢复 Session".into());
    }
    if Some(handoff.runtime_epoch.as_str()) != runtime_epoch {
        return Err("Runtime epoch 已过期，拒绝恢复 Session".into());
    }
    if !sessions
        .iter()
        .any(|session| session.id == handoff.session_id)
    {
        return Err("指定 Session 不存在，拒绝恢复".into());
    }
    Ok(())
}

fn validate_gui_handoff(
    handoff: &CliHandoff,
    target_id: &str,
    sessions: &[crate::runtime::RuntimeSession],
) -> Result<(), String> {
    if handoff.target_id != target_id {
        return Err("Runtime 目标不匹配，拒绝恢复 Session".into());
    }
    if !sessions
        .iter()
        .any(|session| session.id == handoff.session_id)
    {
        return Err("指定 Session 不存在，拒绝恢复".into());
    }
    Ok(())
}

/// 跑一次 `bibit --doctor`：采集本地事实、渲染三段结构、按环境就绪度给退出码。
///
/// 报告写 stdout 并按 **stdout** 判定终端能力（不是 stderr）：日志里要能直接读，
/// 管道里不能漏 ANSI 序列。采集本身是异步的，这里起一个最小的当前线程 runtime。
fn run_doctor(data_root: &Path, workspace: &Path, output: &mut impl Write) -> i32 {
    let runtime = match tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
    {
        Ok(runtime) => runtime,
        Err(build_error) => {
            let _ = writeln!(output, "错误：无法启动诊断：{build_error}");
            return EXIT_RUNTIME_ERROR;
        }
    };
    let style = crate::runtime::cli_style::TerminalStyle::new(
        crate::runtime::cli_style::TtyProfile::detect_on(
            crate::runtime::cli_style::OutputStream::Stdout,
        ),
    );
    let context = runtime.block_on(crate::runtime::cli_doctor::collect(
        &crate::runtime::bianbu_http::base_url_from_env(),
        data_root,
        workspace,
    ));
    let _ = output.flush();
    crate::runtime::cli_doctor::run(&context, output, style)
}

/// 新建会话要绑定的 Agent：显式指定优先，否则按可用性解析。
fn resolve_agent(
    agents: &[crate::runtime::RuntimeAgent],
    requested: Option<&str>,
) -> Result<String, String> {
    if let Some(requested) = requested.map(str::trim).filter(|id| !id.is_empty()) {
        return match agents.iter().find(|agent| agent.id == requested) {
            Some(agent) if agent.available => Ok(agent.id.clone()),
            Some(_) => Err(format!(
                "Agent {requested} 当前不可用，无法创建会话。{}",
                agent_candidates(agents)
            )),
            None => Err(format!(
                "Runtime 中没有 Agent {requested}。{}",
                agent_candidates(agents)
            )),
        };
    }

    let available = agents
        .iter()
        .filter(|agent| agent.available)
        .collect::<Vec<_>>();
    match available.as_slice() {
        [] => Err(format!(
            "Runtime 当前没有可用的 Agent。{}",
            agent_candidates(agents)
        )),
        [only] => Ok(only.id.clone()),
        // 多个可用项时只有内置助手是稳定的默认选择；否则交给用户显式指定。
        several => match several.iter().find(|agent| agent.origin == "system") {
            Some(builtin) => Ok(builtin.id.clone()),
            None => Err(format!(
                "存在多个可用 Agent，请用 --agent 指定其中一个。{}",
                agent_candidates(agents)
            )),
        },
    }
}

/// 失败诊断用的候选清单：可用项给出 id 与名称，不可用项附带原因。
fn agent_candidates(agents: &[crate::runtime::RuntimeAgent]) -> String {
    if agents.is_empty() {
        return "候选：Runtime 未返回任何 Agent。".to_owned();
    }
    let lines = agents
        .iter()
        .map(|agent| {
            let name = if agent.zh_name.trim().is_empty() {
                agent.name.trim()
            } else {
                agent.zh_name.trim()
            };
            if agent.available {
                format!("  {}（{}）", agent.id, name)
            } else if agent.unavailable_reason.trim().is_empty() {
                format!("  {}（{}，不可用）", agent.id, name)
            } else {
                format!(
                    "  {}（{}，不可用：{}）",
                    agent.id,
                    name,
                    agent.unavailable_reason.trim()
                )
            }
        })
        .collect::<Vec<_>>()
        .join("\n");
    format!("候选：\n{lines}")
}

/// 每次命令行运行使用新的会话标识，避免复用既有会话的历史。
fn new_cli_session_id() -> String {
    format!("cli-{}", uuid::Uuid::new_v4().simple())
}

fn cli_handoff_path() -> Result<PathBuf, RuntimeError> {
    let runtime_dir = std::env::var_os("XDG_RUNTIME_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("/run/user").join(unsafe { libc::geteuid() }.to_string()));
    let directory = runtime_dir.join("bibit/runtime/handoffs");
    std::fs::create_dir_all(&directory).map_err(|error| {
        RuntimeError::new(
            crate::runtime::RuntimeErrorCode::InternalError,
            format!("无法创建 CLI 交接目录: {error}"),
        )
    })?;
    #[cfg(unix)]
    std::fs::set_permissions(
        &directory,
        std::os::unix::fs::PermissionsExt::from_mode(0o700),
    )
    .map_err(|error| {
        RuntimeError::new(
            crate::runtime::RuntimeErrorCode::InternalError,
            format!("无法保护 CLI 交接目录: {error}"),
        )
    })?;
    Ok(directory.join(format!("{}.json", uuid::Uuid::new_v4())))
}

fn write_handoff(handoff: &CliHandoff) -> Result<PathBuf, RuntimeError> {
    let path = cli_handoff_path()?;
    let bytes = serde_json::to_vec(handoff).map_err(|error| {
        RuntimeError::new(
            crate::runtime::RuntimeErrorCode::InternalError,
            format!("无法编码 CLI 交接信息: {error}"),
        )
    })?;
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    options.mode(0o600);
    let mut file = options.open(&path).map_err(|error| {
        RuntimeError::new(
            crate::runtime::RuntimeErrorCode::InternalError,
            format!("无法保存 CLI 交接信息: {error}"),
        )
    })?;
    file.write_all(&bytes).map_err(|error| {
        RuntimeError::new(
            crate::runtime::RuntimeErrorCode::InternalError,
            format!("无法写入 CLI 交接信息: {error}"),
        )
    })?;
    Ok(path)
}

fn terminal_program() -> Option<PathBuf> {
    if let Some(configured) = std::env::var_os("BIBIT_TERMINAL").map(PathBuf::from) {
        return configured.is_file().then_some(configured);
    }
    std::env::split_paths(&std::env::var_os("PATH")?)
        .flat_map(|directory| {
            ["x-terminal-emulator", "lxterminal", "gnome-terminal"]
                .map(move |name| directory.join(name))
        })
        .find(|candidate| candidate.is_file())
}

/// CLI 交接进程登记表：按会话记录终端 pid，用于防重复启动与状态查询。
#[derive(Default)]
pub struct CliHandoffRegistry(pub Arc<Mutex<HashMap<String, u32>>>);

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CliHandoffFinished {
    pub session_id: String,
    pub pid: u32,
    pub exit_code: Option<i32>,
}

#[cfg(unix)]
fn process_alive(pid: u32) -> bool {
    // 只探测存在性，不发送信号；pid 被复用时可能误判，仅作为事件丢失后的兜底。
    unsafe { libc::kill(pid as libc::pid_t, 0) == 0 }
}

#[cfg(not(unix))]
fn process_alive(_pid: u32) -> bool {
    true
}

/// 查询某个会话是否仍有 CLI 在运行；窗口重新获得焦点时用它兜底。
#[tauri::command]
pub fn runtime_cli_handoff_status(
    registry: State<'_, CliHandoffRegistry>,
    session_id: String,
) -> Result<Option<u32>, RuntimeError> {
    let pid = registry
        .0
        .lock()
        .map_err(|_| {
            RuntimeError::new(
                crate::runtime::RuntimeErrorCode::InternalError,
                "CLI 交接状态不可用",
            )
        })?
        .get(&session_id)
        .copied();
    Ok(pid.filter(|pid| process_alive(*pid)))
}

#[tauri::command]
pub async fn runtime_cli_handoff(
    window: WebviewWindow,
    manager: State<'_, Arc<crate::runtime::manager::RuntimeManager>>,
    controller: State<'_, crate::runtime::controller::ControllerLeaseManager>,
    registry: State<'_, CliHandoffRegistry>,
    session_id: String,
    target_id: String,
    runtime_epoch: String,
    draft: String,
) -> Result<u32, RuntimeError> {
    // 同一会话只保留一个终端：已经在跑就复用，避免连点开出第二个。
    if let Some(pid) = registry
        .0
        .lock()
        .ok()
        .and_then(|map| map.get(&session_id).copied())
    {
        if process_alive(pid) {
            return Ok(pid);
        }
    }
    let gateway = manager.active_gateway().await?;
    let snapshot = gateway.snapshot().await;
    let sessions = gateway.list_sessions().await?;
    let handoff = CliHandoff {
        target_id,
        runtime_epoch,
        session_id,
        draft,
    };
    validate_handoff(
        &handoff,
        &gateway.target_id(),
        snapshot.runtime_epoch.as_deref(),
        &sessions,
    )
    .map_err(|message| {
        RuntimeError::new(crate::runtime::RuntimeErrorCode::SessionConflict, message)
    })?;

    // 交接会 detach 当前 run 与待确认的权限请求，两者都会丢；运行中直接拒绝。
    if let Some(session) = sessions
        .iter()
        .find(|session| session.id == handoff.session_id)
    {
        if session.running || session.waiting {
            return Err(RuntimeError::new(
                crate::runtime::RuntimeErrorCode::SessionConflict,
                "会话正在运行或等待确认，停止后再交接",
            ));
        }
    }

    let executable = std::env::current_exe().map_err(|error| {
        RuntimeError::new(
            crate::runtime::RuntimeErrorCode::InternalError,
            format!("无法定位 Bibit CLI: {error}"),
        )
    })?;
    let terminal = terminal_program().ok_or_else(|| {
        RuntimeError::new(
            crate::runtime::RuntimeErrorCode::InternalError,
            "没有可用的终端程序：请安装 x-terminal-emulator，或设置 BIBIT_TERMINAL 指向终端可执行文件",
        )
    })?;
    let acquired = controller.acquire_for(Path::new(""), window.label())?;
    let path = match write_handoff(&handoff) {
        Ok(path) => path,
        Err(error) => {
            if acquired {
                let _ = controller.release_for(window.label());
            }
            return Err(error);
        }
    };
    if let Err(error) = gateway.detach_session(&handoff.session_id).await {
        let _ = std::fs::remove_file(&path);
        if acquired {
            let _ = controller.release_for(window.label());
        }
        return Err(error);
    }
    controller.release_all()?;
    let mut terminal_command = Command::new(terminal);
    if let Some(home) = dirs::home_dir() {
        terminal_command.current_dir(home);
    }
    let mut child = match terminal_command
        .env(CLI_HANDOFF_ENV, &path)
        .arg("-e")
        .arg(executable)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
    {
        Ok(child) => child,
        Err(error) => {
            let _ = std::fs::remove_file(path);
            let _ = controller.acquire_for(Path::new(""), window.label());
            return Err(RuntimeError::new(
                crate::runtime::RuntimeErrorCode::InternalError,
                format!("无法启动 CLI: {error}"),
            ));
        }
    };
    let pid = child.id();
    let tracked_session = handoff.session_id.clone();
    if let Ok(mut map) = registry.0.lock() {
        map.insert(tracked_session.clone(), pid);
    }
    let registry_handle = registry.0.clone();
    let app_handle = window.app_handle().clone();
    // 子进程退出不会通知任何一方；等它结束再广播，GUI 才能把按钮和会话收回来。
    tauri::async_runtime::spawn_blocking(move || {
        let status = child.wait();
        if let Ok(mut map) = registry_handle.lock() {
            map.remove(&tracked_session);
        }
        let _ = app_handle.emit(
            "cli-handoff-finished",
            CliHandoffFinished {
                session_id: tracked_session,
                pid,
                exit_code: status.ok().and_then(|status| status.code()),
            },
        );
    });
    Ok(pid)
}

/// 把 Runtime 事件渲染到两个流上：回答正文走 stdout，状态与提示走 stderr。
/// 这样 `bibit "问题" | cat` 的 stdout 不会混进状态行（BIT-CLI-01 的降级要求），
/// 而运行状态与三态结果在终端上依然可见（BIT-CLI-03 / BIT-CLI-05）。
///
/// 公开是为了让 `src-tauri/tests/cli_reasoning_stdout.rs` 能从 crate 外钉住"推理不进
/// stdout"这条行为——模块内用例改实现时能一起改绿，crate 外的不能。
pub struct CliRenderer {
    style: TerminalStyle,
    status: StatusLine,
    tool: Option<ToolProgress>,
    tool_started_at: Option<Instant>,
    tools_started: usize,
    tool_failed: bool,
    tool_not_executed: bool,
}

impl CliRenderer {
    pub fn new(style: TerminalStyle) -> Self {
        Self {
            style,
            status: StatusLine::new(style),
            tool: None,
            tool_started_at: None,
            tools_started: 0,
            tool_failed: false,
            tool_not_executed: false,
        }
    }

    pub fn render(
        &mut self,
        event: &RuntimeEvent,
        output: &mut impl Write,
        error: &mut impl Write,
    ) -> io::Result<()> {
        match event {
            RuntimeEvent::RunStarted { .. } => {
                self.tool = None;
                self.tool_started_at = None;
                self.tools_started = 0;
                self.tool_failed = false;
                self.tool_not_executed = false;
                self.show_status("正在思考", error)
            }
            RuntimeEvent::TextDelta { delta, .. } => {
                // 擦不掉状态行不该把已经拿到的正文挡在 stdout 外面。
                let _ = self.status.clear(error);
                output.write_all(delta.as_bytes())?;
                output.flush()
            }
            // 推理增量不是回答：GUI 把它渲染成独立的可折叠卡片，命令行同样挡在 stdout 之外，
            // 否则 `bibit "问题" | cat` 的正文会混进模型的思考过程（实测开头是 The user asks: ...）。
            // 也不擦状态行：「正在思考」要留在终端上，用户才知道运行还在推进。
            RuntimeEvent::ReasoningDelta { .. } => Ok(()),
            RuntimeEvent::ToolStarted { name, .. } => {
                self.tools_started += 1;
                self.tool = Some(ToolProgress::new(self.tools_started, name.clone()));
                self.tool_started_at = Some(Instant::now());
                self.paint_tool_line(error)
            }
            RuntimeEvent::ToolUpdated { .. } => self.refresh_tool_line(error),
            RuntimeEvent::ToolCompleted {
                error: tool_error, ..
            } => {
                self.tool = None;
                self.tool_started_at = None;
                self.status.clear(error)?;
                if let Some(message) = tool_error {
                    self.tool_failed = true;
                    let line = self
                        .style
                        .state(Status::Warning, &format!("工具执行失败：{message}"));
                    writeln!(error, "{line}")?;
                }
                Ok(())
            }
            RuntimeEvent::DiagnosticNotice { level, message } => {
                self.status.clear(error)?;
                let warning = matches!(level, crate::runtime::DiagnosticLevel::Warning);
                let line = self.style.notice(warning, message);
                writeln!(error, "{line}")
            }
            RuntimeEvent::RunCompleted { .. } => {
                self.status.clear(error)?;
                writeln!(output)?;
                let line = if self.tool_failed {
                    self.style
                        .state(Status::Warning, "运行已结束，部分工具执行失败")
                } else if self.tool_not_executed {
                    self.style
                        .state(Status::Warning, "运行已结束，部分操作未执行")
                } else {
                    self.style.status(Status::Success)
                };
                writeln!(error, "{line}")
            }
            RuntimeEvent::RunCancelled { .. } => {
                self.status.clear(error)?;
                writeln!(output)?;
                let line = self.style.state(Status::Failure, "已中断");
                writeln!(error, "{line}")
            }
            RuntimeEvent::RunFailed {
                error: runtime_error,
            } => {
                // 与两个失败辅助函数同一原则：擦不掉也要把真正的失败原因写出去。
                let _ = self.status.clear(error);
                let line = self
                    .style
                    .failure(runtime_error.code.code_as_str(), &runtime_error.message);
                writeln!(error, "{line}")
            }
            _ => Ok(()),
        }
    }

    fn mark_tool_not_executed(&mut self) {
        self.tool_not_executed = true;
    }

    fn show_status(&mut self, text: &str, error: &mut impl Write) -> io::Result<()> {
        // 上色交给状态行自己处理：截断必须按可见宽度算，不能把 ANSI 序列算进宽度。
        self.status.show(text, error)
    }

    /// 运行期失败：先擦掉状态行，再写带颜色的失败文案。
    fn failure(
        &mut self,
        error: &mut impl Write,
        message: impl std::fmt::Display,
    ) -> io::Result<()> {
        // 擦不干净也要把失败原因写出去，一行残影没有原因重要。
        let _ = self.status.clear(error);
        let line = self.style.state(Status::Failure, &message.to_string());
        writeln!(error, "{line}")
    }

    fn runtime_failure(
        &mut self,
        error: &mut impl Write,
        runtime_error: &RuntimeError,
    ) -> io::Result<()> {
        let _ = self.status.clear(error);
        let line = self
            .style
            .failure(runtime_error.code.code_as_str(), &runtime_error.message);
        writeln!(error, "{line}")
    }

    fn paint_tool_line(&mut self, error: &mut impl Write) -> io::Result<()> {
        let label = match self.tool.as_mut() {
            Some(tool) => tool.advance(Duration::ZERO).unwrap_or_else(|| tool.label()),
            None => return Ok(()),
        };
        self.show_status(&label, error)
    }

    /// 工具上报进度时刷新同一行；整秒没变就不重画，避免刷屏。
    fn refresh_tool_line(&mut self, error: &mut impl Write) -> io::Result<()> {
        let elapsed = self.tool_started_at.map(|started| started.elapsed());
        let label = match self.tool.as_mut() {
            Some(tool) => tool.advance(elapsed.unwrap_or_default()),
            None => None,
        };
        match label {
            Some(label) => self.show_status(&label, error),
            None => Ok(()),
        }
    }
}

// Only the single time-change action is eligible for CLI approval. In particular,
// do not approve a batch just because one of its actions is a time change.
fn time_approval_target(request: &PermissionRequest) -> Option<&str> {
    let actions = request.input_summary.as_ref()?.as_array()?;
    if actions.len() != 1
        || !request.can_allow_once
        || !request.can_deny
        || request.has_unsupported_decision
    {
        return None;
    }
    let action = &actions[0];
    let projected = request.actions.as_ref()?;
    if action.get("kind")?.as_str()? != "system"
        || action.get("name")?.as_str()? != "disable_ntp_and_set_time"
        || request.tool_name != "disable_ntp_and_set_time"
        || projected.len() != 1
        || projected[0].name != "disable_ntp_and_set_time"
        || request.action_set_digest.is_none()
    {
        return None;
    }
    let choices = action.get("allowed_decisions")?.as_array()?;
    if !["approve", "reject"].iter().all(|decision| {
        choices
            .iter()
            .any(|value| value.as_str() == Some(*decision))
    }) || choices
        .iter()
        .any(|value| !matches!(value.as_str(), Some("approve" | "reject")))
    {
        return None;
    }
    let target = action.get("arguments")?.get("datetime")?.as_str()?;
    if target.is_empty()
        || target.len() > 32
        || !target
            .bytes()
            .all(|byte| byte.is_ascii_digit() || matches!(byte, b'-' | b':' | b' ' | b'T'))
    {
        return None;
    }
    let valid = match target.len() {
        8 => chrono::NaiveTime::parse_from_str(target, "%H:%M:%S")
            .is_ok_and(|time| time.format("%H:%M:%S").to_string() == target && &target[6..] < "60"),
        10 => chrono::NaiveDate::parse_from_str(target, "%Y-%m-%d").is_ok_and(|date| {
            date.format("%Y-%m-%d").to_string() == target && &target[..4] != "0000"
        }),
        19 => {
            let format = if target.as_bytes()[10] == b'T' {
                "%Y-%m-%dT%H:%M:%S"
            } else {
                "%Y-%m-%d %H:%M:%S"
            };
            chrono::NaiveDateTime::parse_from_str(target, format).is_ok_and(|datetime| {
                datetime.format(format).to_string() == target
                    && &target[..4] != "0000"
                    && &target[17..] < "60"
            })
        }
        _ => false,
    };
    valid.then_some(target)
}

fn approval_resolution(
    envelope: &RuntimeEventEnvelope,
    request: &PermissionRequest,
    decision: PermissionDecision,
    reason: PermissionDenyReason,
) -> PermissionResolveRequest {
    PermissionResolveRequest {
        runtime_instance_id: format!("{}:{}", envelope.runtime_id, envelope.runtime_epoch),
        runtime_id: envelope.runtime_id.clone(),
        runtime_epoch: envelope.runtime_epoch.clone(),
        session_id: envelope.session_id.clone(),
        thread_id: envelope.session_id.clone(),
        run_id: envelope.run_id.clone().unwrap_or_default(),
        request_id: request.request_id.clone(),
        tool_call_id: request.tool_call_id.clone(),
        decision,
        reason: (decision == PermissionDecision::Deny).then_some(reason),
        action_set_digest: request.action_set_digest.clone(),
    }
}

#[cfg(unix)]
struct ApprovalTerminal {
    file: tokio::io::unix::AsyncFd<std::fs::File>,
    input: Vec<u8>,
}

#[cfg(unix)]
impl ApprovalTerminal {
    fn open() -> io::Result<Self> {
        if !io::stdin().is_terminal() {
            return Err(io::Error::new(
                io::ErrorKind::NotConnected,
                "需要交互式终端",
            ));
        }
        let file = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .custom_flags(libc::O_NONBLOCK | libc::O_CLOEXEC)
            .open("/dev/tty")?;
        use std::os::fd::AsRawFd;
        if unsafe { libc::tcflush(file.as_raw_fd(), libc::TCIFLUSH) } != 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(Self {
            file: tokio::io::unix::AsyncFd::new(file)?,
            input: Vec::new(),
        })
    }

    fn prompt(&self, text: &str) -> io::Result<()> {
        let mut file = self.file.get_ref();
        file.write_all(text.as_bytes())?;
        file.flush()
    }

    async fn read_decision(&mut self) -> io::Result<PermissionDecision> {
        loop {
            let mut ready = self.file.readable().await?;
            let mut byte = [0u8; 1];
            let count = match ready.try_io(|file| file.get_ref().read(&mut byte)) {
                Ok(result) => result?,
                Err(_) => continue,
            };
            if count == 0 {
                return Ok(PermissionDecision::Deny);
            }
            if byte[0] == b'\n' {
                return Ok(if self.input.eq_ignore_ascii_case(b"y") {
                    PermissionDecision::AllowOnce
                } else {
                    PermissionDecision::Deny
                });
            }
            if self.input.len() >= 64 {
                return Ok(PermissionDecision::Deny);
            }
            self.input.push(byte[0]);
        }
    }
}

#[cfg(unix)]
impl Drop for ApprovalTerminal {
    fn drop(&mut self) {
        use std::os::fd::AsRawFd;
        // Discard unfinished input so an expired answer cannot approve a later request.
        unsafe { libc::tcflush(self.file.get_ref().as_raw_fd(), libc::TCIFLUSH) };
    }
}

#[cfg(not(unix))]
struct ApprovalTerminal;

#[cfg(not(unix))]
impl ApprovalTerminal {
    fn open() -> io::Result<Self> {
        Err(io::Error::new(
            io::ErrorKind::Unsupported,
            "当前平台不支持终端审批",
        ))
    }
    fn prompt(&self, _text: &str) -> io::Result<()> {
        Err(io::Error::new(
            io::ErrorKind::Unsupported,
            "当前平台不支持终端审批",
        ))
    }
    async fn read_decision(&mut self) -> io::Result<PermissionDecision> {
        Err(io::Error::new(
            io::ErrorKind::Unsupported,
            "当前平台不支持终端审批",
        ))
    }
}

fn approval_timeout(request: &PermissionRequest) -> Option<Duration> {
    let expiry = chrono::DateTime::parse_from_rfc3339(&request.expires_at).ok()?;
    let remaining = (expiry.with_timezone(&chrono::Utc) - chrono::Utc::now())
        .to_std()
        .ok()?;
    if remaining.is_zero() {
        return None;
    }
    // Runtime-owned approvals use a year-9999 sentinel; bound our own wait as well.
    Some(remaining.min(Duration::from_secs(180)))
}

struct PendingApproval {
    envelope: RuntimeEventEnvelope,
    request: PermissionRequest,
    terminal: ApprovalTerminal,
    deadline: tokio::time::Instant,
}

async fn approval_expired(deadline: Option<tokio::time::Instant>) {
    match deadline {
        Some(deadline) => tokio::time::sleep_until(deadline).await,
        None => std::future::pending().await,
    }
}

async fn read_pending_approval(
    pending: &mut Option<PendingApproval>,
) -> io::Result<PermissionDecision> {
    match pending {
        Some(pending) => pending.terminal.read_decision().await,
        None => std::future::pending().await,
    }
}

enum ApprovalReceiptOutcome {
    Accepted,
    Denied,
    Duplicate,
    Uncertain(&'static str),
}

fn approval_receipt_outcome(
    decision: PermissionDecision,
    status: PermissionResolveStatus,
) -> ApprovalReceiptOutcome {
    match (status, decision) {
        (PermissionResolveStatus::Accepted, PermissionDecision::AllowOnce) => {
            ApprovalReceiptOutcome::Accepted
        }
        (PermissionResolveStatus::Accepted, PermissionDecision::Deny) => {
            ApprovalReceiptOutcome::Denied
        }
        (PermissionResolveStatus::Duplicate, _) => ApprovalReceiptOutcome::Duplicate,
        (PermissionResolveStatus::Expired, _) => {
            ApprovalReceiptOutcome::Uncertain("审批已过期，无法确认操作是否已开始")
        }
        (PermissionResolveStatus::Stale, _) => {
            ApprovalReceiptOutcome::Uncertain("审批已失效，无法确认操作状态")
        }
        (PermissionResolveStatus::Rejected, _) => {
            ApprovalReceiptOutcome::Uncertain("Runtime 未接受审批决定，无法确认操作状态")
        }
    }
}

enum ApprovalSubmission<T> {
    Finished(T),
    Interrupted(io::Result<()>),
    TimedOut,
}

async fn wait_for_approval_submission<T>(
    submission: impl std::future::Future<Output = T>,
    interrupt: impl std::future::Future<Output = io::Result<()>>,
    timeout: Duration,
) -> ApprovalSubmission<T> {
    tokio::select! {
        result = submission => ApprovalSubmission::Finished(result),
        result = interrupt => ApprovalSubmission::Interrupted(result),
        _ = tokio::time::sleep(timeout) => ApprovalSubmission::TimedOut,
    }
}

struct ApprovalInteraction<Open, Interrupt> {
    open_terminal: Open,
    interrupt: Interrupt,
    wait_limit: Duration,
}

async fn cancel_cli_run(
    gateway: &Arc<MinimalRuntimeGateway>,
    session_id: &str,
    run_id: &str,
) -> Result<(), RuntimeError> {
    tokio::time::timeout(
        Duration::from_secs(2),
        gateway.cancel_run(RunCancelRequest {
            session_id: session_id.into(),
            run_id: run_id.into(),
        }),
    )
    .await
    .map_err(|_| {
        RuntimeError::new(
            crate::runtime::RuntimeErrorCode::RunFailed,
            "未能确认运行已取消",
        )
    })?
    .map(|_| ())
}

async fn execute_prompt(
    gateway: &Arc<MinimalRuntimeGateway>,
    events: &mut mpsc::UnboundedReceiver<RuntimeEventEnvelope>,
    session_id: &str,
    prompt: &str,
    output: &mut impl Write,
    error: &mut impl Write,
) -> i32 {
    execute_prompt_with_approval_io(
        gateway,
        events,
        session_id,
        prompt,
        output,
        error,
        ApprovalInteraction {
            open_terminal: ApprovalTerminal::open,
            interrupt: tokio::signal::ctrl_c(),
            wait_limit: Duration::from_secs(180),
        },
    )
    .await
}

async fn execute_prompt_with_approval_io<Open, Interrupt>(
    gateway: &Arc<MinimalRuntimeGateway>,
    events: &mut mpsc::UnboundedReceiver<RuntimeEventEnvelope>,
    session_id: &str,
    prompt: &str,
    output: &mut impl Write,
    error: &mut impl Write,
    interaction: ApprovalInteraction<Open, Interrupt>,
) -> i32
where
    Open: FnMut() -> io::Result<ApprovalTerminal>,
    Interrupt: std::future::Future<Output = io::Result<()>>,
{
    let ApprovalInteraction {
        mut open_terminal,
        interrupt,
        wait_limit,
    } = interaction;
    tokio::pin!(interrupt);
    let mut renderer = CliRenderer::new(TerminalStyle::new(TtyProfile::detect()));
    let run = match gateway
        .start_run(RunStartRequest {
            session_id: session_id.into(),
            user_message_id: uuid::Uuid::new_v4().to_string(),
            prompt: prompt.into(),
        })
        .await
    {
        Ok(run) => run,
        Err(runtime_error) => {
            let _ = renderer.runtime_failure(error, &runtime_error);
            return EXIT_RUNTIME_ERROR;
        }
    };

    let mut pending_approval: Option<PendingApproval> = None;
    loop {
        let deadline = pending_approval.as_ref().map(|pending| pending.deadline);
        let envelope = tokio::select! {
            envelope = events.recv() => envelope,
            signal_result = &mut interrupt => {
                if let Some(pending) = pending_approval.take() {
                    let resolution = approval_resolution(&pending.envelope, &pending.request, PermissionDecision::Deny, PermissionDenyReason::Cancelled);
                    drop(pending);
                    match tokio::time::timeout(
                        Duration::from_secs(2),
                        gateway.resolve_permission(resolution),
                    )
                    .await
                    {
                        Ok(Ok(_)) => {}
                        _ => {
                            let _ = writeln!(
                                error,
                                "Ctrl-C 时拒绝审批的结果未知；该决定可能已送达，请检查实际状态。"
                            );
                        }
                    }
                }
                if let Err(runtime_error) = cancel_cli_run(gateway, session_id, &run.run_id).await {
                    let _ = renderer.runtime_failure(error, &runtime_error);
                    return EXIT_RUNTIME_ERROR;
                }
                if signal_result.is_err() {
                    let _ = renderer.failure(error, "无法监听 Ctrl-C");
                    return EXIT_RUNTIME_ERROR;
                }
                let _ = writeln!(error, "已提交运行取消请求；最终状态仍以 Runtime 事件为准。");
                return EXIT_INTERRUPTED;
            }
            _ = approval_expired(deadline) => {
                if let Some(pending) = pending_approval.take() {
                    let resolution = approval_resolution(&pending.envelope, &pending.request, PermissionDecision::Deny, PermissionDenyReason::TimedOut);
                    drop(pending);
                    match tokio::time::timeout(Duration::from_secs(2), gateway.resolve_permission(resolution)).await {
                        Ok(Ok(receipt)) => match approval_receipt_outcome(PermissionDecision::Deny, receipt.status) {
                            ApprovalReceiptOutcome::Denied => {
                                renderer.mark_tool_not_executed();
                                let _ = writeln!(error, "审批等待已超时，未提交批准。");
                            }
                            ApprovalReceiptOutcome::Duplicate => {
                                renderer.mark_tool_not_executed();
                                let _ = writeln!(error, "审批等待已超时；该审批已处理，本次未重复提交。");
                            }
                            ApprovalReceiptOutcome::Uncertain(message) => {
                                let _ = renderer.failure(error, message);
                                let _ = writeln!(error, "运行状态未知；正在请求取消，请检查实际状态。");
                                let _ = cancel_cli_run(gateway, session_id, &run.run_id).await;
                                return EXIT_RUNTIME_ERROR;
                            }
                            _ => unreachable!("拒绝回执不会是批准或重复批准"),
                        },
                        result => {
                            if let Ok(Err(runtime_error)) = result {
                                let _ = renderer.runtime_failure(error, &runtime_error);
                            } else {
                                let _ = renderer.failure(error, "提交超时拒绝时未收到响应");
                            }
                            let _ = writeln!(error, "运行状态未知；决定可能已送达，请检查实际状态。");
                            let _ = cancel_cli_run(gateway, session_id, &run.run_id).await;
                            return EXIT_RUNTIME_ERROR;
                        }
                    }
                }
                continue;
            }
            input = read_pending_approval(&mut pending_approval) => {
                let Some(pending) = pending_approval.take() else { continue };
                let (decision, reason) = if tokio::time::Instant::now() >= pending.deadline {
                    (PermissionDecision::Deny, PermissionDenyReason::TimedOut)
                } else {
                    match input {
                        Ok(PermissionDecision::AllowOnce) => (PermissionDecision::AllowOnce, PermissionDenyReason::UserDenied),
                        Ok(PermissionDecision::Deny) => (PermissionDecision::Deny, PermissionDenyReason::UserDenied),
                        Err(_) => (PermissionDecision::Deny, PermissionDenyReason::PresenterFailed),
                    }
                };
                let resolution = approval_resolution(&pending.envelope, &pending.request, decision, reason);
                drop(pending);
                let submission = wait_for_approval_submission(
                    gateway.resolve_permission(resolution),
                    &mut interrupt,
                    Duration::from_secs(15),
                ).await;
                match submission {
                    ApprovalSubmission::Finished(Ok(receipt)) => {
                        match approval_receipt_outcome(decision, receipt.status) {
                            ApprovalReceiptOutcome::Accepted => {
                                let _ = writeln!(error, "已提交本次批准，执行结果请查看后续消息。");
                            }
                            ApprovalReceiptOutcome::Denied => {
                                renderer.mark_tool_not_executed();
                                let _ = writeln!(error, "已提交拒绝。");
                            }
                            ApprovalReceiptOutcome::Duplicate => {
                                if decision == PermissionDecision::Deny {
                                    renderer.mark_tool_not_executed();
                                }
                                let _ = writeln!(error, "该审批已处理，本次输入未重复提交。");
                            }
                            ApprovalReceiptOutcome::Uncertain(message) => {
                                let _ = renderer.failure(error, message);
                                let _ = writeln!(error, "运行状态未知；正在请求取消，请检查实际状态。");
                                let _ = cancel_cli_run(gateway, session_id, &run.run_id).await;
                                return EXIT_RUNTIME_ERROR;
                            }
                        }
                    }
                    outcome => {
                        let interrupted = matches!(&outcome, ApprovalSubmission::Interrupted(Ok(())));
                        match outcome {
                            ApprovalSubmission::Finished(Err(runtime_error)) => { let _ = renderer.runtime_failure(error, &runtime_error); }
                            ApprovalSubmission::Interrupted(Err(_)) => { let _ = renderer.failure(error, "无法监听 Ctrl-C"); }
                            ApprovalSubmission::Interrupted(Ok(())) => { let _ = renderer.failure(error, "审批提交被中断"); }
                            ApprovalSubmission::TimedOut => { let _ = renderer.failure(error, "等待审批回执超时"); }
                            ApprovalSubmission::Finished(Ok(_)) => unreachable!(),
                        }
                        let _ = writeln!(error, "审批结果未知，决定可能已送达；取消运行不能保证撤销已执行的操作，请检查实际状态。");
                        if let Err(runtime_error) = cancel_cli_run(gateway, session_id, &run.run_id).await {
                            let _ = renderer.runtime_failure(error, &runtime_error);
                        }
                        return if interrupted { EXIT_INTERRUPTED } else { EXIT_RUNTIME_ERROR };
                    }
                }
                continue;
            }
        };
        let Some(envelope) = envelope else { break };
        if envelope.run_id.as_deref() != Some(run.run_id.as_str()) {
            continue;
        }
        match &envelope.event {
            RuntimeEvent::PermissionRequested { request } => {
                if pending_approval.is_some() {
                    let _ = renderer.failure(error, "同时收到多个审批请求，已取消本次执行");
                    pending_approval.take();
                    let _ = cancel_cli_run(gateway, session_id, &run.run_id).await;
                    return EXIT_RUNTIME_ERROR;
                }
                let timeout = approval_timeout(request).map(|timeout| timeout.min(wait_limit));
                let terminal = timeout.and_then(|_| time_approval_target(request)).and_then(|target| {
                    let terminal = open_terminal().ok()?;
                    renderer.status.clear(error).ok()?;
                    let preserved = match target.len() {
                        8 => "保留执行时的日期",
                        10 => "保留执行时的时分秒",
                        _ => "使用系统当前时区",
                    };
                    terminal.prompt(&format!("时间设置审批：关闭 NTP 自动校时并设置为 {target}（{preserved}）。成功后自动校时将保持关闭；取消不会修改设置。\n本次最多等待 {} 秒，仅本次生效。确认继续？请输入 y 并回车 [y/N] ", timeout?.as_secs())).ok()?;
                    Some(terminal)
                });
                if let (Some(terminal), Some(timeout)) = (terminal, timeout) {
                    pending_approval = Some(PendingApproval {
                        envelope: envelope.clone(),
                        request: request.clone(),
                        terminal,
                        deadline: tokio::time::Instant::now() + timeout,
                    });
                } else {
                    let _ = renderer.status.clear(error);
                    let _ = writeln!(
                        error,
                        "此审批未受 CLI 支持、已过期或无法交互确认，尝试拒绝。"
                    );
                    if !request.can_deny {
                        let _ = cancel_cli_run(gateway, session_id, &run.run_id).await;
                        return EXIT_RUNTIME_ERROR;
                    }
                    let resolution = approval_resolution(
                        &envelope,
                        request,
                        PermissionDecision::Deny,
                        PermissionDenyReason::Cancelled,
                    );
                    match tokio::time::timeout(
                        Duration::from_secs(2),
                        gateway.resolve_permission(resolution),
                    )
                    .await
                    {
                        Ok(Ok(receipt)) => {
                            match approval_receipt_outcome(PermissionDecision::Deny, receipt.status)
                            {
                                ApprovalReceiptOutcome::Denied
                                | ApprovalReceiptOutcome::Duplicate => {
                                    renderer.mark_tool_not_executed()
                                }
                                ApprovalReceiptOutcome::Uncertain(message) => {
                                    let _ = renderer.failure(error, message);
                                    let _ = writeln!(
                                        error,
                                        "运行状态未知；正在请求取消，请检查实际状态。"
                                    );
                                    let _ = cancel_cli_run(gateway, session_id, &run.run_id).await;
                                    return EXIT_RUNTIME_ERROR;
                                }
                                _ => unreachable!("自动拒绝回执不会是批准或重复批准"),
                            }
                        }
                        Ok(Err(runtime_error)) => {
                            let _ = renderer.runtime_failure(error, &runtime_error);
                            let _ = writeln!(error, "拒绝结果未知；正在请求取消，请检查实际状态。");
                            let _ = cancel_cli_run(gateway, session_id, &run.run_id).await;
                            return EXIT_RUNTIME_ERROR;
                        }
                        Err(_) => {
                            let _ = renderer.failure(error, "提交拒绝时未收到回执");
                            let _ = writeln!(error, "拒绝结果未知；正在请求取消，请检查实际状态。");
                            let _ = cancel_cli_run(gateway, session_id, &run.run_id).await;
                            return EXIT_RUNTIME_ERROR;
                        }
                    }
                }
            }
            RuntimeEvent::PermissionResolved {
                request_id,
                decision,
            } if pending_approval
                .as_ref()
                .is_some_and(|pending| pending.request.request_id == *request_id) =>
            {
                pending_approval.take();
                if *decision == PermissionDecision::Deny {
                    renderer.mark_tool_not_executed();
                    let _ = writeln!(error, "审批已拒绝；相关操作未执行。");
                } else {
                    let _ = writeln!(error, "审批已在其他位置处理。");
                }
            }
            RuntimeEvent::RunCompleted { .. }
            | RuntimeEvent::RunCancelled { .. }
            | RuntimeEvent::RunFailed { .. } => {
                if matches!(&envelope.event, RuntimeEvent::RunCompleted { .. })
                    && pending_approval.take().is_some()
                {
                    renderer.mark_tool_not_executed();
                    let _ = writeln!(error, "运行结束时审批仍未完成；相关操作未执行。");
                } else {
                    pending_approval.take();
                }
                if let Err(io_error) = renderer.render(&envelope.event, output, error) {
                    let _ = renderer.failure(error, io_error);
                    return EXIT_RUNTIME_ERROR;
                }
                return if matches!(envelope.event, RuntimeEvent::RunCancelled { .. }) {
                    EXIT_INTERRUPTED
                } else if matches!(envelope.event, RuntimeEvent::RunFailed { .. }) {
                    EXIT_RUNTIME_ERROR
                } else {
                    EXIT_SUCCESS
                };
            }
            _ => {
                if let Err(io_error) = renderer.render(&envelope.event, output, error) {
                    let _ = renderer.failure(error, io_error);
                    return EXIT_RUNTIME_ERROR;
                }
            }
        }
    }
    let _ = renderer.failure(error, "Agent Runtime 事件流意外结束");
    EXIT_RUNTIME_ERROR
}

pub fn run_cli_from_env() -> i32 {
    let mut args = std::env::args_os().collect::<Vec<_>>();
    if args.get(1).and_then(|arg| arg.to_str()) == Some("--cli") {
        args.remove(1);
    }
    let mut error = io::stderr();
    let parsed = match parse_args(args, &mut error) {
        Ok(args) => args,
        Err(exit_code) => return exit_code,
    };
    // `--doctor` 在**取控制权、解析交接、创建数据目录之前**就处理：诊断要能在 GUI 正持有
    // lease 时跑，要能在 Runtime 已经挂掉时跑，也要能在数据目录本身有问题时跑。
    //
    // 顺序在这里是有意义的，不只是省事：
    // - 不碰 `BIBIT_CLI_HANDOFF`：读交接文件会把它删掉，诊断不该消耗 GUI 的交接，
    //   更不该因为那个文件无效而回报一个与「环境诊断」无关的失败。
    // - 不调 `resolve_runtime_cwd`：那个函数会创建数据目录并在失败时返回错误。
    //   「数据目录建不出来」恰恰是诊断最该报告的一项，在这里早退会让用户看不到环境全貌；
    //   目录不存在时就如实报告「不可写、目录树为空」。
    if parsed.doctor {
        let mut output = io::stdout();
        let data_root = runtime_data_root();
        let workspace = data_root.join("runtime").join("hermes");
        return run_doctor(&data_root, &workspace, &mut output);
    }
    let inherited_handoff = std::env::var_os(CLI_HANDOFF_ENV).map(PathBuf::from);
    std::env::remove_var(CLI_HANDOFF_ENV);
    let gui_handoff = parsed.handoff.is_some() || inherited_handoff.is_some();
    let handoff = match explicit_handoff(&parsed, inherited_handoff) {
        Ok(handoff) => handoff,
        Err(message) => {
            let _ = writeln!(error, "错误：{message}");
            return EXIT_RUNTIME_ERROR;
        }
    };
    let mut output = io::stdout();
    let data_root = runtime_data_root();
    let runtime_cwd = match crate::runtime::cwd::resolve_runtime_cwd(&data_root) {
        Ok(path) => path,
        Err(runtime_error) => {
            let _ = writeln!(
                error,
                "错误 [{}]：{}",
                runtime_error.code.code_as_str(),
                runtime_error.message
            );
            return EXIT_RUNTIME_ERROR;
        }
    };
    let (event_tx, mut event_rx) = mpsc::unbounded_channel();
    let sink = Arc::new(CliRuntimeEventSink::new(event_tx));
    let gateway = match MinimalRuntimeGateway::production_default(runtime_cwd.clone(), sink) {
        Ok(gateway) => gateway,
        Err(runtime_error) => {
            let _ = writeln!(
                error,
                "错误 [{}]：{}",
                runtime_error.code.code_as_str(),
                runtime_error.message
            );
            return EXIT_RUNTIME_ERROR;
        }
    };
    let runtime = match tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
    {
        Ok(runtime) => runtime,
        Err(runtime_error) => {
            let _ = writeln!(error, "错误：{runtime_error}");
            return EXIT_RUNTIME_ERROR;
        }
    };
    runtime.block_on(async {
        let _controller = match crate::runtime::controller::ControllerLease::acquire(&data_root) {
            Ok(lease) => lease,
            Err(runtime_error) => {
                let _ = writeln!(
                    error,
                    "错误 [{}]：{}",
                    runtime_error.code.code_as_str(),
                    runtime_error.message
                );
                return EXIT_RUNTIME_ERROR;
            }
        };
        let snapshot = match gateway.start().await {
            Ok(snapshot) if snapshot.status == RuntimeStatus::Ready => snapshot,
            Ok(snapshot) => {
                let _ = writeln!(error, "错误：Agent Runtime 状态为 {:?}", snapshot.status);
                return EXIT_RUNTIME_ERROR;
            }
            Err(runtime_error) => {
                let _ = writeln!(
                    error,
                    "错误 [{}]：{}",
                    runtime_error.code.code_as_str(),
                    runtime_error.message
                );
                return EXIT_RUNTIME_ERROR;
            }
        };
        let session_id: String = if let Some(handoff) = handoff.as_ref() {
            let sessions = match gateway.list_sessions().await {
                Ok(sessions) => sessions,
                Err(runtime_error) => {
                    let _ = writeln!(
                        error,
                        "错误 [{}]：{}",
                        runtime_error.code.code_as_str(),
                        runtime_error.message
                    );
                    let _ = gateway.stop().await;
                    return EXIT_RUNTIME_ERROR;
                }
            };
            let validation = if gui_handoff {
                // runtime_cli_handoff already checked the GUI epoch immediately
                // before creating this protected one-shot file. This CLI owns a
                // new Gateway and therefore has a different client epoch.
                validate_gui_handoff(handoff, &gateway.target_id(), &sessions)
            } else {
                validate_handoff(
                    handoff,
                    &gateway.target_id(),
                    snapshot.runtime_epoch.as_deref(),
                    &sessions,
                )
            };
            if let Err(message) = validation {
                let _ = writeln!(error, "错误：{message}");
                let _ = gateway.stop().await;
                return EXIT_RUNTIME_ERROR;
            }
            if let Err(runtime_error) = gateway.restore_session(&handoff.session_id).await {
                let _ = writeln!(
                    error,
                    "错误 [{}]：{}",
                    runtime_error.code.code_as_str(),
                    runtime_error.message
                );
                let _ = gateway.stop().await;
                return EXIT_RUNTIME_ERROR;
            }
            let _ = writeln!(output, "已恢复 Session {}", handoff.session_id);
            if parsed.agent.is_some() {
                let _ = writeln!(output, "--agent 仅用于新建会话，恢复既有会话时已忽略");
            }
            if !handoff.draft.is_empty() {
                let _ = writeln!(output, "未发送草稿：{}", handoff.draft);
            }
            handoff.session_id.clone()
        } else {
            let agents = match gateway.list_agents().await {
                Ok(agents) => agents,
                Err(runtime_error) => {
                    let _ = writeln!(
                        error,
                        "错误 [{}]：{}",
                        runtime_error.code.code_as_str(),
                        runtime_error.message
                    );
                    let _ = gateway.stop().await;
                    return EXIT_RUNTIME_ERROR;
                }
            };
            let agent_id = match resolve_agent(&agents, parsed.agent.as_deref()) {
                Ok(agent_id) => agent_id,
                Err(message) => {
                    let _ = writeln!(error, "错误：{message}");
                    let _ = gateway.stop().await;
                    return EXIT_RUNTIME_ERROR;
                }
            };
            let session_id = new_cli_session_id();
            if let Err(runtime_error) = gateway
                .create_session(
                    SessionCreateRequest {
                        agent_id: Some(agent_id),
                        session_id: session_id.clone(),
                        title: None,
                    },
                    runtime_cwd,
                )
                .await
            {
                let _ = writeln!(
                    error,
                    "错误 [{}]：{}",
                    runtime_error.code.code_as_str(),
                    runtime_error.message
                );
                let _ = gateway.stop().await;
                return EXIT_RUNTIME_ERROR;
            }
            session_id
        };

        if !parsed.prompt.is_empty() {
            let code = execute_prompt(
                &gateway,
                &mut event_rx,
                &session_id,
                &parsed.prompt.join(" "),
                &mut output,
                &mut error,
            )
            .await;
            let _ = gateway.stop().await;
            return code;
        }

        if !io::stdin().is_terminal() {
            let mut input = String::new();
            if let Err(io_error) = io::stdin().read_to_string(&mut input) {
                let _ = writeln!(error, "错误：{io_error}");
                let _ = gateway.stop().await;
                return EXIT_RUNTIME_ERROR;
            }
            let Some(prompt) = prompt_from_piped_input(&input) else {
                let _ = gateway.stop().await;
                return EXIT_SUCCESS;
            };
            let code = execute_prompt(
                &gateway,
                &mut event_rx,
                &session_id,
                &prompt,
                &mut output,
                &mut error,
            )
            .await;
            let _ = gateway.stop().await;
            return code;
        }

        loop {
            if write!(output, "bibit> ")
                .and_then(|_| output.flush())
                .is_err()
            {
                let _ = gateway.stop().await;
                return EXIT_RUNTIME_ERROR;
            }
            let input = tokio::task::spawn_blocking(|| {
                let stdin = io::stdin();
                read_interactive_input(&mut stdin.lock())
            })
            .await;
            let prompt = match input {
                Ok(Ok(InteractiveInput::Eof | InteractiveInput::Exit)) => {
                    let _ = gateway.stop().await;
                    return EXIT_SUCCESS;
                }
                Ok(Ok(InteractiveInput::Empty)) => continue,
                Ok(Ok(InteractiveInput::Prompt(prompt))) => prompt,
                Ok(Err(io_error)) => {
                    let _ = writeln!(error, "错误：无法读取标准输入：{io_error}");
                    let _ = gateway.stop().await;
                    return EXIT_RUNTIME_ERROR;
                }
                Err(join_error) => {
                    let _ = writeln!(error, "错误：无法读取标准输入：{join_error}");
                    let _ = gateway.stop().await;
                    return EXIT_RUNTIME_ERROR;
                }
            };
            let code = execute_prompt(
                &gateway,
                &mut event_rx,
                &session_id,
                &prompt,
                &mut output,
                &mut error,
            )
            .await;
            if code != EXIT_SUCCESS {
                let _ = gateway.stop().await;
                return code;
            }
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cli_handoff_registry_tracks_one_process_per_session() {
        let registry = CliHandoffRegistry::default();
        {
            let mut map = registry.0.lock().unwrap();
            map.insert("session-a".into(), 111);
            map.insert("session-b".into(), 222);
        }

        // 同一会话再次交接时应复用登记表中的 pid，而不是再起一个终端。
        let existing = registry.0.lock().unwrap().get("session-a").copied();
        assert_eq!(existing, Some(111));
        assert_eq!(registry.0.lock().unwrap().len(), 2);
    }

    #[test]
    fn cli_handoff_status_distinguishes_live_and_dead_processes() {
        assert!(process_alive(std::process::id()));
        // 超过默认 pid_max 的编号不会命中任何进程；kill 只探测、不发信号。
        assert!(!process_alive(4_194_305));
    }

    #[test]
    fn cli_handoff_finished_payload_serializes_as_camel_case() {
        let payload = CliHandoffFinished {
            session_id: "session-a".into(),
            pid: 7,
            exit_code: Some(0),
        };

        let json = serde_json::to_value(&payload).unwrap();
        assert_eq!(json["sessionId"], "session-a");
        assert_eq!(json["pid"], 7);
        assert_eq!(json["exitCode"], 0);
    }
    use crate::runtime::driver::{
        DriverEvent, DriverLifecycleEvent, DriverPermissionRequest, DriverPromptRequest,
        DriverSessionId, DriverStart, RuntimeDriver,
    };
    use crate::runtime::{
        PermissionAction, PermissionActionKind, RuntimeError, RuntimeErrorCode, RuntimeEvent,
    };
    use async_trait::async_trait;
    use std::io::BufRead;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

    fn time_permission() -> PermissionRequest {
        PermissionRequest {
            request_id: "run:approval".into(),
            tool_call_id: "tool-1".into(),
            title: "审批".into(),
            description: "设置系统时间".into(),
            tool_name: "disable_ntp_and_set_time".into(),
            input_summary: Some(serde_json::json!([{
                "kind": "system",
                "name": "disable_ntp_and_set_time",
                "arguments": {"datetime": "2026-11-11 14:30:00"},
                "allowed_decisions": ["approve", "reject"]
            }])),
            can_allow_once: true,
            can_deny: true,
            actions: Some(vec![PermissionAction {
                kind: PermissionActionKind::Tool,
                name: "disable_ntp_and_set_time".into(),
                summary: "设置系统时间".into(),
            }]),
            action_set_digest: Some("a".repeat(64)),
            has_unsupported_decision: false,
            expires_at: "2099-01-01T00:00:00Z".into(),
        }
    }

    #[test]
    fn runtime_time_approval_survives_http_and_gateway_mapping() {
        // Mirrors both time approval paths in Runtime dd8ef927: the session event
        // preserves the RunEvent payload without changing its actions.
        let event = serde_json::json!({
            "type": "approval/requested",
            "data": {
                "approval_id": "approval-1",
                "kind": "disable_ntp_and_set_time",
                "expires_at": "2099-01-01T00:00:00Z",
                "title": "关闭自动校时并设置时间",
                "description": "关闭自动校时并设置时间",
                "actions": [{
                    "kind": "system",
                    "name": "disable_ntp_and_set_time",
                    "arguments": {"datetime": "15:30:00"},
                    "description": "关闭自动校时并设置时间",
                    "allowed_decisions": ["approve", "reject"]
                }]
            }
        });
        let driver_event = super::super::bianbu_http::map_session_event("run-1", &event).unwrap();
        let RuntimeEvent::PermissionRequested { request } =
            super::super::gateway::map_driver_event(driver_event, true)
        else {
            panic!("expected a permission request");
        };
        assert_eq!(time_approval_target(&request), Some("15:30:00"));
        assert!(request.action_set_digest.is_some());
    }

    #[tokio::test]
    async fn approval_submission_reports_receipt_interrupt_and_timeout() {
        let pending_interrupt = std::future::pending::<io::Result<()>>();
        assert!(matches!(
            wait_for_approval_submission(async { 42 }, pending_interrupt, Duration::from_secs(1))
                .await,
            ApprovalSubmission::Finished(42)
        ));
        assert!(matches!(
            wait_for_approval_submission(
                std::future::pending::<()>(),
                async { Ok(()) },
                Duration::from_secs(1)
            )
            .await,
            ApprovalSubmission::Interrupted(Ok(()))
        ));
        assert!(matches!(
            wait_for_approval_submission(
                std::future::pending::<()>(),
                std::future::pending::<io::Result<()>>(),
                Duration::ZERO
            )
            .await,
            ApprovalSubmission::TimedOut
        ));
    }

    const TOOL_CALL_ID: &str = "tool-time";

    /// 最小 fake RuntimeDriver：`prompt` 时投递一条审批请求，收到决定后补上工具结果
    /// 与运行完成，让 `execute_prompt_with_approval_io` 走完整的主循环而不是只测
    /// 某个辅助函数。`followups_on_resolve` 为 false 时由测试自己投递后续事件。
    struct CliApprovalDriver {
        request: Mutex<Option<DriverPermissionRequest>>,
        decisions: Mutex<Vec<(String, PermissionDecision)>>,
        lifecycle: Mutex<Vec<mpsc::UnboundedSender<DriverLifecycleEvent>>>,
        run: Mutex<Option<(String, mpsc::UnboundedSender<DriverEvent>)>>,
        followups_sent: AtomicBool,
        followups_on_resolve: bool,
        cancel_calls: AtomicUsize,
    }

    impl CliApprovalDriver {
        fn new(request: DriverPermissionRequest) -> Self {
            Self::with_followups(request, true)
        }

        fn without_followups(request: DriverPermissionRequest) -> Self {
            Self::with_followups(request, false)
        }

        fn with_followups(request: DriverPermissionRequest, followups_on_resolve: bool) -> Self {
            Self {
                request: Mutex::new(Some(request)),
                decisions: Mutex::new(Vec::new()),
                lifecycle: Mutex::new(Vec::new()),
                run: Mutex::new(None),
                followups_sent: AtomicBool::new(false),
                followups_on_resolve,
                cancel_calls: AtomicUsize::new(0),
            }
        }

        /// 从测试线程直接向当前 run 投递 driver 事件（“别处已解决/过期”场景）。
        fn send_event(&self, build: impl FnOnce(&str) -> DriverEvent) {
            if let Some((run_id, sender)) = self
                .run
                .lock()
                .unwrap()
                .as_ref()
                .map(|(run_id, sender)| (run_id.clone(), sender.clone()))
            {
                let _ = sender.send(build(&run_id));
            }
        }
    }

    #[async_trait]
    impl RuntimeDriver for CliApprovalDriver {
        async fn check(&self) -> Result<(), RuntimeError> {
            Ok(())
        }

        async fn start(&self) -> Result<DriverStart, RuntimeError> {
            let (sender, receiver) = mpsc::unbounded_channel();
            self.lifecycle.lock().unwrap().push(sender);
            Ok(DriverStart {
                lifecycle_events: receiver,
            })
        }

        async fn stop(&self) -> Result<(), RuntimeError> {
            self.lifecycle.lock().unwrap().clear();
            Ok(())
        }

        async fn create_session(
            &self,
            _session_id: &str,
            _title: Option<&str>,
            _cwd: PathBuf,
        ) -> Result<DriverSessionId, RuntimeError> {
            Ok("cli-driver-session".into())
        }

        async fn prompt(
            &self,
            request: DriverPromptRequest,
        ) -> Result<mpsc::UnboundedReceiver<DriverEvent>, RuntimeError> {
            let (sender, receiver) = mpsc::unbounded_channel();
            self.run
                .lock()
                .unwrap()
                .replace((request.run_id.clone(), sender.clone()));
            let permission = self
                .request
                .lock()
                .unwrap()
                .clone()
                .expect("approval fixture is configured once");
            sender
                .send(DriverEvent::PermissionRequested {
                    run_id: request.run_id,
                    request: permission,
                })
                .unwrap();
            Ok(receiver)
        }

        async fn cancel(&self, _session_id: &str, _run_id: &str) -> Result<(), RuntimeError> {
            self.cancel_calls.fetch_add(1, Ordering::SeqCst);
            Ok(())
        }

        async fn resolve_permission(
            &self,
            request_id: &str,
            decision: PermissionDecision,
        ) -> Result<(), RuntimeError> {
            self.decisions
                .lock()
                .unwrap()
                .push((request_id.to_owned(), decision));
            if self.followups_on_resolve && !self.followups_sent.swap(true, Ordering::SeqCst) {
                if let Some((run_id, sender)) = self
                    .run
                    .lock()
                    .unwrap()
                    .as_ref()
                    .map(|(run_id, sender)| (run_id.clone(), sender.clone()))
                {
                    let (result, error): (Option<serde_json::Value>, Option<String>) =
                        match decision {
                            PermissionDecision::AllowOnce => {
                                (Some(serde_json::json!({"changed": true})), None)
                            }
                            PermissionDecision::Deny => (None, Some("时间设置被拒绝".into())),
                        };
                    let _ = sender.send(DriverEvent::ToolCompleted {
                        run_id: run_id.clone(),
                        tool_call_id: TOOL_CALL_ID.into(),
                        result,
                        error,
                    });
                    let _ = sender.send(DriverEvent::Completed {
                        run_id,
                        stop_reason: "end_turn".into(),
                    });
                }
            }
            Ok(())
        }

        async fn cancel_permission(&self, _request_id: &str) -> Result<(), RuntimeError> {
            Ok(())
        }
    }

    /// 时间动作 + 第二个系统动作的混合审批：`time_approval_target` 会拒绝整批，
    /// 便于在无 tty 的环境里确定性进入主循环的「无法展示审批」分支。
    fn unpresentable_time_approval_request() -> DriverPermissionRequest {
        DriverPermissionRequest {
            request_id: "permission-mixed".into(),
            tool_call_id: TOOL_CALL_ID.into(),
            title: "设置系统时间".into(),
            description: "关闭自动校时并设置时间，同时执行其他系统操作".into(),
            tool_name: "disable_ntp_and_set_time".into(),
            input_summary: Some(serde_json::json!([
                {
                    "kind": "system",
                    "name": "disable_ntp_and_set_time",
                    "arguments": {"datetime": "2026-11-11 14:30:00"},
                    "description": "关闭自动校时并设置时间",
                    "allowed_decisions": ["approve", "reject"]
                },
                {
                    "kind": "system",
                    "name": "reboot",
                    "arguments": {},
                    "description": "重启设备",
                    "allowed_decisions": ["approve", "reject"]
                }
            ])),
            can_allow_once: true,
            can_deny: true,
            unsupported_decisions: Vec::new(),
            allow_once_option_id: Some("allow-once".into()),
            reject_once_option_id: Some("reject-once".into()),
        }
    }

    #[tokio::test]
    async fn execute_prompt_denies_an_unpresentable_time_approval() {
        // 真实 gateway 事件泵 → execute_prompt 主循环。混合动作让 CLI 无法展示
        // 安全审批，进入与「没有 tty」相同的自动拒绝分支；这样不依赖测试运行机
        // 的 stdin 是否为 tty。覆盖限制：单条合法时间请求仍需要注入终端才能测
        // 到 ApprovalTerminal::open 失败本身。
        let driver = Arc::new(CliApprovalDriver::new(unpresentable_time_approval_request()));
        let (event_tx, mut event_rx) = mpsc::unbounded_channel();
        let sink = Arc::new(CliRuntimeEventSink::new(event_tx));
        let gateway = Arc::new(MinimalRuntimeGateway::new(driver.clone(), sink));
        gateway.start().await.expect("fake runtime starts");
        let cwd = std::fs::canonicalize(std::env::current_dir().unwrap()).unwrap();
        gateway
            .create_session(
                SessionCreateRequest {
                    agent_id: None,
                    session_id: "cli-time-session".into(),
                    title: None,
                },
                cwd,
            )
            .await
            .unwrap();

        let mut output = Vec::new();
        let mut error = Vec::new();
        let exit_code = tokio::time::timeout(
            Duration::from_secs(5),
            execute_prompt(
                &gateway,
                &mut event_rx,
                "cli-time-session",
                "把时间设为 2026-11-11 14:30:00",
                &mut output,
                &mut error,
            ),
        )
        .await
        .expect("execute_prompt 必须结束，不能停留在等待终端输入");

        assert_eq!(exit_code, EXIT_SUCCESS, "工具被拒绝后运行仍可正常结束");
        let decisions = driver.decisions.lock().unwrap().clone();
        assert_eq!(
            decisions,
            vec![("permission-mixed".to_owned(), PermissionDecision::Deny)]
        );
        assert!(
            !decisions
                .iter()
                .any(|(_, decision)| *decision == PermissionDecision::AllowOnce),
            "无法展示审批时绝不能提交 Allow：{decisions:?}"
        );

        let stderr = String::from_utf8(error).unwrap();
        assert!(
            stderr.contains("此审批未受 CLI 支持、已过期或无法交互确认，尝试拒绝。"),
            "{stderr}"
        );
        assert!(stderr.contains("工具执行失败：时间设置被拒绝"), "{stderr}");
        assert!(stderr.contains("运行已结束，部分工具执行失败"), "{stderr}");
        assert!(!stderr.contains("已完成"), "拒绝后不能显示成功：{stderr}");
        assert_eq!(
            String::from_utf8(output).unwrap(),
            "\n",
            "stdout 只保留运行结束的换行，不应出现成功正文"
        );
    }

    struct CliApprovalHarness {
        gateway: Arc<MinimalRuntimeGateway>,
        driver: Arc<CliApprovalDriver>,
        events: mpsc::UnboundedReceiver<RuntimeEventEnvelope>,
    }

    async fn cli_approval_harness(
        request: DriverPermissionRequest,
        followups_on_resolve: bool,
    ) -> CliApprovalHarness {
        let driver = Arc::new(if followups_on_resolve {
            CliApprovalDriver::new(request)
        } else {
            CliApprovalDriver::without_followups(request)
        });
        let (event_tx, events) = mpsc::unbounded_channel();
        let sink = Arc::new(CliRuntimeEventSink::new(event_tx));
        let gateway = Arc::new(MinimalRuntimeGateway::new(driver.clone(), sink));
        gateway.start().await.expect("fake runtime starts");
        let cwd = std::fs::canonicalize(std::env::current_dir().unwrap()).unwrap();
        gateway
            .create_session(
                SessionCreateRequest {
                    agent_id: None,
                    session_id: "cli-time-session".into(),
                    title: None,
                },
                cwd,
            )
            .await
            .unwrap();
        CliApprovalHarness {
            gateway,
            driver,
            events,
        }
    }

    /// 单条真实时间动作：与 Runtime 的 time_confirmation 载荷同形，能够进入 CLI 终端审批。
    fn time_approval_request(request_id: &str) -> DriverPermissionRequest {
        DriverPermissionRequest {
            request_id: request_id.into(),
            tool_call_id: TOOL_CALL_ID.into(),
            title: "设置系统时间".into(),
            description: "关闭自动校时并设置时间".into(),
            tool_name: "disable_ntp_and_set_time".into(),
            input_summary: Some(serde_json::json!([{
                "kind": "system",
                "name": "disable_ntp_and_set_time",
                "arguments": {"datetime": "2026-11-11 14:30:00"},
                "description": "关闭自动校时并设置时间",
                "allowed_decisions": ["approve", "reject"]
            }])),
            can_allow_once: true,
            can_deny: true,
            unsupported_decisions: Vec::new(),
            allow_once_option_id: Some("allow-once".into()),
            reject_once_option_id: Some("reject-once".into()),
        }
    }

    async fn run_execute_prompt<Open, Interrupt>(
        harness: CliApprovalHarness,
        interaction: ApprovalInteraction<Open, Interrupt>,
        what: &str,
    ) -> (i32, Arc<CliApprovalDriver>, Vec<u8>, Vec<u8>)
    where
        Open: FnMut() -> io::Result<ApprovalTerminal>,
        Interrupt: std::future::Future<Output = io::Result<()>>,
    {
        let CliApprovalHarness {
            gateway,
            driver,
            mut events,
        } = harness;
        let mut output = Vec::new();
        let mut error = Vec::new();
        let code = tokio::time::timeout(
            Duration::from_secs(5),
            execute_prompt_with_approval_io(
                &gateway,
                &mut events,
                "cli-time-session",
                "把时间设为 2026-11-11 14:30:00",
                &mut output,
                &mut error,
                interaction,
            ),
        )
        .await
        .unwrap_or_else(|_| panic!("execute_prompt 必须结束：{what}"));
        (code, driver, output, error)
    }

    #[tokio::test]
    async fn execute_prompt_denies_real_time_approval_when_terminal_open_fails() {
        let harness = cli_approval_harness(time_approval_request("permission-time"), true).await;
        let interaction = ApprovalInteraction {
            open_terminal: || -> io::Result<ApprovalTerminal> {
                Err(io::Error::new(io::ErrorKind::NotConnected, "no terminal"))
            },
            interrupt: std::future::pending::<io::Result<()>>(),
            wait_limit: Duration::from_secs(5),
        };
        let (code, driver, _, error) =
            run_execute_prompt(harness, interaction, "终端打开失败").await;

        assert_eq!(code, EXIT_SUCCESS);
        assert_eq!(
            driver.decisions.lock().unwrap().clone(),
            vec![("permission-time".to_owned(), PermissionDecision::Deny)]
        );
        let stderr = String::from_utf8(error).unwrap();
        assert!(
            stderr.contains("此审批未受 CLI 支持、已过期或无法交互确认，尝试拒绝。"),
            "{stderr}"
        );
        assert!(stderr.contains("工具执行失败：时间设置被拒绝"), "{stderr}");
        assert!(!stderr.contains("已完成"), "{stderr}");
    }

    #[cfg(unix)]
    fn open_pty() -> (std::fs::File, std::fs::File) {
        use std::os::fd::FromRawFd;
        let mut master = -1;
        let mut slave = -1;
        assert_eq!(
            unsafe {
                libc::openpty(
                    &mut master,
                    &mut slave,
                    std::ptr::null_mut(),
                    std::ptr::null(),
                    std::ptr::null(),
                )
            },
            0,
            "openpty 必须成功（不允许跳过）：{}",
            io::Error::last_os_error()
        );
        (unsafe { std::fs::File::from_raw_fd(master) }, unsafe {
            std::fs::File::from_raw_fd(slave)
        })
    }

    #[cfg(unix)]
    fn make_nonblocking(file: &std::fs::File) {
        use std::os::fd::AsRawFd;
        let flags = unsafe { libc::fcntl(file.as_raw_fd(), libc::F_GETFL) };
        assert!(
            flags >= 0,
            "fcntl F_GETFL 失败：{}",
            io::Error::last_os_error()
        );
        assert_eq!(
            unsafe { libc::fcntl(file.as_raw_fd(), libc::F_SETFL, flags | libc::O_NONBLOCK) },
            0,
            "fcntl F_SETFL 失败：{}",
            io::Error::last_os_error()
        );
    }

    #[cfg(unix)]
    fn pty_terminal_opener(slave: std::fs::File) -> impl FnMut() -> io::Result<ApprovalTerminal> {
        let mut slot = Some(slave);
        move || {
            let slave = slot.take().expect("terminal is opened once");
            Ok(ApprovalTerminal {
                file: tokio::io::unix::AsyncFd::new(slave)?,
                input: Vec::new(),
            })
        }
    }

    /// 等提示真正写进 PTY 后再执行 `action`，避免“先写输入再等提示”的竞态。
    #[cfg(unix)]
    fn wait_for_prompt_then(
        mut master: std::fs::File,
        action: impl FnOnce(&mut std::fs::File) + Send + 'static,
    ) -> std::thread::JoinHandle<String> {
        std::thread::spawn(move || {
            let mut collected = String::new();
            let mut buffer = [0u8; 256];
            let deadline = std::time::Instant::now() + Duration::from_secs(4);
            loop {
                if std::time::Instant::now() >= deadline {
                    break;
                }
                match master.read(&mut buffer) {
                    Ok(0) => break,
                    Ok(count) => {
                        collected.push_str(&String::from_utf8_lossy(&buffer[..count]));
                        if collected.contains("y/N") {
                            action(&mut master);
                            break;
                        }
                    }
                    Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(1));
                    }
                    Err(error) => panic!("读取 PTY 提示失败：{error}"),
                }
            }
            collected
        })
    }

    #[cfg(unix)]
    async fn run_pty_approval_scenario(
        answer: &'static str,
    ) -> (i32, Vec<(String, PermissionDecision)>, String, String) {
        let (master, slave) = open_pty();
        make_nonblocking(&master);
        make_nonblocking(&slave);
        // 备份一个 master fd：reader 线程退出后 pty 仍然打开，避免终端读提前遇到 EOF
        // 而误走输入分支。
        let master_guard = master.try_clone().unwrap();
        let reader = wait_for_prompt_then(master, move |master| {
            master.write_all(answer.as_bytes()).unwrap();
            master.write_all(b"\n").unwrap();
        });
        let harness = cli_approval_harness(time_approval_request("permission-pty"), true).await;
        let interaction = ApprovalInteraction {
            open_terminal: pty_terminal_opener(slave),
            interrupt: std::future::pending::<io::Result<()>>(),
            wait_limit: Duration::from_secs(5),
        };
        let (code, driver, _, error) =
            run_execute_prompt(harness, interaction, "PTY y/n 决策").await;
        drop(master_guard);
        let prompt = reader.join().expect("PTY reader must finish");
        let decisions = driver.decisions.lock().unwrap().clone();
        (code, decisions, prompt, String::from_utf8(error).unwrap())
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn execute_prompt_reads_pty_y_and_n_decisions() {
        let (code, decisions, prompt, stderr) = run_pty_approval_scenario("y").await;
        assert_eq!(code, EXIT_SUCCESS);
        assert_eq!(
            decisions,
            vec![("permission-pty".to_owned(), PermissionDecision::AllowOnce)]
        );
        assert!(
            prompt.contains("时间设置审批") && prompt.contains("2026-11-11 14:30:00"),
            "{prompt}"
        );
        assert!(
            stderr.contains("已提交本次批准，执行结果请查看后续消息。"),
            "{stderr}"
        );
        assert!(stderr.contains("已完成"), "{stderr}");

        let (code, decisions, prompt, stderr) = run_pty_approval_scenario("n").await;
        assert_eq!(code, EXIT_SUCCESS);
        assert_eq!(
            decisions,
            vec![("permission-pty".to_owned(), PermissionDecision::Deny)]
        );
        assert!(prompt.contains("时间设置审批"), "{prompt}");
        assert!(stderr.contains("已提交拒绝。"), "{stderr}");
        assert!(stderr.contains("运行已结束，部分工具执行失败"), "{stderr}");
        assert!(!stderr.contains("已完成"), "{stderr}");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn execute_prompt_denies_time_approval_when_wait_limit_expires() {
        let (master, slave) = open_pty();
        make_nonblocking(&master);
        make_nonblocking(&slave);
        // 保持 master 打开但不写入：终端读保持 pending，由 wait_limit 触发超时。
        let _master = master;
        let harness = cli_approval_harness(time_approval_request("permission-timeout"), true).await;
        let interaction = ApprovalInteraction {
            open_terminal: pty_terminal_opener(slave),
            interrupt: std::future::pending::<io::Result<()>>(),
            wait_limit: Duration::from_millis(100),
        };
        let started = std::time::Instant::now();
        let (code, driver, _, error) = run_execute_prompt(harness, interaction, "等待超时").await;

        assert!(
            started.elapsed() < Duration::from_secs(2),
            "wait_limit 必须让主循环很快超时：{:?}",
            started.elapsed()
        );
        assert_eq!(code, EXIT_SUCCESS);
        assert_eq!(
            driver.decisions.lock().unwrap().clone(),
            vec![("permission-timeout".to_owned(), PermissionDecision::Deny)]
        );
        let stderr = String::from_utf8(error).unwrap();
        assert!(stderr.contains("审批等待已超时，未提交批准。"), "{stderr}");
        assert!(!stderr.contains("已提交本次批准"), "{stderr}");
        assert!(stderr.contains("运行已结束，部分工具执行失败"), "{stderr}");
    }

    #[cfg(unix)]
    async fn run_elsewhere_scenario(
        expired: bool,
    ) -> (i32, Vec<(String, PermissionDecision)>, String, String) {
        let request_id = "permission-elsewhere";
        let (master, slave) = open_pty();
        make_nonblocking(&master);
        make_nonblocking(&slave);
        let master_guard = master.try_clone().unwrap();
        let harness = cli_approval_harness(time_approval_request(request_id), false).await;
        let driver_for_thread = harness.driver.clone();
        let request_id_for_thread = request_id.to_owned();
        let reader = wait_for_prompt_then(master, move |_master| {
            if expired {
                driver_for_thread.send_event(|run_id| DriverEvent::PermissionExpired {
                    run_id: run_id.into(),
                    request_id: request_id_for_thread.clone(),
                });
            } else {
                driver_for_thread.send_event(|run_id| DriverEvent::PermissionResolved {
                    run_id: run_id.into(),
                    request_id: request_id_for_thread.clone(),
                    decision: PermissionDecision::Deny,
                });
            }
            driver_for_thread.send_event(|run_id| DriverEvent::Completed {
                run_id: run_id.into(),
                stop_reason: "end_turn".into(),
            });
        });
        let interaction = ApprovalInteraction {
            open_terminal: pty_terminal_opener(slave),
            interrupt: std::future::pending::<io::Result<()>>(),
            wait_limit: Duration::from_secs(5),
        };
        let started = std::time::Instant::now();
        let (code, driver, _, error) =
            run_execute_prompt(harness, interaction, "别处已解决/过期").await;
        drop(master_guard);
        let prompt = reader.join().expect("PTY reader must finish");

        assert!(
            started.elapsed() < Duration::from_secs(2),
            "审批已失效时必须快速退出：{:?}",
            started.elapsed()
        );
        let decisions = driver.decisions.lock().unwrap().clone();
        (code, decisions, prompt, String::from_utf8(error).unwrap())
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn execute_prompt_does_not_submit_when_approval_is_resolved_elsewhere() {
        let (code, decisions, prompt, stderr) = run_elsewhere_scenario(false).await;
        assert_eq!(code, EXIT_SUCCESS);
        assert!(decisions.is_empty(), "不能提交任何决定：{decisions:?}");
        assert!(prompt.contains("时间设置审批"), "{prompt}");
        assert!(stderr.contains("审批已拒绝；相关操作未执行。"), "{stderr}");
        assert!(stderr.contains("运行已结束，部分操作未执行"), "{stderr}");
        assert!(!stderr.contains("已完成"), "{stderr}");

        let (code, decisions, prompt, stderr) = run_elsewhere_scenario(true).await;
        assert_eq!(code, EXIT_SUCCESS);
        assert!(decisions.is_empty(), "不能提交任何决定：{decisions:?}");
        assert!(prompt.contains("时间设置审批"), "{prompt}");
        assert!(stderr.contains("审批已拒绝；相关操作未执行。"), "{stderr}");
        assert!(stderr.contains("运行已结束，部分操作未执行"), "{stderr}");
        assert!(!stderr.contains("已完成"), "{stderr}");
        assert!(
            stderr.contains("Hermes permission request expired and was denied"),
            "{stderr}"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn execute_prompt_denies_time_approval_on_injected_interrupt() {
        let (master, slave) = open_pty();
        make_nonblocking(&master);
        make_nonblocking(&slave);
        // 保持 master 打开，让终端读一直 pending；中断由 open_terminal 发信触发。
        let _master = master;
        let harness = cli_approval_harness(time_approval_request("permission-ctrlc"), false).await;
        let (opened_tx, opened_rx) = tokio::sync::oneshot::channel::<()>();
        let mut terminal_slot = Some(slave);
        let mut opened_signal = Some(opened_tx);
        let interaction = ApprovalInteraction {
            open_terminal: move || -> io::Result<ApprovalTerminal> {
                let slave = terminal_slot.take().expect("terminal is opened once");
                let file = tokio::io::unix::AsyncFd::new(slave)?;
                if let Some(signal) = opened_signal.take() {
                    let _ = signal.send(());
                }
                Ok(ApprovalTerminal {
                    file,
                    input: Vec::new(),
                })
            },
            interrupt: async move {
                let _ = opened_rx.await;
                Ok::<(), io::Error>(())
            },
            wait_limit: Duration::from_secs(5),
        };
        let (code, driver, _, error) =
            run_execute_prompt(harness, interaction, "注入 Ctrl-C").await;

        assert_eq!(code, EXIT_INTERRUPTED);
        assert_eq!(
            driver.decisions.lock().unwrap().clone(),
            vec![("permission-ctrlc".to_owned(), PermissionDecision::Deny)]
        );
        assert!(
            driver.cancel_calls.load(Ordering::SeqCst) >= 1,
            "Ctrl-C 必须取消运行"
        );
        let stderr = String::from_utf8(error).unwrap();
        assert!(stderr.contains("已提交运行取消请求"), "{stderr}");
    }

    #[test]
    fn time_approval_requires_one_safe_action_and_both_decisions() {
        let mut request = time_permission();
        assert_eq!(time_approval_target(&request), Some("2026-11-11 14:30:00"));
        request
            .input_summary
            .as_mut()
            .unwrap()
            .as_array_mut()
            .unwrap()
            .push(serde_json::json!({"name":"other"}));
        assert_eq!(time_approval_target(&request), None);
        let mut request = time_permission();
        request.input_summary.as_mut().unwrap()[0]["allowed_decisions"] =
            serde_json::json!(["approve"]);
        assert_eq!(time_approval_target(&request), None);
        request.input_summary.as_mut().unwrap()[0]["allowed_decisions"] =
            serde_json::json!(["approve", "reject", "unknown"]);
        assert_eq!(time_approval_target(&request), None);
        let mut request = time_permission();
        request.input_summary.as_mut().unwrap()[0]["arguments"]["datetime"] =
            serde_json::json!("14:30\u{1b}[2J");
        assert_eq!(time_approval_target(&request), None);
        let mut request = time_permission();
        request.input_summary.as_mut().unwrap()[0]["name"] = serde_json::json!("other");
        assert_eq!(time_approval_target(&request), None);
        let mut request = time_permission();
        request.input_summary.as_mut().unwrap()[0]["kind"] = serde_json::json!("tool");
        assert_eq!(time_approval_target(&request), None);
        let mut request = time_permission();
        request.actions.as_mut().unwrap()[0].name = "other".into();
        assert_eq!(time_approval_target(&request), None);
        let mut request = time_permission();
        request.has_unsupported_decision = true;
        assert_eq!(time_approval_target(&request), None);
        // 只接受 Runtime 规范化形态；日期/时间必须真实存在，闰秒不是有效 NaiveTime。
        let mut request = time_permission();
        for malformed in ["--------", "2026-02-30", "25:00:00", "year0000", "23:59:60"] {
            request.input_summary.as_mut().unwrap()[0]["arguments"]["datetime"] =
                serde_json::json!(malformed);
            assert_eq!(
                time_approval_target(&request),
                None,
                "必须拒绝不合规的时间形态：{malformed}"
            );
        }
        for valid in [
            "2024-02-29",
            "2026-11-11",
            "14:30:00",
            "2026-11-11T14:30:00",
            "2026-11-11 14:30:00",
        ] {
            request.input_summary.as_mut().unwrap()[0]["arguments"]["datetime"] =
                serde_json::json!(valid);
            assert_eq!(
                time_approval_target(&request),
                Some(valid),
                "必须接受 Runtime 规范化形态：{valid}"
            );
        }
        let mut request = time_permission();
        request.expires_at = "2000-01-01T00:00:00Z".into();
        assert!(approval_timeout(&request).is_none());
        request.expires_at = "invalid".into();
        assert!(approval_timeout(&request).is_none());
    }

    #[test]
    fn cli_approval_resolution_binds_original_identity_and_digest() {
        let request = time_permission();
        let envelope = RuntimeEventEnvelope::new_run_for(
            "runtime",
            "epoch",
            "session",
            "run",
            1,
            RuntimeEvent::PermissionRequested {
                request: request.clone(),
            },
        );
        let allow = approval_resolution(
            &envelope,
            &request,
            PermissionDecision::AllowOnce,
            PermissionDenyReason::UserDenied,
        );
        assert!(allow.validate().is_ok());
        assert_eq!(allow.runtime_instance_id, "runtime:epoch");
        assert_eq!(allow.session_id, "session");
        assert_eq!(allow.thread_id, "session");
        assert_eq!(allow.run_id, "run");
        assert_eq!(allow.request_id, "run:approval");
        assert_eq!(allow.tool_call_id, "tool-1");
        assert_eq!(allow.action_set_digest, request.action_set_digest);
        assert_eq!(allow.reason, None);
        let deny = approval_resolution(
            &envelope,
            &request,
            PermissionDecision::Deny,
            PermissionDenyReason::UserDenied,
        );
        assert!(deny.validate().is_ok());
        assert_eq!(deny.reason, Some(PermissionDenyReason::UserDenied));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn approval_terminal_only_accepts_explicit_y_and_discards_cancelled_input() {
        use std::os::fd::{AsRawFd, FromRawFd};
        let mut master = -1;
        let mut slave = -1;
        assert_eq!(
            unsafe {
                libc::openpty(
                    &mut master,
                    &mut slave,
                    std::ptr::null_mut(),
                    std::ptr::null(),
                    std::ptr::null(),
                )
            },
            0,
            "openpty 必须成功（不允许跳过）：{}",
            io::Error::last_os_error()
        );
        let mut master = unsafe { std::fs::File::from_raw_fd(master) };
        let slave = unsafe { std::fs::File::from_raw_fd(slave) };
        let flags = unsafe { libc::fcntl(slave.as_raw_fd(), libc::F_GETFL) };
        assert!(flags >= 0);
        assert_eq!(
            unsafe { libc::fcntl(slave.as_raw_fd(), libc::F_SETFL, flags | libc::O_NONBLOCK) },
            0
        );
        let next_slave = slave.try_clone().unwrap();
        let mut terminal = ApprovalTerminal {
            file: tokio::io::unix::AsyncFd::new(slave).unwrap(),
            input: Vec::new(),
        };
        master.write_all(b"y\n").unwrap();
        assert_eq!(
            terminal.read_decision().await.unwrap(),
            PermissionDecision::AllowOnce
        );
        terminal.input.clear();
        master.write_all(b"yes\n").unwrap();
        assert_eq!(
            terminal.read_decision().await.unwrap(),
            PermissionDecision::Deny
        );
        terminal.input.clear();
        master.write_all(b"y").unwrap();
        drop(terminal);
        master.write_all(b"\n").unwrap();
        let mut next = ApprovalTerminal {
            file: tokio::io::unix::AsyncFd::new(next_slave).unwrap(),
            input: Vec::new(),
        };
        let result = tokio::time::timeout(std::time::Duration::from_secs(2), next.read_decision())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(result, PermissionDecision::Deny);
    }

    struct FailingReader;

    /// 无颜色的真终端（`NO_COLOR=1` 或 16 色终端）：状态行可见，但不带 ANSI 序列。
    fn plain_terminal_profile() -> TtyProfile {
        TtyProfile {
            terminal: true,
            color: false,
            truecolor: false,
            unicode: true,
            width: 60,
        }
    }

    /// 具备完整能力的终端：24 位色 + Unicode 符号。
    fn colourful_terminal_profile() -> TtyProfile {
        TtyProfile {
            terminal: true,
            color: true,
            truecolor: true,
            unicode: true,
            width: 60,
        }
    }

    fn session(id: &str) -> crate::runtime::RuntimeSession {
        crate::runtime::RuntimeSession {
            running: false,
            waiting: false,
            failed: false,
            completed_unread: false,
            active_run_id: None,
            pending_interaction: None,
            id: id.into(),
            title: "会话".into(),
            agent_id: "agent".into(),
            metadata: Default::default(),
            created_at: 1.0,
            updated_at: 1.0,
            latest_run: None,
        }
    }

    impl Read for FailingReader {
        fn read(&mut self, _buffer: &mut [u8]) -> io::Result<usize> {
            Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "stdin denied",
            ))
        }
    }

    impl BufRead for FailingReader {
        fn fill_buf(&mut self) -> io::Result<&[u8]> {
            Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "stdin denied",
            ))
        }

        fn consume(&mut self, _amount: usize) {}
    }

    #[test]
    fn help_is_rendered_for_cli_users() {
        let mut output = Vec::new();
        let exit_code = parse_args(["bibit", "--help"], &mut output).unwrap_err();

        assert_eq!(exit_code, EXIT_SUCCESS);
        let help = String::from_utf8(output).unwrap();
        assert!(help.contains("BiBit Agent Runtime 命令行入口"));
        assert!(help.contains("--doctor"), "文档里要能发现这个入口：{help}");
    }

    #[test]
    fn the_doctor_flag_stands_alone_and_rejects_a_prompt() {
        let parsed = parse_args(["bibit", "--doctor"], &mut Vec::new()).unwrap();
        assert!(parsed.doctor);
        assert!(parsed.prompt.is_empty());
        // 诊断不建会话，因此不能同时要求恢复某个会话。
        assert!(parsed.session_id.is_none() && parsed.handoff.is_none());

        let mut output = Vec::new();
        let exit_code = parse_args(["bibit", "--doctor", "你好"], &mut output).unwrap_err();
        assert_eq!(exit_code, 2, "参数冲突要走 clap 的用法错误退出码");
        assert!(String::from_utf8(output).unwrap().contains("--doctor"));
    }

    #[test]
    fn the_doctor_flag_refuses_flags_it_would_only_ignore() {
        let parsed = parse_args(["bibit", "--doctor", "--agent", "agent-a"], &mut Vec::new());
        assert!(
            parsed.is_err(),
            "--agent 只影响新建会话，诊断不该静默忽略它"
        );

        // `--mode` 同理：诊断不建会话，没有流式/定稿之分。
        let parsed = parse_args(["bibit", "--doctor", "--mode", "fixed"], &mut Vec::new());
        assert!(parsed.is_err(), "--mode 只影响会话输出，诊断不该静默忽略它");
    }

    #[test]
    fn explicit_session_requires_complete_identity() {
        let mut output = Vec::new();
        assert!(parse_args(
            [
                "bibit",
                "--session-id",
                "session-a",
                "--target-id",
                "target-a",
                "--runtime-epoch",
                "epoch-a",
            ],
            &mut output,
        )
        .is_ok());
        assert!(parse_args(["bibit", "--session-id", "session-a"], &mut output,).is_err());
    }

    #[test]
    fn inherited_handoff_path_is_consumed_once() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("handoff.json");
        let expected = CliHandoff {
            target_id: "target-a".into(),
            runtime_epoch: "epoch-a".into(),
            session_id: "session-a".into(),
            draft: "草稿".into(),
        };
        std::fs::write(&path, serde_json::to_vec(&expected).unwrap()).unwrap();
        let args = parse_args(["bibit"], &mut Vec::new()).unwrap();

        assert_eq!(
            explicit_handoff(&args, Some(path.clone())).unwrap(),
            Some(expected)
        );
        assert!(!path.exists());
    }

    #[test]
    fn handoff_rejects_target_epoch_and_session_mismatch() {
        let handoff = CliHandoff {
            target_id: "target-a".into(),
            runtime_epoch: "epoch-a".into(),
            session_id: "session-a".into(),
            draft: "草稿".into(),
        };
        let sessions = vec![session("session-a")];
        assert!(validate_handoff(&handoff, "target-a", Some("epoch-a"), &sessions).is_ok());
        assert_eq!(
            validate_handoff(&handoff, "target-b", Some("epoch-a"), &sessions).unwrap_err(),
            "Runtime 目标不匹配，拒绝恢复 Session"
        );
        assert_eq!(
            validate_handoff(&handoff, "target-a", Some("epoch-b"), &sessions).unwrap_err(),
            "Runtime epoch 已过期，拒绝恢复 Session"
        );
        assert_eq!(
            validate_handoff(&handoff, "target-a", Some("epoch-a"), &[]).unwrap_err(),
            "指定 Session 不存在，拒绝恢复"
        );
    }

    #[test]
    fn gui_handoff_accepts_a_new_cli_gateway_epoch_but_rechecks_target_and_session() {
        let handoff = CliHandoff {
            target_id: "target-a".into(),
            runtime_epoch: "gui-epoch".into(),
            session_id: "session-a".into(),
            draft: "草稿".into(),
        };
        let sessions = vec![session("session-a")];

        assert!(validate_gui_handoff(&handoff, "target-a", &sessions).is_ok());
        assert_eq!(
            validate_gui_handoff(&handoff, "target-b", &sessions).unwrap_err(),
            "Runtime 目标不匹配，拒绝恢复 Session"
        );
        assert_eq!(
            validate_gui_handoff(&handoff, "target-a", &[]).unwrap_err(),
            "指定 Session 不存在，拒绝恢复"
        );
        assert_eq!(
            validate_handoff(&handoff, "target-a", Some("cli-epoch"), &sessions).unwrap_err(),
            "Runtime epoch 已过期，拒绝恢复 Session"
        );
    }

    #[test]
    fn configured_data_folder_is_preferred_when_env_override_is_missing() {
        let temp = tempfile::tempdir().unwrap();
        let configured = temp.path().join("configured-data");
        let config_path = temp.path().join("BiBit").join("settings.json");
        std::fs::create_dir_all(config_path.parent().unwrap()).unwrap();
        std::fs::write(
            &config_path,
            serde_json::json!({"data_folder": configured}).to_string(),
        )
        .unwrap();

        assert_eq!(
            runtime_data_root_from_paths(None, &config_path, temp.path()),
            configured
        );
    }

    #[test]
    fn empty_piped_input_is_not_a_prompt() {
        assert_eq!(prompt_from_piped_input(" \n\t"), None);
        assert_eq!(prompt_from_piped_input(" 你好 \n"), Some("你好".to_owned()));
    }

    #[test]
    fn interactive_input_distinguishes_prompt_exit_and_eof() {
        assert_eq!(
            read_interactive_input(&mut io::Cursor::new("你好\n".as_bytes())).unwrap(),
            InteractiveInput::Prompt("你好".to_owned())
        );
        assert_eq!(
            read_interactive_input(&mut io::Cursor::new("/exit\n".as_bytes())).unwrap(),
            InteractiveInput::Exit
        );
        assert_eq!(
            read_interactive_input(&mut io::Cursor::new(Vec::<u8>::new())).unwrap(),
            InteractiveInput::Eof
        );
    }

    #[test]
    fn interactive_input_propagates_stdin_errors() {
        let error = read_interactive_input(&mut FailingReader).unwrap_err();

        assert_eq!(error.kind(), io::ErrorKind::PermissionDenied);
        assert_eq!(error.to_string(), "stdin denied");
    }

    #[test]
    fn renders_the_answer_on_stdout_and_the_success_state_on_stderr() {
        let mut renderer = CliRenderer::new(TerminalStyle::new(TtyProfile::plain()));
        let mut output = Vec::new();
        let mut error = Vec::new();
        renderer
            .render(
                &RuntimeEvent::TextDelta {
                    message_id: "assistant-1".into(),
                    delta: "你好".into(),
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

        assert_eq!(String::from_utf8(output.clone()).unwrap(), "你好\n");
        assert_eq!(String::from_utf8(error.clone()).unwrap(), "✓ 已完成\n");
        // BIT-CLI-01：没有终端能力时不得出现 ANSI 序列。
        assert!(!String::from_utf8(output).unwrap().contains('\u{1b}'));
        assert!(!String::from_utf8(error).unwrap().contains('\u{1b}'));
    }

    // 模块内锚点；crate 外的同题回归见 tests/cli_reasoning_stdout.rs（改实现时不会两边一起变绿）。
    #[test]
    fn keeps_reasoning_deltas_out_of_the_answer_stream() {
        let mut renderer = CliRenderer::new(TerminalStyle::new(TtyProfile::plain()));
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
            "推理不得混进 stdout：{stdout}"
        );
    }

    #[test]
    fn renders_structured_runtime_failure_to_error_output() {
        let mut renderer = CliRenderer::new(TerminalStyle::new(TtyProfile::plain()));
        let mut output = Vec::new();
        let mut error = Vec::new();
        renderer
            .render(
                &RuntimeEvent::RunFailed {
                    error: RuntimeError::new(RuntimeErrorCode::ProcessExited, "Hermes 已退出"),
                },
                &mut output,
                &mut error,
            )
            .unwrap();

        assert!(output.is_empty());
        assert_eq!(
            String::from_utf8(error).unwrap(),
            "✗ 执行失败 [process_exited]：Hermes 已退出\n"
        );
    }

    #[test]
    fn an_interrupt_keeps_the_streamed_answer_and_reports_its_own_state() {
        let mut renderer = CliRenderer::new(TerminalStyle::new(TtyProfile::plain()));
        let mut output = Vec::new();
        let mut error = Vec::new();
        renderer
            .render(
                &RuntimeEvent::TextDelta {
                    message_id: "assistant-1".into(),
                    delta: "写到一半".into(),
                },
                &mut output,
                &mut error,
            )
            .unwrap();
        renderer
            .render(
                &RuntimeEvent::RunCancelled {
                    reason: Some("signal".into()),
                },
                &mut output,
                &mut error,
            )
            .unwrap();

        assert_eq!(String::from_utf8(output).unwrap(), "写到一半\n");
        assert_eq!(String::from_utf8(error).unwrap(), "✗ 已中断\n");
    }

    #[test]
    fn diagnostic_notices_carry_their_level_in_text() {
        let mut renderer = CliRenderer::new(TerminalStyle::new(TtyProfile::plain()));
        let mut output = Vec::new();
        let mut error = Vec::new();

        for (level, message, expected) in [
            (
                crate::runtime::DiagnosticLevel::Warning,
                "未配置模型",
                "! 需要注意：未配置模型\n",
            ),
            (
                crate::runtime::DiagnosticLevel::Info,
                "已连接",
                "· 已连接\n",
            ),
        ] {
            error.clear();
            renderer
                .render(
                    &RuntimeEvent::DiagnosticNotice {
                        level,
                        message: message.into(),
                    },
                    &mut output,
                    &mut error,
                )
                .unwrap();
            assert_eq!(String::from_utf8(error.clone()).unwrap(), expected);
        }
    }

    #[test]
    fn a_tool_step_paints_a_transient_line_only_on_a_terminal() {
        let tool = RuntimeEvent::ToolStarted {
            tool_call_id: "tool-1".into(),
            name: "read_file".into(),
            input: None,
        };

        let mut quiet = CliRenderer::new(TerminalStyle::new(TtyProfile::plain()));
        let mut output = Vec::new();
        let mut error = Vec::new();
        quiet.render(&tool, &mut output, &mut error).unwrap();
        assert!(output.is_empty());
        assert!(error.is_empty(), "{error:?}");

        let mut renderer = CliRenderer::new(TerminalStyle::new(plain_terminal_profile()));
        renderer.render(&tool, &mut output, &mut error).unwrap();
        assert_eq!(
            String::from_utf8(error.clone()).unwrap(),
            "· 正在执行 第 1 步：read_file（0 秒）"
        );

        error.clear();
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
        let stderr = String::from_utf8(error).unwrap();
        assert!(stderr.starts_with('\r'), "{stderr:?}");
        assert!(stderr.ends_with('\r'), "{stderr:?}");
        assert!(!stderr.contains("正在执行"), "{stderr:?}");
        assert_eq!(String::from_utf8(output).unwrap(), "答案");
    }

    #[test]
    fn the_running_line_is_replaced_by_each_phase_and_cleared_at_the_end() {
        let mut renderer = CliRenderer::new(TerminalStyle::new(plain_terminal_profile()));
        let mut output = Vec::new();
        let mut error = Vec::new();
        let waiting = "· 正在思考";
        let tool = "· 正在执行 第 1 步：sleep（0 秒）";
        let erase = |painted: &str| {
            format!(
                "\r{}\r",
                " ".repeat(crate::runtime::cli_style::display_width(painted))
            )
        };

        renderer
            .render(
                &RuntimeEvent::RunStarted {
                    user_message_id: "m-1".into(),
                },
                &mut output,
                &mut error,
            )
            .unwrap();
        assert_eq!(String::from_utf8(error.clone()).unwrap(), waiting);

        error.clear();
        renderer
            .render(
                &RuntimeEvent::ToolStarted {
                    tool_call_id: "tool-1".into(),
                    name: "sleep".into(),
                    input: None,
                },
                &mut output,
                &mut error,
            )
            .unwrap();
        assert_eq!(
            String::from_utf8(error.clone()).unwrap(),
            format!("{}{tool}", erase(waiting))
        );

        error.clear();
        renderer
            .render(
                &RuntimeEvent::ToolCompleted {
                    tool_call_id: "tool-1".into(),
                    result: None,
                    error: None,
                },
                &mut output,
                &mut error,
            )
            .unwrap();
        assert_eq!(String::from_utf8(error.clone()).unwrap(), erase(tool));

        error.clear();
        renderer
            .render(
                &RuntimeEvent::RunCompleted { stop_reason: None },
                &mut output,
                &mut error,
            )
            .unwrap();
        // 已经擦干净的行不会再被擦一次。
        assert_eq!(String::from_utf8(error).unwrap(), "✓ 已完成\n");
        assert_eq!(String::from_utf8(output).unwrap(), "\n");
    }

    #[test]
    fn approval_receipts_distinguish_denial_from_uncertain_results() {
        assert!(matches!(
            approval_receipt_outcome(
                PermissionDecision::AllowOnce,
                PermissionResolveStatus::Accepted
            ),
            ApprovalReceiptOutcome::Accepted
        ));
        assert!(matches!(
            approval_receipt_outcome(PermissionDecision::Deny, PermissionResolveStatus::Accepted),
            ApprovalReceiptOutcome::Denied
        ));
        assert!(matches!(
            approval_receipt_outcome(PermissionDecision::Deny, PermissionResolveStatus::Duplicate),
            ApprovalReceiptOutcome::Duplicate
        ));
        for status in [
            PermissionResolveStatus::Expired,
            PermissionResolveStatus::Stale,
            PermissionResolveStatus::Rejected,
        ] {
            assert!(matches!(
                approval_receipt_outcome(PermissionDecision::Deny, status),
                ApprovalReceiptOutcome::Uncertain(_)
            ));
        }
    }

    #[test]
    fn denied_approval_does_not_render_run_completion_as_success() {
        let mut renderer = CliRenderer::new(TerminalStyle::new(TtyProfile::plain()));
        let mut output = Vec::new();
        let mut error = Vec::new();
        renderer.mark_tool_not_executed();
        renderer
            .render(
                &RuntimeEvent::RunCompleted { stop_reason: None },
                &mut output,
                &mut error,
            )
            .unwrap();
        let stderr = String::from_utf8(error).unwrap();
        assert!(stderr.contains("运行已结束，部分操作未执行"), "{stderr}");
        assert!(!stderr.contains("已完成"), "{stderr}");
    }

    #[test]
    fn tool_failure_is_visible_and_run_completion_is_not_reported_as_success() {
        let mut renderer = CliRenderer::new(TerminalStyle::new(TtyProfile::plain()));
        let mut output = Vec::new();
        let mut error = Vec::new();
        renderer
            .render(
                &RuntimeEvent::ToolCompleted {
                    tool_call_id: "time-1".into(),
                    result: None,
                    error: Some("时间设置被拒绝".into()),
                },
                &mut output,
                &mut error,
            )
            .unwrap();
        renderer
            .render(
                &RuntimeEvent::RunCompleted { stop_reason: None },
                &mut output,
                &mut error,
            )
            .unwrap();
        let error = String::from_utf8(error).unwrap();
        assert!(error.contains("工具执行失败：时间设置被拒绝"), "{error}");
        assert!(error.contains("运行已结束，部分工具执行失败"), "{error}");
        assert!(!error.contains("已完成"), "{error}");
    }

    #[test]
    fn a_failure_erases_the_running_line_before_its_own_state() {
        let mut renderer = CliRenderer::new(TerminalStyle::new(plain_terminal_profile()));
        let mut output = Vec::new();
        let mut error = Vec::new();
        let waiting = "· 正在思考";
        let erase = format!(
            "\r{}\r",
            " ".repeat(crate::runtime::cli_style::display_width(waiting))
        );

        renderer
            .render(
                &RuntimeEvent::RunStarted {
                    user_message_id: "m-1".into(),
                },
                &mut output,
                &mut error,
            )
            .unwrap();
        assert_eq!(String::from_utf8(error.clone()).unwrap(), waiting);

        error.clear();
        renderer.failure(&mut error, "无法启动 CLI").unwrap();

        // 状态行必须先被擦掉，失败文案才另起一行，不能粘在同一行上。
        assert_eq!(
            String::from_utf8(error).unwrap(),
            format!("{erase}✗ 无法启动 CLI\n")
        );
    }

    #[test]
    fn a_colourful_terminal_renders_the_three_states_differently() {
        let mut renderer = CliRenderer::new(TerminalStyle::new(colourful_terminal_profile()));
        let mut output = Vec::new();
        let mut error = Vec::new();

        renderer
            .render(
                &RuntimeEvent::RunCompleted { stop_reason: None },
                &mut output,
                &mut error,
            )
            .unwrap();
        renderer
            .render(
                &RuntimeEvent::DiagnosticNotice {
                    level: crate::runtime::DiagnosticLevel::Warning,
                    message: "模型未配置".into(),
                },
                &mut output,
                &mut error,
            )
            .unwrap();
        renderer
            .render(
                &RuntimeEvent::RunFailed {
                    error: RuntimeError::new(RuntimeErrorCode::RunFailed, "工具执行失败"),
                },
                &mut output,
                &mut error,
            )
            .unwrap();

        let stderr = String::from_utf8(error).unwrap();
        assert!(
            stderr.contains("\u{1b}[38;2;46;160;67m✓ 已完成\u{1b}[0m"),
            "{stderr:?}"
        );
        assert!(
            stderr.contains("\u{1b}[38;2;210;153;34m! 需要注意"),
            "{stderr:?}"
        );
        assert!(
            stderr.contains("\u{1b}[38;2;209;60;60m✗ 执行失败"),
            "{stderr:?}"
        );
    }

    fn agent_fixture(id: &str, origin: &str, available: bool) -> crate::runtime::RuntimeAgent {
        crate::runtime::RuntimeAgent {
            id: id.into(),
            name: format!("{id}-name"),
            zh_name: String::new(),
            en_name: String::new(),
            origin: origin.into(),
            model: None,
            available,
            unavailable_reason: if available {
                String::new()
            } else {
                "agent_model_required".into()
            },
            skills: Vec::new(),
            tools: Vec::new(),
            plugins: Vec::new(),
            mcps: Vec::new(),
        }
    }

    #[test]
    fn resolves_the_only_available_agent_without_a_flag() {
        let agents = [
            agent_fixture("agent-a", "user", false),
            agent_fixture("agent-b", "user", true),
        ];

        assert_eq!(resolve_agent(&agents, None).unwrap(), "agent-b");
    }

    #[test]
    fn prefers_the_builtin_agent_when_several_are_available() {
        let agents = [
            agent_fixture("agent-user", "user", true),
            agent_fixture("agent-builtin", "system", true),
        ];

        assert_eq!(resolve_agent(&agents, None).unwrap(), "agent-builtin");
    }

    #[test]
    fn asks_for_an_explicit_agent_when_no_builtin_is_available() {
        let agents = [
            agent_fixture("agent-a", "user", true),
            agent_fixture("agent-b", "user", true),
        ];

        let message = resolve_agent(&agents, None).unwrap_err();
        assert!(message.contains("--agent"), "{message}");
        assert!(message.contains("agent-a"), "{message}");
        assert!(message.contains("agent-b"), "{message}");
    }

    #[test]
    fn reports_candidates_with_reasons_when_nothing_is_available() {
        let agents = [agent_fixture("agent-a", "user", false)];
        let message = resolve_agent(&agents, None).unwrap_err();
        assert!(message.contains("没有可用"), "{message}");
        assert!(message.contains("agent-a"), "{message}");
        assert!(message.contains("agent_model_required"), "{message}");

        let empty: [crate::runtime::RuntimeAgent; 0] = [];
        let empty_message = resolve_agent(&empty, None).unwrap_err();
        assert!(
            empty_message.contains("未返回任何 Agent"),
            "{empty_message}"
        );
    }

    #[test]
    fn honours_an_explicit_agent_and_rejects_unknown_or_unavailable_ones() {
        let agents = [
            agent_fixture("agent-a", "user", true),
            agent_fixture("agent-b", "user", false),
        ];

        assert_eq!(resolve_agent(&agents, Some("agent-a")).unwrap(), "agent-a");

        let unknown = resolve_agent(&agents, Some("agent-x")).unwrap_err();
        assert!(unknown.contains("agent-x"), "{unknown}");
        assert!(unknown.contains("agent-a"), "{unknown}");

        let unavailable = resolve_agent(&agents, Some("agent-b")).unwrap_err();
        assert!(unavailable.contains("agent-b"), "{unavailable}");
        assert!(unavailable.contains("不可用"), "{unavailable}");
    }

    #[test]
    fn every_run_uses_a_fresh_session_id() {
        let first = new_cli_session_id();
        let second = new_cli_session_id();

        assert_ne!(first, second);
        assert!(first.starts_with("cli-"), "{first}");
    }

    #[test]
    fn agent_flag_parses_with_and_without_session_restore() {
        let parsed = parse_args(["bibit", "--agent", "agent-a", "你好"], &mut Vec::new()).unwrap();
        assert_eq!(parsed.agent.as_deref(), Some("agent-a"));
        assert_eq!(parsed.prompt, vec!["你好".to_owned()]);

        // 恢复既有会话时 agent 标记不再生效，由交接信息决定绑定。
        let restore = parse_args(
            [
                "bibit",
                "--agent",
                "agent-a",
                "--session-id",
                "session-a",
                "--target-id",
                "target-a",
                "--runtime-epoch",
                "epoch-a",
            ],
            &mut Vec::new(),
        )
        .unwrap();
        assert_eq!(restore.agent.as_deref(), Some("agent-a"));
        assert_eq!(restore.session_id.as_deref(), Some("session-a"));
    }
}
