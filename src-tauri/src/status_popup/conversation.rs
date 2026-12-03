#[cfg(feature = "demo-runtime")]
use crate::demo_runtime::DemoRuntimeEvent;
use crate::{
    core::threads::commands::{create_message, delete_message, list_messages, modify_message},
    runtime::{RuntimeEvent, RuntimeEventEnvelope},
};
use serde::Serialize;
#[cfg(feature = "demo-runtime")]
use serde_json::json;
use serde_json::Value;
use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, Mutex, MutexGuard},
};
use tauri::{AppHandle, Emitter, State};

pub const CONVERSATION_EVENT: &str = "conversation-event";

#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(tag = "type", rename_all_fields = "camelCase")]
pub enum ConversationEvent {
    #[serde(rename = "conversation.selected")]
    Selected {
        cursor: u64,
        origin_window: String,
        session_id: Option<String>,
        target_id: Option<String>,
    },
    #[serde(rename = "conversation.draft_changed")]
    DraftChanged {
        cursor: u64,
        origin_window: String,
        session_id: String,
        draft: String,
        target_id: Option<String>,
    },
    #[serde(rename = "conversation.message_created")]
    MessageCreated {
        cursor: u64,
        origin_window: String,
        message: Value,
    },
    #[serde(rename = "conversation.message_updated")]
    MessageUpdated {
        cursor: u64,
        origin_window: String,
        message: Value,
    },
    #[serde(rename = "conversation.message_deleted")]
    MessageDeleted {
        cursor: u64,
        origin_window: String,
        session_id: String,
        message_id: String,
    },
    #[serde(rename = "runtime.event")]
    Runtime {
        cursor: u64,
        origin_window: String,
        event: RuntimeEventEnvelope,
    },
}

impl ConversationEvent {
    pub const fn cursor(&self) -> u64 {
        match self {
            Self::Selected { cursor, .. }
            | Self::DraftChanged { cursor, .. }
            | Self::MessageCreated { cursor, .. }
            | Self::MessageUpdated { cursor, .. }
            | Self::MessageDeleted { cursor, .. }
            | Self::Runtime { cursor, .. } => *cursor,
        }
    }
}

#[derive(Clone, Copy, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum RuntimeProjectionStatus {
    Running,
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ActiveRuntimeProjection {
    #[serde(skip)]
    runtime_id: String,
    #[serde(skip)]
    runtime_epoch: String,
    pub run_id: String,
    pub session_id: String,
    pub last_sequence: u64,
    pub content: String,
    pub status: RuntimeProjectionStatus,
}

#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ConversationSnapshot {
    pub cursor: u64,
    pub target_id: Option<String>,
    pub selected_session_id: Option<String>,
    pub drafts: HashMap<String, String>,
    pub messages: Vec<Value>,
    pub active_run: Option<ActiveRuntimeProjection>,
}

#[derive(Debug, Default)]
struct ConversationState {
    cursor: u64,
    selections: HashMap<String, WindowSelection>,
    selection_requests: HashMap<String, u64>,
    drafts: HashMap<(Option<String>, String), String>,
    active_runs: HashMap<String, ActiveRuntimeProjection>,
    run_origins: HashMap<String, String>,
    focused_window: Option<String>,
    deleted_sessions: HashSet<(Option<String>, String)>,
}

/// 每个窗口各自记住自己选中的会话。
#[derive(Clone, Debug, Default)]
struct WindowSelection {
    target_id: Option<String>,
    session_id: Option<String>,
}

/// 浮窗单独一份选中，其余窗口（主窗口与托盘弹窗）共用一份。
///
/// 浮窗是主窗口之上的临时插曲：它在自己那份会话里换会话，不应该把主窗口
/// 拽到别的页面上；托盘弹窗本来就是主窗口的迷你视图，跟随主窗口更合理。
fn selection_key(window: &str) -> &str {
    if window == "voice-overlay" {
        window
    } else {
        "main"
    }
}

#[derive(Debug, Default)]
pub struct ConversationCoordinator {
    state: Mutex<ConversationState>,
}

impl ConversationCoordinator {
    pub fn record_focus(&self, window: &str) {
        if matches!(window, "main" | "status-popup" | "voice-overlay") {
            self.lock_state().focused_window = Some(selection_key(window).to_owned());
        }
    }

