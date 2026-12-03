//! 本机模型状态的只读契约：DTO 形状、loopback 地址策略、响应体/超时预算与脱敏。
//!
//! 这一层只用 std + serde_json：入口地址、请求清单、失败降级和最终 JSON 都在这里，
//! 真正的 GET 与并发在父模块 `local_model_status.rs`。可以直接单独验证：
//!
//! ```text
//! rustc --edition 2021 --test src-tauri/src/local_model_status/contract.rs \
//!   --extern serde_json=<serde_json.rlib>
//! ```

use serde_json::{json, Value};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// Gateway 默认入口（`spacemit-ai-gateway/configs/base.yaml`）。只读，不写任何配置。
pub(crate) const DEFAULT_GATEWAY_BASE: &str = "http://127.0.0.1:18790";
/// Intent 默认入口，与 `file_results.rs` 的本地文件动作入口同一个端口。
pub(crate) const DEFAULT_INTENT_BASE: &str = "http://127.0.0.1:8765";
/// 专用覆盖变量；不接受用户传入 URL，只有本机环境变量能改入口。
pub(crate) const GATEWAY_BASE_ENV: &str = "BIBIT_GUI_AI_GATEWAY_URL";
pub(crate) const INTENT_BASE_ENV: &str = "BIBIT_GUI_INTENT_URL";

/// 单次响应体上限。模型列表是唯一可能变大的响应，1 MiB 足够容纳几百条记录。
pub(crate) const MAX_BODY_BYTES: usize = 1024 * 1024;
/// 与 Gateway `GET /v1/errors/recent` 的默认上限一致。
pub(crate) const ERRORS_LIMIT: usize = 100;
/// 单路预算：本机接口正常在毫秒级，2s 只用于兜住卡死的服务。
pub(crate) const SOURCE_TIMEOUT: Duration = Duration::from_millis(2_000);
/// 总预算：三条来源并发，语音命令自身还有 2s，总超时 3s 兜底。
pub(crate) const TOTAL_TIMEOUT: Duration = Duration::from_millis(3_000);
/// 多窗口共享缓存 TTL，避免同时刷新时重复打本机接口。
pub(crate) const CACHE_TTL: Duration = Duration::from_secs(3);
/// 只读域名：与 Gateway 的 `/v1/{domain}/models` 一一对应。
pub(crate) const GATEWAY_DOMAINS: [&str; 3] = ["asr", "llm", "embed"];
/// ASR 下载状态查询上限：只查列表里 `downloaded` 非 null 的可管理模型。
pub(crate) const ASR_DOWNLOAD_QUERY_LIMIT: usize = 8;

/// 单条来源的统一结果。`data=None` 表示这一路没有可展示的数据（不是空数组）。
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct SourceResult {
    pub available: bool,
    pub data: Option<Value>,
    pub error: Option<String>,
}

impl SourceResult {
    pub(crate) fn present(data: Value) -> Self {
        Self {
            available: true,
            data: Some(data),
            error: None,
        }
    }

    pub(crate) fn unavailable(error: impl Into<String>) -> Self {
        Self {
            available: false,
            data: None,
            error: Some(error.into()),
        }
    }

    fn to_value(&self) -> Value {
        json!({
            "available": self.available,
            "data": self.data,
            "error": self.error,
        })
    }
}

/// Gateway 的四个只读端口；没有外层 `available`，每域独立成败。
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct GatewaySnapshot {
    pub asr: SourceResult,
    pub llm: SourceResult,
    pub embed: SourceResult,
    pub errors: SourceResult,
}

impl GatewaySnapshot {
    pub(crate) fn unavailable(error: impl Into<String>) -> Self {
        let error = error.into();
        Self {
            asr: SourceResult::unavailable(error.clone()),
            llm: SourceResult::unavailable(error.clone()),
            embed: SourceResult::unavailable(error.clone()),
            errors: SourceResult::unavailable(error),
        }
    }

