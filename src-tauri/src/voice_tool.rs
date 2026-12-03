use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration as StdDuration, Instant};
use tauri::{AppHandle, Emitter, Manager, Runtime, State, WebviewWindow};
use tokio::time::{sleep, Duration, Instant as TokioInstant};

mod socket;
use socket::{command_at, Reply, COMMAND_TIMEOUT, HEARTBEAT_INTERVAL};

pub(crate) const VOICE_TOOL_EVENT: &str = "voice-tool-event";
const VOICE_BALL_LABEL: &str = "voice-ball";
const MAX_EVENT_LINE_BYTES: usize = 64 * 1024;
const EVENT_BUFFER_LIMIT: usize = 32;
const EVENT_BUFFER_TTL: StdDuration = StdDuration::from_secs(5);

/// 语音服务接受的识别语言（`set_language`）：`auto` 或其中任意几种的逗号列表。
/// `cmn`/`en-us` 之类的别名由服务端归并，界面只提交规范取值，所以这里不做第二套归并。
const ASR_LANGUAGES: [&str; 5] = ["zh", "en", "yue", "ja", "ko"];

/// 唤醒流程只驱动"球在听"这一件事。
///
/// "球在想"统一由浮窗里的 VoiceBallBusyBridge 按会话忙碌态下发——它有完整的
/// 转写/交接/跑回答三段信息。两边都写会互相覆盖：这里设了 thinking=true 之后，
/// 浮窗那边如果判定没有边沿变化就不会再发，球就永远转下去。
fn set_ball_listening<R: Runtime>(app: &AppHandle<R>, listening: bool) {
    let _ = app.emit_to(
        VOICE_BALL_LABEL,
        "voice-ball:set-listening",
        json!({"listening": listening}),
    );
}

fn is_session_start(event: &Value) -> bool {
    match event.get("event").and_then(Value::as_str) {
        Some("wake_triggered") => true,
        Some("asr_state") => {
            event.get("state").and_then(Value::as_str) == Some("started")
                && event.get("reason").and_then(Value::as_str) == Some("manual")
        }
        _ => false,
    }
}

fn is_replayable_event(event: &Value) -> bool {
    matches!(
        event.get("event").and_then(Value::as_str),
        Some(
            "wake_triggered"
                | "asr_state"
                | "listening"
                | "speech_started"
                | "recognizing"
                | "asr_final"
                | "error"
                | "session_cancelled"
                | "session_exit"
        )
    )
}

#[derive(Clone, Default)]
pub struct VoiceEventBuffer(Arc<Mutex<VoiceEventBufferInner>>);

#[derive(Default)]
struct VoiceEventBufferInner {
    next_sequence: u64,
    events: Vec<(u64, Instant, Value)>,
    consumer_cursors: HashMap<String, u64>,
}

impl VoiceEventBuffer {
    fn push(&self, event: Value) {
        if !is_replayable_event(&event) {
            return;
        }
        let Ok(mut buffer) = self.0.lock() else {
            return;
        };
        buffer.next_sequence = buffer.next_sequence.wrapping_add(1);
        let sequence = buffer.next_sequence;
        buffer.events.push((sequence, Instant::now(), event));
        if buffer.events.len() > EVENT_BUFFER_LIMIT {
            let drop_count = buffer.events.len() - EVENT_BUFFER_LIMIT;
            buffer.events.drain(..drop_count);
        }
    }

    fn replay_latest_wake(&self, consumer_id: &str) -> Vec<Value> {
        let Ok(mut buffer) = self.0.lock() else {
            return Vec::new();
        };
        buffer
            .events
            .retain(|(_, created_at, _)| created_at.elapsed() <= EVENT_BUFFER_TTL);
        let latest_sequence = buffer
            .events
            .last()
            .map(|(sequence, _, _)| *sequence)
            .unwrap_or(0);
        let acknowledged = *buffer
            .consumer_cursors
            .entry(consumer_id.to_owned())
            .or_insert(0);
        let start = buffer
            .events
            .iter()
            .rposition(|(sequence, _, event)| *sequence > acknowledged && is_session_start(event))
            .unwrap_or(buffer.events.len());
        let replay = buffer.events[start..]
            .iter()
            .filter(|(sequence, _, _)| *sequence > acknowledged)
            .map(|(_, _, event)| event.clone())
            .collect();
        buffer
            .consumer_cursors
            .insert(consumer_id.to_owned(), latest_sequence);
        replay
    }
}

#[derive(Clone, Default)]
pub struct VoiceSessionState(Arc<Mutex<VoiceSessionInner>>);

#[derive(Default)]
struct VoiceSessionInner {
    active: Option<u64>,
    generation: u64,
    bridge_generation: u64,
    connection_generation: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct VoiceSessionSnapshot {
    session_id: u64,
    generation: u64,
    connection_generation: u64,
}

impl VoiceSessionInner {
    fn snapshot(&self) -> Option<VoiceSessionSnapshot> {
        self.active.map(|session_id| VoiceSessionSnapshot {
            session_id,
            generation: self.generation,
            connection_generation: self.connection_generation,
        })
    }
}

impl VoiceSessionState {
    fn reset_bridge(&self) -> u64 {
        let mut state = self.0.lock().unwrap_or_else(|error| error.into_inner());
        state.bridge_generation = state.bridge_generation.wrapping_add(1);
        state.connection_generation = state.connection_generation.wrapping_add(1);
        state.active = None;
        state.bridge_generation
    }

    fn begin_connection(&self, bridge_generation: u64) -> Option<u64> {
        let mut state = self.0.lock().ok()?;
        if state.bridge_generation != bridge_generation {
            return None;
        }
        state.connection_generation = state.connection_generation.wrapping_add(1);
        state.active = None;
        Some(state.connection_generation)
    }

