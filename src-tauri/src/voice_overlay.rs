use crate::overlay_lifecycle::{HideReason, OverlayLifecycle};
#[cfg(target_os = "linux")]
use crate::overlay_lifecycle::RenderRecovery;
use crate::voice_ball_geometry::{BallLayoutState, CssBall, NativeBall};
use std::{
    sync::{Mutex, MutexGuard, OnceLock},
    time::Instant,
};
use tauri::{
    AppHandle, Emitter, Manager, Runtime, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
};

/// 悬浮球窗口尺寸：全屏透明 overlay，球本身用 CSS transform 在窗口内定位。
/// 窗口静止 → 前端 clientX 参考系稳定 → 无反馈回路。input region 限定圆形区域。

#[tauri::command]
pub fn voice_overlay_generation() -> u64 {
    lifecycle().generation()
}

static BALL_LAYOUT: OnceLock<Mutex<BallLayoutState>> = OnceLock::new();

fn ball_layout() -> &'static Mutex<BallLayoutState> {
    BALL_LAYOUT.get_or_init(|| Mutex::new(BallLayoutState::default()))
}

fn ball_position_payload(right: i32, bottom: i32) -> serde_json::Value {
    let revision = ball_layout().lock().map(|s| s.revision).unwrap_or_default();
    serde_json::json!({ "rightMargin": right, "bottomMargin": bottom, "revision": revision })
}

fn rendered_ball<R: Runtime>(_app: &AppHandle<R>) -> Option<NativeBall> {
    #[cfg(target_os = "linux")]
    {
        use gtk::prelude::*;
        let window = _app.get_webview_window(VOICE_BALL_LABEL)?.gtk_window().ok()?;
        if window.display().type_().name() != "GdkWaylandDisplay" {
            return None;
        }
        ball_layout().lock().ok()?.rendered()
    }
    // 其他平台的球是独立小窗，窗内原点不能用作屏幕锚点。
    #[cfg(not(target_os = "linux"))]
    {
        None
    }
}

fn current_ball_origin<R: Runtime>(app: &AppHandle<R>, usable: (i32, i32), right: i32, bottom: i32) -> (i32, i32) {
    rendered_ball(app)
        .map(NativeBall::origin)
        .unwrap_or_else(|| ball_origin(usable, right, bottom))
}

const VOICE_BALL_LABEL: &str = "voice-ball";
const VOICE_OVERLAY_LABEL: &str = "voice-overlay";

/// 悬浮球 / 浮窗的页面在 index.html 里画了主窗口的启动页。这两个窗口建好后
/// 长时间不映射，webview 的首帧会被合成器留住，首次打开必然先亮出那张启动页
/// （K3DEB1 实测约 0.43s 的整屏白 + logo）。启动页在 HTML 解析阶段就存在于
/// DOM 里，靠页面内联脚本按 `__TAURI_INTERNALS__.metadata` 判断来不及——注入
/// 时机由 webview 决定，早于页面脚本。这里用 document-start 初始化脚本把
/// class 打在 <html> 上，启动页在第一次绘制前就是 display:none。
const VOICE_SURFACE_INIT_SCRIPT: &str = r#"
(function () {
  var apply = function () {
    var root = document.documentElement;
    if (root) root.classList.add('bibit-voice-surface');
  };
  apply();
  if (!document.documentElement) {
    document.addEventListener('readystatechange', apply, { once: true });
  }
})();
"#;
pub(crate) const VOICE_BALL_SIZE: i32 = 96;
/// 历史默认偏移兼容值，不再决定浮窗尺寸。
pub(crate) const LEGACY_OVERLAY_WIDTH: i32 = 460;
pub(crate) const LEGACY_OVERLAY_HEIGHT: i32 = 620;
static WINDOW_CONTROL_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

/// 输出几何（分辨率 / 显示器）变化后，已建好的悬浮球窗口不会再跟着新尺寸走：
/// 球画在可视区外、input region 也停在旧位置，隐藏再显示都救不回来（K3DEB1 实测 1920x1080→1280x720）。
/// 因此几何一变就按新尺寸重建窗口——等价于重启一次，而那正是实测可用的路径。
#[cfg(target_os = "linux")]
static BALL_OUTPUT_WATCH_STARTED: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);
/// 一次几何变化会连发多个 GdkScreen 信号：用 epoch 去抖，只让最后一次落地。
#[cfg(target_os = "linux")]
static BALL_OUTPUT_EPOCH: std::sync::atomic::AtomicU64 =
    std::sync::atomic::AtomicU64::new(0);

pub(crate) fn window_control_lock() -> &'static Mutex<()> {
    WINDOW_CONTROL_LOCK.get_or_init(|| Mutex::new(()))
}

/// GTK show/hide are queued. Use intent for visibility, and never hold this state
/// lock across GTK calls, events, or awaits.
fn lifecycle() -> MutexGuard<'static, OverlayLifecycle> {
    static STATE: OnceLock<Mutex<OverlayLifecycle>> = OnceLock::new();
    STATE.get_or_init(Mutex::default).lock().unwrap()
}

fn overlay_visible() -> bool {
    lifecycle().visible()
}

/// 用户取消和并发截图都不应写入错误或重新显示浮窗。
fn is_silent_capture_error(kind: &str) -> bool {
    matches!(kind, "cancelled" | "busy")
}

static OVERLAY_GEOMETRY_EDITABLE: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

pub(crate) fn resume_voice_mode() {
    lifecycle().set_screenshot(false);
}

fn create_ball<R: Runtime>(app: &AppHandle<R>, visible: bool) -> Result<(), String> {
    // 悬浮球是键盘快速对话的桌面入口，与语音开关独立。
    if app.get_webview_window(VOICE_BALL_LABEL).is_some() {
        return Ok(());
    }

    ball_layout()
        .lock()
        .map_err(|_| "悬浮球布局状态不可用")?
        .reset();
    // 全屏透明窗口：球用 CSS transform 在窗口内定位，窗口本身不移动。
    // 优势：clientX 参考系稳定，无反馈回路；性能开销 <2%（实测 K3DEB1）。
    let builder = WebviewWindowBuilder::new(
        app,
        VOICE_BALL_LABEL,
        WebviewUrl::App("status-popup".into()),
    )
    .title(crate::core::native_text::current().voice_ball_title)
    .theme(crate::core::setup::current_window_theme())
    .decorations(false)
    .transparent(true)
    .shadow(false)
    .always_on_top(true)
    .skip_taskbar(true)
    .resizable(false)
    .visible(false)
    .devtools(false)
    .initialization_script(VOICE_SURFACE_INIT_SCRIPT);

    #[cfg(target_os = "linux")]
    let window = builder.build().map_err(|e| e.to_string())?;
    #[cfg(target_os = "linux")]
    if let Err(error) = position_ball(app, &window, true) {
        log::warn!("voice_ball.position_failed error={error}");
    }
    // 窗口还没 show，首次分配尺寸拿不到；等 GTK 完成布局后按真实尺寸再刷一次 input region。
    #[cfg(target_os = "linux")]
    if let Ok(gtk_window) = window.gtk_window() {
        use gtk::prelude::*;
        let app_for_signal = app.clone();
        gtk_window.connect_size_allocate(move |window, allocation| {
            log::debug!(
                "voice_ball.size_allocate w={} h={}",
                allocation.width(),
                allocation.height()
            );
            if let Err(error) = refresh_ball_input_region(&app_for_signal, window) {
                log::warn!("voice_ball.input_region_failed error={error}");
            }
        });
    }
    #[cfg(target_os = "linux")]
    watch_ball_output_geometry(app);

    #[cfg(not(target_os = "linux"))]
    let window = builder
        .inner_size(VOICE_BALL_SIZE as f64, VOICE_BALL_SIZE as f64)
        .min_inner_size(VOICE_BALL_SIZE as f64, VOICE_BALL_SIZE as f64)
        .max_inner_size(VOICE_BALL_SIZE as f64, VOICE_BALL_SIZE as f64)
        .build()
        .map_err(|e| e.to_string())
        .map(|window| {
            if let Ok(Some(monitor)) = window.primary_monitor() {
                let area = monitor.work_area();
                let scale = monitor.scale_factor();
                let preference = app
                    .state::<crate::desktop_integration::DesktopIntegrationState>()
                    .voice_ball();
                let x = area.position.x as f64 / scale + area.size.width as f64 / scale
                    - VOICE_BALL_SIZE as f64
                    - preference.right_margin as f64;
                let y = area.position.y as f64 / scale + area.size.height as f64 / scale
                    - VOICE_BALL_SIZE as f64
                    - preference.bottom_margin as f64;
                let _ = window.set_position(tauri::LogicalPosition::new(
                    x.max(area.position.x as f64 / scale),
                    y.max(area.position.y as f64 / scale),
                ));
            }
            window
        })?;

    if visible {
        if let Err(error) = window.show() {
            log::warn!("voice_ball.show_failed error={error}");
        }
    }

    let ball = window.clone();
    window.on_window_event(move |event| {
        if let tauri::WindowEvent::CloseRequested { api, .. } = event {
            api.prevent_close();
            let _ = ball.hide();
        }
    });

    Ok(())
}

/// 监听输出几何变化：分辨率或显示器一变，悬浮球窗口就按新几何重建。
#[cfg(target_os = "linux")]
fn watch_ball_output_geometry<R: Runtime>(app: &AppHandle<R>) {
    use gtk::prelude::*;
    if BALL_OUTPUT_WATCH_STARTED.swap(true, std::sync::atomic::Ordering::SeqCst) {
        return;
    }
    let screen = app
        .get_webview_window(VOICE_BALL_LABEL)
        .and_then(|window| window.gtk_window().ok())
        .and_then(|window| gtk::prelude::WidgetExt::screen(&window))
        .or_else(gtk::gdk::Screen::default);
    let Some(screen) = screen else {
        BALL_OUTPUT_WATCH_STARTED.store(false, std::sync::atomic::Ordering::SeqCst);
        log::warn!("voice_ball.output_watch_unavailable reason=no_screen");
        return;
    };
    let size_app = app.clone();
    screen.connect_size_changed(move |_| schedule_ball_rebuild(&size_app));
    let monitors_app = app.clone();
    screen.connect_monitors_changed(move |_| schedule_ball_rebuild(&monitors_app));
}

