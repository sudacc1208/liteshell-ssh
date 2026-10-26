use std::{
    collections::HashMap,
    env, fs,
    io::{BufWriter, Write},
    path::{Path, PathBuf},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use anyhow::{Context, ensure};
use termarc_ssh::{
    Authentication, LinuxMetricsRequest, ProbeResult, SftpDirectoryRequest, SftpMutation,
    SftpMutationError, SftpMutationOutcome, SftpMutationRequest, SftpTransferControl,
    SftpTransferDirection, SftpTransferError, SftpTransferOutcome, SftpTransferProgress,
    SftpTransferRequest, TerminalOpenError, TerminalOpenRequest, TerminalOutputEvent,
    list_remote_directory, mutate_remote_path, open_terminal, read_linux_metrics, test_connection,
    transfer_file,
};
use tokio::{sync::mpsc, time::timeout};

struct TestFiles(Vec<PathBuf>);

impl Drop for TestFiles {
    fn drop(&mut self) {
        for path in &self.0 {
            let _ = fs::remove_file(path);
        }
    }
}

fn write_patterned_file(path: &Path, length: u64) -> anyhow::Result<()> {
    let mut writer = BufWriter::new(fs::File::create(path)?);
    let mut buffer = vec![0u8; 64 * 1024];
    let mut offset = 0u64;
    while offset < length {
        let chunk_length = (length - offset).min(buffer.len() as u64) as usize;
        for (index, byte) in buffer[..chunk_length].iter_mut().enumerate() {
            *byte = ((offset + index as u64) % 251) as u8;
        }
        writer.write_all(&buffer[..chunk_length])?;
        offset += chunk_length as u64;
    }
    writer.flush()?;
    Ok(())
}

async fn mutate_test_path(
    hostname: &str,
    port: u16,
    username: &str,
    private_key: &str,
    confirmed_pins: &HashMap<String, String>,
    timeout_duration: Duration,
    mutation: SftpMutation,
) -> std::result::Result<SftpMutationOutcome, SftpMutationError> {
    mutate_remote_path(SftpMutationRequest {
        hostname,
        port,
        username,
        authentication: Authentication::PrivateKey {
            contents: private_key.to_owned(),
            passphrase: None,
        },
        confirmed_pins: confirmed_pins.clone(),
        timeout_duration,
        mutation,
    })
    .await
}

async fn transfer_test_file_with_progress(
    request: SftpTransferRequest<'_>,
) -> anyhow::Result<(SftpTransferOutcome, Option<SftpTransferProgress>)> {
    let (progress, mut receiver) = mpsc::channel(8);
    let progress_task = tokio::spawn(async move {
        let mut last = None;
        while let Some(update) = receiver.recv().await {
            last = Some(update);
        }
        last
    });
    let outcome = transfer_file(request, SftpTransferControl::new(), progress)
        .await
        .map_err(|error| anyhow::anyhow!("SFTP transfer failed: {error:?}"))?;
    let last_progress = progress_task
        .await
        .context("SFTP progress receiver task panicked")?;
    Ok((outcome, last_progress))
}

async fn run_linux_test_shell_command(
    hostname: &str,
    port: u16,
    username: &str,
    private_key: &str,
    confirmed_pins: &HashMap<String, String>,
    timeout_duration: Duration,
    command: &str,
) -> anyhow::Result<()> {
    let (control, mut output) = open_terminal(TerminalOpenRequest {
        hostname,
        port,
        username,
        authentication: Authentication::PrivateKey {
            contents: private_key.to_owned(),
            passphrase: None,
        },
        confirmed_pins: confirmed_pins.clone(),
        timeout_duration,
        columns: 120,
        rows: 40,
    })
    .await
    .map_err(|error| anyhow::anyhow!("open a Linux test shell: {error:?}"))?;
    let marker = format!(
        "TERMARC-SHELL-EXIT-{}-{}",
        std::process::id(),
        SystemTime::now().duration_since(UNIX_EPOCH)?.as_nanos()
    );
    let command = format!(
        "{command}; termarc_test_exit_code=$?; printf '\\n{marker}:EXIT:%s:{marker}:END\\n' \"$termarc_test_exit_code\"\r"
    );
    control.write(command.into_bytes()).await?;

    let (received, exit_status) = timeout(Duration::from_secs(8), async {
        let mut received = Vec::new();
        loop {
            match output.recv().await {
                Some(TerminalOutputEvent::Data(data)) => {
                    received.extend(data);
                    if let Some(exit_status) = linux_test_shell_exit_status(&received, &marker) {
                        break Ok((received, exit_status));
                    }
                }
                Some(TerminalOutputEvent::Closed { reason, .. }) => {
                    break Err(anyhow::anyhow!(
                        "Linux test shell closed before command completion: {reason:?}"
                    ));
                }
                None => {
                    break Err(anyhow::anyhow!(
                        "Linux test shell output ended before command completion"
                    ));
                }
            }
        }
    })
    .await
    .context("timed out waiting for the Linux test shell command")??;
    control.close().await?;
    let output_excerpt = String::from_utf8_lossy(&received[received.len().saturating_sub(2048)..]);
    ensure!(
        exit_status == 0,
        "Linux test shell command returned status {exit_status}: {output_excerpt}"
    );
    Ok(())
}

fn linux_test_shell_exit_status(output: &[u8], marker: &str) -> Option<i32> {
    let output = String::from_utf8_lossy(output);
    let status_prefix = format!("{marker}:EXIT:");
    let status_suffix = format!(":{marker}:END");
    let (_, status_and_suffix) = output.rsplit_once(&status_prefix)?;
    let (status, _) = status_and_suffix.split_once(&status_suffix)?;
    status.trim().parse().ok()
}

#[tokio::test]
#[ignore = "requires an explicitly configured Linux SSH test server"]
async fn confirmed_linux_host_accepts_private_key_and_interactive_pty() -> anyhow::Result<()> {
    let hostname =
        env::var("TERMARC_LINUX_TEST_HOST").context("TERMARC_LINUX_TEST_HOST is required")?;
    let port = env::var("TERMARC_LINUX_TEST_PORT")
        .context("TERMARC_LINUX_TEST_PORT is required")?
        .parse::<u16>()?;
    let username =
        env::var("TERMARC_LINUX_TEST_USER").context("TERMARC_LINUX_TEST_USER is required")?;
    let key_path =
        env::var("TERMARC_LINUX_TEST_KEY").context("TERMARC_LINUX_TEST_KEY is required")?;
    let expected_fingerprint = env::var("TERMARC_LINUX_TEST_FINGERPRINT")
        .context("TERMARC_LINUX_TEST_FINGERPRINT is required")?;
    let private_key = fs::read_to_string(&key_path)
        .with_context(|| format!("could not read the test key at {key_path}"))?;
    let timeout_duration = Duration::from_secs(8);
    let authenticate = || Authentication::PrivateKey {
        contents: private_key.clone(),
        passphrase: None,
    };

    let first_probe = test_connection(
        &hostname,
        port,
        &username,
        authenticate(),
        HashMap::new(),
        timeout_duration,
    )
    .await?;
    let observation = match first_probe {
        ProbeResult::HostKeyRejected {
            observed,
            expected_fingerprint: None,
        } => observed,
        _ => anyhow::bail!("an unpinned Linux test host must be rejected before authentication"),
    };
    ensure!(
        observation.fingerprint_sha256 == expected_fingerprint,
        "Linux SSH host fingerprint did not match the independently supplied test pin"
    );

    let confirmed_pins = HashMap::from([(
        observation.algorithm.clone(),
        observation.fingerprint_sha256,
    )]);
    let authenticated_probe = test_connection(
        &hostname,
        port,
        &username,
        authenticate(),
        confirmed_pins.clone(),
        timeout_duration,
    )
    .await?;
    ensure!(
        authenticated_probe == ProbeResult::Authenticated,
        "the confirmed Linux test host rejected the private key"
    );

    let (control, mut output) = open_terminal(TerminalOpenRequest {
        hostname: &hostname,
        port,
        username: &username,
        authentication: authenticate(),
        confirmed_pins: confirmed_pins.clone(),
        timeout_duration,
        columns: 100,
        rows: 32,
    })
    .await
    .map_err(|error| match error {
        TerminalOpenError::AuthenticationRejected => {
            anyhow::anyhow!("the Linux test host rejected the private key")
        }
        TerminalOpenError::HostKeyRejected { .. } => {
            anyhow::anyhow!("the Linux test host did not match the confirmed fingerprint")
        }
        TerminalOpenError::Failed(reason) => anyhow::anyhow!(reason),
    })?;

    control.resize(120, 40).await?;
    control
        .write(b"printf '\\nTERMARC-PTY-READY\\n'\r".to_vec())
        .await?;

    let output = timeout(Duration::from_secs(8), async {
        let mut received = Vec::new();
        loop {
            match output.recv().await {
                Some(TerminalOutputEvent::Data(data)) => {
                    received.extend(data);
                    if received
                        .windows(b"TERMARC-PTY-READY".len())
                        .any(|window| window == b"TERMARC-PTY-READY")
                    {
                        break Ok(received);
                    }
                }
                Some(TerminalOutputEvent::Closed { reason, .. }) => {
                    break Err(anyhow::anyhow!(
                        "Linux PTY closed before returning the marker: {reason:?}"
                    ));
                }
                None => break Err(anyhow::anyhow!("Linux PTY output ended unexpectedly")),
            }
        }
    })
    .await
    .context("timed out waiting for the Linux PTY marker")??;

    ensure!(
        output
            .windows(b"TERMARC-PTY-READY".len())
            .any(|window| window == b"TERMARC-PTY-READY"),
        "Linux PTY output did not contain the marker"
    );
    control.close().await?;

    let metrics = read_linux_metrics(LinuxMetricsRequest {
        hostname: &hostname,
        port,
        username: &username,
        authentication: authenticate(),
        confirmed_pins: confirmed_pins.clone(),
        timeout_duration,
        include_processes: false,
    })
    .await
    .map_err(|error| anyhow::anyhow!("collect Linux metrics over SFTP: {error:?}"))?;
    ensure!(
        metrics.cpu_core_count.is_some() && metrics.memory_total_bytes > 0,
        "Linux metrics did not return CPU and memory capabilities"
    );
    ensure!(
        metrics
            .disks
            .iter()
            .all(|disk| disk.total_bytes > 0 && disk.used_bytes <= disk.total_bytes),
        "Linux disk metrics returned invalid capacity values"
    );

    let listing = list_remote_directory(SftpDirectoryRequest {
        hostname: &hostname,
        port,
        username: &username,
        authentication: authenticate(),
        confirmed_pins: confirmed_pins.clone(),
        timeout_duration,
        path: "/tmp",
    })
    .await
    .map_err(|error| anyhow::anyhow!("list a Linux directory over SFTP: {error:?}"))?;
    ensure!(
        listing.canonical_path == "/tmp",
        "SFTP directory listing did not return the canonical temporary directory"
    );

    let timestamp = SystemTime::now().duration_since(UNIX_EPOCH)?.as_nanos();
    let local_source = env::temp_dir().join(format!("termarc-upload-{timestamp}.txt"));
    let local_download = env::temp_dir().join(format!("termarc-download-{timestamp}.txt"));
    let local_large_source = env::temp_dir().join(format!("termarc-large-upload-{timestamp}.bin"));
    let local_large_download =
        env::temp_dir().join(format!("termarc-large-download-{timestamp}.bin"));
    let local_cancel_source = env::temp_dir().join(format!("termarc-cancel-{timestamp}.bin"));
    let _test_files = TestFiles(vec![
        local_source.clone(),
        local_download.clone(),
        local_large_source.clone(),
        local_large_download.clone(),
        local_cancel_source.clone(),
    ]);
    let initial_content = b"LiteShell isolated Linux SFTP transfer roundtrip";
    let updated_content = b"LiteShell isolated Linux SFTP overwrite roundtrip";
    fs::write(&local_source, initial_content)?;
    let remote_path = format!("/tmp/termarc-live-{}-{timestamp}.txt", std::process::id());

    let (upload_progress, _upload_progress_receiver) = mpsc::channel(8);
    let upload_result = transfer_file(
        SftpTransferRequest {
            hostname: &hostname,
            port,
            username: &username,
            authentication: authenticate(),
            confirmed_pins: confirmed_pins.clone(),
            timeout_duration,
            direction: SftpTransferDirection::Upload,
            local_path: Some(local_source.clone()),
            source_remote_path: None,
            remote_path: remote_path.clone(),
            overwrite: false,
        },
        SftpTransferControl::new(),
        upload_progress,
    )
    .await
    .map_err(|error| anyhow::anyhow!("upload a Linux test file: {error:?}"))?;
    ensure!(
        upload_result == SftpTransferOutcome::Completed,
        "SFTP upload did not complete"
    );

    let (duplicate_progress, _duplicate_progress_receiver) = mpsc::channel(8);
    let duplicate_upload = transfer_file(
        SftpTransferRequest {
            hostname: &hostname,
            port,
            username: &username,
            authentication: authenticate(),
            confirmed_pins: confirmed_pins.clone(),
            timeout_duration,
            direction: SftpTransferDirection::Upload,
            local_path: Some(local_source.clone()),
            source_remote_path: None,
            remote_path: remote_path.clone(),
            overwrite: false,
        },
        SftpTransferControl::new(),
        duplicate_progress,
    )
    .await;
    ensure!(
        matches!(
            duplicate_upload,
            Err(SftpTransferError::DestinationExists(_))
        ),
        "SFTP upload replaced an existing remote file without overwrite approval"
    );

    fs::write(&local_source, updated_content)?;
    let (overwrite_progress, _overwrite_progress_receiver) = mpsc::channel(8);
    let overwrite_result = transfer_file(
        SftpTransferRequest {
            hostname: &hostname,
            port,
            username: &username,
            authentication: authenticate(),
            confirmed_pins: confirmed_pins.clone(),
            timeout_duration,
            direction: SftpTransferDirection::Upload,
            local_path: Some(local_source.clone()),
            source_remote_path: None,
            remote_path: remote_path.clone(),
            overwrite: true,
        },
        SftpTransferControl::new(),
        overwrite_progress,
    )
    .await
    .map_err(|error| anyhow::anyhow!("overwrite a Linux test file: {error:?}"))?;
    ensure!(
        overwrite_result == SftpTransferOutcome::Completed,
        "SFTP overwrite did not complete after explicit approval"
    );

    let (download_progress, _download_progress_receiver) = mpsc::channel(8);
    let download_result = transfer_file(
        SftpTransferRequest {
            hostname: &hostname,
            port,
            username: &username,
            authentication: authenticate(),
            confirmed_pins: confirmed_pins.clone(),
            timeout_duration,
            direction: SftpTransferDirection::Download,
            local_path: Some(local_download.clone()),
            source_remote_path: None,
            remote_path: remote_path.clone(),
            overwrite: false,
        },
        SftpTransferControl::new(),
        download_progress,
    )
    .await
    .map_err(|error| anyhow::anyhow!("download a Linux test file: {error:?}"))?;
    ensure!(
        download_result == SftpTransferOutcome::Completed,
        "SFTP download did not complete"
    );
    ensure!(
        fs::read(&local_download)? == updated_content,
        "SFTP upload/download roundtrip changed file contents"
    );

    let delete_result = mutate_test_path(
        &hostname,
        port,
        &username,
        &private_key,
        &confirmed_pins,
        timeout_duration,
        SftpMutation::Delete { path: remote_path },
    )
    .await
    .map_err(|error| anyhow::anyhow!("remove the temporary Linux test file: {error:?}"))?;
    ensure!(
        delete_result == SftpMutationOutcome::Completed,
        "SFTP cleanup did not remove the temporary test file"
    );

    let directory_name = format!("termarc-live-dir-{}-{timestamp}", std::process::id());
    let directory_path = format!("/tmp/{directory_name}");
    let create_result = mutate_test_path(
        &hostname,
        port,
        &username,
        &private_key,
        &confirmed_pins,
        timeout_duration,
        SftpMutation::CreateDirectory {
            parent_path: "/tmp".to_owned(),
            name: directory_name.clone(),
        },
    )
    .await
    .map_err(|error| anyhow::anyhow!("create a Linux test directory: {error:?}"))?;
    ensure!(
        create_result == SftpMutationOutcome::Completed,
        "SFTP did not create the temporary test directory"
    );

    let duplicate_directory = mutate_test_path(
        &hostname,
        port,
        &username,
        &private_key,
        &confirmed_pins,
        timeout_duration,
        SftpMutation::CreateDirectory {
            parent_path: "/tmp".to_owned(),
            name: directory_name.clone(),
        },
    )
    .await
    .map_err(|error| anyhow::anyhow!("check duplicate directory handling: {error:?}"))?;
    ensure!(
        duplicate_directory == SftpMutationOutcome::DestinationExists(directory_path.clone()),
        "SFTP did not report a duplicate directory destination"
    );

    let symlink_target = format!("{directory_path}/.config/fish/conf.d");
    let symlink_alias = format!("{directory_path}/authorized-alias");
    run_linux_test_shell_command(
        &hostname,
        port,
        &username,
        &private_key,
        &confirmed_pins,
        timeout_duration,
        &format!(
            "mkdir -p -- '{symlink_target}' && ln -s -- '{symlink_target}' '{symlink_alias}' && test -L '{symlink_alias}'"
        ),
    )
    .await?;

    let symlink_directory_attempt = mutate_test_path(
        &hostname,
        port,
        &username,
        &private_key,
        &confirmed_pins,
        timeout_duration,
        SftpMutation::CreateDirectoryWithinRoots {
            path: format!("{symlink_alias}/created-by-mcp"),
            allowed_roots: vec![directory_path.clone()],
        },
    )
    .await
    .map_err(|error| anyhow::anyhow!("reject an aliased MCP directory target: {error:?}"))?;
    ensure!(
        symlink_directory_attempt == SftpMutationOutcome::PathNotAllowed,
        "SFTP allowed a directory creation through an alias to a Fish startup directory"
    );

    let symlink_file_attempt = mutate_test_path(
        &hostname,
        port,
        &username,
        &private_key,
        &confirmed_pins,
        timeout_duration,
        SftpMutation::CreateFileWithinRoots {
            path: format!("{symlink_alias}/created-by-mcp.fish"),
            contents: b"This Fish startup file must not be created".to_vec(),
            allowed_roots: vec![directory_path.clone()],
        },
    )
    .await
    .map_err(|error| anyhow::anyhow!("reject an aliased MCP file target: {error:?}"))?;
    ensure!(
        symlink_file_attempt == SftpMutationOutcome::PathNotAllowed,
        "SFTP allowed a file creation through an alias to a Fish startup directory"
    );

    let mcp_directory_path = format!("{directory_path}/mcp-created");
    let mcp_create_result = mutate_test_path(
        &hostname,
        port,
        &username,
        &private_key,
        &confirmed_pins,
        timeout_duration,
        SftpMutation::CreateDirectoryWithinRoots {
            path: mcp_directory_path.clone(),
            allowed_roots: vec![directory_path.clone()],
        },
    )
    .await
    .map_err(|error| anyhow::anyhow!("create an MCP-authorized Linux test directory: {error:?}"))?;
    ensure!(
        mcp_create_result == SftpMutationOutcome::Created(mcp_directory_path.clone()),
        "SFTP did not create a directory inside its explicit MCP root"
    );

    let outside_path = format!("{directory_path}-outside");
    let outside_result = mutate_test_path(
        &hostname,
        port,
        &username,
        &private_key,
        &confirmed_pins,
        timeout_duration,
        SftpMutation::CreateDirectoryWithinRoots {
            path: outside_path,
            allowed_roots: vec![directory_path.clone()],
        },
    )
    .await
    .map_err(|error| anyhow::anyhow!("reject an MCP path outside its write root: {error:?}"))?;
    ensure!(
        outside_result == SftpMutationOutcome::PathNotAllowed,
        "SFTP created a directory outside its explicit MCP root"
    );

    let duplicate_mcp_create = mutate_test_path(
        &hostname,
        port,
        &username,
        &private_key,
        &confirmed_pins,
        timeout_duration,
        SftpMutation::CreateDirectoryWithinRoots {
            path: mcp_directory_path.clone(),
            allowed_roots: vec![directory_path.clone()],
        },
    )
    .await
    .map_err(|error| anyhow::anyhow!("reject an existing MCP directory: {error:?}"))?;
    ensure!(
        duplicate_mcp_create == SftpMutationOutcome::DestinationExists(mcp_directory_path.clone()),
        "SFTP did not preserve an existing MCP directory"
    );

    let mcp_file_path = format!("{directory_path}/mcp-created.txt");
    let mcp_file_content = b"LiteShell MCP exclusive file creation";
    let mcp_file_create = mutate_test_path(
        &hostname,
        port,
        &username,
        &private_key,
        &confirmed_pins,
        timeout_duration,
        SftpMutation::CreateFileWithinRoots {
            path: mcp_file_path.clone(),
            contents: mcp_file_content.to_vec(),
            allowed_roots: vec![directory_path.clone()],
        },
    )
    .await
    .map_err(|error| anyhow::anyhow!("create an MCP-authorized Linux test file: {error:?}"))?;
    ensure!(
        mcp_file_create == SftpMutationOutcome::Created(mcp_file_path.clone()),
        "SFTP did not create a file inside its explicit MCP root"
    );

    let created_file_listing = list_remote_directory(SftpDirectoryRequest {
        hostname: &hostname,
        port,
        username: &username,
        authentication: authenticate(),
        confirmed_pins: confirmed_pins.clone(),
        timeout_duration,
        path: &directory_path,
    })
    .await
    .map_err(|error| {
        anyhow::anyhow!("check permissions on the MCP-created Linux file: {error:?}")
    })?;
    let created_file_permissions = created_file_listing
        .entries
        .iter()
        .find(|entry| entry.name == "mcp-created.txt")
        .and_then(|entry| entry.permissions)
        .context("SFTP did not report permissions for the MCP-created file")?;
    ensure!(
        created_file_permissions & 0o077 == 0,
        "MCP-created file permissions expose the file to group or other users: {created_file_permissions:o}"
    );

    let duplicate_mcp_file = mutate_test_path(
        &hostname,
        port,
        &username,
        &private_key,
        &confirmed_pins,
        timeout_duration,
        SftpMutation::CreateFileWithinRoots {
            path: mcp_file_path.clone(),
            contents: b"replacement content".to_vec(),
            allowed_roots: vec![directory_path.clone()],
        },
    )
    .await
    .map_err(|error| anyhow::anyhow!("reject an existing MCP test file: {error:?}"))?;
    ensure!(
        duplicate_mcp_file == SftpMutationOutcome::DestinationExists(mcp_file_path.clone()),
        "SFTP did not reject overwriting an existing MCP file"
    );

    let mcp_file_outside_path = format!("{directory_path}-outside.txt");
    let mcp_file_outside = mutate_test_path(
        &hostname,
        port,
        &username,
        &private_key,
        &confirmed_pins,
        timeout_duration,
        SftpMutation::CreateFileWithinRoots {
            path: mcp_file_outside_path,
            contents: mcp_file_content.to_vec(),
            allowed_roots: vec![directory_path.clone()],
        },
    )
    .await
    .map_err(|error| anyhow::anyhow!("reject an MCP file outside its write root: {error:?}"))?;
    ensure!(
        mcp_file_outside == SftpMutationOutcome::PathNotAllowed,
        "SFTP created a file outside its explicit MCP root"
    );

    let mcp_file_delete = mutate_test_path(
        &hostname,
        port,
        &username,
        &private_key,
        &confirmed_pins,
        timeout_duration,
        SftpMutation::Delete {
            path: mcp_file_path.clone(),
        },
    )
    .await
    .map_err(|error| anyhow::anyhow!("remove the MCP-created Linux test file: {error:?}"))?;
    ensure!(
        mcp_file_delete == SftpMutationOutcome::Completed,
        "SFTP did not remove the MCP-created test file"
    );

    let mcp_directory_delete = mutate_test_path(
        &hostname,
        port,
        &username,
        &private_key,
        &confirmed_pins,
        timeout_duration,
        SftpMutation::Delete {
            path: mcp_directory_path,
        },
    )
    .await
    .map_err(|error| anyhow::anyhow!("remove the MCP-created Linux test directory: {error:?}"))?;
    ensure!(
        mcp_directory_delete == SftpMutationOutcome::Completed,
        "SFTP did not remove the MCP-created empty test directory"
    );

    for path in [
        symlink_alias,
        format!("{directory_path}/.config/fish/conf.d"),
        format!("{directory_path}/.config/fish"),
        format!("{directory_path}/.config"),
    ] {
        let cleanup = mutate_test_path(
            &hostname,
            port,
            &username,
            &private_key,
            &confirmed_pins,
            timeout_duration,
            SftpMutation::Delete { path: path.clone() },
        )
        .await
        .map_err(|error| anyhow::anyhow!("remove a Linux symlink test path: {error:?}"))?;
        ensure!(
            cleanup == SftpMutationOutcome::Completed,
            "SFTP did not remove a Linux symlink test path: {path}"
        );
    }

    let nested_path = format!("{directory_path}/nested.txt");
    let (nested_progress, _nested_progress_receiver) = mpsc::channel(8);
    let nested_upload = transfer_file(
        SftpTransferRequest {
            hostname: &hostname,
            port,
            username: &username,
            authentication: authenticate(),
            confirmed_pins: confirmed_pins.clone(),
            timeout_duration,
            direction: SftpTransferDirection::Upload,
            local_path: Some(local_source.clone()),
            source_remote_path: None,
            remote_path: nested_path.clone(),
            overwrite: false,
        },
        SftpTransferControl::new(),
        nested_progress,
    )
    .await
    .map_err(|error| anyhow::anyhow!("upload into a Linux test directory: {error:?}"))?;
    ensure!(
        nested_upload == SftpTransferOutcome::Completed,
        "SFTP did not upload a file into the temporary directory"
    );

    let renamed_name = format!("{directory_name}-renamed");
    let renamed_path = format!("/tmp/{renamed_name}");
    let rename_result = mutate_test_path(
        &hostname,
        port,
        &username,
        &private_key,
        &confirmed_pins,
        timeout_duration,
        SftpMutation::Rename {
            path: directory_path,
            new_name: renamed_name,
        },
    )
    .await
    .map_err(|error| anyhow::anyhow!("rename a Linux test directory: {error:?}"))?;
    ensure!(
        rename_result == SftpMutationOutcome::Completed,
        "SFTP did not rename the temporary test directory"
    );
    let renamed_nested_path = format!("{renamed_path}/nested.txt");

    let nonrecursive_delete = mutate_test_path(
        &hostname,
        port,
        &username,
        &private_key,
        &confirmed_pins,
        timeout_duration,
        SftpMutation::Delete {
            path: renamed_path.clone(),
        },
    )
    .await;
    ensure!(
        matches!(
            nonrecursive_delete,
            Err(SftpMutationError::Failed(reason)) if reason.contains("必须为空")
        ),
        "SFTP recursively deleted a nonempty remote directory"
    );

    let nested_delete = mutate_test_path(
        &hostname,
        port,
        &username,
        &private_key,
        &confirmed_pins,
        timeout_duration,
        SftpMutation::Delete {
            path: renamed_nested_path,
        },
    )
    .await
    .map_err(|error| anyhow::anyhow!("delete the nested Linux test file: {error:?}"))?;
    ensure!(
        nested_delete == SftpMutationOutcome::Completed,
        "SFTP did not remove the nested test file"
    );

    let directory_delete = mutate_test_path(
        &hostname,
        port,
        &username,
        &private_key,
        &confirmed_pins,
        timeout_duration,
        SftpMutation::Delete { path: renamed_path },
    )
    .await
    .map_err(|error| anyhow::anyhow!("delete the empty Linux test directory: {error:?}"))?;
    ensure!(
        directory_delete == SftpMutationOutcome::Completed,
        "SFTP did not remove the empty test directory"
    );

    const LARGE_TEST_FILE_SIZE: u64 = 16 * 1024 * 1024;
    write_patterned_file(&local_large_source, LARGE_TEST_FILE_SIZE)?;
    let large_remote_path = format!(
        "/tmp/termarc-live-large-{}-{timestamp}.bin",
        std::process::id()
    );
    let (large_upload, large_upload_progress) =
        transfer_test_file_with_progress(SftpTransferRequest {
            hostname: &hostname,
            port,
            username: &username,
            authentication: authenticate(),
            confirmed_pins: confirmed_pins.clone(),
            timeout_duration,
            direction: SftpTransferDirection::Upload,
            local_path: Some(local_large_source.clone()),
            source_remote_path: None,
            remote_path: large_remote_path.clone(),
            overwrite: false,
        })
        .await?;
    ensure!(
        large_upload == SftpTransferOutcome::Completed,
        "16 MiB SFTP upload did not complete"
    );
    ensure!(
        large_upload_progress.is_some_and(|progress| {
            progress.transferred_bytes == LARGE_TEST_FILE_SIZE
                && progress.total_bytes == Some(LARGE_TEST_FILE_SIZE)
        }),
        "16 MiB SFTP upload did not report its final byte count"
    );

    let (large_download, large_download_progress) =
        transfer_test_file_with_progress(SftpTransferRequest {
            hostname: &hostname,
            port,
            username: &username,
            authentication: authenticate(),
            confirmed_pins: confirmed_pins.clone(),
            timeout_duration,
            direction: SftpTransferDirection::Download,
            local_path: Some(local_large_download.clone()),
            source_remote_path: None,
            remote_path: large_remote_path.clone(),
            overwrite: false,
        })
        .await?;
    ensure!(
        large_download == SftpTransferOutcome::Completed,
        "16 MiB SFTP download did not complete"
    );
    ensure!(
        large_download_progress.is_some_and(|progress| {
            progress.transferred_bytes == LARGE_TEST_FILE_SIZE
                && progress.total_bytes == Some(LARGE_TEST_FILE_SIZE)
        }),
        "16 MiB SFTP download did not report its final byte count"
    );
    let downloaded_large_file = fs::read(&local_large_download)?;
    ensure!(
        downloaded_large_file.len() as u64 == LARGE_TEST_FILE_SIZE
            && downloaded_large_file
                .iter()
                .enumerate()
                .all(|(offset, byte)| *byte == (offset % 251) as u8),
        "16 MiB SFTP transfer changed file contents"
    );
    let large_file_delete = mutate_test_path(
        &hostname,
        port,
        &username,
        &private_key,
        &confirmed_pins,
        timeout_duration,
        SftpMutation::Delete {
            path: large_remote_path,
        },
    )
    .await
    .map_err(|error| anyhow::anyhow!("delete the large Linux test file: {error:?}"))?;
    ensure!(
        large_file_delete == SftpMutationOutcome::Completed,
        "SFTP did not remove the large test file"
    );

    fs::File::create(&local_cancel_source)?.set_len(64 * 1024 * 1024)?;
    let cancel_remote_name = format!("termarc-live-cancel-{}-{timestamp}.bin", std::process::id());
    let cancel_remote_path = format!("/tmp/{cancel_remote_name}");
    let cancel_control = SftpTransferControl::new();
    let transfer_control = cancel_control.clone();
    let transfer_hostname = hostname.clone();
    let transfer_username = username.clone();
    let transfer_private_key = private_key.clone();
    let transfer_pins = confirmed_pins.clone();
    let transfer_source = local_cancel_source.clone();
    let transfer_remote_path = cancel_remote_path.clone();
    let (cancel_progress, mut cancel_progress_receiver) = mpsc::channel(1);
    let transfer_task = tokio::spawn(async move {
        transfer_file(
            SftpTransferRequest {
                hostname: &transfer_hostname,
                port,
                username: &transfer_username,
                authentication: Authentication::PrivateKey {
                    contents: transfer_private_key,
                    passphrase: None,
                },
                confirmed_pins: transfer_pins,
                timeout_duration,
                direction: SftpTransferDirection::Upload,
                local_path: Some(transfer_source),
                source_remote_path: None,
                remote_path: transfer_remote_path,
                overwrite: false,
            },
            transfer_control,
            cancel_progress,
        )
        .await
    });
    let first_progress = timeout(Duration::from_secs(8), cancel_progress_receiver.recv())
        .await
        .context("timed out waiting for the cancellable SFTP upload")?
        .context("cancellable SFTP upload stopped before reporting progress")?;
    ensure!(
        first_progress.transferred_bytes == 0,
        "the cancellable SFTP upload did not report its initial progress"
    );
    ensure!(
        cancel_control.cancel(),
        "SFTP upload cancellation was rejected before target commit"
    );
    let cancelled_upload = timeout(Duration::from_secs(8), transfer_task)
        .await
        .context("timed out waiting for the cancelled SFTP upload to stop")?
        .context("cancelled SFTP upload task panicked")?
        .map_err(|error| anyhow::anyhow!("cancel the Linux test upload: {error:?}"))?;
    ensure!(
        cancelled_upload == SftpTransferOutcome::Cancelled,
        "SFTP upload did not report the cancellation"
    );

    let after_cancel_listing = list_remote_directory(SftpDirectoryRequest {
        hostname: &hostname,
        port,
        username: &username,
        authentication: authenticate(),
        confirmed_pins,
        timeout_duration,
        path: "/tmp",
    })
    .await
    .map_err(|error| anyhow::anyhow!("verify cancelled SFTP upload cleanup: {error:?}"))?;
    ensure!(
        !after_cancel_listing
            .entries
            .iter()
            .any(|entry| entry.name == cancel_remote_name),
        "cancelled SFTP upload left a partial target file"
    );
    Ok(())
}
