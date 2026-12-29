//! 仅续传测试共享内存文件，每个场景独占一个回环服务和本地目录

use super::*;
use russh_sftp::protocol::OpenFlags;
use sha2::{Digest, Sha256};
use std::fs;
use termarc_ssh::{
    SftpResumeState, SftpTransferProgress, transfer_with_checkpoints, transfer_with_resume,
};

const REMOTE: &str = "/resume.bin";
const INTERRUPT_AT: u64 = 1280 * 1024;

#[derive(Default)]
pub(super) struct ResumeFixture {
    pub(super) files: HashMap<String, Vec<u8>>,
    pub(super) sessions: Vec<SessionTrace>,
    fail_read_at: Option<u64>,
    replace_on_read: bool,
}

#[derive(Default)]
pub(super) struct SessionTrace {
    pub(super) writes: Vec<u64>,
    reads: Vec<(u64, u32)>,
}

impl ResumeFixture {
    // 暂停后服务端可能仍在接收上一条连接的在途请求，单独记录每个连接的实际读写
    pub(super) fn start_session(&mut self) -> usize {
        self.sessions.push(SessionTrace::default());
        self.sessions.len() - 1
    }

    pub(super) fn open(&mut self, path: &str, flags: OpenFlags) -> Result<(), StatusCode> {
        if flags.contains(OpenFlags::CREATE) {
            if flags.contains(OpenFlags::EXCLUDE) && self.files.contains_key(path) {
                return Err(StatusCode::Failure);
            }
            self.files.entry(path.to_owned()).or_default();
        }
        let file = self.files.get_mut(path).ok_or(StatusCode::NoSuchFile)?;
        if self.replace_on_read
            && flags.contains(OpenFlags::READ)
            && !flags.contains(OpenFlags::WRITE)
        {
            self.replace_on_read = false;
            file[0] ^= 1;
        }
        if flags.contains(OpenFlags::TRUNCATE) {
            file.clear();
        }
        Ok(())
    }

    pub(super) fn read_at(
        &mut self,
        session: usize,
        offset: u64,
        len: u32,
    ) -> Result<&HashMap<String, Vec<u8>>, StatusCode> {
        self.sessions[session].reads.push((offset, len));
        if self.fail_read_at.is_some_and(|at| offset >= at) {
            self.fail_read_at = None;
            return Err(StatusCode::Failure);
        }
        Ok(&self.files)
    }
}

struct Scenario {
    address: SocketAddr,
    fingerprint: String,
    server: tokio::task::JoinHandle<anyhow::Result<()>>,
    remote: Arc<Mutex<ResumeFixture>>,
    local: PathBuf,
    direction: SftpTransferDirection,
    data: Vec<u8>,
    state: SftpResumeState,
    progress: Vec<SftpTransferProgress>,
}

impl Scenario {
    async fn start(direction: SftpTransferDirection) -> anyhow::Result<Self> {
        Self::with_size(direction, 1700 * 1024 + 23).await
    }

    async fn with_size(direction: SftpTransferDirection, size: usize) -> anyhow::Result<Self> {
        let data: Vec<u8> = (0..size)
            .map(|i| (i ^ (i >> 9) ^ (i >> 17)) as u8)
            .collect();
        let mut fixture = ResumeFixture::default();
        if direction == SftpTransferDirection::Download {
            fixture.files.insert(REMOTE.to_owned(), data.clone());
            fixture.fail_read_at = Some(INTERRUPT_AT);
        }
        let remote = Arc::new(Mutex::new(fixture));
        let (address, fingerprint, server) = spawn_loopback_ssh_server_with(TestServer {
            resume: Some(remote.clone()),
            ..Default::default()
        })
        .await?;
        let directory = std::env::temp_dir().join(format!(
            "termarc-resume-{}-{}",
            std::process::id(),
            address.port()
        ));
        fs::create_dir(&directory)?;
        let test = Self {
            address,
            fingerprint,
            server,
            remote,
            local: directory.join("resume.bin"),
            direction,
            data,
            state: SftpResumeState::default(),
            progress: Vec::new(),
        };
        if direction == SftpTransferDirection::Upload {
            fs::write(&test.local, &test.data)?;
        }
        Ok(test)
    }

