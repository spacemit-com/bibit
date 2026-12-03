//! WebKit 的实际 CSS 几何映射到原生内容区；不把文字 DPI 当作显示器缩放。

#[derive(Clone, Copy, Debug)]
pub struct CssBall {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub viewport_width: f64,
    pub viewport_height: f64,
    pub right_margin: i32,
    pub bottom_margin: i32,
}

#[derive(Clone, Copy, Debug)]
pub struct NativeBall {
    pub surface: (i32, i32),
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub scale_x: f64,
    pub scale_y: f64,
}

impl CssBall {
    pub fn project(self, surface: (i32, i32)) -> Result<NativeBall, &'static str> {
        let values = [
            self.x,
            self.y,
            self.width,
            self.height,
            self.viewport_width,
            self.viewport_height,
        ];
        if values.iter().any(|v| !v.is_finite() || v.abs() > 131_072.0)
            || surface.0 <= 0
            || surface.1 <= 0
            || self.viewport_width < 1.0
            || self.viewport_height < 1.0
            || self.width <= 0.0
            || self.height <= 0.0
            || self.width > self.viewport_width
            || self.height > self.viewport_height
            || self.right_margin < 0
            || self.bottom_margin < 0
            || self.right_margin > 131_072
            || self.bottom_margin > 131_072
        {
            return Err("悬浮球布局无效");
        }
        let scale_x = surface.0 as f64 / self.viewport_width;
        let scale_y = surface.1 as f64 / self.viewport_height;
        Ok(NativeBall {
            surface,
            x: self.x * scale_x,
            y: self.y * scale_y,
            width: self.width * scale_x,
            height: self.height * scale_y,
            scale_x,
            scale_y,
        })
    }
}

impl NativeBall {
    pub fn origin(self) -> (i32, i32) {
        (self.x.round() as i32, self.y.round() as i32)
    }

    /// 圆形区域按原生像素逐行裁剪，球外的透明桌面继续接收鼠标事件。
    pub fn input_rows(self, surface: (i32, i32)) -> Vec<(i32, i32, i32)> {
        let (rx, ry) = (self.width / 2.0, self.height / 2.0);
        let (cx, cy) = (self.x + rx, self.y + ry);
        let mut rows = Vec::new();
        for y in (self.y.ceil() as i32).max(0)
            ..=((self.y + self.height).floor() as i32).min(surface.1 - 1)
        {
            let dy = (y as f64 - cy) / ry;
            let half = rx * (1.0 - dy * dy).max(0.0).sqrt();
            let x0 = ((cx - half).ceil() as i32).max(0);
            let x1 = ((cx + half).floor() as i32).min(surface.0 - 1);
            if x1 >= x0 {
                rows.push((x0, y, x1 - x0 + 1));
            }
        }
        rows
    }
}

#[derive(Default)]
pub struct BallLayoutState {
    pub revision: u64,
    sequence: u64,
    pub surface: (i32, i32),
    pub css: Option<CssBall>,
}

impl BallLayoutState {
    pub fn reset(&mut self) {
        self.revision += 1;
        self.sequence = 0;
        self.css = None;
        self.surface = (0, 0);
    }

    pub fn resize(&mut self, surface: (i32, i32)) -> bool {
        if self.surface == surface {
            return false;
        }
        self.reset();
        self.surface = surface;
        true
    }