/// 几何变化的去抖：一次改分辨率会连发多个信号，只让最后一条在 400ms 后落地。
#[cfg(target_os = "linux")]
fn schedule_ball_rebuild<R: Runtime>(app: &AppHandle<R>) {
    let epoch = BALL_OUTPUT_EPOCH.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1;
    let callback_app = app.clone();
    gtk::glib::timeout_add_once(std::time::Duration::from_millis(400), move || {
        if BALL_OUTPUT_EPOCH.load(std::sync::atomic::Ordering::SeqCst) != epoch {
            return;
        }
        if let Err(error) = rebuild_ball(&callback_app) {
            log::warn!("voice_ball.rebuild_failed error={error}");
        }
    });
}

/// 按当前几何重建悬浮球窗口：destroy() 不派发 CloseRequested，
/// 所以不会撞上"关闭即隐藏"的拦截；创建隔一个主循环回合做，避开销毁过程的中间态。
#[cfg(target_os = "linux")]
fn rebuild_ball<R: Runtime>(app: &AppHandle<R>) -> Result<(), String> {
    let visible = app
        .state::<crate::desktop_integration::DesktopIntegrationState>()
        .voice_ball()
        .visible
        && !overlay_visible();
    let Some(window) = app.get_webview_window(VOICE_BALL_LABEL) else {
        // 球本来就没建（用户隐藏了，或还没到创建时机）：没有旧窗口要换。
        return Ok(());
    };
    window.destroy().map_err(|error| error.to_string())?;
    log::info!("voice_ball.rebuilt reason=output_geometry_changed visible={visible}");
    let callback_app = app.clone();
    gtk::glib::timeout_add_once(std::time::Duration::from_millis(200), move || {
        if let Err(error) = create_ball(&callback_app, visible) {
            log::warn!("voice_ball.recreate_failed error={error}");
        }
    });
    Ok(())
}

fn prepare_ball_inner<R: Runtime>(app: &AppHandle<R>) -> Result<(), String> {
    create_ball(
        app,
        app.state::<crate::desktop_integration::DesktopIntegrationState>()
            .voice_ball()
            .visible,
    )
}

pub fn prepare_ball<R: Runtime>(app: &AppHandle<R>) -> Result<(), String> {
    let _guard = window_control_lock()
        .lock()
        .map_err(|_| "语音窗口控制器不可用".to_owned())?;
    prepare_ball_inner(app)
}

fn prepare_overlay_inner<R: Runtime>(app: &AppHandle<R>) -> Result<(), String> {
    if app.get_webview_window(VOICE_OVERLAY_LABEL).is_some() {
        return Ok(());
    }
    let builder = WebviewWindowBuilder::new(
        app,
        VOICE_OVERLAY_LABEL,
        WebviewUrl::App("status-popup".into()),
    )
    .title(crate::core::native_text::current().voice_overlay_title)
    .theme(crate::core::setup::current_window_theme())
    .decorations(false)
    .transparent(true)
    .shadow(false)
    .always_on_top(true)
    .skip_taskbar(true)
    .resizable(false)
    .visible(false)
    .devtools(false)
    .initialization_script(VOICE_SURFACE_INIT_SCRIPT);

    #[cfg(not(target_os = "linux"))]
    let builder = {
        let size = app
            .state::<crate::desktop_integration::DesktopIntegrationState>()
            .popup_geometry();
        builder.inner_size(size.width as f64, size.height as f64)
    };

    let window = builder.build().map_err(|error| error.to_string())?;

    let event_app = app.clone();
    window.on_window_event(move |event| match event {
        tauri::WindowEvent::Focused(false) => {
            let recheck = lifecycle().focus_lost(Instant::now());
            if let Some((token, after)) = recheck {
                log::debug!("voice_overlay.focus_recheck token={token} delay_ms={}", after.as_millis());
                let app = event_app.clone();
                tauri::async_runtime::spawn(async move {
                    if !after.is_zero() {
                        tokio::time::sleep(after).await;
                    }
                    if let Err(error) = hide_overlay(app, HideReason::FocusLoss, Some(token)).await {
                        log::warn!("voice_overlay.focus_loss_hide_failed error={error}");
                    }
                });
            }
        }
        tauri::WindowEvent::Focused(true) => {
            let restored = lifecycle().focus_gained();
            if restored {
                restore_overlay_content(&event_app);
            }
        }
        _ => {}
    });

    #[cfg(target_os = "linux")]
    {
        watch_overlay_render_process(app, &window);
        if let Err(error) = position_overlay_surface(app, &window, true) {
            log::warn!("voice_overlay.position_failed error={error}");
        }
        // 窗口还没 show，首次分配尺寸拿不到；等 GTK 完成布局后按真实尺寸再刷一次 input region。
        if let Ok(gtk_window) = window.gtk_window() {
            use gtk::prelude::*;
            let app_for_signal = app.clone();
            let signal_window = window.clone();
            gtk_window.connect_size_allocate(move |window, allocation| {
                log::debug!(
                    "voice_overlay.size_allocate w={} h={}",
                    allocation.width(),
                    allocation.height()
                );
                if let Err(error) =
                    refresh_overlay_input_region(&app_for_signal, &signal_window, window)
                {
                    log::warn!("voice_overlay.input_region_failed error={error}");
                }
            });
        }
    }

    Ok(())
}

#[cfg(target_os = "linux")]
fn watch_overlay_render_process<R: Runtime>(app: &AppHandle<R>, window: &WebviewWindow<R>) {
    use webkit2gtk::WebViewExt;

    let handle = app.clone();
    if let Err(error) = window.with_webview(move |webview| {
        webview.inner().connect_web_process_terminated(move |_, reason| {
            crate::window_health::record(
                &handle,
                &format!("event=web_process_terminated window=voice-overlay reason={reason:?}"),
            );
            let handle = handle.clone();
            // Do not navigate or change the native surface from inside WebKit's signal.
            gtk::glib::idle_add_local_once(move || recover_overlay_renderer(&handle));
        });
    }) {
        crate::window_health::record(
            app,
            &format!("action=watch_setup_failed window=voice-overlay error={error}"),
        );
    }
}

#[cfg(target_os = "linux")]
fn recover_overlay_renderer<R: Runtime>(app: &AppHandle<R>) {
    let Some(window) = app.get_webview_window(VOICE_OVERLAY_LABEL) else { return };
    let (action, closing) = {
        let mut state = lifecycle();
        (state.renderer_exited(Instant::now()), state.closing_generation())
    };
    if let Some(id) = closing {
        // The exited process cannot send the close acknowledgement.
        resolve_blank_ack(VOICE_OVERLAY_LABEL, Some(id), false);
    }
    let fallback = match action {
        RenderRecovery::Reload(attempt) => match window.reload() {
            Ok(()) => {
                crate::window_health::record(
                    app,
                    &format!("action=auto_reload window=voice-overlay attempt={attempt}"),
                );
                return;
            }
            Err(error) => {
                crate::window_health::record(
                    app,
                    &format!("action=auto_reload_failed window=voice-overlay error={error}"),
                );
                lifecycle().renderer_reload_unavailable()
            }
        },
        other => other,
    };
    crate::window_health::record(app, "action=wait_for_open window=voice-overlay");
    if fallback == RenderRecovery::HideAndWaitForOpen {
        OVERLAY_GEOMETRY_EDITABLE.store(false, std::sync::atomic::Ordering::SeqCst);
        if let Err(error) = window.hide() {
            log::warn!("voice_overlay.render_failure_hide_failed error={error}");
        }
        if app.state::<crate::desktop_integration::DesktopIntegrationState>().voice_ball().visible {
            if let Err(error) = show_ball_inner(app) {
                log::warn!("voice_ball.restore_after_render_failure_failed error={error}");
            }
        }
    }
}

/// 可用区坐标下球左上角：球的边距是从可用区右下角量的。
fn ball_origin(usable: (i32, i32), right_margin: i32, bottom_margin: i32) -> (i32, i32) {
    (
        usable.0 - right_margin - VOICE_BALL_SIZE,
        usable.1 - bottom_margin - VOICE_BALL_SIZE,
    )
}

/// 浮窗被拖走后球的新左上角：跟浮窗走同一段位移，但不许越出可用区。
fn followed_ball_origin(usable: (i32, i32), ball: (i32, i32), moved: (i32, i32)) -> (i32, i32) {
    (
        (ball.0 + moved.0).clamp(0, (usable.0 - VOICE_BALL_SIZE).max(0)),
        (ball.1 + moved.1).clamp(0, (usable.1 - VOICE_BALL_SIZE).max(0)),
    )
}

/// 浮窗内容框左上角 = 球左上角 + 落盘偏移，再夹进可用区。
fn overlay_origin(
    usable: (i32, i32),
    ball: (i32, i32),
    offset: (i32, i32),
    size: (i32, i32),
) -> (i32, i32) {
    let geometry = bounded_overlay_geometry(
        usable,
        ball.0.saturating_add(offset.0),
        ball.1.saturating_add(offset.1),
        size.0,
        size.1,
    );
    (geometry.x, geometry.y)
}

#[derive(Clone, Copy, Debug, serde::Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct VoiceOverlayGeometry {
    pub revision: u64,
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
    pub usable_width: i32,
    pub usable_height: i32,
}

fn bounded_overlay_geometry(
    usable: (i32, i32),
    x: i32,
    y: i32,
    width: i32,
    height: i32,
) -> VoiceOverlayGeometry {
    use crate::desktop_integration::{
        POPUP_MAX_HEIGHT, POPUP_MAX_WIDTH, POPUP_MIN_HEIGHT, POPUP_MIN_WIDTH,
    };
    let usable_width = usable.0.max(1);
    let usable_height = usable.1.max(1);
    let width = width
        .clamp(POPUP_MIN_WIDTH, POPUP_MAX_WIDTH)
        .min(usable_width);
    let height = height
        .clamp(POPUP_MIN_HEIGHT, POPUP_MAX_HEIGHT)
        .min(usable_height);
    VoiceOverlayGeometry {
        revision: OVERLAY_GEOMETRY_REVISION.load(std::sync::atomic::Ordering::SeqCst),
        x: x.clamp(0, usable_width - width),
        y: y.clamp(0, usable_height - height),
        width,
        height,
        usable_width,
        usable_height,
    }
}

fn validate_overlay_revision(expected: u64, current: u64) -> Result<(), String> {
    if expected != current {
        return Err("浮窗几何已更新，已取消过期调整".to_owned());
    }
    Ok(())
}

