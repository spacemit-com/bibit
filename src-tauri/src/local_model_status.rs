//! Only read model status; never download, load, or run inference.

mod collector;
mod contract;

use serde_json::Value;

#[tauri::command]
pub async fn local_model_status_snapshot<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
) -> Result<Value, String> {
    let data_root = crate::core::app::commands::get_jan_data_folder_path(app);
    Ok(collector::cached_snapshot(
        crate::voice_tool::model_status_snapshot(),
        crate::external_services::memory_model_status(&data_root),
    )
    .await)
}