    pub fn accept(
        &mut self,
        revision: u64,
        sequence: u64,
        css: CssBall,
    ) -> Result<bool, &'static str> {
        if revision != self.revision || sequence <= self.sequence {
            return Ok(false);
        }
        css.project(self.surface)?;
        self.css = Some(css);
        self.sequence = sequence;
        Ok(true)
    }

    pub fn native(&self, surface: (i32, i32)) -> Option<NativeBall> {
        if self.surface != surface {
            return None;
        }
        self.rendered()
    }

    /// 浮窗和球可能因面板保留区而分配到不同高度，锚点始终使用球自身的 surface。
    pub fn rendered(&self) -> Option<NativeBall> {
        self.css?.project(self.surface).ok()
    }

    /// 原生移球也保留 CSS 边距的含义，并使之前在途的布局回报失效。
    pub fn move_to(&mut self, right: i32, bottom: i32) {
        self.revision += 1;
        self.sequence = 0;
        if let Some(css) = &mut self.css {
            css.x += (css.right_margin - right) as f64;
            css.y += (css.bottom_margin - bottom) as f64;
            css.right_margin = right;
            css.bottom_margin = bottom;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ball(scale: f64, right: i32, bottom: i32) -> CssBall {
        CssBall {
            x: 1920.0 / scale - right as f64 - 96.0,
            y: 1040.0 / scale - bottom as f64 - 96.0,
            width: 96.0,
            height: 96.0,
            viewport_width: 1920.0 / scale,
            viewport_height: 1040.0 / scale,
            right_margin: right,
            bottom_margin: bottom,
        }
    }

    #[test]
    fn rendered_center_remains_clickable_after_repeated_drags_at_fractional_scales() {
        for scale in [1.0, 1.15, 1.25, 1.5, 2.0] {
            for margin in [16, 100, 277, 398] {
                let native = ball(scale, margin, margin).project((1920, 1040)).unwrap();
                let cx = (native.x + native.width / 2.0).round() as i32;
                let cy = (native.y + native.height / 2.0).round() as i32;
                assert!(native
                    .input_rows((1920, 1040))
                    .iter()
                    .any(|&(x, y, w)| y == cy && x <= cx && cx < x + w));
                assert!(!native
                    .input_rows((1920, 1040))
                    .iter()
                    .any(|&(x, y, w)| y == 0 && x <= 0 && 0 < x + w));
            }
        }
    }

    #[test]
    fn board_two_observed_geometry_is_used_instead_of_unscaled_margins() {
        let native = ball(1.15, 170, 398).project((1920, 1040)).unwrap();
        assert!((native.x + native.width / 2.0 - 1669.3).abs() < 0.01);
        assert!((native.y + native.height / 2.0 - 527.1).abs() < 0.01);
    }

    #[test]
    fn overlay_anchor_keeps_ball_surface_when_panel_changes_available_height() {
        let mut state = BallLayoutState::default();
        state.resize((1536, 864));
        let css = CssBall {
            x: 512.0,
            y: 165.0,
            width: 96.0,
            height: 96.0,
            viewport_width: 1024.0,
            viewport_height: 576.0,
            right_margin: 416,
            bottom_margin: 315,
        };
        state.accept(state.revision, 1, css).unwrap();
        let native = state.rendered().unwrap();
        assert_eq!(native.origin(), (768, 248));
        assert_eq!(native.surface, (1536, 864));
        assert!(
            state.native((1536, 820)).is_none(),
            "输入仍拒绝不同 surface"
        );
        state.move_to(384, 299);
        let followed = state.rendered().unwrap();
        assert!((followed.x - native.x - 48.0).abs() < 0.01);
        assert!((followed.y - native.y - 24.0).abs() < 0.01);
        state.resize((1536, 820));
        assert!(state.rendered().is_none(), "球自身改变尺寸后必须重新测量");
    }

    #[test]
    fn native_follow_preserves_css_units_and_rejects_stale_reports() {
        let mut state = BallLayoutState::default();
        state.resize((1920, 1040));
        let revision = state.revision;
        assert!(state.accept(revision, 1, ball(1.15, 170, 398)).unwrap());
        let before = state.native((1920, 1040)).unwrap();
        state.move_to(270, 498);
        let after = state.native((1920, 1040)).unwrap();
        assert!((before.x - after.x - 115.0).abs() < 0.01);
        assert!(!state.accept(revision, 20, ball(1.15, 170, 398)).unwrap());
        assert!(state
            .accept(state.revision, 21, ball(1.15, 270, 498))
            .unwrap());
        assert!(!state
            .accept(state.revision, 19, ball(1.15, 170, 398))
            .unwrap());
    }

    #[test]
    fn frontend_reattach_starts_a_new_sequence_without_moving_the_ball() {
        let mut state = BallLayoutState::default();
        state.resize((1920, 1040));
        let old_revision = state.revision;
        state
            .accept(old_revision, 100, ball(1.15, 277, 398))
            .unwrap();
        let before = state.native((1920, 1040)).unwrap();
        state.move_to(277, 398);
        assert_eq!(
            state.native((1920, 1040)).unwrap().origin(),
            before.origin()
        );
        assert!(!state.accept(old_revision, 101, ball(1.15, 16, 16)).unwrap());
        assert!(state
            .accept(state.revision, 1, ball(1.15, 277, 398))
            .unwrap());
    }

    #[test]
    fn resize_and_recreation_invalidate_old_viewports() {
        let mut state = BallLayoutState::default();
        state.resize((1920, 1040));
        let revision = state.revision;
        state.accept(revision, 1, ball(1.15, 16, 16)).unwrap();
        assert!(state.resize((1280, 720)));
        assert!(state.native((1280, 720)).is_none());
        assert!(!state.accept(revision, 2, ball(1.15, 16, 16)).unwrap());
        state.reset();
        assert!(state.css.is_none());
    }

    #[test]
    fn invalid_layouts_are_rejected_and_edge_regions_stay_inside_surface() {
        let original = ball(1.15, 16, 16);
        for css in [
            CssBall {
                x: f64::NAN,
                ..original
            },
            CssBall {
                width: f64::INFINITY,
                ..original
            },
            CssBall {
                viewport_width: 0.0,
                ..original
            },
            CssBall {
                height: -1.0,
                ..original
            },
            CssBall {
                right_margin: -1,
                ..original
            },
        ] {
            assert!(css.project((1920, 1040)).is_err());
        }
        for margin in [0, 16, 1800, 2400] {
            for (x, y, w) in ball(1.15, margin, margin)
                .project((1920, 1040))
                .unwrap()
                .input_rows((1920, 1040))
            {
                assert!(x >= 0 && x + w <= 1920 && (0..1040).contains(&y));
            }
        }
    }
}