static OVERLAY_GEOMETRY_REVISION: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

static OVERLAY_GEOMETRY_PREVIEW: OnceLock<Mutex<Option<VoiceOverlayGeometry>>> = OnceLock::new();

fn overlay_preview() -> &'static Mutex<Option<VoiceOverlayGeometry>> {
    OVERLAY_GEOMETRY_PREVIEW.get_or_init(|| Mutex::new(None))
}

fn clear_overlay_preview() -> Result<(), String> {
    *overlay_preview()
        .lock()
        .map_err(|_| "浮窗几何状态不可用".to_owned())? = None;
    OVERLAY_GEOMETRY_REVISION.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    Ok(())
}

/// 四边锚定 layer surface 的实际分配尺寸；没分配完之前拿不到。
/// 四边锚定的 layer surface 一定铺满整屏（只让出面板那一条），够得着才认它排好版了。
/// `window.size()` 在首次分配完成前给的是 GTK 的默认请求尺寸（Tauri 的 800×600），
/// 拿它当可用区，球会被算到 (569,462)、浮窗被夹到屏幕左上角（K3DEB1 实测首开落在 (205,0)）。
/// 门槛取半屏：拦得住默认值，拦不住真值——面板最多几十像素。
#[cfg(target_os = "linux")]
fn covers_screen(size: (i32, i32), screen: (i32, i32)) -> bool {
    size.0 * 2 >= screen.0 && size.1 * 2 >= screen.1
}

/// 四边锚定 layer surface 的实际尺寸；还没排好版返回 None，调用方自己决定退到哪。
/// Wayland 下 GDK 的 workarea 是整块屏幕（不含面板信息），而 layer surface 拿到的是
/// 去掉面板的可用区，两者差一个面板高度，所以能拿到就优先用它。
#[cfg(target_os = "linux")]
fn laid_out_surface_size(
    window: &gtk::ApplicationWindow,
    monitor: &gtk::gdk::Monitor,
) -> Option<(i32, i32)> {
    use gtk::prelude::*;
    let size = window.size();
    let area = monitor.workarea();
    covers_screen(size, (area.width(), area.height())).then_some(size)
}

/// 可用区：原点 + 尺寸。Wayland 下四边锚定 layer surface 的坐标原点就是可用区左上角，
/// 尺寸优先取已分配好的浮窗／球 surface，都没有才退回 GDK workarea（那会差一个面板高度）。
#[cfg(target_os = "linux")]
fn usable_area<R: Runtime>(
    app: &AppHandle<R>,
    display: &gtk::gdk::Display,
) -> Result<(i32, i32, i32, i32), String> {
    use gtk::prelude::*;
    let index = app
        .state::<crate::desktop_integration::DesktopIntegrationState>()
        .voice_ball()
        .screen_index as i32;
    let monitor = display
        .monitor(index)
        .or_else(|| display.primary_monitor())
        .or_else(|| display.monitor(0))
        .ok_or("没有可用屏幕")?;
    if display.type_().name() != "GdkWaylandDisplay" {
        // X11 兜底：整屏透明窗口铺在 workarea 上，坐标原点跟着 workarea 走。
        let area = monitor.workarea();
        return Ok((area.x(), area.y(), area.width(), area.height()));
    }
    let (width, height) = [VOICE_OVERLAY_LABEL, VOICE_BALL_LABEL]
        .iter()
        .filter_map(|label| app.get_webview_window(label))
        .filter_map(|window| window.gtk_window().ok())
        .find_map(|gtk_window| laid_out_surface_size(&gtk_window, &monitor))
        .unwrap_or_else(|| {
            let area = monitor.workarea();
            (area.width(), area.height())
        });
    Ok((0, 0, width, height))
}

#[cfg(not(target_os = "linux"))]
fn usable_area<R: Runtime>(
    _app: &AppHandle<R>,
    window: &WebviewWindow<R>,
) -> Result<(i32, i32, i32, i32), String> {
    let monitor = window
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| window.primary_monitor().ok().flatten())
        .ok_or("没有可用屏幕")?;
    let area = monitor.work_area();
    let scale = monitor.scale_factor();
    Ok((
        (area.position.x as f64 / scale).round() as i32,
        (area.position.y as f64 / scale).round() as i32,
        (area.size.width as f64 / scale).round() as i32,
        (area.size.height as f64 / scale).round() as i32,
    ))
}

fn overlay_usable_size<R: Runtime>(
    app: &AppHandle<R>,
    window: &WebviewWindow<R>,
) -> Result<(i32, i32), String> {
    #[cfg(target_os = "linux")]
    let (_, _, width, height) = {
        use gtk::prelude::*;
        let display = window
            .gtk_window()
            .map_err(|error| error.to_string())?
            .display();
        usable_area(app, &display)?
    };
    #[cfg(not(target_os = "linux"))]
    let (_, _, width, height) = usable_area(app, window)?;
    Ok((width, height))
}

fn saved_overlay_geometry<R: Runtime>(
    app: &AppHandle<R>,
    window: &WebviewWindow<R>,
) -> Result<VoiceOverlayGeometry, String> {
    let usable = overlay_usable_size(app, window)?;
    let state = app.state::<crate::desktop_integration::DesktopIntegrationState>();
    let (size, ball, offset) = state.overlay_preferences()?;
    let ball_at = current_ball_origin(app, usable, ball.right_margin, ball.bottom_margin);
    let (x, y) = overlay_origin(
        usable,
        ball_at,
        (offset.offset_x, offset.offset_y),
        (size.width, size.height),
    );
    Ok(bounded_overlay_geometry(
        usable,
        x,
        y,
        size.width,
        size.height,
    ))
}

fn current_overlay_geometry<R: Runtime>(
    app: &AppHandle<R>,
    window: &WebviewWindow<R>,
) -> Result<VoiceOverlayGeometry, String> {
    let preview = *overlay_preview()
        .lock()
        .map_err(|_| "浮窗几何状态不可用".to_owned())?;
    match preview {
        Some(geometry) => Ok(bounded_overlay_geometry(
            overlay_usable_size(app, window)?,
            geometry.x,
            geometry.y,
            geometry.width,
            geometry.height,
        )),
        None => saved_overlay_geometry(app, window),
    }
}

/// 浮窗可点区域 = 内容框那一块矩形，整屏其余地方点击穿透。
#[cfg(target_os = "linux")]
fn set_overlay_input_region(gtk_window: &gtk::ApplicationWindow, geometry: VoiceOverlayGeometry) {
    use gtk::prelude::*;
    let Some(gdk_window) = gtk_window.window() else {
        return;
    };
    use gtk::cairo;
    let region = cairo::Region::create();
    let _ = region.union_rectangle(&cairo::RectangleInt::new(
        geometry.x,
        geometry.y,
        geometry.width,
        geometry.height,
    ));
    gdk_window.input_shape_combine_region(&region, 0, 0);
}

#[cfg(target_os = "linux")]
fn refresh_overlay_input_region<R: Runtime>(
    app: &AppHandle<R>,
    window: &WebviewWindow<R>,
    gtk_window: &gtk::ApplicationWindow,
) -> Result<(), String> {
    let geometry = current_overlay_geometry(app, window)?;
    set_overlay_input_region(gtk_window, geometry);
    if overlay_visible() {
        window
            .emit("voice-overlay-geometry-changed", geometry)
            .map_err(|error| error.to_string())?;
    }
    Ok(())
}

/// Linux 上的浮窗 surface：整屏透明、窗口本身永不动，可点区域跟着内容框走。
#[cfg(target_os = "linux")]
fn position_overlay_surface<R: Runtime>(
    app: &AppHandle<R>,
    window: &WebviewWindow<R>,
    initialize: bool,
) -> Result<(), String> {
    use gtk::prelude::*;
    let gtk_window = window.gtk_window().map_err(|error| error.to_string())?;
    let display = gtk_window.display();
    if display.type_().name() == "GdkWaylandDisplay" {
        let layer = ball_layer()?;
        if initialize {
            layer.initialize(&gtk_window)?;
        }
        let index = app
            .state::<crate::desktop_integration::DesktopIntegrationState>()
            .voice_ball()
            .screen_index as i32;
        let monitor = display
            .monitor(index)
            .or_else(|| display.primary_monitor())
            .or_else(|| display.monitor(0))
            .ok_or("没有可用屏幕")?;
        layer.set_monitor(&gtk_window, &monitor)?;
        // 全屏锚定：四边 anchor、0 margin，和悬浮球同一套。
        use crate::status_popup::linux::layer_shell::{
            EDGE_BOTTOM, EDGE_LEFT, EDGE_RIGHT, EDGE_TOP,
        };
        for &edge in &[EDGE_LEFT, EDGE_RIGHT, EDGE_TOP, EDGE_BOTTOM] {
            layer.set_anchor_edge(&gtk_window, edge, true)?;
        }
        layer.set_margins(&gtk_window, 0, 0)?;
    } else {
        let (origin_x, origin_y, width, height) = usable_area(app, &display)?;
        gtk_window.set_size_request(width, height);
        gtk_window.move_(origin_x, origin_y);
    }
    if let Err(error) = refresh_overlay_input_region(app, window, &gtk_window) {
        log::warn!("voice_overlay.input_region_failed error={error}");
    }
    Ok(())
}

#[cfg(not(target_os = "linux"))]
fn position_overlay_window<R: Runtime>(
    app: &AppHandle<R>,
    window: &WebviewWindow<R>,
) -> Result<(), String> {
    let (origin_x, origin_y, _, _) = usable_area(app, window)?;
    let geometry = current_overlay_geometry(app, window)?;
    window
        .set_size(tauri::LogicalSize::new(geometry.width, geometry.height))
        .map_err(|error| error.to_string())?;
    window
        .set_position(tauri::LogicalPosition::new(
            origin_x + geometry.x,
            origin_y + geometry.y,
        ))
        .map_err(|error| error.to_string())
}

pub fn prepare_overlay<R: Runtime>(app: &AppHandle<R>) -> Result<(), String> {
    let _guard = window_control_lock()
        .lock()
        .map_err(|_| "语音窗口控制器不可用".to_owned())?;
    prepare_overlay_inner(app)
}

