//! 仅续传测试共享内存文件，每个场景独占一个回环服务和本地目录

use super::*;
use russh_sftp::protocol::OpenFlags;
use std::fs;
use termarc_ssh::{SftpResumeState, SftpTransferProgress, transfer_with_resume};

const REMOTE: &str = "/resume.bin";
const INTERRUPT_AT: u64 = 1280 * 1024;

#[derive(Default)]
pub(super) struct ResumeFixture {
    pub(super) files: HashMap<String, Vec<u8>>,
    pub(super) sessions: Vec<SessionTrace>,
    fail_read_at: Option<u64>,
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
        let data: Vec<u8> = (0..(1700 * 1024 + 23))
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
        Ok(saved)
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
