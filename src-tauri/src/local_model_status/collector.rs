//! 只读采集核心：Gateway / Intent / Voice 的并发查询、预算与共享缓存。
//!
//! 这一层不依赖 tauri，宿主适配（tauri command、Voice 入口）留在父模块
//! `local_model_status.rs`。测试都在这里，宿主回归脚本用 `#[path]` 引用本文件，
//! 只编译本模块和 `contract.rs`，不构建整个 GUI。
//!
//! 只读 GET，入口见 [`contract`]：Gateway `/v1/{asr,llm,embed}/models` +
//! `/v1/errors/recent`，Intent `/v1/models`。不触发加载/预热/推理。
//!
//! 预算：每个来源先按 `source_budget`（2s）限时，再被“本次开始 + total_budget”
//! （3s）的截止时间钳制。两层都是每路各自降级，已经成功的结果不会被总截止丢弃。

use super::contract::{
    asr_download_candidates, asr_download_url, errors_source, errors_url, gateway_domain_urls,
    http_status_error, intent_models_url, intent_source, mark_download_status_unavailable,
    merge_asr_download, model_array_source, push_limited, resolve_base, sanitize_value,
    transport_error, unix_millis, voice_source, voice_unavailable, GatewaySnapshot, Snapshot,
    SourceResult, ASR_DOWNLOAD_QUERY_LIMIT, CACHE_TTL, DEFAULT_GATEWAY_BASE, DEFAULT_INTENT_BASE,
    GATEWAY_BASE_ENV, INTENT_BASE_ENV, SOURCE_TIMEOUT, TOTAL_TIMEOUT,
};
use serde_json::Value;
use std::future::Future;
use std::time::{Duration, Instant, SystemTime};
use tokio::sync::Mutex;
use tokio::time::timeout;

type Cache = Mutex<Option<(Instant, Value)>>;

static CACHE: std::sync::OnceLock<Cache> = std::sync::OnceLock::new();

/// 生产入口：3s 共享缓存 + 默认预算。语音由宿主适配层注入，采集层不直接连 Socket。
pub(crate) async fn cached_snapshot(
    voice: impl Future<Output = Result<Value, String>>,
    memory: impl Future<Output = Result<Value, String>>,
) -> Value {
    let cache = CACHE.get_or_init(|| Mutex::new(None));
    cached_with(cache, CACHE_TTL, build_snapshot(voice, memory)).await
}

async fn build_snapshot(
    voice: impl Future<Output = Result<Value, String>>,
    memory: impl Future<Output = Result<Value, String>>,
) -> Value {
    build_snapshot_with_memory(
        voice,
        memory,
        SOURCE_TIMEOUT,
        TOTAL_TIMEOUT,
        resolve_base(
            std::env::var(GATEWAY_BASE_ENV).ok().as_deref(),
            DEFAULT_GATEWAY_BASE,
            GATEWAY_BASE_ENV,
        ),
        resolve_base(
            std::env::var(INTENT_BASE_ENV).ok().as_deref(),
            DEFAULT_INTENT_BASE,
            INTENT_BASE_ENV,
        ),
    )
    .await
}

/// 锁住整个构建过程：后到的窗口等前一个完成，命中 TTL 就直接复用。
async fn cached_with(cache: &Cache, ttl: Duration, build: impl Future<Output = Value>) -> Value {
    let mut guard = cache.lock().await;
    if let Some((cached_at, value)) = guard.as_ref() {
        if cached_at.elapsed() < ttl {
            return value.clone();
        }
    }
    let value = build.await;
    *guard = Some((Instant::now(), value.clone()));
    value
}

#[cfg(test)]
async fn build_snapshot_with(
    voice: impl Future<Output = Result<Value, String>>,
    source_budget: Duration,
    total_budget: Duration,
    gateway_base: Result<String, String>,
    intent_base: Result<String, String>,
) -> Value {
    build_snapshot_with_memory(
        voice,
        std::future::ready(Err("Memory 状态接口暂不可用".into())),
        source_budget,
        total_budget,
        gateway_base,
        intent_base,
    )
    .await
}