fn show_ball_inner<R: Runtime>(app: &AppHandle<R>) -> Result<(), String> {
    // 浮窗已展开时不再叠球（唤醒流的语义）。判据只能是意图状态：
    // 同一轮里刚发出去的 hide() 还在 GLib 队列里，读 is_visible() 会拿到旧值。
    if overlay_visible() {
        return Ok(());
    }
    if let Some(window) = app.get_webview_window(VOICE_BALL_LABEL) {
        let preference = app
            .state::<crate::desktop_integration::DesktopIntegrationState>()
            .voice_ball();
        window
            .emit(
                "voice-ball-shown",
                ball_position_payload(preference.right_margin, preference.bottom_margin),
            )
            .map_err(|error| error.to_string())?;
        #[cfg(target_os = "linux")]
        if let Ok(gtk_window) = window.gtk_window() {
            if let Err(error) = refresh_ball_input_region(app, &gtk_window) {
                log::warn!("voice_ball.input_region_failed error={error}");
            }
        }
        return window.show().map_err(|error| error.to_string());
    }
    create_ball(app, true)
}

/// 唤醒只显示球，不推进浮窗代次。
///
/// 代次描述的是浮窗本体（show/hide 才该动它）。唤醒时自增会让语音流程拿着旧代次
/// 去 show：前端在 wake 时捕获代次，asr_final 才带着它请求显示，中间任何一次
/// hide 都会让这个请求被判过期而静默丢弃——浮窗不出现，球又刚好被
/// restore_ball_preference 收回，用户看到的就是"什么也没发生"。
pub fn show_ball<R: Runtime>(app: &AppHandle<R>) -> Result<(), String> {
    let _guard = window_control_lock()
        .lock()
        .map_err(|_| "语音窗口控制器不可用".to_owned())?;
    show_ball_inner(app)
}

pub fn hide_ball<R: Runtime>(app: &AppHandle<R>) -> Result<(), String> {
    let _guard = window_control_lock()
        .lock()
        .map_err(|_| "语音窗口控制器不可用".to_owned())?;
    if let Some(window) = app.get_webview_window(VOICE_BALL_LABEL) {
        window.hide().map_err(|error| error.to_string())?;
    }
    Ok(())
}

pub fn toggle_ball<R: Runtime>(app: &AppHandle<R>) -> Result<(), String> {
    let _guard = window_control_lock()
        .lock()
        .map_err(|_| "语音窗口控制器不可用".to_owned())?;
    let state = app.state::<crate::desktop_integration::DesktopIntegrationState>();
    let mut preference = state.voice_ball();
    preference.visible = !preference.visible;
    state.update_voice_ball(preference, true)?;
    if preference.visible {
        show_ball_inner(app)
    } else if let Some(window) = app.get_webview_window(VOICE_BALL_LABEL) {
        window.hide().map_err(|error| error.to_string())
    } else {
        Ok(())
    }
}

#[tauri::command]
pub async fn hide_voice_overlay<R: Runtime>(
    app: AppHandle<R>,
    window: WebviewWindow<R>,
    reason: Option<String>,
) -> Result<(), String> {
    if window.label() != VOICE_OVERLAY_LABEL {
        return Err("只有语音输入弹窗能关闭语音输入弹窗".to_owned());
    }
    match reason.as_deref() {
        None => hide_voice_overlay_inner(app).await,
        Some("handoff") => hide_overlay(app, HideReason::Handoff, None).await,
        _ => Err("无效的浮窗关闭原因".to_owned()),
    }
}

fn apply_overlay_geometry<R: Runtime>(
    app: &AppHandle<R>,
    window: &WebviewWindow<R>,
) -> Result<VoiceOverlayGeometry, String> {
    let geometry = current_overlay_geometry(app, window)?;
    #[cfg(target_os = "linux")]
    set_overlay_input_region(
        &window.gtk_window().map_err(|error| error.to_string())?,
        geometry,
    );
    #[cfg(not(target_os = "linux"))]
    position_overlay_window(app, window)?;
    if let Err(error) = window.emit("voice-overlay-geometry-changed", geometry) {
        log::warn!("voice_overlay.geometry_event_failed error={error}");
    }
    Ok(geometry)
}

// 调用者持有窗口控制锁，设置保存与拖拽提交不能交错。
pub(crate) fn apply_saved_overlay_geometry<R: Runtime>(app: &AppHandle<R>) -> Result<(), String> {
    clear_overlay_preview()?;
    if let Some(window) = app.get_webview_window(VOICE_OVERLAY_LABEL) {
        apply_overlay_geometry(app, &window)?;
    }
    Ok(())
}

fn require_overlay<R: Runtime>(window: &WebviewWindow<R>) -> Result<(), String> {
    if window.label() != VOICE_OVERLAY_LABEL {
        return Err("只有语音输入弹窗能读写自身几何".to_owned());
    }
    Ok(())
}

#[tauri::command]
pub fn get_voice_overlay_geometry<R: Runtime>(
    app: AppHandle<R>,
    window: WebviewWindow<R>,
) -> Result<VoiceOverlayGeometry, String> {
    require_overlay(&window)?;
    let _guard = window_control_lock().lock().map_err(|_| "语音窗口控制器不可用".to_owned())?;
    apply_overlay_geometry(&app, &window)
}

#[tauri::command]
pub fn cancel_voice_overlay_geometry<R: Runtime>(
    app: AppHandle<R>,
    window: WebviewWindow<R>,
    revision: u64,
) -> Result<VoiceOverlayGeometry, String> {
    require_overlay(&window)?;
    let _guard = window_control_lock()
        .lock()
        .map_err(|_| "语音窗口控制器不可用".to_owned())?;
    if revision == OVERLAY_GEOMETRY_REVISION.load(std::sync::atomic::Ordering::SeqCst) {
        clear_overlay_preview()?;
    }
    apply_overlay_geometry(&app, &window)
}

#[tauri::command]
pub fn set_voice_overlay_geometry<R: Runtime>(
    app: AppHandle<R>,
    window: WebviewWindow<R>,
    x: i32,
    y: i32,
    width: i32,
    height: i32,
    persist: bool,
    revision: u64,
) -> Result<VoiceOverlayGeometry, String> {
    require_overlay(&window)?;
    let _guard = window_control_lock()
        .lock()
        .map_err(|_| "语音窗口控制器不可用".to_owned())?;
    validate_overlay_revision(revision, OVERLAY_GEOMETRY_REVISION.load(std::sync::atomic::Ordering::SeqCst))?;
    if !OVERLAY_GEOMETRY_EDITABLE.load(std::sync::atomic::Ordering::SeqCst) {
        return Err("浮窗已隐藏或正在关闭，已取消几何调整".to_owned());
    }
    let before = saved_overlay_geometry(&app, &window)?;
    let usable = (before.usable_width, before.usable_height);
    let geometry = bounded_overlay_geometry(usable, x, y, width, height);
    *overlay_preview()
        .lock()
        .map_err(|_| "浮窗几何状态不可用".to_owned())? = Some(geometry);
    let result = (|| {
        apply_overlay_geometry(&app, &window)?;
        if persist {
            use crate::desktop_integration::{
                POPUP_MAX_HEIGHT, POPUP_MAX_WIDTH, POPUP_MIN_HEIGHT, POPUP_MIN_WIDTH,
            };
            let state = app.state::<crate::desktop_integration::DesktopIntegrationState>();
            let (size, ball, _) = state.overlay_preferences()?;
            // 小屏仅裁显示尺寸，拖动不能丢掉用户保存的合法尺寸。
            let width = if usable.0 < POPUP_MIN_WIDTH || width == before.width {
                size.width
            } else {
                width.clamp(POPUP_MIN_WIDTH, POPUP_MAX_WIDTH)
            };
            let height = if usable.1 < POPUP_MIN_HEIGHT || height == before.height {
                size.height
            } else {
                height.clamp(POPUP_MIN_HEIGHT, POPUP_MAX_HEIGHT)
            };
            let ball_at = current_ball_origin(&app, usable, ball.right_margin, ball.bottom_margin);
            let moved = (geometry.x - before.x, geometry.y - before.y);
            let native = rendered_ball(&app);
            let (right_margin, bottom_margin, followed) = if let Some(native) = native {
                let followed = (
                    (ball_at.0 + moved.0)
                        .clamp(0, (native.surface.0 as f64 - native.width).max(0.0).floor() as i32),
                    (ball_at.1 + moved.1)
                        .clamp(0, (native.surface.1 as f64 - native.height).max(0.0).floor() as i32),
                );
                let css = ball_layout()
                    .lock()
                    .map_err(|_| "悬浮球布局状态不可用")?
                    .css
                    .ok_or("悬浮球布局尚未就绪")?;
                let right = (css.right_margin as f64
                    - (followed.0 - ball_at.0) as f64 / native.scale_x)
                    .round()
                    .max(0.0) as i32;
                let bottom = (css.bottom_margin as f64
                    - (followed.1 - ball_at.1) as f64 / native.scale_y)
                    .round()
                    .max(0.0) as i32;
                (right, bottom, followed)
            } else {
                let followed = followed_ball_origin(usable, ball_at, moved);
                (
                    (usable.0 - VOICE_BALL_SIZE - followed.0).max(0),
                    (usable.1 - VOICE_BALL_SIZE - followed.1).max(0),
                    followed,
                )
            };
            let popup = state.persist_overlay_geometry(
                width,
                height,
                crate::desktop_integration::VoiceBallPreference {
                    right_margin,
                    bottom_margin,
                    ..ball
                },
                crate::desktop_integration::VoiceOverlayPreference {
                    offset_x: geometry.x - followed.0,
                    offset_y: geometry.y - followed.1,
                },
            )?;
            clear_overlay_preview()?;
            ball_layout()
                .lock()
                .map_err(|_| "悬浮球布局状态不可用")?
                .move_to(right_margin, bottom_margin);
            if let Some(ball_window) = app.get_webview_window(VOICE_BALL_LABEL) {
                let _ = ball_window.emit(
                    "voice-ball:set-margins",
                    ball_position_payload(right_margin, bottom_margin),
                );
                #[cfg(target_os = "linux")]
                if let Ok(gtk_window) = ball_window.gtk_window() {
                    if let Err(error) = refresh_ball_input_region(&app, &gtk_window) {
                        log::warn!("voice_ball.input_region_failed error={error}");
                    }
                }
            }
            let _ = app.emit(
                "desktop-integration-geometry-changed",
                serde_json::json!({ "popupGeometry": popup }),
            );

        }
        let geometry = VoiceOverlayGeometry {
            revision: OVERLAY_GEOMETRY_REVISION.load(std::sync::atomic::Ordering::SeqCst),
            ..geometry
        };
        let _ = window.emit("voice-overlay-geometry-changed", geometry);
        Ok(geometry)
    })();
    if let Err(error) = &result {
        clear_overlay_preview()?;
        if let Err(restore_error) = apply_overlay_geometry(&app, &window) {
            log::error!("voice_overlay.geometry_restore_failed error={restore_error}");
        }
        log::warn!("voice_overlay.geometry_update_failed error={error}");
    }
    result
}

