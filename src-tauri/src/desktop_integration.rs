use serde::{Deserialize, Serialize};
use std::{
    fs,
    path::{Path, PathBuf},
    process::Command,
    sync::Mutex,
    time::Duration,
};
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};

#[cfg(target_os = "linux")]
use std::{
    io::{Read, Write},
    os::unix::{
        fs::PermissionsExt,
        net::{UnixListener, UnixStream},
    },
    sync::atomic::{AtomicBool, Ordering},
};

const CONFIG_VERSION: u8 = 4;
const CONFIG_FILE: &str = "desktop-integration.json";
const AUTOSTART_FILE: &str = "BiBit.desktop";
const DEFAULT_GLOBAL_SHORTCUT: &str = "Super+B";
const DEFAULT_SCREENSHOT_SHORTCUT: &str = "Super+Shift+S";
const PRINT_KEY: &str = "Print";
const SHORTCUT_BLOCK_START: &str = "<!-- bibit-global-shortcut:start -->";
const SHORTCUT_BLOCK_END: &str = "<!-- bibit-global-shortcut:end -->";
const PRINT_BACKUP_START: &str = "<!-- bibit-print-backup:";
/// 全局快捷键拉起进程时携带的参数：直接开始一次语音录音。
const VOICE_LISTEN_ARG: &str = "--start-voice-listen";
/// 全局快捷键拉起进程时携带的参数：直接开始一次选区截图。
pub const SCREENSHOT_ARG: &str = "--screenshot-region";
#[cfg(target_os = "linux")]
const VOICE_LISTEN_SOCKET: &str = "bibit-voice-listen.sock";
#[cfg(target_os = "linux")]
static VOICE_LISTEN_LISTENER_STARTED: AtomicBool = AtomicBool::new(false);

pub const POPUP_MIN_WIDTH: i32 = 300;
pub const POPUP_MAX_WIDTH: i32 = 600;
pub const POPUP_MIN_HEIGHT: i32 = 400;
pub const POPUP_MAX_HEIGHT: i32 = 800;

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct PopupGeometryPreference {
    pub screen_index: usize,
    pub width: i32,
    pub height: i32,
    pub right_margin: i32,
    pub bottom_margin: i32,
}

impl Default for PopupGeometryPreference {
    fn default() -> Self {
        Self {
            screen_index: 0,
            width: 420,
            height: 600,
            right_margin: 16,
            bottom_margin: 8,
        }
    }
}

impl PopupGeometryPreference {
    fn validate(self) -> Result<Self, String> {
        if !(POPUP_MIN_WIDTH..=POPUP_MAX_WIDTH).contains(&self.width)
            || !(POPUP_MIN_HEIGHT..=POPUP_MAX_HEIGHT).contains(&self.height)
        {
            return Err(format!(
                "快速对话尺寸必须在 {POPUP_MIN_WIDTH}×{POPUP_MIN_HEIGHT} 到 {POPUP_MAX_WIDTH}×{POPUP_MAX_HEIGHT} 之间"
            ));
        }
        if self.right_margin < 0 || self.bottom_margin < 0 {
            return Err("快速对话位置不能为负数".to_owned());
        }
        Ok(self)
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(default, rename_all = "camelCase")]
pub struct VoiceBallPreference {
    pub screen_index: usize,
    pub right_margin: i32,
    pub bottom_margin: i32,
    pub visible: bool,
}

impl Default for VoiceBallPreference {
    fn default() -> Self {
        Self { screen_index: 0, right_margin: 16, bottom_margin: 16, visible: true }
    }
}

/// 浮窗相对悬浮球的偏移：球动，浮窗跟着动；球和浮窗不会同时显示，
/// 所以不需要同步事件——每次显示时按球的当前位置重算落点即可。
#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub struct VoiceOverlayPreference {
    pub offset_x: i32,
    pub offset_y: i32,
}

impl Default for VoiceOverlayPreference {
    fn default() -> Self {
        // 保留历史默认偏移，尺寸设置升级不迁移用户的位置。
        Self {
            offset_x: -(crate::voice_overlay::LEGACY_OVERLAY_WIDTH
                - crate::voice_overlay::VOICE_BALL_SIZE),
            offset_y: -(crate::voice_overlay::LEGACY_OVERLAY_HEIGHT
                - crate::voice_overlay::VOICE_BALL_SIZE),
        }
    }
}

/// 截图问 Bibit 的入口设置。快捷键只在驻留开着时生效：没常驻时按下去只会
/// 冷启动一个进程，不如让用户自己决定。
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ScreenshotPreference {
    pub enabled: bool,
    pub provider: String,
    pub shortcut: String,
    /// 额外接管 Print；默认关闭，避免抢走桌面已有的 Print 行为。
    pub prtsc_compat: bool,
    /// 首次隐私说明是否已确认。
    pub notice_seen: bool,
}

