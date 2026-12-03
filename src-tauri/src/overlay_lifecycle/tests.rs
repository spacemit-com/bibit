use super::*;

#[test]
fn repeated_open_keeps_the_first_deadline_and_generation() {
    let start = Instant::now();
    let mut state = OverlayLifecycle::default();
    let opened = state.shown(start);
    assert!(!state.needs_show());
    assert_eq!(state.shown(start + Duration::from_millis(75)), opened);
    let (token, after) = state.focus_lost(start + Duration::from_millis(100)).unwrap();
    assert_eq!(after, Duration::from_millis(300));
    assert_eq!(state.focus_lost(start + Duration::from_millis(125)), None);
    assert!(state.take_recheck(token));
    let close = state.begin_close(HideReason::FocusLoss).unwrap();
    assert!(state.is_closing(close));
    state.closed(close);
    assert!(!state.visible());
}

#[test]
fn second_loss_is_immediate_after_grace_and_old_timer_cannot_consume_it() {
    let start = Instant::now();
    let mut state = OverlayLifecycle::default();
    state.shown(start);
    let (first, _) = state.focus_lost(start).unwrap();
    assert!(!state.focus_gained());
    assert!(!state.take_recheck(first));
    let (second, after) = state.focus_lost(start + FOCUS_GRACE).unwrap();
    assert_eq!(after, Duration::ZERO);
    assert!(!state.take_recheck(first));
    assert!(state.take_recheck(second));
}

#[test]
fn refocus_restores_a_focus_close_but_never_an_explicit_close() {
    let start = Instant::now();
    let mut state = OverlayLifecycle::default();
    state.shown(start);
    let close = state.begin_close(HideReason::FocusLoss).unwrap();
    assert_eq!(state.begin_close(HideReason::FocusLoss), None);
    assert!(state.focus_gained());
    assert!(!state.is_closing(close));
    assert!(!state.needs_show());
    let close = state.begin_close(HideReason::Dismiss).unwrap();
    assert!(!state.focus_gained());
    assert!(state.is_closing(close));
}

#[test]
fn screenshot_cancels_deferred_loss_until_keyboard_mode_returns() {
    let start = Instant::now();
    let mut state = OverlayLifecycle::default();
    state.shown(start);
    let (token, _) = state.focus_lost(start).unwrap();
    assert!(state.set_screenshot(true));
    assert!(!state.take_recheck(token));
    assert_eq!(state.focus_lost(start + FOCUS_GRACE), None);
    assert_eq!(state.begin_close(HideReason::FocusLoss), None);
    assert!(state.set_screenshot(false));
    assert_eq!(state.focus_lost(start + FOCUS_GRACE).unwrap().1, Duration::ZERO);
}

#[test]
fn explicit_close_supersedes_focus_close_and_reopen_invalidates_old_work() {
    let start = Instant::now();
    let mut state = OverlayLifecycle::default();
    state.shown(start);
    let initial_focus = state.request_focus().unwrap();
    assert_eq!(state.request_focus(), None);
    let focus_close = state.begin_close(HideReason::FocusLoss).unwrap();
    let handoff = state.begin_close(HideReason::Handoff).unwrap();
    assert!(!state.is_closing(focus_close));
    assert!(state.is_closing(handoff));
    assert!(state.needs_show());
    let reopened = state.shown(start + FOCUS_GRACE);
    assert!(!state.is_closing(handoff));
    assert_eq!(state.request_focus(), Some(reopened));
    assert!(!state.take_focus_request(initial_focus));
    assert!(state.take_focus_request(reopened));
    assert!(!state.take_focus_request(reopened));
}

#[test]
fn renderer_reload_does_not_change_hidden_or_open_state() {
    let now = Instant::now();
    let mut state = OverlayLifecycle::default();
    assert_eq!(state.renderer_exited(now), RenderRecovery::Reload(1));
    assert!(!state.visible());
    let generation = state.shown(now);
    assert_eq!(state.renderer_exited(now), RenderRecovery::Reload(2));
    assert!(state.visible());
    assert_eq!(state.generation(), generation);
}

#[test]
fn renderer_crash_loop_hides_the_empty_surface_until_explicit_retry() {
    let now = Instant::now();
    let mut state = OverlayLifecycle::default();
    let opened = state.shown(now);
    assert_eq!(state.request_focus(), Some(opened));
    for attempt in 1..=MAX_RENDER_RELOADS {
        assert_eq!(state.renderer_exited(now), RenderRecovery::Reload(attempt));
    }
    assert_eq!(state.renderer_exited(now), RenderRecovery::HideAndWaitForOpen);
    assert!(!state.visible());
    assert!(!state.take_focus_request(opened));
    assert!(state.renderer_retry_pending());
    assert_eq!(state.renderer_exited(now), RenderRecovery::WaitForOpen);
    state.renderer_retry_requested();
    state.shown(now);
    assert_eq!(state.renderer_exited(now), RenderRecovery::Reload(1));
    assert!(state.visible());
}

#[test]
fn close_keeps_its_generation_when_the_renderer_exits() {
    let now = Instant::now();
    let mut state = OverlayLifecycle::default();
    state.shown(now);
    let id = state.begin_close(HideReason::FocusLoss).unwrap();
    assert_eq!(state.renderer_exited(now), RenderRecovery::WaitForOpen);
    assert_eq!(state.closing_generation(), Some(id));
    assert!(!state.focus_gained());
    state.closed(id);
    assert!(!state.visible());
    assert!(state.renderer_retry_pending());
}

#[test]
fn isolated_renderer_exits_do_not_consume_a_lifetime_budget() {
    let now = Instant::now();
    let mut state = OverlayLifecycle::default();
    assert_eq!(state.renderer_exited(now), RenderRecovery::Reload(1));
    assert_eq!(state.renderer_exited(now + RENDER_RELOAD_QUIET_PERIOD), RenderRecovery::Reload(1));
    assert_eq!(state.renderer_reload_unavailable(), RenderRecovery::WaitForOpen);
    assert!(!state.visible());
    assert!(state.renderer_retry_pending());
}

#[test]
fn failed_native_hide_can_restore_the_visible_state() {
    let mut state = OverlayLifecycle::default();
    state.shown(Instant::now());
    let closing = state.begin_close(HideReason::Dismiss).unwrap();
    state.abort_close(closing);
    assert!(state.visible());
    assert!(!state.needs_show());
    assert!(!state.is_closing(closing));
}