    fn disconnect(&self, connection_generation: u64) {
        if let Ok(mut state) = self.0.lock() {
            if state.connection_generation == connection_generation {
                state.connection_generation = state.connection_generation.wrapping_add(1);
                state.active = None;
            }
        }
    }

    fn observe(&self, connection_generation: u64, event: &Value) -> bool {
        let Ok(mut state) = self.0.lock() else {
            return false;
        };
        if state.connection_generation != connection_generation {
            return false;
        }
        let kind = event.get("event").and_then(Value::as_str);
        let session_id = event
            .get("session_id")
            .and_then(Value::as_u64)
            .filter(|id| *id != 0);
        match kind {
            Some(_)
                if is_session_start(event)
                    || (kind == Some("asr_state")
                        && event.get("state").and_then(Value::as_str) == Some("started")) =>
            {
                if kind != Some("asr_state") || state.active != session_id {
                    state.generation = state.generation.wrapping_add(1);
                }
                state.active = session_id;
            }
            Some("listening") => {
                if state.active != session_id {
                    state.generation = state.generation.wrapping_add(1);
                    state.active = session_id;
                }
            }
            Some("status") => {
                let active = match event.get("mode").and_then(Value::as_str) {
                    Some("idle") => None,
                    Some("listening" | "recognizing") => session_id,
                    _ => return true,
                };
                if state.active != active {
                    state.generation = state.generation.wrapping_add(1);
                    state.active = active;
                }
            }
            Some("session_cancelled" | "session_exit") => {
                if session_id.is_some() && state.active == session_id {
                    state.active = None;
                }
            }
            _ => {}
        }
        true
    }

    fn snapshot(&self) -> Option<VoiceSessionSnapshot> {
        self.0.lock().ok().and_then(|state| state.snapshot())
    }

    pub(crate) fn input_revision(&self) -> String {
        let state = self.0.lock().unwrap_or_else(|error| error.into_inner());
        state.generation.to_string()
    }

    fn is_connection_current(&self, generation: u64) -> bool {
        self.0
            .lock()
            .map(|state| state.connection_generation == generation)
            .unwrap_or(false)
    }

    fn is_current(&self, snapshot: VoiceSessionSnapshot) -> bool {
        self.snapshot() == Some(snapshot)
    }

    fn commit_cancel(&self, snapshot: VoiceSessionSnapshot) {
        if let Ok(mut state) = self.0.lock() {
            if state.snapshot() == Some(snapshot) {
                state.active = None;
            }
        }
    }

    pub async fn cancel_current(&self) -> Result<(), String> {
        let deadline = TokioInstant::now() + COMMAND_TIMEOUT;
        self.cancel_current_with_path(socket_path, deadline).await
    }

    async fn cancel_current_with_path(
        &self,
        resolve_path: impl FnOnce() -> Result<PathBuf, String>,
        deadline: TokioInstant,
    ) -> Result<(), String> {
        let (snapshot, generation, connection_generation) = {
            let state = self.0.lock().map_err(|_| "语音会话状态不可用".to_owned())?;
            (
                state.snapshot(),
                state.generation,
                state.connection_generation,
            )
        };
        let path = match resolve_path() {
            Ok(path) => path,
            Err(_) if snapshot.is_none() => return Ok(()),
            Err(error) => return Err(error),
        };
        self.cancel_captured_at(snapshot, generation, connection_generation, &path, deadline)
        .await
    }

    async fn cancel_current_at(
        &self,
        path: &std::path::Path,
        deadline: TokioInstant,
    ) -> Result<(), String> {
        let (snapshot, generation, connection_generation) = {
            let state = self.0.lock().map_err(|_| "语音会话状态不可用".to_owned())?;
            (
                state.snapshot(),
                state.generation,
                state.connection_generation,
            )
        };
        self.cancel_captured_at(snapshot, generation, connection_generation, path, deadline)
        .await
    }

    async fn cancel_captured_at(
        &self,
        snapshot: Option<VoiceSessionSnapshot>,
        generation: u64,
        connection_generation: u64,
        path: &std::path::Path,
        deadline: TokioInstant,
    ) -> Result<(), String> {
        if let Some(snapshot) = snapshot {
            return self.cancel_snapshot_at(snapshot, path, deadline).await;
        }
        let still_unobserved = || {
            self.0
                .lock()
                .map(|state| {
                    state.active.is_none()
                        && state.generation == generation
                        && state.connection_generation == connection_generation
                })
                .unwrap_or(false)
        };
        let request_id = uuid::Uuid::new_v4().to_string();
        let payload = format!("{}\n", json!({"cmd":"get_status","cancel_request_id":request_id}));
        let stream = socket::connect_until(path, deadline).await?;
        // 查询与取消共用连接，服务重启后旧快照不能投递到替代实例。
        let mut connection = socket::EventReader::new(tokio::io::BufReader::new(stream));
        let Some(status) = socket::command_on(
            &mut connection,
            payload.as_bytes(),
            Reply::CancelSnapshot(&request_id),
            deadline,
            still_unobserved,
        )
        .await?
        else {
            return Ok(());
        };
        let idle_cancel = status.get("mode").and_then(Value::as_str) == Some("idle")
            && status.get("session_cancel").and_then(Value::as_bool) == Some(true);
        if !idle_cancel && !matches!(
            status.get("mode").and_then(Value::as_str),
            Some("listening" | "recognizing")
        ) {
            return Ok(());
        }
        let Some(session_id) = status
            .get("session_id")
            .and_then(Value::as_u64)
            .filter(|id| *id != 0 || idle_cancel)
        else {
            return Ok(());
        };
        socket::command_on(
            &mut connection,
            cancel_command(session_id).as_bytes(),
            Reply::Cancelled(session_id),
            deadline,
            || {
                self.0
                    .lock()
                    .map(|state| {
                        state.connection_generation == connection_generation
                            && (state.active == Some(session_id)
                                || (state.active.is_none() && state.generation == generation))
                    })
                    .unwrap_or(false)
            },
        )
        .await?;
        Ok(())
    }