async fn build_snapshot_with_memory(
    voice: impl Future<Output = Result<Value, String>>,
    memory: impl Future<Output = Result<Value, String>>,
    source_budget: Duration,
    total_budget: Duration,
    gateway_base: Result<String, String>,
    intent_base: Result<String, String>,
) -> Value {
    let checked_at = unix_millis(SystemTime::now());
    let deadline = Instant::now() + total_budget;
    let client = http_client().ok();

    let gateway = async {
        match (&client, &gateway_base) {
            (Some(client), Ok(base)) => fetch_gateway(client, base, source_budget, deadline).await,
            (None, _) => GatewaySnapshot::unavailable("HTTP 客户端不可用"),
            (_, Err(error)) => GatewaySnapshot::unavailable(error.clone()),
        }
    };
    let intent = async {
        match (&client, &intent_base) {
            (Some(client), Ok(base)) => intent_source(
                timed_json(client, &intent_models_url(base), source_budget, deadline).await,
            ),
            (None, _) => SourceResult::unavailable("HTTP 客户端不可用"),
            (_, Err(error)) => SourceResult::unavailable(error.clone()),
        }
    };
    let voice = async {
        // 语音也受总截止约束，但只降级自己，不连坐已成功的 Gateway/Intent。
        let budget = budget_until(source_budget, deadline);
        match timeout(budget, voice).await {
            Ok(result) => voice_source(result),
            Err(_) => voice_unavailable(transport_error(true, false)),
        }
    };

    let memory = async {
        let matched = gateway_base.as_deref() == Ok(DEFAULT_GATEWAY_BASE);
        match timeout(budget_until(source_budget, deadline), memory).await {
            Ok(Ok(value)) => super::contract::memory_source(value, matched),
            Ok(Err(_)) => SourceResult::unavailable("Memory 状态接口暂不可用"),
            Err(_) => SourceResult::unavailable(transport_error(true, false)),
        }
    };
    let (gateway, intent, voice, memory) = tokio::join!(gateway, intent, voice, memory);
    Snapshot {
        checked_at,
        gateway,
        intent,
        voice,
        memory,
    }
    .into_value()
}

/// 单路预算与总截止取小；已过期就返回零预算，立刻按超时降级。
fn budget_until(source_budget: Duration, deadline: Instant) -> Duration {
    source_budget.min(deadline.saturating_duration_since(Instant::now()))
}

async fn fetch_gateway(
    client: &reqwest::Client,
    base: &str,
    source_budget: Duration,
    deadline: Instant,
) -> GatewaySnapshot {
    let [asr_url, llm, embed] = gateway_domain_urls(base);
    let errors = errors_url(base);
    let (asr, llm, embed, errors) = tokio::join!(
        fetch_asr_models(client, base, &asr_url, source_budget, deadline),
        timed_json(client, &llm, source_budget, deadline),
        timed_json(client, &embed, source_budget, deadline),
        timed_json(client, &errors, source_budget, deadline),
    );
    GatewaySnapshot {
        asr: model_array_source(asr),
        llm: model_array_source(llm),
        embed: model_array_source(embed),
        errors: errors_source(errors),
    }
}

/// ASR 列表只给 `downloaded`/`loaded` 布尔，补一次逐模型的下载状态查询（只读 GET）。
///
/// 只查列表里 `downloaded` 非 null 的可管理模型（硬上限 [`ASR_DOWNLOAD_QUERY_LIMIT`]），
/// 不扫预设目录。查询失败/404 的单项保留原行，只标记 `download_status_available:false`，
/// 既不抹掉整个列表，也不编造 missing。
async fn fetch_asr_models(
    client: &reqwest::Client,
    base: &str,
    list_url: &str,
    source_budget: Duration,
    deadline: Instant,
) -> Result<Value, String> {
    let list = timed_json(client, list_url, source_budget, deadline).await?;
    let Some(rows) = list.as_array() else {
        return Ok(list);
    };
    let candidates = asr_download_candidates(rows, ASR_DOWNLOAD_QUERY_LIMIT);
    if candidates.is_empty() {
        return Ok(list);
    }
    let mut rows = rows.clone();
    // 并发查询：每个请求的预算都是 min(单路预算, 距总截止剩余)，不会叠加成 N × 2s。
    let mut queries = tokio::task::JoinSet::new();
    for (index, model_id) in candidates {
        let client = client.clone();
        let url = asr_download_url(base, &model_id);
        queries.spawn(async move {
            (
                index,
                timed_json(&client, &url, source_budget, deadline).await,
            )
        });
    }
    while let Some(joined) = queries.join_next().await {
        let Ok((index, outcome)) = joined else {
            continue;
        };
        match outcome {
            Ok(download) => merge_asr_download(&mut rows[index], &download),
            Err(_) => mark_download_status_unavailable(&mut rows[index]),
        }
    }
    Ok(Value::Array(rows))
}