    pub fn screenshot_selection(&self) -> ConversationSnapshot {
        let window = self.lock_state().focused_window.clone().unwrap_or_else(|| "main".to_owned());
        self.state_snapshot_for_window(&window, None, None)
    }

    fn lock_state(&self) -> MutexGuard<'_, ConversationState> {
        self.state
            .lock()
            .expect("conversation coordinator mutex poisoned")
    }

    fn advance_cursor(state: &mut ConversationState) -> u64 {
        state.cursor = state
            .cursor
            .checked_add(1)
            .expect("conversation cursor exhausted");
        state.cursor
    }

    pub fn record_run_origin(&self, run_id: impl Into<String>, origin_window: impl Into<String>) {
        let mut state = self.lock_state();
        state.run_origins.insert(run_id.into(), origin_window.into());
    }

    pub fn run_origin(&self, run_id: Option<&str>) -> Option<String> {
        let state = self.lock_state();
        run_id.and_then(|id| state.run_origins.get(id).cloned())
    }

    pub fn select_session(
        &self,
        origin_window: impl Into<String>,
        session_id: Option<String>,
    ) -> Option<ConversationEvent> {
        self.select_session_for(origin_window, session_id, None)
    }

    pub fn select_session_for(
        &self,
        origin_window: impl Into<String>,
        session_id: Option<String>,
        target_id: Option<String>,
    ) -> Option<ConversationEvent> {
        let origin_window = origin_window.into();
        let request = self.begin_selection(&origin_window);
        self.select_requested_session(origin_window, session_id, target_id, request).ok()
    }

    pub(crate) fn begin_selection(&self, origin_window: &str) -> u64 {
        let mut state = self.lock_state();
        let request = state.selection_requests.entry(selection_key(origin_window).to_owned()).or_default();
        *request = request.checked_add(1).expect("conversation selection request exhausted");
        *request
    }

    pub(crate) fn select_requested_session(
        &self,
        origin_window: String,
        session_id: Option<String>,
        target_id: Option<String>,
        request: u64,
    ) -> Result<ConversationEvent, String> {
        let mut state = self.lock_state();
        if state.selection_requests.get(selection_key(&origin_window)) != Some(&request) {
            return Err("会话选择已被新的请求取代".into());
        }
        if session_id.as_ref().is_some_and(|id| {
            state.deleted_sessions.contains(&(target_id.clone(), id.clone()))
        }) {
            return Err("会话已删除".into());
        }
        state.selections.insert(
            selection_key(&origin_window).to_owned(),
            WindowSelection {
                target_id: target_id.clone(),
                session_id: session_id.clone(),
            },
        );
        let cursor = Self::advance_cursor(&mut state);
        Ok(ConversationEvent::Selected {
            cursor,
            origin_window,
            session_id,
            target_id,
        })
    }

    pub fn update_draft(
        &self,
        origin_window: impl Into<String>,
        session_id: impl Into<String>,
        draft: String,
    ) -> ConversationEvent {
        self.update_draft_for(origin_window, session_id, draft, None)
    }

    pub fn update_draft_for(
        &self,
        origin_window: impl Into<String>,
        session_id: impl Into<String>,
        draft: String,
        target_id: Option<String>,
    ) -> ConversationEvent {
        let mut state = self.lock_state();
        let session_id = session_id.into();
        let draft = if state.deleted_sessions.contains(&(target_id.clone(), session_id.clone())) {
            String::new()
        } else {
            state.drafts.insert((target_id.clone(), session_id.clone()), draft.clone());
            draft
        };
        let cursor = Self::advance_cursor(&mut state);
        ConversationEvent::DraftChanged {
            cursor,
            origin_window: origin_window.into(),
            session_id,
            draft,
            target_id,
        }
    }

    pub fn session_is_deleted(&self, session_id: &str, target_id: Option<&str>) -> bool {
        self.lock_state()
            .deleted_sessions
            .contains(&(target_id.map(str::to_owned), session_id.to_owned()))
    }

    /// 删除成功后立即剪断原生选择，避免前端事件尚未到达时又用旧 ID 发起截图。
    pub fn session_deleted(
        &self,
        session_id: &str,
        target_id: Option<&str>,
        runtime_id: &str,
        runtime_epoch: &str,
    ) {
        let mut state = self.lock_state();
        // Session ID 不复用；保留失效标记，拒绝删除后才到达的 IPC 回写。
        state
            .deleted_sessions
            .insert((target_id.map(str::to_owned), session_id.to_owned()));
        let matches_target =
            |candidate: Option<&str>| target_id.is_none_or(|target| candidate == Some(target));
        for selection in state.selections.values_mut() {
            if selection.session_id.as_deref() == Some(session_id)
                && matches_target(selection.target_id.as_deref())
            {
                selection.session_id = None;
            }
        }
        state.drafts.retain(|(draft_target, draft_session), _| {
            draft_session != session_id || !matches_target(draft_target.as_deref())
        });
        if state.active_runs.get(session_id).is_some_and(|active| {
            active.runtime_id == runtime_id && active.runtime_epoch == runtime_epoch
        }) {
            let active = state.active_runs.remove(session_id).unwrap();
            state.run_origins.remove(&active.run_id);
        }
    }

    pub fn message_created(
        &self,
        origin_window: impl Into<String>,
        message: Value,
    ) -> ConversationEvent {
        let mut state = self.lock_state();
        let cursor = Self::advance_cursor(&mut state);
        ConversationEvent::MessageCreated {
            cursor,
            origin_window: origin_window.into(),
            message,
        }
    }

    pub fn message_updated(
        &self,
        origin_window: impl Into<String>,
        message: Value,
    ) -> ConversationEvent {
        let mut state = self.lock_state();
        let cursor = Self::advance_cursor(&mut state);
        ConversationEvent::MessageUpdated {
            cursor,
            origin_window: origin_window.into(),
            message,
        }
    }

    pub fn message_deleted(
        &self,
        origin_window: impl Into<String>,
        session_id: String,
        message_id: String,
    ) -> ConversationEvent {
        let mut state = self.lock_state();
        let cursor = Self::advance_cursor(&mut state);
        ConversationEvent::MessageDeleted {
            cursor,
            origin_window: origin_window.into(),
            session_id,
            message_id,
        }
    }

    pub fn apply_runtime_envelope(
        &self,
        origin_window: impl Into<String>,
        event: RuntimeEventEnvelope,
    ) -> Option<ConversationEvent> {
        let mut state = self.lock_state();
        let session_id = event.session_id.clone();
        let run_id = event.run_id.clone();
        let sequence = event.sequence;
        let accepted = match (&event.event, run_id.as_deref()) {
            (RuntimeEvent::RunStarted { .. }, Some(run_id)) if sequence == 0 => {
                let duplicate = state
                    .active_runs
                    .get(&session_id)
                    .is_some_and(|active| active.run_id == run_id);
                if duplicate {
                    false
                } else {
                    state.active_runs.insert(
                        session_id.clone(),
                        ActiveRuntimeProjection {
                            runtime_id: event.runtime_id.clone(),
                            runtime_epoch: event.runtime_epoch.clone(),
                            run_id: run_id.to_owned(),
                            session_id: session_id.clone(),
                            last_sequence: sequence,
                            content: String::new(),
                            status: RuntimeProjectionStatus::Running,
                        },
                    );
                    true
                }
            }
            (RuntimeEvent::TextDelta { delta, .. }, Some(run_id)) => state
                .active_runs
                .get_mut(&session_id)
                .is_some_and(|active| {
                    if active.run_id == run_id && sequence == active.last_sequence.saturating_add(1)
                    {
                        active.last_sequence = sequence;
                        active.content.push_str(delta);
                        true
                    } else {
                        false
                    }
                }),
            (event, Some(run_id)) if event.is_terminal() => {
                let terminal_matches = state.active_runs.get(&session_id).is_some_and(|active| {
                    active.run_id == run_id && sequence == active.last_sequence.saturating_add(1)
                });
                if terminal_matches {
                    state.active_runs.remove(&session_id);
                    state.run_origins.remove(run_id);
                }
                terminal_matches
            }
            (_, Some(run_id)) => state
                .active_runs
                .get_mut(&session_id)
                .is_some_and(|active| {
                    if active.run_id == run_id && sequence == active.last_sequence.saturating_add(1)
                    {
                        active.last_sequence = sequence;
                        true
                    } else {
                        false
                    }
                }),
            _ => false,
        };

        if !accepted {
            return None;
        }
        let cursor = Self::advance_cursor(&mut state);
        Some(ConversationEvent::Runtime {
            cursor,
            origin_window: origin_window.into(),
            event,
        })
    }

    #[cfg(feature = "demo-runtime")]
    pub fn apply_runtime_event(
        &self,
        origin_window: impl Into<String>,
        event: DemoRuntimeEvent,
    ) -> Option<ConversationEvent> {
        let envelope = demo_runtime_envelope(event);
        self.apply_runtime_envelope(origin_window, envelope)
    }

    pub fn active_run_id(&self, session_id: &str) -> Option<String> {
        self.lock_state()
            .active_runs
            .get(session_id)
            .map(|active| active.run_id.clone())
    }

    pub fn state_snapshot(&self) -> ConversationSnapshot {
        self.state_snapshot_for_window("main", None, None)
    }

    pub fn state_snapshot_for_window(
        &self,
        window: &str,
        session_id: Option<&str>,
        target_id: Option<&str>,
    ) -> ConversationSnapshot {
        let state = self.lock_state();
        let selection = state
            .selections
            .get(selection_key(window))
            .cloned()
            .unwrap_or_default();
        let target_id = target_id
            .map(str::to_owned)
            .or_else(|| selection.target_id.clone());
        let selected_session_id =
            if target_id.as_deref() == selection.target_id.as_deref() {
                selection.session_id.clone()
            } else {
                None
            };
        let target_session_id = session_id.or(selected_session_id.as_deref());
        let drafts = state
            .drafts
            .iter()
            .filter(|((draft_target, _), _)| draft_target.as_deref() == target_id.as_deref())
            .map(|((_, session_id), draft)| (session_id.clone(), draft.clone()))
            .collect();
        let active_run = target_session_id
            .and_then(|target| state.active_runs.get(target))
            .cloned();
        ConversationSnapshot {
            cursor: state.cursor,
            target_id,
            selected_session_id,
            drafts,
            messages: Vec::new(),
            active_run,
        }
    }
}

