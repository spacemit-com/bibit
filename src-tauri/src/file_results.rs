use serde::{Deserialize, Serialize};

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum FileAction {
    Open,
    Reveal,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct FileResultActionRequest {
    action: FileAction,
    device_id: String,
    path: String,
    version: String,
}

impl FileResultActionRequest {
    fn validate(&self) -> Result<(), String> {
        if self.device_id.trim().is_empty()
            || self.version.trim().is_empty()
            || !self.path.starts_with('/')
            || self.path.contains('\0')
            || self
                .path
                .split('/')
                .skip(1)
                .any(|part| part.is_empty() || part == "." || part == "..")
        {
            return Err("文件引用无效：缺少设备、版本或规范化绝对路径".into());
        }
        Ok(())
    }
}

#[tauri::command]
pub async fn file_result_action(
    request: FileResultActionRequest,
) -> Result<serde_json::Value, String> {
    request.validate()?;
    // 固定本机入口；不跟随重定向，授权与版本检查由后端重新执行。
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(std::time::Duration::from_secs(45))
        .build()
        .map_err(|error| error.to_string())?;
    let response = client
        .post("http://127.0.0.1:8765/v1/file-actions")
        .json(&request)
        .send()
        .await
        .map_err(|error| error.to_string())?;
    let status = response.status();
    let body = response.text().await.map_err(|error| error.to_string())?;
    decode_file_action_response(status, &body)
}

fn decode_file_action_response(
    status: reqwest::StatusCode,
    body: &str,
) -> Result<serde_json::Value, String> {
    let payload: serde_json::Value = serde_json::from_str(body)
        .map_err(|_| format!("HTTP {}: 文件操作响应无效", status.as_u16()))?;
    let message = payload
        .get("message")
        .and_then(|value| value.as_str())
        .unwrap_or("文件操作失败");
    if !status.is_success() {
        return Err(format!("HTTP {}: {}", status.as_u16(), message));
    }
    if payload.get("ok").and_then(|value| value.as_bool()) != Some(true) {
        return Err(message.to_string());
    }
    Ok(payload)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn action_response_preserves_success_and_visible_failures() {
        use reqwest::StatusCode;

        let success = r#"{"ok":true,"message":"已提交打开请求"}"#;
        assert_eq!(
            decode_file_action_response(StatusCode::OK, success).unwrap(),
            serde_json::from_str::<serde_json::Value>(success).unwrap()
        );
        for (status, body, expected) in [
            (
                StatusCode::OK,
                r#"{"ok":false,"message":"文件已改变"}"#,
                "文件已改变",
            ),
            (
                StatusCode::FORBIDDEN,
                r#"{"ok":true,"message":"授权已撤销"}"#,
                "HTTP 403: 授权已撤销",
            ),
            (StatusCode::OK, "not json", "HTTP 200: 文件操作响应无效"),
            (
                StatusCode::BAD_GATEWAY,
                "<html>error</html>",
                "HTTP 502: 文件操作响应无效",
            ),
            (
                StatusCode::OK,
                r#"{"message":"缺少成功标记"}"#,
                "缺少成功标记",
            ),
            (StatusCode::OK, r#"{"ok":"true"}"#, "文件操作失败"),
        ] {
            assert_eq!(
                decode_file_action_response(status, body).unwrap_err(),
                expected
            );
        }
    }

    #[test]
    fn only_known_actions_and_normalized_references() {
        let valid = serde_json::json!({"action":"reveal", "device_id":"d1", "path":"/docs/a.txt", "version":"v1"});
        let request: FileResultActionRequest = serde_json::from_value(valid.clone()).unwrap();
        assert!(request.validate().is_ok());
        for path in [
            "a.txt",
            "/",
            "/docs/../a",
            "/docs//a",
            "/docs/./a",
            "/docs/a\0",
        ] {
            let mut value = valid.clone();
            value["path"] = path.into();
            assert!(serde_json::from_value::<FileResultActionRequest>(value)
                .unwrap()
                .validate()
                .is_err());
        }
        for field in ["device_id", "version"] {
            let mut value = valid.clone();
            value[field] = "".into();
            assert!(serde_json::from_value::<FileResultActionRequest>(value)
                .unwrap()
                .validate()
                .is_err());
        }
        let mut unknown = valid.clone();
        unknown["action"] = "delete".into();
        assert!(serde_json::from_value::<FileResultActionRequest>(unknown).is_err());
        let mut url = valid;
        url["url"] = "http://elsewhere".into();
        assert!(serde_json::from_value::<FileResultActionRequest>(url).is_err());
    }
}
