use super::*;
use crate::runtime::{RuntimeErrorCode, RuntimeEvent, RuntimeStatus, RUNTIME_SESSION_ID};

#[test]
fn default_runtime_cwd_is_an_absolute_child_of_data_root() {
    let temp = tempfile::tempdir().unwrap();
    let cwd = resolve_runtime_cwd(temp.path()).unwrap();
    let root = temp.path().canonicalize().unwrap();

    assert!(cwd.is_absolute());
    assert!(cwd.starts_with(root));
    assert!(cwd.ends_with("runtime/hermes"));
}

#[test]
fn session_request_rejects_webview_cwd() {
    let value = serde_json::json!({
        "sessionId": "thread-1",
        "cwd": "/tmp/outside"
    });

    assert!(serde_json::from_value::<SessionCreateRequest>(value).is_err());
}

#[test]
fn reserved_runtime_session_is_rejected_at_the_command_boundary() {
    let error = SessionCreateRequest {
        agent_id: None,
        session_id: RUNTIME_SESSION_ID.into(),
        title: None,
    }
    .validate()
    .unwrap_err();

    assert_eq!(error.code, RuntimeErrorCode::SessionConflict);
}

#[test]
fn runtime_sink_rejects_oversized_events_before_emitting() {
    let event = RuntimeEventEnvelope::new_runtime(
        "epoch-1",
        0,
        RuntimeEvent::DiagnosticNotice {
            level: crate::runtime::DiagnosticLevel::Warning,
            message: "x".repeat(MAX_EVENT_BYTES),
        },
    );

    let error = validate_event_size(&event).unwrap_err();
    assert_eq!(error.code, RuntimeErrorCode::InternalError);
    assert_eq!(error.message, "Runtime event exceeds the size limit");
}

#[test]
fn runtime_command_errors_keep_structured_code_and_message() {
    let error = RuntimeError::new(RuntimeErrorCode::HermesNotFound, "Hermes is not installed");
    let json = serde_json::to_value(&error).unwrap();

    assert_eq!(json["code"], "hermes_not_found");
    assert_eq!(json["message"], "Hermes is not installed");
    assert_eq!(json["recoverable"], true);
}

#[tokio::test]
async fn session_read_deadline_maps_to_a_recoverable_timeout() {
    let timeout = read_with_deadline("测试读", Duration::from_millis(1), async {
        std::future::pending::<Result<u32, RuntimeError>>().await
    })
    .await
    .unwrap_err();
    assert_eq!(timeout.code, RuntimeErrorCode::ReadTimeout);
    assert_eq!(timeout.code.code_as_str(), "read_timeout");
    assert!(timeout.recoverable);

    let value = read_with_deadline("测试读", Duration::from_millis(50), async { Ok(7) })
        .await
        .unwrap();
    assert_eq!(value, 7);
}

#[test]
fn runtime_status_and_ack_remain_serializable_for_tauri_commands() {
    let snapshot = RuntimeSnapshot {
        runtime_id: "hermes".into(),
        status: RuntimeStatus::Ready,
        runtime_epoch: Some("epoch-1".into()),
        sequence: 2,
        message: Some("Hermes ready".into()),
    };
    let ack = CommandAck {
        accepted: true,
        duplicate: false,
    };

    assert!(serde_json::to_value(snapshot).is_ok());
    assert!(serde_json::to_value(ack).is_ok());
}

#[test]
fn runtime_actions_are_accepted_from_the_main_window_and_voice_overlay() {
    for label in ["main", "voice-overlay"] {
        assert!(ensure_interactive_window_surface(label).is_ok());
    }
    for label in ["status-popup", "voice-ball", "unknown", ""] {
        let error = ensure_interactive_window_surface(label).unwrap_err();
        assert_eq!(error.code, RuntimeErrorCode::InternalError);
    }
}

#[test]
fn runtime_attachment_grant_is_bound_to_window_target_and_session() {
    let owner = runtime_attachment_owner("main", "target-a", "session-a");
    assert_ne!(
        owner,
        runtime_attachment_owner("status-popup", "target-a", "session-a")
    );
    assert_ne!(
        owner,
        runtime_attachment_owner("main", "target-b", "session-a")
    );
    assert_ne!(
        owner,
        runtime_attachment_owner("main", "target-a", "session-b")
    );
}

