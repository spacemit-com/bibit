//! A06：GUI 会话里的“生成文件”卡片。
//!
//! 远端 Runtime 路径不能用于本机定位。本机路径由操作系统按桌面进程身份解析；
//! 不按扩展名或目录名过滤。点击时重新检查，且只定位，不启动默认应用。
//!
//! 文件本身是 std-only 核心：不依赖 tauri 的代码可以直接用
//! `rustc --test src-tauri/src/generated_files.rs` 单独验证；命令包装在
//! `commands` 模块里，只在 desktop feature 下编译。

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

/// `generated_files_inspect` 单次最多检查的路径数；超过按整批无效处理。
pub const MAX_PATHS: usize = 64;

/// 路径长度上限，避免异常输入。
const MAX_PATH_BYTES: usize = 4096;

pub const REASON_MISSING: &str = "missing";
pub const REASON_UNSUPPORTED: &str = "unsupported";
pub const REASON_REMOTE_FILE: &str = "remote_file";
pub const REASON_PERMISSION_DENIED: &str = "permission_denied";
pub const REASON_INVALID_PATH: &str = "invalid_path";
pub const REASON_OPEN_FAILED: &str = "open_failed";
/// 只有 main 和 voice-overlay 两个窗口可以调用这些命令。
pub const REASON_UNAUTHORIZED: &str = "unauthorized";

/// 一次检查的结果。`reason` 是固定错误码，由 TS 负责翻译，不能带系统细节。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Inspection {
    pub path: String,
    pub available: bool,
    pub reason: Option<&'static str>,
    pub size: Option<u64>,
}

/// 校验通过后的规范化路径。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Validated {
    pub canonical: PathBuf,
    pub size: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Action {
    Reveal,
}

impl Action {
    /// 原生命令也只允许定位，不接受打开文件的动作。
    pub fn from_label(label: &str) -> Option<Self> {
        match label {
            "reveal" => Some(Self::Reveal),
            _ => None,
        }
    }
}

/// 实际执行定位的宿主能力。测试注入假实现，避免启动真实外部程序。
pub trait HostActions {
    fn reveal(&self, path: &Path) -> Result<(), ()>;
}

/// 单次批量是否可接受。只限制条数，不在这里做逐条检查。
pub fn validate_batch_size(length: usize) -> Result<(), &'static str> {
    if length > MAX_PATHS {
        Err(REASON_INVALID_PATH)
    } else {
        Ok(())
    }
}

/// 逐条检查并隔离错误：一条路径失败不会影响同批其它路径。
pub fn inspect_paths(paths: &[String], resource_base_url: Option<&str>) -> Vec<Inspection> {
    paths
        .iter()
        .map(|path| inspect_path(path, resource_base_url))
        .collect()
}

pub fn inspect_path(path: &str, resource_base_url: Option<&str>) -> Inspection {
    match validate_request_path(path, resource_base_url) {
        Ok(validated) => Inspection {
            path: path.to_string(),
            available: true,
            reason: None,
            size: Some(validated.size),
        },
        Err(reason) => Inspection {
            path: path.to_string(),
            available: false,
            reason: Some(reason),
            size: None,
        },
    }
}

/// 校验一个来自 Runtime 的本机文件引用。先确认会话资源地址，再校验路径。
pub fn validate_request_path(
    path: &str,
    resource_base_url: Option<&str>,
) -> Result<Validated, &'static str> {
    if !is_loopback_resource_base(resource_base_url) {
        return Err(REASON_REMOTE_FILE);
    }
    validate_local_path(path)
}

/// 定位前重新按当前用户权限校验，不能复用 inspect 的旧结果。
pub fn perform_action(
    action: Action,
    path: &str,
    resource_base_url: Option<&str>,
    host: &dyn HostActions,
) -> Result<(), &'static str> {
    let validated = validate_request_path(path, resource_base_url)?;
    let outcome = match action {
        Action::Reveal => host.reveal(&validated.canonical),
    };
    outcome.map_err(|_| REASON_OPEN_FAILED)
}

/// `resource_base_url` 必须来自可信会话 feed，且必须是不带 userinfo 的
/// HTTP(S) loopback/localhost 地址。缺失、空串或任何远端 host 都视为远端文件。
pub fn is_loopback_resource_base(resource_base_url: Option<&str>) -> bool {
    let Some(url) = resource_base_url else {
        return false;
    };
    if url.is_empty() || url.trim() != url {
        return false;
    }
    let Some((scheme, rest)) = url.split_once("://") else {
        return false;
    };
    // HTTP 与 HTTPS 只是传输层差异；只要 host 是真实 loopback/localhost 就是本机资源。
    if !scheme.eq_ignore_ascii_case("http") && !scheme.eq_ignore_ascii_case("https") {
        return false;
    }
    let authority = rest.split(['/', '?', '#']).next().unwrap_or_default();
    // URL 的 userinfo 会让“host 是 loopback”变得不可信，直接拒绝。
    if authority.is_empty() || authority.contains('@') {
        return false;
    }
    let Some((host, port)) = split_host_port(authority) else {
        return false;
    };
    if !is_valid_port(port) {
        return false;
    }
    is_loopback_host(host)
}

