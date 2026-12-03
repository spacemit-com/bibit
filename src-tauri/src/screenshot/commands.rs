//! 前端入口：只返回结果或结构化错误，不暴露后端细节。

use std::path::PathBuf;

use crate::runtime::{contract::RuntimeCapabilities, manager::RuntimeManager};
use serde::Serialize;
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Manager, State, WebviewWindow};

use super::{capture_region, capture_root, is_screenshot_path, CaptureError};

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScreenshotCapture {
    pub id: String,
    pub path: String,
    pub provider: String,
    pub session_id: Option<String>,
    pub target_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub voice_input_revision: Option<String>,
}

/// 截图入口只接受主窗口与语音浮窗；其余 webview 不得截屏或删草稿。
fn ensure_screenshot_window(label: &str) -> Result<(), String> {
    if matches!(label, "main" | "voice-overlay") {
        Ok(())
    } else {
        Err("截图只能由主窗口或语音浮窗触发".to_owned())
    }
}

/// 截图收件箱只允许语音浮窗读取与确认。
fn ensure_voice_overlay_window(label: &str) -> Result<(), String> {
    if label == "voice-overlay" {
        Ok(())
    } else {
        Err("截图快捷键只能由浮窗接收".to_owned())
    }
}

/// 事件只负责唤醒；监听晚于截图完成时仍可读取，前端入草稿后才确认。
#[derive(Default)]
pub struct ScreenshotInbox {
    pending: Mutex<Vec<PendingScreenshot>>,
    error: Mutex<Option<ScreenshotError>>,
}

struct PendingScreenshot {
    capture: ScreenshotCapture,
    cleanup_only: bool,
}

impl ScreenshotInbox {
    pub(crate) fn pending_for(
        &self,
        coordinator: &crate::status_popup::conversation::ConversationCoordinator,
    ) -> Result<Vec<ScreenshotCapture>, String> {
        let mut pending = self
            .pending
            .lock()
            .map_err(|_| "截图收件箱不可用".to_owned())?;
        let mut failures = Vec::new();
        pending.retain_mut(|entry| {
            let capture = &entry.capture;
            entry.cleanup_only |= capture.session_id.as_deref().is_some_and(|session| {
                coordinator.session_is_deleted(session, Some(&capture.target_id))
            });
            if !entry.cleanup_only {
                return true;
            }
            match discard_captures(vec![capture.path.clone()]) {
                Ok(()) => false,
                Err(error) => {
                    failures.push(error);
                    true
                }
            }
        });
        let available = pending.iter()
            .filter(|entry| !entry.cleanup_only)
            .map(|entry| entry.capture.clone())
            .collect();
        drop(pending);
        if !failures.is_empty() {
            self.fail(ScreenshotError {
                kind: "cleanup_failed".to_owned(),
                message: format!("已失效的截图清理失败：{}", failures.join("; ")),
            });
        }
        Ok(available)
    }

    /// 把一张已完成的截图放入待导入队列；前端确认（ACK）前会重复返回。
    pub fn push(&self, capture: ScreenshotCapture) -> Result<(), String> {
        self.pending
            .lock()
            .map_err(|_| "截图收件箱不可用".to_owned())?
            .push(PendingScreenshot { capture, cleanup_only: false });
        Ok(())
    }

    /// 失效截图只保留删除重试引用，不能再进入导入或 ACK 流程。
    pub(crate) fn push_cleanup_only(&self, capture: ScreenshotCapture) -> Result<(), String> {
        let mut pending = self.pending
            .lock()
            .map_err(|_| "截图收件箱不可用".to_owned())?;
        if let Some(entry) = pending.iter_mut().find(|entry| entry.capture.path == capture.path) {
            entry.cleanup_only = true;
        } else {
            pending.push(PendingScreenshot { capture, cleanup_only: true });
        }
        Ok(())
    }

    pub(crate) fn discard_capture(&self, capture: ScreenshotCapture) -> Result<(), String> {
        match discard_captures(vec![capture.path.clone()]) {
            Ok(()) => Ok(()),
            Err(error) => {
                self.push_cleanup_only(capture)?;
                Err(error)
            }
        }
    }