    async fn cancel_session(&self, expected_session_id: u64) -> Result<(), String> {
        let deadline = TokioInstant::now() + COMMAND_TIMEOUT;
        let Some(snapshot) = self.snapshot() else {
            return Ok(());
        };
        if expected_session_id != snapshot.session_id {
            return Err("语音会话已过期".to_owned());
        }
        self.cancel_snapshot_at(snapshot, &socket_path()?, deadline)
            .await
    }

    async fn cancel_snapshot_at(
        &self,
        snapshot: VoiceSessionSnapshot,
        path: &std::path::Path,
        deadline: TokioInstant,
    ) -> Result<(), String> {
        command_at(
            path,
            cancel_command(snapshot.session_id).as_bytes(),
            Reply::Cancelled(snapshot.session_id),
            deadline,
            || self.is_current(snapshot),
        )
        .await?;
        self.commit_cancel(snapshot);
        Ok(())
    }
}

pub struct VoiceBridgeTask(Arc<Mutex<Option<tauri::async_runtime::JoinHandle<()>>>>);

impl Default for VoiceBridgeTask {
    fn default() -> Self {
        Self(Arc::new(Mutex::new(None)))
    }
}

fn cancel_command(session_id: u64) -> String {
    let mut command = json!({ "cmd": "cancel", "session_id": session_id }).to_string();
    command.push('\n');
    command
}

pub async fn cancel_current<R: Runtime>(app: &AppHandle<R>) -> Result<(), String> {
    if !crate::input_policy::VOICE_INPUT_ENABLED {
        return Ok(());
    }
    let state = app
        .try_state::<VoiceSessionState>()
        .ok_or_else(|| "语音会话状态不可用".to_owned())?;
    state.cancel_current().await
}

pub async fn cancel_observed<R: Runtime>(app: &AppHandle<R>) -> Result<(), String> {
    if !crate::input_policy::VOICE_INPUT_ENABLED {
        return Ok(());
    }
    let state = app
        .try_state::<VoiceSessionState>()
        .ok_or("语音会话状态不可用")?;
    state.cancel_current().await
}

async fn send_command(payload: &[u8], reply: Reply<'_>) -> Result<Option<Value>, String> {
    crate::input_policy::ensure_voice_input()?;
    let deadline = TokioInstant::now() + COMMAND_TIMEOUT;
    command_at(&socket_path()?, payload, reply, deadline, || true).await
}

/// 应用升级到纯键盘输入时关闭语音服务的两个开关。服务会持久化生效状态，
/// 不启动事件订阅；未安装/未运行语音服务时也不影响文字对话。
pub fn disable_voice_input() {
    tauri::async_runtime::spawn(async {
        let result = async {
            let path = socket_path()?;
            let result = command_at(
                &path,
                b"{\"cmd\":\"set_switches\",\"wake\":false,\"asr\":false,\"request_id\":\"keyboard-only-input\"}\n",
                Reply::Event("switches_settled"),
                TokioInstant::now() + COMMAND_TIMEOUT,
                || true,
            ).await?;
            match result {
                Some(event) if event.get("wake").and_then(Value::as_bool) == Some(false)
                    && event.get("asr").and_then(Value::as_bool) == Some(false) => Ok(()),
                _ => Err("语音服务未确认关闭".to_owned()),
            }
        }.await;
        match result {
            Ok(()) => log::info!("input.keyboard_only voice_switches_disabled"),
            Err(error) => log::debug!("input.keyboard_only voice_service_unavailable error={error}"),
        }
    });
}

/// 语音 Socket 目录候选：优先本会话的 `$XDG_RUNTIME_DIR/bibit`（会话级改造后的
/// 路径），`/run/bibit` 是改造前的整机级路径，仅保留作升级过渡回退。
// ponytail: 过渡回退，一个发布周期后删除，届时只留 XDG_RUNTIME_DIR。
fn socket_dir_candidates() -> Vec<PathBuf> {
    socket_dirs_for(std::env::var_os("XDG_RUNTIME_DIR").as_deref())
}

fn socket_dirs_for(runtime_dir: Option<&std::ffi::OsStr>) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Some(base) = runtime_dir {
        if !base.is_empty() {
            dirs.push(PathBuf::from(base).join("bibit"));
        }
    }
    dirs.push(PathBuf::from("/run/bibit"));
    dirs
}

fn socket_path() -> Result<PathBuf, String> {
    let mut first_error: Option<String> = None;
    for socket_dir in socket_dir_candidates() {
        match validated_socket_path(&socket_dir) {
            Ok(path) => return Ok(path),
            Err(error) => first_error = first_error.or(Some(error)),
        }
    }
    Err(first_error.unwrap_or_else(|| "语音 Socket 目录不可用".to_owned()))
}