async fn timed_json(
    client: &reqwest::Client,
    url: &str,
    source_budget: Duration,
    deadline: Instant,
) -> Result<Value, String> {
    match timeout(budget_until(source_budget, deadline), get_json(client, url)).await {
        Ok(result) => result,
        Err(_) => Err(transport_error(true, false)),
    }
}

async fn get_json(client: &reqwest::Client, url: &str) -> Result<Value, String> {
    let mut response = client.get(url).send().await.map_err(reqwest_transport)?;
    let status = response.status();
    if !status.is_success() {
        // 旧错误响应的 body/header 可能带鉴权内容，只回状态码。
        return Err(http_status_error(status.as_u16()));
    }
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(reqwest_transport)? {
        push_limited(&mut body, &chunk)?;
    }
    let mut value: Value = serde_json::from_slice(&body)
        .map_err(|_| format!("HTTP {}: 响应不是 JSON", status.as_u16()))?;
    sanitize_value(&mut value);
    Ok(value)
}

fn http_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        // 本机入口不能走环境里的代理，也不能跟随重定向。
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(1))
        .build()
        .map_err(reqwest_transport)
}

fn reqwest_transport(error: reqwest::Error) -> String {
    transport_error(error.is_timeout(), error.is_connect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::{TcpListener, TcpStream};

    struct TestResponse {
        path: String,
        status: u16,
        body: String,
        location: Option<String>,
        delay: Option<Duration>,
    }

    fn json_route(path: &str, status: u16, body: &str) -> TestResponse {
        TestResponse {
            path: path.to_owned(),
            status,
            body: body.to_owned(),
            location: None,
            delay: None,
        }
    }

    fn delayed_route(path: &str, status: u16, body: &str, delay: Duration) -> TestResponse {
        TestResponse {
            delay: Some(delay),
            ..json_route(path, status, body)
        }
    }

    fn redirect_route(path: &str, location: String) -> TestResponse {
        TestResponse {
            path: path.to_owned(),
            status: 302,
            body: "{}".to_owned(),
            location: Some(location),
            delay: None,
        }
    }

    struct TestServer {
        base: String,
        requests: Arc<std::sync::Mutex<Vec<(String, String)>>>,
        task: tokio::task::JoinHandle<()>,
    }

    impl Drop for TestServer {
        fn drop(&mut self) {
            self.task.abort();
        }
    }

    /// 最小本机 HTTP 服务：每连接一个任务（延迟不会阻塞其它请求），按 path 返回固定响应。
    async fn spawn_server(responses: Vec<TestResponse>) -> TestServer {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let requests = Arc::new(std::sync::Mutex::new(Vec::new()));
        let recorded = requests.clone();
        let responses = Arc::new(responses);
        let task = tokio::spawn(async move {
            loop {
                let Ok((socket, _)) = listener.accept().await else {
                    break;
                };
                let recorded = recorded.clone();
                let responses = responses.clone();
                tokio::spawn(handle_connection(socket, recorded, responses));
            }
        });
        TestServer {
            base: format!("http://{address}"),
            requests,
            task,
        }
    }

    async fn handle_connection(
        mut socket: TcpStream,
        recorded: Arc<std::sync::Mutex<Vec<(String, String)>>>,
        responses: Arc<Vec<TestResponse>>,
    ) {
        let mut buffer = Vec::new();
        let mut chunk = [0u8; 1024];
        loop {
            match socket.read(&mut chunk).await {
                Ok(0) => break,
                Ok(read) => {
                    buffer.extend_from_slice(&chunk[..read]);
                    if buffer.windows(4).any(|window| window == b"\r\n\r\n")
                        || buffer.len() > 64 * 1024
                    {
                        break;
                    }
                }
                Err(_) => break,
            }
        }
        let request = String::from_utf8_lossy(&buffer);
        let mut first = request.lines().next().unwrap_or_default().split(' ');
        let method = first.next().unwrap_or_default().to_owned();
        let path = first.next().unwrap_or_default().to_owned();
        if let Ok(mut recorded) = recorded.lock() {
            recorded.push((method, path.clone()));
        }
        let matched = responses.iter().find(|response| response.path == path);
        if let Some(delay) = matched.and_then(|response| response.delay) {
            tokio::time::sleep(delay).await;
        }
        let (status, body, location) = match matched {
            Some(response) => (
                response.status,
                response.body.clone(),
                response.location.clone(),
            ),
            None => (404, "{}".to_owned(), None),
        };
        let mut head = format!(
            "HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n",
            body.len()
        );
        if let Some(location) = location {
            head.push_str(&format!("Location: {location}\r\n"));
        }
        head.push_str("\r\n");
        let _ = socket.write_all(head.as_bytes()).await;
        let _ = socket.write_all(body.as_bytes()).await;
        let _ = socket.shutdown().await;
    }

    fn recorded(server: &TestServer) -> Vec<(String, String)> {
        server.requests.lock().unwrap().clone()
    }

    #[tokio::test]
    async fn snapshot_aggregates_every_source_with_get_only_and_redaction() {
        let gateway = spawn_server(vec![
            json_route("/v1/asr/models", 200, r#"[{"id":"asr-a"}]"#),
            json_route(
                "/v1/llm/models",
                200,
                r#"[{"id":"llm-a","api_key":"sk-live-secret"}]"#,
            ),
            json_route("/v1/embed/models", 200, r#"[{"id":"embed-a"}]"#),
            json_route("/v1/errors/recent?limit=100", 200, r#"{"errors":[]}"#),
        ])
        .await;
        let intent = spawn_server(vec![json_route(
            "/v1/models",
            200,
            r#"{"models":[{"model_type":"llm","name":"m"}]}"#,
        )])
        .await;

        let snapshot = build_snapshot_with(
            async {
                Ok(json!({
                    "event": "model_status",
                    "ok": true,
                    "audio_online": false,
                    "models": [{"id": "xiaojin-kws", "state": "installed"}],
                }))
            },
            Duration::from_millis(500),
            Duration::from_millis(1_000),
            Ok(gateway.base.clone()),
            Ok(intent.base.clone()),
        )
        .await;

        assert!(snapshot["checked_at"].as_u64().unwrap() > 0);
        assert!(snapshot["gateway"].get("available").is_none());
        assert_eq!(snapshot["gateway"]["asr"]["data"][0]["id"], json!("asr-a"));
        assert_eq!(snapshot["gateway"]["llm"]["data"][0]["id"], json!("llm-a"));
        assert_eq!(
            snapshot["gateway"]["llm"]["data"][0]["api_key"],
            Value::Null
        );
        assert_eq!(
            snapshot["gateway"]["embed"]["data"][0]["id"],
            json!("embed-a")
        );
        assert_eq!(snapshot["gateway"]["errors"]["data"], json!({"errors": []}));
        assert_eq!(snapshot["intent"]["data"]["models"][0]["name"], json!("m"));
        assert_eq!(
            snapshot["voice"]["data"]["models"][0]["id"],
            json!("xiaojin-kws")
        );
        assert!(!snapshot.to_string().contains("sk-live-secret"));

        let gateway_requests = recorded(&gateway);
        assert!(
            gateway_requests.iter().all(|(method, _)| method == "GET"),
            "{gateway_requests:?}"
        );
        let mut paths: Vec<String> = gateway_requests
            .iter()
            .map(|(_, path)| path.clone())
            .collect();
        paths.sort();
        assert_eq!(
            paths,
            vec![
                "/v1/asr/models".to_owned(),
                "/v1/embed/models".to_owned(),
                "/v1/errors/recent?limit=100".to_owned(),
                "/v1/llm/models".to_owned(),
            ]
        );
        for (_, path) in &gateway_requests {
            let whitelisted = path.ends_with("/v1/asr/models")
                || path.ends_with("/v1/llm/models")
                || path.ends_with("/v1/embed/models")
                || path.ends_with("/v1/errors/recent?limit=100")
                || (path.contains("/v1/asr/models/") && path.ends_with("/download"));
            assert!(whitelisted, "{path} 不在只读白名单里");
            // 按路径段比较：`download` 不能因为含子串 "load" 被误判。
            for segment in path.split(|ch: char| matches!(ch, '/' | '?' | '&' | '=')) {
                assert!(
                    !matches!(segment, "load" | "warmup" | "inference" | "start" | "stop"),
                    "{path} 含只读之外的路径段 {segment}"
                );
            }
        }
        assert_eq!(
            recorded(&intent),
            vec![("GET".to_owned(), "/v1/models".to_owned())]
        );
    }

    #[tokio::test]
    async fn one_failed_domain_keeps_the_other_sources() {
        let gateway = spawn_server(vec![
            json_route("/v1/asr/models", 200, r#"[{"id":"asr-a"}]"#),
            json_route(
                "/v1/llm/models",
                500,
                r#"{"message":"Authorization: Bearer leak-me"}"#,
            ),
            json_route("/v1/embed/models", 200, r#"[{"id":"embed-a"}]"#),
            json_route("/v1/errors/recent?limit=100", 200, r#"{"errors":[]}"#),
        ])
        .await;
        let closed = {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            listener.local_addr().unwrap()
        };

        let snapshot = build_snapshot_with(
            async { Err("语音服务连接中断".to_owned()) },
            Duration::from_millis(500),
            Duration::from_millis(1_000),
            Ok(gateway.base.clone()),
            Ok(format!("http://{closed}")),
        )
        .await;

        let asr = &snapshot["gateway"]["asr"];
        assert!(asr["available"].as_bool().unwrap());
        assert_eq!(asr["data"][0]["id"], json!("asr-a"));

        let llm = &snapshot["gateway"]["llm"];
        assert!(!llm["available"].as_bool().unwrap());
        assert_eq!(llm["data"], Value::Null);
        assert_eq!(llm["error"], json!("HTTP 500"));
        assert!(!snapshot.to_string().contains("leak-me"));

        assert!(snapshot["gateway"]["embed"]["available"].as_bool().unwrap());
        assert!(snapshot["gateway"]["errors"]["available"]
            .as_bool()
            .unwrap());
        assert!(!snapshot["intent"]["available"].as_bool().unwrap());
        assert_eq!(snapshot["intent"]["error"], json!("连接失败"));
        assert_eq!(snapshot["intent"]["data"], Value::Null);

        assert!(!snapshot["voice"]["available"].as_bool().unwrap());
        assert_eq!(
            snapshot["voice"]["data"],
            json!({"state": "unavailable", "models": []})
        );
        let voice_text = snapshot["voice"].to_string();
        assert!(!voice_text.contains("xiaojin-kws"));
        assert!(!voice_text.contains("silero-vad"));
    }

    #[tokio::test]
    async fn a_stalled_gateway_times_out_without_blocking_intent() {
        let stalled = Duration::from_millis(500);
        let gateway = spawn_server(vec![
            delayed_route("/v1/asr/models", 200, "[]", stalled),
            delayed_route("/v1/llm/models", 200, "[]", stalled),
            delayed_route("/v1/embed/models", 200, "[]", stalled),
            delayed_route(
                "/v1/errors/recent?limit=100",
                200,
                r#"{"errors":[]}"#,
                stalled,
            ),
        ])
        .await;
        let intent = spawn_server(vec![json_route("/v1/models", 200, r#"{"models":[]}"#)]).await;

        let started = Instant::now();
        let snapshot = build_snapshot_with(
            async { Err("语音命令超时".to_owned()) },
            Duration::from_millis(80),
            Duration::from_millis(1_000),
            Ok(gateway.base.clone()),
            Ok(intent.base.clone()),
        )
        .await;

        assert!(
            started.elapsed() < Duration::from_millis(900),
            "超时必须快速返回，实际 {:?}",
            started.elapsed()
        );
        for domain in ["asr", "llm", "embed", "errors"] {
            assert_eq!(
                snapshot["gateway"][domain]["error"],
                json!("请求超时"),
                "{domain}"
            );
            assert!(
                !snapshot["gateway"][domain]["available"].as_bool().unwrap(),
                "{domain}"
            );
        }
        assert!(snapshot["intent"]["available"].as_bool().unwrap());
    }

    #[tokio::test]
    async fn total_budget_bounds_slow_sources_and_keeps_fast_results() {
        let slow = Duration::from_millis(500);
        let gateway = spawn_server(vec![
            json_route("/v1/asr/models", 200, r#"[{"id":"asr-a"}]"#),
            delayed_route("/v1/llm/models", 200, "[]", slow),
            delayed_route("/v1/embed/models", 200, "[]", slow),
            delayed_route("/v1/errors/recent?limit=100", 200, r#"{"errors":[]}"#, slow),
        ])
        .await;
        let intent = spawn_server(vec![json_route("/v1/models", 200, r#"{"models":[]}"#)]).await;

        let started = Instant::now();
        let snapshot = build_snapshot_with(
            async { Err("语音不可用".to_owned()) },
            Duration::from_secs(5),
            Duration::from_millis(80),
            Ok(gateway.base.clone()),
            Ok(intent.base.clone()),
        )
        .await;

        assert!(
            started.elapsed() < Duration::from_millis(600),
            "总预算必须给整批封顶（单路 5s、总 80ms），实际 {:?}",
            started.elapsed()
        );
        // 已经成功的来源必须保留，不能被总截止抹掉。
        assert!(snapshot["gateway"]["asr"]["available"].as_bool().unwrap());
        assert_eq!(snapshot["gateway"]["asr"]["data"][0]["id"], json!("asr-a"));
        assert!(snapshot["intent"]["available"].as_bool().unwrap());
        for domain in ["llm", "embed", "errors"] {
            assert!(!snapshot["gateway"][domain]["available"].as_bool().unwrap());
            assert_eq!(
                snapshot["gateway"][domain]["error"],
                json!("请求超时"),
                "{domain}"
            );
        }
    }

    #[tokio::test]
    async fn a_hung_memory_adapter_only_degrades_memory() {
        let intent = spawn_server(vec![json_route("/v1/models", 200, r#"{"models":[]}"#)]).await;
        let snapshot = build_snapshot_with_memory(
            async { Err("Voice unavailable".into()) },
            std::future::pending(),
            Duration::from_millis(150),
            Duration::from_millis(500),
            Err("Gateway unavailable".into()),
            Ok(intent.base.clone()),
        )
        .await;
        assert_eq!(snapshot["intent"]["available"], true);
        assert_eq!(snapshot["memory"]["available"], false);
        assert_eq!(snapshot["memory"]["error"], "请求超时");
    }

    #[tokio::test]
    async fn a_hung_voice_command_does_not_erase_gateway_and_intent() {
        let gateway = spawn_server(vec![
            json_route("/v1/asr/models", 200, r#"[{"id":"asr-a"}]"#),
            json_route("/v1/llm/models", 200, r#"[]"#),
            json_route("/v1/embed/models", 200, r#"[]"#),
            json_route("/v1/errors/recent?limit=100", 200, r#"{"errors":[]}"#),
        ])
        .await;
        let intent = spawn_server(vec![json_route("/v1/models", 200, r#"{"models":[]}"#)]).await;

        let started = Instant::now();
        let snapshot = build_snapshot_with(
            async {
                tokio::time::sleep(Duration::from_secs(10)).await;
                Ok(json!({"event": "model_status", "ok": true, "models": []}))
            },
            Duration::from_millis(50),
            Duration::from_millis(500),
            Ok(gateway.base.clone()),
            Ok(intent.base.clone()),
        )
        .await;

        assert!(
            started.elapsed() < Duration::from_millis(400),
            "语音卡死不能拖过预算，实际 {:?}",
            started.elapsed()
        );
        assert!(snapshot["gateway"]["asr"]["available"].as_bool().unwrap());
        assert!(snapshot["intent"]["available"].as_bool().unwrap());
        assert!(!snapshot["voice"]["available"].as_bool().unwrap());
        assert_eq!(snapshot["voice"]["error"], json!("请求超时"));
    }

    #[tokio::test]
    async fn redirects_are_reported_but_never_followed() {
        let target = spawn_server(vec![json_route(
            "/v1/asr/models",
            200,
            r#"[{"id":"redirected"}]"#,
        )])
        .await;
        let redirect = spawn_server(vec![
            redirect_route("/v1/asr/models", target.base.clone()),
            redirect_route("/v1/llm/models", target.base.clone()),
            redirect_route("/v1/embed/models", target.base.clone()),
            redirect_route("/v1/errors/recent?limit=100", target.base.clone()),
            redirect_route("/v1/models", target.base.clone()),
        ])
        .await;

        let snapshot = build_snapshot_with(
            async { Err("语音不可用".to_owned()) },
            Duration::from_millis(500),
            Duration::from_millis(1_000),
            Ok(redirect.base.clone()),
            Ok(redirect.base.clone()),
        )
        .await;

        for domain in ["asr", "llm", "embed", "errors"] {
            assert_eq!(snapshot["gateway"][domain]["error"], json!("HTTP 302"));
        }
        assert_eq!(snapshot["intent"]["error"], json!("HTTP 302"));
        assert!(
            recorded(&target).is_empty(),
            "不得跟随重定向到第二跳：{:?}",
            recorded(&target)
        );
    }

    #[tokio::test]
    async fn invalid_env_override_degrades_only_its_own_source() {
        let intent = spawn_server(vec![json_route("/v1/models", 200, r#"{"models":[]}"#)]).await;

        let snapshot = build_snapshot_with(
            async { Err("语音不可用".to_owned()) },
            Duration::from_millis(500),
            Duration::from_millis(1_000),
            Err("BIBIT_GUI_AI_GATEWAY_URL 无效：入口地址必须是本机 loopback".to_owned()),
            Ok(intent.base.clone()),
        )
        .await;

        for domain in ["asr", "llm", "embed", "errors"] {
            assert_eq!(
                snapshot["gateway"][domain]["error"],
                json!("BIBIT_GUI_AI_GATEWAY_URL 无效：入口地址必须是本机 loopback")
            );
        }
        assert!(snapshot["intent"]["available"].as_bool().unwrap());
    }

    #[tokio::test]
    async fn cache_coalesces_concurrent_windows_and_expires_after_the_ttl() {
        let cache: Cache = Mutex::new(None);
        let builds = Arc::new(AtomicUsize::new(0));
        let ttl = Duration::from_millis(30);

        let first_builds = builds.clone();
        let first = cached_with(&cache, ttl, async move {
            first_builds.fetch_add(1, Ordering::SeqCst);
            tokio::time::sleep(Duration::from_millis(10)).await;
            json!({"n": 1})
        });
        let second_builds = builds.clone();
        let second = cached_with(&cache, ttl, async move {
            second_builds.fetch_add(1, Ordering::SeqCst);
            json!({"n": 2})
        });
        let (first_value, second_value) = tokio::join!(first, second);
        assert_eq!(builds.load(Ordering::SeqCst), 1, "并发窗口只应构建一次");
        assert_eq!(first_value, json!({"n": 1}));
        assert_eq!(second_value, first_value);

        tokio::time::sleep(Duration::from_millis(60)).await;
        let third_builds = builds.clone();
        let third = cached_with(&cache, ttl, async move {
            third_builds.fetch_add(1, Ordering::SeqCst);
            json!({"n": 3})
        })
        .await;
        assert_eq!(builds.load(Ordering::SeqCst), 2);
        assert_eq!(third, json!({"n": 3}));
    }

    #[tokio::test]
    async fn asr_download_status_is_merged_for_manageable_models_only() {
        let gateway = spawn_server(vec![
            json_route(
                "/v1/asr/models",
                200,
                r#"[
                    {"id":"sensevoice","name":"SenseVoice","loaded":false,"downloaded":false},
                    {"id":"external-asr","name":"External","loaded":false,"downloaded":null},
                    {"id":"loaded-asr","name":"Loaded","loaded":true,"downloaded":true}
                ]"#,
            ),
            json_route(
                "/v1/asr/models/sensevoice/download",
                200,
                r#"{"model":"sensevoice","status":"downloading","progress":0.42,"error_message":null}"#,
            ),
            json_route(
                "/v1/asr/models/loaded-asr/download",
                200,
                r#"{"model":"loaded-asr","status":"downloaded","progress":1.0,"error_message":null}"#,
            ),
            json_route("/v1/llm/models", 200, "[]"),
            json_route("/v1/embed/models", 200, "[]"),
            json_route("/v1/errors/recent?limit=100", 200, r#"{"errors":[]}"#),
        ])
        .await;

        let snapshot = build_snapshot_with(
            async { Err("语音不可用".to_owned()) },
            Duration::from_millis(500),
            Duration::from_millis(1_000),
            Ok(gateway.base.clone()),
            Err("intent 不可用".to_owned()),
        )
        .await;

        let asr = &snapshot["gateway"]["asr"];
        assert!(asr["available"].as_bool().unwrap());
        assert_eq!(asr["data"][0]["status"], json!("downloading"));
        assert_eq!(asr["data"][0]["download_progress"], json!(0.42));
        assert_eq!(asr["data"][0]["download_status_available"], json!(true));

        // downloaded=null 表示 Gateway 不管下载：不发请求，行保持原样。
        assert_eq!(asr["data"][1].get("download_status_available"), None);
        assert_eq!(asr["data"][1].get("status"), None);

        // loaded 是更强的事实：补进度，但不写下载状态/历史错误。
        assert_eq!(asr["data"][2]["download_progress"], json!(1.0));
        assert_eq!(asr["data"][2].get("status"), None);
        assert_eq!(asr["data"][2]["download_status_available"], json!(true));

        let mut download_requests: Vec<String> = recorded(&gateway)
            .into_iter()
            .filter(|(_, path)| path.ends_with("/download"))
            .map(|(_, path)| path)
            .collect();
        download_requests.sort();
        assert_eq!(
            download_requests,
            vec![
                "/v1/asr/models/loaded-asr/download".to_owned(),
                "/v1/asr/models/sensevoice/download".to_owned(),
            ]
        );
        assert!(recorded(&gateway).iter().all(|(method, _)| method == "GET"));
    }

    #[tokio::test]
    async fn failed_asr_download_lookup_keeps_the_list_and_marks_pending() {
        let gateway = spawn_server(vec![
            json_route(
                "/v1/asr/models",
                200,
                r#"[{"id":"sensevoice","loaded":false,"downloaded":false}]"#,
            ),
            json_route(
                "/v1/asr/models/sensevoice/download",
                404,
                r#"{"detail":"not found"}"#,
            ),
            json_route("/v1/llm/models", 200, "[]"),
            json_route("/v1/embed/models", 200, "[]"),
            json_route("/v1/errors/recent?limit=100", 200, r#"{"errors":[]}"#),
        ])
        .await;

        let snapshot = build_snapshot_with(
            async { Err("语音不可用".to_owned()) },
            Duration::from_millis(500),
            Duration::from_millis(1_000),
            Ok(gateway.base.clone()),
            Err("intent 不可用".to_owned()),
        )
        .await;

        let asr = &snapshot["gateway"]["asr"];
        assert!(asr["available"].as_bool().unwrap());
        assert_eq!(asr["data"].as_array().unwrap().len(), 1);
        assert_eq!(asr["data"][0]["id"], json!("sensevoice"));
        assert_eq!(asr["data"][0]["downloaded"], json!(false));
        // 不能因为查不到下载状态就断言 missing。
        assert_eq!(asr["data"][0]["download_status_available"], json!(false));
        assert_eq!(asr["data"][0].get("status"), None);
        assert_eq!(asr["data"][0].get("error_message"), None);
    }

    #[tokio::test]
    async fn asr_download_queries_are_capped_and_share_the_total_budget() {
        let mut routes = vec![
            json_route("/v1/llm/models", 200, "[]"),
            json_route("/v1/embed/models", 200, "[]"),
            json_route("/v1/errors/recent?limit=100", 200, r#"{"errors":[]}"#),
        ];
        let rows: Vec<String> = (0..10)
            .map(|index| format!(r#"{{"id":"asr-{index}","loaded":false,"downloaded":false}}"#))
            .collect();
        routes.push(json_route(
            "/v1/asr/models",
            200,
            &format!("[{}]", rows.join(",")),
        ));
        for index in 0..10 {
            routes.push(delayed_route(
                &format!("/v1/asr/models/asr-{index}/download"),
                200,
                r#"{"status":"downloaded","progress":1.0}"#,
                Duration::from_millis(500),
            ));
        }
        let gateway = spawn_server(routes).await;

        let started = Instant::now();
        let snapshot = build_snapshot_with(
            async { Err("语音不可用".to_owned()) },
            Duration::from_secs(5),
            Duration::from_millis(250),
            Ok(gateway.base.clone()),
            Err("intent 不可用".to_owned()),
        )
        .await;

        assert!(
            started.elapsed() < Duration::from_millis(900),
            "下载状态查询必须共享总预算（单路 5s、总 250ms），实际 {:?}",
            started.elapsed()
        );
        let asr = &snapshot["gateway"]["asr"];
        assert!(asr["available"].as_bool().unwrap());
        assert_eq!(
            asr["data"].as_array().unwrap().len(),
            10,
            "列表本身不能被抹掉"
        );
        for index in 0..ASR_DOWNLOAD_QUERY_LIMIT {
            assert_eq!(
                asr["data"][index]["download_status_available"],
                json!(false),
                "第 {index} 行查询超时后应标待确认"
            );
        }
        for index in ASR_DOWNLOAD_QUERY_LIMIT..10 {
            assert_eq!(
                asr["data"][index].get("download_status_available"),
                None,
                "超出上限的行不应发起查询"
            );
        }
        let download_requests: Vec<String> = recorded(&gateway)
            .into_iter()
            .filter(|(_, path)| path.ends_with("/download"))
            .map(|(_, path)| path)
            .collect();
        assert_eq!(
            download_requests.len(),
            ASR_DOWNLOAD_QUERY_LIMIT,
            "硬上限 8 个下载状态查询，实际 {download_requests:?}"
        );
        for index in 0..ASR_DOWNLOAD_QUERY_LIMIT {
            assert!(
                download_requests.contains(&format!("/v1/asr/models/asr-{index}/download")),
                "缺少 asr-{index} 的查询"
            );
        }
    }
}