    fn discard_paths(&self, paths: Vec<String>) -> Result<(), String> {
        let failures: Vec<_> = paths.into_iter().filter_map(|path| {
            if is_screenshot_path(std::path::Path::new(&path)) {
                // 前端路径先通过原有边界校验，失败时仅保留删除引用，永不导入。
                self.discard_capture(ScreenshotCapture {
                    id: uuid::Uuid::new_v4().to_string(), path, provider: String::new(),
                    session_id: None, target_id: String::new(),
                    voice_input_revision: None,
                }).err()
            } else {
                discard_captures(vec![path]).err()
            }
        }).collect();
        if failures.is_empty() { Ok(()) } else { Err(failures.join("; ")) }
    }

    fn ack(&self, ids: &[String]) -> Result<(), String> {
        self.pending
            .lock()
            .map_err(|_| "截图收件箱不可用".to_owned())?
            .retain(|entry| entry.cleanup_only || !ids.contains(&entry.capture.id));
        Ok(())
    }

    /// 记录一次截图失败，供前端在下一次 `screenshot_failure` 时读取。
    pub fn fail(&self, error: ScreenshotError) {
        if let Ok(mut current) = self.error.lock() {
            *current = Some(error);
        }
    }

    /// 删除所有未确认截图；单张失败会保留该项并汇总返回错误。
    pub fn clear(&self) -> Result<(), String> {
        let mut pending = self
            .pending
            .lock()
            .map_err(|_| "截图收件箱不可用".to_owned())?;
        let mut failures = Vec::new();
        let mut remaining = Vec::new();
        for mut entry in pending.drain(..) {
            entry.cleanup_only = true;
            let capture = &entry.capture;
            if let Err(error) = discard_captures(vec![capture.path.clone()]) {
                failures.push(error);
                remaining.push(entry);
            }
        }
        *pending = remaining;
        drop(pending);
        if failures.is_empty() {
            *self
                .error
                .lock()
                .map_err(|_| "截图收件箱不可用".to_owned())? = None;
            Ok(())
        } else {
            Err(failures.join("; "))
        }
    }
}

#[cfg(test)]
impl ScreenshotInbox {
    pub(crate) fn pending_len(&self) -> usize {
        self.pending
            .lock()
            .map(|pending| pending.len())
            .unwrap_or(0)
    }

    pub(crate) fn failure_kind(&self) -> Option<String> {
        self.error
            .lock()
            .ok()
            .and_then(|error| error.as_ref().map(|error| error.kind.clone()))
    }
}

/// 返回尚未确认的截图；仅允许 `voice-overlay` 窗口调用。
#[tauri::command]
pub fn screenshot_pending(
    window: WebviewWindow,
    inbox: State<'_, ScreenshotInbox>,
    coordinator: State<'_, crate::status_popup::conversation::ConversationCoordinator>,
) -> Result<Vec<ScreenshotCapture>, String> {
    ensure_voice_overlay_window(window.label())?;
    inbox.pending_for(&coordinator)
}

/// 按 id 确认已导入的截图；仅允许 `voice-overlay` 窗口调用。
#[tauri::command]
pub fn screenshot_ack(
    window: WebviewWindow,
    ids: Vec<String>,
    inbox: State<'_, ScreenshotInbox>,
) -> Result<(), String> {
    ensure_voice_overlay_window(window.label())?;
    inbox.ack(&ids)
}

