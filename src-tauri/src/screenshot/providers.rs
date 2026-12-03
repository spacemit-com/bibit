//! 截图后端。每个后端只需要实现「把选区截到 dir 里的一个新文件」。
//!
//! `bianbu-screenshot` 不解析它的本地化 stdout：调用方给它一个本次专用的空目录，
//! 成功后目录里只会多出一个 PNG。

#[cfg(unix)]
use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Mutex;

/// 同一时刻只允许一个选区截图，避免两个后端同时拖框或取错文件。
static CAPTURE_LOCK: Mutex<()> = Mutex::new(());

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CaptureError {
    /// 用户按 Esc 或点了取消。
    Cancelled,
    /// 没有 Wayland 会话，截图工具无法工作。
    NoWaylandSession,
    /// 找不到任何可用的截图后端。
    MissingDependency,
    /// 上一次截图还没结束。
    Busy,
    /// 其它失败，附带可读原因。
    Failed(String),
}

impl CaptureError {
    pub fn kind(&self) -> &'static str {
        match self {
            Self::Cancelled => "cancelled",
            Self::NoWaylandSession => "no_session",
            Self::MissingDependency => "missing_dependency",
            Self::Busy => "busy",
            Self::Failed(_) => "failed",
        }
    }

    pub fn message(&self) -> String {
        match self {
            Self::Cancelled => "已取消截图".to_owned(),
            Self::NoWaylandSession => "当前会话不支持截图（需要 Wayland 桌面）".to_owned(),
            Self::MissingDependency => {
                "未找到可用的截图工具（已探测 bianbu-screenshot、grim + slurp）".to_owned()
            }
            Self::Busy => "上一次截图还没结束".to_owned(),
            Self::Failed(reason) => reason.clone(),
        }
    }
}

pub trait ScreenshotProvider: Sync {
    fn id(&self) -> &'static str;
    /// 只做只读检查：命令存在、会话可用。
    fn probe(&self) -> bool;
    /// 把选区截图写入 `dir`，返回新文件路径。
    fn capture(&self, dir: &Path) -> Result<PathBuf, CaptureError>;
}

fn command_exists(name: &str) -> bool {
    Command::new("sh")
        .arg("-c")
        .arg(format!("command -v {} >/dev/null 2>&1", name))
        .status()
        .map(|status| status.success())
        .unwrap_or(false)
}

fn wayland_available() -> bool {
    std::env::var_os("WAYLAND_DISPLAY").is_some_and(|value| !value.is_empty())
}

/// `bianbu-screenshot` 的退出码语义（见其 man page）。
fn map_bianbu_exit(code: Option<i32>) -> CaptureError {
    match code {
        Some(0) => CaptureError::Failed("bianbu-screenshot 正常退出但没有产出图片".to_owned()),
        Some(2) => CaptureError::Cancelled,
        Some(3) => CaptureError::NoWaylandSession,
        Some(4) => CaptureError::MissingDependency,
        Some(other) => CaptureError::Failed(format!("bianbu-screenshot 失败（退出码 {other}）")),
        None => CaptureError::Failed("bianbu-screenshot 被信号终止".to_owned()),
    }
}

fn single_png(dir: &Path) -> Option<PathBuf> {
    let mut found = std::fs::read_dir(dir)
        .ok()?
        .filter_map(|entry| entry.ok())
        .map(|entry| entry.path())
        .filter(|path| {
            path.extension()
                .map(|ext| ext.eq_ignore_ascii_case("png"))
                .unwrap_or(false)
                && std::fs::symlink_metadata(path).is_ok_and(|metadata| metadata.is_file())
        });
    let first = found.next()?;
    if found.next().is_some() {
        return None;
    }
    Some(first)
}

pub struct BianbuScreenshot;

impl ScreenshotProvider for BianbuScreenshot {
    fn id(&self) -> &'static str {
        "bianbu-screenshot"
    }

    fn probe(&self) -> bool {
        wayland_available() && command_exists("bianbu-screenshot")
    }

    fn capture(&self, dir: &Path) -> Result<PathBuf, CaptureError> {
        let status = Command::new("bianbu-screenshot")
            .args(["region", "-d"])
            .arg(dir)
            .args(["--no-copy", "--no-notify"])
            .status()
            .map_err(|error| {
                CaptureError::Failed(format!("无法启动 bianbu-screenshot：{error}"))
            })?;
        if !status.success() {
            return Err(map_bianbu_exit(status.code()));
        }
        single_png(dir)
            .ok_or_else(|| CaptureError::Failed("bianbu-screenshot 没有写出可用的图片".to_owned()))
    }
}

pub struct GrimSlurp;