impl Default for ScreenshotPreference {
    fn default() -> Self {
        Self {
            enabled: true,
            provider: "auto".to_owned(),
            shortcut: DEFAULT_SCREENSHOT_SHORTCUT.to_owned(),
            prtsc_compat: false,
            notice_seen: false,
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(default)]
struct DesktopIntegrationConfig {
    version: u8,
    resident_enabled: bool,
    autostart_enabled: bool,
    global_shortcut: String,
    screenshot: ScreenshotPreference,
    popup_geometry: PopupGeometryPreference,
    voice_ball: VoiceBallPreference,
    voice_overlay: VoiceOverlayPreference,
}

impl Default for DesktopIntegrationConfig {
    fn default() -> Self {
        Self {
            version: CONFIG_VERSION,
            resident_enabled: true,
            autostart_enabled: true,
            global_shortcut: DEFAULT_GLOBAL_SHORTCUT.to_owned(),
            screenshot: ScreenshotPreference::default(),
            popup_geometry: PopupGeometryPreference::default(),
            voice_ball: VoiceBallPreference::default(),
            voice_overlay: VoiceOverlayPreference::default(),
        }
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScreenshotStatus {
    enabled: bool,
    shortcut: String,
    prtsc_compat: bool,
    shortcut_registered: bool,
    prtsc_registered: bool,
    notice_seen: bool,
    /// 当前会选中的截图后端（只读展示；可用 `BIBIT_SCREENSHOT_PROVIDER` 强制）。
    provider: Option<String>,
    provider_reason: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopIntegrationStatus {
    resident_enabled: bool,
    autostart_enabled: bool,
    autostart_registered: bool,
    global_shortcut: String,
    global_shortcut_registered: bool,
    screenshot: ScreenshotStatus,
    popup_geometry: PopupGeometryPreference,
}

pub struct DesktopIntegrationState {
    config_path: PathBuf,
    autostart_path: PathBuf,
    labwc_config_path: PathBuf,
    executable: PathBuf,
    runtime_profile: Option<String>,
    config: Mutex<DesktopIntegrationConfig>,
}

impl DesktopIntegrationState {
    pub fn screenshot_provider(&self) -> String {
        self.config.lock().map(|config| config.screenshot.provider.clone()).unwrap_or_else(|_| "auto".to_owned())
    }
    pub fn screenshot_enabled(&self) -> bool {
        self.config.lock().map(|config| config.screenshot.enabled).unwrap_or(false)
    }

    pub fn load(data_root: &Path) -> Result<Self, String> {
        let config_path = data_root.join(CONFIG_FILE);
        let mut config = match fs::read(&config_path) {
            Ok(bytes) => serde_json::from_slice(&bytes)
                .map_err(|error| format!("无法读取桌面集成设置：{error}"))?,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                DesktopIntegrationConfig::default()
            }
            Err(error) => return Err(format!("无法读取桌面集成设置：{error}")),
        };
        config.version = CONFIG_VERSION;
        config.popup_geometry = config.popup_geometry.validate().unwrap_or_default();

        let config_home = std::env::var_os("XDG_CONFIG_HOME")
            .map(PathBuf::from)
            .or_else(dirs::config_dir)
            .ok_or_else(|| "无法确定用户配置目录".to_owned())?;
        let state = Self {
            config_path,
            autostart_path: config_home.join("autostart").join(AUTOSTART_FILE),
            labwc_config_path: config_home.join("labwc").join("rc.xml"),
            executable: std::env::current_exe()
                .map_err(|error| format!("无法确定 Bibit 程序路径：{error}"))?,
            runtime_profile: std::env::var("BIBIT_RUNTIME_PROFILE").ok(),
            config: Mutex::new(config),
        };

        if let Err(error) = state.reconcile_autostart() {
            log::warn!("desktop.autostart_reconcile_failed error={error}");
            state.config.lock().map_err(lock_error)?.autostart_enabled = false;
            state.remove_autostart()?;
        }
        if let Err(error) = state.reconcile_shortcut() {
            log::warn!("desktop.global_shortcut_reconcile_failed error={error}");
        }
        state.save()?;
        Ok(state)
    }

    pub fn resident_enabled(&self) -> bool {
        self.config
            .lock()
            .map(|config| config.resident_enabled)
            .unwrap_or(false)
    }

    pub fn voice_ball(&self) -> VoiceBallPreference {
        self.config.lock().map(|config| config.voice_ball).unwrap_or_default()
    }

    pub fn overlay_preferences(
        &self,
    ) -> Result<
        (
            PopupGeometryPreference,
            VoiceBallPreference,
            VoiceOverlayPreference,
        ),
        String,
    > {
        let config = self.config.lock().map_err(lock_error)?;
        Ok((
            config.popup_geometry,
            config.voice_ball,
            config.voice_overlay,
        ))
    }

    pub fn persist_overlay_geometry(
        &self,
        width: i32,
        height: i32,
        ball: VoiceBallPreference,
        overlay: VoiceOverlayPreference,
    ) -> Result<PopupGeometryPreference, String> {
        let mut config = self.config.lock().map_err(lock_error)?;
        let mut next = config.clone();
        next.popup_geometry = PopupGeometryPreference {
            width,
            height,
            ..next.popup_geometry
        }
        .validate()?;
        next.voice_ball = ball;
        next.voice_overlay = overlay;
        self.write_config(&next)?;
        *config = next;
        Ok(config.popup_geometry)
    }

    pub fn update_voice_ball(
        &self,
        preference: VoiceBallPreference,
        persist: bool,
    ) -> Result<(), String> {
        let mut config = self.config.lock().map_err(lock_error)?;
        let mut next = config.clone();
        next.voice_ball = preference;
        if persist {
            self.write_config(&next)?;
        }
        *config = next;
        Ok(())
    }

    pub fn popup_geometry(&self) -> PopupGeometryPreference {
        self.config
            .lock()
            .map(|config| config.popup_geometry)
            .unwrap_or_default()
    }

    pub fn update_popup_size(&self, width: i32, height: i32) -> Result<(), String> {
        let current = self.popup_geometry();
        let next = PopupGeometryPreference {
            width,
            height,
            ..current
        }
        .validate()?;
        if next == current {
            return Ok(());
        }
        self.replace_popup_geometry(next).map(|_| ())
    }

    pub fn update_popup_position(
        &self,
        screen_index: usize,
        right_margin: i32,
        bottom_margin: i32,
    ) -> Result<(), String> {
        let current = self.popup_geometry();
        let next = PopupGeometryPreference {
            screen_index,
            right_margin: right_margin.max(0),
            bottom_margin: bottom_margin.max(0),
            ..current
        };
        if next == current {
            return Ok(());
        }
        self.replace_popup_geometry(next).map(|_| ())
    }

    fn replace_popup_geometry(
        &self,
        geometry: PopupGeometryPreference,
    ) -> Result<PopupGeometryPreference, String> {
        let geometry = geometry.validate()?;
        let mut config = self.config.lock().map_err(lock_error)?;
        let old = config.popup_geometry;
        let mut next = config.clone();
        next.popup_geometry = geometry;
        self.write_config(&next)?;
        *config = next;
        Ok(old)
    }

    fn status(&self) -> Result<DesktopIntegrationStatus, String> {
        let config = self.config.lock().map_err(lock_error)?.clone();
        let screenshot_key = parse_shortcut(&config.screenshot.shortcut)
            .map(|parsed| parsed.labwc_key)
            .unwrap_or_default();
        Ok(DesktopIntegrationStatus {
            resident_enabled: config.resident_enabled,
            autostart_enabled: config.autostart_enabled,
            autostart_registered: self.autostart_path.is_file(),
            global_shortcut: config.global_shortcut.clone(),
            global_shortcut_registered: self.shortcut_registered(
                &parse_shortcut(&config.global_shortcut)
                    .map(|parsed| parsed.labwc_key)
                    .unwrap_or_default(),
            ),
            screenshot: ScreenshotStatus {
                enabled: config.screenshot.enabled,
                shortcut: config.screenshot.shortcut.clone(),
                prtsc_compat: config.screenshot.prtsc_compat,
                shortcut_registered: self.shortcut_registered(&screenshot_key),
                prtsc_registered: self.shortcut_registered(PRINT_KEY),
                notice_seen: config.screenshot.notice_seen,
                provider: crate::screenshot::detected_provider(&config.screenshot.provider).map(str::to_owned),
                provider_reason: crate::screenshot::provider_reason(&config.screenshot.provider).to_owned(),
            },
            popup_geometry: config.popup_geometry,
        })
    }

    fn save(&self) -> Result<(), String> {
        let config = self.config.lock().map_err(lock_error)?;
        self.write_config(&config)
    }

    fn write_config(&self, config: &DesktopIntegrationConfig) -> Result<(), String> {
        let bytes = serde_json::to_vec_pretty(config)
            .map_err(|error| format!("无法保存桌面集成设置：{error}"))?;
        atomic_write(&self.config_path, &bytes)
            .map_err(|error| format!("无法保存桌面集成设置：{error}"))
    }

    fn reconcile_autostart(&self) -> Result<(), String> {
        let config = self.config.lock().map_err(lock_error)?;
        if config.resident_enabled && config.autostart_enabled {
            self.write_autostart()
        } else {
            self.remove_autostart()
        }
    }

    fn write_autostart(&self) -> Result<(), String> {
        let exec = desktop_exec(&self.executable, self.runtime_profile.as_deref());
        let entry = format!(
            "[Desktop Entry]\nType=Application\nName=BiBit\nComment=BiBit desktop assistant\nExec={exec} --background\nTerminal=false\nX-GNOME-Autostart-enabled=true\nOnlyShowIn=LXQt;\n"
        );
        atomic_write(&self.autostart_path, entry.as_bytes())
            .map_err(|error| format!("无法登记开机自启动：{error}"))
    }

    fn remove_autostart(&self) -> Result<(), String> {
        match fs::remove_file(&self.autostart_path) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(format!("无法撤销开机自启动：{error}")),
        }
    }

    fn reconcile_shortcut(&self) -> Result<(), String> {
        let config = self.config.lock().map_err(lock_error)?.clone();
        if managed_bindings(&config)?.is_empty() {
            self.remove_shortcut()
        } else {
            self.apply_shortcuts(&config)
        }
    }

    fn apply_shortcuts(&self, config: &DesktopIntegrationConfig) -> Result<(), String> {
        let bindings = managed_bindings(config)?;
        let original = fs::read(&self.labwc_config_path)
            .map_err(|error| format!("无法读取 labwc 快捷键配置：{error}"))?;
        let source = String::from_utf8(original.clone())
            .map_err(|error| format!("labwc 快捷键配置不是有效 UTF-8：{error}"))?;
        let mut unmanaged = remove_managed_shortcut(&source)?;
        if config.screenshot.enabled && config.screenshot.prtsc_compat {
            unmanaged = suspend_print_bindings(&unmanaged)?;
        }
        let existing = find_keybinds(&unmanaged);
        let bindings = filter_occupied_bindings(bindings, &existing)?;
        let updated = insert_managed_shortcut(
            &unmanaged,
            &bindings,
            &desktop_exec(&self.executable, self.runtime_profile.as_deref()),
        )?;
        self.write_and_reload_shortcut(&original, updated.as_bytes())
    }

    /// 退出时撤销受管快捷键并恢复原 Print 绑定；崩溃场景仍由下次启动的 reconcile 兜底。
    pub fn shutdown(&self) {
        if let Err(error) = self.remove_shortcut() {
            log::warn!("desktop.shortcut_restore_on_exit_failed error={error}");
        }
    }

    fn remove_shortcut(&self) -> Result<(), String> {
        let original = match fs::read(&self.labwc_config_path) {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(error) => return Err(format!("无法读取 labwc 快捷键配置：{error}")),
        };
        let source = String::from_utf8(original.clone())
            .map_err(|error| format!("labwc 快捷键配置不是有效 UTF-8：{error}"))?;
        let updated = remove_managed_shortcut(&source)?;
        self.write_and_reload_shortcut(&original, updated.as_bytes())
    }

    fn write_and_reload_shortcut(&self, original: &[u8], updated: &[u8]) -> Result<(), String> {
        if original == updated {
            return Ok(());
        }
        atomic_write(&self.labwc_config_path, updated)
            .map_err(|error| format!("无法写入 labwc 快捷键配置：{error}"))?;
        if let Err(error) = reload_labwc() {
            let rollback = atomic_write(&self.labwc_config_path, original)
                .map_err(|rollback| format!("{error}；恢复旧配置失败：{rollback}"))
                .and_then(|_| {
                    reload_labwc()
                        .map_err(|rollback| format!("{error}；恢复旧快捷键后重载失败：{rollback}"))
                });
            return Err(rollback.err().unwrap_or(error));
        }
        Ok(())
    }

    fn shortcut_registered(&self, labwc_key: &str) -> bool {
        fs::read_to_string(&self.labwc_config_path)
            .ok()
            .is_some_and(|source| {
                managed_shortcut_block(&source).is_ok_and(|block| {
                    block.is_some_and(|block| {
                        find_keybinds(block)
                            .iter()
                            .any(|key| key.eq_ignore_ascii_case(labwc_key))
                    })
                })
            })
    }

    fn update_config<F>(&self, mutate: F) -> Result<(), String>
    where
        F: FnOnce(&mut DesktopIntegrationConfig) -> Result<(), String>,
    {
        let old = self.config.lock().map_err(lock_error)?.clone();
        let mutated = {
            let mut config = self.config.lock().map_err(lock_error)?;
            mutate(&mut config)
        };
        if let Err(error) = mutated {
            *self.config.lock().map_err(lock_error)? = old;
            return Err(error);
        }
        if let Err(error) = self.reconcile_shortcut().and_then(|_| self.save()) {
            *self.config.lock().map_err(lock_error)? = old;
            let _ = self.reconcile_shortcut();
            return Err(error);
        }
        Ok(())
    }
}

#[tauri::command]
pub fn desktop_integration_status(
    state: tauri::State<'_, DesktopIntegrationState>,
) -> Result<DesktopIntegrationStatus, String> {
    state.status()
}

#[tauri::command]
pub fn desktop_integration_set_autostart(
    enabled: bool,
    state: tauri::State<'_, DesktopIntegrationState>,
) -> Result<DesktopIntegrationStatus, String> {
    let old = state.config.lock().map_err(lock_error)?.clone();
    if enabled && !old.resident_enabled {
        return Err("请先启用 Bibit 驻留".to_owned());
    }

    if enabled {
        state.write_autostart()?;
    } else {
        state.remove_autostart()?;
    }
    state.config.lock().map_err(lock_error)?.autostart_enabled = enabled;
    if let Err(error) = state.save() {
        *state.config.lock().map_err(lock_error)? = old;
        let _ = state.reconcile_autostart();
        return Err(error);
    }
    state.status()
}

#[tauri::command]
pub fn desktop_integration_set_resident(
    enabled: bool,
    app: AppHandle,
    state: tauri::State<'_, DesktopIntegrationState>,
) -> Result<DesktopIntegrationStatus, String> {
    let old = state.config.lock().map_err(lock_error)?.clone();
    {
        let mut config = state.config.lock().map_err(lock_error)?;
        config.resident_enabled = enabled;
        if !enabled {
            config.autostart_enabled = false;
        }
    }
    if let Err(error) = state
        .reconcile_shortcut()
        .and_then(|_| state.reconcile_autostart())
        .and_then(|_| state.save())
    {
        *state.config.lock().map_err(lock_error)? = old;
        let _ = state.reconcile_shortcut();
        let _ = state.reconcile_autostart();
        return Err(error);
    }

    let status = state.status()?;
    if enabled && !old.resident_enabled {
        crate::start_resident_components(&app);
    } else if !enabled && old.resident_enabled {
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(Duration::from_millis(300)).await;
            app.exit(0);
        });
    }
    Ok(status)
}

#[tauri::command]
pub fn desktop_integration_set_global_shortcut(
    shortcut: String,
    state: tauri::State<'_, DesktopIntegrationState>,
) -> Result<DesktopIntegrationStatus, String> {
    let shortcut = parse_shortcut(&shortcut)?.display;
    state.update_config(|config| {
        config.global_shortcut = shortcut;
        Ok(())
    })?;
    state.status()
}

#[tauri::command]
pub fn desktop_integration_set_screenshot(
    window: WebviewWindow,
    enabled: bool,
    shortcut: String,
    prtsc_compat: bool,
    app: AppHandle,
    state: tauri::State<'_, DesktopIntegrationState>,
) -> Result<DesktopIntegrationStatus, String> {
    ensure_main_window(window.label())?;
    let shortcut = parse_shortcut(&shortcut)?.display;
    state.update_config(|config| {
        config.screenshot.enabled = enabled;
        config.screenshot.shortcut = shortcut;
        config.screenshot.prtsc_compat = prtsc_compat;
        Ok(())
    })?;
    if !enabled {
        // 设置已落盘生效；残留草稿清不掉只记日志，不能把它当成设置失败让前端回滚。
        if let Err(error) = app.state::<crate::screenshot::commands::ScreenshotInbox>().clear() {
            log::error!("screenshot.inbox_clear_failed error={error}");
        }
    }
    app.emit("screenshot-settings-changed", serde_json::json!({ "enabled": enabled }))
        .map_err(|error| error.to_string())?;
    state.status()
}

/// 截图设置只信任主窗口；隐私说明在主窗口和语音浮窗都可能展示。
fn ensure_main_window(label: &str) -> Result<(), String> {
    if label == "main" {
        Ok(())
    } else {
        Err("截图隐私设置只能由主窗口修改".to_owned())
    }
}

fn ensure_screenshot_notice_window(label: &str) -> Result<(), String> {
    if matches!(label, "main" | "voice-overlay") {
        Ok(())
    } else {
        Err("截图隐私说明只能由主窗口或语音浮窗确认".to_owned())
    }
}

/// 首次隐私说明只弹一次；确认后写进配置，换设备或重置配置才会再出现。
#[tauri::command]
pub fn desktop_integration_ack_screenshot_notice(
    window: WebviewWindow,
    state: tauri::State<'_, DesktopIntegrationState>,
) -> Result<DesktopIntegrationStatus, String> {
    ensure_screenshot_notice_window(window.label())?;
    state.update_config(|config| {
        config.screenshot.notice_seen = true;
        Ok(())
    })?;
    state.status()
}

#[tauri::command]
pub fn desktop_integration_set_popup_geometry(
    screen_index: usize,
    width: i32,
    height: i32,
    right_margin: i32,
    bottom_margin: i32,
    app: AppHandle,
    state: tauri::State<'_, DesktopIntegrationState>,
) -> Result<DesktopIntegrationStatus, String> {
    let _guard = crate::voice_overlay::window_control_lock()
        .lock()
        .map_err(|_| "语音窗口控制器不可用".to_owned())?;
    let geometry = PopupGeometryPreference {
        screen_index,
        width,
        height,
        right_margin,
        bottom_margin,
    };
    let old = state.replace_popup_geometry(geometry)?;
    let controller = app.state::<crate::status_popup::StatusPopupController>();
    if let Err(error) = controller
        .apply_saved_geometry(&app)
        .and_then(|_| crate::voice_overlay::apply_saved_overlay_geometry(&app))
    {
        state
            .replace_popup_geometry(old)
            .map_err(|rollback| format!("{error}；恢复旧配置失败：{rollback}"))?;
        let _ = controller.apply_saved_geometry(&app);
        let _ = crate::voice_overlay::apply_saved_overlay_geometry(&app);
        return Err(error);
    }
    let _ = app.emit(
        "desktop-integration-geometry-changed",
        serde_json::json!({ "popupGeometry": state.popup_geometry() }),
    );
    state.status()
}

pub fn started_in_background() -> bool {
    std::env::args_os().any(|arg| arg == "--background")
}

/// 本次进程是否由全局快捷键拉起（冷启动路径）。
pub fn started_for_voice_listen() -> bool {
    std::env::args_os().any(|arg| arg == VOICE_LISTEN_ARG)
}

/// 本次进程是否由截图快捷键拉起（冷启动路径）。
pub fn started_for_screenshot() -> bool {
    std::env::args_os().any(|arg| arg == SCREENSHOT_ARG)
}

/// 二次实例转发的 `argv` 里是否带全局快捷键参数。
pub fn requests_voice_listen(args: &[String]) -> bool {
    args.iter().any(|arg| arg == VOICE_LISTEN_ARG)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum SingleInstanceAction {
    /// Background startup must never surface UI.
    Ignore,
    OpenMainWindow,
    /// 全局快捷键：打开语音浮窗并立即开始一次录音。
    StartVoiceListen,
    /// 全局快捷键：选区截图，成功后打开浮窗显示草稿。
    CaptureScreenshot,
}

/// 解析"二次实例启动"的命令行参数，决定应执行的单实例激活动作。
///
/// 入参是 single-instance 插件转发来的二次实例 `argv`，而非当前进程的启动参数，
/// 与 `started_in_background`/`started_for_voice_listen`（基于当前进程 `args_os`）用途不同。
pub(crate) fn single_instance_request(args: &[String]) -> SingleInstanceAction {
    // Background startup must never surface UI, even if extra flags are forwarded.
    if args.iter().any(|arg| arg == "--background") {
        return SingleInstanceAction::Ignore;
    }
    if args.iter().any(|arg| arg == SCREENSHOT_ARG) {
        return SingleInstanceAction::CaptureScreenshot;
    }
    if requests_voice_listen(args) {
        return SingleInstanceAction::StartVoiceListen;
    }
    SingleInstanceAction::OpenMainWindow
}

#[cfg(target_os = "linux")]
fn voice_listen_socket_path() -> Option<PathBuf> {
    std::env::var_os("XDG_RUNTIME_DIR")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .map(|root| root.join(VOICE_LISTEN_SOCKET))
}

#[cfg(target_os = "linux")]
fn send_shortcut_request(path: &Path, payload: &[u8]) -> bool {
    UnixStream::connect(path)
        .and_then(|mut stream| stream.write_all(payload))
        .is_ok()
}

#[cfg(target_os = "linux")]
pub fn forward_voice_listen_to_running_instance() -> bool {
    started_for_voice_listen()
        && voice_listen_socket_path().is_some_and(|path| send_shortcut_request(&path, b"listen\n"))
}

#[cfg(target_os = "linux")]
pub fn start_voice_listen_shortcut_listener(app: AppHandle) {
    if !crate::input_policy::VOICE_INPUT_ENABLED {
        return;
    }
    if VOICE_LISTEN_LISTENER_STARTED.swap(true, Ordering::AcqRel) {
        return;
    }
    let Some(path) = voice_listen_socket_path() else {
        VOICE_LISTEN_LISTENER_STARTED.store(false, Ordering::Release);
        log::warn!("voice_listen.ipc_unavailable reason=missing_xdg_runtime_dir");
        return;
    };
    // 探测只发 `probe`：别人已经在听时，这里不能顺手触发一次录音。
    if send_shortcut_request(&path, b"probe\n") {
        VOICE_LISTEN_LISTENER_STARTED.store(false, Ordering::Release);
        log::warn!("voice_listen.ipc_unavailable reason=listener_already_running");
        return;
    }
    if let Err(error) = fs::remove_file(&path) {
        if error.kind() != std::io::ErrorKind::NotFound {
            VOICE_LISTEN_LISTENER_STARTED.store(false, Ordering::Release);
            log::warn!("voice_listen.ipc_cleanup_failed error={error}");
            return;
        }
    }
    let listener = match UnixListener::bind(&path) {
        Ok(listener) => listener,
        Err(error) => {
            VOICE_LISTEN_LISTENER_STARTED.store(false, Ordering::Release);
            log::warn!("voice_listen.ipc_bind_failed error={error}");
            return;
        }
    };
    if let Err(error) = fs::set_permissions(&path, fs::Permissions::from_mode(0o600)) {
        log::warn!("voice_listen.ipc_permissions_failed error={error}");
    }
    std::thread::spawn(move || {
        log::info!("voice_listen.ipc_ready path={}", path.display());
        for connection in listener.incoming() {
            let Ok(mut stream) = connection else {
                break;
            };
            let mut request = [0_u8; 16];
            if stream
                .read(&mut request)
                .is_ok_and(|size| request[..size].starts_with(b"listen"))
            {
                if let Err(error) = crate::voice_overlay::open_for_voice_listen(&app) {
                    log::error!("voice_listen.ipc_activation_failed error={error}");
                }
            }
        }
        VOICE_LISTEN_LISTENER_STARTED.store(false, Ordering::Release);
        let _ = fs::remove_file(path);
    });
}

#[derive(Debug, PartialEq, Eq)]
struct ParsedShortcut {
    display: String,
    labwc_key: String,
}

fn parse_shortcut(value: &str) -> Result<ParsedShortcut, String> {
    let parts: Vec<_> = value
        .split('+')
        .map(str::trim)
        .filter(|part| !part.is_empty())
        .collect();
    if parts.len() < 2 {
        return Err("全局快捷键必须包含修饰键和一个按键".to_owned());
    }

    let mut modifiers = [false; 4];
    let mut key = None;
    for part in parts {
        let modifier = match part.to_ascii_lowercase().as_str() {
            "super" | "meta" | "win" => Some(0),
            "ctrl" | "control" => Some(1),
            "alt" => Some(2),
            "shift" => Some(3),
            _ => None,
        };
        if let Some(index) = modifier {
            if modifiers[index] {
                return Err(format!("快捷键包含重复修饰键：{part}"));
            }
            modifiers[index] = true;
        } else if key.replace(part).is_some() {
            return Err("全局快捷键只能包含一个普通按键".to_owned());
        }
    }
    let key = key.ok_or_else(|| "全局快捷键缺少普通按键".to_owned())?;
    let (display_key, labwc_key) = normalize_key(key)?;
    let names = ["Super", "Ctrl", "Alt", "Shift"];
    let codes = ["W", "C", "A", "S"];
    let mut display = Vec::new();
    let mut labwc = Vec::new();
    for index in 0..modifiers.len() {
        if modifiers[index] {
            display.push(names[index].to_owned());
            labwc.push(codes[index].to_owned());
        }
    }
    display.push(display_key);
    labwc.push(labwc_key);
    Ok(ParsedShortcut {
        display: display.join("+"),
        labwc_key: labwc.join("-"),
    })
}

fn normalize_key(key: &str) -> Result<(String, String), String> {
    if key.len() == 1 && key.as_bytes()[0].is_ascii_alphanumeric() {
        let upper = key.to_ascii_uppercase();
        return Ok((upper.clone(), upper.to_ascii_lowercase()));
    }
    let lower = key.to_ascii_lowercase();
    if let Some(number) = lower
        .strip_prefix('f')
        .and_then(|value| value.parse::<u8>().ok())
    {
        if (1..=12).contains(&number) {
            let name = format!("F{number}");
            return Ok((name.clone(), name));
        }
    }
    let normalized = match lower.as_str() {
        "space" => ("Space", "space"),
        "enter" | "return" => ("Enter", "Return"),
        "escape" | "esc" => ("Escape", "Escape"),
        "tab" => ("Tab", "Tab"),
        "left" => ("Left", "Left"),
        "right" => ("Right", "Right"),
        "up" => ("Up", "Up"),
        "down" => ("Down", "Down"),
        "home" => ("Home", "Home"),
        "end" => ("End", "End"),
        "pageup" => ("PageUp", "Page_Up"),
        "pagedown" => ("PageDown", "Page_Down"),
        "insert" => ("Insert", "Insert"),
        "delete" => ("Delete", "Delete"),
        "print" => ("Print", "Print"),
        _ => return Err(format!("不支持的快捷键按键：{key}")),
    };
    Ok((normalized.0.to_owned(), normalized.1.to_owned()))
}

fn managed_shortcut_block(source: &str) -> Result<Option<&str>, String> {
    let starts: Vec<_> = source.match_indices(SHORTCUT_BLOCK_START).collect();
    let ends: Vec<_> = source.match_indices(SHORTCUT_BLOCK_END).collect();
    match (starts.as_slice(), ends.as_slice()) {
        ([], []) => Ok(None),
        ([(start, _)], [(end, _)]) if start < end => {
            Ok(Some(&source[*start..*end + SHORTCUT_BLOCK_END.len()]))
        }
        _ => Err("labwc 配置中的 Bibit 快捷键标记不完整或重复".to_owned()),
    }
}

fn remove_managed_shortcut(source: &str) -> Result<String, String> {
    let Some(block) = managed_shortcut_block(source)? else {
        return restore_print_bindings(source);
    };
    let block_start = block.as_ptr() as usize - source.as_ptr() as usize;
    let line_start = source[..block_start]
        .rfind('\n')
        .map_or(0, |index| index + 1);
    let marker_end = block_start + block.len();
    let line_end = source[marker_end..]
        .find('\n')
        .map_or(source.len(), |index| marker_end + index + 1);
    let mut result = source.to_owned();
    result.replace_range(line_start..line_end, "");
    restore_print_bindings(&result)
}

// 原键位留在原位置的注释中，恢复时不覆盖期间其它配置变更。
fn suspend_print_bindings(source: &str) -> Result<String, String> {
    let mut result = String::new();
    let mut remaining = source;
    while let Some(start) = remaining.find('<') {
        result.push_str(&remaining[..start]);
        remaining = &remaining[start..];
        if remaining.starts_with("<!--") {
            let end = remaining.find("-->").ok_or("labwc 配置有未关闭的注释")? + 3;
            result.push_str(&remaining[..end]);
            remaining = &remaining[end..];
            continue;
        }
        if remaining.starts_with("<keybind") {
            let end = remaining.find('>').ok_or("labwc 配置有未关闭的键位")? + 1;
            if xml_attribute(&remaining[..end], "key").is_some_and(|key| key.eq_ignore_ascii_case(PRINT_KEY)) {
                let close = if remaining[..end].ends_with("/>") { end } else {
                    remaining.find("</keybind>").ok_or("Print 键位缺少关闭标签")? + "</keybind>".len()
                };
                let encoded: String = remaining[..close].as_bytes().iter().map(|byte| format!("{byte:02x}")).collect();
                result.push_str(&format!("{PRINT_BACKUP_START}{encoded} -->"));
                remaining = &remaining[close..];
                continue;
            }
        }
        result.push('<');
        remaining = &remaining[1..];
    }
    result.push_str(remaining);
    Ok(result)
}

fn restore_print_bindings(source: &str) -> Result<String, String> {
    let mut result = String::new();
    let mut remaining = source;
    while let Some(start) = remaining.find(PRINT_BACKUP_START) {
        result.push_str(&remaining[..start]);
        remaining = &remaining[start + PRINT_BACKUP_START.len()..];
        let end = remaining.find(" -->").ok_or("Print 快捷键备份不完整")?;
        let encoded = &remaining[..end];
        if encoded.len() % 2 != 0 || !encoded.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return Err("Print 快捷键备份已损坏".to_owned());
        }
        let bytes = (0..encoded.len()).step_by(2).map(|offset| u8::from_str_radix(&encoded[offset..offset + 2], 16).map_err(|_| "Print 快捷键备份已损坏".to_owned())).collect::<Result<Vec<_>, _>>()?;
        result.push_str(&String::from_utf8(bytes).map_err(|_| "Print 快捷键备份不是 UTF-8")?);
        remaining = &remaining[end + 4..];
    }
    result.push_str(remaining);
    Ok(result)
}

/// 当前该占用的全局快捷键：`(展示名, labwc 键位, 启动参数)`。
///
/// 语音与截图各一条，Print 只作为截图的兼容别名。没驻留就一条都不写：
/// 进程不在时按快捷键只能冷启动，行为与"打开应用"没区别。
fn managed_bindings(
    config: &DesktopIntegrationConfig,
) -> Result<Vec<(String, String, String)>, String> {
    let mut bindings = Vec::new();
    if !config.resident_enabled {
        return Ok(bindings);
    }
    if config.screenshot.enabled {
        let screenshot = parse_shortcut(&config.screenshot.shortcut)?;
        bindings.push((
            screenshot.display,
            screenshot.labwc_key,
            SCREENSHOT_ARG.to_owned(),
        ));
        if config.screenshot.prtsc_compat {
            bindings.push((PRINT_KEY.to_owned(), PRINT_KEY.to_owned(), SCREENSHOT_ARG.to_owned()));
        }
    }
    Ok(bindings)
}

/// 外部占用的截图键只跳过该截图绑定，不能连带阻止语音快捷键注册。
fn filter_occupied_bindings(
    bindings: Vec<(String, String, String)>,
    existing: &[String],
) -> Result<Vec<(String, String, String)>, String> {
    let mut accepted = Vec::new();
    for (display, labwc_key, arg) in bindings {
        if existing.iter().any(|key| key.eq_ignore_ascii_case(&labwc_key)) {
            if arg == VOICE_LISTEN_ARG {
                return Err(format!("快捷键 {display} 已被系统占用"));
            }
            log::warn!("shortcut.occupied screenshot={display} key={labwc_key}");
            continue;
        }
        accepted.push((display, labwc_key, arg));
    }
    Ok(accepted)
}

fn insert_managed_shortcut(
    source: &str,
    bindings: &[(String, String, String)],
    exec: &str,
) -> Result<String, String> {
    let closing_tag = source
        .rfind("</keyboard>")
        .ok_or_else(|| "labwc 配置缺少 </keyboard>".to_owned())?;
    let insert_at = source[..closing_tag]
        .rfind('\n')
        .map_or(closing_tag, |index| index + 1);
    let mut block = format!("    {SHORTCUT_BLOCK_START}\n");
    for (_, labwc_key, arg) in bindings {
        let command = xml_attribute_value(&format!("{exec} {arg}"));
        block.push_str(&format!(
            "    <keybind key=\"{labwc_key}\">\n      <action name=\"Execute\" command=\"{command}\" />\n    </keybind>\n"
        ));
    }
    block.push_str(&format!("    {SHORTCUT_BLOCK_END}\n"));
    let mut updated = source.to_owned();
    updated.insert_str(insert_at, &block);
    Ok(updated)
}

fn find_keybinds(source: &str) -> Vec<String> {
    let without_comments = strip_xml_comments(source);
    let mut keys = Vec::new();
    let mut remaining = without_comments.as_str();
    while let Some(start) = remaining.find("<keybind") {
        remaining = &remaining[start + "<keybind".len()..];
        let Some(end) = remaining.find('>') else {
            break;
        };
        let tag = &remaining[..end];
        if let Some(value) = xml_attribute(tag, "key") {
            keys.push(value.to_owned());
        }
        remaining = &remaining[end + 1..];
    }
    keys
}

fn strip_xml_comments(source: &str) -> String {
    let mut result = String::new();
    let mut remaining = source;
    while let Some(start) = remaining.find("<!--") {
        result.push_str(&remaining[..start]);
        let Some(end) = remaining[start + 4..].find("-->") else {
            return result;
        };
        remaining = &remaining[start + 4 + end + 3..];
    }
    result.push_str(remaining);
    result
}

fn xml_attribute<'a>(tag: &'a str, name: &str) -> Option<&'a str> {
    let start = tag.find(&format!("{name}="))? + name.len() + 1;
    let quote = tag.as_bytes().get(start).copied()?;
    if quote != b'\'' && quote != b'"' {
        return None;
    }
    let value = &tag[start + 1..];
    let end = value.as_bytes().iter().position(|byte| *byte == quote)?;
    Some(&value[..end])
}