    async fn attempt(
        &mut self,
        overwrite: bool,
        pause_at: Option<u64>,
    ) -> Result<SftpTransferOutcome, SftpTransferError> {
        let request = SftpTransferRequest {
            direction: self.direction,
            remote_path: REMOTE.to_owned(),
            overwrite,
            ..loopback_download_request(self.address, &self.fingerprint, &self.local)
        };
        let control = SftpTransferControl::new();
        // 单项队列限制预读，在收到进度后触发暂停，无需用睡眠猜测写入时机
        let (tx, mut rx) = tokio::sync::mpsc::channel(1);
        let transfer = transfer_with_resume(request, control.clone(), tx, &mut self.state);
        self.progress.clear();
        let watch = async {
            while let Some(progress) = rx.recv().await {
                self.progress.push(progress);
                if pause_at.is_some_and(|at| progress.transferred_bytes >= at) {
                    assert!(control.pause());
                    break;
                }
            }
        };
        timeout(Duration::from_secs(15), async {
            tokio::join!(transfer, watch)
        })
        .await
        .expect("loopback transfer stalled")
        .0
    }

    async fn interrupt(&mut self) -> anyhow::Result<SftpTransferProgress> {
        match self.direction {
            SftpTransferDirection::Upload => {
                let result = self.attempt(false, Some(INTERRUPT_AT)).await;
                anyhow::ensure!(
                    matches!(result, Ok(SftpTransferOutcome::Cancelled)),
                    "{result:?}"
                );
            }
            SftpTransferDirection::Download => {
                let result = self.attempt(false, None).await;
                anyhow::ensure!(
                    matches!(result, Err(SftpTransferError::Failed(_))),
                    "{result:?}"
                );
                assert!(self.remote.lock().unwrap().fail_read_at.is_none());
                assert!(!self.local.exists());
            }
            SftpTransferDirection::RemoteCopy => unreachable!(),
        }
        let saved = self.state.progress().context("missing checkpoint")?;
        assert_eq!(saved.total_bytes, Some(self.data.len() as u64));
        assert!(saved.transferred_bytes > 0 && saved.transferred_bytes < self.data.len() as u64);
        assert!(self.progress.contains(&saved));
        self.reload(saved)?;
        Ok(saved)
    }

    // 不保留原对象，模拟 Core 在下次启动时只从序列化记录恢复断点
    fn reload(&mut self, saved: SftpTransferProgress) -> anyhow::Result<()> {
        self.state.validate_checkpoint(self.direction)?;
        let bytes = serde_json::to_vec(&std::mem::take(&mut self.state))?;
        let value: serde_json::Value = serde_json::from_slice(&bytes)?;
        let expected: [u8; 32] =
            Sha256::digest(&self.data[..saved.transferred_bytes as usize]).into();
        assert_eq!(value["point"]["digest"], serde_json::to_value(expected)?);
        self.state = serde_json::from_slice(&bytes)?;
        self.state.validate_checkpoint(self.direction)?;
        assert_eq!(self.state.progress(), Some(saved));
        Ok(())
    }

    async fn finish(&mut self, checkpoint: SftpTransferProgress) -> anyhow::Result<()> {
        let result = self.attempt(true, None).await;
        anyhow::ensure!(
            matches!(result, Ok(SftpTransferOutcome::Completed)),
            "{result:?}"
        );
        assert_eq!(self.progress.first(), Some(&checkpoint));
        assert_eq!(
            self.progress.last().unwrap().transferred_bytes,
            self.data.len() as u64
        );
        assert!(self.state.progress().is_none());
        Ok(())
    }