#[test]
fn new_session_attachment_grant_can_only_be_consumed_by_its_window_and_target() {
    let root = tempfile::tempdir().unwrap();
    let source = root.path().join("brief.txt");
    std::fs::write(&source, b"attachment draft").unwrap();
    let file_grants = FeatureFileGrantService::new(root.path().join("data")).unwrap();
    let owner = runtime_attachment_owner("main", "target-a", "__new-thread__");
    let grant = file_grants
        .register_selected_path_with_limit(
            owner.clone(),
            RUNTIME_ATTACHMENT_SERVICE_ID,
            RUNTIME_ATTACHMENT_OPERATION_ID,
            FileGrantDirection::Upload,
            source,
            Some(RUNTIME_ATTACHMENT_MAX_BYTES),
        )
        .unwrap();
    for (window, target) in [("voice-overlay", "target-a"), ("main", "target-b")] {
        assert!(matches!(
            runtime_attachment_grant_owner(
                &file_grants,
                &grant.grant_id,
                window,
                target,
                "session-a"
            ),
            Err(FileGrantError::GrantMismatch)
        ));
    }
    let selected_owner = runtime_attachment_grant_owner(
        &file_grants,
        &grant.grant_id,
        "main",
        "target-a",
        "session-a",
    )
    .unwrap();
    assert_eq!(selected_owner, owner);
    let staged = file_grants
        .consume_upload(
            &grant.grant_id,
            &selected_owner,
            RUNTIME_ATTACHMENT_SERVICE_ID,
            RUNTIME_ATTACHMENT_OPERATION_ID,
        )
        .unwrap();
    assert_eq!(
        std::fs::read(&staged.absolute_path).unwrap(),
        b"attachment draft"
    );
    assert!(matches!(
        runtime_attachment_grant_owner(
            &file_grants,
            &grant.grant_id,
            "main",
            "target-a",
            "session-a"
        ),
        Err(FileGrantError::AlreadyConsumed)
    ));
    file_grants.cleanup_grant(&grant.grant_id);
}

#[test]
fn existing_session_attachment_grant_cannot_be_reused_by_another_session() {
    let root = tempfile::tempdir().unwrap();
    let source = root.path().join("brief.txt");
    std::fs::write(&source, b"session attachment").unwrap();
    let file_grants = FeatureFileGrantService::new(root.path().join("data")).unwrap();
    let owner = runtime_attachment_owner("main", "target-a", "session-a");
    let grant = file_grants
        .register_selected_path_with_limit(
            owner.clone(),
            RUNTIME_ATTACHMENT_SERVICE_ID,
            RUNTIME_ATTACHMENT_OPERATION_ID,
            FileGrantDirection::Upload,
            source,
            Some(RUNTIME_ATTACHMENT_MAX_BYTES),
        )
        .unwrap();
    assert!(matches!(
        runtime_attachment_grant_owner(
            &file_grants,
            &grant.grant_id,
            "main",
            "target-a",
            "session-b"
        ),
        Err(FileGrantError::GrantMismatch)
    ));
    assert_eq!(
        runtime_attachment_grant_owner(
            &file_grants,
            &grant.grant_id,
            "main",
            "target-a",
            "session-a"
        )
        .unwrap(),
        owner
    );
    file_grants.cleanup_grant(&grant.grant_id);
}

#[test]
fn mutation_boundary_requires_controller_lease() {
    let controller = ControllerLeaseManager::default();
    let error = ensure_controller_held(&controller).unwrap_err();
    assert_eq!(error.code, RuntimeErrorCode::ControllerRequired);
}

#[test]
fn conversation_projection_removes_permission_input() {
    let event = RuntimeEventEnvelope::new_run(
        "epoch-1",
        "thread-1",
        "run-1",
        1,
        RuntimeEvent::PermissionRequested {
            request: crate::runtime::PermissionRequest {
                request_id: "permission-1".into(),
                tool_call_id: "tool-1".into(),
                title: "Run tool".into(),
                description: "Hermes requests a tool".into(),
                tool_name: "terminal".into(),
                input_summary: Some(serde_json::json!({"authorization": "secret"})),
                can_allow_once: true,
                can_deny: true,
                actions: None,
                action_set_digest: None,
                has_unsupported_decision: false,
                expires_at: "2099-01-01T00:00:00Z".into(),
            },
        },
    );

    let projected = conversation_projection(&event);
    let RuntimeEvent::PermissionRequested { request } = projected.event else {
        panic!("expected permission request");
    };
    assert!(request.input_summary.is_none());
}