fn xml_attribute_value(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('"', "&quot;")
}

fn reload_labwc() -> Result<(), String> {
    let output = Command::new("labwc")
        .arg("-r")
        .output()
        .map_err(|error| format!("无法重载 labwc 快捷键：{error}"))?;
    if output.status.success() {
        return Ok(());
    }
    let detail = String::from_utf8_lossy(&output.stderr).trim().to_owned();
    Err(if detail.is_empty() {
        format!("labwc 快捷键重载失败：{}", output.status)
    } else {
        format!("labwc 快捷键重载失败：{detail}")
    })
}

fn desktop_exec(executable: &Path, runtime_profile: Option<&str>) -> String {
    let executable = quote_desktop_arg(&executable.to_string_lossy());
    match runtime_profile {
        Some(profile) => format!(
            "env BIBIT_RUNTIME_PROFILE={} {executable}",
            quote_desktop_arg(profile)
        ),
        None => executable,
    }
}

fn quote_desktop_arg(value: &str) -> String {
    format!(
        "\"{}\"",
        value
            .replace('\\', "\\\\")
            .replace('"', "\\\"")
            .replace('`', "\\`")
            .replace('$', "\\$")
            .replace('%', "%%")
    )
}

fn atomic_write(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let parent = path
        .parent()
        .ok_or_else(|| std::io::Error::other("目标文件缺少父目录"))?;
    fs::create_dir_all(parent)?;
    let temporary = path.with_extension("tmp");
    fs::write(&temporary, bytes)?;
    fs::rename(temporary, path)
}