impl ScreenshotProvider for GrimSlurp {
    fn id(&self) -> &'static str {
        "grim-slurp"
    }

    fn probe(&self) -> bool {
        wayland_available() && command_exists("grim") && command_exists("slurp")
    }

    fn capture(&self, dir: &Path) -> Result<PathBuf, CaptureError> {
        let selection = Command::new("slurp")
            .output()
            .map_err(|error| CaptureError::Failed(format!("无法启动 slurp：{error}")))?;
        if !selection.status.success() {
            // slurp 在用户取消时同样以非零退出。
            return Err(CaptureError::Cancelled);
        }
        let geometry = String::from_utf8_lossy(&selection.stdout).trim().to_owned();
        if geometry.is_empty() {
            return Err(CaptureError::Cancelled);
        }
        let path = dir.join(format!("shot-{}.png", std::process::id()));
        let status = Command::new("grim")
            .arg("-g")
            .arg(&geometry)
            .arg(&path)
            .status()
            .map_err(|error| CaptureError::Failed(format!("无法启动 grim：{error}")))?;
        if !status.success() || !path.is_file() {
            return Err(CaptureError::Failed(
                "截图失败：grim 没有写出图片".to_owned(),
            ));
        }
        Ok(path)
    }
}

fn providers() -> Vec<Box<dyn ScreenshotProvider>> {
    vec![Box::new(BianbuScreenshot), Box::new(GrimSlurp)]
}

/// 按优先级挑选后端；`BIBIT_SCREENSHOT_PROVIDER` 可强制指定（测试与排障用）。
pub fn capture_region(dir: &Path, configured: &str) -> Result<(String, PathBuf), CaptureError> {
    let _guard = CAPTURE_LOCK.try_lock().map_err(|_| CaptureError::Busy)?;
    if !wayland_available() {
        return Err(CaptureError::NoWaylandSession);
    }
    let selected = select_provider(configured).ok_or(CaptureError::MissingDependency)?;
    let root = capture_root();
    if dir.parent() != Some(root.as_path()) {
        return Err(CaptureError::Failed(
            "截图目录不在本次临时目录内".to_owned(),
        ));
    }
    private_directory(root.parent().expect("截图根目录有父目录"), false)?;
    private_directory(&root, false)?;
    private_directory(dir, true)?;
    let result = (|| {
        let path = selected.capture(dir)?;
        if !is_screenshot_path(&path) {
            return Err(CaptureError::Failed(
                "截图工具没有产出有效的本地图片".to_owned(),
            ));
        }
        #[cfg(unix)]
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600))
            .map_err(|error| CaptureError::Failed(format!("无法保护截图文件：{error}")))?;
        Ok((selected.id().to_owned(), path))
    })();
    if result.is_err() {
        // 只清理本次刚创建的独立目录，取消和后端失败也不留下截图。
        std::fs::remove_dir_all(dir)
            .map_err(|error| CaptureError::Failed(format!("无法清理失败的截图：{error}")))?;
    }
    result
}

fn private_directory(path: &Path, create_new: bool) -> Result<(), CaptureError> {
    let mut builder = std::fs::DirBuilder::new();
    #[cfg(unix)]
    builder.mode(0o700);
    match builder.create(path) {
        Ok(()) => (),
        Err(error) if !create_new && error.kind() == std::io::ErrorKind::AlreadyExists => (),
        Err(error) => return Err(CaptureError::Failed(format!("无法创建截图目录：{error}"))),
    }
    let metadata = std::fs::symlink_metadata(path)
        .map_err(|error| CaptureError::Failed(format!("无法检查截图目录：{error}")))?;
    if !metadata.is_dir() {
        return Err(CaptureError::Failed("截图目录不能是链接或文件".to_owned()));
    }
    #[cfg(unix)]
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700))
        .map_err(|error| CaptureError::Failed(format!("无法保护截图目录：{error}")))?;
    Ok(())
}

fn select_provider(configured: &str) -> Option<Box<dyn ScreenshotProvider>> {
    let forced =
        std::env::var("BIBIT_SCREENSHOT_PROVIDER").unwrap_or_else(|_| configured.to_owned());
    providers()
        .into_iter()
        .find(|provider| (forced == "auto" || forced == provider.id()) && provider.probe())
}

pub fn provider_reason(configured: &str) -> &'static str {
    if !wayland_available() {
        "no_session"
    } else if select_provider(configured).is_some() {
        ""
    } else {
        "missing_dependency"
    }
}

/// 设置页只读展示：当前会选中的后端。只做探测，不真的截图。
pub fn detected_provider(configured: &str) -> Option<&'static str> {
    select_provider(configured).map(|provider| provider.id())
}