/// 目录与 Socket 必须存在、属于本进程用户、且不含 group/other 权限位。
fn validated_socket_path(socket_dir: &std::path::Path) -> Result<PathBuf, String> {
    let dir_metadata = std::fs::symlink_metadata(socket_dir)
        .map_err(|error| format!("语音 Socket 目录不可用: {error}"))?;
    if !dir_metadata.is_dir() {
        return Err("语音 Socket 目录不是目录".to_owned());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if dir_metadata.uid() != unsafe { libc::geteuid() } || dir_metadata.mode() & 0o077 != 0 {
            return Err("语音 Socket 目录权限或所有者不安全".to_owned());
        }
    }
    let socket = socket_dir.join("tool.sock");
    {
        let metadata = std::fs::symlink_metadata(&socket)
            .map_err(|error| format!("语音 Socket 不可用: {error}"))?;
        #[cfg(unix)]
        use std::os::unix::fs::FileTypeExt;
        #[cfg(unix)]
        if !metadata.file_type().is_socket() {
            return Err("语音 Socket 路径不是 Unix Socket".to_owned());
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            if metadata.uid() != unsafe { libc::geteuid() } || metadata.mode() & 0o077 != 0 {
                return Err("语音 Socket 权限或所有者不安全".to_owned());
            }
        }
    }
    Ok(socket)
}

pub fn start_bridge<R: Runtime>(app: AppHandle<R>) {
    if !crate::input_policy::VOICE_INPUT_ENABLED {
        return;
    }
    let buffer = app.state::<VoiceEventBuffer>().inner().clone();
    let sessions = app.state::<VoiceSessionState>().inner().clone();
    let bridge_app = app.clone();
    let bridge = app.state::<VoiceBridgeTask>();
    let Ok(mut slot) = bridge.0.lock() else {
        return;
    };
    if let Some(previous) = slot.take() {
        previous.abort();
    }
    let generation = sessions.reset_bridge();
    let event_sessions = sessions.clone();
    let task = tauri::async_runtime::spawn(async move {
        let mut wake_ball_active = false;
        run_bridge_reader(
            sessions,
            generation,
            socket_path,
            move |connection_generation, mut event| {
                if let Some(object) = event.as_object_mut() {
                    object.insert("voiceInputRevision".into(), json!(event_sessions.input_revision()));
                }
                if let Some(event_name) = event.get("event").and_then(Value::as_str) {
                    let schedule_app = bridge_app.clone();
                    let callback_sessions = event_sessions.clone();
                    match event_name {
                        // 首次唤醒显示小球；已展开的聊天浮窗继续承载语音输入。
                        "wake_triggered" => {
                            wake_ball_active = true;
                            let callback_app = bridge_app.clone();
                            if let Err(error) = schedule_app.run_on_main_thread(move || {
                                if !callback_sessions.is_connection_current(connection_generation) {
                                    return;
                                }
                                if let Err(error) = crate::voice_overlay::show_ball(&callback_app) {
                                    log::error!(
                                        "voice_overlay.wake_show_ball_failed error={error}"
                                    );
                                }
                                set_ball_listening(&callback_app, true);
                            }) {
                                log::error!("voice_overlay.wake_schedule_failed error={error}");
                            }
                        }
                        // 讲话完毕：球离开聆听态。思考态由浮窗按 phase/handingOff
                        // 接手，与后面的会话忙碌态无缝衔接。
                        "recognizing" => {
                            let callback_app = bridge_app.clone();
                            if let Err(error) = schedule_app.run_on_main_thread(move || {
                                if !callback_sessions.is_connection_current(connection_generation) {
                                    return;
                                }
                                set_ball_listening(&callback_app, false);
                            }) {
                                log::error!("voice_overlay.wake_schedule_failed error={error}");
                            }
                        }
                        // 最终文本由浮窗发送到 Agent；结束倾听并展开同一聊天浮窗。
                        // 保留 followup 取消，让下一次唤醒立即可用。
                        "asr_final" => {
                            wake_ball_active = false;
                            // 空转写不会提交、也不会有浮窗接管，球该回到偏好状态；
                            // 有文本则留着，等浮窗真正显示时由 show_voice_overlay_inner 收球——
                            // 先收球再显示，一旦显示没成，场上就什么都不剩了。
                            let submitted = event
                                .get("text")
                                .and_then(Value::as_str)
                                .is_some_and(|text| !text.trim().is_empty());
                            let callback_app = bridge_app.clone();
                            if let Err(error) = schedule_app.run_on_main_thread(move || {
                                if !callback_sessions.is_connection_current(connection_generation) {
                                    return;
                                }
                                set_ball_listening(&callback_app, false);
                                if !submitted {
                                    crate::voice_overlay::restore_ball_preference(&callback_app);
                                }
                            }) {
                                log::error!("voice_overlay.wake_schedule_failed error={error}");
                            }
                        }
                        // 语音收尾只恢复小球动画，保留入口及已展开的聊天浮窗。
                        "session_exit" | "session_cancelled" | "error" => {
                            if std::mem::take(&mut wake_ball_active) {
                                let callback_app = bridge_app.clone();
                                if let Err(error) = schedule_app.run_on_main_thread(move || {
                                    if !callback_sessions
                                        .is_connection_current(connection_generation)
                                    {
                                        return;
                                    }
                                    set_ball_listening(&callback_app, false);
                                    crate::voice_overlay::restore_ball_preference(&callback_app);
                                }) {
                                    log::error!("voice_overlay.wake_schedule_failed error={error}");
                                }
                            }
                        }
                        _ => {}
                    }
                    buffer.push(event.clone());
                    let _ = bridge_app.emit(VOICE_TOOL_EVENT, event);
                }
            },
        )
        .await;
    });
    *slot = Some(task);
}

struct VoiceConnectionLease {
    sessions: VoiceSessionState,
    generation: u64,
}

impl Drop for VoiceConnectionLease {
    fn drop(&mut self) {
        self.sessions.disconnect(self.generation);
    }
}