fn split_host_port(authority: &str) -> Option<(&str, Option<&str>)> {
    if let Some(rest) = authority.strip_prefix('[') {
        // IPv6 字面量必须写成 [::1] 或 [::1]:port，方括号后的内容只能是端口。
        let (host, after) = rest.split_once(']')?;
        if after.is_empty() {
            return Some((host, None));
        }
        let port = after.strip_prefix(':')?;
        return Some((host, Some(port)));
    }
    match authority.split_once(':') {
        Some((host, port)) => Some((host, Some(port))),
        None => Some((authority, None)),
    }
}

fn is_valid_port(port: Option<&str>) -> bool {
    match port {
        None => true,
        Some(port) => {
            !port.is_empty()
                && port.bytes().all(|byte| byte.is_ascii_digit())
                && port.parse::<u16>().map(|value| value > 0).unwrap_or(false)
        }
    }
}

fn is_loopback_host(host: &str) -> bool {
    if host.eq_ignore_ascii_case("localhost") {
        return true;
    }
    host.parse::<std::net::IpAddr>()
        .map(|address| address.is_loopback())
        .unwrap_or(false)
}

/// 不依赖 tauri 的本地路径校验。
pub fn validate_local_path(path: &str) -> Result<Validated, &'static str> {
    if path.is_empty() || path.len() > MAX_PATH_BYTES || path.chars().any(char::is_control) {
        return Err(REASON_INVALID_PATH);
    }
    if !path.starts_with('/') || !has_safe_segments(path) {
        return Err(REASON_INVALID_PATH);
    }
    let requested = Path::new(path);
    // Resolving and stat-ing the file requires search permission in its parent
    // and ancestors (including symlink targets), but never reads the file.
    let canonical = fs::canonicalize(requested).map_err(path_error)?;
    let metadata = fs::metadata(&canonical).map_err(path_error)?;
    if !metadata.is_file() {
        return Err(REASON_UNSUPPORTED);
    }
    Ok(Validated {
        canonical,
        size: metadata.len(),
    })
}

fn path_error(error: io::Error) -> &'static str {
    match error.kind() {
        io::ErrorKind::PermissionDenied => REASON_PERMISSION_DENIED,
        io::ErrorKind::NotFound => REASON_MISSING,
        _ => REASON_INVALID_PATH,
    }
}

/// 绝对路径中不允许空段、`.` 或 `..`，也不允许重复斜杠。
fn has_safe_segments(path: &str) -> bool {
    let Some(rest) = path.strip_prefix('/') else {
        return false;
    };
    !rest
        .split('/')
        .any(|segment| segment.is_empty() || segment == "." || segment == "..")
}

#[cfg(feature = "desktop")]
pub mod commands {
    use super::*;
    use serde::{Deserialize, Serialize};

    const ALLOWED_WINDOWS: [&str; 2] = ["main", "voice-overlay"];

    #[derive(Debug, Deserialize)]
    pub struct GeneratedFilesInspectRequest {
        pub paths: Vec<String>,
        #[serde(default, alias = "resourceBaseUrl")]
        pub resource_base_url: Option<String>,
    }

    #[derive(Debug, Serialize)]
    pub struct GeneratedFileInspection {
        pub path: String,
        pub available: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        pub reason: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        pub size: Option<u64>,
    }

    impl From<Inspection> for GeneratedFileInspection {
        fn from(inspection: Inspection) -> Self {
            Self {
                path: inspection.path,
                available: inspection.available,
                reason: inspection.reason.map(str::to_string),
                size: inspection.size,
            }
        }
    }

    #[derive(Debug, Deserialize)]
    pub struct GeneratedFileActionRequest {
        pub path: String,
        #[serde(default, alias = "resourceBaseUrl")]
        pub resource_base_url: Option<String>,
        pub action: String,
    }

    fn ensure_allowed_window<R: tauri::Runtime>(
        window: &tauri::WebviewWindow<R>,
    ) -> Result<(), String> {
        if ALLOWED_WINDOWS.contains(&window.label()) {
            Ok(())
        } else {
            Err(REASON_UNAUTHORIZED.to_string())
        }
    }