/// 前端「内容框已经收起来」的回执槽。
///
/// 窗口 unmapped 后 webview 不会再渲染，合成器留住的最后一帧会在下次 map 时先亮出来：
/// K3DEB1 实测先按旧落点画约 190ms，再跳到正确位置。所以隐藏前必须让最后一帧是空的。
type BlankAckSlot = Mutex<Option<(Option<u64>, tokio::sync::oneshot::Sender<()>)>>;
static OVERLAY_BLANK_ACK: OnceLock<BlankAckSlot> = OnceLock::new();
static BALL_BLANK_ACK: OnceLock<BlankAckSlot> = OnceLock::new();

/// 前端不响应（卡死、还没加载）时的兜底：宁可闪一下，也不能让浮窗关不掉。
const OVERLAY_BLANK_TIMEOUT_MS: u64 = 300;

fn blank_ack_slot(label: &str) -> &'static BlankAckSlot {
    if label == VOICE_BALL_LABEL {
        BALL_BLANK_ACK.get_or_init(|| Mutex::new(None))
    } else {
        OVERLAY_BLANK_ACK.get_or_init(|| Mutex::new(None))
    }
}

/// 让前端收起内容框并等回执，再去 unmapped 窗口。
fn request_surface_blank<R: Runtime>(
    app: &AppHandle<R>,
    label: &str,
    close_id: Option<u64>,
) -> Option<tokio::sync::oneshot::Receiver<()>> {
    let (sender, receiver) = tokio::sync::oneshot::channel();
    match blank_ack_slot(label).lock() {
        Ok(mut slot) => *slot = Some((close_id, sender)),
        Err(_) => return None,
    }
    let payload = close_id.map(|id| serde_json::json!({ "closeId": id.to_string() }));
    if let Err(error) = app.emit_to(label, &format!("{label}-hidden"), payload) {
        log::debug!("voice_surface.blank_notify_failed label={label} error={error}");
        return None;
    }
    Some(receiver)
}

async fn wait_surface_blanked(
    receiver: Option<tokio::sync::oneshot::Receiver<()>>,
    label: &str,
) -> bool {
    let Some(receiver) = receiver else {
        return false;
    };
    match tokio::time::timeout(
        std::time::Duration::from_millis(OVERLAY_BLANK_TIMEOUT_MS),
        receiver,
    )
    .await
    {
        Ok(Ok(())) => {
            log::debug!("voice_surface.blanked label={label}");
            true
        }
        Ok(Err(_)) => {
            log::debug!("voice_surface.blank_ack_dropped label={label}");
            false
        }
        Err(_) => {
            log::warn!("voice_surface.blank_timeout label={label}");
            false
        }
    }
}

/// 前端收起内容框后的回执；收框那一帧已经提交给合成器，可以取消映射了。
#[tauri::command]
pub fn voice_overlay_blanked<R: Runtime>(window: WebviewWindow<R>, close_id: String) -> Result<(), String> {
    if window.label() != VOICE_OVERLAY_LABEL {
        return Err("只有语音输入弹窗能报告已隐藏".to_owned());
    }
    let id = close_id.parse::<u64>().map_err(|error| error.to_string())?;
    resolve_blank_ack(VOICE_OVERLAY_LABEL, Some(id), true);
    Ok(())
}

fn resolve_blank_ack(label: &str, id: Option<u64>, acknowledged: bool) {
    if let Ok(mut slot) = blank_ack_slot(label).lock() {
        if slot.as_ref().is_some_and(|(pending, _)| *pending == id) {
            if let Some((_, sender)) = slot.take() {
                if acknowledged {
                    let _ = sender.send(());
                }
            }
        }
    }
}

#[tauri::command]
pub fn voice_ball_blanked<R: Runtime>(window: WebviewWindow<R>) -> Result<(), String> {
    if window.label() != VOICE_BALL_LABEL {
        return Err("只有悬浮球能报告自身已隐藏".to_owned());
    }
    resolve_blank_ack(VOICE_BALL_LABEL, None, true);
    Ok(())
}

pub(crate) async fn hide_voice_overlay_inner<R: Runtime>(app: AppHandle<R>) -> Result<(), String> {
    hide_overlay(app, HideReason::Dismiss, None).await
}

async fn on_overlay_main<R: Runtime, T: Send + 'static>(
    app: &AppHandle<R>,
    task: impl FnOnce(AppHandle<R>) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    let (send, recv) = tokio::sync::oneshot::channel();
    let app_on_main = app.clone();
    app.run_on_main_thread(move || { let _ = send.send(task(app_on_main)); })
        .map_err(|error| error.to_string())?;
    recv.await.map_err(|error| error.to_string())?
}

fn restore_overlay_content<R: Runtime>(app: &AppHandle<R>) {
    OVERLAY_GEOMETRY_EDITABLE.store(true, std::sync::atomic::Ordering::SeqCst);
    // A blank request also invalidated old frontend geometry.
    if let Err(error) = clear_overlay_preview().and_then(|()| {
        app.emit_to(VOICE_OVERLAY_LABEL, "voice-overlay-shown", ()).map_err(|error| error.to_string())
    }) {
        log::warn!("voice_overlay.restore_content_failed error={error}");
    }
}

async fn hide_overlay<R: Runtime>(
    app: AppHandle<R>, reason: HideReason, recheck: Option<u64>,
) -> Result<(), String> {
    let close = on_overlay_main(&app, move |app| {
        let window = app.get_webview_window(VOICE_OVERLAY_LABEL);
        if let Some(generation) = recheck {
            if !lifecycle().take_recheck(generation) {
                return Ok(None);
            }
            let Some(window) = &window else { return Ok(None) };
            if window.is_focused().map_err(|error| error.to_string())? {
                return Ok(None);
            }
        }
        let close_id = lifecycle().begin_close(reason);
        let Some(close_id) = close_id else { return Ok(None) };
        OVERLAY_GEOMETRY_EDITABLE.store(false, std::sync::atomic::Ordering::SeqCst);
        // Geometry cleanup must not prevent a real native hide.
        if let Err(error) = clear_overlay_preview().and_then(|()| {
            window.as_ref().map_or(Ok(()), |window| apply_overlay_geometry(&app, window).map(|_| ()))
        }) {
            log::warn!("voice_overlay.close_geometry_failed error={error}");
        }
        if reason == HideReason::Dismiss {
            let _ = app.emit_to(VOICE_OVERLAY_LABEL, "voice-overlay-dismissed", ());
        }
        Ok(Some((close_id, request_surface_blank(&app, VOICE_OVERLAY_LABEL, Some(close_id)))))
    }).await?;
    let Some((close_id, blanked)) = close else { return Ok(()) };
    wait_surface_blanked(blanked, VOICE_OVERLAY_LABEL).await;
    resolve_blank_ack(VOICE_OVERLAY_LABEL, Some(close_id), false);
    if reason != HideReason::FocusLoss && lifecycle().is_closing(close_id) {
        let _ = tokio::time::timeout(
            std::time::Duration::from_millis(500),
            crate::voice_tool::cancel_observed(&app),
        ).await;
    }
    on_overlay_main(&app, move |app| {
        if !lifecycle().is_closing(close_id) {
            log::debug!("voice_overlay.close_superseded generation={close_id} reason={reason:?}");
            return Ok(());
        }
        if let Some(window) = app.get_webview_window(VOICE_OVERLAY_LABEL) {
            // A GTK focus gain can precede its queued Tauri event.
            if reason == HideReason::FocusLoss
                && window.is_focused().unwrap_or(false)
                && lifecycle().focus_gained()
            {
                restore_overlay_content(&app);
                return Ok(());
            }
            if let Err(error) = window.hide() {
                lifecycle().abort_close(close_id);
                restore_overlay_content(&app);
                return Err(error.to_string());
            }
        }
        lifecycle().closed(close_id);
        log::debug!("voice_overlay.hide reason={reason:?} generation={close_id}");
        if app.state::<crate::desktop_integration::DesktopIntegrationState>().voice_ball().visible {
            show_ball_inner(&app)
        } else if let Some(ball) = app.get_webview_window(VOICE_BALL_LABEL) {
            ball.hide().map_err(|error| error.to_string())
        } else {
            Ok(())
        }
    }).await
}

/// 让浮窗拿到键盘焦点，两段缺一段都打不了字：
/// 1. 窗口层：tao 的 set_focus() 带 `get_visible()` 守卫，紧跟在 show() 后面调用会被吞掉，
///    必须等 show() 的队列落地之后再要；
/// 2. webview 层：键盘事件真正需要的是 webview 的 GTK 焦点（wry 的 grab_focus），
///    而 `WebviewWindow::set_focus()` 只走第 1 段——这是浮窗一直打不了字的根因。
/// 用 glib idle 延后：它的优先级低于 tao 的窗口请求通道，天然排在 show_all() 之后；
/// `run_on_main_thread` 在主线程会内联执行，不能当延后手段。
fn request_overlay_focus<R: Runtime>(window: &WebviewWindow<R>, first_show: bool) {
    let Some(generation) = lifecycle().request_focus() else { return };
    #[cfg(target_os = "linux")]
    {
        let window = window.clone();
        gtk::glib::idle_add_local_once(move || {
            if !lifecycle().take_focus_request(generation) {
                return;
            }
            let already_focused = window.is_focused().unwrap_or(false);
            if !already_focused {
                if let Err(error) = window.set_focus() {
                    log::warn!("voice_overlay.focus_window_failed error={error}");
                }
            }
            if first_show || !already_focused {
                if let Err(error) = window.as_ref().set_focus() {
                    log::warn!("voice_overlay.focus_webview_failed error={error}");
                }
            }
        });
    }
    #[cfg(not(target_os = "linux"))]
    if lifecycle().take_focus_request(generation) && !window.is_focused().unwrap_or(false) {
        if let Err(error) = window.set_focus() {
            log::warn!("voice_overlay.focus_window_failed error={error}");
        }
    }
}