    fn to_value(&self) -> Value {
        json!({
            "asr": self.asr.to_value(),
            "llm": self.llm.to_value(),
            "embed": self.embed.to_value(),
            "errors": self.errors.to_value(),
        })
    }
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Snapshot {
    pub checked_at: u64,
    pub gateway: GatewaySnapshot,
    pub intent: SourceResult,
    pub voice: SourceResult,
    pub memory: SourceResult,
}

impl Snapshot {
    pub(crate) fn into_value(self) -> Value {
        json!({
            "checked_at": self.checked_at,
            "gateway": self.gateway.to_value(),
            "intent": self.intent.to_value(),
            "voice": self.voice.to_value(),
            "memory": self.memory.to_value(),
        })
    }
}

/// Project only the binding fields; never expose endpoints or adapter metadata.
pub(crate) fn memory_source(value: Value, gateway_matches_snapshot: bool) -> SourceResult {
    let invalid = || SourceResult::unavailable("Memory 模型绑定响应无效");
    if value.get("schema_version").and_then(Value::as_u64) != Some(1) {
        return invalid();
    }
    let Some(rows) = value.get("models").and_then(Value::as_array) else {
        return invalid();
    };
    if rows.len() != 2 {
        return invalid();
    }
    let mut models = Vec::with_capacity(2);
    let mut seen = [false; 2];
    for row in rows {
        let (purpose, domain, index) = match (
            row.get("purpose").and_then(Value::as_str),
            row.get("domain").and_then(Value::as_str),
        ) {
            (Some("recall"), Some("embed")) => ("recall", "embed", 0),
            (Some("summary"), Some("llm")) => ("summary", "llm", 1),
            _ => return invalid(),
        };
        if seen[index] {
            return invalid();
        }
        seen[index] = true;
        let Some(enabled) = row.get("enabled").and_then(Value::as_bool) else {
            return invalid();
        };
        let Some(provider @ ("gateway" | "external" | "unconfigured")) =
            row.get("provider").and_then(Value::as_str)
        else {
            return invalid();
        };
        let model_id = match row.get("model_id") {
            Some(Value::Null) if provider == "unconfigured" => None,
            Some(Value::String(id))
                if !id.trim().is_empty()
                    && id.len() <= 1024
                    && !id.chars().any(char::is_control) =>
            {
                Some(id)
            }
            _ => return invalid(),
        };
        models.push(json!({
            "purpose": purpose, "domain": domain, "enabled": enabled,
            "provider": provider, "model_id": model_id,
        }));
    }
    SourceResult::present(
        json!({"models": models, "gateway_matches_snapshot": gateway_matches_snapshot}),
    )
}

/// 合法入口只允许 http(s) loopback。返回去掉尾部 `/` 的规范基址。
///
/// 规则与 `generated_files::is_loopback_resource_base` 一致：拒绝 userinfo、非 loopback
/// host、非法端口、查询串/片段；额外要求路径以 `/` 开头，避免拼出跨 host 的地址。
pub(crate) fn validated_base(raw: &str) -> Result<String, String> {
    if raw.is_empty() {
        return Err("入口地址为空".to_owned());
    }
    if raw.trim() != raw || raw.chars().any(|ch| ch.is_control() || ch.is_whitespace()) {
        return Err("入口地址含空白或控制字符".to_owned());
    }
    let Some((scheme, rest)) = raw.split_once("://") else {
        return Err("入口地址缺少协议".to_owned());
    };
    let scheme = scheme.to_ascii_lowercase();
    if scheme != "http" && scheme != "https" {
        return Err("只允许 http(s) 入口".to_owned());
    }
    if rest.is_empty() || rest.contains('?') || rest.contains('#') {
        return Err("入口地址不允许查询串或片段".to_owned());
    }
    let authority_end = rest.find('/').unwrap_or(rest.len());
    let authority = &rest[..authority_end];
    if authority.is_empty() || authority.contains('@') {
        return Err("入口地址不允许用户信息".to_owned());
    }
    let Some((host, port)) = split_host_port(authority) else {
        return Err("入口地址的 host 无效".to_owned());
    };
    if !valid_port(port) {
        return Err("入口地址的端口无效".to_owned());
    }
    if !is_loopback_host(host) {
        return Err("入口地址必须是本机 loopback".to_owned());
    }
    let mut path = &rest[authority_end..];
    if !path.is_empty() && !path.starts_with('/') {
        return Err("入口地址的路径无效".to_owned());
    }
    if path.contains("//") {
        return Err("入口地址的路径含空段".to_owned());
    }
    while path.ends_with('/') {
        path = &path[..path.len() - 1];
    }
    Ok(format!("{scheme}://{authority}{path}"))
}

/// 环境变量优先、默认值兜底。错误信息带上变量名，界面能提示是哪个覆盖值不合法。
pub(crate) fn resolve_base(
    env: Option<&str>,
    default: &str,
    env_name: &str,
) -> Result<String, String> {
    match env {
        None => validated_base(default),
        Some(raw) => validated_base(raw).map_err(|error| format!("{env_name} 无效：{error}")),
    }
}

fn split_host_port(authority: &str) -> Option<(&str, Option<&str>)> {
    if let Some(rest) = authority.strip_prefix('[') {
        // IPv6 字面量必须是 [::1] 或 [::1]:port。
        let (host, after) = rest.split_once(']')?;
        if after.is_empty() {
            return Some((host, None));
        }
        return Some((host, Some(after.strip_prefix(':')?)));
    }
    match authority.split_once(':') {
        Some((host, port)) => Some((host, Some(port))),
        None => Some((authority, None)),
    }
}

fn valid_port(port: Option<&str>) -> bool {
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

pub(crate) fn join_url(base: &str, path: &str) -> String {
    debug_assert!(path.starts_with('/'));
    format!("{base}{path}")
}

pub(crate) fn domain_models_url(base: &str, domain: &str) -> String {
    join_url(base, &format!("/v1/{domain}/models"))
}

pub(crate) fn gateway_domain_urls(base: &str) -> [String; 3] {
    GATEWAY_DOMAINS.map(|domain| domain_models_url(base, domain))
}

pub(crate) fn errors_url(base: &str) -> String {
    join_url(base, &format!("/v1/errors/recent?limit={ERRORS_LIMIT}"))
}

pub(crate) fn intent_models_url(base: &str) -> String {
    join_url(base, "/v1/models")
}

/// ASR 下载进度查询：GET 是**只读查询**，不是下载动作。
///
/// 只有列表里 `downloaded` 非 null 的模型才由 Gateway 管理下载；模型 id 必须编码，
/// 否则带 `/`、`?`、空格的 id 会拼出别的路径。
pub(crate) fn asr_download_url(base: &str, model_id: &str) -> String {
    join_url(
        base,
        &format!("/v1/asr/models/{}/download", encode_path_segment(model_id)),
    )
}

fn encode_path_segment(segment: &str) -> String {
    fn unreserved(byte: u8) -> bool {
        byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~')
    }
    let mut encoded = String::with_capacity(segment.len());
    for byte in segment.bytes() {
        if unreserved(byte) {
            encoded.push(byte as char);
        } else {
            encoded.push_str(&format!("%{byte:02X}"));
        }
    }
    encoded
}

/// 从 ASR 列表里挑出可查询下载状态的模型：`downloaded` 必须是布尔值（null 表示
/// Gateway 不管下载），最多 [`ASR_DOWNLOAD_QUERY_LIMIT`] 个。返回 (行下标, 模型 id)。
pub(crate) fn asr_download_candidates(rows: &[Value], limit: usize) -> Vec<(usize, String)> {
    rows.iter()
        .enumerate()
        .filter(|(_, row)| {
            row.get("downloaded")
                .map(Value::is_boolean)
                .unwrap_or(false)
        })
        .filter_map(|(index, row)| {
            row.get("id")
                .and_then(Value::as_str)
                .filter(|id| !id.is_empty())
                .map(|id| (index, id.to_owned()))
        })
        .take(limit)
        .collect()
}

/// 把 `GET .../download` 的结果合进 ASR 行：`progress` 映射成前端用的
/// `download_progress`，状态/错误原样补上；`loaded` 是更强的事实，不覆盖它。
pub(crate) fn merge_asr_download(row: &mut Value, download: &Value) {
    let Some(download) = download.as_object() else {
        mark_download_status_unavailable(row);
        return;
    };
    let Some(row) = row.as_object_mut() else {
        return;
    };
    row.insert("download_status_available".into(), Value::Bool(true));
    if let Some(progress) = download.get("progress").and_then(Value::as_f64) {
        row.insert("download_progress".into(), Value::from(progress));
    }
    if row.get("loaded").and_then(Value::as_bool).unwrap_or(false) {
        // 已加载的模型不用下载状态改判，也不把历史下载错误贴到现役模型上。
        return;
    }
    if let Some(status) = download.get("status").and_then(Value::as_str) {
        row.insert("status".into(), Value::from(status));
    }
    if let Some(message) = download.get("error_message").and_then(Value::as_str) {
        row.insert("error_message".into(), Value::from(message));
        row.insert("download_error".into(), Value::from(message));
    }
}

/// 单项查询失败（404/超时/坏响应）：保留原行，只标记“下载状态待确认”。
pub(crate) fn mark_download_status_unavailable(row: &mut Value) {
    if let Some(row) = row.as_object_mut() {
        row.insert("download_status_available".into(), Value::Bool(false));
    }
}

/// 本次只读请求的完整清单。测试用它确认只打列表/错误接口，不含 load/warmup/inference。
pub(crate) fn request_urls(gateway_base: &str, intent_base: &str) -> Vec<String> {
    let mut urls: Vec<String> = gateway_domain_urls(gateway_base).into_iter().collect();
    urls.push(errors_url(gateway_base));
    urls.push(intent_models_url(intent_base));
    urls
}

/// Gateway 模型列表：原样数组；类型不符按该域失败，不影响其它域。
pub(crate) fn model_array_source(outcome: Result<Value, String>) -> SourceResult {
    match outcome {
        Ok(value) if value.is_array() => SourceResult::present(value),
        Ok(_) => SourceResult::unavailable("模型列表格式无效"),
        Err(error) => SourceResult::unavailable(error),
    }
}

/// `GET /v1/errors/recent` 的 `{errors:[...]}` 原样透传。
pub(crate) fn errors_source(outcome: Result<Value, String>) -> SourceResult {
    match outcome {
        Ok(value) if value.get("errors").map(Value::is_array).unwrap_or(false) => {
            SourceResult::present(value)
        }
        Ok(_) => SourceResult::unavailable("错误列表格式无效"),
        Err(error) => SourceResult::unavailable(error),
    }
}

/// Intent `/v1/models` 的 `{models:[...]}` 原样透传；不硬编码默认模型 ID。
pub(crate) fn intent_source(outcome: Result<Value, String>) -> SourceResult {
    match outcome {
        Ok(value) if value.get("models").map(Value::is_array).unwrap_or(false) => {
            SourceResult::present(value)
        }
        Ok(_) => SourceResult::unavailable("Intent 模型描述格式无效"),
        Err(error) => SourceResult::unavailable(error),
    }
}

/// Voice 的 `model_status` 事件原样透传。`ok:false` 只表示这一路不可用，
/// 不代表模型缺失；旧版 Voice 不认识该命令时走 [`voice_unavailable`]。
pub(crate) fn voice_source(outcome: Result<Value, String>) -> SourceResult {
    match outcome {
        Ok(mut value) => {
            let ok = value.get("ok").and_then(Value::as_bool).unwrap_or(false);
            sanitize_value(&mut value);
            if ok {
                SourceResult::present(value)
            } else {
                let code = value
                    .get("code")
                    .or_else(|| value.get("error_code"))
                    .and_then(Value::as_str)
                    .unwrap_or("语音未确认模型状态");
                let code = code.to_owned();
                SourceResult {
                    available: false,
                    data: Some(value),
                    error: Some(code),
                }
            }
        }
        Err(error) => voice_unavailable(error),
    }
}

/// 旧版 Voice / Socket 不可用：明确标记 unknown + 空数组，绝不编造“缺模型”。
pub(crate) fn voice_unavailable(error: impl Into<String>) -> SourceResult {
    SourceResult {
        available: false,
        data: Some(json!({"state": "unavailable", "models": []})),
        error: Some(error.into()),
    }
}

/// 响应体累积并执行 1 MiB 上限。分块读取时超限立即失败，不等整个响应落地。
pub(crate) fn push_limited(buffer: &mut Vec<u8>, chunk: &[u8]) -> Result<(), String> {
    if buffer.len() + chunk.len() > MAX_BODY_BYTES {
        return Err("响应超过 1 MiB 限制".to_owned());
    }
    buffer.extend_from_slice(chunk);
    Ok(())
}

/// 只保留状态码：旧错误响应的 body/headers 可能带着鉴权内容，一律不回传。
pub(crate) fn http_status_error(status: u16) -> String {
    format!("HTTP {status}")
}

/// 传输层错误只给稳定类别，不把 reqwest 的 URL 或底层信息带给前端。
pub(crate) fn transport_error(is_timeout: bool, is_connect: bool) -> String {
    if is_timeout {
        "请求超时".to_owned()
    } else if is_connect {
        "连接失败".to_owned()
    } else {
        "请求失败".to_owned()
    }
}

/// 这些键在任何一层 JSON 里都按密钥处理：值置 null，避免模型行里的 `api_key` 泄漏。
const SENSITIVE_KEYS: [&str; 10] = [
    "api_key",
    "apikey",
    "api-key",
    "key",
    "token",
    "secret",
    "password",
    "authorization",
    "auth",
    "access_token",
];

fn is_sensitive_key(key: &str) -> bool {
    let key = key.to_ascii_lowercase();
    SENSITIVE_KEYS.contains(&key.as_str())
}

/// 递归脱敏：敏感键置 null；字符串值额外抹掉 Bearer token 与 URL userinfo。
pub(crate) fn sanitize_value(value: &mut Value) {
    match value {
        Value::Object(map) => {
            for (key, item) in map.iter_mut() {
                if is_sensitive_key(key) {
                    *item = Value::Null;
                } else {
                    sanitize_value(item);
                }
            }
        }
        Value::Array(items) => {
            for item in items {
                sanitize_value(item);
            }
        }
        Value::String(text) => {
            let scrubbed = scrub_text(text);
            if scrubbed != *text {
                *text = scrubbed;
            }
        }
        _ => {}
    }
}

fn scrub_text(text: &str) -> String {
    let without_tokens = scrub_bearer_tokens(text);
    scrub_url_userinfo(&without_tokens)
}

fn scrub_bearer_tokens(text: &str) -> String {
    let lower = text.to_ascii_lowercase();
    let mut out = String::with_capacity(text.len());
    let mut index = 0;
    while index < text.len() {
        if lower[index..].starts_with("bearer") {
            let after = index + "bearer".len();
            if after < text.len() && text.as_bytes()[after].is_ascii_whitespace() {
                let mut end = after + 1;
                while end < text.len() && !text.as_bytes()[end].is_ascii_whitespace() {
                    end += 1;
                }
                out.push_str(&text[index..after]);
                out.push_str(" [redacted]");
                index = end;
                continue;
            }
        }
        let ch = text[index..].chars().next().unwrap_or('\u{fffd}');
        out.push(ch);
        index += ch.len_utf8();
    }
    out
}

fn scrub_url_userinfo(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut index = 0;
    while index < text.len() {
        if text[index..].starts_with("://") {
            out.push_str("://");
            let start = index + 3;
            let mut cursor = start;
            let mut at = None;
            while cursor < text.len() {
                let byte = text.as_bytes()[cursor];
                if byte == b'@' {
                    at = Some(cursor);
                    break;
                }
                if byte.is_ascii_whitespace()
                    || matches!(
                        byte,
                        b'/' | b'"' | b'\'' | b'<' | b'>' | b')' | b']' | b',' | b';'
                    )
                {
                    break;
                }
                cursor += 1;
            }
            index = match at {
                Some(at) => at + 1,
                None => start,
            };
            continue;
        }
        let ch = text[index..].chars().next().unwrap_or('\u{fffd}');
        out.push(ch);
        index += ch.len_utf8();
    }
    out
}

pub(crate) fn unix_millis(now: SystemTime) -> u64 {
    now.duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as u64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn memory_bindings_are_versioned_and_only_project_approved_fields() {
        let payload = json!({"schema_version": 1, "models": [
            {"purpose": "recall", "domain": "embed", "enabled": true, "provider": "gateway", "model_id": "q8", "base_url": "private"},
            {"purpose": "summary", "domain": "llm", "enabled": false, "provider": "unconfigured", "model_id": null}
        ]});
        let result = memory_source(payload.clone(), false);
        assert!(result.available);
        let data = result.data.unwrap();
        assert_eq!(data["gateway_matches_snapshot"], false);
        assert_eq!(data["models"][0]["model_id"], "q8");
        assert!(data["models"][0].get("base_url").is_none());
        let mut invalid = payload;
        invalid["models"][1] = invalid["models"][0].clone();
        assert!(!memory_source(invalid, true).available);
        assert!(!memory_source(json!({"schema_version": 2}), true).available);
    }

    #[test]
    fn snapshot_dto_keeps_per_domain_results_without_outer_gateway_flag() {
        let snapshot = Snapshot {
            checked_at: 1_700_000_000_123,
            gateway: GatewaySnapshot {
                asr: SourceResult::present(json!([{"id": "sensevoice"}])),
                llm: SourceResult::unavailable("HTTP 500"),
                embed: SourceResult::present(json!([])),
                errors: SourceResult::present(json!({"errors": []})),
            },
            intent: SourceResult::present(json!({"models": [{"model_type": "llm", "name": "m"}]})),
            voice: voice_unavailable("语音服务连接中断"),
            memory: SourceResult::unavailable("Memory 状态接口暂不可用"),
        }
        .into_value();

        assert_eq!(snapshot["checked_at"], json!(1_700_000_000_123u64));
        assert!(snapshot["gateway"].get("available").is_none());
        assert_eq!(snapshot["gateway"]["asr"]["available"], json!(true));
        assert_eq!(
            snapshot["gateway"]["asr"]["data"],
            json!([{"id": "sensevoice"}])
        );
        assert_eq!(snapshot["gateway"]["llm"]["available"], json!(false));
        assert_eq!(snapshot["gateway"]["llm"]["data"], Value::Null);
        assert_eq!(snapshot["gateway"]["llm"]["error"], json!("HTTP 500"));
        assert_eq!(snapshot["gateway"]["embed"]["data"], json!([]));
        assert_eq!(snapshot["gateway"]["errors"]["data"], json!({"errors": []}));
        assert_eq!(snapshot["intent"]["data"]["models"][0]["name"], json!("m"));
        assert_eq!(snapshot["voice"]["data"]["state"], json!("unavailable"));
        assert_eq!(snapshot["voice"]["data"]["models"], json!([]));
        assert_eq!(snapshot["voice"]["error"], json!("语音服务连接中断"));
    }

    #[test]
    fn only_loopback_http_bases_are_accepted() {
        for (raw, expected) in [
            ("http://127.0.0.1:18790", "http://127.0.0.1:18790"),
            ("https://127.0.0.1:8765", "https://127.0.0.1:8765"),
            ("http://localhost:8765", "http://localhost:8765"),
            ("https://localhost:9443/", "https://localhost:9443"),
            ("http://[::1]:8765", "http://[::1]:8765"),
            ("HTTP://127.0.0.1", "http://127.0.0.1"),
            ("http://127.0.0.1:18790/api/", "http://127.0.0.1:18790/api"),
        ] {
            assert_eq!(validated_base(raw).unwrap(), expected, "{raw}");
        }
        for raw in [
            "",
            " ",
            "http://",
            "http:///127.0.0.1",
            "ftp://127.0.0.1:8765",
            "http://user@127.0.0.1:8765",
            "http://user:pass@127.0.0.1:8765",
            "http://127.0.0.1@evil.example:8765",
            "http://127.0.0.1.example.com:8765",
            "http://localhost.example.com:18790",
            "http://localhost.",
            "http://0.0.0.0:18790",
            "http://192.168.1.10:18790",
            "http://[::2]:8765",
            "http://127.0.0.1:0",
            "http://127.0.0.1:99999",
            " http://127.0.0.1:18790",
            "http://127.0.0.1:18790 ",
            "http://127.0.0.1:18790?limit=1",
            "http://127.0.0.1:18790#frag",
            "http://127.0.0.1:18790/api//x",
            "file:///tmp/models",
        ] {
            assert!(validated_base(raw).is_err(), "{raw} 不应被接受");
        }
    }

    #[test]
    fn env_override_is_validated_and_named_in_the_error() {
        assert_eq!(
            resolve_base(None, DEFAULT_GATEWAY_BASE, GATEWAY_BASE_ENV).unwrap(),
            DEFAULT_GATEWAY_BASE
        );
        assert_eq!(
            resolve_base(
                Some("http://127.0.0.1:9999"),
                DEFAULT_GATEWAY_BASE,
                GATEWAY_BASE_ENV
            )
            .unwrap(),
            "http://127.0.0.1:9999"
        );
        let error = resolve_base(
            Some("http://10.0.0.2:18790"),
            DEFAULT_GATEWAY_BASE,
            GATEWAY_BASE_ENV,
        )
        .unwrap_err();
        assert!(error.contains(GATEWAY_BASE_ENV), "{error}");
        assert!(error.contains("loopback"), "{error}");
    }

    #[test]
    fn request_plan_is_read_only_and_whitelists_download_queries() {
        let gateway_base = "http://127.0.0.1:18790";
        let intent_base = "http://127.0.0.1:8765";
        let urls = request_urls(gateway_base, intent_base);
        assert_eq!(
            urls,
            vec![
                "http://127.0.0.1:18790/v1/asr/models".to_owned(),
                "http://127.0.0.1:18790/v1/llm/models".to_owned(),
                "http://127.0.0.1:18790/v1/embed/models".to_owned(),
                "http://127.0.0.1:18790/v1/errors/recent?limit=100".to_owned(),
                "http://127.0.0.1:8765/v1/models".to_owned(),
            ]
        );

        // GET .../download 是查询接口，只允许 asr 模型列表里可管理模型的下载状态。
        let mut allowed = urls.clone();
        allowed.push(asr_download_url(gateway_base, "sensevoice"));
        for url in &allowed {
            let whitelisted = url.ends_with("/v1/asr/models")
                || url.ends_with("/v1/llm/models")
                || url.ends_with("/v1/embed/models")
                || url.ends_with("/v1/errors/recent?limit=100")
                || url.ends_with("/v1/models")
                || (url.contains("/v1/asr/models/") && url.ends_with("/download"));
            assert!(whitelisted, "{url} 不在只读白名单里");
            if url.contains("download") {
                assert!(
                    url.starts_with("http://127.0.0.1:18790/v1/asr/models/")
                        && url.ends_with("/download"),
                    "{url} 只能是 ASR 下载状态查询"
                );
            }
            // 按路径段比较：`download` 不能因为含子串 "load" 被误判。
            for segment in url.split(|ch: char| matches!(ch, '/' | '?' | '&' | '=')) {
                assert!(
                    !matches!(
                        segment,
                        "load" | "warmup" | "warm-up" | "inference" | "start" | "stop"
                    ),
                    "{url} 含只读之外的路径段 {segment}"
                );
            }
        }
    }

    #[test]
    fn asr_download_url_encodes_model_ids() {
        assert_eq!(
            asr_download_url("http://127.0.0.1:18790", "sensevoice"),
            "http://127.0.0.1:18790/v1/asr/models/sensevoice/download"
        );
        assert_eq!(
            asr_download_url("http://127.0.0.1:18790", "a/b?c d"),
            "http://127.0.0.1:18790/v1/asr/models/a%2Fb%3Fc%20d/download"
        );
        assert_eq!(
            asr_download_url("http://127.0.0.1:18790", "模型"),
            "http://127.0.0.1:18790/v1/asr/models/%E6%A8%A1%E5%9E%8B/download"
        );
    }

    #[test]
    fn asr_candidates_only_pick_manageable_rows_and_stop_at_the_limit() {
        let rows = vec![
            json!({"id": "sensevoice", "downloaded": false}),
            json!({"id": "external", "downloaded": null}),
            json!({"id": "no-flag"}),
            json!({"id": "loaded", "downloaded": true}),
        ];
        assert_eq!(
            asr_download_candidates(&rows, ASR_DOWNLOAD_QUERY_LIMIT),
            vec![(0, "sensevoice".to_owned()), (3, "loaded".to_owned())]
        );
        assert_eq!(
            asr_download_candidates(&rows, 1),
            vec![(0, "sensevoice".to_owned())]
        );
        assert!(asr_download_candidates(&rows, 0).is_empty());
        assert!(asr_download_candidates(&[json!({"id": "", "downloaded": true})], 8).is_empty());
    }

    #[test]
    fn download_status_merges_progress_and_error_without_overwriting_loaded() {
        let mut downloading = json!({"id": "sensevoice", "loaded": false, "downloaded": false});
        merge_asr_download(
            &mut downloading,
            &json!({"status": "downloading", "progress": 0.42, "error_message": null}),
        );
        assert_eq!(downloading["status"], json!("downloading"));
        assert_eq!(downloading["download_progress"], json!(0.42));
        assert_eq!(downloading["download_status_available"], json!(true));

        let mut failed = json!({"id": "sensevoice", "loaded": false, "downloaded": false});
        merge_asr_download(
            &mut failed,
            &json!({"status": "error", "progress": 0.3, "error_message": "下载校验失败"}),
        );
        assert_eq!(failed["status"], json!("error"));
        assert_eq!(failed["error_message"], json!("下载校验失败"));
        assert_eq!(failed["download_error"], json!("下载校验失败"));

        // loaded 是更强的事实：不写下载状态，也不把历史错误贴上来。
        let mut loaded = json!({"id": "sensevoice", "loaded": true, "downloaded": true});
        merge_asr_download(
            &mut loaded,
            &json!({"status": "error", "progress": 1.0, "error_message": "旧失败"}),
        );
        assert_eq!(loaded.get("status"), None);
        assert_eq!(loaded.get("error_message"), None);
        assert_eq!(loaded["download_progress"], json!(1.0));
        assert_eq!(loaded["download_status_available"], json!(true));
    }

    #[test]
    fn failed_download_lookup_keeps_the_row_and_marks_it_pending() {
        let mut row = json!({"id": "sensevoice", "loaded": false, "downloaded": false});
        mark_download_status_unavailable(&mut row);
        assert_eq!(row["download_status_available"], json!(false));
        assert_eq!(row["downloaded"], json!(false));
        assert_eq!(row.get("status"), None);
        assert_eq!(row["id"], json!("sensevoice"));

        // 坏响应同样只降级成待确认，不新增状态。
        let mut malformed = json!({"id": "sensevoice", "downloaded": false});
        merge_asr_download(&mut malformed, &json!(["not", "an", "object"]));
        assert_eq!(malformed["download_status_available"], json!(false));
        assert_eq!(malformed.get("status"), None);
    }

    #[test]
    fn gateway_domains_are_the_three_read_only_lists() {
        assert_eq!(GATEWAY_DOMAINS, ["asr", "llm", "embed"]);
    }

    #[test]
    fn invalid_payloads_fail_their_own_source_only() {
        let bad_array = model_array_source(Ok(json!({"models": []})));
        assert!(!bad_array.available);
        assert_eq!(bad_array.data, None);
        assert_eq!(bad_array.error.as_deref(), Some("模型列表格式无效"));

        let bad_errors = errors_source(Ok(json!([{"code": "x"}])));
        assert!(!bad_errors.available);
        assert_eq!(bad_errors.error.as_deref(), Some("错误列表格式无效"));

        let bad_intent = intent_source(Ok(json!({"actions": []})));
        assert!(!bad_intent.available);
        assert_eq!(bad_intent.error.as_deref(), Some("Intent 模型描述格式无效"));

        assert!(model_array_source(Ok(json!([]))).available);
        assert!(errors_source(Ok(json!({"errors": []}))).available);
        assert!(intent_source(Ok(json!({"models": []}))).available);
    }

    #[test]
    fn voice_ok_payload_is_passed_through_and_unsupported_voice_is_unknown() {
        let ok = voice_source(Ok(json!({
            "event": "model_status",
            "ok": true,
            "audio_online": false,
            "preparation": {"state": "installed", "updated_at": null},
            "models": [{"id": "xiaojin-kws", "state": "installed"}],
        })));
        assert!(ok.available);
        assert_eq!(ok.data.as_ref().unwrap()["audio_online"], json!(false));
        assert_eq!(
            ok.data.as_ref().unwrap()["models"][0]["id"],
            json!("xiaojin-kws")
        );
        assert_eq!(ok.error, None);

        let rejected = voice_source(Ok(
            json!({"event": "model_status", "ok": false, "code": "BAD_COMMAND"}),
        ));
        assert!(!rejected.available);
        assert_eq!(rejected.error.as_deref(), Some("BAD_COMMAND"));
        assert!(rejected.data.is_some(), "失败原因仍要留给前端展示");

        let missing = voice_source(Err("语音命令超时".to_owned()));
        assert!(!missing.available);
        assert_eq!(
            missing.data.as_ref().unwrap(),
            &json!({"state": "unavailable", "models": []})
        );
        assert_eq!(missing.error.as_deref(), Some("语音命令超时"));
    }

    #[test]
    fn response_body_limit_fails_fast_at_one_mib() {
        let mut buffer = Vec::new();
        push_limited(&mut buffer, &vec![b'a'; MAX_BODY_BYTES]).unwrap();
        assert_eq!(buffer.len(), MAX_BODY_BYTES);
        let error = push_limited(&mut buffer, b"x").unwrap_err();
        assert!(error.contains("1 MiB"), "{error}");

        let mut small = Vec::new();
        push_limited(&mut small, b"{\"ok\":true}").unwrap();
        assert_eq!(small, b"{\"ok\":true}");
    }

    #[test]
    fn http_failures_never_echo_response_bodies_and_keep_stable_categories() {
        assert_eq!(http_status_error(401), "HTTP 401");
        assert_eq!(http_status_error(502), "HTTP 502");
        assert_eq!(transport_error(true, false), "请求超时");
        assert_eq!(transport_error(false, true), "连接失败");
        assert_eq!(transport_error(false, false), "请求失败");
    }

    #[test]
    fn secrets_are_redacted_recursively_without_dropping_model_fields() {
        let mut value = json!({
            "id": "qwen3-0.6b",
            "status": "downloaded",
            "api_key": "sk-live-secret",
            "nested": {"Authorization": "Bearer abc.def", "url": "https://user:pass@example.com/model.gguf"},
            "errors": [{"message": "upstream said Bearer leak-me", "code": "boom"}],
        });
        sanitize_value(&mut value);

        let serialized = value.to_string();
        for leaked in ["sk-live-secret", "abc.def", "user:pass", "leak-me"] {
            assert!(
                !serialized.contains(leaked),
                "{leaked} 不应出现在输出里：{serialized}"
            );
        }
        assert_eq!(value["id"], json!("qwen3-0.6b"));
        assert_eq!(value["status"], json!("downloaded"));
        assert_eq!(value["api_key"], Value::Null);
        assert_eq!(value["nested"]["Authorization"], Value::Null);
        assert_eq!(
            value["nested"]["url"],
            json!("https://example.com/model.gguf")
        );
        assert_eq!(value["errors"][0]["code"], json!("boom"));
        assert_eq!(
            value["errors"][0]["message"],
            json!("upstream said Bearer [redacted]")
        );
    }

    #[test]
    fn budgets_keep_sources_bounded_by_the_total_and_cache_ttl_is_three_seconds() {
        assert!(SOURCE_TIMEOUT < TOTAL_TIMEOUT);
        assert_eq!(CACHE_TTL, Duration::from_secs(3));
        assert_eq!(MAX_BODY_BYTES, 1024 * 1024);
    }

    #[test]
    fn checked_at_is_unix_milliseconds() {
        assert_eq!(
            unix_millis(UNIX_EPOCH + Duration::from_millis(1_700_000_000_123)),
            1_700_000_000_123
        );
        assert_eq!(unix_millis(UNIX_EPOCH - Duration::from_secs(1)), 0);
    }
}