async fn run_bridge_reader(
    sessions: VoiceSessionState,
    bridge_generation: u64,
    resolve_path: impl Fn() -> Result<PathBuf, String>,
    mut on_event: impl FnMut(u64, Value),
) {
    while let Some(generation) = sessions.begin_connection(bridge_generation) {
        let connection = VoiceConnectionLease {
            sessions: sessions.clone(),
            generation,
        };
        let mut cancellations = tokio::task::JoinSet::new();
        let result = match resolve_path() {
            Ok(path) => {
                socket::read_events(&path, HEARTBEAT_INTERVAL, COMMAND_TIMEOUT, |event| {
                    if !sessions.observe(generation, &event) {
                        return;
                    }
                    if event.get("event").and_then(Value::as_str) == Some("asr_state")
                        && event.get("state").and_then(Value::as_str) == Some("started")
                        && event.get("reason").and_then(Value::as_str) == Some("followup")
                    {
                        if let Some(snapshot) = sessions.snapshot().filter(|snapshot| {
                            event.get("session_id").and_then(Value::as_u64)
                                == Some(snapshot.session_id)
                        }) {
                            cancellations = tokio::task::JoinSet::new();
                            let sessions = sessions.clone();
                            let path = path.clone();
                            let deadline = TokioInstant::now() + COMMAND_TIMEOUT;
                            cancellations.spawn(async move {
                                if let Err(error) =
                                    sessions.cancel_snapshot_at(snapshot, &path, deadline).await
                                {
                                    log::warn!("voice followup cancel failed: {error}");
                                }
                            });
                        }
                    }
                    on_event(generation, event);
                })
                .await
            }
            Err(error) => Err(error),
        };
        drop(cancellations);
        drop(connection);
        if let Err(error) = result {
            log::debug!("voice-tool reader disconnected: {error}");
        }
        sleep(Duration::from_secs(1)).await;
    }
}

pub fn stop_bridge<R: Runtime>(app: &AppHandle<R>) {
    if let Some(state) = app.try_state::<VoiceBridgeTask>() {
        if let Ok(mut slot) = state.0.lock() {
            if let Some(sessions) = app.try_state::<VoiceSessionState>() {
                sessions.reset_bridge();
            }
            if let Some(task) = slot.take() {
                task.abort();
            }
        }
    }
}

/// Debug-only synthetic event stream. Gated by `BIBIT_VOICE_SELFTEST=1`, it
/// shows the voice overlay and drives the frontend state machine through
/// wake -> listening -> recognizing -> asr_final without a microphone, so the
/// overlay UI can be visually verified on a headless/manual-less device.
pub fn start_voice_selftest<R: Runtime>(app: AppHandle<R>) {
    if !crate::input_policy::VOICE_INPUT_ENABLED {
        return;
    }
    if std::env::var_os("BIBIT_VOICE_SELFTEST").as_deref() != Some(std::ffi::OsStr::new("1")) {
        return;
    }
    log::info!("voice overlay selftest enabled");
    let buffer = app.state::<VoiceEventBuffer>().inner().clone();
    let sessions = app.state::<VoiceSessionState>().inner().clone();
    let _task = tauri::async_runtime::spawn(async move {
        // Let every webview finish booting before we show the overlay.
        sleep(Duration::from_secs(12)).await;

        let show_app = app.clone();
        let overlay_app = show_app.clone();
        if let Err(error) = show_app.run_on_main_thread(move || {
            if let Err(error) = crate::voice_overlay::show_voice_overlay_inner(overlay_app, None) {
                log::error!("voice selftest show failed: {error}");
            }
        }) {
            log::error!("voice selftest schedule failed: {error}");
        }

        // Give the overlay webview a moment to mount its listener before the
        // first event; buffered events are also replayed on mount as fallback.
        sleep(Duration::from_secs(3)).await;

        let sequence = [
            json!({"event":"wake_triggered","session_id":9001}),
            json!({"event":"listening","session_id":9001}),
            json!({"event":"recognizing","session_id":9001,"text":"你好"}),
            json!({"event":"recognizing","session_id":9001,"text":"你好，我是语音自测"}),
            json!({"event":"asr_final","session_id":9001,"text":"你好，我是语音自测"}),
        ];
        for mut event in sequence {
            let generation = sessions
                .0
                .lock()
                .map(|state| state.connection_generation)
                .unwrap_or(0);
            sessions.observe(generation, &event);
            event["voiceInputRevision"] = json!(sessions.input_revision());
            buffer.push(event.clone());
            let _ = app.emit(VOICE_TOOL_EVENT, event);
            sleep(Duration::from_secs(3)).await;
        }
    });
}

#[tauri::command]
pub fn voice_tool_replay_events<R: Runtime>(
    window: WebviewWindow<R>,
    state: State<'_, VoiceEventBuffer>,
) -> Result<Vec<Value>, String> {
    if window.label() != "voice-overlay" {
        return Err("只有语音输入弹窗能读取语音事件".to_owned());
    }
    if !crate::input_policy::VOICE_INPUT_ENABLED {
        return Ok(Vec::new());
    }
    Ok(state.replay_latest_wake(window.label()))
}

/// 只读模型状态：转发 Voice 的 `get_model_status`，把 `model_status` 事件原样交给调用方。
///
/// 旧版 Voice 不认识这个命令时会回 `BAD_COMMAND`（或到超时），调用方按
/// `available=false` 降级，不把它当成“缺模型”。这里不改动既有 `get_status` 语义，
/// 也不发任何加载/预热命令。
pub(crate) async fn model_status_snapshot() -> Result<Value, String> {
    let event = send_command(
        b"{\"cmd\":\"get_model_status\"}\n",
        Reply::Event("model_status"),
    )
    .await?;
    event.ok_or_else(|| "语音模型状态响应为空".to_owned())
}