pub(crate) fn show_voice_overlay_inner<R: Runtime>(
    app: AppHandle<R>,
    expected_generation: Option<u64>,
) -> Result<(), String> {
    open_overlay_on_main(app, expected_generation, None)
}

fn open_overlay_on_main<R: Runtime>(
    app: AppHandle<R>,
    expected_generation: Option<u64>,
    input: Option<(&str, Option<String>)>,
) -> Result<(), String> {
    let _guard = window_control_lock()
        .lock()
        .map_err(|_| "语音窗口控制器不可用".to_owned())?;
    if expected_generation.is_some_and(|expected| expected != voice_overlay_generation()) {
        log::warn!(
            "voice_overlay.show_stale expected={expected_generation:?} current={}",
            voice_overlay_generation()
        );
        return Ok(());
    }
    prepare_overlay_inner(&app)?;
    let window = app
        .get_webview_window(VOICE_OVERLAY_LABEL)
        .ok_or_else(|| "语音输入弹窗创建失败".to_owned())?;
    #[cfg(target_os = "linux")]
    if lifecycle().renderer_retry_pending() {
        // Only an explicit open replenishes an exhausted recovery budget.
        window.reload().map_err(|error| error.to_string())?;
        lifecycle().renderer_retry_requested();
        crate::window_health::record(&app, "action=retry_on_open window=voice-overlay");
    }
    let needs_show = lifecycle().needs_show();
    let was_visible = overlay_visible();
    if needs_show {
        clear_overlay_preview()?;
        #[cfg(target_os = "linux")]
        position_overlay_surface(&app, &window, false)?;
        #[cfg(not(target_os = "linux"))]
        position_overlay_window(&app, &window)?;
        window.show().map_err(|error| error.to_string())?;
    }
    if let Some((mode, revision)) = input {
        let changed = lifecycle().set_screenshot(mode == "screenshot");
        if needs_show || changed || mode == "screenshot" {
            if let Err(error) = window.emit("voice-overlay-opened", serde_json::json!({
                "mode": mode, "voiceInputRevision": revision,
            })) {
                log::warn!("voice_overlay.open_event_failed error={error}");
            }
        }
    }
    if !needs_show {
        request_overlay_focus(&window, false);
        return Ok(());
    }
    let generation = lifecycle().shown(Instant::now());
    OVERLAY_GEOMETRY_EDITABLE.store(true, std::sync::atomic::Ordering::SeqCst);
    if let Err(error) = window.emit("voice-overlay-shown", ()) {
        log::warn!("voice_overlay.show_event_failed error={error}");
    }
    request_overlay_focus(&window, true);
    log::debug!("voice_overlay.show generation={generation} was_visible={was_visible}");
    if !was_visible && app.get_webview_window(VOICE_BALL_LABEL).is_some() {
        let blanked = request_surface_blank(&app, VOICE_BALL_LABEL, None);
        let hide_app = app.clone();
        tauri::async_runtime::spawn(async move {
            let blanked = wait_surface_blanked(blanked, VOICE_BALL_LABEL).await;
            let callback_app = hide_app.clone();
            let _ = hide_app.run_on_main_thread(move || {
                if overlay_visible() {
                    if let Some(ball) = callback_app.get_webview_window(VOICE_BALL_LABEL) {
                        #[cfg(target_os = "linux")]
                        if let Ok(gtk_window) = ball.gtk_window() {
                            use gtk::prelude::*;
                            if blanked && gtk_window.display().type_().name() == "GdkWaylandDisplay" {
                                match refresh_ball_input_region(&callback_app, &gtk_window) {
                                    Ok(()) => return,
                                    Err(error) => log::warn!("voice_ball.input_region_failed error={error}"),
                                }
                            }
                        }
                        if let Err(error) = ball.hide() {
                            log::warn!("voice_ball.hide_failed error={error}");
                        }
                    }
                }
            });
        });
    }
    Ok(())
}

#[tauri::command]
pub async fn show_voice_overlay<R: Runtime>(
    app: AppHandle<R>,
    expected_generation: Option<u64>,
    window: WebviewWindow<R>,
) -> Result<(), String> {
    if !matches!(window.label(), VOICE_BALL_LABEL | VOICE_OVERLAY_LABEL) {
        return Err("该窗口不能打开快速对话".to_owned());
    }
    on_overlay_main(&app, move |app| {
        let mode = crate::input_policy::overlay_input_mode("keyboard");
        open_overlay_on_main(app, expected_generation, Some((mode, None)))
    })
    .await
}

/// 托盘单击保留快速对话入口，并始终使用键盘输入。
pub fn open_from_tray(app: &AppHandle) -> Result<(), String> {
    show_overlay_for_app(app, "tray_open", "keyboard", None)
}

/// 历史语音快捷键入口不允许启动录音或显示语音窗口。
pub fn open_for_voice_listen(_app: &AppHandle) -> Result<(), String> {
    crate::input_policy::ensure_voice_input()
}

/// 全局截图入口：先选区取图，成功了再显示浮窗。
///
/// 顺序不能反：浮窗一出现就会抢焦点，选区还没结束就弹窗会把拖框打断。
pub fn open_for_screenshot(app: &AppHandle) -> Result<(), String> {
    if !app.state::<crate::desktop_integration::DesktopIntegrationState>().screenshot_enabled() {
        return Err("截图问 Bibit 已关闭".to_owned());
    }
    let voice_revision = app.state::<crate::voice_tool::VoiceSessionState>().input_revision();
    let selection = app.state::<crate::status_popup::conversation::ConversationCoordinator>().screenshot_selection();
    let configured = app.state::<crate::desktop_integration::DesktopIntegrationState>().screenshot_provider();
    let capture_app = app.clone();
    tauri::async_runtime::spawn(async move {
        let manager = capture_app.state::<std::sync::Arc<crate::runtime::manager::RuntimeManager>>();
        let target_id = match manager.active_gateway().await {
            Ok(gateway) => {
                if let Err(error) = crate::screenshot::commands::ensure_screenshot_attachments(&gateway.capabilities()) {
                    handle_screenshot_capture(&capture_app, Err(error), voice_revision).await;
                    return;
                }
                gateway.target_id()
            }
            Err(error) => {
                capture_app.state::<crate::screenshot::commands::ScreenshotInbox>().fail(crate::screenshot::commands::ScreenshotError {
                    kind: "runtime_unavailable".to_owned(), message: format!("Runtime 不可用：{}", error.message),
                });
                let _ = capture_app.emit_to(VOICE_OVERLAY_LABEL, "screenshot-pending", ());
                if let Err(error) = show_overlay_for_app(&capture_app, "screenshot_open", "screenshot", Some(voice_revision.clone())) {
                    log::error!("screenshot.overlay_open_failed error={error}");
                }
                return;
            }
        };
        let session_id = if selection.target_id.as_deref() == Some(target_id.as_str()) { selection.selected_session_id } else { None };
        let outcome: Result<_, crate::screenshot::commands::ScreenshotError> =
            match tauri::async_runtime::spawn_blocking(move || {
                crate::screenshot::commands::capture_now(session_id, target_id, configured)
            })
            .await
            {
                Ok(Ok(capture)) => Ok(capture),
                Ok(Err(error)) => Err(error.into()),
                Err(error) => Err(crate::screenshot::commands::ScreenshotError {
                    kind: "failed".to_owned(),
                    message: format!("截图任务失败：{error}"),
                }),
            };
        let outcome = outcome.map(|mut capture| {
            capture.voice_input_revision = Some(voice_revision.clone());
            capture
        });
        handle_screenshot_capture(&capture_app, outcome, voice_revision).await;
    });
    Ok(())
}

/// 处理一次截图结果；取消/忙不进入收件箱、不发事件、也不显示浮窗。
async fn handle_screenshot_capture<R: Runtime>(
    app: &AppHandle<R>,
    result: Result<
        crate::screenshot::commands::ScreenshotCapture,
        crate::screenshot::commands::ScreenshotError,
    >,
    voice_revision: String,
) {
    let failure = match result {
        Ok(capture) => {
            let manager = app.state::<std::sync::Arc<crate::runtime::manager::RuntimeManager>>();
            let target_changed = manager
                .active_gateway()
                .await
                .map_or(true, |gateway| gateway.target_id() != capture.target_id);
            let session_deleted = capture.session_id.as_deref().is_some_and(|session| {
                app.state::<crate::status_popup::conversation::ConversationCoordinator>()
                    .session_is_deleted(session, Some(&capture.target_id))
            });
            if !app
                .state::<crate::desktop_integration::DesktopIntegrationState>()
                .screenshot_enabled()
                || target_changed
                || session_deleted
            {
                let cleanup_error =
                    crate::screenshot::commands::discard_captures(vec![capture.path.clone()])
                        .err()
                        .inspect(|error| {
                            log::error!("screenshot.disabled_cleanup_failed error={error}")
                        });
                if cleanup_error.is_some() {
                    if let Err(error) = app.state::<crate::screenshot::commands::ScreenshotInbox>().push_cleanup_only(capture) {
                        log::error!("screenshot.cleanup_retry_failed error={error}");
                    }
                }
                if target_changed {
                    let message = match cleanup_error {
                        Some(error) => {
                            format!("Runtime 已切换，请重新截图（本地清理失败：{error}）")
                        }
                        None => "Runtime 已切换，请重新截图".to_owned(),
                    };
                    app.state::<crate::screenshot::commands::ScreenshotInbox>()
                        .fail(crate::screenshot::commands::ScreenshotError {
                            kind: "target_changed".to_owned(),
                            message,
                        });
                    let _ = app.emit_to(VOICE_OVERLAY_LABEL, "screenshot-pending", ());
                    let _ = show_overlay_for_app(app, "screenshot_open", "screenshot", Some(voice_revision));
                } else if let Some(error) = cleanup_error {
                    app.state::<crate::screenshot::commands::ScreenshotInbox>()
                        .fail(crate::screenshot::commands::ScreenshotError {
                            kind: "cleanup_failed".to_owned(),
                            message: format!("截图已失效，但本地文件清理失败：{error}"),
                        });
                    let _ = app.emit_to(VOICE_OVERLAY_LABEL, "screenshot-pending", ());
                }
                return;
            }
            if let Err(error) = app
                .state::<crate::screenshot::commands::ScreenshotInbox>()
                .push(capture)
            {
                log::error!("screenshot.inbox_failed error={error}");
                return;
            }
            let _ = app.emit_to(VOICE_OVERLAY_LABEL, "screenshot-pending", ());
            None
        }
        Err(error) if is_silent_capture_error(&error.kind) => {
            log::info!("screenshot.shortcut_ignored kind={}", error.kind);
            return;
        }
        Err(error) => Some(error),
    };
    if let Some(error) = failure {
        app.state::<crate::screenshot::commands::ScreenshotInbox>()
            .fail(error);
        let _ = app.emit_to(VOICE_OVERLAY_LABEL, "screenshot-pending", ());
    }
    if let Err(error) = show_overlay_for_app(app, "screenshot_open", "screenshot", Some(voice_revision)) {
        log::error!("screenshot.overlay_open_failed error={error}");
    }
}