    #[tauri::command]
    pub async fn generated_files_inspect<R: tauri::Runtime>(
        window: tauri::WebviewWindow<R>,
        request: GeneratedFilesInspectRequest,
    ) -> Result<Vec<GeneratedFileInspection>, String> {
        ensure_allowed_window(&window)?;
        validate_batch_size(request.paths.len()).map_err(str::to_string)?;
        let paths = request.paths;
        let resource_base_url = request.resource_base_url;
        let inspected = tauri::async_runtime::spawn_blocking(move || {
            inspect_paths(&paths, resource_base_url.as_deref())
        })
        .await
        .map_err(|_| REASON_OPEN_FAILED.to_string())?;
        Ok(inspected.into_iter().map(Into::into).collect())
    }

    #[tauri::command]
    pub async fn generated_file_action<R: tauri::Runtime>(
        window: tauri::WebviewWindow<R>,
        request: GeneratedFileActionRequest,
    ) -> Result<(), String> {
        ensure_allowed_window(&window)?;
        let action =
            Action::from_label(&request.action).ok_or_else(|| REASON_INVALID_PATH.to_string())?;
        let path = request.path;
        let resource_base_url = request.resource_base_url;
        // 桌面文件管理器 D-Bus 可能阻塞，放到阻塞线程池。
        tauri::async_runtime::spawn_blocking(move || {
            perform_action(action, &path, resource_base_url.as_deref(), &SystemHost)
                .map_err(str::to_string)
        })
        .await
        .map_err(|_| REASON_OPEN_FAILED.to_string())?
    }

    struct SystemHost;