#[tauri::command]
pub async fn voice_tool_get_status() -> Result<Value, String> {
    let mut status = send_command(b"{\"cmd\":\"get_status\"}\n", Reply::Status)
        .await?
        .ok_or_else(|| "语音状态响应为空".to_owned())?;

    // 阈值与识别语言由同一次 `get_status` 的第二个事件 `parameters` 送达。合进状态
    // 对象后前端才能展示灵敏度滑杆与识别语言（BIT-CONFIG-03 / BIT-CONFIG-13）；
    // 拿不到参数不算致命——状态本身仍然可用，只是设置项显示为未知。
    if let Ok(Some(parameters)) = send_command(b"{\"cmd\":\"get_status\"}\n", Reply::Parameters).await
    {
        if let (Some(target), Some(source)) = (status.as_object_mut(), parameters.as_object()) {
            for (key, value) in source {
                if key != "event" {
                    target.insert(key.clone(), value.clone());
                }
            }
        }
    }

    Ok(status)
}

/// 把外部输入转义成 JSON 字符串内容。控制字符必须转义，否则换行会把一条命令拆成
/// 两行、破坏 audio.sock 的 JSONL 分帧。
fn escape_json_string(value: &str) -> String {
    let mut escaped = String::with_capacity(value.len());
    for ch in value.chars() {
        match ch {
            '"' => escaped.push_str("\\\""),
            '\\' => escaped.push_str("\\\\"),
            '\n' => escaped.push_str("\\n"),
            '\r' => escaped.push_str("\\r"),
            '\t' => escaped.push_str("\\t"),
            c if (c as u32) < 0x20 => escaped.push_str(&format!("\\u{:04x}", c as u32)),
            c => escaped.push(c),
        }
    }
    escaped
}

#[tauri::command]
pub async fn voice_tool_set_switches(
    wake: Option<bool>,
    asr: Option<bool>,
    request_id: Option<String>,
) -> Result<(), String> {
    // 字段级意图：只把调用方给出的字段发给语音服务，未给出的字段由服务端沿用
    // 当前生效值。用本地快照拼装全量请求会把另一个开关带回旧值。
    if wake.is_none() && asr.is_none() {
        return Err("至少需要给出 wake 或 asr 之一".to_owned());
    }
    let mut payload = String::from("{\"cmd\":\"set_switches\"");
    if let Some(wake) = wake {
        payload.push_str(&format!(",\"wake\":{wake}"));
    }
    if let Some(asr) = asr {
        payload.push_str(&format!(",\"asr\":{asr}"));
    }
    if let Some(request_id) = request_id.filter(|value| !value.is_empty()) {
        payload.push_str(&format!(
            ",\"request_id\":\"{}\"",
            escape_json_string(&request_id)
        ));
    }
    payload.push_str("}\n");
    send_command(payload.as_bytes(), Reply::Sent)
        .await
        .map(|_| ())
}

/// 切换录音设备。`default` 表示跟随系统默认源，其余取值必须来自服务端枚举出的设备名
/// （服务端还会再校验一次；这里只挡掉空值，免得发一条必然被拒的命令）。
#[tauri::command]
pub async fn voice_tool_set_audio_source(source: String) -> Result<(), String> {
    let source = source.trim();
    if source.is_empty() {
        return Err("录音设备不能为空".to_owned());
    }
    let payload = format!(
        "{{\"cmd\":\"set_audio_source\",\"source\":\"{}\"}}\n",
        escape_json_string(source)
    );
    send_command(payload.as_bytes(), Reply::Sent)
        .await
        .map(|_| ())
}

#[tauri::command]
pub async fn voice_tool_set_asr_model(model: String) -> Result<(), String> {
    let _ = model;
    Err("识别模型由 Gateway 管理，请修改 Gateway 配置".to_owned())
}

/// 规范化识别语言：小写、去空白、逐个元素校验，整串出现过 `auto` 就收敛成 `auto`
/// （与服务端同规则）。非法取值直接拒绝而不是回落默认——界面会把这个值显示成已生效，
/// 而服务端拒绝后生效的仍是旧语言。
fn normalize_language(language: &str) -> Result<String, String> {
    if language.trim().is_empty() {
        return Err("识别语言不能为空".to_owned());
    }
    let mut tokens: Vec<String> = Vec::new();
    for raw in language.split(',') {
        let token = raw.trim().to_ascii_lowercase();
        if token.is_empty() || (token != "auto" && !ASR_LANGUAGES.contains(&token.as_str())) {
            return Err(format!("不支持的识别语言：{raw}"));
        }
        tokens.push(token);
    }
    if tokens.iter().any(|token| token == "auto") {
        return Ok("auto".to_owned());
    }
    Ok(tokens.join(","))
}

/// 设置识别语言。写侧只有这一条命令，读侧由 `get_status` 的 `parameters` 事件带回
/// `qwen3_language`；服务端改语言不重建后端、不打断现役会话，对下一次识别生效。
#[tauri::command]
pub async fn voice_tool_set_language(language: String) -> Result<Value, String> {
    let language = normalize_language(&language)?;
    let payload = format!(
        "{{\"cmd\":\"set_language\",\"language\":\"{}\"}}\n",
        escape_json_string(&language)
    );
    let event = send_command(payload.as_bytes(), Reply::Language(&language))
        .await?
        .ok_or_else(|| "语音服务未确认识别语言".to_owned())?;
    Ok(event)
}

/// 主动请求设备枚举，等待服务清单；超时不能冒充「没有设备」。
#[tauri::command]
pub async fn voice_tool_get_audio_sources() -> Result<Value, String> {
    let request_id = uuid::Uuid::new_v4().to_string();
    let payload = format!(
        "{{\"cmd\":\"get_status\",\"request_id\":\"{}\"}}\n",
        escape_json_string(&request_id)
    );
    let event = send_command(payload.as_bytes(), Reply::AudioSources(&request_id)).await?;
    event
        .and_then(|event| event.get("sources").cloned())
        .filter(Value::is_array)
        .ok_or_else(|| "语音服务返回的设备清单无效".to_owned())
}