    fn local_partial(&self) -> anyhow::Result<PathBuf> {
        let files = fs::read_dir(self.local.parent().unwrap())?.collect::<Result<Vec<_>, _>>()?;
        assert_eq!(files.len(), 1);
        let path = files[0].path();
        assert_ne!(path, self.local);
        Ok(path)
    }

    // 保持长度和秒级修改时间不变，只改动已完成前缀的中间字节
    fn flip_remote_byte(&self, path: &str) {
        let middle = self.state.progress().unwrap().transferred_bytes as usize / 2;
        self.remote.lock().unwrap().files.get_mut(path).unwrap()[middle] ^= 1;
    }

    async fn reject_changed(&mut self, checkpoint: SftpTransferProgress) {
        let result = self.attempt(false, None).await;
        assert!(
            matches!(&result, Err(SftpTransferError::Failed(reason)) if reason.contains("已变化")),
            "{result:?}"
        );
        assert_eq!(self.state.progress(), Some(checkpoint));
        assert!(self.progress.is_empty());
    }
}

impl Drop for Scenario {
    fn drop(&mut self) {
        self.server.abort();
        let _ = fs::remove_file(&self.local);
        let _ = fs::remove_dir(self.local.parent().unwrap());
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "manual isolated LiteShell SFTP resume fixture"]
async fn desktop_resume_fixture() -> anyhow::Result<()> {
    let mut fixture = ResumeFixture::default();
    fixture.files.insert(
        "/phase2-retry.txt".to_owned(),
        (0..8 * 1024 * 1024).map(|i| (i % 251) as u8).collect(),
    );
    let (address, fingerprint, _server_task) = spawn_loopback_ssh_server_with(TestServer {
        resume: Some(Arc::new(Mutex::new(fixture))),
        sftp_response_delay: Some(Duration::from_millis(7)),
        ..Default::default()
    })
    .await?;
    println!(
        "DESKTOP_RESUME_FIXTURE host=127.0.0.1 port={} user=phase0 fingerprint={} download=/phase2-retry.txt",
        address.port(),
        fingerprint
    );
    std::future::pending::<anyhow::Result<()>>().await
}

#[tokio::test]
async fn resume_from_live_checkpoint_after_dropping_transfer() -> anyhow::Result<()> {
    for direction in [
        SftpTransferDirection::Upload,
        SftpTransferDirection::Download,
    ] {
        let mut test = Scenario::start(direction).await?;
        test.remote.lock().unwrap().fail_read_at = None;
        let request = SftpTransferRequest {
            direction,
            remote_path: REMOTE.to_owned(),
            ..loopback_download_request(test.address, &test.fingerprint, &test.local)
        };
        // 首条普通进度保留在队列中，下一条会阻塞，确保拿到断点时传输还没有收尾
        let (progress, mut events) = tokio::sync::mpsc::channel(1);
        let (checkpoints, mut snapshots) = tokio::sync::mpsc::channel(1);
        let mut live = SftpResumeState::default();
        let snapshot = timeout(Duration::from_secs(15), async {
            tokio::select! {
                outcome = transfer_with_checkpoints(request, SftpTransferControl::new(), progress, &mut live, checkpoints) => {
                    panic!("transfer returned before first checkpoint: {outcome:?}")
                }
                state = snapshots.recv() => state.context("missing live checkpoint"),
            }
        }).await??;
        // 上面的 future 已被丢弃，不调用暂停、取消或正常保存流程
        assert_eq!(events.try_recv()?.transferred_bytes, 0);
        assert!(live.progress().is_none());
        let saved = snapshot.progress().context("empty checkpoint")?;
        assert!((1..=64 * 1024).contains(&saved.transferred_bytes));
        assert_eq!(saved.total_bytes, Some(test.data.len() as u64));
        test.state = snapshot;
        test.reload(saved)?;
        let partial = if let Some(path) = test.state.remote_partial() {
            let remote = test.remote.lock().unwrap();
            assert!(!remote.files.contains_key(REMOTE));
            remote.files[path].clone()
        } else {
            assert!(!test.local.exists());
            fs::read(test.local_partial()?)?
        };
        anyhow::ensure!(partial == test.data[..saved.transferred_bytes as usize]);
        test.finish(saved).await?;
        let remote = test.remote.lock().unwrap();
        assert_eq!(remote.sessions.len(), 2);
        if direction == SftpTransferDirection::Upload {
            assert_eq!(
                remote.sessions[1].writes.first(),
                Some(&saved.transferred_bytes)
            );
            assert_eq!(remote.files.len(), 1);
            anyhow::ensure!(remote.files[REMOTE] == test.data);
        } else {
            assert!(!remote.sessions[1].reads.is_empty());
            anyhow::ensure!(fs::read(&test.local)? == test.data);
        }
    }
    Ok(())
}

#[tokio::test]
async fn resume_keeps_the_partial_file_when_the_progress_view_closes() -> anyhow::Result<()> {
    for direction in [
        SftpTransferDirection::Upload,
        SftpTransferDirection::Download,
    ] {
        let mut test = Scenario::start(direction).await?;
        test.remote.lock().unwrap().fail_read_at = None;
        let request = SftpTransferRequest {
            direction,
            remote_path: REMOTE.to_owned(),
            ..loopback_download_request(test.address, &test.fingerprint, &test.local)
        };
        let (progress, events) = tokio::sync::mpsc::channel(1);
        let (checkpoints, mut snapshots) = tokio::sync::mpsc::channel(1);
        let sender = transfer_with_checkpoints(
            request,
            SftpTransferControl::new(),
            progress,
            &mut test.state,
            checkpoints,
        );
        let close_view = async {
            let saved = snapshots.recv().await.unwrap();
            drop(events);
            saved
        };
        let (result, snapshot) = timeout(Duration::from_secs(15), async {
            tokio::join!(sender, close_view)
        })
        .await?;
        assert!(matches!(result, Err(SftpTransferError::Failed(_))));
        let saved = snapshot.progress().context("no confirmed prefix")?;
        assert_eq!(test.state.progress(), Some(saved));
        test.finish(saved).await?;
        if direction == SftpTransferDirection::Upload {
            anyhow::ensure!(test.remote.lock().unwrap().files[REMOTE] == test.data);
        } else {
            anyhow::ensure!(fs::read(&test.local)? == test.data);
        }
    }
    Ok(())
}

#[tokio::test]
async fn resume_publishes_advancing_checkpoints_without_exposing_a_completed_file()
-> anyhow::Result<()> {
    let mut test =
        Scenario::with_size(SftpTransferDirection::Download, 6 * 1024 * 1024 + 23).await?;
    test.remote.lock().unwrap().fail_read_at = None;
    let request = SftpTransferRequest {
        remote_path: REMOTE.to_owned(),
        ..loopback_download_request(test.address, &test.fingerprint, &test.local)
    };
    let (progress, mut events) = tokio::sync::mpsc::channel(1);
    let (checkpoints, mut snapshots) = tokio::sync::mpsc::channel(1);
    let transfer = transfer_with_checkpoints(
        request,
        SftpTransferControl::new(),
        progress,
        &mut test.state,
        checkpoints,
    );
    let collect = async {
        let mut offsets = Vec::new();
        while let Some(snapshot) = snapshots.recv().await {
            snapshot
                .validate_checkpoint(SftpTransferDirection::Download)
                .unwrap();
            offsets.push(snapshot.progress().unwrap().transferred_bytes);
        }
        offsets
    };
    let drain = async { while events.recv().await.is_some() {} };
    let (result, offsets, ()) = timeout(Duration::from_secs(20), async {
        tokio::join!(transfer, collect, drain)
    })
    .await?;
    anyhow::ensure!(
        matches!(result, Ok(SftpTransferOutcome::Completed)),
        "{result:?}"
    );
    assert!(offsets.len() >= 2, "{offsets:?}");
    assert!(
        offsets
            .windows(2)
            .all(|pair| pair[1] >= pair[0] + 1024 * 1024)
    );
    assert!(test.state.progress().is_none());
    anyhow::ensure!(fs::read(&test.local)? == test.data);
    Ok(())
}

#[tokio::test]
async fn resume_after_multiple_serialized_pauses_keeps_the_entire_prefix() -> anyhow::Result<()> {
    for direction in [
        SftpTransferDirection::Upload,
        SftpTransferDirection::Download,
    ] {
        let mut test = Scenario::with_size(direction, 4 * 1024 * 1024 + 23).await?;
        let mut saved = test.interrupt().await?;
        for threshold in [2400 * 1024, 3500 * 1024] {
            let result = test.attempt(false, Some(threshold)).await;
            anyhow::ensure!(
                matches!(result, Ok(SftpTransferOutcome::Cancelled)),
                "{result:?}"
            );
            assert_eq!(test.progress.first(), Some(&saved));
            let next = test.state.progress().context("missing later checkpoint")?;
            assert!(next.transferred_bytes > saved.transferred_bytes);
            test.reload(next)?;
            saved = next;
        }
        test.finish(saved).await?;
        if direction == SftpTransferDirection::Upload {
            let remote = test.remote.lock().unwrap();
            assert_eq!(
                remote.sessions.last().unwrap().writes.first(),
                Some(&saved.transferred_bytes)
            );
            anyhow::ensure!(remote.files[REMOTE] == test.data);
        } else {
            anyhow::ensure!(fs::read(&test.local)? == test.data);
        }
    }
    Ok(())
}

#[tokio::test]
async fn resume_rejects_tampered_path_or_digest_before_writing_or_removing() -> anyhow::Result<()> {
    for direction in [
        SftpTransferDirection::Upload,
        SftpTransferDirection::Download,
    ] {
        let mut test = Scenario::start(direction).await?;
        let saved = test.interrupt().await?;
        let original = serde_json::to_value(&test.state)?;
        let mut altered = original.clone();
        let upload = direction == SftpTransferDirection::Upload;
        let file = if upload { "Upload" } else { "Download" };
        altered["point"]["file"][file]["temporary"] = serde_json::to_value(if upload {
            REMOTE.to_owned()
        } else {
            test.local.to_string_lossy().into_owned()
        })?;
        test.state = serde_json::from_value(altered)?;
        assert!(test.state.validate_checkpoint(direction).is_err());
        assert!(matches!(
            test.attempt(false, None).await,
            Err(SftpTransferError::Failed(_))
        ));
        assert_eq!(test.remote.lock().unwrap().sessions.len(), 1);

        let mut altered = original.clone();
        let byte = &mut altered["point"]["digest"][0];
        *byte = serde_json::Value::from(byte.as_u64().unwrap() ^ 1);
        let invalid_digest = serde_json::from_value(altered)?;
        if upload {
            let (_session, sftp) = open_loopback_sftp(test.address, &test.fingerprint).await?;
            assert!(test.state.discard_remote(&sftp).await.is_err());
            test.state = invalid_digest;
            test.reject_changed(saved).await;
            assert!(test.state.discard_remote(&sftp).await.is_err());
        } else {
            assert!(test.state.discard_local().await.is_err());
            test.state = invalid_digest;
            test.reject_changed(saved).await;
            assert!(test.state.discard_local().await.is_err());
        }
        test.state = serde_json::from_value(original)?;
        test.finish(saved).await?;
    }
    Ok(())
}

#[tokio::test]
async fn download_resume_never_commits_or_deletes_a_replaced_temporary_file() -> anyhow::Result<()>
{
    for cancel in [false, true] {
        let mut test = Scenario::start(SftpTransferDirection::Download).await?;
        let saved = test.interrupt().await?;
        let partial = test.local_partial()?;
        let original = partial.with_extension("original");
        let replacement = vec![23; test.data.len()];
        let request = SftpTransferRequest {
            remote_path: REMOTE.to_owned(),
            ..loopback_download_request(test.address, &test.fingerprint, &test.local)
        };
        let (tx, mut rx) = tokio::sync::mpsc::channel(1);
        let control = SftpTransferControl::new();
        let transfer = transfer_with_resume(request, control.clone(), tx, &mut test.state);
        // 首笔进度表示两端前缀均已核验，模拟此时同步工具替换同名、同长度文件
        let replace = async {
            assert_eq!(rx.recv().await, Some(saved));
            fs::rename(&partial, &original)?;
            fs::write(&partial, &replacement)?;
            if cancel {
                assert!(control.cancel());
            }
            while rx.recv().await.is_some() {}
            Ok::<_, anyhow::Error>(())
        };
        let (result, replaced) = timeout(Duration::from_secs(15), async {
            tokio::join!(transfer, replace)
        })
        .await?;
        replaced?;
        assert!(
            matches!(&result, Err(SftpTransferError::Failed(reason)) if reason.contains("临时文件已变化")),
            "{result:?}"
        );
        anyhow::ensure!(fs::read(&partial)? == replacement);
        assert!(!test.local.exists());
        fs::remove_file(&partial)?;
        fs::remove_file(&original)?;
    }
    Ok(())
}

#[tokio::test]
async fn upload_resume_refuses_a_same_size_replacement_before_publish() -> anyhow::Result<()> {
    let mut test = Scenario::start(SftpTransferDirection::Upload).await?;
    test.interrupt().await?;
    let temporary = test.state.remote_partial().unwrap().to_owned();
    test.remote.lock().unwrap().replace_on_read = true;
    let result = test.attempt(true, None).await;
    assert!(
        matches!(&result, Err(SftpTransferError::Failed(reason)) if reason.contains("临时文件已变化")),
        "{result:?}"
    );
    let remote = test.remote.lock().unwrap();
    assert!(!remote.replace_on_read);
    assert!(!remote.files.contains_key(REMOTE));
    assert_eq!(remote.files[&temporary].len(), test.data.len());
    assert_eq!(remote.files[&temporary][0], test.data[0] ^ 1);
    Ok(())
}

#[tokio::test]
async fn upload_resume_rechecks_overwrite_and_continues_from_saved_offset() -> anyhow::Result<()> {
    let mut test = Scenario::start(SftpTransferDirection::Upload).await?;
    let saved = test.interrupt().await?;
    let temporary = test
        .state
        .remote_partial()
        .context("missing remote partial")?
        .to_owned();
    {
        let mut remote = test.remote.lock().unwrap();
        let partial = &remote.files[&temporary];
        anyhow::ensure!(partial.len() >= saved.transferred_bytes as usize);
        anyhow::ensure!(partial[..] == test.data[..partial.len()]);
        assert!(!remote.files.contains_key(REMOTE));
        remote
            .files
            .insert(REMOTE.to_owned(), b"another upload".to_vec());
    }

    let refused = test.attempt(false, None).await;
    assert!(matches!(refused, Err(SftpTransferError::DestinationExists(path)) if path == REMOTE));
    assert_eq!(test.state.progress(), Some(saved));
    {
        let remote = test.remote.lock().unwrap();
        assert_eq!(remote.sessions.len(), 2);
        assert!(remote.sessions[1].writes.is_empty());
        assert_eq!(remote.files[REMOTE], b"another upload");
    }
    test.finish(saved).await?;
    let remote = test.remote.lock().unwrap();
    assert_eq!(remote.sessions.len(), 3);
    assert_eq!(
        remote.sessions[2].writes.first(),
        Some(&saved.transferred_bytes)
    );
    assert_eq!(remote.files.len(), 1);
    anyhow::ensure!(remote.files[REMOTE] == test.data);
    Ok(())
}

#[tokio::test]
async fn download_resume_rewrites_unconfirmed_tail_after_read_failure() -> anyhow::Result<()> {
    let mut test = Scenario::start(SftpTransferDirection::Download).await?;
    let saved = test.interrupt().await?;
    let partial = test.local_partial()?;
    let mut bytes = fs::read(&partial)?;
    anyhow::ensure!(bytes.len() > saved.transferred_bytes as usize);
    anyhow::ensure!(bytes[..] == test.data[..bytes.len()]);
    bytes[saved.transferred_bytes as usize] ^= 0xff;
    fs::write(&partial, bytes)?;
    fs::write(&test.local, b"another download")?;
    let refused = test.attempt(false, None).await;
    assert!(matches!(
        refused,
        Err(SftpTransferError::DestinationExists(_))
    ));
    assert_eq!(fs::read(&test.local)?, b"another download");
    assert_eq!(test.state.progress(), Some(saved));

    test.finish(saved).await?;
    assert!(!partial.exists());
    anyhow::ensure!(fs::read(&test.local)? == test.data);
    let remote = test.remote.lock().unwrap();
    // SFTP 可提前读取整个数据包，断点不一定恰好落在包的开头
    assert_eq!(remote.sessions.len(), 3);
    let resumed = &remote.sessions[2].reads;
    let covering = resumed.iter().filter(|&&(start, len)| {
        (start..start + u64::from(len)).contains(&saved.transferred_bytes)
    });
    assert_eq!(covering.count(), 1, "{resumed:?}");
    Ok(())
}

#[tokio::test]
async fn upload_resume_rejects_replaced_files_and_only_discards_own_partial() -> anyhow::Result<()>
{
    let mut test = Scenario::start(SftpTransferDirection::Upload).await?;
    let saved = test.interrupt().await?;
    let temporary = test.state.remote_partial().unwrap().to_owned();
    test.flip_remote_byte(&temporary);
    test.reject_changed(saved).await;
    let (_session, sftp) = open_loopback_sftp(test.address, &test.fingerprint).await?;
    assert!(test.state.discard_remote(&sftp).await.is_err());
    test.flip_remote_byte(&temporary);
    fs::write(&test.local, b"replaced input")?;
    test.reject_changed(saved).await;
    test.state.discard_remote(&sftp).await?;
    assert!(test.remote.lock().unwrap().files.is_empty());
    assert_eq!(fs::read(&test.local)?, b"replaced input");
    Ok(())
}

#[tokio::test]
async fn download_resume_rejects_changed_source_or_partial_and_discards_safely()
-> anyhow::Result<()> {
    let mut test = Scenario::start(SftpTransferDirection::Download).await?;
    let saved = test.interrupt().await?;
    let partial = test.local_partial()?;
    test.flip_remote_byte(REMOTE);
    test.reject_changed(saved).await;
    test.flip_remote_byte(REMOTE);

    let mut bytes = fs::read(&partial)?;
    bytes[0] ^= 1;
    fs::write(&partial, &bytes)?;
    test.reject_changed(saved).await;
    assert!(test.state.discard_local().await.is_err());
    anyhow::ensure!(fs::read(&partial)? == bytes);
    bytes[0] ^= 1;
    fs::write(&partial, bytes)?;
    // 内容相同的另一个文件也不能被当作这个任务的临时文件覆盖或删除
    let original = partial.with_extension("original");
    fs::rename(&partial, &original)?;
    fs::copy(&original, &partial)?;
    test.reject_changed(saved).await;
    assert!(test.state.discard_local().await.is_err());
    anyhow::ensure!(fs::read(&partial)? == fs::read(&original)?);
    fs::remove_file(&partial)?;
    fs::rename(original, &partial)?;
    test.state.discard_local().await?;
    assert!(test.state.progress().is_none());
    assert!(!partial.exists());
    assert!(!test.local.exists());
    anyhow::ensure!(test.remote.lock().unwrap().files[REMOTE] == test.data);
    Ok(())
}