#[cfg(feature = "demo-runtime")]
fn demo_runtime_envelope(event: DemoRuntimeEvent) -> RuntimeEventEnvelope {
    let (run_id, session_id, sequence, runtime_event) = match event {
        DemoRuntimeEvent::RunStarted {
            run_id,
            session_id,
            sequence,
        } => (
            run_id,
            session_id,
            sequence,
            RuntimeEvent::RunStarted {
                user_message_id: "demo".into(),
            },
        ),
        DemoRuntimeEvent::MessageDelta {
            run_id,
            session_id,
            sequence,
            delta,
        } => (
            run_id,
            session_id,
            sequence,
            RuntimeEvent::TextDelta {
                message_id: "demo-assistant".into(),
                delta,
            },
        ),
        DemoRuntimeEvent::MessageCompleted {
            run_id,
            session_id,
            sequence,
            ..
        } => (
            run_id,
            session_id,
            sequence,
            RuntimeEvent::RunCompleted {
                stop_reason: Some("demo".into()),
            },
        ),
        DemoRuntimeEvent::RunCancelled {
            run_id,
            session_id,
            sequence,
        } => (
            run_id,
            session_id,
            sequence,
            RuntimeEvent::RunCancelled {
                reason: Some("demo".into()),
            },
        ),
        DemoRuntimeEvent::RunFailed {
            run_id,
            session_id,
            sequence,
            message,
        } => (
            run_id,
            session_id,
            sequence,
            RuntimeEvent::RunFailed {
                error: crate::runtime::RuntimeError::new(
                    crate::runtime::RuntimeErrorCode::RunFailed,
                    message,
                ),
            },
        ),
    };
    RuntimeEventEnvelope::new_run("demo", session_id, run_id, sequence, runtime_event)
}