/// 唤醒灵敏度。规格把用户语义定在「越灵敏越容易触发」，而服务端的 `kws_threshold`
/// 是概率阈值、越低越灵敏，所以取值由前端按档位映射后传进来；这里只做与语音服务
/// 一致的边界校验（`bibit-voice/src/audio/main.cpp` 的 clamp 是 0.05–0.95），
/// 越界直接拒绝而不是静默夹取——静默夹取会让界面显示的档位与实际生效值不一致。
///
/// 只发 `kws_threshold` 一个字段：`set_thresholds` 对未给出的字段沿用当前生效值，
/// 拼全量请求会把 `kws_score` / `vad_threshold` 等带回本地快照里的旧值。
#[tauri::command]
pub async fn voice_tool_set_kws_threshold(threshold: f64) -> Result<(), String> {
    if !(0.05..=0.95).contains(&threshold) {
        return Err("灵敏度阈值必须在 0.05 到 0.95 之间".to_owned());
    }
    let payload = format!(
        "{{\"cmd\":\"set_thresholds\",\"kws_threshold\":{:.4}}}\n",
        threshold
    );
    send_command(payload.as_bytes(), Reply::Sent)
        .await
        .map(|_| ())
}

#[tauri::command]
pub async fn voice_tool_start_manual_asr<R: Runtime>(
    window: WebviewWindow<R>,
) -> Result<(), String> {
    if !matches!(window.label(), "voice-ball" | "voice-overlay") {
        return Err("该窗口不能启动语音识别".to_owned());
    }
    start_manual_asr().await
}

/// 原生入口（全局快捷键）启动一次手动录音，不经过 webview。
pub async fn start_manual_asr() -> Result<(), String> {
    crate::voice_overlay::resume_voice_mode();
    send_command(b"{\"cmd\":\"start_manual_asr\"}\n", Reply::Sent)
        .await
        .map(|_| ())
}

#[tauri::command]
pub async fn voice_tool_cancel_current<R: Runtime>(
    app: AppHandle<R>,
    window: WebviewWindow<R>,
    resume_voice_mode: Option<bool>,
) -> Result<(), String> {
    if window.label() != "voice-overlay" {
        return Err("该窗口不能取消语音识别".to_owned());
    }
    if resume_voice_mode == Some(true) {
        crate::voice_overlay::resume_voice_mode();
    }
    cancel_current(&app).await
}

#[tauri::command]
pub async fn voice_tool_cancel<R: Runtime>(
    window: WebviewWindow<R>,
    session_id: u64,
    state: State<'_, VoiceSessionState>,
) -> Result<(), String> {
    if window.label() != "voice-overlay" {
        return Err("该窗口不能取消语音识别".to_owned());
    }
    state.cancel_session(session_id).await
}

#[cfg(test)]
mod socket_tests;

#[cfg(test)]
mod tests {
    use super::{
        cancel_command, escape_json_string, normalize_language, socket_dirs_for,
        validated_socket_path, voice_tool_set_asr_model, VoiceEventBuffer, VoiceSessionState,
    };
    use serde_json::json;

    #[test]
    fn screenshot_revision_survives_missing_voice_socket_reconnections() {
        let sessions = VoiceSessionState::default();
        let captured = sessions.input_revision();
        let bridge = sessions.reset_bridge();
        for _ in 0..3 {
            let connection = sessions.begin_connection(bridge).unwrap();
            assert_eq!(sessions.input_revision(), captured);
            sessions.disconnect(connection);
            assert_eq!(sessions.input_revision(), captured);
        }
    }

    #[test]
    fn screenshot_revision_changes_when_another_recording_starts() {
        let sessions = VoiceSessionState::default();
        sessions.observe(0, &json!({"event":"asr_state","state":"started","reason":"manual","session_id":1}));
        let captured = sessions.input_revision();
        sessions.observe(0, &json!({"event":"recognizing","session_id":1}));
        assert_eq!(sessions.input_revision(), captured);
        sessions.observe(0, &json!({"event":"asr_state","state":"started","reason":"manual","session_id":2}));
        assert_ne!(sessions.input_revision(), captured);
        let new_recording = sessions.input_revision();
        sessions.observe(0, &json!({"event":"session_exit","session_id":2}));
        assert_eq!(sessions.input_revision(), new_recording);
        sessions.reset_bridge();
        assert_eq!(sessions.input_revision(), new_recording, "空闲重连不代表新录音");
    }

    #[test]
    fn escape_json_string_keeps_frames_intact() {
        assert_eq!(escape_json_string("plain"), "plain");
        assert_eq!(escape_json_string("a\"b"), "a\\\"b");
        assert_eq!(escape_json_string("a\\b"), "a\\\\b");
        assert_eq!(escape_json_string("a\nb"), "a\\nb");
        assert_eq!(escape_json_string("a\u{1}b"), "a\\u0001b");
        // 转义结果必须能被 JSON 解析回原值，否则分帧与回执都会错。
        let raw = "line\nbreak\"quote\"\\tail\u{2}";
        let decoded: String =
            serde_json::from_str(&format!("\"{}\"", escape_json_string(raw))).unwrap();
        assert_eq!(decoded, raw);
    }

    #[test]
    fn socket_dirs_prefer_session_path_then_legacy_fallback() {
        assert_eq!(
            socket_dirs_for(Some(std::ffi::OsStr::new("/run/user/4242"))),
            vec![
                std::path::PathBuf::from("/run/user/4242/bibit"),
                std::path::PathBuf::from("/run/bibit"),
            ]
        );
        assert_eq!(
            socket_dirs_for(None),
            vec![std::path::PathBuf::from("/run/bibit")]
        );
        assert_eq!(
            socket_dirs_for(Some(std::ffi::OsStr::new(""))),
            socket_dirs_for(None)
        );
    }