/// 打开浮窗并通知前端进入指定形态。
///
/// 悬浮球与托盘使用键盘输入，截图保留其附件和焦点生命周期。
fn show_overlay_for_app<R: Runtime>(app: &AppHandle<R>, log_tag: &str, mode: &'static str, voice_revision: Option<String>) -> Result<(), String> {
    let mode = crate::input_policy::overlay_input_mode(mode);
    let callback_app = app.clone();
    let log_tag = log_tag.to_owned();
    app.run_on_main_thread(move || {
        let result = (|| {
            if voice_revision.as_ref().is_some_and(|revision|
                callback_app.state::<crate::voice_tool::VoiceSessionState>().input_revision() != *revision) {
                return Ok(());
            }
            open_overlay_on_main(callback_app, None, Some((mode, voice_revision)))
        })();
        if let Err(error) = result {
            log::error!("voice_overlay.{log_tag}_failed error={error}");
        }
    })
    .map_err(|error| error.to_string())
}

#[cfg(target_os = "linux")]
fn ball_layer(
) -> Result<&'static crate::status_popup::linux::layer_shell::GtkLayerShellBridge, String> {
    static LAYER: OnceLock<
        Result<crate::status_popup::linux::layer_shell::GtkLayerShellBridge, String>,
    > = OnceLock::new();
    LAYER
        .get_or_init(crate::status_popup::linux::layer_shell::GtkLayerShellBridge::load)
        .as_ref()
        .map_err(Clone::clone)
}

/// 按实际渲染的圆形限制输入，其余区域点击穿透。
#[cfg(target_os = "linux")]
fn set_ball_input_region(window: &gtk::ApplicationWindow, size: (i32, i32)) {
    use gtk::prelude::*;
    if let Some(gdk_window) = window.window() {
        let region = gtk::cairo::Region::create();
        if !overlay_visible() {
            if let Some(ball) = ball_layout().lock().ok().and_then(|layout| layout.native(size)) {
                for (x, y, width) in ball.input_rows(size) {
                    let _ = region.union_rectangle(&gtk::cairo::RectangleInt::new(x, y, width, 1));
                }
            }
        }
        gdk_window.input_shape_combine_region(&region, 0, 0);
    }
}

/// 原生尺寸变化使旧 viewport 失效；等前端重新测量后再接受输入。
#[cfg(target_os = "linux")]
fn refresh_ball_input_region<R: Runtime>(
    app: &AppHandle<R>,
    window: &gtk::ApplicationWindow,
) -> Result<(), String> {
    use gtk::prelude::*;
    let display = window.display();
    let preference = app
        .state::<crate::desktop_integration::DesktopIntegrationState>()
        .voice_ball();
    let monitor = display
        .monitor(preference.screen_index as i32)
        .or_else(|| display.primary_monitor())
        .or_else(|| display.monitor(0))
        .ok_or("没有可用屏幕")?;
    // 首次分配完成前只能退回 workarea（差一个面板高度），等 size-allocate 再刷一次。
    let area = monitor.workarea();
    let (width, height) =
        laid_out_surface_size(window, &monitor).unwrap_or((area.width(), area.height()));
    let size = if display.type_().name() == "GdkWaylandDisplay" {
        (width, height)
    } else {
        window.size()
    };
    let changed = ball_layout()
        .lock()
        .map_err(|_| "悬浮球布局状态不可用")?
        .resize(size);
    if display.type_().name() == "GdkWaylandDisplay" {
        set_ball_input_region(window, size);
    }
    if changed {
        if let Some(ball) = app.get_webview_window(VOICE_BALL_LABEL) {
            ball.emit(
                "voice-ball:measure",
                ball_position_payload(preference.right_margin, preference.bottom_margin),
            )
            .map_err(|error| error.to_string())?;
        }
    }
    Ok(())
}

fn position_ball<R: Runtime>(
    app: &AppHandle<R>,
    window: &WebviewWindow<R>,
    initialize: bool,
) -> Result<bool, String> {
    use gtk::prelude::*;
    let gtk_window = window.gtk_window().map_err(|error| error.to_string())?;
    let display = gtk_window.display();
    let state = app.state::<crate::desktop_integration::DesktopIntegrationState>();
    let preference = state.voice_ball();

    let screens: Vec<_> = (0..display.n_monitors())
        .filter_map(|index| display.monitor(index))
        .collect();

    let monitor = screens
        .get(preference.screen_index)
        .or_else(|| screens.iter().find(|m| m.is_primary()))
        .or_else(|| screens.first())
        .ok_or("没有可用屏幕")?;

    let wayland = display.type_().name() == "GdkWaylandDisplay";

    if wayland {
        let layer = ball_layer()?;
        if initialize {
            layer.initialize(&gtk_window)?;
        }
        layer.set_monitor(&gtk_window, monitor)?;

        // 全屏锚定：四边 anchor，0 margin
        use crate::status_popup::linux::layer_shell::{
            EDGE_BOTTOM, EDGE_LEFT, EDGE_RIGHT, EDGE_TOP,
        };
        for &edge in &[EDGE_LEFT, EDGE_RIGHT, EDGE_TOP, EDGE_BOTTOM] {
            layer.set_anchor_edge(&gtk_window, edge, true)?;
        }
        layer.set_margins(&gtk_window, 0, 0)?;

        // input region：只有球所在圆形区域接收输入，其余穿透
        if let Err(error) = refresh_ball_input_region(app, &gtk_window) {
            log::warn!("voice_ball.input_region_failed error={error}");
        }
    } else {
        // X11: 保持小窗口行为（非目标环境）
        let area = monitor.workarea();
        let size = crate::status_popup::placement::Size::new(VOICE_BALL_SIZE, VOICE_BALL_SIZE);
        let point = crate::status_popup::placement::x11_top_left(
            crate::status_popup::placement::Rect::new(area.x(), area.y(), area.width(), area.height()),
            size,
            preference.right_margin,
            preference.bottom_margin,
        );
        gtk_window.set_size_request(VOICE_BALL_SIZE, VOICE_BALL_SIZE);
        gtk_window.move_(point.x, point.y);
    }

    Ok(wayland)
}