fn lock_error<T>(_: std::sync::PoisonError<T>) -> String {
    "桌面集成状态锁已损坏".to_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn geometry_test_state(root: &Path) -> DesktopIntegrationState {
        DesktopIntegrationState {
            config_path: root.join(CONFIG_FILE),
            autostart_path: root.join(AUTOSTART_FILE),
            labwc_config_path: root.join("rc.xml"),
            executable: PathBuf::from("/opt/bibit/bin/bibit-gui"),
            runtime_profile: None,
            config: Mutex::new(DesktopIntegrationConfig::default()),
        }
    }

    #[test]
    fn overlay_geometry_persists_size_ball_and_offset_together() {
        let root = tempfile::tempdir().unwrap();
        let state = geometry_test_state(root.path());
        let ball = VoiceBallPreference {
            right_margin: 190,
            bottom_margin: 210,
            ..VoiceBallPreference::default()
        };
        let overlay = VoiceOverlayPreference {
            offset_x: -200,
            offset_y: -350,
        };
        let popup = state
            .persist_overlay_geometry(600, 800, ball, overlay)
            .unwrap();
        assert_eq!((popup.width, popup.height), (600, 800));
        assert_eq!(state.overlay_preferences().unwrap(), (popup, ball, overlay));
        let saved: DesktopIntegrationConfig =
            serde_json::from_slice(&fs::read(&state.config_path).unwrap()).unwrap();
        assert_eq!(
            (saved.popup_geometry, saved.voice_ball, saved.voice_overlay),
            (popup, ball, overlay)
        );
        assert_eq!(saved.global_shortcut, DEFAULT_GLOBAL_SHORTCUT);
        assert!(saved.resident_enabled);
    }

    #[test]
    fn overlay_geometry_save_failure_preserves_all_memory_and_file_fields() {
        let root = tempfile::tempdir().unwrap();
        let state = geometry_test_state(root.path());
        state.save().unwrap();
        let old = state.overlay_preferences().unwrap();
        let bytes = fs::read(&state.config_path).unwrap();
        fs::create_dir(state.config_path.with_extension("tmp")).unwrap();
        assert!(state
            .persist_overlay_geometry(
                500,
                700,
                VoiceBallPreference {
                    right_margin: 100,
                    bottom_margin: 200,
                    ..old.1
                },
                VoiceOverlayPreference {
                    offset_x: -100,
                    offset_y: -200
                }
            )
            .is_err());
        assert_eq!(state.overlay_preferences().unwrap(), old);
        assert_eq!(fs::read(&state.config_path).unwrap(), bytes);
        assert!(state
            .replace_popup_geometry(PopupGeometryPreference {
                width: 500,
                ..old.0
            })
            .is_err());
        assert_eq!(state.overlay_preferences().unwrap(), old);
        assert_eq!(fs::read(&state.config_path).unwrap(), bytes);
    }

    #[test]
    fn voice_ball_live_position_survives_failed_save() {
        let root = tempfile::tempdir().unwrap();
        let state = geometry_test_state(root.path());
        state.save().unwrap();
        let bytes = fs::read(&state.config_path).unwrap();
        let moved = VoiceBallPreference {
            right_margin: 277,
            bottom_margin: 398,
            ..state.voice_ball()
        };
        state.update_voice_ball(moved, false).unwrap();
        fs::create_dir(state.config_path.with_extension("tmp")).unwrap();
        assert!(state.update_voice_ball(moved, true).is_err());
        assert_eq!(state.voice_ball(), moved);
        assert_eq!(fs::read(&state.config_path).unwrap(), bytes);
    }

    #[test]
    fn defaults_enable_resident_and_autostart() {
        let config = DesktopIntegrationConfig::default();
        assert!(config.voice_ball.visible);
        assert_eq!((config.voice_ball.right_margin, config.voice_ball.bottom_margin), (16, 16));
        let old: DesktopIntegrationConfig = serde_json::from_str("{}").unwrap();
        assert!(old.voice_ball.visible);
        assert!(config.resident_enabled);
        assert!(config.autostart_enabled);
        assert_eq!(config.popup_geometry, PopupGeometryPreference::default());
    }

    #[test]
    fn desktop_exec_preserves_profile_and_escapes_fields() {
        let exec = desktop_exec(Path::new("/opt/Bi Bit/bibit-gui"), Some("bianbu"));
        assert_eq!(
            exec,
            "env BIBIT_RUNTIME_PROFILE=\"bianbu\" \"/opt/Bi Bit/bibit-gui\""
        );
        assert_eq!(quote_desktop_arg("a%b$c"), "\"a%%b\\$c\"");
    }

    #[test]
    fn atomic_write_replaces_existing_content() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("nested/settings.json");
        atomic_write(&path, b"first").unwrap();
        atomic_write(&path, b"second").unwrap();
        assert_eq!(fs::read(path).unwrap(), b"second");
    }

    #[test]
    fn autostart_registration_matches_saved_defaults() {
        let root = tempfile::tempdir().unwrap();
        let state = DesktopIntegrationState {
            config_path: root.path().join(CONFIG_FILE),
            autostart_path: root.path().join("autostart").join(AUTOSTART_FILE),
            labwc_config_path: root.path().join("labwc/rc.xml"),
            executable: PathBuf::from("/opt/bibit/bin/bibit-gui"),
            runtime_profile: Some("bianbu".to_owned()),
            config: Mutex::new(DesktopIntegrationConfig::default()),
        };

        state.reconcile_autostart().unwrap();
        state.save().unwrap();
        let status = state.status().unwrap();
        assert!(status.resident_enabled);
        assert!(status.autostart_enabled);
        assert!(status.autostart_registered);
        assert!(fs::read_to_string(state.autostart_path)
            .unwrap()
            .contains("BIBIT_RUNTIME_PROFILE=\"bianbu\""));
    }

    #[test]
    fn screenshot_privacy_commands_only_accept_trusted_windows() {
        assert!(ensure_main_window("main").is_ok());
        for label in ["voice-overlay", "status-popup", "voice-ball"] {
            assert!(ensure_main_window(label).is_err());
        }
        for label in ["main", "voice-overlay"] {
            assert!(ensure_screenshot_notice_window(label).is_ok());
        }
        for label in ["status-popup", "voice-ball"] {
            assert!(ensure_screenshot_notice_window(label).is_err());
        }
    }

    #[test]
    fn shutdown_is_idempotent_without_labwc_config() {
        let root = tempfile::tempdir().unwrap();
        let state = DesktopIntegrationState {
            config_path: root.path().join(CONFIG_FILE),
            autostart_path: root.path().join("autostart").join(AUTOSTART_FILE),
            labwc_config_path: root.path().join("labwc/rc.xml"),
            executable: PathBuf::from("/opt/bibit/bin/bibit-gui"),
            runtime_profile: None,
            config: Mutex::new(DesktopIntegrationConfig::default()),
        };
        state.shutdown();
        state.shutdown();
    }

    #[test]
    fn shortcut_parser_normalizes_supported_combinations() {
        assert_eq!(
            parse_shortcut(" shift + win + b ").unwrap(),
            ParsedShortcut {
                display: "Super+Shift+B".to_owned(),
                labwc_key: "W-S-b".to_owned(),
            }
        );
        assert_eq!(parse_shortcut("Ctrl+Alt+F4").unwrap().labwc_key, "C-A-F4");
        assert!(parse_shortcut("B").is_err());
        assert!(parse_shortcut("Super+B+C").is_err());
        assert!(parse_shortcut("Super+WheelUp").is_err());
    }

    #[test]
    fn managed_shortcut_replaces_only_bibit_block() {
        let source = "<labwc_config>\n  <keyboard>\n    <keybind key=\"W-p\"><action name=\"Execute\"/></keybind>\n  </keyboard>\n</labwc_config>\n";
        let bindings = vec![("Super+B".to_owned(), "W-b".to_owned(), VOICE_LISTEN_ARG.to_owned())];
        let with_bibit = insert_managed_shortcut(source, &bindings, "\"/opt/BiBit\"").unwrap();
        assert!(with_bibit.contains(SHORTCUT_BLOCK_START));
        assert!(with_bibit.contains("<keybind key=\"W-b\">"));
        assert!(with_bibit.contains(&format!(
            "<action name=\"Execute\" command=\"&quot;/opt/BiBit&quot; {VOICE_LISTEN_ARG}\" />"
        )));
        assert_eq!(find_keybinds(&with_bibit), vec!["W-p", "W-b"]);
        assert_eq!(remove_managed_shortcut(&with_bibit).unwrap(), source);
    }

    #[test]
    fn screenshot_and_print_share_the_managed_block() {
        let source = "<labwc_config>\n  <keyboard>\n  </keyboard>\n</labwc_config>\n";
        let bindings = vec![
            ("Super+B".to_owned(), "W-b".to_owned(), VOICE_LISTEN_ARG.to_owned()),
            ("Super+Shift+S".to_owned(), "W-S-s".to_owned(), SCREENSHOT_ARG.to_owned()),
            (PRINT_KEY.to_owned(), PRINT_KEY.to_owned(), SCREENSHOT_ARG.to_owned()),
        ];
        let with_bibit = insert_managed_shortcut(source, &bindings, "\"/opt/BiBit\"").unwrap();
        assert_eq!(find_keybinds(&with_bibit), vec!["W-b", "W-S-s", "Print"]);
        assert!(with_bibit.contains(&format!(
            "<action name=\"Execute\" command=\"&quot;/opt/BiBit&quot; {SCREENSHOT_ARG}\" />"
        )));
        assert_eq!(remove_managed_shortcut(&with_bibit).unwrap(), source);
    }

    #[test]
    fn print_takeover_restores_exact_binding_and_preserves_new_edits() {
        let source = "<keyboard>\n  <!-- <keybind key='Print'/> -->\n  <keybind key='Print'><action name='Execute'><command>截图 --region</command></action></keybind>\n  <keybind key=\"print\"/>\n</keyboard>\n";
        let suspended = suspend_print_bindings(source).unwrap();
        assert_eq!(find_keybinds(&suspended), Vec::<String>::new());
        let changed = suspended.replace("</keyboard>", "  <keybind key='W-x'/>\n</keyboard>");
        assert_eq!(restore_print_bindings(&changed).unwrap(), source.replace("</keyboard>", "  <keybind key='W-x'/>\n</keyboard>"));
        assert_eq!(restore_print_bindings(&suspended).unwrap(), source);
        assert!(restore_print_bindings("<!-- bibit-print-backup:xyz -->").is_err());
    }

    #[test]
    fn screenshot_apply_and_remove_restores_exact_print_binding() {
        let source = "<keyboard>\n  <keybind key='Print'><action name='Execute'><command>spectacle</command></action></keybind>\n  <keybind key='W-x'/>\n</keyboard>\n";
        let mut config = DesktopIntegrationConfig::default();
        config.screenshot.prtsc_compat = true;
        let bindings = managed_bindings(&config).unwrap();
        let suspended = suspend_print_bindings(source).unwrap();
        let managed = insert_managed_shortcut(&suspended, &bindings, "\"/opt/BiBit\"").unwrap();
        assert!(managed.contains(SHORTCUT_BLOCK_START));
        assert_eq!(remove_managed_shortcut(&managed).unwrap(), source);
    }

    #[test]
    fn occupied_screenshot_binding_does_not_block_voice_binding() {
        let bindings = vec![
            ("Super+B".to_owned(), "W-b".to_owned(), VOICE_LISTEN_ARG.to_owned()),
            ("Super+Shift+S".to_owned(), "W-S-s".to_owned(), SCREENSHOT_ARG.to_owned()),
            (PRINT_KEY.to_owned(), PRINT_KEY.to_owned(), SCREENSHOT_ARG.to_owned()),
        ];
        let accepted = filter_occupied_bindings(bindings.clone(), &["W-S-s".to_owned(), "Print".to_owned()]).unwrap();
        assert_eq!(accepted, vec![bindings[0].clone()]);
        assert!(filter_occupied_bindings(bindings, &["W-b".to_owned()]).is_err());
    }

    #[test]
    fn keyboard_only_screenshot_can_reuse_the_retired_voice_shortcut() {
        let mut config = DesktopIntegrationConfig::default();
        config.screenshot.shortcut = config.global_shortcut.clone();
        let bindings = managed_bindings(&config).unwrap();
        assert_eq!(bindings.len(), 1);
        assert_eq!(bindings[0].2, SCREENSHOT_ARG);
        config.global_shortcut = "invalid legacy voice preference".to_owned();
        assert_eq!(managed_bindings(&config).unwrap(), bindings);
    }

    #[test]
    fn managed_bindings_follow_resident_and_screenshot_switches() {
        let mut config = DesktopIntegrationConfig::default();
        assert_eq!(
            managed_bindings(&config)
                .unwrap()
                .iter()
                .map(|(_, key, argument)| (key.as_str(), argument.as_str()))
                .collect::<Vec<_>>(),
            vec![("W-S-s", "--screenshot-region")]
        );
        config.screenshot.prtsc_compat = true;
        assert_eq!(
            managed_bindings(&config).unwrap().iter()
                .map(|(_, key, argument)| (key.as_str(), argument.as_str()))
                .collect::<Vec<_>>(),
            vec![("W-S-s", "--screenshot-region"), ("Print", "--screenshot-region")]
        );
        config.screenshot.enabled = false;
        assert_eq!(
            managed_bindings(&config)
                .unwrap()
                .iter()
                .map(|(_, key, argument)| (key.as_str(), argument.as_str()))
                .collect::<Vec<_>>(),
            Vec::<(&str, &str)>::new()
        );
        config.resident_enabled = false;
        assert!(managed_bindings(&config).unwrap().is_empty());
    }

    #[test]
    fn conflict_scan_ignores_comments_and_managed_binding() {
        let source = format!(
            "<keyboard>\n<!-- <keybind key=\"W-b\"/> -->\n{SHORTCUT_BLOCK_START}\n<keybind key='W-b'/>\n{SHORTCUT_BLOCK_END}\n<keybind key=\"W-p\"/>\n</keyboard>"
        );
        let unmanaged = remove_managed_shortcut(&source).unwrap();
        assert_eq!(find_keybinds(&unmanaged), vec!["W-p"]);
    }

    #[test]
    fn voice_listen_argument_is_detected_without_matching_other_flags() {
        assert!(requests_voice_listen(&[
            "/opt/bibit-gui".to_owned(),
            VOICE_LISTEN_ARG.to_owned(),
        ]));
        assert!(!requests_voice_listen(&[
            "/opt/bibit-gui".to_owned(),
            "--background".to_owned(),
        ]));
    }

    #[test]
    fn secondary_instance_requests_follow_launch_mode() {
        let executable = "/opt/bibit-gui".to_owned();
        assert_eq!(
            single_instance_request(std::slice::from_ref(&executable)),
            SingleInstanceAction::OpenMainWindow
        );
        assert_eq!(
            single_instance_request(&[executable.clone(), "--background".to_owned()]),
            SingleInstanceAction::Ignore
        );
        assert_eq!(
            single_instance_request(&[
                executable.clone(),
                "--background".to_owned(),
                VOICE_LISTEN_ARG.to_owned()
            ]),
            SingleInstanceAction::Ignore
        );
        assert_eq!(
            single_instance_request(&[executable.clone(), VOICE_LISTEN_ARG.to_owned()]),
            SingleInstanceAction::StartVoiceListen
        );
        assert_eq!(
            single_instance_request(&[executable.clone(), SCREENSHOT_ARG.to_owned()]),
            SingleInstanceAction::CaptureScreenshot
        );
        assert_eq!(
            single_instance_request(&[
                executable.clone(),
                "--background".to_owned(),
                SCREENSHOT_ARG.to_owned()
            ]),
            SingleInstanceAction::Ignore
        );
        // 未知 flag 时回退为打开主窗口。
        assert_eq!(
            single_instance_request(&[executable, "--unexpected".to_owned()]),
            SingleInstanceAction::OpenMainWindow
        );
    }

    #[test]
    fn popup_geometry_rejects_values_outside_product_bounds() {
        let default = PopupGeometryPreference::default();
        assert!(PopupGeometryPreference {
            width: 299,
            ..default
        }
        .validate()
        .is_err());
        assert!(PopupGeometryPreference {
            height: 801,
            ..default
        }
        .validate()
        .is_err());
        assert!(PopupGeometryPreference {
            right_margin: -1,
            ..default
        }
        .validate()
        .is_err());
        assert!(PopupGeometryPreference {
            width: 600,
            height: 800,
            ..default
        }
        .validate()
        .is_ok());
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn shortcut_request_distinguishes_listen_from_probe() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join(VOICE_LISTEN_SOCKET);
        let listener = UnixListener::bind(&path).unwrap();
        let receiver = std::thread::spawn(move || {
            let mut payloads = Vec::new();
            for _ in 0..2 {
                let (mut stream, _) = listener.accept().unwrap();
                let mut request = String::new();
                stream.read_to_string(&mut request).unwrap();
                payloads.push(request);
            }
            payloads
        });
        assert!(send_shortcut_request(&path, b"probe\n"));
        assert!(send_shortcut_request(&path, b"listen\n"));
        assert_eq!(receiver.join().unwrap(), vec!["probe\n", "listen\n"]);
    }
}