    #[cfg(unix)]
    #[test]
    fn session_directory_without_tool_socket_is_not_a_valid_endpoint() {
        use std::os::unix::{fs::PermissionsExt, net::UnixListener};
        let directory = tempfile::tempdir().unwrap();
        std::fs::set_permissions(directory.path(), std::fs::Permissions::from_mode(0o700)).unwrap();
        assert!(validated_socket_path(directory.path()).is_err());
        let socket = directory.path().join("tool.sock");
        let _listener = UnixListener::bind(&socket).unwrap();
        std::fs::set_permissions(&socket, std::fs::Permissions::from_mode(0o600)).unwrap();
        assert_eq!(validated_socket_path(directory.path()).unwrap(), socket);
        std::fs::set_permissions(&socket, std::fs::Permissions::from_mode(0o666)).unwrap();
        assert!(validated_socket_path(directory.path()).is_err());
    }

    #[test]
    fn cancel_command_keeps_numeric_session_id_and_jsonl_terminator() {
        assert_eq!(cancel_command(7), "{\"cmd\":\"cancel\",\"session_id\":7}\n");
    }

    #[tokio::test]
    async fn model_selection_is_rejected_without_contacting_voice() {
        for model in ["sensevoice", "qwen3-asr", "vendor/custom-asr-v2", ""] {
            let error = voice_tool_set_asr_model(model.to_owned()).await.unwrap_err();
            assert!(error.contains("Gateway"), "模型 {model:?} 必须说明管理来源");
        }
    }

    #[test]
    fn language_normalization_matches_the_service_contract() {
        // 规范取值：小写、去空白、保持逗号列表顺序。
        assert_eq!(normalize_language("ZH, en").unwrap(), "zh,en");
        assert_eq!(normalize_language("yue").unwrap(), "yue");
        // 出现过 auto 就收敛成 auto（服务端只在整串合法时才认它）。
        assert_eq!(normalize_language("zh,auto").unwrap(), "auto");
        // 含空元素或未知语言的整串被拒，绝不回落默认——回落等于界面报出一个没生效的值。
        assert!(normalize_language("").is_err());
        assert!(normalize_language("zh,").is_err());
        assert!(normalize_language("fr").is_err());
        assert!(normalize_language("autozh").is_err());
    }

    #[test]
    fn replay_returns_only_the_latest_wake_sequence_once_per_consumer() {
        let buffer = VoiceEventBuffer::default();
        buffer.push(json!({"event":"wake_triggered","session_id":1}));
        buffer.push(json!({"event":"asr_final","session_id":1,"text":"旧"}));
        buffer.push(json!({"event":"wake_triggered","session_id":2}));
        buffer.push(json!({"event":"asr_final","session_id":2,"text":"新"}));

        assert_eq!(
            buffer.replay_latest_wake("voice-overlay"),
            vec![
                json!({"event":"wake_triggered","session_id":2}),
                json!({"event":"asr_final","session_id":2,"text":"新"}),
            ]
        );
        assert!(buffer.replay_latest_wake("voice-overlay").is_empty());
    }

    #[test]
    fn manual_start_is_replayed_and_tracks_the_cancellable_session() {
        let buffer = VoiceEventBuffer::default();
        let state = VoiceSessionState::default();
        let manual =
            json!({"event":"asr_state","state":"started","reason":"manual","session_id":4});
        for event in [
            json!({"event":"wake_triggered","session_id":3}),
            json!({"event":"listening","session_id":4}),
            manual.clone(),
        ] {
            buffer.push(event.clone());
            state.observe(0, &event);
        }
        assert_eq!(state.snapshot().unwrap().session_id, 4);
        assert_eq!(buffer.replay_latest_wake("voice-overlay"), vec![manual]);
        assert!(buffer.replay_latest_wake("voice-overlay").is_empty());

        state.observe(
            0,
            &json!({"event":"asr_state","state":"started","reason":"followup","session_id":5}),
        );
        state.observe(0, &json!({"event":"session_cancelled","session_id":3}));
        assert_eq!(state.snapshot().unwrap().session_id, 5);
        state.observe(0, &json!({"event":"session_cancelled","session_id":4}));
        state.observe(0, &json!({"event":"session_exit"}));
        assert_eq!(state.snapshot().unwrap().session_id, 5);
        state.observe(0, &json!({"event":"session_cancelled","session_id":5}));
        assert_eq!(state.snapshot(), None);
    }

    #[test]
    fn replay_cursors_are_independent_for_multiple_consumers() {
        let buffer = VoiceEventBuffer::default();
        buffer.push(json!({"event":"wake_triggered","session_id":3}));
        buffer.push(json!({"event":"asr_final","session_id":3,"text":"保留"}));

        assert_eq!(buffer.replay_latest_wake("first").len(), 2);
        assert_eq!(buffer.replay_latest_wake("first").len(), 0);
        assert_eq!(buffer.replay_latest_wake("second").len(), 2);
    }
}

#[cfg(test)]
mod keyboard_only_tests {
    use super::*;

    #[tokio::test]
    async fn keyboard_only_rejects_commands_before_opening_any_service_socket() {
        for payload in [
            b"{\"cmd\":\"start_manual_asr\"}\n".as_slice(),
            b"{\"cmd\":\"set_switches\",\"wake\":true,\"asr\":true}\n".as_slice(),
            b"{\"cmd\":\"get_status\"}\n".as_slice(),
        ] {
            assert_eq!(send_command(payload, Reply::Sent).await.unwrap_err(), "当前仅支持键盘输入");
        }
    }
}
