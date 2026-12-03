use super::*;
#[cfg(feature = "demo-runtime")]
use crate::demo_runtime::DemoRuntimeEvent;

#[test]
fn delayed_selection_cannot_overwrite_the_next_screenshot_target() {
    let coordinator = ConversationCoordinator::default();
    for stale_session in [None, Some("old-session".to_owned())] {
        let old = coordinator.begin_selection("voice-overlay");
        let new = coordinator.begin_selection("voice-overlay");
        coordinator.select_requested_session("voice-overlay".into(), Some("B".into()), Some("target-a".into()), new).unwrap();
        assert!(coordinator.select_requested_session("voice-overlay".into(), stale_session, Some("target-a".into()), old).is_err());
        coordinator.record_focus("voice-overlay");
        let snapshot = coordinator.screenshot_selection();
        assert_eq!(snapshot.selected_session_id.as_deref(), Some("B"));
        assert_eq!(snapshot.target_id.as_deref(), Some("target-a"));
    }
}

#[test]
fn selection_request_order_is_shared_by_main_and_popup_but_not_overlay() {
    let coordinator = ConversationCoordinator::default();
    let old_main = coordinator.begin_selection("main");
    let overlay = coordinator.begin_selection("voice-overlay");
    let popup = coordinator.begin_selection("status-popup");
    assert!(coordinator.select_requested_session("main".into(), None, None, old_main).is_err());
    coordinator.select_requested_session("status-popup".into(), Some("main-B".into()), None, popup).unwrap();
    coordinator.select_requested_session("voice-overlay".into(), Some("overlay-B".into()), Some("target-a".into()), overlay).unwrap();
    assert_eq!(coordinator.state_snapshot().selected_session_id.as_deref(), Some("main-B"));
    coordinator.record_focus("voice-overlay");
    assert_eq!(coordinator.screenshot_selection().selected_session_id.as_deref(), Some("overlay-B"));
}

#[test]
fn deleted_session_selection_returns_error_without_changing_selection() {
    let coordinator = ConversationCoordinator::default();
    coordinator.session_deleted("deleted", Some("target-a"), "bianbu", "epoch-a");
    coordinator.select_session_for("voice-overlay", Some("current".into()), Some("target-a".into())).unwrap();
    let request = coordinator.begin_selection("voice-overlay");
    let error = coordinator.select_requested_session("voice-overlay".into(), Some("deleted".into()), Some("target-a".into()), request).unwrap_err();
    assert_eq!(error, "会话已删除");
    coordinator.record_focus("voice-overlay");
    assert_eq!(coordinator.screenshot_selection().selected_session_id.as_deref(), Some("current"));
}

#[test]
fn screenshot_binding_uses_last_focused_conversation() {
    let coordinator = ConversationCoordinator::default();
    coordinator.select_session_for("main", Some("main-thread".into()), Some("target-a".into()));
    coordinator.select_session_for("voice-overlay", Some("overlay-thread".into()), Some("target-a".into()));
    assert_eq!(coordinator.screenshot_selection().selected_session_id.as_deref(), Some("main-thread"));
    coordinator.record_focus("voice-overlay");
    assert_eq!(coordinator.screenshot_selection().selected_session_id.as_deref(), Some("overlay-thread"));
    coordinator.record_focus("voice-ball");
    assert_eq!(coordinator.screenshot_selection().selected_session_id.as_deref(), Some("overlay-thread"));
    coordinator.record_focus("main");
    assert_eq!(coordinator.screenshot_selection().selected_session_id.as_deref(), Some("main-thread"));
}

#[test]
fn session_selection_keeps_runtime_target_identity() {
    let coordinator = ConversationCoordinator::default();
    let event =
        coordinator.select_session_for("main", Some("same-id".into()), Some("target-a".into()));
    assert_eq!(serde_json::to_value(event).unwrap()["targetId"], "target-a");
    let snapshot = coordinator.state_snapshot();
    assert_eq!(snapshot.target_id.as_deref(), Some("target-a"));
    coordinator.select_session_for("main", Some("same-id".into()), Some("target-b".into()));
    assert_eq!(
        coordinator.state_snapshot().target_id.as_deref(),
        Some("target-b")
    );
    coordinator.select_session("main", Some("hermes-id".into()));
    assert!(coordinator.state_snapshot().target_id.is_none());
}

#[test]
fn coordinator_cursor_is_monotonic_and_drafts_are_per_session() {
    let coordinator = ConversationCoordinator::default();
    let first = coordinator.select_session("main", Some("thread-1".into())).unwrap();
    let second = coordinator.update_draft("status-popup", "thread-1", "草稿".into());

    assert!(second.cursor() > first.cursor());
    let snapshot = coordinator.state_snapshot();
    assert_eq!(snapshot.selected_session_id.as_deref(), Some("thread-1"));
    assert_eq!(
        snapshot.drafts.get("thread-1").map(String::as_str),
        Some("草稿")
    );
}