#[cfg(feature = "demo-runtime")]
pub fn demo_assistant_message(
    session_id: &str,
    run_id: &str,
    user_message_id: &str,
    content: &str,
    timestamp: u64,
) -> Value {
    json!({
        "id": run_id,
        "object": "thread.message",
        "thread_id": session_id,
        "role": "assistant",
        "content": [{
            "type": "text",
            "text": {
                "value": content,
                "annotations": []
            }
        }],
        "status": "ready",
        "created_at": timestamp,
        "completed_at": timestamp,
        "metadata": {
            "parentId": user_message_id,
            "runtime": "demo"
        },
        "type": "text"
    })
}

fn emit_event(app: &AppHandle, event: &ConversationEvent) -> Result<(), String> {
    app.emit(CONVERSATION_EVENT, event)
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn conversation_snapshot(
    app: AppHandle,
    coordinator: State<'_, ConversationCoordinator>,
    session_id: Option<String>,
    manager: State<'_, Arc<crate::runtime::manager::RuntimeManager>>,
    expected_target_id: Option<String>,
    origin_window: Option<String>,
) -> Result<ConversationSnapshot, String> {
    // 每个窗口拿到的是自己那一份选中：浮窗换会话不会改变主窗口的投影。
    let window = origin_window.unwrap_or_else(|| "main".to_owned());
    if let Some(target) = expected_target_id {
        let gateway = manager
            .active_gateway()
            .await
            .map_err(|error| error.message)?;
        if gateway.target_id() != target {
            return Err("Runtime 目标已改变".into());
        }
        return Ok(coordinator.state_snapshot_for_window(
            &window,
            session_id.as_deref(),
            Some(&target),
        ));
    }
    let mut snapshot = coordinator.state_snapshot_for_window(&window, session_id.as_deref(), None);
    if snapshot.target_id.is_some() {
        snapshot.selected_session_id = None;
        snapshot.active_run = None;
    }
    let target_session_id = session_id.or_else(|| snapshot.selected_session_id.clone());
    if let Some(target_session_id) = target_session_id {
        snapshot.messages = list_messages(app, target_session_id).await?;
    }
    Ok(snapshot)
}

#[tauri::command]
pub async fn conversation_select_session(
    app: AppHandle,
    coordinator: State<'_, ConversationCoordinator>,
    origin_window: String,
    session_id: Option<String>,
    manager: State<'_, Arc<crate::runtime::manager::RuntimeManager>>,
    expected_target_id: Option<String>,
) -> Result<(), String> {
    // Runtime 检查可能挂起；只允许同一选择域内最后进入的请求写入。
    let request = coordinator.begin_selection(&origin_window);
    if let Some(target) = expected_target_id.as_deref() {
        let gateway = manager
            .active_gateway()
            .await
            .map_err(|error| error.message)?;
        if gateway.target_id() != target {
            return Err("Runtime 目标已改变".into());
        }
    }
    let event =
        coordinator.select_requested_session(origin_window, session_id, expected_target_id, request)?;
    emit_event(&app, &event)
}

#[tauri::command]
pub async fn conversation_update_draft(
    app: AppHandle,
    coordinator: State<'_, ConversationCoordinator>,
    origin_window: String,
    session_id: String,
    draft: String,
    manager: State<'_, Arc<crate::runtime::manager::RuntimeManager>>,
    expected_target_id: Option<String>,
) -> Result<(), String> {
    if let Some(target) = expected_target_id.as_deref() {
        let gateway = manager
            .active_gateway()
            .await
            .map_err(|error| error.message)?;
        if gateway.target_id() != target {
            return Err("Runtime 目标已改变".into());
        }
    }
    let event = coordinator.update_draft_for(origin_window, session_id, draft, expected_target_id);
    emit_event(&app, &event)
}

#[tauri::command]
pub async fn conversation_create_message(
    app: AppHandle,
    coordinator: State<'_, ConversationCoordinator>,
    origin_window: String,
    message: Value,
) -> Result<Value, String> {
    let message = create_message(app.clone(), message).await?;
    let event = coordinator.message_created(origin_window, message.clone());
    emit_event(&app, &event)?;
    Ok(message)
}

#[tauri::command]
pub async fn conversation_modify_message(
    app: AppHandle,
    coordinator: State<'_, ConversationCoordinator>,
    origin_window: String,
    message: Value,
) -> Result<Value, String> {
    let message = modify_message(app.clone(), message).await?;
    let event = coordinator.message_updated(origin_window, message.clone());
    emit_event(&app, &event)?;
    Ok(message)
}

#[tauri::command]
pub async fn conversation_delete_message(
    app: AppHandle,
    coordinator: State<'_, ConversationCoordinator>,
    origin_window: String,
    session_id: String,
    message_id: String,
) -> Result<(), String> {
    delete_message(app.clone(), session_id.clone(), message_id.clone()).await?;
    let event = coordinator.message_deleted(origin_window, session_id, message_id);
    emit_event(&app, &event)
}

#[cfg(test)]
mod tests;
