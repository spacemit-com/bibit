use std::time::{Duration, Instant};

const FOCUS_GRACE: Duration = Duration::from_millis(400);
const MAX_RENDER_RELOADS: u8 = 3;
const RENDER_RELOAD_QUIET_PERIOD: Duration = Duration::from_secs(60);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum RenderRecovery {
    Reload(u8),
    WaitForOpen,
    HideAndWaitForOpen,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum HideReason {
    Dismiss,
    Handoff,
    FocusLoss,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
enum Phase {
    #[default]
    Hidden,
    Open,
    Closing(HideReason),
}

#[derive(Default)]
pub(crate) struct OverlayLifecycle {
    phase: Phase,
    generation: u64,
    grace_until: Option<Instant>,
    screenshot: bool,
    recheck_pending: Option<u64>,
    recheck_sequence: u64,
    focus_requested: bool,
    render_reloads: u8,
    last_renderer_exit: Option<Instant>,
    renderer_retry_pending: bool,
}

impl OverlayLifecycle {
    pub(crate) fn generation(&self) -> u64 {
        self.generation
    }

    pub(crate) fn visible(&self) -> bool {
        self.phase != Phase::Hidden
    }

    pub(crate) fn needs_show(&self) -> bool {
        self.phase != Phase::Open
    }

    pub(crate) fn renderer_exited(&mut self, now: Instant) -> RenderRecovery {
        if matches!(self.phase, Phase::Closing(_)) {
            // Finish the user's close without a page reload racing the hide.
            self.renderer_retry_pending = true;
            return RenderRecovery::WaitForOpen;
        }
        if self.last_renderer_exit.is_some_and(|last| {
            now.saturating_duration_since(last) >= RENDER_RELOAD_QUIET_PERIOD
        }) {
            self.render_reloads = 0;
        }
        self.last_renderer_exit = Some(now);
        if !self.renderer_retry_pending && self.render_reloads < MAX_RENDER_RELOADS {
            self.render_reloads += 1;
            RenderRecovery::Reload(self.render_reloads)
        } else {
            self.renderer_reload_unavailable()
        }
    }

    pub(crate) fn renderer_reload_unavailable(&mut self) -> RenderRecovery {
        self.renderer_retry_pending = true;
        if self.phase == Phase::Open {
            self.advance(Phase::Hidden);
            self.screenshot = false;
            self.grace_until = None;
            RenderRecovery::HideAndWaitForOpen
        } else {
            RenderRecovery::WaitForOpen
        }
    }

    pub(crate) fn closing_generation(&self) -> Option<u64> {
        matches!(self.phase, Phase::Closing(_)).then_some(self.generation)
    }

    pub(crate) fn renderer_retry_pending(&self) -> bool {
        self.renderer_retry_pending
    }

    pub(crate) fn renderer_retry_requested(&mut self) {
        self.renderer_retry_pending = false;
        self.render_reloads = 0;
        self.last_renderer_exit = None;
    }

    pub(crate) fn set_screenshot(&mut self, screenshot: bool) -> bool {
        let changed = self.screenshot != screenshot;
        self.screenshot = screenshot;
        if screenshot {
            self.recheck_pending = None;
        }
        changed
    }

    pub(crate) fn shown(&mut self, now: Instant) -> u64 {
        if self.needs_show() {
            self.advance(Phase::Open);
            self.grace_until = Some(now + FOCUS_GRACE);
        }
        self.generation
    }

    pub(crate) fn request_focus(&mut self) -> Option<u64> {
        if self.phase != Phase::Open || self.focus_requested {
            return None;
        }
        self.focus_requested = true;
        Some(self.generation)
    }

    pub(crate) fn take_focus_request(&mut self, generation: u64) -> bool {
        generation == self.generation && std::mem::take(&mut self.focus_requested)
    }

    pub(crate) fn focus_lost(&mut self, now: Instant) -> Option<(u64, Duration)> {
        if self.phase != Phase::Open || self.screenshot || self.recheck_pending.is_some() {
            return None;
        }
        self.recheck_sequence += 1;
        let token = self.recheck_sequence;
        self.recheck_pending = Some(token);
        let after = self
            .grace_until
            .map_or(Duration::ZERO, |until| until.saturating_duration_since(now));
        Some((token, after))
    }

    pub(crate) fn focus_gained(&mut self) -> bool {
        self.recheck_pending = None;
        if self.phase != Phase::Closing(HideReason::FocusLoss) || self.renderer_retry_pending {
            return false;
        }
        self.advance(Phase::Open);
        true
    }

    pub(crate) fn take_recheck(&mut self, token: u64) -> bool {
        if self.recheck_pending != Some(token) {
            return false;
        }
        self.recheck_pending = None;
        true
    }

    pub(crate) fn begin_close(&mut self, reason: HideReason) -> Option<u64> {
        match (self.phase, reason) {
            (Phase::Hidden, _) | (Phase::Closing(_), HideReason::FocusLoss) => return None,
            (Phase::Closing(existing), _) if existing != HideReason::FocusLoss => return None,
            (_, HideReason::FocusLoss) if self.screenshot => return None,
            _ => {}
        }
        Some(self.advance(Phase::Closing(reason)))
    }

    pub(crate) fn is_closing(&self, id: u64) -> bool {
        id == self.generation && matches!(self.phase, Phase::Closing(_))
    }

    pub(crate) fn abort_close(&mut self, id: u64) {
        debug_assert!(self.is_closing(id));
        self.advance(Phase::Open);
    }

    pub(crate) fn closed(&mut self, id: u64) {
        debug_assert!(self.is_closing(id));
        self.phase = Phase::Hidden;
        self.screenshot = false;
        self.grace_until = None;
    }

    fn advance(&mut self, phase: Phase) -> u64 {
        self.phase = phase;
        self.generation += 1;
        self.recheck_pending = None;
        self.focus_requested = false;
        self.generation
    }
}

#[cfg(test)]
#[path = "overlay_lifecycle/tests.rs"]
mod tests;
