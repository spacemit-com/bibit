//! 选区截图：按优先级探测可用的系统截图工具，返回一个 PNG 路径。
//!
//! 产品侧只依赖这里返回的路径，不关心是哪个工具拍的；新增工具 = 新增一个
//! `ScreenshotProvider` 实现 + 在 `providers()` 里加一行。

mod providers;

pub use providers::capture_region;
pub use providers::capture_root;
pub use providers::detected_provider;
pub use providers::provider_reason;
pub use providers::is_screenshot_path;
pub use providers::CaptureError;

pub mod commands;