/// 截图根目录：只有这里的文件可以被登记成会话附件。
pub fn capture_root() -> PathBuf {
    let base = std::env::var_os("XDG_RUNTIME_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir);
    if std::env::var_os("XDG_RUNTIME_DIR").is_none() {
        return base
            .join(format!("bibit-{}", std::process::id()))
            .join("screenshots");
    }
    base.join("bibit").join("screenshots")
}

/// 判断前端交回来的路径是否落在截图根目录内（拒绝把任意文件登记成附件）。
pub fn is_screenshot_path(path: &Path) -> bool {
    if !std::fs::symlink_metadata(path).is_ok_and(|metadata| metadata.is_file())
        || path
            .extension()
            .is_none_or(|ext| !ext.eq_ignore_ascii_case("png"))
        || !path.parent().is_some_and(|parent| {
            std::fs::symlink_metadata(parent).is_ok_and(|metadata| metadata.is_dir())
        })
    {
        return false;
    }
    let Ok(root) = capture_root().canonicalize() else {
        return false;
    };
    let Ok(candidate) = path.canonicalize() else {
        return false;
    };
    candidate.parent().and_then(Path::parent) == Some(root.as_path())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn auto_capture_falls_back_and_keeps_files_private() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        if std::env::var_os("BIBIT_SCREENSHOT_TEST_CHILD").is_some() {
            let dir = capture_root().join("draft");
            let (provider, path) = capture_region(&dir, "auto").unwrap();
            assert_eq!(provider, "grim-slurp");
            assert_eq!(std::fs::read(&path).unwrap(), b"image");
            assert_eq!(
                std::fs::metadata(&dir).unwrap().permissions().mode() & 0o777,
                0o700
            );
            assert_eq!(
                std::fs::metadata(&path).unwrap().permissions().mode() & 0o777,
                0o600
            );
            symlink("/etc/passwd", dir.join("escape.png")).unwrap();
            assert!(!is_screenshot_path(&dir.join("escape.png")));
            assert!(!is_screenshot_path(&dir));
            assert!(
                capture_region(&dir, "auto").is_err(),
                "不能复用已有截图目录"
            );
            return;
        }
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root =
            std::env::temp_dir().join(format!("bibit-capture-test-{}-{stamp}", std::process::id()));
        std::fs::create_dir(&root).unwrap();
        symlink("/bin/sh", root.join("sh")).unwrap();
        for (name, script) in [
            ("slurp", "#!/bin/sh\nprintf '0,0 10x10'\n"),
            ("grim", "#!/bin/sh\nprintf image > \"$3\"\n"),
        ] {
            let path = root.join(name);
            std::fs::write(&path, script).unwrap();
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700)).unwrap();
        }
        let status = Command::new(std::env::current_exe().unwrap())
            .args([
                "auto_capture_falls_back_and_keeps_files_private",
                "--nocapture",
            ])
            .env("BIBIT_SCREENSHOT_TEST_CHILD", "1")
            .env("PATH", &root)
            .env("XDG_RUNTIME_DIR", &root)
            .env("WAYLAND_DISPLAY", "wayland-test")
            .env_remove("BIBIT_SCREENSHOT_PROVIDER")
            .status()
            .unwrap();
        std::fs::remove_dir_all(&root).unwrap();
        assert!(status.success());
    }

    #[test]
    fn no_wayland_has_its_own_error() {
        if std::env::var_os("BIBIT_NO_WAYLAND_TEST_CHILD").is_some() {
            assert_eq!(
                capture_region(&capture_root().join("unused"), "auto"),
                Err(CaptureError::NoWaylandSession)
            );
            return;
        }
        assert!(Command::new(std::env::current_exe().unwrap())
            .args(["no_wayland_has_its_own_error", "--nocapture"])
            .env("BIBIT_NO_WAYLAND_TEST_CHILD", "1")
            .env_remove("WAYLAND_DISPLAY")
            .status()
            .unwrap()
            .success());
    }

    #[test]
    fn maps_bianbu_exit_codes() {
        assert_eq!(map_bianbu_exit(Some(2)), CaptureError::Cancelled);
        assert_eq!(map_bianbu_exit(Some(3)), CaptureError::NoWaylandSession);
        assert_eq!(map_bianbu_exit(Some(4)), CaptureError::MissingDependency);
        assert!(matches!(map_bianbu_exit(Some(1)), CaptureError::Failed(_)));
        assert!(matches!(map_bianbu_exit(Some(0)), CaptureError::Failed(_)));
        assert!(matches!(map_bianbu_exit(None), CaptureError::Failed(_)));
    }

    #[test]
    fn finds_exactly_one_png() {
        let dir = std::env::temp_dir().join(format!("bibit-shot-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        assert_eq!(single_png(&dir), None);
        std::fs::write(dir.join("a.png"), b"x").unwrap();
        assert_eq!(single_png(&dir), Some(dir.join("a.png")));
        std::fs::write(dir.join("b.png"), b"x").unwrap();
        assert_eq!(single_png(&dir), None);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn rejects_paths_outside_the_capture_root() {
        assert!(!is_screenshot_path(Path::new("/etc/passwd")));
        assert!(!is_screenshot_path(Path::new("/tmp/not-a-shot.png")));
    }
}