    impl HostActions for SystemHost {
        fn reveal(&self, path: &Path) -> Result<(), ()> {
            tauri_plugin_opener::reveal_item_in_dir(path).map_err(|_| ())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    const LOCAL: &str = "http://127.0.0.1:8765";

    static COUNTER: AtomicUsize = AtomicUsize::new(0);

    struct Scratch {
        root: PathBuf,
    }

    impl Scratch {
        fn new(label: &str) -> Self {
            let unique = COUNTER.fetch_add(1, Ordering::SeqCst);
            let stamp = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .expect("system clock before unix epoch")
                .as_nanos();
            let root = std::env::temp_dir().join(format!(
                "bibit-a06-{label}-{}-{stamp}-{unique}",
                std::process::id()
            ));
            fs::create_dir_all(&root).expect("create scratch dir");
            Self {
                root: fs::canonicalize(&root).expect("canonical scratch dir"),
            }
        }

        fn file(&self, name: &str, contents: &[u8]) -> PathBuf {
            let path = self.root.join(name);
            if let Some(parent) = path.parent() {
                fs::create_dir_all(parent).expect("create parent dir");
            }
            fs::write(&path, contents).expect("write scratch file");
            path
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    fn inspect(path: &str, url: &str) -> Inspection {
        inspect_path(path, Some(url))
    }

    fn as_str(path: &Path) -> &str {
        path.to_str().expect("test path is utf-8")
    }

    struct FakeHost {
        reveal_result: Result<(), ()>,
        reveals: Cell<usize>,
    }

    impl FakeHost {
        fn new(reveal_result: Result<(), ()>) -> Self {
            Self {
                reveal_result,
                reveals: Cell::new(0),
            }
        }

        fn ok() -> Self {
            Self::new(Ok(()))
        }
    }

    impl HostActions for FakeHost {
        fn reveal(&self, _path: &Path) -> Result<(), ()> {
            self.reveals.set(self.reveals.get() + 1);
            self.reveal_result
        }
    }

    #[test]
    fn regular_document_is_available_and_reports_size() {
        let scratch = Scratch::new("regular");
        let path = scratch.file("report.pdf", b"hello");
        let result = inspect(as_str(&path), LOCAL);
        assert_eq!(
            result,
            Inspection {
                path: as_str(&path).to_string(),
                available: true,
                reason: None,
                size: Some(5),
            }
        );
    }

    #[test]
    fn reveals_regular_files_regardless_of_suffix_or_hidden_directory() {
        let scratch = Scratch::new("any-file");
        let host = FakeHost::ok();
        for name in [
            ".bianbu-agent/workspace/bench.sh",
            "launcher.desktop",
            "Makefile",
            ".hidden",
        ] {
            let path = scratch.file(name, b"data");
            assert!(inspect(as_str(&path), LOCAL).available, "{name}");
            assert_eq!(
                perform_action(Action::Reveal, as_str(&path), Some(LOCAL), &host),
                Ok(())
            );
        }
        assert_eq!(host.reveals.get(), 4);
        #[cfg(target_os = "linux")]
        assert!(
            inspect("/etc/passwd", LOCAL).available,
            "no system-directory policy"
        );
    }

    #[cfg(unix)]
    #[test]
    fn kernel_directory_search_permission_is_rechecked_without_reading_file() {
        use std::os::unix::fs::{symlink, PermissionsExt};

        let scratch = Scratch::new("directory-permission");
        let path = scratch.file("nested/bench.sh", b"script");
        let directory = path.parent().unwrap();
        let alias = scratch.root.join("bench-link");
        symlink(&path, &alias).expect("link to script");
        // Search-only access is enough to stat the known file even when the file
        // cannot be read and the directory cannot be listed.
        fs::set_permissions(&path, fs::Permissions::from_mode(0o000)).unwrap();
        fs::set_permissions(directory, fs::Permissions::from_mode(0o100)).unwrap();
        assert!(inspect(as_str(&path), LOCAL).available);
        assert!(inspect(as_str(&alias), LOCAL).available);

        let host = FakeHost::ok();
        fs::set_permissions(directory, fs::Permissions::from_mode(0o600)).unwrap();
        let (direct, linked) = (
            inspect(as_str(&path), LOCAL),
            inspect(as_str(&alias), LOCAL),
        );
        let action = perform_action(Action::Reveal, as_str(&alias), Some(LOCAL), &host);
        let privileged = fs::metadata(&path).is_ok();
        fs::set_permissions(directory, fs::Permissions::from_mode(0o700)).unwrap();
        if privileged {
            // A privileged runner can search despite mode bits. The desktop user
            // scenario is exercised by running this suite without privilege.
            assert!(direct.available && linked.available);
            assert_eq!(action, Ok(()));
        } else {
            assert_eq!(direct.reason, Some(REASON_PERMISSION_DENIED));
            assert_eq!(linked.reason, Some(REASON_PERMISSION_DENIED));
            assert_eq!(action, Err(REASON_PERMISSION_DENIED));
            assert_eq!(host.reveals.get(), 0);
        }
        assert!(inspect(as_str(&path), LOCAL).available);
    }

    #[test]
    fn missing_file_is_unavailable() {
        let scratch = Scratch::new("missing");
        let path = scratch.root.join("missing.txt");
        let result = inspect(as_str(&path), LOCAL);
        assert!(!result.available);
        assert_eq!(result.reason, Some(REASON_MISSING));
        assert_eq!(result.size, None);
    }

    #[test]
    fn directories_and_other_non_files_are_unsupported() {
        let scratch = Scratch::new("directory");
        let directory = scratch.root.join("folder.txt");
        fs::create_dir_all(&directory).expect("create directory");
        let result = inspect(as_str(&directory), LOCAL);
        assert!(!result.available);
        assert_eq!(result.reason, Some(REASON_UNSUPPORTED));
    }

    #[test]
    fn relative_parent_and_control_paths_are_invalid() {
        let scratch = Scratch::new("invalid");
        let root = as_str(&scratch.root);
        let cases = vec![
            "relative.txt".to_string(),
            "/".to_string(),
            "/tmp/../etc/passwd".to_string(),
            format!("{root}/../escape.txt"),
            format!("{root}/./inside.txt"),
            format!("{root}/nested//file.txt"),
            format!("{root}/trailing/"),
            format!("{root}/nul\u{0}.txt"),
            format!("{root}/line\nbreak.txt"),
            format!("{root}/tab\tname.txt"),
        ];
        for case in cases {
            let result = inspect(&case, LOCAL);
            assert!(!result.available, "path should be rejected: {case:?}");
            assert_eq!(
                result.reason,
                Some(REASON_INVALID_PATH),
                "path should be invalid: {case:?}"
            );
        }
    }

    #[test]
    fn non_loopback_and_spoofed_resource_bases_are_remote() {
        let scratch = Scratch::new("remote");
        let path = scratch.file("notes.txt", b"abc");
        for url in [
            "",
            "http://192.168.1.10:8765",
            "https://example.com:9443",
            "https://user@127.0.0.1:8765",
            "ftp://127.0.0.1:8765/resource",
            "http://user@127.0.0.1:8765",
            "http://127.0.0.1@evil.example:8765",
            "http://localhost.example.com:8765",
            "http://127.0.0.1.example.com:8765",
            "http://0.0.0.0:8765",
            "http://[::2]:8765",
            "http://127.0.0.1:0",
            "http://127.0.0.1:99999",
            " http://127.0.0.1:8765",
            "http://127.0.0.1:8765 ",
            "http://127.0.0.1:8765extra",
            "http://localhost.",
            "http:///127.0.0.1",
        ] {
            let result = inspect(as_str(&path), url);
            assert_eq!(
                result.reason,
                Some(REASON_REMOTE_FILE),
                "url should be remote: {url:?}"
            );
        }
        let missing = inspect_path(as_str(&path), None);
        assert_eq!(missing.reason, Some(REASON_REMOTE_FILE));

        for url in [
            "http://127.0.0.1:8765",
            "https://127.0.0.1:8765",
            "http://localhost:8765/api/v1",
            "https://localhost:9443/",
            "http://[::1]:8765",
            "HTTPS://[::1]:8443",
            "HTTP://127.0.0.1",
            "http://127.0.0.2:1/path?query=1#fragment",
        ] {
            let result = inspect(as_str(&path), url);
            assert!(result.available, "url should be local: {url:?}");
        }
    }

    #[test]
    fn actions_revalidate_and_map_host_results() {
        let scratch = Scratch::new("action");
        let path = scratch.file("notes.txt", b"abc");
        let path_str = as_str(&path).to_string();

        let host = FakeHost::ok();
        assert_eq!(
            perform_action(Action::Reveal, &path_str, Some(LOCAL), &host),
            Ok(())
        );
        assert_eq!(host.reveals.get(), 1);

        let failing = FakeHost::new(Err(()));
        assert_eq!(
            perform_action(Action::Reveal, &path_str, Some(LOCAL), &failing),
            Err(REASON_OPEN_FAILED)
        );

        // 远端 URL 在触达宿主前就失败。
        let remote = FakeHost::ok();
        assert_eq!(
            perform_action(
                Action::Reveal,
                &path_str,
                Some("http://example.com:1"),
                &remote
            ),
            Err(REASON_REMOTE_FILE)
        );
        assert_eq!(remote.reveals.get(), 0);

        // 点击时文件已被删除：重新校验得到 missing，而不是旧的 available。
        fs::remove_file(&path).expect("remove file");
        let gone = FakeHost::ok();
        assert_eq!(
            perform_action(Action::Reveal, &path_str, Some(LOCAL), &gone),
            Err(REASON_MISSING)
        );
        assert_eq!(gone.reveals.get(), 0);
    }

    #[test]
    fn action_labels_are_parsed_strictly() {
        assert_eq!(Action::from_label("reveal"), Some(Action::Reveal));
        for label in [
            "open", "delete", "execute", "Open", "OPEN", " open", "open ", "", "reveal\0",
        ] {
            assert_eq!(
                Action::from_label(label),
                None,
                "label should be rejected: {label:?}"
            );
        }
    }

    #[test]
    fn file_invalidation_between_inspect_and_action_is_detected() {
        let scratch = Scratch::new("invalidation");
        let path = scratch.file("report.txt", b"ok");
        assert!(inspect(as_str(&path), LOCAL).available);

        // 检查后同名文件被目录替换：动作必须重新校验并失败，不能沿用旧状态。
        fs::remove_file(&path).expect("remove file");
        fs::create_dir(&path).expect("replace with directory");
        let host = FakeHost::ok();
        assert_eq!(
            perform_action(Action::Reveal, as_str(&path), Some(LOCAL), &host),
            Err(REASON_UNSUPPORTED)
        );
        assert_eq!(host.reveals.get(), 0);

        // 恢复为普通文件后再次可用。
        fs::remove_dir(&path).expect("remove directory");
        fs::write(&path, b"restored").expect("restore file");
        assert!(inspect(as_str(&path), LOCAL).available);
    }

    #[test]
    fn batch_is_error_isolated_and_limits_are_enforced() {
        let scratch = Scratch::new("batch");
        let good = scratch.file("ok.txt", b"ok");
        let missing = scratch.root.join("missing.txt");
        let escape = format!("{}/../escape.txt", as_str(&scratch.root));
        let paths = vec![
            as_str(&good).to_string(),
            as_str(&missing).to_string(),
            escape,
        ];
        let results = inspect_paths(&paths, Some(LOCAL));
        assert_eq!(results.len(), 3);
        assert!(results[0].available);
        assert_eq!(results[1].reason, Some(REASON_MISSING));
        assert_eq!(results[2].reason, Some(REASON_INVALID_PATH));

        assert_eq!(validate_batch_size(0), Ok(()));
        assert_eq!(validate_batch_size(MAX_PATHS), Ok(()));
        assert_eq!(validate_batch_size(MAX_PATHS + 1), Err(REASON_INVALID_PATH));
    }
}