/// 取出并清空最近一次截图失败；仅允许 `voice-overlay` 窗口调用。
#[tauri::command]
pub fn screenshot_failure(
    window: WebviewWindow,
    inbox: State<'_, ScreenshotInbox>,
) -> Result<Option<ScreenshotError>, String> {
    ensure_voice_overlay_window(window.label())?;
    Ok(inbox
        .error
        .lock()
        .map_err(|_| "截图收件箱不可用".to_owned())?
        .take())
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScreenshotError {
    pub kind: String,
    pub message: String,
}

pub(crate) fn ensure_screenshot_attachments(
    capabilities: &RuntimeCapabilities,
) -> Result<(), ScreenshotError> {
    if capabilities.session_attachments {
        Ok(())
    } else {
        Err(ScreenshotError {
            kind: "unsupported".to_owned(),
            message: "当前 Runtime 不支持截图附件".to_owned(),
        })
    }
}

impl From<CaptureError> for ScreenshotError {
    fn from(error: CaptureError) -> Self {
        Self {
            kind: error.kind().to_owned(),
            message: error.message(),
        }
    }
}

fn capture_dir() -> PathBuf {
    capture_root().join(uuid::Uuid::new_v4().to_string())
}

/// 命令行入口（全局快捷键）与前端命令共用的捕获实现。
pub(crate) fn capture_now(
    session_id: Option<String>,
    target_id: String,
    configured: String,
) -> Result<ScreenshotCapture, CaptureError> {
    let dir = capture_dir();
    capture_region(&dir, &configured).map(|(provider, path)| ScreenshotCapture {
        id: uuid::Uuid::new_v4().to_string(),
        path: path.to_string_lossy().into_owned(),
        provider,
        session_id,
        target_id,
        voice_input_revision: None,
    })
}

/// 触发一次选区截图并绑定到当前 Runtime 目标；取消或目标变化返回结构化错误。
#[tauri::command]
pub async fn screenshot_capture_region(
    window: WebviewWindow,
    app: AppHandle,
    manager: State<'_, Arc<RuntimeManager>>,
    session_id: Option<String>,
    expected_target_id: String,
) -> Result<ScreenshotCapture, ScreenshotError> {
    ensure_screenshot_window(window.label()).map_err(|message| ScreenshotError {
        kind: "forbidden".to_owned(),
        message,
    })?;
    if !app
        .state::<crate::desktop_integration::DesktopIntegrationState>()
        .screenshot_enabled()
    {
        return Err(ScreenshotError {
            kind: "disabled".to_owned(),
            message: "截图问 Bibit 已关闭".to_owned(),
        });
    }
    let gateway = manager
        .active_gateway()
        .await
        .map_err(|error| ScreenshotError {
            kind: "failed".to_owned(),
            message: error.message,
        })?;
    ensure_screenshot_attachments(&gateway.capabilities())?;
    if gateway.target_id() != expected_target_id {
        return Err(ScreenshotError {
            kind: "target_changed".to_owned(),
            message: "Runtime 已切换，请重新截图".to_owned(),
        });
    }
    let configured = app
        .state::<crate::desktop_integration::DesktopIntegrationState>()
        .screenshot_provider();
    let capture = tauri::async_runtime::spawn_blocking(move || {
        capture_now(session_id, expected_target_id, configured)
    })
    .await
    .map_err(|error| ScreenshotError {
        kind: "failed".to_owned(),
        message: format!("截图任务未能完成：{error}"),
    })?
    .map_err(ScreenshotError::from)?;
    if !app
        .state::<crate::desktop_integration::DesktopIntegrationState>()
        .screenshot_enabled()
    {
        app.state::<ScreenshotInbox>().discard_capture(capture).map_err(|message| ScreenshotError {
            kind: "failed".to_owned(),
            message,
        })?;
        return Err(ScreenshotError {
            kind: "disabled".to_owned(),
            message: "截图问 Bibit 已关闭".to_owned(),
        });
    }
    if manager
        .active_gateway()
        .await
        .map_or(true, |gateway| gateway.target_id() != capture.target_id)
    {
        app.state::<ScreenshotInbox>().discard_capture(capture).map_err(|message| ScreenshotError {
            kind: "failed".to_owned(),
            message,
        })?;
        return Err(ScreenshotError {
            kind: "target_changed".to_owned(),
            message: "Runtime 已切换，请重新截图".to_owned(),
        });
    }
    Ok(capture)
}

/// 跨窗口事件只用于唤醒；删除授权以原生成功删除标记为准。
#[tauri::command]
pub fn screenshot_session_deleted(
    window: WebviewWindow,
    coordinator: State<'_, crate::status_popup::conversation::ConversationCoordinator>,
    session_id: String,
    target_id: String,
) -> Result<bool, String> {
    ensure_screenshot_window(window.label())?;
    Ok(coordinator.session_is_deleted(&session_id, Some(&target_id)))
}

/// 删除草稿截图；只接受截图根目录里的普通 PNG 文件。
/// 删除截图根目录中的普通 PNG；逐项尝试并汇总失败，不因单张失败跳过其余文件。
#[tauri::command]
pub fn screenshot_discard(
    window: WebviewWindow,
    paths: Vec<String>,
    cleanup_only: Option<bool>,
    inbox: State<'_, ScreenshotInbox>,
) -> Result<(), String> {
    ensure_screenshot_window(window.label())?;
    if cleanup_only == Some(true) { inbox.discard_paths(paths) } else { discard_captures(paths) }
}

pub(crate) fn discard_captures(paths: Vec<String>) -> Result<(), String> {
    let mut failures = Vec::new();
    for path in paths {
        let path = PathBuf::from(path);
        match std::fs::symlink_metadata(&path) {
            Ok(_) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(error) => {
                log::error!("screenshot.discard_failed path={} error={error}", path.display());
                failures.push("无法检查截图，请重试".to_owned());
                continue;
            }
        }
        if !is_screenshot_path(&path) {
            log::error!("screenshot.discard_failed path={} error=unsafe_path", path.display());
            failures.push("不能删除截图目录以外的文件或链接".to_owned());
            continue;
        }
        if let Err(error) = discard_file(&path) {
            log::error!("screenshot.discard_failed path={} error={error}", path.display());
            failures.push(error);
        }
    }
    if failures.is_empty() {
        Ok(())
    } else {
        Err(failures.join("; "))
    }
}

#[cfg(unix)]
fn discard_file(path: &std::path::Path) -> Result<(), String> {
    use nix::fcntl::{open, openat, AtFlags, OFlag};
    use nix::sys::stat::{fstatat, Mode, SFlag};
    use nix::unistd::{unlinkat, UnlinkatFlags};
    let root = capture_root();
    let relative = path.strip_prefix(&root).map_err(|_| "截图路径无效")?;
    let parts: Vec<_> = relative.components().collect();
    if parts.len() != 2
        || parts
            .iter()
            .any(|part| !matches!(part, std::path::Component::Normal(_)))
    {
        return Err("截图路径无效".to_owned());
    }
    let flags = OFlag::O_RDONLY | OFlag::O_DIRECTORY | OFlag::O_NOFOLLOW | OFlag::O_CLOEXEC;
    let root_fd =
        open(&root, flags, Mode::empty()).map_err(|error| format!("无法打开截图目录：{error}"))?;
    let draft = std::path::Path::new(parts[0].as_os_str());
    let file = std::path::Path::new(parts[1].as_os_str());
    let draft_fd = openat(&root_fd, draft, flags, Mode::empty())
        .map_err(|error| format!("无法打开截图草稿：{error}"))?;
    let info = fstatat(&draft_fd, file, AtFlags::AT_SYMLINK_NOFOLLOW)
        .map_err(|error| format!("无法检查截图：{error}"))?;
    if !SFlag::from_bits_truncate(info.st_mode).contains(SFlag::S_IFREG) {
        return Err("截图不是普通文件".to_owned());
    }
    // unlinkat 不跟随链接，固定目录句柄也不会被父目录替换竞态重定向。
    unlinkat(&draft_fd, file, UnlinkatFlags::NoRemoveDir)
        .map_err(|error| format!("无法删除截图：{error}"))?;
    match unlinkat(&root_fd, draft, UnlinkatFlags::RemoveDir) {
        Ok(()) | Err(nix::errno::Errno::ENOTEMPTY) => Ok(()),
        Err(error) => Err(format!("无法清理截图目录：{error}")),
    }
}

#[cfg(not(unix))]
fn discard_file(_path: &std::path::Path) -> Result<(), String> {
    Err("当前平台不支持 Wayland 截图".to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn screenshot_capture_requires_runtime_attachment_capability() {
        let mut capabilities = RuntimeCapabilities::default();
        let error = ensure_screenshot_attachments(&capabilities).unwrap_err();
        assert_eq!(error.kind, "unsupported");
        assert_eq!(error.message, "当前 Runtime 不支持截图附件");
        capabilities.session_attachments = true;
        assert!(ensure_screenshot_attachments(&capabilities).is_ok());
    }

    #[cfg(unix)]
    #[test]
    fn cleanup_errors_hide_absolute_paths_and_retain_failed_drafts() {
        use std::os::unix::fs::symlink;
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let root = std::env::temp_dir().join(format!("screenshot-error-test-{}-{stamp}", std::process::id()));
        std::fs::create_dir(&root).unwrap();
        let unsafe_path = root.join("private.png");
        std::fs::write(&unsafe_path, b"png").unwrap();
        let loop_dir = root.join("loop");
        symlink("loop", &loop_dir).unwrap();
        for path in [&unsafe_path, &loop_dir.join("shot.png")] {
            let path = path.to_string_lossy().into_owned();
            let error = discard_captures(vec![path.clone()]).unwrap_err();
            assert!(!error.contains(&path), "公开清理错误泄露路径：{error}");
            assert!(!error.contains(&root.to_string_lossy().to_string()));
            let inbox = ScreenshotInbox::default();
            inbox.push(ScreenshotCapture {
                id: "private-draft".into(), path: path.clone(), provider: "test".into(),
                session_id: None, target_id: "target-a".into(),
                voice_input_revision: None,
            }).unwrap();
            let error = inbox.clear().unwrap_err();
            assert!(!error.contains(&path), "公开收件箱错误泄露路径：{error}");
            assert_eq!(inbox.pending_len(), 1);
            let coordinator = crate::status_popup::conversation::ConversationCoordinator::default();
            assert!(inbox.pending_for(&coordinator).unwrap().is_empty());
            assert_eq!(inbox.pending_len(), 1);
            let error = inbox.error.lock().unwrap();
            let error = error.as_ref().unwrap();
            assert_eq!(error.kind, "cleanup_failed");
            assert!(!error.message.contains(&path));
        }
        assert!(unsafe_path.exists());
        assert!(std::fs::symlink_metadata(&loop_dir).unwrap().file_type().is_symlink());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn repeated_late_ack_keeps_cleanup_only_references() {
        let inbox = ScreenshotInbox::default();
        let capture = ScreenshotCapture {
            id: "late".into(), path: "/unused.png".into(), provider: "test".into(),
            session_id: None, target_id: "target-a".into(),
            voice_input_revision: None,
        };
        inbox.push(capture.clone()).unwrap();
        inbox.push_cleanup_only(capture).unwrap();
        for _ in 0..2 {
            inbox.ack(&["late".into()]).unwrap();
            let pending = inbox.pending.lock().unwrap();
            assert_eq!(pending.len(), 1);
            assert!(pending[0].cleanup_only);
        }
    }

    #[cfg(unix)]
    #[test]
    fn failed_discard_retains_only_safe_retry_paths_without_duplicate_imports() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let dir = capture_root().join(format!("discard-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("shot.png");
        std::fs::write(&path, b"png").unwrap();
        let inbox = ScreenshotInbox::default();
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o500)).unwrap();
        let result = inbox.discard_paths(vec![path.to_string_lossy().into_owned()]);
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).unwrap();
        assert!(result.is_err());
        assert_eq!(inbox.pending_len(), 1);
        assert!(inbox.pending.lock().unwrap()[0].cleanup_only);
        let capture = inbox.pending.lock().unwrap()[0].capture.clone();
        inbox.push_cleanup_only(capture).unwrap();
        inbox.ack(&[]).unwrap();
        assert_eq!(inbox.pending_len(), 1);
        let unsafe_path = dir.join("escape.png");
        symlink("/etc/passwd", &unsafe_path).unwrap();
        assert!(inbox.discard_paths(vec![unsafe_path.to_string_lossy().into_owned()]).is_err());
        assert_eq!(inbox.pending_len(), 1);
        let coordinator = crate::status_popup::conversation::ConversationCoordinator::default();
        assert!(inbox.pending_for(&coordinator).unwrap().is_empty());
        assert_eq!(inbox.pending_len(), 0);
        assert!(!path.exists());
        assert!(std::fs::symlink_metadata(&unsafe_path).unwrap().file_type().is_symlink());
        std::fs::remove_file(unsafe_path).unwrap();
        std::fs::remove_dir(dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn stat_errors_are_reported_and_failed_captures_are_retained() {
        use std::os::unix::fs::symlink;
        let root = tempfile::tempdir().unwrap();
        let loop_dir = root.path().join("loop");
        symlink("loop", &loop_dir).unwrap();
        let path = loop_dir.join("shot.png");
        let error = std::fs::symlink_metadata(&path).unwrap_err();
        assert_eq!(error.raw_os_error(), Some(libc::ELOOP));
        let path = path.to_string_lossy().into_owned();
        assert!(discard_captures(vec![path.clone()]).is_err());
        let inbox = ScreenshotInbox::default();
        inbox.push(ScreenshotCapture {
            id: "stat-failed".into(), path, provider: "test".into(),
            session_id: None, target_id: "target-a".into(),
            voice_input_revision: None,
        }).unwrap();
        assert!(inbox.clear().is_err());
        assert_eq!(inbox.pending_len(), 1);
        let coordinator = crate::status_popup::conversation::ConversationCoordinator::default();
        assert!(inbox.pending_for(&coordinator).unwrap().is_empty());
        assert_eq!(inbox.pending_len(), 1);
        assert!(std::fs::symlink_metadata(&loop_dir).unwrap().file_type().is_symlink());
        std::fs::remove_file(&loop_dir).unwrap();
        assert!(inbox.pending_for(&coordinator).unwrap().is_empty());
        assert_eq!(inbox.pending_len(), 0);
        assert!(discard_captures(vec![root.path().join("missing.png").to_string_lossy().into_owned()]).is_ok());
    }

    #[cfg(unix)]
    #[test]
    fn clear_removes_pending_files_resets_error_and_rejects_unsafe_paths() {
        use std::os::unix::fs::symlink;
        if std::env::var_os("BIBIT_SCREENSHOT_INBOX_TEST_CHILD").is_none() {
            let stamp = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let root = std::env::temp_dir().join(format!(
                "bibit-screenshot-inbox-test-{}-{stamp}",
                std::process::id()
            ));
            std::fs::create_dir(&root).unwrap();
            let status = std::process::Command::new(std::env::current_exe().unwrap())
                .args(["clear_removes_pending_files_resets_error_and_rejects_unsafe_paths", "--nocapture"])
                .env("BIBIT_SCREENSHOT_INBOX_TEST_CHILD", "1")
                .env("XDG_RUNTIME_DIR", &root)
                .status()
                .unwrap();
            std::fs::remove_dir_all(&root).unwrap();
            assert!(status.success());
            return;
        }

        let root = capture_root();
        let draft = root.join("draft");
        std::fs::create_dir_all(&draft).unwrap();
        let pending_path = draft.join("pending.png");
        std::fs::write(&pending_path, b"png").unwrap();
        let inbox = ScreenshotInbox::default();
        inbox
            .push(ScreenshotCapture {
                id: "shot-1".to_owned(),
                path: pending_path.to_string_lossy().into_owned(),
                provider: "test".to_owned(),
                session_id: None,
                target_id: "target-a".to_owned(),
                voice_input_revision: None,
            })
            .unwrap();
        inbox.fail(ScreenshotError {
            kind: "failed".to_owned(),
            message: "old error".to_owned(),
        });
        inbox.clear().unwrap();
        assert!(!pending_path.exists());
        assert!(inbox.pending.lock().unwrap().is_empty());
        assert!(inbox.error.lock().unwrap().is_none());

        let valid = root.join("valid");
        std::fs::create_dir(&valid).unwrap();
        let valid_path = valid.join("shot.png");
        std::fs::write(&valid_path, b"png").unwrap();
        discard_captures(vec![valid_path.to_string_lossy().into_owned()]).unwrap();
        assert!(!valid_path.exists());

        std::fs::create_dir(&valid).unwrap();
        let non_png = valid.join("note.txt");
        std::fs::write(&non_png, b"x").unwrap();
        assert!(discard_captures(vec![non_png.to_string_lossy().into_owned()]).is_err());
        let escape = valid.join("escape.png");
        symlink("/etc/passwd", &escape).unwrap();
        assert!(discard_captures(vec![escape.to_string_lossy().into_owned()]).is_err());
        assert!(discard_captures(vec!["/etc/passwd".to_owned()]).is_err());

        let mixed_ok = root.join("mixed-ok");
        std::fs::create_dir(&mixed_ok).unwrap();
        let mixed_ok_path = mixed_ok.join("shot.png");
        std::fs::write(&mixed_ok_path, b"png").unwrap();
        let mixed = ScreenshotInbox::default();
        mixed
            .push(ScreenshotCapture {
                id: "mixed-ok".to_owned(),
                path: mixed_ok_path.to_string_lossy().into_owned(),
                provider: "test".to_owned(),
                session_id: None,
                target_id: "target-a".to_owned(),
                voice_input_revision: None,
            })
            .unwrap();
        mixed
            .push(ScreenshotCapture {
                id: "mixed-failed".to_owned(),
                path: "/etc/passwd".to_owned(),
                provider: "test".to_owned(),
                session_id: None,
                target_id: "target-a".to_owned(),
                voice_input_revision: None,
            })
            .unwrap();
        assert!(mixed.clear().is_err());
        assert!(!mixed_ok_path.exists());
        let pending = mixed.pending.lock().unwrap();
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].capture.id, "mixed-failed");
        drop(pending);
        assert!(mixed.pending_for(&crate::status_popup::conversation::ConversationCoordinator::default()).unwrap().is_empty());
        assert_eq!(mixed.pending_len(), 1);

        let continued = root.join("continued");
        std::fs::create_dir(&continued).unwrap();
        let continued_path = continued.join("shot.png");
        std::fs::write(&continued_path, b"png").unwrap();
        assert!(discard_captures(vec![
            "/etc/passwd".to_owned(),
            continued_path.to_string_lossy().into_owned(),
        ])
        .is_err());
        assert!(!continued_path.exists());

        let deleted_draft = root.join("deleted-session");
        std::fs::create_dir(&deleted_draft).unwrap();
        let deleted_path = deleted_draft.join("shot.png");
        std::fs::write(&deleted_path, b"png").unwrap();
        let coordinator = crate::status_popup::conversation::ConversationCoordinator::default();
        coordinator.session_deleted("deleted", Some("target-a"), "hermes", "epoch-a");
        let pending = ScreenshotInbox::default();
        pending.push(ScreenshotCapture {
            id: "deleted-capture".into(), path: deleted_path.to_string_lossy().into_owned(),
            provider: "test".into(), session_id: Some("deleted".into()), target_id: "target-a".into(),
            voice_input_revision: None,
        }).unwrap();
        pending.push(ScreenshotCapture {
            id: "other-target".into(), path: "/kept.png".into(), provider: "test".into(),
            session_id: Some("deleted".into()), target_id: "target-b".into(),
            voice_input_revision: None,
        }).unwrap();
        assert_eq!(pending.pending_for(&coordinator).unwrap()[0].id, "other-target");
        assert!(!deleted_path.exists());
        pending.push(ScreenshotCapture {
            id: "failed-cleanup".into(), path: "/etc/passwd".into(), provider: "test".into(),
            session_id: Some("deleted".into()), target_id: "target-a".into(),
            voice_input_revision: None,
        }).unwrap();
        let available = pending.pending_for(&coordinator).unwrap();
        assert_eq!(available.len(), 1);
        assert_eq!(available[0].id, "other-target");
        assert_eq!(pending.failure_kind().as_deref(), Some("cleanup_failed"));
        assert_eq!(pending.pending_len(), 2);
    }

    #[test]
    fn screenshot_commands_only_accept_trusted_windows() {
        for label in ["main", "voice-overlay"] {
            assert!(ensure_screenshot_window(label).is_ok(), "{label}");
        }
        for label in ["status-popup", "voice-ball", "splash"] {
            assert!(ensure_screenshot_window(label).is_err(), "{label}");
        }
        assert!(ensure_voice_overlay_window("voice-overlay").is_ok());
        for label in ["main", "status-popup", "voice-ball"] {
            assert!(ensure_voice_overlay_window(label).is_err(), "{label}");
        }
    }
}