#[test]
fn runtime_drafts_are_isolated_by_target() {
    let coordinator = ConversationCoordinator::default();
    coordinator.select_session_for("main", Some("same-id".into()), Some("target-a".into()));
    coordinator.update_draft_for(
        "voice-overlay",
        "same-id",
        "目标 A".into(),
        Some("target-a".into()),
    );
    coordinator.update_draft_for(
        "voice-overlay",
        "same-id",
        "目标 B".into(),
        Some("target-b".into()),
    );

    let target_a =
        coordinator.state_snapshot_for_window("main", Some("same-id"), Some("target-a"));
    let target_b =
        coordinator.state_snapshot_for_window("main", Some("same-id"), Some("target-b"));
    assert_eq!(target_a.selected_session_id.as_deref(), Some("same-id"));
    assert_eq!(
        target_a.drafts.get("same-id").map(String::as_str),
        Some("目标 A")
    );
    assert!(target_b.selected_session_id.is_none());
    assert_eq!(
        target_b.drafts.get("same-id").map(String::as_str),
        Some("目标 B")
    );
}

#[test]
fn overlay_selection_does_not_move_the_main_window() {
    let coordinator = ConversationCoordinator::default();
    coordinator.select_session("main", Some("main-thread".into()));
    coordinator.select_session_for(
        "voice-overlay",
        Some("voice-thread".into()),
        Some("target-a".into()),
    );

    let main = coordinator.state_snapshot_for_window("main", None, None);
    assert_eq!(main.selected_session_id.as_deref(), Some("main-thread"));
    assert!(main.target_id.is_none());

    let overlay = coordinator.state_snapshot_for_window("voice-overlay", None, None);
    assert_eq!(
        overlay.selected_session_id.as_deref(),
        Some("voice-thread")
    );
    assert_eq!(overlay.target_id.as_deref(), Some("target-a"));

    // 托盘弹窗是主窗口的迷你视图，仍然跟随主窗口那一份选中。
    let popup = coordinator.state_snapshot_for_window("status-popup", None, None);
    assert_eq!(popup.selected_session_id.as_deref(), Some("main-thread"));
}

#[test]
fn deleted_session_rejects_delayed_selection_and_draft() {
    let coordinator = ConversationCoordinator::default();
    coordinator.session_deleted("deleted-thread", Some("target-a"), "hermes", "epoch-1");
    assert!(coordinator.select_session_for(
        "voice-overlay",
        Some("deleted-thread".into()),
        Some("target-a".into()),
    ).is_none());
    coordinator.update_draft_for(
        "main",
        "deleted-thread",
        "迟到的草稿".into(),
        Some("target-a".into()),
    );
    assert!(coordinator
        .state_snapshot_for_window("voice-overlay", None, None)
        .selected_session_id
        .is_none());
    assert!(coordinator
        .state_snapshot_for_window("main", None, Some("target-a"))
        .drafts
        .is_empty());
    coordinator.select_session_for(
        "main",
        Some("deleted-thread".into()),
        Some("target-b".into()),
    );
    assert_eq!(
        coordinator
            .state_snapshot_for_window("main", None, None)
            .selected_session_id
            .as_deref(),
        Some("deleted-thread")
    );
}

#[test]
fn delayed_deleted_selection_preserves_the_new_session() {
    let coordinator = ConversationCoordinator::default();
    coordinator.session_deleted("deleted-thread", Some("target-a"), "hermes", "epoch-1");
    coordinator.select_session_for(
        "voice-overlay",
        Some("new-thread".into()),
        Some("target-a".into()),
    );
    let before = coordinator.state_snapshot_for_window("voice-overlay", None, None);
    coordinator.select_session_for(
        "voice-overlay",
        Some("deleted-thread".into()),
        Some("target-a".into()),
    );
    let after = coordinator.state_snapshot_for_window("voice-overlay", None, None);
    assert_eq!(after.selected_session_id, before.selected_session_id);
    assert_eq!(after.cursor, before.cursor);
    coordinator.select_session_for("voice-overlay", None, Some("target-a".into()));
    assert!(coordinator.state_snapshot_for_window("voice-overlay", None, None)
        .selected_session_id.is_none());
}

#[test]
fn old_delete_keeps_new_runtime_active_projection() {
    let coordinator = ConversationCoordinator::default();
    coordinator.record_run_origin("run-b", "voice-overlay");
    coordinator.apply_runtime_envelope(
        "voice-overlay",
        RuntimeEventEnvelope::new_run(
            "epoch-b",
            "same-id",
            "run-b",
            0,
            RuntimeEvent::RunStarted {
                user_message_id: "message-b".into(),
            },
        ),
    );
    coordinator.session_deleted("same-id", Some("target-a"), "hermes", "epoch-a");
    assert_eq!(
        coordinator.active_run_id("same-id").as_deref(),
        Some("run-b")
    );
    assert_eq!(
        coordinator.run_origin(Some("run-b")).as_deref(),
        Some("voice-overlay")
    );
}

