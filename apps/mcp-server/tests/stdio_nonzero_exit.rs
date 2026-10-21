#![cfg(windows)]

use std::{
    collections::HashMap,
    net::SocketAddr,
    path::PathBuf,
    process::Stdio,
    sync::Arc,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use anyhow::{Context, Result, ensure};
use rand::rng;
use russh::{
    Channel, ChannelId,
    keys::{Algorithm, PrivateKey},
    server::{self, Auth, Msg, Server as _, Session},
};
use serde_json::{Value, json};
use termarc_security::{delete_secret, store_secret};
use termarc_ssh::ssh_sha256_fingerprint;
use termarc_storage::{ConnectionStorageInput, McpActionGrantDraft, McpHostPolicyDraft, Store};
use tokio::{io::AsyncWriteExt, net::TcpListener, process::Command, time::timeout};

const HOST_ID: &str = "mcp-stdio-nonzero-host";
const TEST_PASSWORD: &str = "termarc-loopback-test-only";
const FIXED_COMMAND: &[u8] = b"ps -eo pid,comm,%cpu,%mem --sort=-%cpu | head -n 101";
const EXPECTED_STDOUT: &[u8] = b"fixture process output\n";
const EXPECTED_STDERR: &[u8] = b"fixture diagnostic failure\n";

#[derive(Default)]
struct LoopbackServer;

impl server::Server for LoopbackServer {
    type Handler = LoopbackSession;

    fn new_client(&mut self, _: Option<SocketAddr>) -> Self::Handler {
        LoopbackSession::default()
    }
}

#[derive(Default)]
struct LoopbackSession {
    channels: HashMap<ChannelId, Channel<Msg>>,
}

impl server::Handler for LoopbackSession {
    type Error = russh::Error;

    async fn auth_password(&mut self, user: &str, password: &str) -> Result<Auth, Self::Error> {
        Ok(if user == "termarc-test" && password == TEST_PASSWORD {
            Auth::Accept
        } else {
            Auth::reject()
        })
    }

    async fn channel_open_session(
        &mut self,
        channel: Channel<Msg>,
        reply: server::ChannelOpenHandle,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        self.channels.insert(channel.id(), channel);
        reply.accept().await;
        Ok(())
    }

    async fn exec_request(
        &mut self,
        channel: ChannelId,
        command: &[u8],
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        if command != FIXED_COMMAND {
            session.channel_failure(channel)?;
            return Ok(());
        }

        session.channel_success(channel)?;
        session.data(channel, EXPECTED_STDOUT.to_vec())?;
        session.extended_data(channel, 1, EXPECTED_STDERR.to_vec())?;
        session.exit_status_request(channel, 23)?;
        session.eof(channel)?;
        session.close(channel)?;
        Ok(())
    }
}

struct TestAppData {
    root: PathBuf,
    credential_ref: String,
}

impl TestAppData {
    fn new() -> Result<Self> {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .context("system clock predates Unix epoch")?
            .as_nanos();
        let root = std::env::temp_dir().join(format!(
            "termarc-mcp-stdio-nonzero-{}-{now}",
            std::process::id()
        ));
        std::fs::create_dir_all(root.join("dev.termarc.desktop"))
            .context("create isolated MCP application data directory")?;
        let credential_ref = format!("termarc-test-stdio-nonzero-{}-{now}", std::process::id());
        Ok(Self {
            root,
            credential_ref,
        })
    }

    fn database_path(&self) -> PathBuf {
        self.root.join("dev.termarc.desktop").join("termarc.db")
    }

    fn auth_secret_ref(&self) -> String {
        format!("{}:auth", self.credential_ref)
    }
}

impl Drop for TestAppData {
    fn drop(&mut self) {
        let _ = delete_secret(&self.auth_secret_ref());
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn stdio_mcp_returns_and_audits_remote_nonzero_exit() -> Result<()> {
    let host_key = PrivateKey::random(&mut rng(), Algorithm::Ed25519)?;
    let host_public_key = host_key.public_key();
    let host_fingerprint = ssh_sha256_fingerprint(host_public_key);
    let host_algorithm = host_public_key.algorithm().to_string();
    let server_config = Arc::new(server::Config {
        keys: vec![host_key],
        inactivity_timeout: Some(Duration::from_secs(15)),
        ..Default::default()
    });

    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let port = listener.local_addr()?.port();
    let mut loopback_server = LoopbackServer;
    let server_future = loopback_server.run_on_socket(server_config, &listener);
    tokio::pin!(server_future);

    let client_future = async {
        let app_data = TestAppData::new()?;
        store_secret(&app_data.auth_secret_ref(), TEST_PASSWORD)
            .context("store the one-time loopback password in Windows Credential Manager")?;

        let database_path = app_data.database_path();
        let store = Store::open_writable(&database_path).await?;
        store.migrate().await?;
        store
            .create_connection(&ConnectionStorageInput {
                id: HOST_ID,
                group_id: None,
                name: "stdio nonzero exit fixture",
                hostname: "127.0.0.1",
                port,
                username: "termarc-test",
                auth_kind: "password",
                connect_timeout_secs: 8,
                auto_reconnect: false,
                jump_host_id: None,
                credential_ref: &app_data.credential_ref,
                host_key_pin: None,
            })
            .await?;
        store
            .confirm_host_key(HOST_ID, &host_algorithm, &host_fingerprint)
            .await?;
        store
            .save_mcp_settings(
                true,
                &[McpHostPolicyDraft {
                    host_id: HOST_ID.to_owned(),
                    access_level: 2,
                    write_roots: Vec::new(),
                    directory_create_enabled: false,
                    file_write_enabled: false,
                    command_action_grants: vec![McpActionGrantDraft {
                        action_id: "list_processes".to_owned(),
                        argument_schema_json:
                            r#"{"type":"object","properties":{},"additionalProperties":false}"#
                                .to_owned(),
                    }],
                    delete_enabled: false,
                    shell_command_enabled: false,
                }],
            )
            .await?;
        store.close().await;

        let requests = [
            json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "initialize",
                "params": {
                    "protocolVersion": "2024-11-05",
                    "capabilities": {},
                    "clientInfo": {"name": "stdio-nonzero-test", "version": "0.1.0"}
                }
            }),
            json!({"jsonrpc": "2.0", "method": "notifications/initialized"}),
            json!({
                "jsonrpc": "2.0",
                "id": 2,
                "method": "tools/call",
                "params": {
                    "name": "termarc_execute_command",
                    "arguments": {"host_id": HOST_ID, "action_id": "list_processes"}
                }
            }),
        ];
        let mut payload = requests
            .iter()
            .map(serde_json::to_string)
            .collect::<std::result::Result<Vec<_>, _>>()?
            .join("\n");
        payload.push('\n');

        let mut child = Command::new(env!("CARGO_BIN_EXE_termarc-mcp-server"))
            .env("APPDATA", &app_data.root)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .context("start the standalone MCP Server process")?;
        let mut stdin = child.stdin.take().context("open MCP stdin")?;
        stdin.write_all(payload.as_bytes()).await?;
        drop(stdin);
        let output = timeout(Duration::from_secs(20), child.wait_with_output())
            .await
            .context("MCP stdio process did not exit after stdin closed")??;
        ensure!(
            output.status.success(),
            "MCP process failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );

        let stdout = String::from_utf8(output.stdout).context("MCP stdout is not UTF-8")?;
        let messages = stdout
            .lines()
            .filter(|line| !line.trim().is_empty())
            .map(serde_json::from_str::<Value>)
            .collect::<std::result::Result<Vec<_>, _>>()
            .context("MCP stdout contained a non-JSON line")?;
        let response = messages
            .iter()
            .find(|message| message.get("id").and_then(Value::as_i64) == Some(2))
            .context("MCP process did not return the command tool response")?;
        ensure!(
            response.get("error").is_none(),
            "MCP returned a JSON-RPC error: {response}"
        );
        let content_text = response["result"]["content"]
            .as_array()
            .and_then(|content| {
                content
                    .iter()
                    .find_map(|item| item.get("text").and_then(Value::as_str))
            })
            .context("MCP tool response did not include JSON text content")?;
        let content: Value =
            serde_json::from_str(content_text).context("decode MCP tool response content")?;
        ensure!(
            content["result"]["status"] == "remote_command_failed",
            "MCP did not classify the remote nonzero exit: {content}"
        );
        ensure!(
            content["result"]["exitStatus"] == 23,
            "MCP response lost exit status 23"
        );
        ensure!(
            content["result"]["stdout"] == "fixture process output\n",
            "MCP response did not preserve remote stdout: {content}"
        );
        ensure!(
            content["result"]["stderr"] == "fixture diagnostic failure\n",
            "MCP response did not preserve remote stderr: {content}"
        );

        let audit_store = Store::open_read_only(&database_path).await?;
        let audit_events = audit_store.list_recent_mcp_audit_events(20).await?;
        audit_store.close().await;
        let audit = audit_events
            .iter()
            .find(|event| event.host_id.as_deref() == Some(HOST_ID))
            .context("MCP command call did not write an audit event")?;
        ensure!(audit.tool_name == "termarc_execute_command");
        ensure!(audit.authorization_decision == "allowed");
        ensure!(audit.execution_result == "failure");
        ensure!(audit.error_kind.as_deref() == Some("remote_exit"));
        Ok::<_, anyhow::Error>(())
    };

    tokio::select! {
        result = client_future => result?,
        result = &mut server_future => anyhow::bail!("loopback SSH fixture stopped unexpectedly: {result:?}"),
    }

    Ok(())
}