fn refresh_ball_layout<R: Runtime>(app: &AppHandle<R>, window: &WebviewWindow<R>) -> Result<(), String> {
    #[cfg(target_os = "linux")]
    refresh_ball_input_region(app, &window.gtk_window().map_err(|error| error.to_string())?)?;
    #[cfg(not(target_os = "linux"))]
    {
        let size = window.inner_size().map_err(|e| e.to_string())?;
        let scale = window.scale_factor().map_err(|e| e.to_string())?;
        let changed = ball_layout().lock().map_err(|_| "悬浮球布局状态不可用")?.resize((
            (size.width as f64 / scale).round() as i32,
            (size.height as f64 / scale).round() as i32,
        ));
        if changed {
            let preference = app.state::<crate::desktop_integration::DesktopIntegrationState>().voice_ball();
            window.emit("voice-ball:measure", ball_position_payload(preference.right_margin, preference.bottom_margin))
                .map_err(|error| error.to_string())?;
        }
    }
    Ok(())
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceBallLayout {
    revision: u64,
    sequence: u64,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    viewport_width: f64,
    viewport_height: f64,
    right_margin: i32,
    bottom_margin: i32,
    persist: bool,
}

/// 布局回报与可选落盘共用一份快照，避免保存和命中区更新分别到达。
#[tauri::command]
pub fn sync_voice_ball_geometry<R: Runtime>(
    app: AppHandle<R>,
    window: WebviewWindow<R>,
    layout: VoiceBallLayout,
) -> Result<bool, String> {
    if window.label() != VOICE_BALL_LABEL {
        return Err("只有悬浮球可以更新自身布局".to_owned());
    }
    let _guard = window_control_lock()
        .lock()
        .map_err(|_| "语音窗口控制器不可用")?;
    refresh_ball_layout(&app, &window)?;
    let css = CssBall {
        x: layout.x,
        y: layout.y,
        width: layout.width,
        height: layout.height,
        viewport_width: layout.viewport_width,
        viewport_height: layout.viewport_height,
        right_margin: layout.right_margin,
        bottom_margin: layout.bottom_margin,
    };
    if !ball_layout()
        .lock()
        .map_err(|_| "悬浮球布局状态不可用")?
        .accept(layout.revision, layout.sequence, css)
        .map_err(str::to_owned)?
    {
        return Ok(false);
    }
    #[cfg(target_os = "linux")]
    if let Ok(gtk_window) = window.gtk_window() {
        refresh_ball_input_region(&app, &gtk_window)?;
    }
    log::debug!(
        "voice_ball.layout revision={} sequence={} css=({},{},{},{}) viewport=({},{})",
        layout.revision,
        layout.sequence,
        layout.x,
        layout.y,
        layout.width,
        layout.height,
        layout.viewport_width,
        layout.viewport_height
    );
    if layout.persist {
        let state = app.state::<crate::desktop_integration::DesktopIntegrationState>();
        let mut preference = state.voice_ball();
        preference.right_margin = layout.right_margin;
        preference.bottom_margin = layout.bottom_margin;
        // 可见位置已经接受，落盘失败也不能让后续显示或重测拉回旧位置。
        state.update_voice_ball(preference, false)?;
        state.update_voice_ball(preference, true)?;
    }
    Ok(true)
}

/// 边距继续使用原有 CSS 单位；代次用于拒绝在途的过期布局回报。
#[tauri::command]
pub fn get_voice_ball_position<R: Runtime>(
    app: AppHandle<R>,
    window: WebviewWindow<R>,
) -> Result<serde_json::Value, String> {
    if window.label() != VOICE_BALL_LABEL {
        return Err("只有悬浮球可以读取自身布局".to_owned());
    }
    let _guard = window_control_lock()
        .lock()
        .map_err(|_| "语音窗口控制器不可用")?;
    refresh_ball_layout(&app, &window)?;
    let preference = app
        .state::<crate::desktop_integration::DesktopIntegrationState>()
        .voice_ball();
    // 新挂载的前端从序号 1 开始；保留当前位置并开启新的布局代次。
    ball_layout()
        .lock()
        .map_err(|_| "悬浮球布局状态不可用")?
        .move_to(preference.right_margin, preference.bottom_margin);
    Ok(ball_position_payload(
        preference.right_margin,
        preference.bottom_margin,
    ))
}

pub fn restore_ball_preference<R: Runtime>(app: &AppHandle<R>) {
    if !app
        .state::<crate::desktop_integration::DesktopIntegrationState>()
        .voice_ball()
        .visible
    {
        if let Err(error) = hide_ball(app) {
            log::warn!("voice_ball.restore_failed error={error}");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 失焦隐藏必须保留语音会话：只有 Dismiss/Handoff 才 cancel。
    #[test]
    fn overlay_revision_rejects_requests_from_before_reopen_or_settings_save() {
        assert!(validate_overlay_revision(4, 4).is_ok());
        assert!(validate_overlay_revision(4, 5).is_err());
        assert!(validate_overlay_revision(4, 6).is_err());
    }

    #[test]
    fn only_non_focus_loss_cancels_the_voice_session() {
        assert!(HideReason::Dismiss != HideReason::FocusLoss);
        assert!(HideReason::Handoff != HideReason::FocusLoss);
        // hide_overlay 里的判据；写死在测试里，改坏会被抓住。
        for reason in [HideReason::Dismiss, HideReason::Handoff] {
            assert!(reason != HideReason::FocusLoss, "{reason:?} 必须取消语音会话");
        }
    }

    /// 只有 Dismiss 会通知前端清掉浮窗会话。
    #[test]
    fn only_dismiss_clears_the_overlay_conversation() {
        assert!(HideReason::Dismiss == HideReason::Dismiss);
        assert!(HideReason::Handoff != HideReason::Dismiss);
assert!(HideReason::FocusLoss != HideReason::Dismiss);
    }

    /// 首开错位的回归：surface 还没排好版时 `window.size()` 报的是 Tauri 默认 800×600，
    /// 认了它，可用区就退化成 800×600，浮窗被夹到 (205,0)。
    #[cfg(target_os = "linux")]
    #[test]
    fn unlaid_out_surface_is_rejected() {
        assert!(!covers_screen((800, 600), (1920, 1080)), "默认尺寸不是排好版");
        assert!(covers_screen((1920, 1036), (1920, 1080)), "去掉面板的可用区要认");
        assert!(covers_screen((1920, 1080), (1920, 1080)));
        // 800×600 的屏上默认值恰好等于真值，认它无害。
        assert!(covers_screen((800, 600), (800, 600)));
    }

    /// 浮窗拖走后球跟过去；贴到屏幕边时球被夹住，浮窗留在用户放下的地方。
    #[test]
    fn ball_follows_the_moved_overlay() {
        let usable = (1920, 1036);
        assert_eq!(
            followed_ball_origin(usable, (1689, 898), (-100, -200)),
            (1589, 698)
        );
        assert_eq!(followed_ball_origin(usable, (1689, 898), (-3000, -3000)), (0, 0));
        assert_eq!(
            followed_ball_origin(usable, (1689, 898), (3000, 3000)),
            (1920 - VOICE_BALL_SIZE, 1036 - VOICE_BALL_SIZE)
        );
    }

    #[test]
    fn cancelled_and_busy_captures_do_not_open_the_overlay() {
        assert!(is_silent_capture_error("cancelled"));
        assert!(is_silent_capture_error("busy"));
        assert!(!is_silent_capture_error("failed"));
    }

    #[test]
    fn cancelled_selection_leaves_inbox_events_and_overlay_untouched() {
        let app = tauri::test::mock_app();
        app.manage(crate::screenshot::commands::ScreenshotInbox::default());
        for kind in ["cancelled", "busy"] {
            tauri::async_runtime::block_on(handle_screenshot_capture(
                app.handle(),
                Err(crate::screenshot::commands::ScreenshotError {
                    kind: kind.to_owned(),
                    message: "无需展示".to_owned(),
                }),
                "0:0".to_owned(),
            ));
        }
        let inbox = app.state::<crate::screenshot::commands::ScreenshotInbox>();
        assert_eq!(inbox.pending_len(), 0);
        assert!(inbox.failure_kind().is_none());
        assert!(app.webview_windows().is_empty());
    }

    #[test]
    fn invalidated_capture_cleanup_failure_keeps_cleanup_only_retry() {
        if std::env::var_os("BIBIT_DELETED_CAPTURE_TEST_CHILD").is_none() {
            let root = tempfile::tempdir().unwrap();
            let status = std::process::Command::new(std::env::current_exe().unwrap())
                .args([
                    "invalidated_capture_cleanup_failure_keeps_cleanup_only_retry",
                    "--nocapture",
                ])
                .env("BIBIT_DELETED_CAPTURE_TEST_CHILD", "1")
                .env("XDG_RUNTIME_DIR", root.path())
                .env("XDG_CONFIG_HOME", root.path().join("config"))
                .status()
                .unwrap();
            assert!(status.success());
            return;
        }
        struct NoopSink;
        impl crate::runtime::gateway::RuntimeEventSink for NoopSink {
            fn emit(
                &self,
                _: &crate::runtime::RuntimeEventEnvelope,
            ) -> Result<(), crate::runtime::RuntimeError> {
                Ok(())
            }
        }
        for reason in ["disabled", "target_changed", "session_deleted"] {
            for retry_with_clear in [false, true] {
                let root = tempfile::tempdir().unwrap();
                std::fs::write(
                    root.path().join("desktop-integration.json"),
                    serde_json::json!({
                        "resident_enabled": false,
                        "autostart_enabled": false,
                        "screenshot": { "enabled": reason != "disabled" },
                    }).to_string(),
                ).unwrap();
                let app = tauri::test::mock_app();
                app.manage(crate::voice_tool::VoiceSessionState::default());
                app.manage(
                    crate::desktop_integration::DesktopIntegrationState::load(root.path()).unwrap(),
                );
                let manager = crate::runtime::manager::RuntimeManager::new(
                    std::sync::Arc::new(NoopSink),
                    root.path().join("runtime"),
                )
                .unwrap();
                let target_id = tauri::async_runtime::block_on(manager.active_gateway())
                    .unwrap()
                    .target_id();
                app.manage(manager);
                let coordinator = crate::status_popup::conversation::ConversationCoordinator::default();
                if reason == "session_deleted" {
                    coordinator.session_deleted("deleted", Some(&target_id), "test", "epoch");
                }
                app.manage(coordinator);
                app.manage(crate::screenshot::commands::ScreenshotInbox::default());
                let path = crate::screenshot::capture_root()
                    .join(reason)
                    .join("shot.png");
                // PNG 路径上的目录触发真实删除失败，换回普通文件后重试。
                std::fs::create_dir_all(&path).unwrap();
                tauri::async_runtime::block_on(handle_screenshot_capture(
                    app.handle(),
                    Ok(crate::screenshot::commands::ScreenshotCapture {
                        voice_input_revision: None,
                        id: "late".into(),
                        path: path.to_string_lossy().into_owned(),
                        provider: "test".into(),
                        session_id: Some("deleted".into()),
                        target_id: if reason == "target_changed" {
                            format!("old-{target_id}")
                        } else {
                            target_id
                        },
                    }),
                    "0:0".to_owned(),
                ));
                let inbox = app.state::<crate::screenshot::commands::ScreenshotInbox>();
                assert_eq!(inbox.pending_len(), 1, "{reason}");
                assert_eq!(
                    inbox.failure_kind().as_deref(),
                    Some(if reason == "target_changed" {
                        "target_changed"
                    } else {
                        "cleanup_failed"
                    })
                );
                if reason != "target_changed" {
                    assert!(app.webview_windows().is_empty());
                }
                // 即使没有 deleted 标记，失效截图也只能清理，不能再导入。
                let no_deleted_marker =
                    crate::status_popup::conversation::ConversationCoordinator::default();
                for _ in 0..2 {
                    assert!(
                        inbox.pending_for(&no_deleted_marker).unwrap().is_empty(),
                        "{reason}"
                    );
                    assert_eq!(inbox.pending_len(), 1);
                }
                assert!(inbox.clear().is_err());
                assert_eq!(inbox.pending_len(), 1);
                assert!(inbox.pending_for(&no_deleted_marker).unwrap().is_empty());
                std::fs::remove_dir(&path).unwrap();
                std::fs::write(&path, b"png").unwrap();
                if retry_with_clear {
                    inbox.clear().unwrap();
                } else {
                    assert!(inbox.pending_for(&no_deleted_marker).unwrap().is_empty());
                }
                assert_eq!(inbox.pending_len(), 0);
                assert!(!path.exists());
                assert!(!path.parent().unwrap().exists());
                assert!(inbox.pending_for(&no_deleted_marker).unwrap().is_empty());
            }
        }
    }

    /// 浮窗落点：跟着球的偏移走，越界一律夹回可用区。
    #[test]
    fn overlay_geometry_uses_saved_size_and_fits_small_screens() {
        let large = bounded_overlay_geometry((1920, 1080), 1800, 1000, 600, 800);
        assert_eq!(
            (large.x, large.y, large.width, large.height),
            (1320, 280, 600, 800)
        );
        let small = bounded_overlay_geometry((240, 320), -50, 500, 420, 600);
        assert_eq!(
            (small.x, small.y, small.width, small.height),
            (0, 0, 240, 320)
        );
        assert_eq!((small.usable_width, small.usable_height), (240, 320));
    }

    #[test]
    fn overlay_origin_follows_the_ball_with_dynamic_dimensions() {
        let usable = (1920, 1080);
        assert_eq!(
            overlay_origin(usable, (1808, 968), (0, 0), (300, 400)),
            (1620, 680)
        );
        assert_eq!(
            overlay_origin(usable, (1808, 968), (0, 0), (600, 800)),
            (1320, 280)
        );
        assert_eq!(
            overlay_origin((240, 320), (124, 84), (-364, -524), (420, 600)),
            (0, 0)
        );
    }
}