#[test]
fn deleting_a_session_clears_native_screenshot_binding() {
    let coordinator = ConversationCoordinator::default();
    coordinator.select_session_for(
        "main",
        Some("deleted-thread".into()),
        Some("target-a".into()),
    );
    coordinator.select_session_for(
        "voice-overlay",
        Some("deleted-thread".into()),
        Some("target-a".into()),
    );
    coordinator.update_draft_for(
        "main",
        "deleted-thread",
        "旧草稿".into(),
        Some("target-a".into()),
    );
    coordinator.update_draft_for(
        "main",
        "deleted-thread",
        "别的目标".into(),
        Some("target-b".into()),
    );
    coordinator.record_run_origin("run-1", "main");
    coordinator.apply_runtime_envelope(
        "main",
        RuntimeEventEnvelope::new_run(
            "epoch-1",
            "deleted-thread",
            "run-1",
            0,
            RuntimeEvent::RunStarted {
                user_message_id: "message-1".into(),
            },
        ),
    );

    coordinator.session_deleted("deleted-thread", Some("target-a"), "hermes", "epoch-1");
    coordinator.record_focus("voice-overlay");

    let screenshot = coordinator.screenshot_selection();
    assert!(screenshot.selected_session_id.is_none());
    assert_eq!(screenshot.target_id.as_deref(), Some("target-a"));
    assert!(!screenshot.drafts.contains_key("deleted-thread"));
    assert!(screenshot.active_run.is_none());
    assert!(coordinator
        .state_snapshot_for_window("main", None, None)
        .selected_session_id
        .is_none());
    assert_eq!(
        coordinator
            .state_snapshot_for_window("main", None, Some("target-b"))
            .drafts
            .get("deleted-thread")
            .map(String::as_str),
        Some("别的目标")
    );
    assert!(coordinator.active_run_id("deleted-thread").is_none());
    assert!(coordinator.run_origin(Some("run-1")).is_none());
}

#[cfg(feature = "demo-runtime")]
#[test]
fn demo_assistant_message_uses_run_id_and_user_parent() {
    let message = demo_assistant_message("thread-1", "run-1", "user-1", "完成", 123);

    assert_eq!(message["id"], "run-1");
    assert_eq!(message["thread_id"], "thread-1");
    assert_eq!(message["metadata"]["parentId"], "user-1");
}

#[test]
fn conversation_events_serialize_camel_case_fields() {
    let coordinator = ConversationCoordinator::default();
    let event = coordinator.select_session("status-popup", Some("thread-1".into()));
    let value = serde_json::to_value(event).unwrap();

    assert_eq!(value["type"], "conversation.selected");
    assert_eq!(value["originWindow"], "status-popup");
    assert_eq!(value["sessionId"], "thread-1");
    assert!(value.get("origin_window").is_none());
}

#[cfg(feature = "demo-runtime")]
#[test]
fn runtime_projection_accepts_ordered_events_and_drops_terminal_state() {
    let coordinator = ConversationCoordinator::default();
    let started = DemoRuntimeEvent::RunStarted {
        run_id: "run-1".into(),
        session_id: "thread-1".into(),
        sequence: 0,
    };
    let delta = DemoRuntimeEvent::MessageDelta {
        run_id: "run-1".into(),
        session_id: "thread-1".into(),
        sequence: 1,
        delta: "你好".into(),
    };

    assert!(coordinator.apply_runtime_event("main", started).is_some());
    assert!(coordinator
        .apply_runtime_event("main", delta.clone())
        .is_some());
    assert!(coordinator.apply_runtime_event("main", delta).is_none());

    let active = coordinator
        .state_snapshot_for_window("main", Some("thread-1"), None)
        .active_run
        .unwrap();
    assert_eq!(active.content, "你好");
    assert_eq!(active.last_sequence, 1);
    assert_eq!(
        coordinator.active_run_id("thread-1").as_deref(),
        Some("run-1")
    );

    let completed = DemoRuntimeEvent::MessageCompleted {
        run_id: "run-1".into(),
        session_id: "thread-1".into(),
        sequence: 2,
        content: "你好".into(),
    };
    assert!(coordinator
        .apply_runtime_event("main", completed.clone())
        .is_some());
    assert!(coordinator.apply_runtime_event("main", completed).is_none());
    assert!(coordinator
        .state_snapshot_for_window("main", Some("thread-1"), None)
        .active_run
        .is_none());
}
